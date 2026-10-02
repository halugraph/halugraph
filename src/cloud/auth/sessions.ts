/**
 * Gateway sessions (spec §13.3). The cookie value is 32 random bytes (base64url, 43 characters); only its SHA-256
 * names the file `data_dir/gateway/sessions/<sha256 hex>.json` (0600), so the raw value is never stored. A file
 * holds `{schema, publicId, userId, createdAt, lastUsedAt, ip?, country?, userAgent?}`; `publicId` is a separate
 * random id shown in the dashboard and used to end one session.
 *
 * * Idle expiry `sessions.idle_hours` (72 h) and absolute expiry `sessions.absolute_days` (14 days); `get()`
 *   rechecks both on every request and moves `lastUsedAt`, writing it at most every 5 minutes.
 * * At most `sessions.per_user` (20) per user: creating one more ends the oldest (reason `cap`).
 * * `onEnded` hears every end this store makes (logout, expiry found by `get` / `list` / `sweepExpired`, revoked,
 *   end-all, admin, cap) — the gateway closes the session's WebSockets and drops its GitHub token.
 * * Files are the truth (a restarted gateway keeps its sessions); the gateway is their only writer. Work on one
 *   session is serialized in-process, so a touch can never bring back a session that was just ended.
 * * Who holds which session file is kept in memory (a file's user and public id never change): `endAllFor`, `end`
 *   and `usersWithSessions` list the folder and read only files they have not seen, so the 5 s revocation sweep
 *   costs one directory listing, not a read of every session per former user.
 * * `peek(publicId)` (spec §13.7 Preview access: is a preview cookie's session still alive?) reads a session **without
 *   touching it** — never `lastUsedAt`, never the file. Its file comes from the same in-memory index (filled by
 *   `create`, `get` and the listings), so it costs one map look-up and one file read; an id the index has not seen
 *   (after a gateway start) lists the folder once, as `end` does. An expired session is ended (`onEnded` with
 *   `expired`, once); an ended or unknown one is null.
 */
import { createHash, randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Clock, CloudConfig, SessionEndReason, SessionRecord, SessionStore } from '../contracts';
import { cleanText, ensurePrivateDir, errCode, KeyedMutex, readIfExists, removeIfExists, writeFileAtomic, type Owner } from './files';

export const SESSION_TOUCH_MS = 5 * 60 * 1000;
const COOKIE_RE = /^[A-Za-z0-9_-]{43}$/;
const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const FILE_RE = /^[0-9a-f]{64}\.json$/;
const HOUR = 3_600_000;

interface StoredSession {
  schema: 1;
  publicId: string;
  userId: number;
  createdAt: number;
  lastUsedAt: number;
  ip?: string;
  country?: string;
  userAgent?: string;
}

export interface SessionStoreOptions {
  dataDir: string;
  clock: Clock;
  config: Pick<CloudConfig, 'sessions'>;
  owner?: Owner | null;
  log?: (line: string) => void;
}

export function hashCookie(cookieValue: string): string {
  return createHash('sha256').update(cookieValue).digest('hex');
}

function parseStored(raw: unknown): StoredSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (s.schema !== 1 || typeof s.publicId !== 'string' || !PUBLIC_ID_RE.test(s.publicId)) return null;
  if (typeof s.userId !== 'number' || !Number.isSafeInteger(s.userId) || s.userId < 1) return null;
  if (typeof s.createdAt !== 'number' || typeof s.lastUsedAt !== 'number') return null;
  return s as unknown as StoredSession;
}

export interface LocalSessionStore extends SessionStore {
  /** End every expired session (the gateway runs it hourly); → how many. */
  sweepExpired(): Promise<number>;
  /** The users that hold at least one session file (expired ones included until they are swept). */
  usersWithSessions(): Promise<Set<number>>;
  readonly dir: string;
}

