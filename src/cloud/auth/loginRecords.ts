/**
 * Login records (spec §13.3): `GET /_/auth/login` makes one — a `state` (32 random bytes), a PKCE `code_verifier`
 * (64 random bytes; the challenge is its SHA-256, `S256`), the validated `return` path, 10 minutes — and the
 * browser holds only its id in the login cookie. Stored as `data_dir/gateway/login/<sha256(id)>.json` (0600) with
 * the state's SHA-256, never the raw id or state. `consume` is single use: the first caller removes the file and
 * every other caller (a replay, a concurrent second tab) gets null; an expired record is removed and refused.
 *
 * **Bounded per network** (login starts have no global rate limit; spec §13.3, round 4): a record keeps its
 * client's network (`client`: the IPv6 /64 or the IPv4 address — never more of the address), and the pending records
 * form a tree by `ipHierarchy` (/48 → /56 → /64, /24 → address). Each network has a cap (`PENDING_PER_NETWORK`, well
 * above what the `login` rate limit lets it start in a record's 10 minutes), and the store at most `maxPending`
 * (10 000). Past a cap a record is evicted **inside the network that went over it**, from its busiest part (the
 * largest /56, then /64, then its oldest record); past the store's cap, from the busiest network. So a flood — one
 * /48 or many networks — evicts its own records first, and a client with one pending sign-in keeps it unless more
 * than `maxPending` networks are each at least as busy. Records without `client` (an older gateway's) form one
 * network of their own. The gateway is the only writer, so the pending set is kept in memory (filled from the folder
 * at the first start, oldest first).
 *
 * `safeReturnPath`: where the browser goes after the login — only a path on this site (`/…`, not `//` or `/\`, no
 * control characters or backslashes, dot segments resolved first, at most 2048 characters, never back into
 * `/_/auth/`, `/_/signin` or `/_/signup`); anything else is `/`. It limits its input, not its output (percent-encoding can grow a path past 2048
 * characters), so it runs once per return: a login record keeps its result, and the callback answers that as kept.
 * `signedInLocation`: that path for a signed-in user, `/` becoming `/<login>/` — where a password sign-in goes, and
 * where "Sign in" sends a browser that is already signed in (spec §13.3).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Clock } from '../contracts';
import { ensurePrivateDir, errCode, readIfExists, removeIfExists, writeFileAtomic, type Owner } from './files';
import { ipHierarchy, ipRateKey, type IpLevel, type IpPrefix } from './rateLimit';

export const LOGIN_TTL_MS = 10 * 60 * 1000;
const COOKIE_RE = /^[A-Za-z0-9_-]{43}$/;
const SWEEP_EVERY_MS = 60_000;
export const MAX_PENDING_LOGINS = 10_000;

/**
 * Pending records per network level: above twice the `login` rate limit's capacity at that level (what a network can
 * start in a record's 10 minutes), so only a flood reaches them.
 */
export const PENDING_PER_NETWORK: Readonly<Record<IpLevel, number>> = {
  'v6/64': 50,
  'v6/56': 500,
  'v6/48': 2500,
  v4: 50,
  'v4/24': 500,
  other: 50,
};

/** The network of records an older gateway wrote without `client`. */
const NO_CLIENT: IpPrefix[] = [{ level: 'other', key: '(no client)' }];

export interface LoginRecord {
  schema: 1;
  /** SHA-256 hex of the state. */
  stateHash: string;
  codeVerifier: string;
  returnTo: string;
  createdAt: number;
  expiresAt: number;
  /** The client's IPv6 /64 or IPv4 address (`ipRateKey`), for the per-network caps. */
  client?: string;
}

/** The network levels of a stored `client` (`2001:db8:1:2::/64` or an IPv4 address). */
export function levelsOfClient(client: unknown): IpPrefix[] {
  if (typeof client !== 'string' || client === '' || client.length > 128) return NO_CLIENT;
  return ipHierarchy(client.endsWith('::/64') ? client.slice(0, -3) : client);
}

export interface Group {
  level: IpLevel | null;
  n: number;
  kids: Map<string, Group>;
  /** Records whose path ends here, oldest first. */
  files: Set<string>;
}

const newGroup = (level: IpLevel | null): Group => ({ level, n: 0, kids: new Map(), files: new Set() });

