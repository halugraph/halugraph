/**
 * Small filesystem helpers used by the server core: atomic writes, recursive copy, hashing, listing.
 *
 * Windows (spec §10 "Filesystem"): another process may hold a file for a moment — antivirus, the search
 * indexer, an editor or the preview server reading it — and a rename or mkdir then fails with EPERM /
 * EBUSY / EACCES. Those steps are retried with a bounded backoff (`transientRetryDelay`, a pure policy:
 * ~2.8 s at most, only on win32 — on POSIX these codes are real permission errors and fail at once).
 * A rename onto an existing folder or a read-only file is never retried (it cannot succeed). Permission
 * bits do not exist on Windows: `chmod` is skipped there (atomicWrite / copyDir keep modes on POSIX only);
 * atomicWrite replaces a file with the read-only attribute as POSIX replaces a 0444 file (the attribute is
 * cleared for the rename and set again — the file stays read-only for other programs).
 * `rmrf` retries the whole removal the same way (plus ENOTEMPTY / EBUSY everywhere) — never with Node's own
 * `maxRetries`, which is exponential in the folder depth when something stays locked (see rmrf).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isInside } from './paths';

/** sha1 hex digest of a string (utf8) or buffer. */
export function sha1(content: string | Uint8Array): string {
  return createHash('sha1').update(content).digest('hex');
}

/**
 * True for editor / tool temp files that must never be treated as project files: our own atomic-write
 * temps (`.name.<pid>.<rand>.tmp`), `*.tmp`, backups `name~`, vim swap files, emacs `#name#` / `.#name`.
 */
export function isTempFile(name: string): boolean {
  const base = path.basename(name);
  return (
    base.endsWith('.tmp') ||
    base.endsWith('~') ||
    /^\..*\.sw[a-px]$/.test(base) ||
    /^#.*#$/.test(base) ||
    base.startsWith('.#')
  );
}

/** true when `p` exists (following symlinks). */
export async function exists(p: string): Promise<boolean> {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

/** mkdir -p (on Windows, a folder that is still being deleted — EPERM — is retried, see transientRetryDelay). */
export async function ensureDir(dir: string, opts: RetryOptions = {}): Promise<void> {
  const mkdir = opts.fs?.mkdir ?? fsp.mkdir;
  await retryTransient(() => mkdir(dir, { recursive: true }), opts);
}

/**
 * rm -rf (missing paths are fine). A removal that fails with a transient error (rmrfRetryDelay: a file
 * written into a folder being removed — ENOTEMPTY; on Windows a file or folder held open — EBUSY / EPERM /
 * EACCES) is retried as a whole, ~2.8 s at most, then rejects.
 *
 * (Not Node's own `maxRetries`: the async fs.rm retries every nested entry with its own retry budget, so a
 * folder that stays locked — a terminal whose current folder it is — costs (maxRetries + 1)^depth
 * attempts: seconds at depth 3, forever inside node_modules.)
 */
export async function rmrf(p: string, opts: Pick<RetryOptions, 'platform' | 'sleep'> & { rm?: (p: string) => Promise<void> } = {}): Promise<void> {
  const rm = opts.rm ?? ((target: string) => fsp.rm(target, { recursive: true, force: true }));
  const sleep = opts.sleep ?? sleepMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return await rm(p);
    } catch (err) {
      const delay = rmrfRetryDelay(errCode(err), attempt, opts.platform);
      if (delay === null) throw err;
      await sleep(delay);
    }
  }
}

/**
 * The retry policy of rmrf (pure): like transientRetryDelay, plus ENOTEMPTY and EBUSY on every platform (a
 * concurrent writer adding a file while a folder is removed).
 */
export function rmrfRetryDelay(code: string | undefined, attempt: number, platform: NodeJS.Platform = process.platform): number | null {
  if (code === 'ENOTEMPTY' || code === 'EBUSY') return transientRetryDelay('EBUSY', attempt, 'win32');
  return transientRetryDelay(code, attempt, platform);
}

// ---------------------------------------------------------------------------
// Transient failures on Windows (antivirus, indexers, readers holding a file)
// ---------------------------------------------------------------------------

/** Error codes Windows reports while another process holds a file or folder for a moment. */
export const TRANSIENT_WIN32_CODES: readonly string[] = ['EPERM', 'EBUSY', 'EACCES'];

/** Waits (ms) before each retry of a transiently failing operation on Windows: ~2.8 s in total. */
export const TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [10, 20, 40, 80, 160, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250];

