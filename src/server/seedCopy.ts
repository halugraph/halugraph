/**
 * Seeded compile folders (spec §5.6): copy the `app/` of the previous compile into a new compile's
 * `app/` so the agent only touches what changed and dependencies / caches need no reinstall.
 *
 * `copySeed(src, dst, opts)`:
 *  - copies sources, config, lockfiles, `node_modules/` (verbatim — packages may ship anything) and the
 *    Vite / TypeScript caches (`node_modules/.vite`, `*.tsbuildinfo`);
 *  - skips `dist` at the top of the app (a stale `vite build` output — a symlink too, which could point the
 *    new compile at the old compile's build), and — outside `node_modules/` —
 *    logs (`*.log`) and temp files (`isTempFile`: `*.tmp`, `*~`, vim swap, emacs `#x#` / `.#x`);
 *  - clones files copy-on-write where the file system supports it (`COPYFILE_FICLONE`: btrfs, XFS, APFS,
 *    ReFS) and copies them normally otherwise — never a hard link, so the new compile can never change the
 *    old one; permission bits are kept;
 *  - recreates symlinks as symlinks (never follows them — a link to a folder outside the app, or a cycle,
 *    is copied as the link itself); an absolute target inside the seed is rebased into the copy (compared
 *    by the platform's rules: case-insensitive on Windows, `\\?\` prefixes seen through);
 *  - Windows without the symlink privilege (no Developer Mode, not elevated: `symlink` fails with EPERM):
 *    a link to a file is copied as the file it points to, a link to a folder becomes a junction (which
 *    needs no privilege), a dangling link is skipped — each reported in `unlinked` (npm's own links in
 *    `node_modules/.bin` are `.cmd` shims there, so this is rare);
 *  - skips special files (FIFOs, sockets, devices) and reports them in `skipped`;
 *  - is fully asynchronous: a fixed pool of `concurrency` workers (one file operation each at a time) takes
 *    entries from one depth-first queue; folders are listed in small batches (`opendir`) and a folder with
 *    very many entries copies some of them before listing more, so memory stays bounded and no event-loop
 *    turn does much work (100k files in one folder included);
 *  - checks `signal` between entries and — on abort or error — rejects only after every in-flight
 *    operation settled, so the caller can remove the partial copy without racing a late write.
 *
 * `dst` must not exist yet (its parent is created). Errors: `EEXIST` (dst exists), `ENOENT` (no seed),
 * "not a folder", the first fs error of the copy, or an `AbortError`.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isTempFile } from './fsutil';
import { isInside } from './paths';

/** Default number of file operations in flight (libuv's thread pool has 4 threads; a few more keep it busy). */
export const SEED_COPY_CONCURRENCY = 8;

export interface SeedCopyOptions {
  /** Checked before every entry; an abort rejects with an `AbortError` once in-flight work settled. */
  signal?: AbortSignal;
  /** File operations in flight at most (default SEED_COPY_CONCURRENCY). */
  concurrency?: number;
  /** Test hook: runs (inside a concurrency slot) before each file / symlink is copied. */
  beforeEntry?: (rel: string) => void | Promise<void>;
  /** Test hook: replaces fs.symlink (e.g. to fail with EPERM like Windows without the privilege). */
  symlink?: (target: string, file: string, type?: 'file' | 'dir' | 'junction') => Promise<void>;
}

export interface SeedCopyResult {
  /** Regular files copied. */
  files: number;
  /** Symlinks recreated. */
  links: number;
  /** Folders created (the app folder itself not counted). */
  dirs: number;
  /** Special files that were skipped (posix paths relative to the seed). */
  skipped: string[];
  /**
   * Symlinks that could not be created as symlinks (Windows without the privilege, see the module
   * header), with what was done instead: `copied` (the file it points to), `junction`, `skipped` (dangling).
   */
  unlinked: Array<{ path: string; as: 'copied' | 'junction' | 'skipped' }>;
}

/**
 * True for seed entries that are not copied: `dist` at the top of the app, and outside `node_modules/`
 * logs and temp files (files only). `rel` is the posix path relative to the app folder.
 */
export function isSeedExcluded(rel: string, isDir: boolean): boolean {
  const segs = rel.split('/');
  if (segs[0] === 'dist') return true;
  if (isDir || segs.slice(0, -1).includes('node_modules')) return false;
  const name = segs[segs.length - 1] ?? '';
  return name.endsWith('.log') || isTempFile(name);
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error('the seed copy was aborted');
  err.name = 'AbortError';
  return err;
}

/** A queued entry of the copy (posix path relative to the seed). */
interface Item {
  rel: string;
  kind: 'dir' | 'file' | 'link';
}

/**
 * Entries waiting in the queue before a folder reader stops listing and copies some of them itself — keeps
 * memory bounded for folders with very many entries (a flat folder of 100k files).
 */
const QUEUE_HIGH = 1024;
/** Entries fetched per folder read (`opendir`): small batches, so no event-loop turn converts a huge listing. */
const DIR_BATCH = 64;

