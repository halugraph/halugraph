/**
 * Private files of the gateway's identity state (spec §13.3, §13.9): `data_dir/users/<id>/profile.json`,
 * `data_dir/gateway/{sessions,login,audit,revocations,host-audit}/`. Every file is 0600 and every folder 0700; writes are
 * atomic (a temp file in the same folder, fsync, rename), so a reader never sees half a file.
 *
 * The host CLI (`halugraph-cloud users …`) runs as root while the gateway runs as `halugraph`, which owns the data
 * folder — so the gateway user could plant symbolic links there for root to write through. The CLI therefore reads
 * what needs root first (the ACL, the session key, wsd's admin socket) and then **drops to the data folder's owner
 * for good** (`dropToDataOwner`: setgroups, setgid, setuid) before it touches data_dir; files it creates are then the
 * owner's. Where root still writes (a root-owned data folder), a file or folder it creates takes the data folder's
 * owner (`ownerOf`), set through the open file (fchown / fchmod), never by a path that a link could redirect.
 *
 * `withFileLock` is a cross-process lock (the gateway and the CLI both allocate sequence numbers and edit
 * profiles): the lock file is created complete (written under a temp name, then hard-linked into place, which
 * fails when it exists) and names its process: `<pid> <boot id> <start time>` (`/proc`), a bare pid where there is no
 * `/proc` and in a lock of an older release. A lock is stale, and taken over, when its pid is gone, when the pid is now
 * another process (another boot or start time), or when the file is empty (a power cut: no process ever links an empty
 * one). Within one process a mutex serializes callers first (they share a pid).
 *
 * **Taking over a stale lock** is itself exclusive: removing it by its path alone could remove the lock of somebody who took
 * over a moment earlier. So whoever removes it first links a claim, a file named after this very lock (its content, inode
 * and time), then looks again: only while that same stale lock is still there is it removed. A claim is made and
 * judged like a lock, so one left by a crash is taken over the same way.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants as FS } from 'node:fs';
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

/** Give an open file or folder `owner` (root only; through the handle, so no link can redirect it). */
async function applyOwnerTo(fh: fsp.FileHandle, owner: Owner | null | undefined): Promise<void> {
  if (!owner || processUid() !== 0) return;
  const s = await fh.stat();
  const want = ownerToApply(processUid(), owner, { uid: s.uid, gid: s.gid });
  if (want) await fh.chown(want.uid, want.gid);
}

/** The process calls of a privilege drop (injected in tests: dropping root needs root). */
export interface PrivilegeOps {
  getuid(): number;
  geteuid(): number;
  setgroups(groups: number[]): void;
  setgid(id: number): void;
  setuid(id: number): void;
}

export const processPrivileges: PrivilegeOps | null =
  typeof process.getuid === 'function' && typeof process.setuid === 'function'
    ? {
        getuid: () => process.getuid!(),
        geteuid: () => process.geteuid!(),
        setgroups: (g) => process.setgroups!(g),
        setgid: (g) => process.setgid!(g),
        setuid: (u) => process.setuid!(u),
      }
    : null;

/**
 * The root host CLI, before it touches data_dir (D6): become the owner of the data folder for good — supplementary
 * groups, then gid, then uid — and check that root is gone. → the owner it became, or null when there was nothing to
 * drop (not root, or a data folder that root owns). Throws when data_dir is missing or not a folder, or the drop did
 * not take (the caller must not go on as root).
 */
export async function dropToDataOwner(dataDir: string, ops: PrivilegeOps | null = processPrivileges): Promise<Owner | null> {
  if (!ops || (ops.getuid() !== 0 && ops.geteuid() !== 0)) return null;
  let st;
  try {
    st = await fsp.stat(dataDir);
  } catch (e) {
    if (errCode(e) === 'ENOENT') throw new Error(`the data folder ${dataDir} does not exist (start the gateway once)`);
    throw e;
  }
  if (!st.isDirectory()) throw new Error(`the data folder ${dataDir} is not a folder`);
  const owner = { uid: st.uid, gid: st.gid };
  if (owner.uid === 0) return owner;
  ops.setgroups([owner.gid]);
  ops.setgid(owner.gid);
  ops.setuid(owner.uid);
  if (ops.getuid() === 0 || ops.geteuid() === 0) throw new Error(`could not drop root privileges to the owner of ${dataDir} (uid ${owner.uid})`);
  return owner;
}

export function errCode(e: unknown): string | undefined {
  return e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : undefined;
}

/**
 * mkdir -p with mode 0700 for every folder it creates (existing folders keep their mode). Mode and owner are set
 * through the folder opened without following a link (O_NOFOLLOW | O_DIRECTORY): a folder swapped for a link after
 * mkdir is refused, never chmod'ed through.
 */
export async function ensurePrivateDir(dir: string, owner?: Owner | null, hooks: { afterMkdirForTests?: (made: string) => void } = {}): Promise<void> {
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
    } catch (e) {
      if (errCode(e) === 'EEXIST') continue;
      throw e;
    }
    hooks.afterMkdirForTests?.(d);
    const fh = await fsp.open(d, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW);
    try {
      await fh.chmod(0o700);
      await applyOwnerTo(fh, owner);
    } finally {
      await fh.close();
    }
  }
}

