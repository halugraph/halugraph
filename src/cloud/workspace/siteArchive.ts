/**
 * The site archive (spec §13.13 "The snapshot copy", "Wire format"): the supervisor's side of Publish. It runs as the
 * workspace user and writes nothing into the home. Three steps:
 *
 * 1. **The build** (`resolveSiteBuild`), from the compile records on disk, read-only, so no project server needs to run:
 *    an id must pass `isCompileIdText` and its `agents/compiles/<id>/compile.json` (≤ 1 MiB, opened without following a
 *    link) must say `succeeded`, else 404 `no-such-build`; `latest` is the succeeded record that finished last (at most
 *    10 000 folders read; `newestSucceeded`, the fallback rule of `CompileManager.latestBuild()`), none → 409
 *    `nothing-built`. Either way the build folder `agents/compiles/build/<id>/` is reached from the project root without
 *    a link (`isLinkFreeFolder`) and holds `index.html` as a regular file, else 404 `no-such-build`.
 * 2. **Pass 1, the walk** (`walkSiteBuild`): iterative with `opendir`; names are read as bytes and sorted by byte value
 *    per folder. A name starting with "." is skipped (counted, never entered); folders are entered; regular files with
 *    one link are kept. Refused with 422 `refused-content` and a `rule`, naming the path: `symlink`, `hard-link`,
 *    `special` (a FIFO, socket or device), `not-utf8`, the rule `sitePathProblem` names (a folder with
 *    `MAX_SITE_DEPTH` segments is `depth`: nothing in it could be published), and the collisions of `SitePathSet`
 *    (`duplicate`, `case`, `file-folder` — the gateway would refuse them too, this says so before a byte is sent).
 *    More than `maxFiles` files, `maxBytes` bytes or `MAX_SITE_PATH_TOTAL_BYTES` of paths → 413 `too-large`
 *    (`files` / `bytes` / `path-bytes` with `count` or `bytes` and `limit`; the walk goes on counting so the numbers
 *    are whole); more than `2 × maxFiles` entries visited in all (folders and skipped names count) → 413 `entries`.
 *    Everything is decided before the first byte of the archive.
 * 3. **Pass 2, the stream** (`writeSiteArchive`): the header line, then each walked file opened
 *    `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` and checked with `fstat` (a regular file with the walked device, inode and size);
 *    exactly that many bytes, then `fstat` again. A file that differs before its frame or after its body → the abort
 *    frame `changed` and the end; a file that shrinks while it is read → the response is destroyed (a truncated
 *    archive never looks complete). It honours backpressure and stops when the reader goes away or the signal aborts.
 *
 * Refusals are structured (`SiteArchiveRefused`: status + the JSON body `{error, code, rule?, path?, count?, bytes?,
 * limit?}`); every path in one is escaped (`escapeSitePath`, ≤ 200 characters), so a name that is not UTF-8 travels
 * as `\xNN` and the body stays small. `error` is a sentence for the gateway's journal only (the gateway writes what
 * the user sees from the structured fields).
 *
 * Node has no `openat`: a folder swapped for a link *during* the walk can make it read another file the workspace user
 * can read (spec §13.13 What the supervisor can read). The walk defeats links that are there before the publish.
 */