export function createSessionStore(o: SessionStoreOptions): LocalSessionStore {
  const dir = path.join(o.dataDir, 'gateway', 'sessions');
  const idleMs = o.config.sessions.idleHours * HOUR;
  const absoluteMs = o.config.sessions.absoluteDays * 24 * HOUR;
  const perUser = o.config.sessions.perUser;
  const listeners = new Set<(r: SessionRecord, why: SessionEndReason) => void>();
  const locks = new KeyedMutex();
  const fileOf = (hash: string) => path.join(dir, `${hash}.json`);

  const expiresAt = (s: StoredSession) => Math.min(s.lastUsedAt + idleMs, s.createdAt + absoluteMs);

  function toRecord(s: StoredSession): SessionRecord {
    const r: SessionRecord = { publicId: s.publicId, userId: s.userId, createdAt: s.createdAt, lastUsedAt: s.lastUsedAt, expiresAt: expiresAt(s) };
    if (s.ip !== undefined) r.ip = s.ip;
    if (s.country !== undefined) r.country = s.country;
    if (s.userAgent !== undefined) r.userAgent = s.userAgent;
    return r;
  }

  function emit(r: SessionRecord, why: SessionEndReason): void {
    for (const cb of [...listeners]) {
      try {
        cb(r, why);
      } catch (e) {
        o.log?.(`sessions: an end listener failed: ${(e as Error).message}`);
      }
    }
  }

  async function readStored(hash: string): Promise<StoredSession | null> {
    const buf = await readIfExists(fileOf(hash));
    if (!buf) return null;
    try {
      return parseStored(JSON.parse(buf.toString('utf8')));
    } catch {
      return null;
    }
  }

  async function write(hash: string, s: StoredSession): Promise<void> {
    await ensurePrivateDir(dir, o.owner);
    await writeFileAtomic(fileOf(hash), JSON.stringify(s) + '\n', { owner: o.owner });
  }

  /** Remove under the session's lock; emits only when this call removed it. */
  function endHash(hash: string, why: SessionEndReason): Promise<boolean> {
    return locks.run(hash, async () => {
      const s = await readStored(hash);
      const removed = await removeIfExists(fileOf(hash));
      if (removed && s) emit(toRecord(s), why);
      return removed;
    });
  }

  async function scan(): Promise<{ hash: string; s: StoredSession }[]> {
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch (e) {
      if (errCode(e) === 'ENOENT') return [];
      throw e;
    }
    const out: { hash: string; s: StoredSession }[] = [];
    for (const n of names) {
      if (!FILE_RE.test(n)) continue;
      const hash = n.slice(0, 64);
      const s = await readStored(hash);
      if (s) out.push({ hash, s });
    }
    return out;
  }

  /** Session file → its user and public id (both fixed for a file's life). */
  const known = new Map<string, { userId: number; publicId: string }>();
  /** Public id → session file (`peek`), kept with `known`. */
  const byPublicId = new Map<string, string>();
  const unreadable = new Set<string>();
  const remember = (hash: string, s: Pick<StoredSession, 'userId' | 'publicId'>) => {
    known.set(hash, { userId: s.userId, publicId: s.publicId });
    byPublicId.set(s.publicId, hash);
  };

  /** List the folder; read only the files not seen before. */
  async function index(): Promise<Map<string, { userId: number; publicId: string }>> {
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch (e) {
      if (errCode(e) !== 'ENOENT') throw e;
      names = [];
    }
    const seen = new Set<string>();
    for (const n of names) {
      if (!FILE_RE.test(n)) continue;
      const hash = n.slice(0, 64);
      seen.add(hash);
      if (known.has(hash) || unreadable.has(hash)) continue;
      const s = await readStored(hash);
      if (s) remember(hash, s);
      else unreadable.add(hash);
    }
    for (const [k, m] of [...known]) {
      if (seen.has(k)) continue;
      known.delete(k);
      if (byPublicId.get(m.publicId) === k) byPublicId.delete(m.publicId);
    }
    for (const k of [...unreadable]) if (!seen.has(k)) unreadable.delete(k);
    return known;
  }

  /** The user's live sessions, newest first; expired ones are ended on the way. */
  async function live(userId?: number): Promise<{ hash: string; s: StoredSession }[]> {
    const now = o.clock.now();
    const out: { hash: string; s: StoredSession }[] = [];
    for (const x of await scan()) {
      if (userId !== undefined && x.s.userId !== userId) continue;
      if (now >= expiresAt(x.s)) await endHash(x.hash, 'expired');
      else out.push(x);
    }
    return out.sort((a, b) => b.s.createdAt - a.s.createdAt || (a.s.publicId < b.s.publicId ? -1 : 1));
  }

  return {
    dir,

    async create(userId, meta) {
      if (!Number.isSafeInteger(userId) || userId < 1) throw new Error(`invalid user id ${userId}`);
      const now = o.clock.now();
      const cookieValue = randomBytes(32).toString('base64url');
      const hash = hashCookie(cookieValue);
      const stored: StoredSession = { schema: 1, publicId: randomBytes(16).toString('base64url'), userId, createdAt: now, lastUsedAt: now };
      const ip = cleanText(meta.ip, 64);
      const country = typeof meta.country === 'string' && /^[A-Z0-9]{2}$/.test(meta.country) ? meta.country : undefined;
      const userAgent = cleanText(meta.userAgent, 256);
      if (ip !== undefined) stored.ip = ip;
      if (country !== undefined) stored.country = country;
      if (userAgent !== undefined) stored.userAgent = userAgent;
      await locks.run(hash, () => write(hash, stored));
      remember(hash, stored);
      // The new session always stays; the oldest others end (ties: whatever order, never the new one).
      const others = (await live(userId)).filter((x) => x.hash !== hash);
      for (const x of others.slice(Math.max(0, perUser - 1))) await endHash(x.hash, 'cap');
      return { cookieValue, record: toRecord(stored) };
    },

    async get(cookieValue) {
      if (typeof cookieValue !== 'string' || !COOKIE_RE.test(cookieValue)) return null;
      const hash = hashCookie(cookieValue);
      let ended: StoredSession | null = null;
      const r = await locks.run(hash, async () => {
        const s = await readStored(hash);
        if (!s) return null;
        remember(hash, s);
        const now = o.clock.now();
        if (now >= expiresAt(s)) {
          if (await removeIfExists(fileOf(hash))) ended = s;
          return null;
        }
        if (now - s.lastUsedAt >= SESSION_TOUCH_MS) {
          const next = { ...s, lastUsedAt: now };
          await write(hash, next);
          return toRecord(next);
        }
        return toRecord(s);
      });
      if (ended) emit(toRecord(ended), 'expired');
      return r;
    },

    async peek(publicId) {
      if (typeof publicId !== 'string' || !PUBLIC_ID_RE.test(publicId)) return null;
      let hash = byPublicId.get(publicId);
      if (hash === undefined) {
        await index();
        hash = byPublicId.get(publicId);
        if (hash === undefined) return null;
      }
      const h = hash;
      let ended: StoredSession | null = null;
      const r = await locks.run(h, async () => {
        const s = await readStored(h);
        if (!s || s.publicId !== publicId) return null;
        if (o.clock.now() >= expiresAt(s)) {
          if (await removeIfExists(fileOf(h))) ended = s;
          return null;
        }
        return toRecord(s);
      });
      if (ended) emit(toRecord(ended), 'expired');
      return r;
    },

    async end(publicId, why) {
      for (const [hash, m] of [...(await index())]) if (m.publicId === publicId) await endHash(hash, why);
    },

    async endAllFor(userId, why) {
      let n = 0;
      for (const [hash, m] of [...(await index())]) if (m.userId === userId && (await endHash(hash, why))) n++;
      return n;
    },

    async usersWithSessions() {
      return new Set([...(await index()).values()].map((m) => m.userId));
    },

    async list(userId) {
      return (await live(userId)).map((x) => toRecord(x.s));
    },

    onEnded(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    async sweepExpired() {
      const now = o.clock.now();
      let n = 0;
      for (const x of await scan()) if (now >= expiresAt(x.s) && (await endHash(x.hash, 'expired'))) n++;
      return n;
    },
  };
}