/** Copy the app folder `src` into the new folder `dst` (see the module header). */
export async function copySeed(src: string, dst: string, opts: SeedCopyOptions = {}): Promise<SeedCopyResult> {
  const { signal } = opts;
  if (signal?.aborted) throw abortError(signal);
  const st = await fsp.stat(src);
  if (!st.isDirectory()) throw new Error(`the seed ${src} is not a folder`);
  const srcRoot = path.resolve(src);
  const dstRoot = path.resolve(dst);
  await fsp.mkdir(path.dirname(dstRoot), { recursive: true });
  await fsp.mkdir(dstRoot); // EEXIST when it exists: never merge into an existing app

  const result: SeedCopyResult = { files: 0, links: 0, dirs: 0, skipped: [], unlinked: [] };
  const symlink = opts.symlink ?? ((target: string, file: string, type?: 'file' | 'dir' | 'junction') => fsp.symlink(target, file, type));
  let failure: unknown;
  const stopped = (): boolean => failure !== undefined || signal?.aborted === true;
  const from = (rel: string): string => (rel ? path.join(srcRoot, ...rel.split('/')) : srcRoot);
  const to = (rel: string): string => (rel ? path.join(dstRoot, ...rel.split('/')) : dstRoot);

  // A fixed pool of workers takes entries from one queue (LIFO: depth first, so the queue stays small).
  // Each worker runs one file operation at a time, so at most `concurrency` are in flight.
  const workers = Math.max(1, Math.floor(opts.concurrency ?? SEED_COPY_CONCURRENCY));
  const queue: Item[] = [{ rel: '', kind: 'dir' }];
  let busy = 0;
  let idle: Array<() => void> = [];
  const wakeAll = (): void => {
    const w = idle;
    idle = [];
    for (const f of w) f();
  };
  const push = (item: Item): void => {
    queue.push(item);
    idle.shift()?.();
  };

  const copyOne = async (item: Item): Promise<void> => {
    await opts.beforeEntry?.(item.rel);
    if (stopped()) return;
    if (item.kind === 'link') {
      let target = await fsp.readlink(from(item.rel));
      if (path.isAbsolute(target) && isInside(path.resolve(target), srcRoot)) target = path.join(dstRoot, path.relative(srcRoot, path.resolve(target)));
      // what the link points to (Windows needs the link type; the EPERM fallback needs it too)
      const pointsTo = (): Promise<fs.Stats | null> => fsp.stat(from(item.rel)).catch(() => null);
      const type = process.platform === 'win32' ? ((await pointsTo())?.isDirectory() ? 'dir' : 'file') : undefined;
      try {
        await symlink(target, to(item.rel), type);
        result.links++;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
        await linkFallback(item.rel, target, await pointsTo());
      }
    } else {
      await fsp.copyFile(from(item.rel), to(item.rel), fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      result.files++;
    }
  };

  /** No privilege to create symlinks (Windows): copy a file, junction a folder, skip a dangling link. */
  const linkFallback = async (rel: string, target: string, pointsTo: fs.Stats | null): Promise<void> => {
    if (pointsTo?.isFile()) {
      await fsp.copyFile(from(rel), to(rel), fs.constants.COPYFILE_EXCL); // (follows the link)
      result.files++;
      result.unlinked.push({ path: rel, as: 'copied' });
    } else if (pointsTo?.isDirectory()) {
      // a junction needs an absolute target (relative ones are resolved from the link's folder)
      await symlink(path.resolve(path.dirname(to(rel)), target), to(rel), 'junction');
      result.links++;
      result.unlinked.push({ path: rel, as: 'junction' });
    } else {
      result.unlinked.push({ path: rel, as: 'skipped' });
    }
  };

  const readDir = async (rel: string): Promise<void> => {
    if (rel) {
      await fsp.mkdir(to(rel));
      result.dirs++;
    }
    if (stopped()) return;
    const dir = await fsp.opendir(from(rel), { bufferSize: DIR_BATCH });
    // (for await closes the folder handle on break and on errors)
    for await (const entry of dir) {
      if (stopped()) break;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const isDir = entry.isDirectory();
      if (isSeedExcluded(childRel, isDir)) continue; // (also a top-level `dist` symlink, a `*.log` link)
      if (isDir) push({ rel: childRel, kind: 'dir' });
      else if (entry.isFile()) push({ rel: childRel, kind: 'file' });
      else if (entry.isSymbolicLink()) push({ rel: childRel, kind: 'link' });
      else result.skipped.push(childRel); // FIFO, socket, device
      // a folder with very many entries: copy some of them before listing more (bounded memory)
      while (queue.length > QUEUE_HIGH && !stopped()) await run(queue.pop()!);
    }
  };

  const run = (item: Item): Promise<void> => (item.kind === 'dir' ? readDir(item.rel) : copyOne(item));

  const worker = async (): Promise<void> => {
    for (;;) {
      if (stopped()) return;
      const item = queue.pop();
      if (item === undefined) {
        if (busy === 0) {
          wakeAll();
          return;
        }
        await new Promise<void>((resolve) => idle.push(resolve));
        continue;
      }
      busy++;
      try {
        await run(item);
      } catch (err) {
        failure ??= err;
      } finally {
        busy--;
        if (busy === 0 || stopped()) wakeAll();
      }
    }
  };

  // every worker returns only after its own operation settled, so nothing is in flight after this
  await Promise.all(Array.from({ length: workers }, worker));
  if (failure !== undefined) throw failure;
  if (signal?.aborted) throw abortError(signal);
  result.skipped.sort();
  result.unlinked.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return result;
}
