/**
 * The project's `assets/` folder (spec §12 "Storage", "Server & API"): attached files, content-addressed
 * as `assets/<sha256[0:16]>-<sanitized original name>` (`assetFileName` in src/shared/attachments.ts),
 * immutable and deduplicated.
 *
 *  - `upload(name, bytes, { maxBytes, declared })` streams the bytes into a temp file under
 *    `agents/tmp/` (git-ignored by every project, same file system as `assets/`, so a save running during
 *    an upload never commits a half-written file) while hashing them (sha256) and keeping the head / tail
 *    for sniffing; more than `maxBytes` → StoreError 413 (the temp file is removed). Then, serialized per
 *    project: an existing file with the same address and the same sha256 → `existed: true`; otherwise the
 *    temp file is renamed into place (a tampered file at the address is replaced).
 *  - The listing (`list()`, `record()`, `current()`) holds regular files directly in `assets/` whose
 *    path is a content address (`isAssetPath`): README.md, dot files, temp files, hand-named files,
 *    sub-folders and symlinks are ignored — so they are never served, reported as unused or cleaned up.
 *  - Facts (sha256, MIME, dimensions, duration; assetSniff.ts) are cached by file name + size + mtime, so
 *    listing is a readdir + one stat per file after the first read (a compile snapshot keeps the mtime of
 *    the files it copies and hits the same cache).
 *  - `'change'` (AssetInfo[]) is emitted whenever the listing changed (upload, remove, refresh after an
 *    external change seen by the watcher).
 */
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AssetUploadResponse } from '../shared/api';
import { assetFileName, isAssetPath } from '../shared/attachments';
import { ASSETS_DIR, type AssetInfo } from '../shared/types';
import { compareStrings } from '../shared/util';
import { SNIFF_HEAD_BYTES, SNIFF_TAIL_BYTES, sniffAsset } from './assetSniff';
import { Mutex, isTempFile, renameRetrying, retryTransient } from './fsutil';
import { StoreError } from './paths';
import { say } from './siteWords';

/** Default per-file size limit (spec §12: 50 MB, `--max-attachment-mb`). */
export const DEFAULT_MAX_ATTACHMENT_MB = 50;
export const DEFAULT_MAX_ATTACHMENT_BYTES = DEFAULT_MAX_ATTACHMENT_MB * 1024 * 1024;
/** Where uploads are streamed before they are renamed into `assets/` (git-ignored: `agents/tmp/*`). */
export const UPLOAD_TMP_DIR = 'agents/tmp';
/** Longest original name accepted (characters). */
const MAX_ORIGINAL_NAME = 1024;
const FACTS_CACHE_LIMIT = 5000;

type Facts = Omit<AssetInfo, 'file'>;

/** Facts by `name \0 size \0 mtimeMs` (module-wide: snapshot stores share it). */
const factsCache = new Map<string, Facts>();

/** Whole milliseconds: a copy whose mtime was set with utimes (compile snapshots) keeps only those. */
function cacheKey(name: string, st: { size: number; mtimeMs: number }): string {
  return `${name}\0${st.size}\0${Math.floor(st.mtimeMs)}`;
}
function remember(key: string, facts: Facts): void {
  factsCache.delete(key);
  factsCache.set(key, facts);
  if (factsCache.size > FACTS_CACHE_LIMIT) factsCache.delete(factsCache.keys().next().value as string);
}

/** Test helper: forget every cached fact. */
export function clearFactsCache(): void {
  factsCache.clear();
}

/** Keeps the first SNIFF_HEAD_BYTES and the last SNIFF_TAIL_BYTES of a byte stream, and hashes all of it. */
class StreamProbe {
  private readonly hash = createHash('sha256');
  private readonly headParts: Buffer[] = [];
  private headLength = 0;
  private tailParts: Buffer[] = [];
  private tailLength = 0;
  size = 0;

  push(chunk: Uint8Array): void {
    const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.size += buf.length;
    this.hash.update(buf);
    if (this.headLength < SNIFF_HEAD_BYTES) {
      const part = buf.subarray(0, SNIFF_HEAD_BYTES - this.headLength);
      this.headParts.push(Buffer.from(part));
      this.headLength += part.length;
    }
    const tailPart = buf.length > SNIFF_TAIL_BYTES ? buf.subarray(buf.length - SNIFF_TAIL_BYTES) : buf;
    this.tailParts.push(Buffer.from(tailPart));
    this.tailLength += tailPart.length;
    while (this.tailParts.length > 1 && this.tailLength - this.tailParts[0].length >= SNIFF_TAIL_BYTES) this.tailLength -= this.tailParts.shift()!.length;
  }