import { constants as FS, type BigIntStats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { isCompileIdText, newestSucceeded, type CompileRecordFacts } from '../../shared/compileIds';
import {
  MAX_SITE_DEPTH,
  MAX_SITE_PATH_TOTAL_BYTES,
  SITE_INDEX_FILE,
  SitePathSet,
  escapeSitePath,
  siteRefusalText,
  sitePathProblem,
  siteUtf8Bytes,
  type SiteRefusal,
} from '../../shared/sitePaths';
import { BUILDS_DIR, COMPILES_DIR } from '../../server/paths';
import { isLinkFreeFolder } from '../../server/staticGuard';
import { SITE_ARCHIVE_VERSION } from './protocol';

/** The code of a refused archive request (the gateway maps each to its own sentence). */
export type SiteArchiveCode = 'nothing-built' | 'no-such-build' | 'too-large' | 'refused-content';

/** The JSON body of a refusal of `POST /control/projects/<slug>/site-archive`. */
export interface SiteArchiveRefusalBody {
  error: string;
  code: SiteArchiveCode;
  rule?: string;
  path?: string;
  other?: string;
  count?: number;
  bytes?: number;
  limit?: number;
}

/** A refused archive request: its HTTP status and body. */
export class SiteArchiveRefused extends Error {
  constructor(
    readonly status: number,
    readonly body: SiteArchiveRefusalBody,
  ) {
    super(body.error);
    this.name = 'SiteArchiveRefused';
  }
}

const STATUS_OF: Record<SiteArchiveCode, number> = { 'nothing-built': 409, 'no-such-build': 404, 'too-large': 413, 'refused-content': 422 };

function refused(code: SiteArchiveCode, error: string, extra: Omit<SiteArchiveRefusalBody, 'error' | 'code'> = {}): SiteArchiveRefused {
  return new SiteArchiveRefused(STATUS_OF[code], { error, code, ...extra });
}

/** A structured refusal (paths escaped) with its sentence as the journal text. */
function refusal(r: SiteRefusal): SiteArchiveRefused {
  const body: Omit<SiteArchiveRefusalBody, 'error' | 'code'> = { rule: r.rule };
  if (r.path !== undefined) body.path = escapeSitePath(r.path);
  if (r.other !== undefined) body.other = escapeSitePath(r.other);
  if (r.count !== undefined) body.count = r.count;
  if (r.bytes !== undefined) body.bytes = r.bytes;
  if (r.limit !== undefined) body.limit = r.limit;
  return refused(r.code === 'too-large' ? 'too-large' : 'refused-content', siteRefusalText(r), body);
}

/** Largest compile.json read. */
export const MAX_COMPILE_RECORD_BYTES = 1024 * 1024;
/** Most compile folders `latest` reads. */
export const MAX_COMPILE_RECORDS = 10_000;

/** Read a small JSON file without following a link (null when missing, not a regular file, too large or not JSON). */
async function readRecord(file: string): Promise<unknown> {
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_COMPILE_RECORD_BYTES) return null;
    const text = (await fh.readFile()).toString('utf8');
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** The facts `newestSucceeded` reads, from a record found on disk (untrusted shape). */
function factsOf(v: unknown, id: string): CompileRecordFacts | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.id !== id || typeof o.state !== 'string') return null;
  const out: CompileRecordFacts = { id, state: o.state };
  if (typeof o.finishedAt === 'string') out.finishedAt = o.finishedAt;
  return out;
}

/**
 * The build to publish (step 1 of the module header): `{id, dir}` with `dir` the build folder's real path. Throws a
 * `SiteArchiveRefused` (`no-such-build`, `nothing-built`).
 */
export async function resolveSiteBuild(root: string, compile: string, o: { maxRecords?: number } = {}): Promise<{ id: string; dir: string }> {
  let id: string;
  if (compile === 'latest') {
    let names: string[] = [];
    try {
      const d = await fsp.opendir(path.join(root, COMPILES_DIR));
      for await (const e of d) {
        if (names.length >= (o.maxRecords ?? MAX_COMPILE_RECORDS)) break;
        if (e.isDirectory() && isCompileIdText(e.name)) names.push(e.name);
      }
    } catch {
      names = [];
    }
    const facts: CompileRecordFacts[] = [];
    for (const n of names) {
      const f = factsOf(await readRecord(path.join(root, COMPILES_DIR, n, 'compile.json')), n);
      if (f) facts.push(f);
    }
    const best = newestSucceeded(facts);
    if (best === null) throw refused('nothing-built', 'there is no successful build to publish');
    id = best;
  } else {
    if (!isCompileIdText(compile)) throw refused('no-such-build', `build ${escapeSitePath(compile).slice(0, 40)} is not a compile id`);
    const f = factsOf(await readRecord(path.join(root, COMPILES_DIR, compile, 'compile.json')), compile);
    if (!f || f.state !== 'succeeded') throw refused('no-such-build', `build ${compile} is not a successful build of this project`);
    id = compile;
  }
  const dir = path.join(root, BUILDS_DIR, id);
  const noBuild = () => refused('no-such-build', `the build folder of ${id} is missing, is reached through a link, or has no ${SITE_INDEX_FILE}`);
  if (!(await isLinkFreeFolder(root, dir))) throw noBuild();
  const real = await fsp.realpath(dir).catch(() => null);
  if (real === null) throw noBuild();
  const index = await fsp.lstat(path.join(real, SITE_INDEX_FILE)).catch(() => null);
  if (!index?.isFile()) throw noBuild();
  return { id, dir: real };
}

/** One file the walk kept: its path (UTF-8 text and bytes), where it is, and what it was. */
export interface WalkedFile {
  path: string;
  pathBytes: Buffer;
  abs: Buffer;
  dev: bigint;
  ino: bigint;
  size: number;
}

