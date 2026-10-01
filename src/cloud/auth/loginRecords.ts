/**
 * Login records (spec §13.3): `GET /_/auth/login` makes one — a `state` (32 random bytes), a PKCE `code_verifier`
 * (64 random bytes; the challenge is its SHA-256, `S256`), the validated `return` path, 10 minutes — and the
 * browser holds only its id in the login cookie. Stored as `data_dir/gateway/login/<sha256(id)>.json` (0600) with
 * the state's SHA-256, never the raw id or state. `consume` is single use: the first caller removes the file and
 * every other caller (a replay, a concurrent second tab) gets null; an expired record is removed and refused.
 *
 * `safeReturnPath`: where the browser goes after the login — only a path on this site (`/…`, not `//` or `/\`, no
 * control characters or backslashes, dot segments resolved first, at most 2048 characters, never back into
 * `/_/auth/`); anything else is `/`.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Clock } from '../contracts';
import { ensurePrivateDir, errCode, readIfExists, removeIfExists, writeFileAtomic, type Owner } from './files';

export const LOGIN_TTL_MS = 10 * 60 * 1000;
const COOKIE_RE = /^[A-Za-z0-9_-]{43}$/;
const SWEEP_EVERY_MS = 60_000;

export interface LoginRecord {
  schema: 1;
  /** SHA-256 hex of the state. */
  stateHash: string;
  codeVerifier: string;
  returnTo: string;
  createdAt: number;
  expiresAt: number;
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
  if (/^\/_\/auth(?:\/|$)/i.test(u.pathname)) return '/';
  return out;
}

/** Constant-time comparison of a `state` parameter with the stored SHA-256. */
export function stateMatches(state: string | null | undefined, stateHash: string): boolean {
  if (typeof state !== 'string' || !COOKIE_RE.test(state) || !/^[0-9a-f]{64}$/.test(stateHash)) return false;
  const a = createHash('sha256').update(state).digest();
  return timingSafeEqual(a, Buffer.from(stateHash, 'hex'));
}

export interface LoginRecordStore {
  create(returnTo: string): Promise<{ cookieValue: string; state: string; codeChallenge: string }>;
  /** The record (removed: single use), or null when unknown, used or expired. */
  consume(cookieValue: string): Promise<LoginRecord | null>;
  sweep(): Promise<number>;
}

export function createLoginRecordStore(o: { dataDir: string; clock: Clock; owner?: Owner | null }): LoginRecordStore {
  const dir = path.join(o.dataDir, 'gateway', 'login');
  const fileOf = (cookie: string) => path.join(dir, `${createHash('sha256').update(cookie).digest('hex')}.json`);
  let lastSweep = Number.NEGATIVE_INFINITY;

  async function sweep(): Promise<number> {
    const now = o.clock.now();
    lastSweep = now;
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch (e) {
      if (errCode(e) === 'ENOENT') return 0;
      throw e;
    }
    let n = 0;
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      let expired = true;
      try {
        const rec = JSON.parse((await readIfExists(file))?.toString('utf8') ?? 'null') as Partial<LoginRecord> | null;
        expired = !rec || typeof rec.expiresAt !== 'number' || now >= rec.expiresAt;
      } catch {
        expired = true;
      }
      if (expired && (await removeIfExists(file))) n++;
    }
    return n;
  }

  return {
    sweep,

    async create(returnTo) {
      const now = o.clock.now();
      if (now - lastSweep >= SWEEP_EVERY_MS) await sweep().catch(() => 0);
      const cookieValue = randomBytes(32).toString('base64url');
      const state = randomBytes(32).toString('base64url');
      const codeVerifier = randomBytes(64).toString('base64url');
      const rec: LoginRecord = {
        schema: 1,
        stateHash: createHash('sha256').update(state).digest('hex'),
        codeVerifier,
        returnTo: safeReturnPath(returnTo),
        createdAt: now,
        expiresAt: now + LOGIN_TTL_MS,
      };
      await ensurePrivateDir(dir, o.owner);
      await writeFileAtomic(fileOf(cookieValue), JSON.stringify(rec) + '\n', { owner: o.owner });
      return { cookieValue, state, codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url') };
    },

    async consume(cookieValue) {
      if (typeof cookieValue !== 'string' || !COOKIE_RE.test(cookieValue)) return null;
      const file = fileOf(cookieValue);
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
