/**
 * Private files of the gateway's identity state (spec §13.3, §13.9): `data_dir/users/<id>/profile.json`,
 * `data_dir/gateway/{sessions,login,audit,revocations}/`. Every file is 0600 and every folder 0700; writes are
 * atomic (a temp file in the same folder, fsync, rename), so a reader never sees half a file.
 *
 * The host CLI (`halugraph-cloud users …`) runs as root while the gateway runs as `halugraph`: a file or folder the
 * CLI creates takes the owner of the data folder (`ownerOf`), else the gateway could no longer read it.
 *
 * `withFileLock` is a cross-process lock (the gateway and the CLI both allocate sequence numbers and edit
 * profiles): the lock file is created complete (written under a temp name, then hard-linked into place, which
 * fails when it exists) and holds the owner's pid; a lock whose pid is gone is stale and taken over. Within one
 * process a mutex serializes callers first (they share a pid).
 */
import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export interface Owner {
  uid: number;
  gid: number;
}

/** The owner a new file must get: only root changes owners, and only when it differs (pure). */
export function ownerToApply(processUid: number | undefined, wanted: Owner | null | undefined, current: Owner): Owner | null {
  if (processUid !== 0 || !wanted) return null;
  if (wanted.uid === current.uid && wanted.gid === current.gid) return null;
  return wanted;
}

/** The uid / gid of `p` (the data folder), or null when it does not exist. */
export async function ownerOf(p: string): Promise<Owner | null> {
  try {
    const st = await fsp.stat(p);
    return { uid: st.uid, gid: st.gid };
  } catch (e) {
    if (errCode(e) === 'ENOENT') return null;
    throw e;
  }
}

function processUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

async function applyOwner(p: string, owner: Owner | null | undefined, st?: Stats): Promise<void> {
  if (!owner || processUid() !== 0) return;
  const s = st ?? (await fsp.lstat(p));
  const want = ownerToApply(processUid(), owner, { uid: s.uid, gid: s.gid });
  if (want) await fsp.lchown(p, want.uid, want.gid);
}

export function errCode(e: unknown): string | undefined {
  return e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : undefined;
}

/** mkdir -p with mode 0700 for every folder it creates (existing folders keep their mode). */
export async function ensurePrivateDir(dir: string, owner?: Owner | null): Promise<void> {
  const missing: string[] = [];
  let cur = path.resolve(dir);
  for (;;) {
    try {
      await fsp.stat(cur);
      break;
    } catch (e) {
      if (errCode(e) !== 'ENOENT') throw e;
      missing.unshift(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  for (const d of missing) {
    try {
      await fsp.mkdir(d, { mode: 0o700 });
      await fsp.chmod(d, 0o700);
      await applyOwner(d, owner);
    } catch (e) {
      if (errCode(e) !== 'EEXIST') throw e;
    }
  }
}

/** Write `data` to `file` atomically with `mode` (default 0600). */
export async function writeFileAtomic(file: string, data: string | Uint8Array, o: { mode?: number; owner?: Owner | null } = {}): Promise<void> {
  const mode = o.mode ?? 0o600;
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  const fh = await fsp.open(tmp, 'wx', mode);
  try {
    try {
      await fh.writeFile(data);
      await fh.chmod(mode);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await applyOwner(tmp, o.owner);
    await fsp.rename(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/** The file's bytes, or null when it does not exist. */
export async function readIfExists(file: string): Promise<Buffer | null> {
  try {
    return await fsp.readFile(file);
  } catch (e) {
    if (errCode(e) === 'ENOENT') return null;
    throw e;
  }
}

/** Remove a file; false when it was already gone (the caller lost a race — e.g. a single-use record). */
export async function removeIfExists(file: string): Promise<boolean> {
  try {
    await fsp.unlink(file);
    return true;
  } catch (e) {
    if (errCode(e) === 'ENOENT') return false;
    throw e;
  }
}

/** Serializes async work per key inside this process. */
export class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

const processLocks = new KeyedMutex();

export interface FileLockOptions {
  /** Give up after this long (default 10 s). */
  timeoutMs?: number;
  /** Whether a pid still runs (default: signal 0). */
  isAlive?: (pid: number) => boolean;
  owner?: Owner | null;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errCode(e) === 'EPERM';
  }
}

/** Run `fn` holding the cross-process lock `lockFile` (see the module header). */
export function withFileLock<T>(lockFile: string, fn: () => Promise<T>, o: FileLockOptions = {}): Promise<T> {
  return processLocks.run(path.resolve(lockFile), async () => {
    await acquire(lockFile, o);
    try {
      return await fn();
    } finally {
      await removeIfExists(lockFile).catch(() => undefined);
    }
  });
}

async function acquire(lockFile: string, o: FileLockOptions): Promise<void> {
  const timeoutMs = o.timeoutMs ?? 10_000;
  const isAlive = o.isAlive ?? pidAlive;
  const deadline = performance.now() + timeoutMs;
  const tmp = path.join(path.dirname(lockFile), `.${path.basename(lockFile)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  await fsp.writeFile(tmp, String(process.pid), { mode: 0o600 });
  try {
    await applyOwner(tmp, o.owner);
    for (let attempt = 0; ; attempt++) {
      try {
        await fsp.link(tmp, lockFile);
        return;
      } catch (e) {
        if (errCode(e) !== 'EEXIST') throw e;
      }
      const holder = Number((await readIfExists(lockFile))?.toString('utf8').trim());
      // Our own pid can only be a leftover: inside this process the mutex above serializes the holders.
      if (Number.isSafeInteger(holder) && holder > 0 && (holder === process.pid || !isAlive(holder))) {
        await removeIfExists(lockFile);
        continue;
      }
      if (performance.now() > deadline) throw new Error(`timed out waiting for the lock ${lockFile} (held by pid ${holder || 'unknown'})`);
      await new Promise((r) => setTimeout(r, Math.min(50, 5 + attempt * 5)));
    }
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
  }
}

/** Remove control characters and cap the length (for user agents, IPs and other request-supplied text). */
export function cleanText(s: unknown, max: number): string | undefined {
  if (typeof s !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();
  if (t === '') return undefined;
  return Array.from(t).slice(0, max).join('');
}