export interface WalkResult {
  files: WalkedFile[];
  bytes: number;
  pathBytes: number;
  skipped: number;
}

export interface SiteArchiveLimits {
  maxFiles: number;
  maxBytes: number;
}

const SLASH = Buffer.from('/');
const DOT = 0x2e;
const fatal = new TextDecoder('utf-8', { fatal: true });

/** Pass 1 (see the module header): every file of the build folder `dir`, checked, or a `SiteArchiveRefused`. */
export async function walkSiteBuild(dir: string, limits: SiteArchiveLimits, signal?: AbortSignal): Promise<WalkResult> {
  const maxEntries = 2 * limits.maxFiles;
  const files: WalkedFile[] = [];
  const set = new SitePathSet();
  let entries = 0;
  let count = 0;
  let bytes = 0;
  let pathBytes = 0;
  let skipped = 0;
  const within = () => count <= limits.maxFiles && bytes <= limits.maxBytes && pathBytes <= MAX_SITE_PATH_TOTAL_BYTES;
  const stack: { abs: Buffer; rel: Buffer | null; text: string; depth: number }[] = [{ abs: Buffer.from(dir), rel: null, text: '', depth: 0 }];
  while (stack.length > 0) {
    if (signal?.aborted) throw new Error('the walk was stopped');
    const at = stack.pop()!;
    const names: Buffer[] = [];
    // names as bytes (the typings know only text encodings; Node gives Buffer names for 'buffer')
    const d = await fsp.opendir(at.abs, { encoding: 'buffer' as BufferEncoding });
    for await (const e of d) {
      if (++entries > maxEntries) {
        await d.close().catch(() => undefined);
        throw refusal({ code: 'too-large', rule: 'entries', limit: maxEntries });
      }
      names.push(e.name as unknown as Buffer);
    }
    names.sort(Buffer.compare);
    const folders: { abs: Buffer; rel: Buffer; text: string; depth: number }[] = [];
    for (const name of names) {
      if (name[0] === DOT) {
        skipped++;
        continue;
      }
      const rel = at.rel ? Buffer.concat([at.rel, SLASH, name]) : name;
      let text: string;
      try {
        text = fatal.decode(name);
      } catch {
        throw refusal({ code: 'refused-content', rule: 'not-utf8', path: escapeSitePath(rel) });
      }
      const relText = at.rel ? `${at.text}/${text}` : text;
      const abs = Buffer.concat([at.abs, SLASH, name]);
      const st: BigIntStats = await fsp.lstat(abs, { bigint: true });
      if (st.isSymbolicLink()) throw refusal({ code: 'refused-content', rule: 'symlink', path: relText });
      if (st.isDirectory()) {
        const rule = sitePathProblem(relText);
        if (rule) throw refusal({ code: 'refused-content', rule, path: relText });
        if (at.depth + 1 >= MAX_SITE_DEPTH) throw refusal({ code: 'refused-content', rule: 'depth', path: relText });
        folders.push({ abs, rel, text: relText, depth: at.depth + 1 });
        continue;
      }
      if (!st.isFile()) throw refusal({ code: 'refused-content', rule: 'special', path: relText });
      if (st.nlink > 1n) throw refusal({ code: 'refused-content', rule: 'hard-link', path: relText });
      const rule = sitePathProblem(relText);
      if (rule) throw refusal({ code: 'refused-content', rule, path: relText });
      count++;
      bytes += Number(st.size);
      pathBytes += siteUtf8Bytes(relText);
      // past a limit the walk only counts (the refusal names whole numbers); nothing more is kept
      if (!within()) continue;
      const hit = set.add(relText);
      if (hit) throw refusal({ code: 'refused-content', rule: hit.rule, path: hit.path, other: hit.other });
      files.push({ path: relText, pathBytes: rel, abs, dev: st.dev, ino: st.ino, size: Number(st.size) });
    }
    for (let i = folders.length - 1; i >= 0; i--) stack.push(folders[i]);
  }
  if (count > limits.maxFiles) throw refusal({ code: 'too-large', rule: 'files', count, limit: limits.maxFiles });
  if (bytes > limits.maxBytes) throw refusal({ code: 'too-large', rule: 'bytes', bytes, limit: limits.maxBytes });
  if (pathBytes > MAX_SITE_PATH_TOTAL_BYTES) throw refusal({ code: 'too-large', rule: 'path-bytes', bytes: pathBytes, limit: MAX_SITE_PATH_TOTAL_BYTES });
  if (!files.some((f) => f.path === SITE_INDEX_FILE)) throw refusal({ code: 'refused-content', rule: 'no-index' });
  return { files, bytes, pathBytes, skipped };
}

