/**
 * User profiles (spec §13.3, §13.9): `data_dir/users/<github id>/profile.json` (schema 1, 0600, folders 0700,
 * written atomically) binds the numeric GitHub id — the identity — to the current login, and holds the user's
 * sequence number `n` (uid, image, network) and their projects.
 *
 * * **Sequence numbers are never reused**: `data_dir/users/.seq` holds the last number handed out; the next is
 *   max(counter, highest number in any profile) + 1, and the counter is written before the profile.
 * * **Logins**: a later login with the same id updates login (a GitHub rename), name and avatar. A login that a
 *   profile of another id holds is refused (`cloud-login-rebound`) until `halugraph-cloud users rebind <login>`
 *   (`releaseLogin`) parks that profile's login as `_unbound-<id>` — not a GitHub login, so it matches no URL and
 *   no login, until its owner signs in again under their new login.
 * * **Cross-process**: the gateway and the host CLI both write here; every allocation and every
 *   read-modify-write holds `data_dir/users/.lock` (`withFileLock`). Reads use a cache checked against the
 *   file's (ino, size, mtime, ctime), so another process's edit (or chmod) is seen at once.
 * * **`ownPreview(userId, previewId)`** (spec §13.7 Preview access, on every authenticated preview request): the slug
 *   of that user's project with that preview id and the user's login, else null (another user's id, a rotated or
 *   trashed project, a bad profile). One `stat` of that user's profile on a warm cache; nothing is cloned, and no other
 *   profile is read.
 * * **Bad profiles** (unreadable, damaged, or written with a newer schema) throw `ProfileError` from `get` (the one
 *   asked for). `checkProfiles()` lists them — the gateway refuses to start while there is one (§13.9: a rollback
 *   after a newer release wrote schema 2). At run time every listing (`list`, `scan`, `byPreviewId`, `byLogin`,
 *   `upsertOnLogin`) skips a bad profile of someone else and logs it once (one damaged file must not stop every
 *   login, preview and revocation sweep; the sweep treats it as denied by id, `revoke.ts`). A lookup that the bad
 *   profile may be the answer to fails loudly instead: its own id, or a login it holds — its text names it
 *   (`"<login>"`) or its JSON's `login` is it (a `\u` escape too).
 * * **A bad profile with no readable login** (empty, garbage, truncated, unreadable, a `login` that is no string) may
 *   hold any login (round 4): while one exists, a login that would bind a login name anew — a first login, or a
 *   known user's rename — is refused with a `ProfileError` "sign-in of new logins is paused" (the gateway answers
 *   503, `cloud-profile-damaged`), so a login is never bound to two ids once the profile is repaired. Known users
 *   under their known login still sign in.
 * * **Numbers of bad profiles**: a bad profile's readable `seq` counts for the next number; with `.seq` lost (or not
 *   a number) and a bad profile whose number cannot be read, no number is handed out (`ProfileError`) — it could be
 *   that profile's, and with it its home image.
 * * **Password users** (`auth: password`, spec §13.3): `upsertPasswordLogin(login)` binds a login to a profile with
 *   `source: 'password'` and the id `PASSWORD_ID_BASE + n` (2^50 + its sequence number — never reused, far above any
 *   GitHub id) at its first sign-in; later sign-ins find it by login, so a user removed from the ACL and added again
 *   gets their workspace back. A login a GitHub profile holds is refused (`cloud-login-rebound`), and a GitHub login
 *   of a login a password profile holds too; a bad profile this sign-in may concern answers `cloud-profile-damaged`
 *   (with the reason in `message`). `parseProfile` keeps source and range together (a password profile has an id
 *   above 2^50, a GitHub one — `source` absent or `github` — below it), so `update`, which keeps the id, cannot change
 *   the source; a GitHub identity in the password range is refused.
 * * **`loginIndex()`** (spec §13.13 Serving: the owner of a published site, never a scan per request): login → profile,
 *   rebuilt at most once a second (`LOGIN_INDEX_MS`, the injected clock), and only when the profiles' stat keys
 *   changed; concurrent callers share one rebuild. This store's own writes show at once (a dashboard rename: the old
 *   address 404s at once), without a rescan. `maybeDamaged.has(login)` is true for a login a bad profile may hold
 *   (its JSON or text names it — `byLogin`'s rule) and, while a profile cannot be read at all, for every login no good
 *   profile holds: serving answers those 503, never another user's site.
 */
