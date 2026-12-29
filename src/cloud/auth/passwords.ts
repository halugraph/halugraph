/**
 * Password hashes for `auth: password` (spec §13.3 Password sign-in): the ACL file is also the password file, and
 * each entry's `password` is a scrypt hash (`node:crypto`):
 *
 *   scrypt$<N>$<r>$<p>$<salt base64>$<hash base64>
 *
 * * Made with N = 32768, r = 8, p = 1 (`DEFAULT_PASSWORD_PARAMS`), a 16-byte random salt and a 32-byte hash —
 *   `scrypt(NFC(password) as UTF-8, salt, 32, {N, r, p})`, so any scrypt tool can make one. Salt and hash are
 *   standard base64 with padding, in their canonical spelling.
 * * `parsePasswordHash` accepts N a power of two from 2^14 to 2^20, r 8–16, p 1, and at most `MAX_CHECK_MEMORY_BYTES`
 *   (256 MiB) of scrypt memory per check (≈ 128 · N · r: N 2^18 with r 8, N 2^17 with r 16), so the gateway's
 *   checks stay well inside its `MemoryMax=2G`. p is 1 because it adds CPU without memory (N 2^18, r 8, p 4 costs
 *   ~2 s a check) and the dummy hash of an unknown login copies the ACL's usual parameters: the bounds keep what one
 *   stranger's attempt costs near what a real hash costs. Anything else makes the ACL invalid (`acl.ts`). Its errors
 *   never contain the hash, its salt or a password.
 * * Passwords are compared in Unicode NFC (a password typed as decomposed characters matches) and must have at least
 *   8 characters and at most 1024 bytes (`passwordProblem`, for `acl passwd`; the sign-in route refuses longer ones).
 * * `createPasswordChecker({concurrency: 2, queue: 32})`: each check costs ~100 ms of CPU and 32 MiB, so at most 2
 *   run at a time — checks run on libuv's thread pool, and a pool full of scrypt would make every file read of the
 *   gateway (sessions, the ACL, the audit log) wait behind them; the gateway also raises the pool to 8 threads — and
 *   32 wait; past that `check` rejects at once with `PasswordCheckerBusy` (the route answers 503 with `Retry-After`).
 *   **`admit()`** takes a place (running or waiting) up front, or answers null when all 2 + 32 are taken: the sign-in
 *   route admits an attempt before it does anything else (before it re-reads the ACL), so a burst is turned away at
 *   once instead of queueing anywhere without a bound; the admission's `check` then waits for a run slot (never
 *   busy), and its place is given back when that check ends or by `release()` (an attempt answered early).
 *   `check(hash | null, password, like?)` verifies against a **dummy hash** with the parameters
 *   `like` (the ones most of the ACL's hashes use, `typicalParams`) when there is no usable hash — an unknown login,
 *   an entry without a password — so every failure does the same work and logins cannot be probed by timing. The
 *   comparison is constant-time. Checks run on libuv's thread pool (`crypto.scrypt`); the sync variants are for the
 *   CLI, the development gateway and the timing test.
 *
 * Never log or audit a password or a hash (spec §13.3).
 */
import { randomBytes, scrypt as scryptCb, scryptSync, timingSafeEqual } from 'node:crypto';

export interface PasswordParams {
  /** CPU / memory cost: a power of two. */
  n: number;
  /** Block size. */
  r: number;
  /** Parallelism. */
  p: number;
}

export interface PasswordHash extends PasswordParams {
  salt: Buffer;
  hash: Buffer;
}

/**
 * Password users' ids (spec §13.3): 2^50 + n, n the user's sequence number (never reused) — far above any GitHub id,
 * so a password entry never matches a GitHub profile and a GitHub entry never matches a password profile.
 */
export const PASSWORD_ID_BASE = 2 ** 50;

/** Whether `id` is a password user's (2^50 + n, n ≥ 1). */
export function isPasswordUserId(id: number): boolean {
  return Number.isSafeInteger(id) && id > PASSWORD_ID_BASE;
}

export const DEFAULT_PASSWORD_PARAMS: Readonly<PasswordParams> = Object.freeze({ n: 32768, r: 8, p: 1 });
export const PASSWORD_SALT_BYTES = 16;
export const PASSWORD_HASH_BYTES = 32;
export const PASSWORD_MIN_CHARS = 8;
export const PASSWORD_MAX_BYTES = 1024;
const MIN_LOG_N = 14;
const MAX_LOG_N = 20;
const R_RANGE = [8, 16] as const;
/** p must be 1: parallelism adds CPU per check without memory (see the module header). */
const P_ONLY = 1;
/** scrypt memory one check may need (2 run at once in a gateway with MemoryMax=2G; also bounds N × r). */
export const MAX_CHECK_MEMORY_BYTES = 256 * 1024 * 1024;
const MAX_HASH_TEXT = 256;
const MIB = 1024 * 1024;