  facts(name: string, declared?: string): Facts {
    const head = Buffer.concat(this.headParts);
    const tailAll = Buffer.concat(this.tailParts);
    const tail = tailAll.subarray(Math.max(0, tailAll.length - SNIFF_TAIL_BYTES));
    const sniffed = sniffAsset({ head, tail, size: this.size, name, declared });
    return { size: this.size, sha256: this.hash.digest('hex'), ...sniffed };
  }
}

let factsReads = 0;
/** Test helper: how many files were read for their facts so far (cache misses). */
export function factsReadCount(): number {
  return factsReads;
}

/** sha256, size and sniffed facts of a file on disk (one streaming read). */
export async function readAssetFacts(abs: string, name: string = path.basename(abs)): Promise<Facts> {
  factsReads++;
  const probe = new StreamProbe();
  for await (const chunk of fs.createReadStream(abs, { highWaterMark: 1024 * 1024 })) probe.push(chunk as Buffer);
  return probe.facts(name);
}

/** `handle.write` may write only part of a buffer (a short write): write the rest too. */
async function writeFully(handle: fsp.FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk.subarray(offset));
    if (!(bytesWritten > 0)) throw Object.assign(new Error('the file could not be written (no bytes written)'), { code: 'EIO' });
    offset += bytesWritten;
  }
}

/** Is there a process with this pid (EPERM: yes, someone else's)? */
function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A full disk / quota while storing an upload → StoreError 507 with a hint; anything else unchanged. */
function storageError(err: unknown): unknown {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code !== 'ENOSPC' && code !== 'EDQUOT' && code !== 'EFBIG') return err;
  return new StoreError(
    507,
    code === 'EFBIG' ? 'the file is too large for the file system of the project folder' : 'the disk is full: the attachment could not be stored',
    'Free some disk space (e.g. delete old compiles in the Compiles panel, or run "Clean up unused attachments"), then attach the file again.',
  );
}

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export interface UploadOptions {
  /** Size limit in bytes (StoreError 413 above it). */
  maxBytes: number;
  /** The Content-Type the client declared (MIME fallback only). */
  declared?: string;
  /** Abort the upload (e.g. the request's connection closed). */
  signal?: AbortSignal;
}

function toInfo(file: string, facts: Facts): AssetInfo {
  const info: AssetInfo = { file, size: facts.size, mime: facts.mime, sha256: facts.sha256 };
  if (facts.width !== undefined && facts.height !== undefined) {
    info.width = facts.width;
    info.height = facts.height;
  }
  if (facts.duration !== undefined) info.duration = facts.duration;
  return info;
}

function sameListing(a: AssetInfo[], b: AssetInfo[]): boolean {
  return a.length === b.length && a.every((x, i) => JSON.stringify(x) === JSON.stringify(b[i]));
}

