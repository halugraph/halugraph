/**
 * The connected assistants (spec §13.19 Scopes and tokens): one file per connection, `data_dir/gateway/assistants/<id>.json` (0600,
 * written atomically, the folder made with the first one), read into memory once at start. A store of its own, so a token can never act
 * as a browser session. Tokens are kept as SHA-256 only.
 *
 * **Tokens.** An access token (`hga_`, 1 hour) and a refresh token (`hgr_`, 30 days unused, 90 days after connecting at the latest).
 * Every refresh gives a new pair; refreshes of one connection run one at a time. What `find` says of a token:
 *
 * | kind | meaning |
 * |---|---|
 * | `access` | valid |
 * | `expired` | was valid; the assistant must refresh |
 * | `refresh` | the current refresh token |
 * | `previous` | the one before it, within 60 s, while nobody used the pair it was exchanged for: that answer was lost, so it works once more |
 * | `stolen` | a refresh token used before, or any token of a pair that was given out twice: two parties hold it |
 *
 * When `previous` is used again, the pair of the lost answer becomes void. Whoever uses a void token shows that the answer was not lost:
 * a thief and the real assistant are told apart by nobody, so the whole connection ends (`service.ts`).
 *
 * **A used token is never forgotten while its connection lives**: with a full list (`MAX_HASHES`) a refresh is `full` and the connection ends,
 * else a thief could refresh until the theft can no longer be seen.
 *
 * **What ended stays ended, also after a restart.** A file that cannot be removed is overwritten with `ENDED`, and removing it is tried again
 * by `sweep`; when neither works, `end` says so (`fileLeft`). A file that cannot be read at the start (three tries) ends its connection: nobody
 * could see or end it meanwhile, and it must not come back at a later start. A damaged file is logged and left alone; it opens nothing.
 */
import { randomBytes } from 'node:crypto';
import { constants as FS } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AssistantScope } from '../../shared/cloudApi';
import { ensurePrivateDir, errCode, KeyedMutex, removeIfExists, writeFileAtomic } from '../auth/files';
import type { Clock } from '../contracts';
import { random, sha256 } from './pending';
import { CONSENT_VERSIONS, isScope } from './scopes';

const HOUR = 3_600_000;
export const ACCESS_TTL_MS = HOUR;
export const REFRESH_IDLE_MS = 30 * 24 * HOUR;
export const CONNECTION_MAX_MS = 90 * 24 * HOUR;
export const LOST_ANSWER_MS = 60_000;
export const LAST_USED_WRITE_MS = 5 * 60_000;
/** Used and void tokens a connection can have; more than 90 days of hourly refreshes need. */
export const MAX_HASHES = 3000;
/** What stands in the file of an ended connection that could not be removed. */
export const ENDED = '{"schema":1,"ended":true}\n';
/** A file that stays is said again after this long. */
const FILE_LEFT_LOG_MS = 10 * 60_000;
const READ_TRIES = 3;
const READ_RETRY_MS = 50;

const ID_RE = /^[0-9a-f]{16}$/;
export const CONNECTION_FILE_RE = /^[0-9a-f]{16}\.json$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const TOKEN_RE = /^hg[ar]_[A-Za-z0-9_-]{43}$/;

interface HashUntil {
  hash: string;
  until: number;
}

interface Pair {
  access: string;
  accessUntil: number;
  refresh: string;
  refreshUntil: number;
  issuedAt: number;
  /** One of the two was used: the answer that carried them arrived. */
  used: boolean;
}

export interface Connection {
  schema: 1;
  id: string;
  userId: number;
  client: string;
  name: string;
  scopes: AssistantScope[];
  /** What the user agreed to, per scope (scopes.ts). */
  consent: Partial<Record<AssistantScope, number>>;
  createdAt: number;
  lastUsedAt: number | null;
  browser?: string;
  /** The session that approved it. */
  sessionId: string;
  /** SHA-256 of the password hash it was made under; null without passwords. */
  password: string | null;
  current: Pair;
  /** The refresh token `current` was given for. */
  previous: string | null;
  /** Access tokens of earlier pairs: valid until they run out. */
  older: HashUntil[];
  /** Used refresh tokens. */
  spent: HashUntil[];
  /** Tokens of a pair whose answer was taken for lost. */
  void: HashUntil[];
}