export type HashParse = { ok: true; hash: PasswordHash } | { ok: false; error: string };

/** The memory scrypt needs for `params` (OpenSSL's count: 128·r·(N + 2) + 128·r·p), plus a little room. */
export function scryptMemoryBytes(params: PasswordParams): number {
  return 128 * params.r * (params.n + 2) + 128 * params.r * params.p + 64 * 1024;
}

const isPow2 = (n: number) => Number.isSafeInteger(n) && n > 0 && (n & (n - 1)) === 0;

/** The problem with `params`, or null (the bounds of the module header). */
export function paramsProblem(params: PasswordParams): string | null {
  const { n, r, p } = params;
  if (!isPow2(n) || n < 2 ** MIN_LOG_N || n > 2 ** MAX_LOG_N) return `N must be a power of two from ${2 ** MIN_LOG_N} to ${2 ** MAX_LOG_N}`;
  if (!Number.isInteger(r) || r < R_RANGE[0] || r > R_RANGE[1]) return `r must be a whole number from ${R_RANGE[0]} to ${R_RANGE[1]}`;
  if (p !== P_ONLY) return `p must be ${P_ONLY} (more costs CPU on every check, also for unknown logins)`;
  const need = 128 * n * r;
  if (need > MAX_CHECK_MEMORY_BYTES)
    return `N × r is too large: a check would need ${Math.round(need / MIB)} MiB of memory per check (at most ${MAX_CHECK_MEMORY_BYTES / MIB} MiB)`;
  return null;
}

/** A canonical standard-base64 field of exactly `bytes` bytes, or null. */
function base64Field(s: string, bytes: number): Buffer | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
  const b = Buffer.from(s, 'base64');
  if (b.length !== bytes || b.toString('base64') !== s) return null;
  return b;
}

const HOW = `a hash like scrypt$${DEFAULT_PASSWORD_PARAMS.n}$${DEFAULT_PASSWORD_PARAMS.r}$${DEFAULT_PASSWORD_PARAMS.p}$<salt>$<hash> (made by halugraph-cloud acl passwd or acl hash)`;

/** Parse a stored hash (see the module header). Errors never contain the text. */
export function parsePasswordHash(text: unknown): HashParse {
  if (typeof text !== 'string') return { ok: false, error: `password must be ${HOW}` };
  if (text.length > MAX_HASH_TEXT) return { ok: false, error: `password is too long to be ${HOW}` };
  const parts = text.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return { ok: false, error: `password must be ${HOW}` };
  const num = (s: string) => (/^[1-9][0-9]{0,8}$/.test(s) ? Number(s) : NaN);
  const params = { n: num(parts[1]), r: num(parts[2]), p: num(parts[3]) };
  const problem = paramsProblem(params);
  if (problem) return { ok: false, error: `password: ${problem}` };
  const salt = base64Field(parts[4], PASSWORD_SALT_BYTES);
  if (!salt) return { ok: false, error: `password: the salt must be ${PASSWORD_SALT_BYTES} bytes in standard base64 (${HOW})` };
  const hash = base64Field(parts[5], PASSWORD_HASH_BYTES);
  if (!hash) return { ok: false, error: `password: the hash must be ${PASSWORD_HASH_BYTES} bytes in standard base64 (${HOW})` };
  return { ok: true, hash: { ...params, salt, hash } };
}

export function formatPasswordHash(h: PasswordHash): string {
  return `scrypt$${h.n}$${h.r}$${h.p}$${h.salt.toString('base64')}$${h.hash.toString('base64')}`;
}

/** Why `password` cannot be set (acl passwd, acl hash), or null. */
export function passwordProblem(password: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(password)) return 'the password must not contain control characters (a sign-in form could not send them)';
  if ([...password.normalize('NFC')].length < PASSWORD_MIN_CHARS) return `the password must have at least ${PASSWORD_MIN_CHARS} characters`;
  if (passwordBytes(password).length > PASSWORD_MAX_BYTES) return `the password must have at most ${PASSWORD_MAX_BYTES} bytes`;
  return null;
}

/** The bytes scrypt sees: NFC, UTF-8. */
function passwordBytes(password: string): Buffer {
  return Buffer.from(password.normalize('NFC'), 'utf8');
}

export interface HashOptions extends Partial<PasswordParams> {
  /** Tests only: a fixed salt. */
  salt?: Uint8Array;
}