/** The pending records as a tree of networks (see the module header). */
export class PendingTree {
  readonly root = newGroup(null);
  private readonly paths = new Map<string, { groups: Group[]; keys: string[] }>();

  get size(): number {
    return this.root.n;
  }

  has(file: string): boolean {
    return this.paths.has(file);
  }

  files(): string[] {
    return [...this.paths.keys()];
  }

  /** Add a record; → the groups on its path (widest first). */
  add(file: string, levels: IpPrefix[]): Group[] {
    if (this.paths.has(file)) return this.paths.get(file)!.groups;
    let g = this.root;
    const groups: Group[] = [];
    for (const l of levels) {
      let k = g.kids.get(l.key);
      if (!k) g.kids.set(l.key, (k = newGroup(l.level)));
      groups.push(k);
      g = k;
    }
    g.files.add(file);
    this.root.n++;
    for (const x of groups) x.n++;
    this.paths.set(file, { groups, keys: levels.map((l) => l.key) });
    return groups;
  }

  remove(file: string): boolean {
    const p = this.paths.get(file);
    if (!p) return false;
    this.paths.delete(file);
    this.root.n--;
    for (const x of p.groups) x.n--;
    (p.groups.at(-1) ?? this.root).files.delete(file);
    // drop empty groups, deepest first
    for (let i = p.groups.length - 1; i >= 0; i--) {
      if (p.groups[i].n > 0) break;
      (i === 0 ? this.root : p.groups[i - 1]).kids.delete(p.keys[i]);
    }
    return true;
  }

  /** The record to evict inside `g`: down its busiest part to the oldest record there. */
  victim(g: Group): string | null {
    for (;;) {
      let busiest: Group | null = null;
      for (const k of g.kids.values()) if (!busiest || k.n > busiest.n) busiest = k;
      if (!busiest || g.files.size >= busiest.n) return (g.files.values().next().value as string | undefined) ?? null;
      g = busiest;
    }
  }
}

export function safeReturnPath(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return '/';
  let u: URL;
  try {
    u = new URL(raw, 'https://return.invalid');
  } catch {
    return '/';
  }
  if (u.origin !== 'https://return.invalid') return '/';
  const out = u.pathname + u.search;
  if (!out.startsWith('/') || out.startsWith('//') || out.includes('\\')) return '/';
  // never back into the sign-in itself (no loops): the GitHub login and callback, the password sign-in page and route, the sign-up page
  if (/^\/_\/(?:auth|signin|signup)(?:\/|$)/i.test(u.pathname)) return '/';
  return out;
}

/**
 * Where a signed-in `login` goes for the return `raw` (spec §13.3): `safeReturnPath(raw)`, with `/` → `/<login>/` (the
 * user's dashboard; `login` is a profile's, already lower case). The password sign-in and the "already signed in"
 * redirects of `/_/auth/login` (`auth: password`) and `/_/signin` answer this; the GitHub callback answers its login
 * record's return (already validated — never validated twice) the same way.
 */
export function signedInLocation(raw: string | null | undefined, login: string): string {
  const back = safeReturnPath(raw);
  return back === '/' ? `/${login}/` : back;
}

/** Constant-time comparison of a `state` parameter with the stored SHA-256. */
export function stateMatches(state: string | null | undefined, stateHash: string): boolean {
  if (typeof state !== 'string' || !COOKIE_RE.test(state) || !/^[0-9a-f]{64}$/.test(stateHash)) return false;
  const a = createHash('sha256').update(state).digest();
  return timingSafeEqual(a, Buffer.from(stateHash, 'hex'));
}

export interface LoginRecordStore {
  /** A new record for a client (its IP: the per-network caps; omitted → one network of its own). */
  create(returnTo: string, clientIp?: string): Promise<{ cookieValue: string; state: string; codeChallenge: string }>;
  /** The record (removed: single use), or null when unknown, used or expired. */
  consume(cookieValue: string): Promise<LoginRecord | null>;
  sweep(): Promise<number>;
}