export interface Tokens {
  access: string;
  refresh: string;
  expiresInSec: number;
}

export type TokenKind = 'access' | 'expired' | 'refresh' | 'previous' | 'stolen';

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isHash = (v: unknown): v is string => typeof v === 'string' && HASH_RE.test(v);
const isHashList = (v: unknown): v is HashUntil[] => Array.isArray(v) && v.every((h: Partial<HashUntil> | null) => h !== null && typeof h === 'object' && isHash(h.hash) && isTime(h.until));

/** A connection file's content, or null when it is not one. */
export function parseConnection(raw: unknown): Connection | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Connection;
  if (c.schema !== 1 || typeof c.id !== 'string' || !ID_RE.test(c.id) || !Number.isSafeInteger(c.userId) || c.userId < 1) return null;
  if (typeof c.client !== 'string' || typeof c.name !== 'string' || typeof c.sessionId !== 'string') return null;
  if (!Array.isArray(c.scopes) || !c.scopes.every(isScope) || !c.scopes.includes('projects:read') || !c.consent || typeof c.consent !== 'object') return null;
  if (!isTime(c.createdAt) || !(c.lastUsedAt === null || isTime(c.lastUsedAt)) || !(c.password === null || isHash(c.password))) return null;
  if (c.browser !== undefined && typeof c.browser !== 'string') return null;
  const p = c.current;
  if (!p || typeof p !== 'object' || !isHash(p.access) || !isHash(p.refresh) || !isTime(p.accessUntil) || !isTime(p.refreshUntil) || !isTime(p.issuedAt) || typeof p.used !== 'boolean') return null;
  if (!(c.previous === null || isHash(c.previous)) || !isHashList(c.older) || !isHashList(c.spent) || !isHashList(c.void)) return null;
  return c;
}

export interface AssistantStoreOptions {
  dataDir: string;
  clock: Clock;
  log?: (line: string) => void;
  /** For tests. */
  maxHashes?: number;
}

export type AssistantStore = Awaited<ReturnType<typeof openAssistantStore>>;