function hashInput(password: string, o: HashOptions): { params: PasswordParams; salt: Buffer; bytes: Buffer } {
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  const params = { n: o.n ?? DEFAULT_PASSWORD_PARAMS.n, r: o.r ?? DEFAULT_PASSWORD_PARAMS.r, p: o.p ?? DEFAULT_PASSWORD_PARAMS.p };
  const bad = paramsProblem(params);
  if (bad) throw new Error(bad);
  const salt = o.salt ? Buffer.from(o.salt) : randomBytes(PASSWORD_SALT_BYTES);
  if (salt.length !== PASSWORD_SALT_BYTES) throw new Error(`the salt must have ${PASSWORD_SALT_BYTES} bytes`);
  return { params, salt, bytes: passwordBytes(password) };
}

/** The derivation (`crypto.scrypt` on libuv's thread pool; injected in tests). */
export type Derive = (password: Buffer, salt: Buffer, keylen: number, params: PasswordParams) => Promise<Buffer>;

const scryptOptions = (params: PasswordParams) => ({ N: params.n, r: params.r, p: params.p, maxmem: scryptMemoryBytes(params) });

export const scryptDerive: Derive = (password, salt, keylen, params) =>
  new Promise((resolve, reject) => scryptCb(password, salt, keylen, scryptOptions(params), (e, key) => (e ? reject(e) : resolve(key))));

const deriveSync = (password: Buffer, salt: Buffer, keylen: number, params: PasswordParams): Buffer => scryptSync(password, salt, keylen, scryptOptions(params));

/** A new hash of `password` (random salt, `DEFAULT_PASSWORD_PARAMS` unless given). */
export async function hashPassword(password: string, o: HashOptions = {}): Promise<string> {
  const { params, salt, bytes } = hashInput(password, o);
  const hash = await scryptDerive(bytes, salt, PASSWORD_HASH_BYTES, params);
  return formatPasswordHash({ ...params, salt, hash });
}

export function hashPasswordSync(password: string, o: HashOptions = {}): string {
  const { params, salt, bytes } = hashInput(password, o);
  return formatPasswordHash({ ...params, salt, hash: deriveSync(bytes, salt, PASSWORD_HASH_BYTES, params) });
}

/** What one check derives and compares — the same steps whether or not there is a usable hash. */
interface Attempt {
  params: PasswordParams;
  salt: Buffer;
  expected: Buffer;
  bytes: Buffer;
  /** False when the check runs against a dummy (no usable hash, a password over the limit): never a match. */
  real: boolean;
}

function attempt(stored: string | PasswordHash | null | undefined, password: string, like: PasswordParams = DEFAULT_PASSWORD_PARAMS): Attempt {
  const parsed = stored === null || stored === undefined ? null : typeof stored === 'string' ? parsePasswordHash(stored) : { ok: true as const, hash: stored };
  const h = parsed?.ok ? parsed.hash : null;
  const raw = typeof password === 'string' ? password : '';
  const fits = Buffer.byteLength(raw, 'utf8') <= PASSWORD_MAX_BYTES * 4;
  const bytes = fits ? passwordBytes(raw) : Buffer.alloc(0);
  const usable = h !== null && fits && bytes.length <= PASSWORD_MAX_BYTES;
  const dummyParams = paramsProblem(like) === null ? like : DEFAULT_PASSWORD_PARAMS;
  return {
    params: h ? { n: h.n, r: h.r, p: h.p } : { n: dummyParams.n, r: dummyParams.r, p: dummyParams.p },
    salt: h ? h.salt : randomBytes(PASSWORD_SALT_BYTES),
    expected: h ? h.hash : randomBytes(PASSWORD_HASH_BYTES),
    bytes: usable ? bytes : bytes.subarray(0, PASSWORD_MAX_BYTES),
    real: usable,
  };
}

const matches = (a: Attempt, derived: Buffer): boolean => derived.length === a.expected.length && timingSafeEqual(derived, a.expected) && a.real;

/** Whether `password` matches `stored` (a hash that does not parse never does). */
export async function verifyPassword(stored: string | PasswordHash | null, password: string, like?: PasswordParams): Promise<boolean> {
  const a = attempt(stored, password, like);
  return matches(a, await scryptDerive(a.bytes, a.salt, PASSWORD_HASH_BYTES, a.params));
}

export function verifyPasswordSync(stored: string | PasswordHash | null, password: string, like?: PasswordParams): boolean {
  const a = attempt(stored, password, like);
  return matches(a, deriveSync(a.bytes, a.salt, PASSWORD_HASH_BYTES, a.params));
}

/**
 * The parameters most of `hashes` use (ties: the costlier), for the dummy hash of an unknown login; the defaults
 * when none parses.
 */
