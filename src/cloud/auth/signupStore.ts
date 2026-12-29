/**
 * The CD-Keys and the accounts made with them (spec §13.3 Sign-up with a CD-Key): `data_dir/gateway/signup.json`, 0600, owned by the
 * gateway's user. The gateway and the host CLI both write it, each time under `signup.lock` (`withFileLock`) and with one
 * atomic rename, so using a key and making its account is one step: it happened or it did not.
 *
 * * `parseSignup(text)` (pure) is strict: an unknown field, a login twice (accounts and deleted ones together), a hash
 *   twice, a login that breaks `LOGIN_RE`, a password hash outside `parsePasswordHash`'s bounds or a time that is not ISO
 *   make the file damaged. The messages name the place, never a value.
 * * `readSignup(dataDir)` opens with `O_NOFOLLOW` and takes a regular file of at most 4 MiB. A missing file is no keys and
 *   no accounts (revision 0).
 * * `updateSignup(o, fn)` is the only writer: lock, read, `fn(draft)`, check the result with the reader's own rules, save
 *   the bytes just read as `signup.json.prev`, write. A damaged file is refused, never replaced. When `fn` changes
 *   nothing, nothing is written. The rename is the last step that can fail.
 * * `createAccountsReader(dataDir)` reads for the ACL source (`acl.ts`), and parses again only when the file changed.
 * * The rest is pure work on a draft: keys (`addBatch`, `revokeKeys`, `findKey`, `keyState`), accounts (`setPassword`,
 *   `blockAccount`, `deleteAccount`, `retireAccount`) and `commitSignup`, the last step of a sign-up.
 *
 * Plain keys never enter this module's file: `hashCdKey` is what is stored. Only the data folder's owner may call it: the host
 * CLI drops root first (`dropToDataOwner`), so root never opens a file here.
 *
 * Diagnostic codes (spec Appendix A.5): `cloud-accounts-unavailable`, `cloud-cdkey-unknown`, `cloud-cdkey-used`, `cloud-cdkey-ended`,
 * `cloud-login-taken`, `cloud-store-full`.
 */
import { createHash, randomInt } from 'node:crypto';
import { constants as FS } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CD_KEY_ALPHABET, CD_KEY_RANDOM_LENGTH, cdKeyCheck } from '../../shared/cdKey';
import type { CdKeyState } from '../../shared/cloudApi';
import { LOGIN_RE } from '../../shared/cloudNames';
import { signupLoginTaken } from '../../shared/signupLogin';
import type { SignupView } from '../contracts';
import { ensurePrivateDir, errCode, withFileLock, writeFileAtomic, type Owner } from './files';
import { parsePasswordHash } from './passwords';

export const SIGNUP_MAX_BYTES = 4 * 1024 * 1024;
export const SIGNUP_MAX_KEYS = 5000;
/** The most keys one `cdkeys create` makes. */
export const SIGNUP_BATCH_MAX = 500;
export const SIGNUP_NOTE_MAX = 80;

export interface SignupKey {
  n: number;
  /** `hashCdKey` of the key. */
  sha256: string;
  used?: { login: string; at: string };
  revokedAt?: string;
}

export interface SignupBatch {
  id: string;
  note: string;
  createdAt: string;
  /** The last moment the batch's keys may be used. */
  expiresAt?: string;
  keys: SignupKey[];
}

export interface SignupAccount {
  login: string;
  /** scrypt, as in acl.yaml. */
  password: string;
  createdAt: string;
  batch: string;
  key: number;
  /** `signup.quota_gb` when the account was made; counts disk when nothing better is known. */
  quotaGb: number;
  passwordChangedAt?: string;
  blockedAt?: string;
  retiredAt?: string;
}

/** A deleted account keeps its login taken for good. */
export interface DeletedAccount {
  login: string;
  deletedAt: string;
  quotaGb: number;
  retiredAt?: string;
}

export interface SignupData {
  schema: 1;
  /** Goes up by one with every write. */
  revision: number;
  batches: SignupBatch[];
  accounts: SignupAccount[];
  deleted: DeletedAccount[];
}

export const signupFile = (dataDir: string) => path.join(dataDir, 'gateway', 'signup.json');
export const signupPrevFile = (dataDir: string) => `${signupFile(dataDir)}.prev`;
export const signupLockFile = (dataDir: string) => path.join(dataDir, 'gateway', 'signup.lock');

export const emptySignup = (): SignupData => ({ schema: 1, revision: 0, batches: [], accounts: [], deleted: [] });