/** "12.5 MB" */
export function formatMb(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

export class AssetIndex extends EventEmitter {
  readonly root: string;
  /** Absolute `assets/` folder. */
  readonly dir: string;
  private listing: AssetInfo[] = [];
  private readonly placeLock = new Mutex();

  constructor(root: string) {
    super();
    this.root = path.resolve(root);
    this.dir = path.join(this.root, ASSETS_DIR);
  }

  /** The last known listing (sorted; copies). */
  current(): AssetInfo[] {
    return this.listing.map((a) => ({ ...a }));
  }

  /** Read `assets/` (see the module header), remember the listing (emits `'change'` when it changed). */
  async list(): Promise<AssetInfo[]> {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(this.dir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    const found: AssetInfo[] = [];
    await Promise.all(
      entries.map(async (e) => {
        const file = `${ASSETS_DIR}/${e.name}`;
        if (!e.isFile() || e.name.startsWith('.') || isTempFile(e.name) || !isAssetPath(file)) return;
        const info = await this.factsOf(file).catch(() => null);
        if (info) found.push(info);
      }),
    );
    found.sort((a, b) => compareStrings(a.file, b.file));
    this.update(found);
    return found.map((a) => ({ ...a }));
  }

  /** The listing keyed by project-relative path (ProjectContext.assets). */
  async record(): Promise<Record<string, AssetInfo>> {
    const out: Record<string, AssetInfo> = {};
    for (const a of await this.list()) out[a.file] = a;
    return out;
  }

  /** Re-read the folder; true (and `'change'`) when the listing changed. */
  async refresh(): Promise<boolean> {
    const before = this.listing;
    await this.list();
    return this.listing !== before;
  }

  /** The asset whose file name (no folder) is `name`, when it is listed: its absolute path and facts. */
  async open(name: string): Promise<{ abs: string; info: AssetInfo } | null> {
    if (typeof name !== 'string' || name.includes('/') || name.includes('\\') || name.includes('\0')) return null;
    const file = `${ASSETS_DIR}/${name}`;
    if (!isAssetPath(file) || isTempFile(name)) return null;
    const info = await this.factsOf(file).catch(() => null);
    return info ? { abs: path.join(this.dir, name), info } : null;
  }

  /**
   * Stream `source` into `assets/` (see the module header) → the upload response. StoreError 400 for an
   * unusable name, 413 above `maxBytes`; a failing / aborted source rejects with its error. Nothing is
   * left behind on failure.
   */
  async upload(originalName: string, source: AsyncIterable<Uint8Array>, opts: UploadOptions): Promise<AssetUploadResponse> {
    if (typeof originalName === 'string' && originalName.length > MAX_ORIGINAL_NAME) {
      throw new StoreError(400, `the file name is too long (${originalName.length} characters; at most ${MAX_ORIGINAL_NAME})`, 'Rename the file to something shorter and attach it again.');
    }
    if (typeof originalName !== 'string' || !originalName.trim()) {
      throw new StoreError(400, 'the upload needs the original file name', `Pass it as ?name=<file name> (1–${MAX_ORIGINAL_NAME} characters), e.g. PUT /api/assets?name=layout.png.`);
    }
    const tmpDir = path.join(this.root, UPLOAD_TMP_DIR);
    const tmp = path.join(tmpDir, `.hlg-upload-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
    const probe = new StreamProbe();
    let placed = false;
    let handle: fsp.FileHandle;
    try {
      await fsp.mkdir(tmpDir, { recursive: true });
      handle = await fsp.open(tmp, 'wx');
    } catch (err) {
      throw storageError(err); // a full disk already when creating the temp file → 507 as well
    }
    try {
      try {
        for await (const chunk of source) {
          if (aborted(opts.signal)) throw opts.signal!.reason ?? new Error('upload aborted');
          if (probe.size + chunk.byteLength > opts.maxBytes) {
            throw new StoreError(
              413,
              `the file is larger than the attachment limit of ${formatMb(opts.maxBytes)} (${opts.maxBytes} bytes)`,
              say('Attach a smaller file (compress the audio / video, scale the image down), or start halugraph with a higher limit: --max-attachment-mb <n> (or HALUGRAPH_MAX_ATTACHMENT_MB). Files above 10 MB grow the git history; see the docs about Git LFS.'),
            );
          }
          probe.push(chunk);
          await writeFully(handle, chunk);
        }
        if (aborted(opts.signal)) throw opts.signal!.reason ?? new Error('upload aborted');
      } finally {
        await handle.close();
      }
      const facts = probe.facts(originalName, opts.declared);
      let file = assetFileName(facts.sha256, originalName);
      if (!isAssetPath(file)) throw new StoreError(500, `internal error: ${JSON.stringify(file)} is not an asset path`, say('This is a halugraph bug — the server log has details.'));
      const existed = await this.placeLock.run(async () => {
        // the same bytes under a name that differs only in case: keep the existing spelling (on macOS /
        // Windows both are one file; on Linux two spellings would collide in a clone there)
        const same = await this.sameFileOtherCase(file, facts.sha256);
        if (same) file = same;
        const current = await this.factsOf(file).catch(() => null);
        if (current && current.sha256 === facts.sha256) return true;
        try {
          await fsp.mkdir(this.dir, { recursive: true });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'EEXIST' || code === 'ENOTDIR') throw new StoreError(409, `cannot store the file: ${ASSETS_DIR} in the project is not a folder`, `Rename or remove the file "${ASSETS_DIR}" in the project folder — attached files are kept in the folder ${ASSETS_DIR}/.`);
          throw err;
        }
        await renameRetrying(tmp, path.join(this.dir, path.basename(file))); // (Windows: a scanner may hold the new file)
        placed = true;
        return false;
      });
      const abs = path.join(this.dir, path.basename(file));
      const st = await fsp.stat(abs);
      remember(cacheKey(path.basename(file), st), facts);
      if (!existed) await this.list();
      return { ...toInfo(file, facts), existed };
    } catch (err) {
      throw storageError(err);
    } finally {
      if (!placed) await fsp.rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Run `fn` while no upload is renamed into `assets/` (uploads keep streaming into their temp files and
   * are placed afterwards) — a save lists the unreferenced files and commits without a file appearing
   * in between.
   */
  pausePlacements<T>(fn: () => Promise<T>): Promise<T> {
    return this.placeLock.run(fn);
  }

  /** Uploads (and pauses) queued for the placement lock behind the running one — a barrier for tests. */
  get waitingPlacements(): number {
    return this.placeLock.waiting;
  }

  /**
   * Remove upload temp files (`agents/tmp/.hlg-upload-<pid>-….tmp`) whose process is gone — left behind by
   * a server that crashed or was killed mid-upload. Files of this process and of live processes stay.
   * Returns the removed file names.
   */
  async sweepStaleUploads(): Promise<string[]> {
    const dir = path.join(this.root, UPLOAD_TMP_DIR);
    const names = await fsp.readdir(dir).catch(() => [] as string[]);
    const removed: string[] = [];
    for (const name of names.sort(compareStrings)) {
      const m = /^\.hlg-upload-(\d+)-[0-9a-f]+\.tmp$/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid || processAlive(pid)) continue;
      await fsp.rm(path.join(dir, name), { force: true }).catch(() => undefined);
      removed.push(name);
    }
    return removed;
  }

  /**
   * Delete asset files (project-relative `assets/…` paths). A path that is not an asset path → StoreError
   * 400 before anything is deleted; missing files are skipped. Returns the files that were removed.
   */
  async remove(files: string[]): Promise<string[]> {
    for (const f of files) {
      if (!isAssetPath(f)) throw new StoreError(400, `${JSON.stringify(f)} is not an attachment file`, 'Pass paths like "assets/3f9a2c1be07d44aa-sketch.png" (list them with GET /api/assets).');
    }
    const removed: string[] = [];
    for (const f of [...new Set(files)]) {
      const abs = path.join(this.dir, path.basename(f));
      const st = await fsp.lstat(abs).catch(() => null);
      if (!st?.isFile()) continue;
      await retryTransient(() => fsp.rm(abs, { force: true })); // (Windows: a reader may hold it for a moment)
      removed.push(f);
    }
    if (removed.length) await this.list();
    return removed;
  }

  // -------------------------------------------------------------------------

  /** An existing asset whose path equals `file` ignoring case (but not exactly) and holds `sha256`, or null. */
  private async sameFileOtherCase(file: string, sha256: string): Promise<string | null> {
    const wanted = path.posix.basename(file).toLowerCase();
    const names = await fsp.readdir(this.dir).catch(() => [] as string[]);
    for (const name of names) {
      const other = `${ASSETS_DIR}/${name}`;
      if (other === file || name.toLowerCase() !== wanted || !isAssetPath(other)) continue;
      const info = await this.factsOf(other).catch(() => null);
      if (info?.sha256 === sha256) return other;
    }
    return null;
  }

  /** Facts of one listed file (regular file, not a symlink), from the cache or read. Missing → throws. */
  private async factsOf(file: string): Promise<AssetInfo> {
    const name = path.basename(file);
    const abs = path.join(this.dir, name);
    const st = await fsp.lstat(abs);
    if (!st.isFile()) throw new Error(`${file} is not a regular file`);
    const key = cacheKey(name, st);
    let facts = factsCache.get(key);
    if (!facts) {
      facts = await readAssetFacts(abs, name);
      remember(key, facts);
    }
    return toInfo(file, facts);
  }

  private update(next: AssetInfo[]): void {
    if (sameListing(this.listing, next)) return;
    this.listing = next;
    this.emit('change', this.current());
  }
}