/**
 * The retry policy (pure): milliseconds to wait before retry number `attempt` (0-based) of an fs operation
 * that failed with `code`, or null to give up. Only Windows retries, and only TRANSIENT_WIN32_CODES, at
 * most TRANSIENT_RETRY_DELAYS_MS.length times; on other platforms these codes are real errors.
 */
export function transientRetryDelay(code: string | undefined, attempt: number, platform: NodeJS.Platform = process.platform): number | null {
  if (platform !== 'win32' || code === undefined || !TRANSIENT_WIN32_CODES.includes(code)) return null;
  if (!Number.isInteger(attempt) || attempt < 0) return null;
  return TRANSIENT_RETRY_DELAYS_MS[attempt] ?? null;
}

/** The fs calls the retrying helpers make (tests inject failing ones). */
export interface RetryFs {
  rename(from: string, to: string): Promise<void>;
  mkdir(dir: string, opts: { recursive: true }): Promise<unknown>;
}

export interface RetryOptions {
  /** Platform whose retry policy applies (default process.platform). */
  platform?: NodeJS.Platform;
  /** Replacement fs calls (tests). */
  fs?: Partial<RetryFs>;
  /** Replacement for setTimeout-based waiting (tests record the delays). */
  sleep?: (ms: number) => Promise<void>;
}

function errCode(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run `op`, retrying per transientRetryDelay. `permanent(err)` is asked before each retry: true rethrows
 * at once (e.g. a rename onto a folder, which Windows also reports as EPERM).
 */
export async function retryTransient<T>(op: () => Promise<T>, opts: RetryOptions = {}, permanent?: (err: unknown) => Promise<boolean>): Promise<T> {
  const sleep = opts.sleep ?? sleepMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (err) {
      const delay = transientRetryDelay(errCode(err), attempt, opts.platform);
      if (delay === null || (permanent && (await permanent(err)))) throw err;
      await sleep(delay);
    }
  }
}

/**
 * fs.rename, retried on Windows while another process holds `from` or `to` (see transientRetryDelay).
 * Never retried when `to` is an existing folder or a read-only file: Windows cannot replace those.
 */
export async function renameRetrying(from: string, to: string, opts: RetryOptions = {}): Promise<void> {
  const rename = opts.fs?.rename ?? fsp.rename;
  await retryTransient(() => rename(from, to), opts, async () => {
    const st = await fsp.stat(to).catch(() => null);
    return st !== null && (st.isDirectory() || (st.mode & 0o200) === 0);
  });
}

/** File content as utf8, or null when it does not exist / is not a readable file. */
export async function readTextIfExists(file: string): Promise<string | null> {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Write `content` to `file` atomically: write a temp file in the same directory (a dotfile ending in
 * `.tmp` named after a prefix of the file name, ignored by the watcher), then rename it over the target. Parent folders are created. The
 * permission bits of a replaced file are kept (Windows: its read-only attribute — a read-only file is
 * replaced all the same, as on POSIX). Readers never observe a partially written file.
 */
export async function atomicWrite(file: string, content: string | Uint8Array, opts: RetryOptions = {}): Promise<void> {
  const dir = path.dirname(file);
  // A concurrent "remove empty folders" (ProjectStore deletes) may drop `dir` between mkdir and
  // write/rename; that surfaces as ENOENT and is retried a few times. (On Windows the rename and the
  // mkdir also retry transient EPERM / EBUSY / EACCES, see transientRetryDelay.)
  for (let attempt = 0; ; attempt++) {
    try {
      await ensureDir(dir, opts);
      await writeViaTemp(file, content, opts);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || attempt >= 3) throw err;
    }
  }
}