export type SignupStoreErrorCode = 'damaged' | 'busy' | 'full' | 'failed';

/** A failure of the store; `busy`: the lock could not be had in time. */
export class SignupStoreError extends Error {
  override name = 'SignupStoreError';
  constructor(
    readonly code: SignupStoreErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------------------------------------------ the file's format

type Obj = Record<string, unknown>;

class FormatError extends Error {}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const BATCH_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,60})-[1-9][0-9]{0,5}$/;
const NOTE_REFUSED_RE = /[\p{C}\p{Zl}\p{Zp}]/u;

/** Whether `s` is a batch's note: 1 to 80 characters, no control or invisible formatting character. */
export function isNote(s: unknown): s is string {
  return typeof s === 'string' && s.trim() !== '' && Array.from(s).length <= SIGNUP_NOTE_MAX && !NOTE_REFUSED_RE.test(s);
}

export const isBatchId = (s: unknown): s is string => typeof s === 'string' && BATCH_ID_RE.test(s);

function obj(v: unknown, where: string, required: readonly string[], optional: readonly string[] = []): Obj {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new FormatError(`${where} is not a mapping`);
  for (const k of Object.keys(v)) if (!required.includes(k) && !optional.includes(k)) throw new FormatError(`${where} has a field this halugraph does not know`);
  for (const k of required) if (!Object.hasOwn(v, k)) throw new FormatError(`${where} has no ${k}`);
  return v as Obj;
}

function list(v: unknown, where: string): unknown[] {
  if (!Array.isArray(v)) throw new FormatError(`${where} is not a list`);
  return v;
}

function time(v: unknown, where: string): string {
  if (typeof v !== 'string' || !ISO_RE.test(v) || !Number.isFinite(Date.parse(v))) throw new FormatError(`${where} is not a time`);
  return v;
}

function whole(v: unknown, where: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new FormatError(`${where} is not a whole number from ${min} to ${max}`);
  return v;
}

function login(v: unknown, where: string): string {
  if (typeof v !== 'string' || !LOGIN_RE.test(v)) throw new FormatError(`${where} is not a login`);
  return v;
}

const optTime = (o: Obj, key: string, where: string): Record<string, string> => (o[key] === undefined ? {} : { [key]: time(o[key], `${where}.${key}`) });

function readKey(v: unknown, where: string): SignupKey {
  const k = obj(v, where, ['n', 'sha256'], ['used', 'revokedAt']);
  if (typeof k.sha256 !== 'string' || !SHA_RE.test(k.sha256)) throw new FormatError(`${where}.sha256 is not a SHA-256`);
  const out: SignupKey = { n: whole(k.n, `${where}.n`, 1, SIGNUP_BATCH_MAX), sha256: k.sha256 };
  if (k.used !== undefined) {
    const u = obj(k.used, `${where}.used`, ['login', 'at']);
    out.used = { login: login(u.login, `${where}.used.login`), at: time(u.at, `${where}.used.at`) };
  }
  return { ...out, ...optTime(k, 'revokedAt', where) };
}

function readBatch(v: unknown, where: string): SignupBatch {
  const b = obj(v, where, ['id', 'note', 'createdAt', 'keys'], ['expiresAt']);
  if (!isBatchId(b.id)) throw new FormatError(`${where}.id is not a batch name`);
  if (!isNote(b.note)) throw new FormatError(`${where}.note is not a note`);
  const keys = list(b.keys, `${where}.keys`).map((k, i) => readKey(k, `${where}.keys[${i}]`));
  if (new Set(keys.map((k) => k.n)).size !== keys.length) throw new FormatError(`${where}.keys holds a number twice`);
  return { id: b.id, note: b.note, createdAt: time(b.createdAt, `${where}.createdAt`), ...optTime(b, 'expiresAt', where), keys };
}

function readAccount(v: unknown, where: string): SignupAccount {
  const a = obj(v, where, ['login', 'password', 'createdAt', 'batch', 'key', 'quotaGb'], ['passwordChangedAt', 'blockedAt', 'retiredAt']);
  if (!parsePasswordHash(a.password).ok) throw new FormatError(`${where}.password is not a password hash`);
  if (!isBatchId(a.batch)) throw new FormatError(`${where}.batch is not a batch name`);
  return {
    login: login(a.login, `${where}.login`),
    password: a.password as string,
    createdAt: time(a.createdAt, `${where}.createdAt`),
    batch: a.batch,
    key: whole(a.key, `${where}.key`, 1, SIGNUP_BATCH_MAX),
    quotaGb: whole(a.quotaGb, `${where}.quotaGb`, 1, 100_000),
    ...optTime(a, 'passwordChangedAt', where),
    ...optTime(a, 'blockedAt', where),
    ...optTime(a, 'retiredAt', where),
  };
}

