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
 *   file's (ino, size, mtime), so another process's edit is seen at once.
 * * A damaged profile or one with a newer schema throws `ProfileError` — never skipped, because it may hold the
 *   login being checked (a gateway that finds a newer schema refuses to start, §13.9).
 */
import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isValidPreviewId, normalizeLogin } from '../../shared/cloudNames';
import type { Clock, GithubIdentity, ProjectRecord, UserProfile, UserStore } from '../contracts';
import { cleanText, ensurePrivateDir, errCode, readIfExists, withFileLock, writeFileAtomic, type Owner } from './files';

export const PROFILE_SCHEMA = 1;
const UNBOUND_PREFIX = '_unbound-';
const ID_DIR_RE = /^[1-9][0-9]{0,15}$/;

export class ProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileError';
  }
}

export function isUnboundLogin(login: string): boolean {
  return login.startsWith(UNBOUND_PREFIX);
}

export interface UserStoreOptions {
  dataDir: string;
  clock: Clock;
  /** Owner for files the host CLI (root) creates: the data folder's. */
  owner?: Owner | null;
}

export interface LocalUserStore extends UserStore {
  /** `halugraph-cloud users rebind <login>`: park the login of the profile that holds it; null when none does. */
  releaseLogin(login: string): Promise<UserProfile | null>;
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
  if (p.schema > PROFILE_SCHEMA) throw bad(`written by a newer halugraph (schema ${p.schema}); this gateway reads schema ${PROFILE_SCHEMA}`);
  if (p.schema !== PROFILE_SCHEMA) throw bad(`unknown schema ${p.schema}`);
  if (!isId(p.id)) throw bad('no valid id');
  if (expectId !== undefined && p.id !== expectId) throw bad(`holds the id ${p.id}, but its folder is ${expectId}`);
  if (typeof p.login !== 'string' || (normalizeLogin(p.login) !== p.login && p.login !== `${UNBOUND_PREFIX}${p.id}`)) throw bad('no valid login');
  if (!isId(p.seq)) throw bad('no valid seq');
  if (typeof p.createdAt !== 'string' || typeof p.lastLoginAt !== 'string') throw bad('no createdAt / lastLoginAt');
  if (!p.projects || typeof p.projects !== 'object' || Array.isArray(p.projects)) throw bad('projects is not an object');
  for (const [k, v] of Object.entries(p.projects as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || (v as ProjectRecord).id !== k) throw bad(`project ${JSON.stringify(k)} is damaged`);
  }
  return raw as UserProfile;
}

function cacheKey(st: Stats): string {
  return `${st.ino}:${st.size}:${st.mtimeMs}`;
}

export function createUserStore(o: UserStoreOptions): LocalUserStore {
  const dir = path.join(o.dataDir, 'users');
  const lockFile = path.join(dir, '.lock');
  const seqFile = path.join(dir, '.seq');
  const cache = new Map<number, { key: string; profile: UserProfile }>();
  const iso = () => new Date(o.clock.now()).toISOString();
  const fileOf = (id: number) => path.join(dir, String(id), 'profile.json');

  async function read(id: number): Promise<UserProfile | null> {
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
      throw e;
    }
    const key = cacheKey(st);
    const hit = cache.get(id);
    if (hit && hit.key === key) return structuredClone(hit.profile);
    const buf = await readIfExists(file);
    if (buf === null) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(buf.toString('utf8'));
    } catch {
      throw new ProfileError(`${file}: not valid JSON`);
    }
    const profile = parseProfile(raw, file, id);
    cache.set(id, { key, profile: structuredClone(profile) });
    return profile;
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

  async function list(): Promise<UserProfile[]> {
    const out: UserProfile[] = [];
    for (const id of await ids()) {
      const p = await read(id);
      if (p) out.push(p);
    }
    return out.sort((a, b) => a.seq - b.seq || a.id - b.id);
  }

  async function write(p: UserProfile): Promise<void> {
    await ensurePrivateDir(path.join(dir, String(p.id)), o.owner);
    await writeFileAtomic(fileOf(p.id), JSON.stringify(p, null, 2) + '\n', { owner: o.owner });
  }

  const locked = async <T>(fn: () => Promise<T>): Promise<T> => {
    await ensurePrivateDir(dir, o.owner);
    return withFileLock(lockFile, fn, { owner: o.owner });
  };

  async function nextSeq(all: UserProfile[]): Promise<number> {
    const counter = Number((await readIfExists(seqFile))?.toString('utf8').trim() ?? 0);
    const used = all.reduce((m, p) => Math.max(m, p.seq), 0);
    const n = Math.max(Number.isSafeInteger(counter) ? counter : 0, used) + 1;
    await writeFileAtomic(seqFile, `${n}\n`, { owner: o.owner });
    return n;
  }

  return {
    dir,
    get: read,
    list,

    async byLogin(login) {
      const want = normalizeLogin(login);
      if (want === null) return null;
      return (await list()).find((p) => p.login === want) ?? null;
    },

    async byPreviewId(previewId) {
      if (!isValidPreviewId(previewId)) return null;
      for (const user of await list()) {
        const project = Object.values(user.projects).find((r) => r.previewId === previewId);
        if (project) return { user, project };
      }
      return null;
    },

    upsertOnLogin(identity: GithubIdentity) {
      if (!isId(identity.id)) return Promise.reject(new Error(`invalid GitHub id ${identity.id}`));
      const login = normalizeLogin(identity.login);
      if (login === null) return Promise.reject(new Error(`invalid GitHub login ${JSON.stringify(identity.login)}`));
      return locked(async () => {
        const all = await list();
        const other = all.find((p) => p.login === login && p.id !== identity.id);
        if (other) return { ok: false as const, code: 'cloud-login-rebound' as const, boundTo: other.id };
        const now = iso();
        const name = cleanText(identity.name, 256);
        const avatarUrl = cleanAvatar(identity.avatarUrl);
        const existing = all.find((p) => p.id === identity.id);
        if (existing) {
          const next: UserProfile = { ...existing, login, lastLoginAt: now };
          if (name !== undefined) next.name = name;
          else delete next.name;
          if (avatarUrl !== undefined) next.avatarUrl = avatarUrl;
          else delete next.avatarUrl;
          await write(next);
          return { ok: true as const, profile: next, created: false };
        }
        const seq = await nextSeq(all);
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

    update(id, fn) {
      return locked(async () => {
        const cur = await read(id);
        if (!cur) throw new Error(`no profile for the GitHub id ${id}`);
        const next = fn(structuredClone(cur));
        if (next.id !== cur.id) throw new Error('update may not change the id');
        if (next.seq !== cur.seq) throw new Error('update may not change the seq');
        if (next.schema !== PROFILE_SCHEMA) throw new Error('update may not change the schema');
        parseProfile(next, fileOf(id), id);
        await write(next);
        return structuredClone(next);
      });
    },

    releaseLogin(login) {
      const want = normalizeLogin(login);
      if (want === null) return Promise.resolve(null);
      return locked(async () => {
        const holder = (await list()).find((p) => p.login === want);
        if (!holder) return null;
        const next: UserProfile = { ...holder, login: `${UNBOUND_PREFIX}${holder.id}` };
        await write(next);
        return next;
      });
    },
  };
}