async function writeViaTemp(file: string, content: string | Uint8Array, opts: RetryOptions): Promise<void> {
  // only a prefix of the name, so names near the 255-byte limit still leave room for the suffix
  const tmp = path.join(path.dirname(file), `.${path.basename(file).slice(0, 40)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const win = (opts.platform ?? process.platform) === 'win32';
  let readOnly = false; // Windows: the target has the read-only attribute
  try {
    let mode: number | undefined;
    const st = await fsp.stat(file).catch(() => null);
    if (st?.isFile()) {
      // (Windows has no permission bits: nothing to keep — and a read-only attribute must not be copied to
      // the temp file, the next write could not replace it)
      if (!win) mode = st.mode & 0o7777;
      else readOnly = (st.mode & 0o200) === 0;
    }
    await fsp.writeFile(tmp, content, mode === undefined ? undefined : { mode });
    if (mode !== undefined) await fsp.chmod(tmp, mode);
    // Windows cannot rename onto a read-only file (EPERM); POSIX replaces it (and keeps its mode, above).
    // Same result there: clear the attribute for the rename, set it again on the new file.
    if (readOnly) await fsp.chmod(file, 0o666);
    try {
      await renameRetrying(tmp, file, opts);
    } finally {
      if (readOnly) await fsp.chmod(file, 0o444).catch(() => undefined);
    }
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export interface CopyDirOptions {
  /** Replace existing files in the destination (default true). */
  overwrite?: boolean;
  /**
   * Called with the posix path relative to `src` (and the entry); return false to skip it.
   * A skipped directory skips its whole subtree.
   */
  filter?: (rel: string, entry: Dirent) => boolean;
  /**
   * *(M7)* A symlinked file is copied only when its real path is inside `src`'s (default: every symlinked file is
   * copied as its content) — a build must not turn a link to `~/.claude/.credentials.json` into a plain copy.
   */
  linksInside?: boolean;
}

/**
 * Recursively copy `src` into `dst` (created if needed). Regular files keep their permission bits (POSIX);
 * symlinks to files are copied as regular files, dangling symlinks and special files are skipped;
 * empty folders are created. Returns the copied files as sorted posix paths relative to `src`.
 */
export async function copyDir(src: string, dst: string, opts: CopyDirOptions = {}): Promise<string[]> {
  const overwrite = opts.overwrite ?? true;
  const copied: string[] = [];
  const srcStat = await fsp.stat(src);
  if (!srcStat.isDirectory()) throw new Error(`copyDir: ${src} is not a directory`);
  const realSrc = opts.linksInside ? await fsp.realpath(src) : '';

  async function visit(rel: string): Promise<void> {
    const from = path.join(src, rel);
    const to = path.join(dst, rel);
    await ensureDir(to);
    const entries = await fsp.readdir(from, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (opts.filter && !opts.filter(childRel, entry)) return;
        const childFrom = path.join(from, entry.name);
        let stat;
        try {
          stat = await fsp.stat(childFrom); // follows symlinks
        } catch {
          return; // dangling symlink
        }
        if (stat.isDirectory()) {
          if (entry.isSymbolicLink()) return; // never follow directory symlinks (cycles)
          await visit(childRel);
          return;
        }
        if (!stat.isFile()) return;
        if (opts.linksInside && entry.isSymbolicLink()) {
          const real = await fsp.realpath(childFrom).catch(() => null);
          if (real === null || !isInside(real, realSrc)) return;
        }
        const childTo = path.join(to, entry.name);
        if (!overwrite && (await exists(childTo))) return;
        await fsp.copyFile(childFrom, childTo);
        // (Windows: no permission bits — chmod would only toggle the read-only attribute, which copyFile keeps)
        if (process.platform !== 'win32') await fsp.chmod(childTo, stat.mode & 0o7777);
        copied.push(childRel);
      }),
    );
  }

  await visit('');
  return copied.sort(compareCodeUnits);
}

export interface WalkOptions {
  /** Include dotfiles and dot-directories (default false). */
  includeHidden?: boolean;
  /** Include temp files (see isTempFile; default false). */
  includeTemp?: boolean;
}

/**
 * Regular files below `dir` (recursive, symlinked files included, symlinked directories not followed)
 * as sorted posix paths relative to `dir`. A missing directory yields [].
 */
export async function walkFiles(dir: string, opts: WalkOptions = {}): Promise<string[]> {
  const out: string[] = [];

  async function visit(rel: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(rel ? path.join(dir, rel) : dir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries.map(async (entry) => {
        if (!opts.includeHidden && entry.name.startsWith('.')) return;
        if (!opts.includeTemp && isTempFile(entry.name)) return;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) return visit(childRel);
        if (entry.isFile()) {
          out.push(childRel);
          return;
        }
        if (entry.isSymbolicLink()) {
          try {
            if ((await fsp.stat(path.join(dir, childRel))).isFile()) out.push(childRel);
          } catch {
            // dangling
          }
        }
      }),
    );
  }

  await visit('');
  return out.sort(compareCodeUnits);
}

/**
 * Serializes async work: `run(fn)` starts `fn` only after every previously queued task settled.
 * A failing task does not block the queue; its error is returned to its own caller only.
 */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  /** True while a task is running or queued. */
  get busy(): boolean {
    return this.pending > 0;
  }

  /** Tasks queued behind the running one (lets a test wait until a task is known to be queued). */
  get waiting(): number {
    return Math.max(0, this.pending - 1);
  }

  run<T>(fn: () => T | Promise<T>): Promise<T> {
    this.pending++;
    const result = this.tail.then(fn, fn) as Promise<T>;
    this.tail = result.then(
      () => this.pending--,
      () => this.pending--,
    );
    return result;
  }
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