function readDeleted(v: unknown, where: string): DeletedAccount {
  const d = obj(v, where, ['login', 'deletedAt', 'quotaGb'], ['retiredAt']);
  return {
    login: login(d.login, `${where}.login`),
    deletedAt: time(d.deletedAt, `${where}.deletedAt`),
    quotaGb: whole(d.quotaGb, `${where}.quotaGb`, 1, 100_000),
    ...optTime(d, 'retiredAt', where),
  };
}

export type SignupParse = { ok: true; data: SignupData } | { ok: false; error: string };

/** The file's text → its data, or what is wrong with it (see the module header). */
export function parseSignup(text: string): SignupParse {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: 'not valid JSON' };
  }
  const schema = raw && typeof raw === 'object' ? (raw as Obj).schema : undefined;
  if (typeof schema === 'number' && Number.isInteger(schema) && schema > 1) return { ok: false, error: `written by a newer halugraph (schema ${schema}); this one reads schema 1` };
  try {
    const o = obj(raw, 'the file', ['schema', 'revision', 'batches', 'accounts', 'deleted']);
    if (o.schema !== 1) throw new FormatError('schema is not 1');
    const data: SignupData = {
      schema: 1,
      revision: whole(o.revision, 'revision', 1, Number.MAX_SAFE_INTEGER),
      batches: list(o.batches, 'batches').map((b, i) => readBatch(b, `batches[${i}]`)),
      accounts: list(o.accounts, 'accounts').map((a, i) => readAccount(a, `accounts[${i}]`)),
      deleted: list(o.deleted, 'deleted').map((d, i) => readDeleted(d, `deleted[${i}]`)),
    };
    const hashes = data.batches.flatMap((b) => b.keys.map((k) => k.sha256));
    if (hashes.length > SIGNUP_MAX_KEYS) throw new FormatError(`it holds more than ${SIGNUP_MAX_KEYS} keys`);
    if (new Set(hashes).size !== hashes.length) throw new FormatError('it holds a key twice');
    if (new Set(data.batches.map((b) => b.id)).size !== data.batches.length) throw new FormatError('it holds a batch twice');
    const logins = [...data.accounts, ...data.deleted].map((a) => a.login);
    if (new Set(logins).size !== logins.length) throw new FormatError('it holds a login twice');
    return { ok: true, data };
  } catch (e) {
    if (e instanceof FormatError) return { ok: false, error: `damaged: ${e.message}` };
    throw e;
  }
}

// ------------------------------------------------------------------------------------------------ reading

export type SignupRead = { ok: true; data: SignupData; bytes: Buffer | null; sha256: string } | { ok: false; error: string };

function statKey(st: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; mode: bigint }): string {
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, st.mode].join(':');
}

/** Read the file (never as root: see the module header). The error names the file. */
export async function readSignup(dataDir: string): Promise<SignupRead & { key: string }> {
  const file = signupFile(dataDir);
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (e) {
    const code = errCode(e);
    if (code === 'ENOENT') return { ok: true, data: emptySignup(), bytes: null, sha256: '', key: 'missing' };
    const why = code === 'ELOOP' ? 'is a symbolic link; it must be a regular file' : code === 'EACCES' ? 'cannot be read (permission denied)' : `cannot be opened (${code ?? (e as Error).message})`;
    return { ok: false, error: `${file}: ${why}`, key: `error:${code}` };
  }
  let key = 'error:read';
  try {
    const st = await fh.stat({ bigint: true });
    key = statKey(st);
    if (!st.isFile()) return { ok: false, error: `${file}: not a regular file`, key };
    if (st.size > BigInt(SIGNUP_MAX_BYTES)) return { ok: false, error: `${file}: larger than 4 MiB`, key };
    const bytes = await fh.readFile();
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return { ok: false, error: `${file}: damaged: not UTF-8 text`, key };
    }
    const parsed = parseSignup(text);
    if (!parsed.ok) return { ok: false, error: `${file}: ${parsed.error}`, key };
    return { ok: true, data: parsed.data, bytes, sha256: createHash('sha256').update(bytes).digest('hex'), key };
  } catch (e) {
    return { ok: false, error: `${file}: cannot be read (${errCode(e) ?? (e as Error).message})`, key };
  } finally {
    await fh.close();
  }
}