/** Read the folder (an unreadable one throws: connections nobody can end must not come back later). */
export async function openAssistantStore(o: AssistantStoreOptions) {
  const dir = path.join(o.dataDir, 'gateway', 'assistants');
  const log = o.log ?? (() => {});
  const fileOf = (id: string) => path.join(dir, `${id}.json`);
  const locks = new KeyedMutex();
  const byId = new Map<string, Connection>();
  /** Hash → connection id, of every token a connection remembers. */
  const index = new Map<string, string>();
  /** When `lastUsedAt` was last written. */
  const usedWritten = new Map<string, number>();
  /** Ended connections whose file is still there → when that was last logged (null: it holds no token any more). */
  const undeleted = new Map<string, number | null>();
  const maxHashes = o.maxHashes ?? MAX_HASHES;

  const hashesOf = (c: Connection): string[] => [c.current.access, c.current.refresh, ...(c.previous === null ? [] : [c.previous]), ...[...c.older, ...c.spent, ...c.void].map((h) => h.hash)];
  function put(c: Connection): void {
    const before = byId.get(c.id);
    if (before) for (const h of hashesOf(before)) index.delete(h);
    byId.set(c.id, c);
    for (const h of hashesOf(c)) index.set(h, c.id);
  }
  function forget(id: string): Connection | null {
    const c = byId.get(id);
    if (!c) return null;
    byId.delete(id);
    usedWritten.delete(id);
    for (const h of hashesOf(c)) index.delete(h);
    return c;
  }

  async function write(c: Connection): Promise<void> {
    await ensurePrivateDir(dir);
    await writeFileAtomic(fileOf(c.id), JSON.stringify(c) + '\n');
  }

  function newPair(connectedAt: number): { pair: Pair; tokens: Tokens } {
    const now = o.clock.now();
    const end = connectedAt + CONNECTION_MAX_MS;
    const access = `hga_${random()}`;
    const refresh = `hgr_${random()}`;
    const accessUntil = Math.min(now + ACCESS_TTL_MS, end);
    const pair: Pair = { access: sha256(access), accessUntil, refresh: sha256(refresh), refreshUntil: Math.min(now + REFRESH_IDLE_MS, end), issuedAt: now, used: false };
    return { pair, tokens: { access, refresh, expiresInSec: Math.max(1, Math.floor((accessUntil - now) / 1000)) } };
  }

  function classify(c: Connection, hash: string): TokenKind {
    const now = o.clock.now();
    const p = c.current;
    if (hash === p.access) return now < p.accessUntil ? 'access' : 'expired';
    if (hash === p.refresh) return 'refresh';
    if (hash === c.previous) return !p.used && now < p.issuedAt + LOST_ANSWER_MS ? 'previous' : 'stolen';
    const older = c.older.find((h) => h.hash === hash);
    if (older) return now < older.until ? 'access' : 'expired';
    return 'stolen';
  }

  const ended = (c: Connection): boolean => o.clock.now() >= c.current.refreshUntil;

  /** Overwrite a file that is there, in place: no file can be made in a folder that lets none be removed. */
  async function writeEnded(id: string): Promise<void> {
    const fh = await fsp.open(fileOf(id), FS.O_WRONLY | FS.O_NOFOLLOW);
    try {
      await fh.truncate(0);
      await fh.writeFile(ENDED);
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  /** Remove the file, after any write under way → whether a file that still opens something is left; `retryRemovals` tries again. */
  function remove(id: string): Promise<boolean> {
    return locks.run(id, async () => {
      try {
        await removeIfExists(fileOf(id));
        undeleted.delete(id);
        return false;
      } catch (e) {
        const said = undeleted.get(id);
        if (said === null) return false;
        try {
          await writeEnded(id);
          log(`assistants: ${fileOf(id)} could not be removed, retrying; it holds no token any more: ${(e as Error).message}`);
          undeleted.set(id, null);
          return false;
        } catch {
          const now = o.clock.now();
          const due = said === undefined || now - said >= FILE_LEFT_LOG_MS;
          if (due) log(`assistants: ${fileOf(id)} could not be removed, retrying; until it is gone the ended assistant would work again after a restart: ${(e as Error).message}`);
          undeleted.set(id, due ? now : said);
          return true;
        }
      }
    });
  }

  /** The file's text; null: there is none. */
  async function readFile(file: string): Promise<string | null> {
    for (let i = 1; ; i++) {
      try {
        return await fsp.readFile(file, 'utf8');
      } catch (e) {
        if (errCode(e) === 'ENOENT') return null;
        if (i >= READ_TRIES) throw e;
        await new Promise((r) => setTimeout(r, READ_RETRY_MS));
      }
    }
  }

  let names: string[] = [];
  try {
    names = await fsp.readdir(dir);
  } catch (e) {
    if (errCode(e) !== 'ENOENT') throw e;
  }
  for (const n of names) {
    if (!CONNECTION_FILE_RE.test(n)) continue;
    const id = n.slice(0, 16);
    let text: string | null;
    try {
      text = await readFile(path.join(dir, n));
    } catch (e) {
      log(`assistants: ${path.join(dir, n)} cannot be read; that assistant is disconnected and has to be connected again: ${(e as Error).message}`);
      await remove(id);
      continue;
    }
    if (text === null) continue;
    if (text === ENDED) {
      undeleted.set(id, null);
      continue;
    }
    let c: Connection | null = null;
    try {
      c = parseConnection(JSON.parse(text));
    } catch {
      // damaged: said below
    }
    if (c && c.id === id) put(c);
    else log(`assistants: ${path.join(dir, n)} cannot be used; that assistant has to be connected again`);
  }

  return {
    dir,

    /** Write a new connection → its tokens. It counts from the moment this resolves. */
    async create(n: Pick<Connection, 'userId' | 'client' | 'name' | 'scopes' | 'sessionId' | 'password'> & { id?: string; browser?: string }): Promise<{ connection: Connection; tokens: Tokens }> {
      const now = o.clock.now();
      const { pair, tokens } = newPair(now);
      const connection: Connection = {
        schema: 1,
        id: n.id ?? newConnectionId(),
        userId: n.userId,
        client: n.client,
        name: n.name,
        scopes: [...n.scopes],
        consent: Object.fromEntries(n.scopes.map((s) => [s, CONSENT_VERSIONS[s]])),
        createdAt: now,
        lastUsedAt: null,
        ...(n.browser === undefined ? {} : { browser: n.browser.slice(0, 300) }),
        sessionId: n.sessionId,
        password: n.password,
        current: pair,
        previous: null,
        older: [],
        spent: [],
        void: [],
      };
      await locks.run(connection.id, () => write(connection));
      put(connection);
      return { connection, tokens };
    },

    /** The connection a token belongs to, and what the token is; null: nobody was given it, or the connection ended. */
    find(token: string): { connection: Connection; kind: TokenKind } | null {
      if (!TOKEN_RE.test(token)) return null;
      const hash = sha256(token);
      const c = byId.get(index.get(hash) ?? '');
      return c ? { connection: c, kind: classify(c, hash) } : null;
    },

    get: (id: string): Connection | null => byId.get(id) ?? null,
    alive: (id: string): boolean => byId.has(id),
    /** Whether it ran out: unused for 30 days, or 90 days old. */
    ended,

    /** An access token was used. The first use of a pair is written at once, the time at most every 5 minutes. */
    async used(id: string, token: string): Promise<void> {
      const c = byId.get(id);
      if (!c) return;
      const now = o.clock.now();
      const first = !c.current.used && c.current.access === sha256(token);
      if (first) c.current.used = true;
      c.lastUsedAt = now;
      if (!first && now - (usedWritten.get(id) ?? Number.NEGATIVE_INFINITY) < LAST_USED_WRITE_MS) return;
      usedWritten.set(id, now);
      await locks
        .run(id, async () => {
          const latest = byId.get(id);
          if (latest) await write(latest);
        })
        .catch((e: unknown) => log(`assistants: the last use of ${id} could not be written: ${(e as Error).message}`));
    },

    /** A new pair for a refresh token, by the kind it has when its turn comes; `full`: see the module header. Throws when the pair cannot be written (nothing changed). */
    refresh(id: string, token: string): Promise<{ tokens: Tokens; connection: Connection } | 'gone' | 'stolen' | 'full'> {
      return locks.run(id, async () => {
        const c = byId.get(id);
        if (!c || ended(c)) return 'gone';
        const hash = sha256(token);
        const kind = classify(c, hash);
        if (kind !== 'refresh' && kind !== 'previous') return 'stolen';
        const now = o.clock.now();
        const { pair, tokens } = newPair(c.createdAt);
        const recent = (list: HashUntil[]) => list.filter((h) => now < h.until);
        const lost = kind === 'previous' ? c.current : null; // then `c.previous` is this token
        const next: Connection = {
          ...c,
          current: pair,
          // once more, not twice
          previous: lost ? null : hash,
          // an access token that ran out is still known for a day: its owner is told to refresh, not counted as a stranger
          older: [...c.older.filter((h) => now < h.until + 24 * HOUR), ...(lost ? [] : [{ hash: c.current.access, until: c.current.accessUntil }])].slice(-MAX_HASHES),
          spent: recent([...c.spent, ...[c.previous].filter((h) => h !== null).map((h) => ({ hash: h, until: c.createdAt + CONNECTION_MAX_MS }))]),
          void: recent([...c.void, ...(lost ? [{ hash: lost.access, until: lost.accessUntil }, { hash: lost.refresh, until: lost.refreshUntil }] : [])]),
        };
        if (next.spent.length > maxHashes || next.void.length > maxHashes) return 'full';
        await write(next);
        if (!byId.has(id)) return 'gone';
        // the lost answer was used while the new one was written: it was not lost
        if (lost?.used) return 'stolen';
        put({ ...next, lastUsedAt: c.lastUsedAt });
        return { tokens, connection: next };
      });
    },

    /** End a connection: it opens nothing from this moment on. `fileLeft`: its file could be neither removed nor changed, so a restart before that works brings it back. */
    async end(id: string): Promise<{ connection: Connection; fileLeft: boolean } | null> {
      const connection = forget(id);
      return connection && { connection, fileLeft: await remove(id) };
    },

    ofUser: (userId: number): Connection[] => [...byId.values()].filter((c) => c.userId === userId).sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1)),
    all: (): Connection[] => [...byId.values()],
    async retryRemovals(): Promise<void> {
      for (const id of [...undeleted.keys()]) await remove(id);
    },
  };
}

export const newConnectionId = (): string => randomBytes(8).toString('hex');