import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isValidPreviewId, normalizeLogin } from '../../shared/cloudNames';
import type { Clock, GithubIdentity, ProjectRecord, UserProfile, UserStore } from '../contracts';
import { cleanText, ensurePrivateDir, errCode, readIfExists, withFileLock, writeFileAtomic, type Owner } from './files';
import { isPasswordUserId, PASSWORD_ID_BASE } from './passwords';

export const PROFILE_SCHEMA = 1;
const UNBOUND_PREFIX = '_unbound-';
const ID_DIR_RE = /^[1-9][0-9]{0,15}$/;

export type ProfileProblemKind = 'unreadable' | 'damaged' | 'newer-schema';

export class ProfileError extends Error {
  constructor(
    message: string,
    readonly kind: ProfileProblemKind = 'damaged',
    /** The GitHub id its folder names, when known. */
    readonly id?: number,
  ) {
    super(message);
    this.name = 'ProfileError';
  }
}

/** A profile this gateway cannot use (`checkProfiles`, `scan`). */
export interface ProfileProblem {
  /** The GitHub id its folder names. */
  id: number;
  file: string;
  kind: ProfileProblemKind;
  message: string;
  /** `scan` only: the login its JSON names, when it can be read (absent: it may hold any login). */
  login?: string;
}

/** `loginIndex()` is rebuilt at most this often. */
export const LOGIN_INDEX_MS = 1000;

/** `loginIndex().maybeDamaged`: the logins bad profiles name, and `has` asks every bad profile (see the module header). */
class MaybeHeldLogins extends Set<string> {
  private probe: (login: string) => boolean = () => false;
  static of(known: Iterable<string>, probe: (login: string) => boolean): MaybeHeldLogins {
    const s = new MaybeHeldLogins(known);
    s.probe = probe;
    return s;
  }
  override has(login: string): boolean {
    return super.has(login) || this.probe(login);
  }
}

export interface LoginIndex {
  byLogin: ReadonlyMap<string, UserProfile>;
  maybeDamaged: ReadonlySet<string>;
}

export function isUnboundLogin(login: string): boolean {
  return login.startsWith(UNBOUND_PREFIX);
}

export interface UserStoreOptions {
  dataDir: string;
  clock: Clock;
  /** Owner for files the host CLI (root) creates: the data folder's. */
  owner?: Owner | null;
  /** Where a skipped bad profile is reported (once per file and problem; default: stderr). */
  log?: (line: string) => void;
}

/** `upsertPasswordLogin`'s answer: the contract's, with the reason of a `cloud-profile-damaged` (for the journal). */
export type PasswordLoginResult =
  | { ok: true; profile: UserProfile; created: boolean }
  | { ok: false; code: 'cloud-login-rebound' | 'cloud-profile-damaged'; boundTo?: number; message?: string };

export interface LocalUserStore extends UserStore {
  upsertPasswordLogin(login: string): Promise<PasswordLoginResult>;
  /** `halugraph-cloud users rebind <login>`: park the login of the profile that holds it; null when none does. */
  releaseLogin(login: string): Promise<UserProfile | null>;
  /** Every profile this gateway cannot use (empty: all good). The gateway refuses to start on any (spec §13.9). */
  checkProfiles(): Promise<ProfileProblem[]>;
  /** The good profiles (by number) and the bad ones, without throwing for a bad one. */
  scan(): Promise<{ profiles: UserProfile[]; problems: ProfileProblem[] }>;
  /** Login → profile for serving published sites (see the module header). */
  loginIndex(): Promise<LoginIndex>;
  readonly dir: string;
}