export function createLoginRecordStore(o: {
  dataDir: string;
  clock: Clock;
  owner?: Owner | null;
  maxPending?: number;
  /** Caps per network level (default `PENDING_PER_NETWORK`). */
  perNetwork?: Partial<Record<IpLevel, number>>;
}): LoginRecordStore {
  const dir = path.join(o.dataDir, 'gateway', 'login');
  const fileOf = (cookie: string) => path.join(dir, `${createHash('sha256').update(cookie).digest('hex')}.json`);
  const maxPending = o.maxPending ?? MAX_PENDING_LOGINS;
  const caps: Record<IpLevel, number> = { ...PENDING_PER_NETWORK, ...o.perNetwork };
  let lastSweep = Number.NEGATIVE_INFINITY;
  const pending = new PendingTree();

  async function sweep(): Promise<number> {
    const now = o.clock.now();
    lastSweep = now;
    const before = new Set(pending.files());
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch (e) {
      if (errCode(e) === 'ENOENT') return 0;
      throw e;
    }
    let n = 0;
    const found = new Set<string>();
    const unknown: { file: string; createdAt: number; client: unknown }[] = [];
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      let expired = true;
      let createdAt = 0;
      let client: unknown;
      try {
        const rec = JSON.parse((await readIfExists(file))?.toString('utf8') ?? 'null') as Partial<LoginRecord> | null;
        expired = !rec || typeof rec.expiresAt !== 'number' || now >= rec.expiresAt;
        createdAt = typeof rec?.createdAt === 'number' ? rec.createdAt : 0;
        client = rec?.client;
      } catch {
        expired = true;
      }
      if (expired) {
        if (await removeIfExists(file)) n++;
        continue;
      }
      found.add(file);
      if (!pending.has(file)) unknown.push({ file, createdAt, client });
    }
    // forget what is gone (only what was pending before the folder was read: a record made meanwhile stays)
    for (const f of before) if (!found.has(f)) pending.remove(f);
    // records left by an earlier gateway: oldest first
    for (const u of unknown.sort((a, b) => a.createdAt - b.createdAt)) pending.add(u.file, levelsOfClient(u.client));
    return n;
  }

  async function evict(g: Group): Promise<boolean> {
    const file = pending.victim(g);
    if (file === null) return false;
    pending.remove(file);
    await removeIfExists(file).catch(() => false);
    return true;
  }

  async function evictOverCaps(groups: Group[]): Promise<void> {
    // the narrowest network first: a /64 over its cap loses its own records before its /56 is looked at
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      while (g.level !== null && g.n > caps[g.level]) if (!(await evict(g))) break;
    }
    while (pending.size > maxPending) if (!(await evict(pending.root))) break;
  }

  return {
    sweep,

    async create(returnTo, clientIp) {
      const now = o.clock.now();
      if (now - lastSweep >= SWEEP_EVERY_MS) await sweep().catch(() => 0);
      const cookieValue = randomBytes(32).toString('base64url');
      const state = randomBytes(32).toString('base64url');
      const codeVerifier = randomBytes(64).toString('base64url');
      const client = clientIp === undefined ? undefined : ipRateKey(clientIp).slice(0, 128);
      const rec: LoginRecord = {
        schema: 1,
        stateHash: createHash('sha256').update(state).digest('hex'),
        codeVerifier,
        returnTo: safeReturnPath(returnTo),
        createdAt: now,
        expiresAt: now + LOGIN_TTL_MS,
        ...(client !== undefined ? { client } : {}),
      };
      await ensurePrivateDir(dir, o.owner);
      const file = fileOf(cookieValue);
      await writeFileAtomic(file, JSON.stringify(rec) + '\n', { owner: o.owner });
      await evictOverCaps(pending.add(file, levelsOfClient(client)));
      return { cookieValue, state, codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url') };
    },

    async consume(cookieValue) {
      if (typeof cookieValue !== 'string' || !COOKIE_RE.test(cookieValue)) return null;
      const file = fileOf(cookieValue);
      pending.remove(file);
      const buf = await readIfExists(file);
      if (!buf) return null;
      // Whoever removes the file owns the record; everyone else lost the race.
      if (!(await removeIfExists(file))) return null;
      let rec: LoginRecord;
      try {
        rec = JSON.parse(buf.toString('utf8')) as LoginRecord;
      } catch {
        return null;
      }
      if (rec?.schema !== 1 || typeof rec.expiresAt !== 'number' || typeof rec.codeVerifier !== 'string' || typeof rec.stateHash !== 'string') return null;
      if (o.clock.now() >= rec.expiresAt) return null;
      return rec;
    },
  };
}