/** Write `data` to `file` atomically with `mode` (default 0600). */
export async function writeFileAtomic(file: string, data: string | Uint8Array, o: { mode?: number; owner?: Owner | null } = {}): Promise<void> {
  const mode = o.mode ?? 0o600;
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  // O_EXCL | O_NOFOLLOW: a name taken by anything (a planted link too) is refused, never written through
  const fh = await fsp.open(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, mode);
  try {
    try {
      await fh.writeFile(data);
      await fh.chmod(mode);
      await applyOwnerTo(fh, o.owner);
      await fh.sync();
    } finally {
      await fh.close();
    }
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
  /** Tests: called when a stale lock was seen, before it is claimed. */
  onStaleForTests?: () => void | Promise<void>;
  /** Tests: called when a stale lock was claimed, before it is removed. */
  onClaimedForTests?: () => void | Promise<void>;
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

/** When `pid` started, in clock ticks since the boot (`/proc/<pid>/stat`); null when it cannot be read. */
async function startTimeOf(pid: number | 'self'): Promise<string | null> {
  try {
    const stat = await fsp.readFile(`/proc/${pid}/stat`, 'utf8');
    // the second field, the program's name, may hold spaces and parentheses
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return /^\d+$/.test(start) ? start : null;
  } catch {
    return null;
  }
}

let bootId: Promise<string | null> | undefined;
const thisBoot = () =>
  (bootId ??= fsp.readFile('/proc/sys/kernel/random/boot_id', 'utf8').then(
    (s) => (/^[0-9a-f-]{36}$/.test(s.trim()) ? s.trim() : null),
    () => null,
  ));

/** What this process writes into a lock. */
async function lockText(): Promise<string> {
  const boot = await thisBoot();
  const start = await startTimeOf('self');
  return boot !== null && start !== null ? `${process.pid} ${boot} ${start}\n` : String(process.pid);
}

interface SeenLock {
  /** This very lock: another one at the same path has another id. */
  id: string;
  /** Its pid; null when the text names none. */
  pid: number | null;
  stale: boolean;
}

/** The lock at `file` now; null when there is none. */
async function readLock(file: string, isAlive: (pid: number) => boolean): Promise<SeenLock | null> {
  let text: string;
  let id: string;
  try {
    const fh = await fsp.open(file, FS.O_RDONLY | FS.O_NOFOLLOW);
    try {
      const st = await fh.stat({ bigint: true });
      text = await fh.readFile('utf8');
      id = createHash('sha256').update(JSON.stringify([path.basename(file), text, String(st.ino), String(st.mtimeNs)])).digest('hex').slice(0, 32);
    } finally {
      await fh.close();
    }
  } catch (e) {
    if (errCode(e) === 'ENOENT') return null;
    throw e;
  }
  if (/^\0*$/.test(text)) return { id, pid: null, stale: true };
  const m = /^([1-9]\d{0,14})(?: ([0-9a-f-]{36}) (\d+))?\s*$/.exec(text);
  if (!m) return { id, pid: null, stale: false };
  const pid = Number(m[1]);
  // Our own pid can only be a leftover: inside this process the mutex serializes the holders.
  if (pid === process.pid || !isAlive(pid)) return { id, pid, stale: true };
  if (m[2] === undefined) return { id, pid, stale: false };
  const boot = await thisBoot();
  const start = await startTimeOf(pid);
  return { id, pid, stale: (boot !== null && boot !== m[2]) || (start !== null && start !== m[3]) };
}

/** Link `mine` (this process's complete lock text) at `file`. → false when something is there. */
async function linkLock(mine: string, file: string): Promise<boolean> {
  try {
    await fsp.link(mine, file);
    return true;
  } catch (e) {
    if (errCode(e) !== 'EEXIST') throw e;
    return false;
  }
}

/** Remove the stale lock `id` at `file`, unless somebody else does (see the module header). */
async function removeStale(file: string, id: string, mine: string, isAlive: (pid: number) => boolean, o: FileLockOptions): Promise<void> {
  const claim = path.join(path.dirname(file), `.${id}.claim`);
  if (!(await linkLock(mine, claim))) {
    const other = await readLock(claim, isAlive);
    if (other?.stale) await removeStale(claim, other.id, mine, isAlive, o);
    return;
  }
  await o.onClaimedForTests?.();
  try {
    if ((await readLock(file, isAlive))?.id === id) await removeIfExists(file);
  } finally {
    await removeIfExists(claim);
  }
}

async function acquire(lockFile: string, o: FileLockOptions): Promise<void> {
  const timeoutMs = o.timeoutMs ?? 10_000;
  const isAlive = o.isAlive ?? pidAlive;
  const deadline = performance.now() + timeoutMs;
  const tmp = path.join(path.dirname(lockFile), `.${path.basename(lockFile)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    const fh = await fsp.open(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
    try {
      await fh.writeFile(await lockText());
      await applyOwnerTo(fh, o.owner);
    } finally {
      await fh.close();
    }
    for (let attempt = 0; ; attempt++) {
      if (await linkLock(tmp, lockFile)) return;
      const held = await readLock(lockFile, isAlive);
      if (held === null) continue;
      if (held.stale) {
        await o.onStaleForTests?.();
        await removeStale(lockFile, held.id, tmp, isAlive, o);
        if ((await readLock(lockFile, isAlive))?.id !== held.id) continue;
      }
      if (performance.now() > deadline) throw new Error(`timed out waiting for the lock ${lockFile} (held by pid ${held.pid ?? 'unknown'})`);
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
