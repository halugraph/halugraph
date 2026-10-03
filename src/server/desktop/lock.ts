/**
 * `<B>/update.lock` (spec §14.7 step 1; installers): one updater at a time per install folder.
 *
 * The lock file is created with `O_EXCL` (`wx`) and holds `{"pid": <n>, "startedAt": "<ISO time>"}`. It is **stale**
 * when its pid is not alive or it is `UPDATE_LOCK_STALE_MS` (30 min) old; a stale lock is taken over. A lock whose
 * content cannot be read (an updater between creating and writing it, or a damaged file) counts by its file time.
 * Taking over removes the stale file only while it still holds what was judged stale, then creates a new one with
 * `O_EXCL` again, so of several takers at most one wins (a tiny window remains between the re-read and the removal;
 * the steps after it are idempotent).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { UPDATE_LOCK_STALE_MS } from '../../shared/desktop';
import { UPDATE_LOCK } from './install';

export interface LockInfo {
  pid: number;
  startedAt: string;
}

export type LockResult = { ok: true; release(): Promise<void> } | { ok: false; holder: LockInfo | null };

export interface LockOptions {
  /** Milliseconds since the epoch (injected clock). */
  now: number;
  /** The pid written into the lock (default this process's). */
  pid?: number;
  /** Liveness of a pid (default `pidAlive`). */
  isAlive?: (pid: number) => boolean;
}

/** Whether a process with this pid exists (`kill(pid, 0)`; EPERM = it exists, owned by someone else). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function asLockInfo(text: string): LockInfo | null {
  try {
    const v = JSON.parse(text) as unknown;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
    const { pid, startedAt } = v as Record<string, unknown>;
    if (typeof pid !== 'number' || typeof startedAt !== 'string') return null;
    return { pid, startedAt };
  } catch {
    return null;
  }
}

/**
 * Whether a lock is stale (pure): its pid not alive, or its start (`startedAt`, else the file's `mtimeMs`)
 * `UPDATE_LOCK_STALE_MS` ago or longer. An unreadable lock (`info` null) has no pid to ask: only its age counts.
 */
export function lockIsStale(info: LockInfo | null, mtimeMs: number, now: number, isAlive: (pid: number) => boolean): boolean {
  if (info && !isAlive(info.pid)) return true;
  const started = info ? Date.parse(info.startedAt) : Number.NaN;
  const since = Number.isFinite(started) ? started : mtimeMs;
  return now - since >= UPDATE_LOCK_STALE_MS;
}

/** The lock's content, or null when there is none or it cannot be read. */
export async function readLock(base: string): Promise<LockInfo | null> {
  try {
    return asLockInfo(await fsp.readFile(path.join(base, UPDATE_LOCK), 'utf8'));
  } catch {
    return null;
  }
}

/** Take `<B>/update.lock`, or name its holder. Rejects only on an unexpected file system error. */
export async function takeLock(base: string, opts: LockOptions): Promise<LockResult> {
  const file = path.join(base, UPDATE_LOCK);
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? pidAlive;
  const mine = `${JSON.stringify({ pid, startedAt: new Date(opts.now).toISOString() })}\n`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fh = await fsp.open(file, 'wx');
      try {
        await fh.writeFile(mine);
      } finally {
        await fh.close();
      }
      return {
        ok: true,
        release: async () => {
          const now = await fsp.readFile(file, 'utf8').catch(() => null);
          if (now === mine) await fsp.rm(file, { force: true });
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    let text: string;
    let mtimeMs: number;
    try {
      [text, mtimeMs] = await Promise.all([fsp.readFile(file, 'utf8'), fsp.stat(file).then((s) => s.mtimeMs)]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // released meanwhile: try again
      throw err;
    }
    const info = asLockInfo(text);
    if (!lockIsStale(info, mtimeMs, opts.now, isAlive)) return { ok: false, holder: info };
    // stale: remove it only while it still holds what was judged
    const again = await fsp.readFile(file, 'utf8').catch(() => null);
    if (again === text) await fsp.rm(file, { force: true });
  }
  return { ok: false, holder: await readLock(base) };
}