function isId(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

function cleanAvatar(u: unknown): string | undefined {
  if (typeof u !== 'string' || u.length > 512) return undefined;
  try {
    const url = new URL(u);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Check a parsed profile.json (see the module header). */
export function parseProfile(raw: unknown, file: string, expectId?: number): UserProfile {
  const bad = (why: string) => new ProfileError(`${file}: ${why}`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('not a JSON object');
  const p = raw as Record<string, unknown>;
  if (typeof p.schema !== 'number') throw bad('no schema number');
  if (p.schema > PROFILE_SCHEMA)
    throw new ProfileError(`${file}: written by a newer halugraph (schema ${p.schema}); this gateway reads schema ${PROFILE_SCHEMA}`, 'newer-schema');
  if (p.schema !== PROFILE_SCHEMA) throw bad(`unknown schema ${p.schema}`);
  if (!isId(p.id)) throw bad('no valid id');
  if (expectId !== undefined && p.id !== expectId) throw bad(`holds the id ${p.id}, but its folder is ${expectId}`);
  if (typeof p.login !== 'string' || (normalizeLogin(p.login) !== p.login && p.login !== `${UNBOUND_PREFIX}${p.id}`)) throw bad('no valid login');
  if (!isId(p.seq)) throw bad('no valid seq');
  if (p.source !== undefined && p.source !== 'github' && p.source !== 'password') throw bad('source must be github or password');
  if ((p.source === 'password') !== isPasswordUserId(p.id))
    throw bad(p.source === 'password' ? 'source is password, but the id is not of the password range (2^50 + n)' : 'the id is of the password range, but source is not password');
  if (typeof p.createdAt !== 'string' || typeof p.lastLoginAt !== 'string') throw bad('no createdAt / lastLoginAt');
  if (!p.projects || typeof p.projects !== 'object' || Array.isArray(p.projects)) throw bad('projects is not an object');
  for (const [k, v] of Object.entries(p.projects as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || (v as ProjectRecord).id !== k) throw bad(`project ${JSON.stringify(k)} is damaged`);
  }
  return raw as UserProfile;
}

function cacheKey(st: Stats): string {
  return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

export function createUserStore(o: UserStoreOptions): LocalUserStore {
  const dir = path.join(o.dataDir, 'users');
  const lockFile = path.join(dir, '.lock');
  const seqFile = path.join(dir, '.seq');
  const cache = new Map<number, { key: string; profile: UserProfile }>();
  const iso = () => new Date(o.clock.now()).toISOString();
  const fileOf = (id: number) => path.join(dir, String(id), 'profile.json');
  const log = o.log ?? ((line: string) => void process.stderr.write(line + '\n'));
  /** Bad profiles already reported: file → message. */
  const reported = new Map<string, string>();

  const unreadable = (file: string, e: unknown) => new ProfileError(`${file}: cannot be read (${errCode(e) ?? (e as Error).message})`, 'unreadable');

  /** The profile; a bad one throws `ProfileError` carrying its text (for `mayHold`). */
  async function readWithText(id: number): Promise<UserProfile | null> {
    const p = await cached(id);
    return p ? structuredClone(p) : null;
  }

  /**
   * The cached parse of a profile, re-read only when its file changed (one `stat` on a hit). The object is the cache's
   * own: it never leaves this store (`readWithText` clones it; `ownPreview` reads two fields).
   */
  async function cached(id: number): Promise<UserProfile | null> {
    if (!isId(id)) return null;
    const file = fileOf(id);
    let st: Stats;
    try {
      st = await fsp.stat(file);
    } catch (e) {
      if (errCode(e) === 'ENOENT') {
        cache.delete(id);
        return null;
      }
      throw unreadable(file, e);
    }
    const key = cacheKey(st);
    const hit = cache.get(id);
    if (hit && hit.key === key) return hit.profile;
    let buf: Buffer | null;
    try {
      buf = await readIfExists(file);
    } catch (e) {
      throw unreadable(file, e);
    }
    if (buf === null) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(buf.toString('utf8'));
    } catch {
      throw Object.assign(new ProfileError(`${file}: not valid JSON`), { text: buf.toString('utf8') });
    }
    let profile: UserProfile;
    try {
      profile = parseProfile(raw, file, id);
    } catch (e) {
      throw Object.assign(e as Error, { text: buf.toString('utf8') });
    }
    cache.set(id, { key, profile });
    return profile;
  }

  /** `get`: a bad profile throws a plain `ProfileError` (its text stays inside the store). */
  async function read(id: number): Promise<UserProfile | null> {
    try {
      return await readWithText(id);
    } catch (e) {
      if (e instanceof ProfileError) throw new ProfileError(e.message, e.kind, id);
      throw e;
    }
  }

  async function ids(): Promise<number[]> {
    try {
      return (await fsp.readdir(dir, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && ID_DIR_RE.test(d.name))
        .map((d) => Number(d.name))
        .filter(isId);
    } catch (e) {
      if (errCode(e) === 'ENOENT') return [];
      throw e;
    }
  }

  /** What a bad profile's text still tells: its login and number, when it is a JSON object that names them. */
  type Problem = ProfileProblem & { text?: string; seq?: number };

  function readable(text: string | undefined): { login?: string; seq?: number } {
    if (text === undefined) return {};
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return {};
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const r = raw as Record<string, unknown>;
    return {
      ...(typeof r.login === 'string' && r.login !== '' && r.login.length <= 256 ? { login: r.login.toLowerCase() } : {}),
      ...(isId(r.seq) ? { seq: r.seq } : {}),
    };
  }

  /** Every profile, the bad ones apart (reported once each). */
  async function scanAll(): Promise<{ profiles: UserProfile[]; problems: Problem[] }> {
    const profiles: UserProfile[] = [];
    const problems: Problem[] = [];
    for (const id of await ids()) {
      try {
        const p = await readWithText(id);
        if (p) profiles.push(p);
      } catch (e) {
        if (!(e instanceof ProfileError)) throw e;
        const text = (e as ProfileError & { text?: string }).text;
        problems.push({ id, file: fileOf(id), kind: e.kind, message: e.message, ...(text !== undefined ? { text } : {}), ...readable(text) });
      }
    }
    const now = new Set(problems.map((p) => p.file));
    for (const f of [...reported.keys()]) if (!now.has(f)) reported.delete(f);
    for (const p of problems) {
      if (reported.get(p.file) === p.message) continue;
      reported.set(p.file, p.message);
      log(`users: skipping a profile this gateway cannot use (${p.kind}): ${p.message}`);
    }
    profiles.sort((a, b) => a.seq - b.seq || a.id - b.id);
    problems.sort((a, b) => a.id - b.id);
    return { profiles, problems };
  }

  /** Whether a bad profile holds `login`: its JSON names it, or its text does (as a JSON string). */
  const mayHold = (p: Problem, login: string) => p.login === login || (p.text !== undefined && p.text.toLowerCase().includes(JSON.stringify(login)));

  function refuseFor(p: Problem): never {
    throw new ProfileError(p.message, p.kind, p.id);
  }

  /** A bad profile whose login cannot be read pauses every new binding of a login (see the module header). */
  function pauseFor(p: Problem): never {
    throw new ProfileError(
      `sign-in of new logins is paused: ${p.file} cannot be used (${p.kind}) and may hold any login — repair or remove it (${p.message})`,
      p.kind,
      p.id,
    );
  }

  const strip = (p: Problem): ProfileProblem => ({ id: p.id, file: p.file, kind: p.kind, message: p.message });
  const withLogin = (p: Problem): ProfileProblem => ({ ...strip(p), ...(p.login !== undefined ? { login: p.login } : {}) });

  async function list(): Promise<UserProfile[]> {
    return (await scanAll()).profiles;
  }

  // the login index of published sites: rebuilt at most once a second, and only when a profile changed
  let loginIdx: { checkedAt: number; key: string; value: LoginIndex } | null = null;
  let loginIdxBuilding: Promise<LoginIndex> | null = null;
  /** Writes by this store so far: an index built while one happened is not trusted for the next second. */
  let writes = 0;

  /** The stat keys of every profile (a change of any, a new or a removed one, changes it). */
  async function profilesKey(): Promise<string> {
    const parts: string[] = [];
    for (const id of (await ids()).sort((a, b) => a - b)) {
      try {
        parts.push(`${id}:${cacheKey(await fsp.stat(fileOf(id)))}`);
      } catch (e) {
        parts.push(`${id}:${errCode(e) ?? 'error'}`);
      }
    }
    return parts.join('|');
  }

  async function buildLoginIndex(): Promise<LoginIndex> {
    const gen = writes;
    const key = await profilesKey();
    if (loginIdx && loginIdx.key === key) {
      loginIdx.checkedAt = gen === writes ? o.clock.now() : -Infinity;
      return loginIdx.value;
    }
    const { profiles, problems } = await scanAll();
    const byLogin = new Map(profiles.map((p) => [p.login, p]));
    const blind = problems.some((p) => p.text === undefined && p.login === undefined);
    const known = problems.flatMap((p) => (p.login !== undefined && !byLogin.has(p.login) ? [p.login] : []));
    const value: LoginIndex = {
      byLogin,
      maybeDamaged: MaybeHeldLogins.of(known, (login) => !byLogin.has(login) && (blind || problems.some((p) => mayHold(p, login)))),
    };
    // a write of this store during the build may be missing from it: built again at the next call
    loginIdx = { checkedAt: gen === writes ? o.clock.now() : -Infinity, key, value };
    return value;
  }

  /**
   * This store's own write shows in the login index at once (a dashboard rename: the old address 404s at once, spec
   * §13.13), without a rescan: a new index with the written profile under its login; the stat keys then rebuild it
   * within the second as usual. (A login a damaged profile may hold stays as it was until then: fail closed.)
   */
  function noteWritten(p: UserProfile): void {
    writes++;
    if (!loginIdx) return;
    const byLogin = new Map(loginIdx.value.byLogin);
    for (const [login, q] of byLogin) if (q.id === p.id) byLogin.delete(login);
    byLogin.set(p.login, p);
    loginIdx = { ...loginIdx, value: { byLogin, maybeDamaged: loginIdx.value.maybeDamaged } };
  }

  async function write(p: UserProfile): Promise<void> {
    await ensurePrivateDir(path.join(dir, String(p.id)), o.owner);
    await writeFileAtomic(fileOf(p.id), JSON.stringify(p, null, 2) + '\n', { owner: o.owner });
    noteWritten(p);
  }

  const locked = async <T>(fn: () => Promise<T>): Promise<T> => {
    await ensurePrivateDir(dir, o.owner);
    return withFileLock(lockFile, fn, { owner: o.owner });
  };

  async function nextSeq(all: UserProfile[], problems: Problem[]): Promise<number> {
    const text = (await readIfExists(seqFile))?.toString('utf8').trim();
    const counter = text === undefined ? NaN : Number(text);
    const counterOk = text !== undefined && /^[0-9]{1,16}$/.test(text) && Number.isSafeInteger(counter);
    const blind = problems.find((p) => p.seq === undefined);
    if (!counterOk && blind) {
      throw new ProfileError(
        `no new number can be handed out: ${seqFile} is ${text === undefined ? 'missing' : 'damaged'}, and ${blind.file} (${blind.kind}) may hold any number`,
        blind.kind,
        blind.id,
      );
    }
    const used = [...all.map((p) => p.seq), ...problems.map((p) => p.seq ?? 0)].reduce((m, n) => Math.max(m, n), 0);
    const n = Math.max(counterOk ? counter : 0, used) + 1;
    await writeFileAtomic(seqFile, `${n}\n`, { owner: o.owner });
    return n;
  }

  return {
    dir,
    get: read,
    list,

    async scan() {
      const r = await scanAll();
      return { profiles: r.profiles, problems: r.problems.map(withLogin) };
    },

    async checkProfiles() {
      return (await scanAll()).problems.map(strip);
    },

    loginIndex() {
      if (loginIdx && o.clock.now() - loginIdx.checkedAt < LOGIN_INDEX_MS) return Promise.resolve(loginIdx.value);
      return (loginIdxBuilding ??= buildLoginIndex().finally(() => (loginIdxBuilding = null)));
    },

    async byLogin(login) {
      const want = normalizeLogin(login);
      if (want === null) return null;
      const { profiles, problems } = await scanAll();
      const found = profiles.find((p) => p.login === want);
      if (found) return found;
      const maybe = problems.find((p) => mayHold(p, want));
      if (maybe) refuseFor(maybe);
      return null;
    },

    async byPreviewId(previewId) {
      if (!isValidPreviewId(previewId)) return null;
      for (const user of await list()) {
        const project = Object.values(user.projects).find((r) => r.previewId === previewId);
        if (project) return { user, project };
      }
      return null;
    },

    async ownPreview(userId, previewId) {
      if (!isValidPreviewId(previewId)) return null;
      let p: UserProfile | null;
      try {
        p = await cached(userId);
      } catch (e) {
        // a profile this gateway cannot read opens no preview (and is reported by the listings)
        if (e instanceof ProfileError) return null;
        throw e;
      }
      if (!p) return null;
      for (const r of Object.values(p.projects)) if (r.previewId === previewId) return { slug: r.slug, login: p.login };
      return null;
    },

    upsertOnLogin(identity: GithubIdentity) {
      if (!isId(identity.id) || identity.id >= PASSWORD_ID_BASE) return Promise.reject(new Error(`invalid GitHub id ${identity.id}`));
      const login = normalizeLogin(identity.login);
      if (login === null) return Promise.reject(new Error(`invalid GitHub login ${JSON.stringify(identity.login)}`));
      return locked(async () => {
        const { profiles: all, problems } = await scanAll();
        const own = problems.find((p) => p.id === identity.id);
        if (own) refuseFor(own);
        const maybe = problems.find((p) => mayHold(p, login));
        if (maybe) refuseFor(maybe);
        const other = all.find((p) => p.login === login && p.id !== identity.id);
        if (other) return { ok: false as const, code: 'cloud-login-rebound' as const, boundTo: other.id };
        const existing = all.find((p) => p.id === identity.id);
        // a first login or a rename binds the login anew: never while a bad profile may hold it unseen
        const blind = !existing || existing.login !== login ? problems.find((p) => p.login === undefined) : undefined;
        if (blind) pauseFor(blind);
        const now = iso();
        const name = cleanText(identity.name, 256);
        const avatarUrl = cleanAvatar(identity.avatarUrl);
        if (existing) {
          const next: UserProfile = { ...existing, login, lastLoginAt: now };
          if (name !== undefined) next.name = name;
          else delete next.name;
          if (avatarUrl !== undefined) next.avatarUrl = avatarUrl;
          else delete next.avatarUrl;
          await write(next);
          return { ok: true as const, profile: next, created: false };
        }
        const seq = await nextSeq(all, problems);
        const profile: UserProfile = {
          schema: 1,
          id: identity.id,
          login,
          ...(name !== undefined ? { name } : {}),
          ...(avatarUrl !== undefined ? { avatarUrl } : {}),
          seq,
          createdAt: now,
          lastLoginAt: now,
          projects: {},
        };
        await write(profile);
        return { ok: true as const, profile, created: true };
      });
    },

    upsertPasswordLogin(raw: string): Promise<PasswordLoginResult> {
      const login = typeof raw === 'string' ? normalizeLogin(raw) : null;
      if (login === null) return Promise.reject(new Error(`invalid login ${JSON.stringify(raw)}`));
      const damaged = (e: ProfileError): PasswordLoginResult => ({
        ok: false,
        code: 'cloud-profile-damaged',
        ...(e.id !== undefined ? { boundTo: e.id } : {}),
        message: e.message,
      });
      return locked(async (): Promise<PasswordLoginResult> => {
        try {
          const { profiles: all, problems } = await scanAll();
          const maybe = problems.find((p) => mayHold(p, login));
          if (maybe) refuseFor(maybe);
          const holder = all.find((p) => p.login === login);
          if (holder && holder.source !== 'password') return { ok: false, code: 'cloud-login-rebound', boundTo: holder.id };
          const now = iso();
          if (holder) {
            const next: UserProfile = { ...holder, lastLoginAt: now };
            await write(next);
            return { ok: true, profile: next, created: false };
          }
          // a first sign-in binds the login anew: never while a bad profile may hold it unseen
          const blind = problems.find((p) => p.login === undefined);
          if (blind) pauseFor(blind);
          const seq = await nextSeq(all, problems);
          const id = PASSWORD_ID_BASE + seq;
          if (!Number.isSafeInteger(id) || all.some((p) => p.id === id) || problems.some((p) => p.id === id)) throw new Error(`the password id ${id} is taken`);
          const profile: UserProfile = { schema: 1, id, login, seq, createdAt: now, lastLoginAt: now, projects: {}, source: 'password' };
          await write(profile);
          return { ok: true, profile, created: true };
        } catch (e) {
          if (e instanceof ProfileError) return damaged(e);
          throw e;
        }
      });
    },

    update(id, fn) {
      return locked(async () => {
        const cur = await read(id);
        if (!cur) throw new Error(`no profile for the GitHub id ${id}`);
        const next = fn(structuredClone(cur));
        if (next.id !== cur.id) throw new Error('update may not change the id');
        if (next.seq !== cur.seq) throw new Error('update may not change the seq');
        if (next.schema !== PROFILE_SCHEMA) throw new Error('update may not change the schema');
        // the source cannot change either: parseProfile ties it to the id's range, and the id stays
        parseProfile(next, fileOf(id), id);
        await write(next);
        return structuredClone(next);
      });
    },

    releaseLogin(login) {
      const want = normalizeLogin(login);
      if (want === null) return Promise.resolve(null);
      return locked(async () => {
        const { profiles, problems } = await scanAll();
        const holder = profiles.find((p) => p.login === want);
        if (!holder) {
          const maybe = problems.find((p) => mayHold(p, want));
          if (maybe) refuseFor(maybe);
          return null;
        }
        const next: UserProfile = { ...holder, login: `${UNBOUND_PREFIX}${holder.id}` };
        await write(next);
        return next;
      });
    },
  };
}