export function typicalParams(hashes: readonly (string | undefined)[]): PasswordParams {
  const counts = new Map<string, { params: PasswordParams; n: number }>();
  for (const h of hashes) {
    const p = parsePasswordHash(h);
    if (!p.ok) continue;
    const key = `${p.hash.n}:${p.hash.r}:${p.hash.p}`;
    const c = counts.get(key) ?? { params: { n: p.hash.n, r: p.hash.r, p: p.hash.p }, n: 0 };
    c.n++;
    counts.set(key, c);
  }
  let best: { params: PasswordParams; n: number } | null = null;
  const cost = (p: PasswordParams) => p.n * p.r * p.p;
  for (const c of counts.values()) if (!best || c.n > best.n || (c.n === best.n && cost(c.params) > cost(best.params))) best = c;
  return best ? best.params : { ...DEFAULT_PASSWORD_PARAMS };
}

export class PasswordCheckerBusy extends Error {
  constructor() {
    super('password checks are busy; try again in a moment');
    this.name = 'PasswordCheckerBusy';
  }
}

/** A place in the checker, taken by `admit()` before the attempt does anything else (see the module header). */
export interface PasswordAdmission {
  /** The check (at most once; waits for a run slot, never busy); gives the place back when it ends. */
  check(stored: string | null, password: string, like?: PasswordParams): Promise<boolean>;
  /**
   * *(spec §13.3 Sign-up with a CD-Key)* The hash of a new password, made in this place instead of a check: sign-ups share the
   * sign-ins' limit on concurrent scrypt. One place does one of the two, once.
   */
  hash(password: string): Promise<string>;
  /** Give the place back without a check (idempotent; after the check it changes nothing). */
  release(): void;
}

export interface PasswordChecker {
  /**
   * Whether `password` matches `stored`; with no usable hash, the same work against a dummy hash with the parameters
   * `like` (→ false). Rejects with `PasswordCheckerBusy` at once when `concurrency` checks run and `queue` wait.
   */
  check(stored: string | null, password: string, like?: PasswordParams): Promise<boolean>;
  /** A place for one check (`concurrency` + `queue` in all), or null at once when every place is taken. */
  admit(): PasswordAdmission | null;
  /** `running`: deriving now; `waiting`: admitted and not running (waiting for a slot, or not checking yet). */
  stats(): { running: number; waiting: number };
}

export interface PasswordCheckerOptions {
  /** Checks at a time (default 2). */
  concurrency?: number;
  /** Checks that may wait (default 32). */
  queue?: number;
  derive?: Derive;
}

export const PASSWORD_CHECK_CONCURRENCY = 2;
export const PASSWORD_CHECK_QUEUE = 32;

export function createPasswordChecker(o: PasswordCheckerOptions = {}): PasswordChecker {
  const concurrency = Math.max(1, o.concurrency ?? PASSWORD_CHECK_CONCURRENCY);
  const queueMax = Math.max(0, o.queue ?? PASSWORD_CHECK_QUEUE);
  const derive = o.derive ?? scryptDerive;
  /** Places taken (running + waiting): at most concurrency + queueMax. */
  let admitted = 0;
  let running = 0;
  const waiting: (() => void)[] = [];

  /** A run slot; an admitted check waits for one in order (it has a place, so it is never refused). */
  function slot(): Promise<void> {
    if (running < concurrency) {
      running++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => waiting.push(resolve));
  }
  /** A waiting check takes over the slot of the one that ends. */
  function freeSlot(): void {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }

  function admit(): PasswordAdmission | null {
    if (admitted >= concurrency + queueMax) return null;
    admitted++;
    let released = false;
    let used = false;
    const release = () => {
      if (released) return;
      released = true;
      admitted--;
    };
    /** Use the place: `fn` in a run slot, then both are given back. */
    const once = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (used || released) throw new Error('a password admission checks once');
      used = true;
      try {
        await slot();
        try {
          return await fn();
        } finally {
          freeSlot();
        }
      } finally {
        release();
      }
    };
    return {
      check: (stored, password, like) =>
        once(async () => {
          const a = attempt(stored, password, like);
          return matches(a, await derive(a.bytes, a.salt, PASSWORD_HASH_BYTES, a.params));
        }),
      hash: (password) =>
        once(async () => {
          const { params, salt, bytes } = hashInput(password, {});
          return formatPasswordHash({ ...params, salt, hash: await derive(bytes, salt, PASSWORD_HASH_BYTES, params) });
        }),
      release,
    };
  }

  return {
    async check(stored, password, like) {
      const a = admit();
      if (!a) throw new PasswordCheckerBusy();
      return a.check(stored, password, like);
    },
    admit,
    stats: () => ({ running, waiting: admitted - running }),
  };
}