/** What `writeSiteArchive` streams. */
export interface SiteArchivePlan extends WalkResult {
  compile: string;
}

/** Steps 1 and 2: the build and its walk (nothing written anywhere). */
export async function planSiteArchive(root: string, req: { compile: string } & SiteArchiveLimits, signal?: AbortSignal): Promise<SiteArchivePlan> {
  const build = await resolveSiteBuild(root, req.compile);
  const walked = await walkSiteBuild(build.dir, req, signal);
  return { compile: build.id, ...walked };
}

/** The archive's header line (spec §13.13 Wire format), with its "\n". */
export function siteArchiveHeader(plan: SiteArchivePlan): Buffer {
  return Buffer.from(`${JSON.stringify({ v: SITE_ARCHIVE_VERSION, compile: plan.compile, files: plan.files.length, bytes: plan.bytes, pathBytes: plan.pathBytes, skipped: plan.skipped })}\n`);
}

/** The abort frame: u16 0xFFFF, then the reason (1 = changed). */
export const SITE_ABORT_CHANGED = Buffer.from([0xff, 0xff, 0x01]);
/** The end marker: u16 0. */
export const SITE_END = Buffer.from([0x00, 0x00]);

/** How a stream ended: `end` (complete), `changed` (the abort frame), `truncated` (destroyed), `gone` (the reader left). */
export type SiteArchiveOutcome = 'end' | 'changed' | 'truncated' | 'gone';

const CHUNK = 64 * 1024;

/** Write and wait for 'drain' when needed; false when the destination closed (the reader went away). */
function writeAll(out: Writable, chunk: Buffer): Promise<boolean> {
  if (out.destroyed || out.writableEnded) return Promise.resolve(false);
  if (out.write(chunk)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      out.off('drain', onDrain);
      out.off('close', onClose);
      out.off('error', onClose);
      resolve(ok);
    };
    const onDrain = () => done(true);
    const onClose = () => done(false);
    out.on('drain', onDrain);
    out.on('close', onClose);
    out.on('error', onClose);
  });
}

function frameHead(f: WalkedFile): Buffer {
  const head = Buffer.alloc(2 + f.pathBytes.length + 4);
  head.writeUInt16BE(f.pathBytes.length, 0);
  f.pathBytes.copy(head, 2);
  head.writeUInt32BE(f.size, 2 + f.pathBytes.length);
  return head;
}

const same = (a: BigIntStats, f: WalkedFile): boolean => a.isFile() && a.dev === f.dev && a.ino === f.ino && Number(a.size) === f.size;

/**
 * Pass 2 (see the module header): the archive into `out` (the HTTP response). Ends `out` itself, or destroys it for a
 * file that shrank. Resolves how it ended; never throws for the files' sake.
 */
export async function writeSiteArchive(plan: SiteArchivePlan, out: Writable, signal?: AbortSignal): Promise<SiteArchiveOutcome> {
  const gone = (): boolean => signal?.aborted === true || out.destroyed;
  const changed = async (): Promise<SiteArchiveOutcome> => {
    if (!(await writeAll(out, SITE_ABORT_CHANGED))) return 'gone';
    out.end();
    return 'changed';
  };
  if (!(await writeAll(out, siteArchiveHeader(plan)))) return 'gone';
  for (const f of plan.files) {
    if (gone()) return 'gone';
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(f.abs, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
    } catch {
      return changed();
    }
    try {
      const before = await fh.stat({ bigint: true });
      if (!same(before, f)) return await changed();
      if (!(await writeAll(out, frameHead(f)))) return 'gone';
      let sent = 0;
      while (sent < f.size) {
        if (gone()) return 'gone';
        const buf = Buffer.allocUnsafe(Math.min(CHUNK, f.size - sent));
        const { bytesRead } = await fh.read(buf, 0, buf.length, sent);
        if (bytesRead === 0) {
          // the file shrank under us: a truncated archive never looks complete
          out.destroy();
          return 'truncated';
        }
        sent += bytesRead;
        if (!(await writeAll(out, buf.subarray(0, bytesRead)))) return 'gone';
      }
      const after = await fh.stat({ bigint: true });
      if (!same(after, f) || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return await changed();
    } finally {
      await fh.close().catch(() => undefined);
    }
  }
  if (!(await writeAll(out, SITE_END))) return 'gone';
  out.end();
  return 'end';
}
