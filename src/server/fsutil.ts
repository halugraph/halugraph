/**
 * Small filesystem helpers used by the server core: atomic writes, recursive copy, hashing, listing.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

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

/** mkdir -p */
export async function ensureDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
}

/** rm -rf (missing paths are fine; retries transient EBUSY/ENOTEMPTY). */
export async function rmrf(p: string): Promise<void> {
  await fsp.rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
 * permission bits of a replaced file are kept. Readers never observe a partially written file.
 */
export async function atomicWrite(file: string, content: string | Uint8Array): Promise<void> {
  const dir = path.dirname(file);
  // A concurrent "remove empty folders" (ProjectStore deletes) may drop `dir` between mkdir and
  // write/rename; that surfaces as ENOENT and is retried a few times.
  for (let attempt = 0; ; attempt++) {
    try {
      await ensureDir(dir);
      await writeViaTemp(file, content);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || attempt >= 3) throw err;
    }
  }
}

async function writeViaTemp(file: string, content: string | Uint8Array): Promise<void> {
  // only a prefix of the name, so names near the 255-byte limit still leave room for the suffix
  const tmp = path.join(path.dirname(file), `.${path.basename(file).slice(0, 40)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    let mode: number | undefined;
    try {
      const st = await fsp.stat(file);
      if (st.isFile()) mode = st.mode & 0o7777;
    } catch {
      // new file
    }
    await fsp.writeFile(tmp, content, mode === undefined ? undefined : { mode });
    if (mode !== undefined) await fsp.chmod(tmp, mode);
    await fsp.rename(tmp, file);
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
}

/**
 * Recursively copy `src` into `dst` (created if needed). Regular files keep their permission bits;
 * symlinks to files are copied as regular files, dangling symlinks and special files are skipped;
 * empty folders are created. Returns the copied files as sorted posix paths relative to `src`.
 */
export async function copyDir(src: string, dst: string, opts: CopyDirOptions = {}): Promise<string[]> {
  const overwrite = opts.overwrite ?? true;
  const copied: string[] = [];
  const srcStat = await fsp.stat(src);
  if (!srcStat.isDirectory()) throw new Error(`copyDir: ${src} is not a directory`);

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
        const childTo = path.join(to, entry.name);
        if (!overwrite && (await exists(childTo))) return;
        await fsp.copyFile(childFrom, childTo);
        await fsp.chmod(childTo, stat.mode & 0o7777);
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