/** What the ACL source reads the accounts through. */
export interface AccountsReader {
  /** Changes when the file changed (a stat, no read). */
  statKey(): Promise<string>;
  read(): Promise<SignupRead & { key: string }>;
}

export function createAccountsReader(dataDir: string): AccountsReader {
  let last: (SignupRead & { key: string }) | null = null;
  const statNow = async () => {
    try {
      return statKey(await fsp.lstat(signupFile(dataDir), { bigint: true }));
    } catch (e) {
      return errCode(e) === 'ENOENT' ? 'missing' : `error:${errCode(e)}`;
    }
  };
  return {
    statKey: statNow,
    async read() {
      if (last?.ok && last.key !== 'missing' && (await statNow()) === last.key) return last;
      last = await readSignup(dataDir);
      return last;
    },
  };
}

/** What the store budget needs of the accounts (`SignupView`), without the ACL. */
export function viewOf(data: SignupData): Omit<SignupView, 'file'> {
  return {
    accounts: data.accounts.map((a) => ({ login: a.login, password: a.password, quotaGb: a.quotaGb, blocked: a.blockedAt !== undefined, retired: a.retiredAt !== undefined, ...(a.retiredAt === undefined ? {} : { retiredAt: a.retiredAt }) })),
    deleted: data.deleted.map((d) => ({ login: d.login, quotaGb: d.quotaGb, retired: d.retiredAt !== undefined, ...(d.retiredAt === undefined ? {} : { retiredAt: d.retiredAt }) })),
  };
}

// ------------------------------------------------------------------------------------------------ writing

/** The steps of a write, in order; `faults` of `SignupStoreOptions` may throw at each. */
export type SignupWriteStep = 'locked' | 'read' | 'changed' | 'prev-saved' | 'written';

export interface SignupStoreOptions {
  dataDir: string;
  owner?: Owner | null;
  /** How long to wait for the lock (default 10 s). */
  lockTimeoutMs?: number;
  /** Tests: called after each step. */
  faults?: (step: SignupWriteStep) => void | Promise<void>;
}

