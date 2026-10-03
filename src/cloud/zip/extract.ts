/**
 * *(M7, zip; spec §13.15 Writing the working tree)* Writes an opened archive's entries into a fresh, empty staging
 * folder `dest` (the caller made it, and already left out the entries it does not take: the layout, `.git/`, ignored
 * files — D30):
 *
 * 1. **folders** — every folder an entry names or implies, shallowest first, each made by `mkdir` (one level, never
 *    `recursive`) and then `fchmod` 0755 through a handle opened `O_DIRECTORY | O_NOFOLLOW`; one that exists already
 *    fails (`EEXIST`): every component is made by the extractor itself, so no write goes through a link;
 * 2. **files** — opened `O_CREAT | O_EXCL | O_NOFOLLOW | O_WRONLY` (a file or a link already there: `EEXIST`, nothing
 *    overwritten), filled from `zip.read` (inflated and checked there), then `fchmod` 0644 or 0755: the entry's
 *    `executable` when it has a Unix mode, else `executableFor(e, relPath)` (HEAD's tree, else `tools/cmd/`);
 * 3. **links** — `symlink(target, path)`, the target's bytes as stored (the reader checked them).
 *
 * The prefix `stripPrefix` (`<stem>/`, `<repo>-<branch>/` or '') is removed from every name; an entry outside it, or
 * one whose remaining name the name rules refuse, is an internal error. Bytes written (file contents and link
 * targets) are counted against `maxBytes` again (`zip-too-large` · `uncompressed-bytes`). A full disk or quota
 * (`ENOSPC` / `EDQUOT`) → `ExtractFullError` (`code: 'full'`, the operation's 507). Times are not restored. On any
 * failure the caller removes `dest`; nothing is ever written outside it.
 *
 * `extractEntriesWith(…, io)` takes the file-system calls (`ExtractIo`) so tests can inject failures and record the
 * order.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ZIP_UPLOAD_LIMITS } from '../../shared/zipRules';
import { nameProblem } from './names';
import { ZipRefusal, type ExtractEntries, type ExtractOptions, type OpenedZip, type ZipEntry } from './types';

/** A full disk or quota while extracting (the operation's 507 `full`). */
export class ExtractFullError extends Error {
  readonly code = 'full' as const;

  constructor(cause: unknown) {
    super('the workspace is full: the .zip does not fit', { cause });
    this.name = 'ExtractFullError';
  }
}

/** The file-system calls of the extractor. */
export interface ExtractIo {
  mkdir(p: string, mode: number): Promise<void>;
  /** Sets a folder's mode through a handle opened without following a link. */
  chmodDir(p: string, mode: number): Promise<void>;
  open(p: string, flags: number, mode: number): Promise<fsp.FileHandle>;
  symlink(target: Buffer, p: string): Promise<void>;
}

const { O_CREAT, O_EXCL, O_NOFOLLOW, O_WRONLY, O_RDONLY, O_DIRECTORY } = fs.constants;
const FILE_FLAGS = O_CREAT | O_EXCL | O_NOFOLLOW | O_WRONLY;

export const defaultExtractIo: ExtractIo = {
  async mkdir(p, mode) {
    await fsp.mkdir(p, { mode });
  },
  async chmodDir(p, mode) {
    const fh = await fsp.open(p, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    try {
      await fh.chmod(mode);
    } finally {
      await fh.close();
    }
  },
  open: (p, flags, mode) => fsp.open(p, flags, mode),
  symlink: (target, p) => fsp.symlink(target, p),
};

function isFull(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
}

function abortError(): Error {
  const e = new Error('the extraction was aborted');
  e.name = 'AbortError';
  return e;
}

interface Item {
  e: ZipEntry;
  rel: string;
}

export async function extractEntriesWith(zip: OpenedZip, entries: readonly ZipEntry[], dest: string, o: ExtractOptions, io: ExtractIo = defaultExtractIo): Promise<{ files: number; bytes: number }> {
  const prefix = o.stripPrefix;
  const folders = new Set<string>();
  const files: Item[] = [];
  const links: Item[] = [];
  for (const e of entries) {
    if (!e.name.startsWith(prefix)) throw new Error('zip extract: an entry outside the root');
    const rel = e.name.slice(prefix.length);
    if (rel === '') continue; // the root folder itself
    if (nameProblem(rel) !== null) throw new Error('zip extract: an unsafe name reached the extractor');
    const key = e.kind === 'dir' ? rel.slice(0, -1) : rel;
    if (e.kind === 'dir') folders.add(key);
    else if (e.kind === 'link') links.push({ e, rel: key });
    else files.push({ e, rel: key });
    for (let i = key.lastIndexOf('/'); i > 0; i = key.lastIndexOf('/', i - 1)) {
      const anc = key.slice(0, i);
      if (folders.has(anc)) break;
      folders.add(anc);
    }
  }
  const depth = (s: string) => s.split('/').length;
  const ordered = [...folders].sort((a, b) => depth(a) - depth(b) || Buffer.compare(Buffer.from(a), Buffer.from(b)));

  const signal = o.signal;
  const stop = () => {
    if (signal?.aborted) throw abortError();
  };
  let bytes = 0;
  let count = 0;
  const count1 = (n: number) => {
    bytes += n;
    if (bytes > o.maxBytes) throw new ZipRefusal({ code: 'zip-too-large', rule: 'uncompressed-bytes', limit: o.maxBytes });
  };

  try {
    for (const f of ordered) {
      stop();
      const p = path.join(dest, f);
      await io.mkdir(p, 0o755);
      await io.chmodDir(p, 0o755);
    }
    for (const { e, rel } of files) {
      stop();
      const fh = await io.open(path.join(dest, rel), FILE_FLAGS, 0o600);
      try {
        for await (const chunk of zip.read(e, { signal })) {
          const b = chunk as Buffer;
          count1(b.length);
          let at = 0;
          while (at < b.length) {
            const { bytesWritten } = await fh.write(b, at, b.length - at);
            at += bytesWritten;
          }
        }
        const exec = e.unixMode ? e.executable : (o.executableFor?.(e, rel) ?? false);
        await fh.chmod(exec ? 0o755 : 0o644);
      } finally {
        await fh.close();
      }
      count++;
    }
    for (const { e, rel } of links) {
      stop();
      const target = await zip.readBuffer(e, ZIP_UPLOAD_LIMITS.linkTargetBytes);
      count1(target.length);
      await io.symlink(target, path.join(dest, rel));
      count++;
    }
  } catch (err) {
    if (isFull(err)) throw new ExtractFullError(err);
    throw err;
  }
  return { files: count, bytes };
}

export const extractEntries: ExtractEntries = (zip, entries, dest, o) => extractEntriesWith(zip, entries, dest, o);