async function underLock<T>(o: SignupStoreOptions, fn: () => Promise<T>): Promise<T> {
  const lock = signupLockFile(o.dataDir);
  await ensurePrivateDir(path.dirname(lock), o.owner);
  const timeoutMs = o.lockTimeoutMs ?? 10_000;
  const busy = () => new SignupStoreError('busy', `timed out waiting for the lock ${lock}`);
  let entered = false;
  let gaveUp = false;
  const run = withFileLock(
    lock,
    async () => {
      // its caller has been told `busy` already: nothing may happen now
      if (gaveUp) throw busy();
      entered = true;
      return fn();
    },
    { owner: o.owner, timeoutMs },
  );
  // the wait behind this process's own writers counts as well (`withFileLock` queues them without a limit)
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (entered) return;
      gaveUp = true;
      reject(busy());
    }, timeoutMs);
  });
  try {
    return await Promise.race([run, tooLong]);
  } catch (e) {
    run.catch(() => undefined);
    if (!entered && /timed out waiting for the lock/.test((e as Error).message)) throw busy();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Change the file: `fn` edits `draft` in place and its answer is returned; it may throw to change nothing. See the module
 * header for the order. Throws `SignupStoreError` when the file cannot be used, the lock is busy or the result is too large.
 */
export function updateSignup<T>(o: SignupStoreOptions, fn: (draft: SignupData) => T | Promise<T>): Promise<T> {
  return underLock(o, async () => {
    await o.faults?.('locked');
    const cur = await readSignup(o.dataDir);
    if (!cur.ok) throw new SignupStoreError('damaged', cur.error);
    await o.faults?.('read');
    const before = JSON.stringify(cur.data);
    const draft = JSON.parse(before) as SignupData;
    const result = await fn(draft);
    if (JSON.stringify(draft) === before) return result;
    draft.revision = cur.data.revision + 1;
    const text = `${JSON.stringify(draft)}\n`;
    if (Buffer.byteLength(text) > SIGNUP_MAX_BYTES) throw new SignupStoreError('full', `${signupFile(o.dataDir)} would be larger than 4 MiB; nothing was changed`);
    const check = parseSignup(text);
    if (!check.ok) throw new SignupStoreError('failed', `the change would leave ${signupFile(o.dataDir)} ${check.error}; nothing was changed`);
    await o.faults?.('changed');
    if (cur.bytes) await writeFileAtomic(signupPrevFile(o.dataDir), cur.bytes, { owner: o.owner });
    await o.faults?.('prev-saved');
    await writeFileAtomic(signupFile(o.dataDir), text, { owner: o.owner });
    await syncDir(path.dirname(signupFile(o.dataDir)));
    await o.faults?.('written');
    return result;
  });
}

/** Make a rename last through a power cut. Best effort: the change is already in force. */
async function syncDir(dir: string): Promise<void> {
  try {
    const fh = await fsp.open(dir, FS.O_RDONLY);
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch {
    // the file is in place; only its order on disk after a power cut is not promised
  }
}

// ------------------------------------------------------------------------------------------------ keys

/** What is stored of a key: the SHA-256 of its 25 characters (`normalizeCdKey`), prefixed. */
export function hashCdKey(key: string): string {
  return createHash('sha256').update(`halugraph-cdkey-v1:${key}`).digest('hex');
}

/** A new random key (25 characters, no dashes). */
export function newCdKey(random: (max: number) => number = (max) => randomInt(max)): string {
  let body = '';
  for (let i = 0; i < CD_KEY_RANDOM_LENGTH; i++) body += CD_KEY_ALPHABET[random(CD_KEY_ALPHABET.length)];
  return body + cdKeyCheck(body);
}

export function keyState(batch: Pick<SignupBatch, 'expiresAt'>, key: SignupKey, now: number): CdKeyState {
  if (key.used) return 'used';
  if (key.revokedAt !== undefined) return 'revoked';
  if (batch.expiresAt !== undefined && now > Date.parse(batch.expiresAt)) return 'expired';
  return 'unused';
}

export function findKey(data: SignupData, sha256: string): { batch: SignupBatch; key: SignupKey } | null {
  for (const batch of data.batches) for (const key of batch.keys) if (key.sha256 === sha256) return { batch, key };
  return null;
}

/** How many keys stand in each state. */
export function countKeys(data: SignupData, now: number): Record<CdKeyState, number> {
  const n = { unused: 0, used: 0, revoked: 0, expired: 0 };
  for (const b of data.batches) for (const k of b.keys) n[keyState(b, k, now)]++;
  return n;
}

/** A key as people name it: `friends-1 #17`. */
export const keyName = (batch: string, n: number) => `${batch} #${n}`;

/** The id of the next batch with this note: the note as a slug, and the first number after those in use. */
export function nextBatchId(data: SignupData, note: string): string {
  const slug =
    note
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 40)
      .replace(/^-+|-+$/g, '') || 'batch';
  let n = 0;
  for (const b of data.batches) {
    const m = b.id.startsWith(`${slug}-`) ? /^[1-9][0-9]*$/.exec(b.id.slice(slug.length + 1)) : null;
    if (m) n = Math.max(n, Number(m[0]));
  }
  return `${slug}-${n + 1}`;
}

/** Add a batch (its `id` from `nextBatchId`). Throws `full` past 5000 keys. */
export function addBatch(draft: SignupData, b: { id: string; note: string; createdAt: string; expiresAt?: string; hashes: readonly string[] }): void {
  const have = draft.batches.reduce((n, x) => n + x.keys.length, 0);
  if (have + b.hashes.length > SIGNUP_MAX_KEYS) throw new SignupStoreError('full', `there are ${have} keys already; at most ${SIGNUP_MAX_KEYS} fit`);
  draft.batches.push({
    id: b.id,
    note: b.note,
    createdAt: b.createdAt,
    ...(b.expiresAt === undefined ? {} : { expiresAt: b.expiresAt }),
    keys: b.hashes.map((sha256, i) => ({ n: i + 1, sha256 })),
  });
}

/** Revoke the unused keys of `batch` (all, or those numbered). → how many, and the numbers that were used already. */
export function revokeKeys(draft: SignupData, batch: SignupBatch, numbers: readonly number[] | null, at: string): { revoked: number; used: number[] } {
  const target = draft.batches.find((b) => b.id === batch.id)!;
  let revoked = 0;
  const used: number[] = [];
  for (const k of target.keys) {
    if (numbers !== null && !numbers.includes(k.n)) continue;
    if (k.used) used.push(k.n);
    else if (k.revokedAt === undefined) {
      k.revokedAt = at;
      revoked++;
    }
  }
  return { revoked, used };
}

// ------------------------------------------------------------------------------------------------ accounts

export const findAccount = (data: SignupData, name: string): SignupAccount | null => data.accounts.find((a) => a.login === name.toLowerCase()) ?? null;
export const findDeleted = (data: SignupData, name: string): DeletedAccount | null => data.deleted.find((a) => a.login === name.toLowerCase()) ?? null;

/** Set an account's password. `unblock` (the host's `users passwd`) also lifts a block and the retired mark; → whether it did. */
export function setPassword(draft: SignupData, name: string, hash: string, at: string, o: { unblock?: boolean } = {}): { unblocked: boolean } | null {
  const a = findAccount(draft, name);
  if (!a) return null;
  a.password = hash;
  a.passwordChangedAt = at;
  if (!o.unblock) return { unblocked: false };
  const unblocked = a.blockedAt !== undefined;
  delete a.blockedAt;
  delete a.retiredAt;
  return { unblocked };
}

/** Block an account (keeps the time of an earlier block). → false when there is no such account. */
export function blockAccount(draft: SignupData, name: string, at: string): boolean {
  const a = findAccount(draft, name);
  if (!a) return false;
  a.blockedAt ??= at;
  return true;
}

/** Move an account to `deleted`, with the quota it had. → false when there is no such account. */
export function deleteAccount(draft: SignupData, name: string, at: string, quotaGb?: number): boolean {
  const a = findAccount(draft, name);
  if (!a) return false;
  draft.accounts = draft.accounts.filter((x) => x !== a);
  draft.deleted.push({ login: a.login, deletedAt: at, quotaGb: quotaGb ?? a.quotaGb, ...(a.retiredAt === undefined ? {} : { retiredAt: a.retiredAt }) });
  return true;
}

/** Note that the login's image was moved away (now: an earlier time may be from before a newer image), so it counts no disk. → false when the login never signed up. */
export function retireAccount(draft: SignupData, name: string, at: string): boolean {
  const a = findAccount(draft, name) ?? findDeleted(draft, name);
  if (!a) return false;
  a.retiredAt = at;
  return true;
}

// ------------------------------------------------------------------------------------------------ the end of a sign-up

export type SignupCommitRefusal = 'cloud-cdkey-unknown' | 'cloud-cdkey-used' | 'cloud-cdkey-ended' | 'cloud-login-taken' | 'cloud-store-full';

export type SignupCommit = { ok: true; batch: string; key: number } | { ok: false; code: SignupCommitRefusal };

export interface SignupCommitRequest {
  /** `hashCdKey` of the key. */
  keySha256: string;
  /** Already through `signupLoginProblem`. */
  login: string;
  /** The password's hash. */
  password: string;
  quotaGb: number;
  now: number;
  /** Every login of acl.yaml and of the profiles, read now (throws: nothing is changed). The accounts are added here. */
  otherLogins(): Promise<Iterable<string>>;
  /** Whether the store has room for this account, given the accounts as they are now (without it). */
  fits(data: SignupData): Promise<boolean>;
  /** Write the audit line `account-created`; when it throws, nothing is changed. */
  audit(key: { batch: string; key: number }): Promise<void>;
}

/**
 * The last step of a sign-up, under the lock: check the key, the login and the room again, write the audit line, then the
 * file with the key used and the account in it. The rename is the commit: a key makes one account, also with
 * concurrent requests and through a crash.
 */
export function commitSignup(o: SignupStoreOptions, r: SignupCommitRequest): Promise<SignupCommit> {
  return updateSignup<SignupCommit>(o, async (draft) => {
    const found = findKey(draft, r.keySha256);
    if (!found) return { ok: false, code: 'cloud-cdkey-unknown' };
    const state = keyState(found.batch, found.key, r.now);
    if (state !== 'unused') return { ok: false, code: state === 'used' ? 'cloud-cdkey-used' : 'cloud-cdkey-ended' };
    const taken = [...(await r.otherLogins()), ...draft.accounts.map((a) => a.login), ...draft.deleted.map((a) => a.login)];
    if (signupLoginTaken(r.login, taken)) return { ok: false, code: 'cloud-login-taken' };
    if (!(await r.fits(draft))) return { ok: false, code: 'cloud-store-full' };
    const key = { batch: found.batch.id, key: found.key.n };
    await r.audit(key);
    const at = new Date(r.now).toISOString();
    found.key.used = { login: r.login, at };
    draft.accounts.push({ login: r.login, password: r.password, createdAt: at, ...key, quotaGb: r.quotaGb });
    return { ok: true, ...key };
  });
}
