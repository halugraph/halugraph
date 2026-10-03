/**
 * *(M7, zip; spec §13.15 New project from a .zip)* A new project from an uploaded `.zip`, inside the workspace: the
 * layout, `.hlg`, the history import, the working tree, the agent files, the warnings. The `.zip` is **hostile**,
 * whoever uploads it. `ProjectDirs.createFromZip` (projects.ts) runs `importZip` into a fresh staging folder under the
 * slug's lock and renames it into place; the supervisor's `POST /control/projects/zip` calls it. The codec (`openZip`,
 * `extractEntries`, `src/cloud/zip/`) comes in through `ZipImportCodec`, so tests can hand in their own.
 *
 * **Layout** (`zipLayout`, pure): entries under a top-level `__MACOSX/` are skipped. The root is where `.hlg` is — at
 * the top, or, when every other entry lies in one top-level folder, in that folder (its prefix stripped) — else
 * `not-a-project` `no-hlg` (or `several-roots` when an `.hlg` sits in one of several top-level folders). `.hlg`: a
 * regular file of at most 1 MiB that `parseHlgYaml` reads without an error (`hlg-invalid`), read before anything is
 * written. `<root>/.git/…` is the history, never written as files; a file `<root>/.git` → `history-worktree`; any other
 * `.git` segment → `nested-git`. `util/instance.json` and `util/*.sock` are skipped.
 *
 * **History** (`<root>/.git/`): git never runs with the `.zip`'s `.git` as its repository and no file of it is read as
 * configuration. Taken: `HEAD` (≤ 4 KiB: `ref: refs/heads/<b>\n` or `<40 hex>\n`), `packed-refs` (≤ 16 MiB: refs, peel
 * lines, comments), `refs/heads/**`, `refs/tags/**`, `refs/stash` (≤ 4 KiB, `<40 hex>\n`; a loose ref wins; other refs
 * dropped: `refs-dropped`; at most 10 000), loose objects `objects/xx/<38 hex>` (the header inflated in-process: a type
 * and a size ≤ 1 GiB, ≤ 4 GiB declared in all; copied byte for byte, 0444) and packs `objects/pack/pack-<40 hex>.pack`
 * (≤ 256, inflated straight into `index-pack --stdin --fsck-objects`; git rebuilds the index). Refused: `shallow`,
 * `objects/info/alternates` / `http-alternates`, `commondir`, `gitdir`, `reftable/`, a `*.promisor` pack, a 64-hex
 * value. Everything else under `.git/` is ignored: never written, never read. Steps: (1) `git init --template=`; (2)
 * the loose objects, then the packs; (3) every object's type and size (≤ 200 000, each ≤ 1 GiB, ≤ 4 GiB); (4) the refs
 * (`update-ref --stdin`) and HEAD; (5) `count-objects` ≤ 512 MiB; (6) `fsck --strict`; (7) HEAD's tree only: ≤ 50 000
 * entries and 1 GiB of blobs, its links inside the project; (8) `read-tree`; (9) the working tree over it. Every git
 * runs through `cappedGit` (2 GiB of address space, the OOM killer's first pick); a git that ran out of memory →
 * `zip-too-large` `history-size`. A `history-size` refusal's `reason` is the key the gateway words
 * (`ZIP_HISTORY_SIZE_REASONS`: `packs`, `object`, `total`, `objects`, `packed`, `memory`; none for too many references);
 * the free text goes into the refusal's message, the supervisor's `error`, the gateway's journal only. Too many links
 * in HEAD's tree, or a link check past its steps, is `history-link` (a rule of the history: the user drops `.git`),
 * never `links`. A pack entry the reader refuses while it streams into `index-pack` → that refusal
 * (`crc`, `size-mismatch` …). A `.git` with no ref at all (or neither HEAD nor a ref) → imported without history
 * (`history-empty`).
 *
 * **Ignored files are not written** (`ignoredPaths`): a file or link HEAD's tree lacks is left out when a segment of its
 * path is `node_modules`, or when the `.zip`'s own `.gitignore` files ignore it — git decides: the `.gitignore` entries
 * alone are written into a scratch folder and `git check-ignore -z --stdin --no-index` runs there against an empty
 * repository (no `info/exclude`, no global excludes; removed afterwards). Warning `ignored-skipped`. `.gitignore` files
 * are read in entry order up to `gitignoreFiles` (10 000) and `gitignoreBytes` (16 MiB) in all, each ≤ 1 MiB (the rest
 * are not used, logged); those below `node_modules` never. `.hlg` is always written (and committed without history):
 * the project's marker, read and checked before anything else.
 *
 * **Modes:** a file without a Unix mode is 0755 when HEAD's tree has it as 100755 (with history), or, without history,
 * under `tools/cmd/`. **Without history:** `git init -b <the user's init.defaultBranch, else main>`, `git add -A`, one
 * commit `Imported from upload <file>` with the user's identity (read beforehand from the workspace's global
 * configuration; else halugraph <halugraph@localhost>). **`.hlg`:** the dialog's title and description (spec §13.15),
 * committed with the import (no history), alone (history, when the `.zip`'s `.hlg` equals HEAD's), or left
 * uncommitted. **Agent files:** `agentFilesCheck` over the written paths; `count > 0` → the warning `agent-files`
 * (first) and the record (`source: 'upload'`). **Warnings** (`mergeWarnings`): at most 20, in `ZIP_WARNING_RULES`
 * order; the cap drops the reader's per-path warnings (`case-collision`, `windows-name`), never a count;
 * `warningsTotal` says how many there were when more (the gateway's "and N more warnings."). git's NUL-separated
 * output is decoded as one stream (`StringDecoder`): a character split between two chunks stays whole.
 *
 * Refusals are `ZipRefusal`s (`code` + `rule`, the gateway words them); the 5 minutes passed (every git and read stops)
 * is a 504 `timeout`, a stop (shutdown) a 503 `cancelled`, a full disk or quota — the file system, the extractor's
 * `ExtractFullError`, git's "No space left on device" — a 507 `full` (`ProjectError`s). The caller removes the staging
 * folder on any failure. Linux only, like all of `src/cloud`.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';
import { isValidBranchName } from '../../shared/cloudNames';
import { escapeSitePath } from '../../shared/sitePaths';
import { BlobBatchReader, LsTreeLinkReader, MAX_LINK_STEPS, MAX_TREE_LINKS, bytesToText, checkTreeLinks, type TreeLink } from '../../shared/treeLinks';
import type { HlgFile } from '../../shared/types';
import { parseHlgYaml, serializeHlgYaml } from '../../shared/yaml';
import { AGENT_FILES_LIMITS, ZIP_HISTORY_LIMITS, ZIP_UPLOAD_LIMITS, ZIP_WARNING_RULES, type ZipRefusalInfo, type ZipWarning } from '../../shared/zipRules';
import type { ZIP_HISTORY_SIZE_REASONS } from '../../shared/zipText';
import { ExtractFullError, extractEntries as codecExtractEntries } from '../zip/extract';
import { openZip as codecOpenZip } from '../zip/read';
import { ZipRefusal, type ExtractEntries, type OpenZip, type OpenedZip, type ZipEntry } from '../zip/types';
import { agentFilesCheck, comparePaths, writeAgentFilesRecord } from './agentFiles';
import { cappedGit, runGit, type CappedGitResult } from './gitExec';
import { ProjectError } from './projectError';
import { safeGitName } from './protocol';
import { countObjects } from './templates';

/** The codec an import uses (defaults: `src/cloud/zip/`). */
export interface ZipImportCodec {
  openZip: OpenZip;
  extractEntries: ExtractEntries;
}

export const DEFAULT_IMPORT_CODEC: ZipImportCodec = {
  openZip: (f, l) => codecOpenZip(f, l),
  extractEntries: (z, e, d, o) => codecExtractEntries(z, e, d, o),
};

/** The import's limits (spec §13.15; tests lower them). */
export interface ZipImportLimits {
  hlgBytes: number;
  uncompressedBytes: number;
  headBytes: number;
  refBytes: number;
  packedRefsBytes: number;
  refs: number;
  packs: number;
  objects: number;
  objectBytes: number;
  objectsTotalBytes: number;
  packedBytes: number;
  treeEntries: number;
  treeBytes: number;
  /** The links HEAD's tree may hold (`MAX_TREE_LINKS`; more → `history-link`). */
  treeLinks: number;
  /** The steps the check of HEAD's links may take (`MAX_LINK_STEPS`; more → `history-link`). */
  treeLinkSteps: number;
  addressSpaceKiB: number;
  importMs: number;
  /** The `.gitignore` content an import reads in all (C-F6: they are held in memory and written to a scratch folder). */
  gitignoreBytes: number;
  /** The `.gitignore` files an import reads at most. */
  gitignoreFiles: number;
}

export const ZIP_IMPORT_LIMITS: Readonly<ZipImportLimits> = Object.freeze({
  hlgBytes: ZIP_UPLOAD_LIMITS.hlgBytes,
  uncompressedBytes: ZIP_UPLOAD_LIMITS.uncompressedBytes,
  headBytes: 4096,
  refBytes: 4096,
  packedRefsBytes: 16 * 1024 * 1024,
  refs: ZIP_HISTORY_LIMITS.refs,
  packs: ZIP_HISTORY_LIMITS.packs,
  objects: ZIP_HISTORY_LIMITS.objects,
  objectBytes: ZIP_HISTORY_LIMITS.objectBytes,
  objectsTotalBytes: ZIP_HISTORY_LIMITS.objectsTotalBytes,
  packedBytes: ZIP_HISTORY_LIMITS.packedBytes,
  treeEntries: ZIP_HISTORY_LIMITS.treeEntries,
  treeBytes: ZIP_HISTORY_LIMITS.treeBytes,
  treeLinks: MAX_TREE_LINKS,
  treeLinkSteps: MAX_LINK_STEPS,
  addressSpaceKiB: ZIP_HISTORY_LIMITS.addressSpaceKiB,
  importMs: ZIP_HISTORY_LIMITS.importMs,
  gitignoreBytes: 16 * 1024 * 1024,
  gitignoreFiles: 10_000,
});

const refuse = (info: ZipRefusalInfo): ZipRefusal => new ZipRefusal(info);
/** A refusal whose message (`error`, the gateway's journal only) also says `detail`; the wire's fields stay `info`. */
function withDetail(r: ZipRefusal, detail: string): ZipRefusal {
  r.message = `${r.message} (${detail})`;
  return r;
}
/** A key of the gateway's parenthesis for `history-size` (spec §13.15 What the user reads). */
type HistorySizeKey = keyof typeof ZIP_HISTORY_SIZE_REASONS;
/**
 * `zip-too-large` · `history-size`: `reason` is the key the gateway words (`ZIP_HISTORY_SIZE_REASONS`; null when the
 * spec has none, as for too many references: no parenthesis); `detail`, free text, goes to the journal only.
 */
const historySize = (key: HistorySizeKey | null, detail: string): ZipRefusal => withDetail(refuse({ code: 'zip-too-large', rule: 'history-size', ...(key ? { reason: key } : {}) }), detail);
/** `zip-invalid` · `history-objects` ("objects are missing or damaged"); `detail` to the journal only. */
const historyObjects = (detail: string): ZipRefusal => withDetail(refuse({ code: 'zip-invalid', rule: 'history-objects' }), detail);
const full = (): ProjectError => new ProjectError(507, 'the workspace is full: the .zip does not fit', 'full', 'Free some space (empty the trash, remove old builds), then try again.');
/** What git says when the disk or the quota is full. */
const GIT_FULL_RE = /No space left on device|Disk quota exceeded/i;
/** A full disk or quota, from the file system, the extractor or git's own words. */
function isFull(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return err instanceof ExtractFullError || code === 'ENOSPC' || code === 'EDQUOT';
}

// ---------------------------------------------------------------------------
// The layout (pure)
// ---------------------------------------------------------------------------

export interface LayoutEntry {
  entry: ZipEntry;
  /** Relative to the root (tree) or to `.git` (history); folders without their trailing `/`. */
  rel: string;
}

export interface ZipLayout {
  /** `''` or `<folder>/`: stripped from every name. */
  prefix: string;
  hlg: ZipEntry;
  /** The working tree's entries (files, links, folders). */
  tree: LayoutEntry[];
  /** Entries under `<root>/.git/`. */
  git: LayoutEntry[];
  /** Runtime files left out (`util/instance.json`, `util/*.sock`). */
  runtimeSkipped: number;
}

const RUNTIME_RE = /^util\/(?:instance\.json|[^/]+\.sock)$/;

/** See the module header. Throws a `ZipRefusal`. */
export function zipLayout(entries: readonly ZipEntry[]): ZipLayout {
  const kept = entries.filter((e) => !(e.name === '__MACOSX/' || e.name.startsWith('__MACOSX/')));
  let prefix: string;
  // a `.hlg/` folder is an `.hlg` too (then not a regular file: hlg-invalid)
  const top = kept.find((e) => e.name === '.hlg' || e.name === '.hlg/');
  if (top) prefix = '';
  else {
    const candidates = kept.filter((e) => /^[^/]+\/\.hlg\/?$/.test(e.name));
    if (candidates.length === 0) throw refuse({ code: 'not-a-project', rule: 'no-hlg' });
    if (candidates.length > 1) throw refuse({ code: 'not-a-project', rule: 'several-roots' });
    prefix = candidates[0].name.slice(0, candidates[0].name.indexOf('/') + 1);
    const outside = kept.find((e) => e.name !== prefix && !e.name.startsWith(prefix));
    if (outside) throw refuse({ code: 'not-a-project', rule: 'several-roots', path: outside.name });
  }
  const hlg = kept.find((e) => e.name === `${prefix}.hlg` || e.name === `${prefix}.hlg/`)!;
  if (hlg.kind !== 'file') throw refuse({ code: 'not-a-project', rule: 'hlg-invalid' });
  const out: ZipLayout = { prefix, hlg, tree: [], git: [], runtimeSkipped: 0 };
  for (const entry of kept) {
    if (entry.name === prefix) continue;
    const rel = entry.name.slice(prefix.length).replace(/\/$/, '');
    if (rel === '') continue;
    const segs = rel.split('/');
    if (segs[0] === '.git') {
      if (segs.length === 1 && entry.kind !== 'dir') throw refuse({ code: 'zip-invalid', rule: 'history-worktree', path: rel });
      if (entry.kind === 'link') throw refuse({ code: 'zip-invalid', rule: 'link', path: rel });
      if (segs.length > 1) out.git.push({ entry, rel: segs.slice(1).join('/') });
      continue;
    }
    if (segs.includes('.git')) throw refuse({ code: 'zip-invalid', rule: 'nested-git', path: rel });
    if (RUNTIME_RE.test(rel)) {
      out.runtimeSkipped++;
      continue;
    }
    out.tree.push({ entry, rel });
  }
  return out;
}

/** `.hlg`: ≤ `max` bytes, UTF-8, read by `parseHlgYaml` without an error → the text and the value. */
export async function readZipHlg(zip: OpenedZip, e: ZipEntry, max: number): Promise<{ text: string; value: HlgFile }> {
  if (e.size > max) throw refuse({ code: 'not-a-project', rule: 'hlg-invalid' });
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await zip.readBuffer(e, max));
  } catch (err) {
    if (err instanceof ZipRefusal) throw err;
    throw refuse({ code: 'not-a-project', rule: 'hlg-invalid' });
  }
  const parsed = parseHlgYaml(text);
  if (parsed.diagnostics.some((d) => d.severity === 'error')) throw refuse({ code: 'not-a-project', rule: 'hlg-invalid' });
  return { text, value: parsed.value };
}

// ---------------------------------------------------------------------------
// The history's plan (pure, from the .git entries)
// ---------------------------------------------------------------------------

/** git's `check_refname_format` for a full ref name (no `*`, one-level names refused). */
export function isValidRefName(ref: string): boolean {
  if (ref === '' || ref.length > 1024 || ref === '@' || ref.endsWith('/') || ref.endsWith('.') || ref.startsWith('/')) return false;
  if (ref.includes('..') || ref.includes('//') || ref.includes('@{')) return false;
  for (const ch of ref) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 || c === 0x7f || ' ~^:?*[\\'.includes(ch)) return false;
  }
  const parts = ref.split('/');
  if (parts.length < 2) return false;
  return parts.every((p) => p !== '' && !p.startsWith('.') && !p.endsWith('.lock'));
}

/** The refs an import keeps: branches, tags and the newest stash. */
export function isKeptRef(ref: string): boolean {
  return ref.startsWith('refs/heads/') || ref.startsWith('refs/tags/') || ref === 'refs/stash';
}

export interface HistoryPlan {
  head: ZipEntry | null;
  packedRefs: ZipEntry | null;
  /** Loose refs (`refs/…`, full names) and their entries. */
  looseRefs: { ref: string; entry: ZipEntry }[];
  loose: { oid: string; entry: ZipEntry }[];
  packs: ZipEntry[];
}

/** Partition `<root>/.git/` (see the module header). Throws a `ZipRefusal` for what is refused. */
export function planHistory(git: readonly LayoutEntry[], limits: Pick<ZipImportLimits, 'packs'> = ZIP_IMPORT_LIMITS): HistoryPlan {
  const plan: HistoryPlan = { head: null, packedRefs: null, looseRefs: [], loose: [], packs: [] };
  for (const { entry, rel } of git) {
    const segs = rel.split('/');
    if (rel === 'shallow') throw refuse({ code: 'zip-invalid', rule: 'history-shallow' });
    if (rel === 'objects/info/alternates' || rel === 'objects/info/http-alternates') throw refuse({ code: 'zip-invalid', rule: 'history-alternates' });
    if (rel === 'commondir' || rel === 'gitdir') throw refuse({ code: 'zip-invalid', rule: 'history-worktree' });
    if (segs[0] === 'reftable') throw refuse({ code: 'zip-invalid', rule: 'history-reftable' });
    if (segs[0] === 'objects' && segs[1] === 'pack' && segs.length === 3 && segs[2].endsWith('.promisor')) throw refuse({ code: 'zip-invalid', rule: 'history-partial' });
    if (entry.kind !== 'file') continue;
    if (rel === 'HEAD') plan.head = entry;
    else if (rel === 'packed-refs') plan.packedRefs = entry;
    else if (segs[0] === 'refs') plan.looseRefs.push({ ref: rel, entry });
    else if (segs.length === 3 && segs[0] === 'objects' && /^[0-9a-f]{2}$/.test(segs[1]) && /^[0-9a-f]{38}$/.test(segs[2])) plan.loose.push({ oid: segs[1] + segs[2], entry });
    else if (segs.length === 3 && segs[0] === 'objects' && segs[1] === 'pack' && /^pack-[0-9a-f]{40}\.pack$/.test(segs[2])) {
      plan.packs.push(entry);
      if (plan.packs.length > limits.packs) throw historySize('packs', `more than ${limits.packs} packs`);
    }
    // everything else under .git/ is ignored: never written, never read
  }
  plan.looseRefs.sort((a, b) => comparePaths(a.ref, b.ref));
  plan.loose.sort((a, b) => comparePaths(a.oid, b.oid));
  return plan;
}

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export interface ResolvedRefs {
  /** `ref: refs/heads/<b>` → the branch; detached → the sha. */
  head: { branch: string } | { sha: string };
  /** Kept refs → their sha, in byte order. */
  refs: Map<string, string>;
  dropped: number;
}

/** HEAD, `packed-refs` and the loose refs, read (≤ their limits) and checked; a loose ref wins over a packed one. */
export async function resolveRefs(zip: OpenedZip, plan: HistoryPlan, limits: Pick<ZipImportLimits, 'headBytes' | 'refBytes' | 'packedRefsBytes' | 'refs'> = ZIP_IMPORT_LIMITS): Promise<ResolvedRefs> {
  const read = async (e: ZipEntry, max: number, rule: 'history-head' | 'history-ref', p: string): Promise<string> => {
    if (e.size > max) throw refuse({ code: 'zip-invalid', rule, path: p });
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(await zip.readBuffer(e, max));
    } catch (err) {
      if (err instanceof ZipRefusal) throw err;
      throw refuse({ code: 'zip-invalid', rule, path: p });
    }
  };
  if (!plan.head) throw refuse({ code: 'zip-invalid', rule: 'history-head' });
  const headText = await read(plan.head, limits.headBytes, 'history-head', 'HEAD');
  let head: ResolvedRefs['head'];
  const sym = /^ref: refs\/heads\/(.+)\n$/s.exec(headText);
  const det = /^([0-9a-f]+)\n$/.exec(headText);
  if (sym && isValidBranchName(sym[1]) && isValidRefName(`refs/heads/${sym[1]}`)) head = { branch: sym[1] };
  else if (det && HEX64.test(det[1])) throw refuse({ code: 'zip-invalid', rule: 'history-sha256' });
  else if (det && HEX40.test(det[1])) head = { sha: det[1] };
  else throw refuse({ code: 'zip-invalid', rule: 'history-head' });
  const refs = new Map<string, string>();
  let dropped = 0;
  const value = (v: string, ref: string): string => {
    if (HEX64.test(v)) throw refuse({ code: 'zip-invalid', rule: 'history-sha256' });
    if (!HEX40.test(v) || !isValidRefName(ref)) throw refuse({ code: 'zip-invalid', rule: 'history-ref', path: ref });
    return v;
  };
  if (plan.packedRefs) {
    const text = await read(plan.packedRefs, limits.packedRefsBytes, 'history-ref', 'packed-refs');
    for (const line of text.split('\n')) {
      if (line === '' || line.startsWith('#')) continue;
      if (/^\^[0-9a-f]{40}$/.test(line)) continue;
      if (/^\^[0-9a-f]{64}$/.test(line)) throw refuse({ code: 'zip-invalid', rule: 'history-sha256' });
      const m = /^([0-9a-f]+) (refs\/.+)$/.exec(line);
      if (!m) throw refuse({ code: 'zip-invalid', rule: 'history-ref', path: 'packed-refs' });
      const sha = value(m[1], m[2]);
      if (!isKeptRef(m[2])) dropped++;
      else refs.set(m[2], sha);
    }
  }
  for (const { ref, entry } of plan.looseRefs) {
    if (!isKeptRef(ref)) {
      if (!refs.has(ref)) dropped++;
      continue;
    }
    const text = await read(entry, limits.refBytes, 'history-ref', ref);
    const m = /^([0-9a-f]+)\n?$/.exec(text);
    if (!m) throw refuse({ code: 'zip-invalid', rule: 'history-ref', path: ref });
    refs.set(ref, value(m[1], ref));
    if (refs.size > limits.refs) throw historySize(null, `more than ${limits.refs} references`);
  }
  if (refs.size > limits.refs) throw historySize(null, `more than ${limits.refs} references`);
  return { head, refs: new Map([...refs.entries()].sort((a, b) => comparePaths(a[0], b[0]))), dropped };
}

// ---------------------------------------------------------------------------
// The history import (steps 1–8), into a fresh repository
// ---------------------------------------------------------------------------

/** Read the first output bytes of a zlib stream: the loose object's header `<type> <size>\0` (≤ 64 bytes). */
export function looseHeader(compressedPrefix: Buffer): { type: string; size: number } | null {
  let out: Buffer;
  try {
    out = zlib.inflateSync(compressedPrefix, { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: 64 * 1024 });
  } catch (err) {
    // a prefix that inflates past the buffer still had its header first; anything else is no object
    if ((err as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE') return null;
    out = zlib.inflateSync(compressedPrefix.subarray(0, 256), { finishFlush: zlib.constants.Z_SYNC_FLUSH });
  }
  const head = out.subarray(0, 64);
  const nul = head.indexOf(0);
  if (nul < 0) return null;
  const m = /^(blob|tree|commit|tag) (0|[1-9][0-9]{0,15})$/.exec(head.subarray(0, nul).toString('latin1'));
  if (!m) return null;
  return { type: m[1], size: Number(m[2]) };
}

export interface HistoryImportOptions {
  zip: OpenedZip;
  plan: HistoryPlan;
  refs: ResolvedRefs;
  /** The staging folder (created here by `git init`; must not exist). */
  dest: string;
  limits: ZipImportLimits;
  /** What is left of the import's budget, in ms. */
  left: () => number;
  signal?: AbortSignal;
  /** The workspace's environment (only PATH is taken). */
  env?: NodeJS.ProcessEnv;
  /** Tests: the git executable of `cappedGit`. */
  gitBinary?: string;
}

/** Steps 1–8: the repository, objects, refs, checks, HEAD's tree, the index. → HEAD's commit. */
export async function importHistory(o: HistoryImportOptions): Promise<string> {
  const run = async (args: readonly string[], extra: { input?: string | Buffer | Readable; onStdout?: (c: Buffer) => void; maxOutput?: number; cwd?: string } = {}): Promise<CappedGitResult> => {
    if (o.signal?.aborted) throw new ProjectError(503, 'stopped: the workspace is shutting down', 'cancelled');
    if (o.left() <= 0) throw new ProjectError(504, 'unpacking the .zip took too long', 'timeout');
    // an entry streamed into git (a pack) that the reader refuses (its CRC, its size) is that refusal — never git's failure
    let inputError: unknown = null;
    if (extra.input !== undefined && typeof extra.input !== 'string' && !Buffer.isBuffer(extra.input)) extra.input.on('error', (err) => void (inputError ??= err));
    const r = await cappedGit(args, { cwd: extra.cwd ?? o.dest, env: o.env, timeoutMs: Math.max(1, o.left()), signal: o.signal, addressSpaceKiB: o.limits.addressSpaceKiB, gitBinary: o.gitBinary, ...extra });
    if (r.aborted) throw new ProjectError(503, 'stopped: the workspace is shutting down', 'cancelled');
    if (inputError instanceof ZipRefusal) throw inputError;
    if (inputError !== null && isFull(inputError)) throw full();
    if (r.timedOut) throw new ProjectError(504, 'unpacking the .zip took too long', 'timeout');
    if (r.code !== 0 && GIT_FULL_RE.test(r.stderr)) throw full();
    if (r.outOfMemory) throw historySize('memory', `git ${args.find((a) => /^[a-z][a-z-]*$/.test(a)) ?? ''} ran out of memory`);
    if (inputError !== null) throw inputError;
    return r;
  };
  // (1) a fresh repository: no template (no hooks), git's defaults only
  await fsp.mkdir(path.dirname(o.dest), { recursive: true });
  const init = await run(['init', '--quiet', '--template=', o.dest], { cwd: path.dirname(o.dest) });
  if (init.code !== 0) throw new ProjectError(500, `git init failed: ${init.stderr.trim().slice(0, 300)}`);
  const objectsDir = path.join(o.dest, '.git', 'objects');
  // (2) the loose objects, then the packs
  let declared = 0;
  for (const { oid, entry } of o.plan.loose) {
    const dir = path.join(objectsDir, oid.slice(0, 2));
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, oid.slice(2));
    const fh = await fsp.open(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o444);
    let prefix = Buffer.alloc(0);
    let checked = false;
    try {
      for await (const chunk of o.zip.read(entry, { signal: o.signal })) {
        const c = chunk as Buffer;
        if (!checked) {
          prefix = Buffer.concat([prefix, c]).subarray(0, 4096);
          if (prefix.length >= Math.min(4096, entry.size)) {
            const h = looseHeader(prefix);
            if (!h) throw historyObjects(`a loose object has no valid header (${oid})`);
            if (h.size > o.limits.objectBytes) throw historySize('object', `an object over ${o.limits.objectBytes} bytes`);
            declared += h.size;
            if (declared > o.limits.objectsTotalBytes) throw historySize('total', `over ${o.limits.objectsTotalBytes} bytes of objects`);
            checked = true;
          }
        }
        await fh.write(c);
      }
      if (!checked) {
        const h = looseHeader(prefix);
        if (!h) throw historyObjects(`a loose object has no valid header (${oid})`);
        if (h.size > o.limits.objectBytes) throw historySize('object', `an object over ${o.limits.objectBytes} bytes`);
        declared += h.size;
        if (declared > o.limits.objectsTotalBytes) throw historySize('total', `over ${o.limits.objectsTotalBytes} bytes of objects`);
      }
    } finally {
      await fh.close();
    }
    await fsp.chmod(file, 0o444);
  }
  for (const pack of o.plan.packs) {
    const r = await run(['-c', 'core.bigFileThreshold=16m', 'index-pack', '--stdin', '--fsck-objects', '--threads=1', `--max-input-size=${Math.max(1, pack.size)}`], { input: o.zip.read(pack, { signal: o.signal }) });
    if (r.code !== 0) {
      if (/exceeds maximum allowed size/i.test(r.stderr)) throw historySize(null, 'a pack is larger than it says');
      throw historyObjects(/unresolved deltas/i.test(r.stderr) ? 'a thin pack' : 'a pack cannot be read');
    }
  }
  // (3) every object's type and size
  let objects = 0;
  let total = 0;
  let pending = '';
  let over: ZipRefusal | null = null;
  const check = await run(['cat-file', '--batch-all-objects', '--batch-check=%(objecttype) %(objectsize)'], {
    maxOutput: 0,
    onStdout: (c) => {
      if (over) return;
      const lines = (pending + c.toString('latin1')).split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const m = /^(blob|tree|commit|tag) (\d+)$/.exec(line);
        if (!m) {
          over = historyObjects('an unexpected object listing');
          return;
        }
        objects++;
        const size = Number(m[2]);
        total += size;
        if (objects > o.limits.objects) over = historySize('objects', `more than ${o.limits.objects} objects`);
        else if (size > o.limits.objectBytes) over = historySize('object', `an object over ${o.limits.objectBytes} bytes`);
        else if (total > o.limits.objectsTotalBytes) over = historySize('total', `over ${o.limits.objectsTotalBytes} bytes of objects`);
        if (over) return;
      }
    },
  });
  if (over) throw over;
  if (check.code !== 0) throw historyObjects('the objects cannot be listed');
  // (4) the refs and HEAD
  if (o.refs.refs.size > 0) {
    const input = [...o.refs.refs].map(([ref, sha]) => `create ${ref} ${sha}\n`).join('');
    const u = await run(['update-ref', '--stdin'], { input });
    if (u.code !== 0) throw historyObjects('a reference names a missing object');
  }
  if ('branch' in o.refs.head) {
    if (!o.refs.refs.has(`refs/heads/${o.refs.head.branch}`)) throw refuse({ code: 'zip-invalid', rule: 'history-head' });
    const s = await run(['symbolic-ref', 'HEAD', `refs/heads/${o.refs.head.branch}`]);
    if (s.code !== 0) throw refuse({ code: 'zip-invalid', rule: 'history-head' });
  } else {
    const s = await run(['update-ref', '--no-deref', 'HEAD', o.refs.head.sha]);
    if (s.code !== 0) throw refuse({ code: 'zip-invalid', rule: 'history-head' });
  }
  // (5) on disk
  const co = await run(['count-objects', '-v']);
  const counted = co.code === 0 ? countObjects(co.stdout) : null;
  if (!counted) throw historyObjects('the objects cannot be counted');
  if (counted.bytes > o.limits.packedBytes) throw historySize('packed', `over ${o.limits.packedBytes} bytes packed`);
  // (6) every object, every link between them
  const fsck = await run(['fsck', '--no-progress', '--no-dangling', '--strict']);
  if (fsck.code !== 0) throw historyObjects('objects are missing or damaged');
  // (7) HEAD's tree only (as for an import from GitHub)
  const rev = await run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const sha = rev.stdout.trim();
  if (rev.code !== 0 || !HEX40.test(sha)) throw refuse({ code: 'zip-invalid', rule: 'history-head' });
  await checkHeadTree(sha, run, o.limits);
  // (8) the index (a path git refuses → history-path)
  const rt = await run(['read-tree', sha]);
  if (rt.code !== 0) throw refuse({ code: 'zip-invalid', rule: 'history-path' });
  return sha;
}

type CappedRun = (args: readonly string[], extra?: { input?: string | Buffer | Readable; onStdout?: (c: Buffer) => void; maxOutput?: number }) => Promise<CappedGitResult>;

/**
 * HEAD's tree (step 7): `ls-tree -r -t -l -z` within `treeEntries` entries and `treeBytes` of blobs (as templates.ts
 * `checkTreeSize` counts, through `cappedGit`), and its links inside the project (`LsTreeLinkReader` +
 * `BlobBatchReader` + `checkTreeLinks`, as gitOps.ts `treeLinks` reads them).
 */
async function checkHeadTree(sha: string, run: CappedRun, limits: Pick<ZipImportLimits, 'treeEntries' | 'treeBytes' | 'treeLinks' | 'treeLinkSteps'>): Promise<void> {
  let pending: Buffer = Buffer.alloc(0);
  let entries = 0;
  let blobBytes = 0;
  let over: ZipRefusal | null = null;
  const ls = await run(['ls-tree', '-r', '-t', '-l', '-z', '--full-tree', sha], {
    maxOutput: 0,
    onStdout: (chunk) => {
      if (over) return;
      let buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      for (let nul = buf.indexOf(0); nul >= 0; nul = buf.indexOf(0)) {
        const rec = buf.subarray(0, nul);
        buf = buf.subarray(nul + 1);
        const tab = rec.indexOf(0x09);
        const [, type, , size] = rec.subarray(0, tab < 0 ? 0 : tab).toString('latin1').trim().split(/ +/);
        entries++;
        if (entries > limits.treeEntries) {
          over = refuse({ code: 'zip-too-large', rule: 'history-tree', limit: limits.treeEntries });
          return;
        }
        if (type === 'blob') {
          blobBytes += Number(size) || 0;
          if (blobBytes > limits.treeBytes) {
            over = refuse({ code: 'zip-too-large', rule: 'history-tree', limit: limits.treeBytes });
            return;
          }
        }
      }
      pending = buf.length > 64 * 1024 ? Buffer.alloc(0) : Buffer.from(buf);
    },
  });
  if (over) throw over;
  if (ls.code !== 0) throw historyObjects("HEAD's tree cannot be read");
  // its links (mode 120000) with their targets
  const links = new LsTreeLinkReader(limits.treeLinks);
  let unreadable = false;
  const lsLinks = await run(['ls-tree', '-r', '-z', '--full-tree', sha], {
    maxOutput: 0,
    onStdout: (chunk) => {
      if (unreadable) return;
      try {
        links.push(chunk);
      } catch {
        unreadable = true;
      }
    },
  });
  if (lsLinks.code !== 0 || unreadable) throw historyObjects("HEAD's tree cannot be read");
  // too many links (or link names) in HEAD's tree: a rule of the history, so the user is told to drop `.git`
  if (links.refused !== null) throw refuse({ code: 'zip-invalid', rule: 'history-link', reason: links.refused });
  if (links.links.length === 0) return;
  const blobs = new BlobBatchReader();
  let broken = false;
  const cat = await run(['cat-file', '--batch'], {
    input: `${[...new Set(links.links.map((l) => l.oid))].join('\n')}\n`,
    maxOutput: 0,
    onStdout: (c) => {
      if (broken) return;
      try {
        blobs.push(c);
      } catch {
        broken = true;
      }
    },
  });
  if (cat.code !== 0 || broken) throw historyObjects('a symbolic link cannot be read');
  const tree: TreeLink[] = links.links.map((l) => ({ path: l.path, target: blobs.blobs.get(l.oid) ?? '' }));
  const res = checkTreeLinks(tree, { maxLinks: limits.treeLinks, maxSteps: limits.treeLinkSteps });
  if (res.refused) throw refuse({ code: 'zip-invalid', rule: 'history-link', reason: res.refused });
  const bad = res.problems[0];
  if (bad) throw refuse({ code: 'zip-invalid', rule: 'history-link', path: bytesToText(bad.path).slice(0, 1024), target: bytesToText(bad.target).slice(0, 1024), reason: bad.reason, count: res.problems.length });
}

// ---------------------------------------------------------------------------
// Ignored files (D30)
// ---------------------------------------------------------------------------

/**
 * The paths among `candidates` (file and link entries HEAD's tree lacks) that are not written: a `node_modules`
 * segment, or ignored by the `.zip`'s own `.gitignore` files (`gitignores`: path → content) as git decides — in a
 * scratch folder under `tmpRoot` with an empty repository, removed afterwards.
 */
export async function ignoredPaths(candidates: readonly string[], gitignores: ReadonlyMap<string, Buffer>, o: { tmpRoot: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; gitBinary?: string; signal?: AbortSignal }): Promise<Set<string>> {
  const out = new Set<string>();
  const rest: string[] = [];
  for (const p of candidates) {
    if (p.split('/').includes('node_modules')) out.add(p);
    else rest.push(p);
  }
  if (rest.length === 0 || gitignores.size === 0) return out;
  const scratch = await fsp.mkdtemp(path.join(o.tmpRoot, 'ignore-'));
  try {
    const work = path.join(scratch, 'work');
    const repo = path.join(scratch, 'repo');
    await fsp.mkdir(work);
    for (const [p, content] of gitignores) {
      const file = path.join(work, ...p.split('/'));
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, content, { flag: 'wx' });
    }
    const opts = { cwd: scratch, env: o.env, timeoutMs: o.timeoutMs ?? 60_000, gitBinary: o.gitBinary, signal: o.signal };
    const init = await cappedGit(['init', '--quiet', '--bare', '--template=', repo], opts);
    if (init.code !== 0) throw new ProjectError(500, 'git init of the scratch repository failed');
    let pending = '';
    // one decoder for the whole output: a character split between two chunks stays one character
    const text = new StringDecoder('utf8');
    const r = await cappedGit([`--git-dir=${repo}`, `--work-tree=${work}`, '-c', 'core.excludesFile=/dev/null', 'check-ignore', '-z', '--stdin', '--no-index'], {
      ...opts,
      cwd: work,
      input: `${rest.join('\0')}\0`,
      maxOutput: 0,
      onStdout: (c) => {
        const parts = (pending + text.write(c)).split('\0');
        pending = parts.pop() ?? '';
        for (const p of parts) if (p !== '') out.add(p);
      },
    });
    // 0: some ignored, 1: none ignored, anything else: git failed
    if (r.code !== 0 && r.code !== 1) throw new ProjectError(500, `git check-ignore failed: ${r.stderr.trim().slice(0, 300)}`);
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
  return out;
}

/**
 * The tree entries written: every file and link not `ignored`; every folder except those below (or named)
 * `node_modules` and those that hold ignored files but no kept one (a folder holding nothing stays). Near-linear: the
 * folders above the ignored and above the kept files are collected once (each path walks up only to a folder already
 * collected), never a scan of every path per folder.
 */
export function writtenEntries(tree: readonly LayoutEntry[], ignored: ReadonlySet<string>): LayoutEntry[] {
  const holdsIgnored = new Set<string>();
  const holdsKept = new Set<string>();
  /** Every folder above `p` into `into`; a folder already there has its own folders there too. */
  const above = (p: string, into: Set<string>): void => {
    for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) {
      const folder = p.slice(0, i);
      if (into.has(folder)) return;
      into.add(folder);
    }
  };
  for (const p of ignored) above(p, holdsIgnored);
  for (const t of tree) if (t.entry.kind !== 'dir' && !ignored.has(t.rel)) above(t.rel, holdsKept);
  return tree.filter((t) => {
    if (t.entry.kind !== 'dir') return !ignored.has(t.rel);
    if (t.rel.split('/').includes('node_modules')) return false;
    return !(holdsIgnored.has(t.rel) && !holdsKept.has(t.rel));
  });
}

// ---------------------------------------------------------------------------
// The whole import
// ---------------------------------------------------------------------------

export interface ZipImportOptions {
  /** The saved upload. */
  zipFile: string;
  /** The staging folder (must not exist; the caller renames it into place, or removes it on a failure). */
  staging: string;
  slug: string;
  name?: string;
  description?: string;
  /** The browser's file name (the no-history commit's message). */
  file: string;
  /** The workspace's environment (HOME: the user's ~/.gitconfig for the identity and init.defaultBranch). */
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  codec?: ZipImportCodec;
  limits?: Partial<ZipImportLimits>;
  /** Scratch space for the ignore check (default os.tmpdir()). */
  tmpRoot?: string;
  log?: (line: string) => void;
  /** Tests: the git executable of `cappedGit`. */
  gitBinary?: string;
}

export interface ZipImportResult {
  warnings: ZipWarning[];
  /** How many warnings there were before the cap of 20 (`mergeWarnings`), only when more than `warnings`: the gateway's "and N more warnings.". */
  warningsTotal?: number;
  /** HEAD's commit, or the import commit. */
  commit: string;
  history: boolean;
}

const FALLBACK_IDENTITY = { name: 'halugraph', email: 'halugraph@localhost' };
/** The most warnings an import reports (spec §13.15 Warnings: at most 20). */
const MAX_WARNINGS = AGENT_FILES_LIMITS.listed;

/** The user's identity and default branch from the workspace's global configuration (else halugraph's). */
async function userGitSettings(env?: NodeJS.ProcessEnv): Promise<{ name: string; email: string; branch: string }> {
  const get = async (key: string): Promise<string | null> => {
    const r = await runGit(['config', '--global', '--get', key], { cwd: os.tmpdir(), env, timeoutMs: 10_000 }).catch(() => null);
    const v = r && r.code === 0 ? r.stdout.replace(/\n$/, '') : '';
    return v === '' ? null : v;
  };
  const name = safeGitName((await get('user.name')) ?? '');
  const emailRaw = (await get('user.email')) ?? '';
  // eslint-disable-next-line no-control-regex
  const email = emailRaw.length <= 254 && /^[^\s<>\u0000-\u001f\u007f]+$/.test(emailRaw) ? emailRaw : '';
  const branch = (await get('init.defaultBranch')) ?? '';
  return { name: name || FALLBACK_IDENTITY.name, email: email || FALLBACK_IDENTITY.email, branch: isValidBranchName(branch) ? branch : 'main' };
}

function identityEnv(id: { name: string; email: string }): Record<string, string> {
  return { GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email };
}

/** `.hlg` with the dialog's title and description (spec §13.15), or null when that changes nothing. */
export function hlgWithDialog(value: HlgFile, slug: string, r: { name?: string; description?: string }): string | null {
  const name = r.name?.trim() ? r.name.trim() : value.name.trim() ? value.name : slug;
  const description = r.description?.trim() ? r.description : value.description;
  if (name === value.name && description === value.description) return null;
  return serializeHlgYaml({ ...value, name, description });
}

/** The no-history commit's message: `Imported from upload <file>` (`<file>` escaped, at most 100 characters). */
export function importMessage(file: string): string {
  const shown = escapeSitePath(file);
  return `Imported from upload ${shown.length > 100 ? `${shown.slice(0, 99)}…` : shown}`;
}

/**
 * See the module header. The whole import has `importMs` (5 minutes): past it every git and read stops (504
 * `timeout`); a stop of `o.signal` (shutdown) is 503 `cancelled`; a full disk or quota — from the file system, the
 * extractor or git — is 507 `full`. The caller removes the staging folder on any failure.
 */
export async function importZip(o: ZipImportOptions): Promise<ZipImportResult> {
  const limits: ZipImportLimits = { ...ZIP_IMPORT_LIMITS, ...o.limits };
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), limits.importMs);
  timer.unref();
  const signal = o.signal ? AbortSignal.any([o.signal, deadline.signal]) : deadline.signal;
  try {
    return await importZipWithin({ ...o, signal }, limits);
  } catch (err) {
    if (o.signal?.aborted) throw new ProjectError(503, 'stopped: the workspace is shutting down', 'cancelled');
    if (deadline.signal.aborted) throw new ProjectError(504, 'unpacking the .zip took too long', 'timeout');
    if (isFull(err)) throw full();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function importZipWithin(o: ZipImportOptions & { signal: AbortSignal }, limits: ZipImportLimits): Promise<ZipImportResult> {
  const codec = o.codec ?? DEFAULT_IMPORT_CODEC;
  const started = performance.now();
  const left = (): number => limits.importMs - (performance.now() - started);
  if (await fsp.lstat(o.staging).then(() => true, () => false)) throw new ProjectError(500, 'the staging folder exists already');
  const st = await fsp.stat(o.zipFile);
  const zip = await codec.openZip(o.zipFile, { fileBytes: st.size });
  try {
    const layout = zipLayout(zip.entries);
    const hlg = await readZipHlg(zip, layout.hlg, limits.hlgBytes);
    /** The import's own warnings (each a count), in the order they arise. */
    const own: ZipWarning[] = [];
    const capped = async (args: readonly string[], cwd: string, extra: Record<string, string> = {}): Promise<CappedGitResult> => {
      if (left() <= 0) throw new ProjectError(504, 'unpacking the .zip took too long', 'timeout');
      const r = await cappedGit(args, { cwd, env: o.env, timeoutMs: Math.max(1, left()), signal: o.signal, addressSpaceKiB: limits.addressSpaceKiB, gitBinary: o.gitBinary, extraEnv: extra });
      if (r.aborted) throw new ProjectError(503, 'stopped: the workspace is shutting down', 'cancelled');
      if (r.code !== 0 && GIT_FULL_RE.test(r.stderr)) throw full();
      return r;
    };
    const user = await userGitSettings(o.env);
    // the history, when the .zip has one with at least one reference
    let history = false;
    let commit = '';
    let headModes = new Map<string, number>();
    if (layout.git.length > 0) {
      const plan = planHistory(layout.git, limits);
      // no HEAD and no reference at all: no commit (as a `.git` whose HEAD names an unborn branch)
      const refs = plan.head === null && plan.packedRefs === null && plan.looseRefs.length === 0 ? null : await resolveRefs(zip, plan, limits);
      if (refs === null || (refs.refs.size === 0 && 'branch' in refs.head)) own.push({ rule: 'history-empty' });
      else {
        commit = await importHistory({ zip, plan, refs, dest: o.staging, limits, left, signal: o.signal, env: o.env, gitBinary: o.gitBinary });
        history = true;
        if (refs.dropped > 0) own.push({ rule: 'refs-dropped', count: refs.dropped });
        headModes = await indexModes(o.staging, { env: o.env, timeoutMs: Math.max(1, left()), signal: o.signal, addressSpaceKiB: limits.addressSpaceKiB, gitBinary: o.gitBinary });
      }
    }
    if (!history) await fsp.mkdir(o.staging);
    // the working tree: ignored files and node_modules paths HEAD lacks are not written (D30); `.hlg` always is
    const files = layout.tree.filter((t) => t.entry.kind !== 'dir');
    // the .gitignore files, at most `gitignoreFiles` and `gitignoreBytes` in all (a .zip of many small, highly
    // compressed ones would hold a GiB here); past that the rest are not used. Those below node_modules decide nothing:
    // every path there is left out anyway.
    const gitignores = new Map<string, Buffer>();
    let gitignoreBytes = 0;
    let unused = 0;
    for (const t of files) {
      if (t.entry.kind !== 'file' || (t.rel !== '.gitignore' && !t.rel.endsWith('/.gitignore'))) continue;
      if (t.rel.split('/').includes('node_modules')) continue;
      if (t.entry.size > limits.hlgBytes) {
        o.log?.(`zip: ${escapeSitePath(t.rel)} is larger than ${limits.hlgBytes} bytes; not used to leave out ignored files`);
        continue;
      }
      if (unused > 0 || gitignores.size >= limits.gitignoreFiles || gitignoreBytes + t.entry.size > limits.gitignoreBytes) {
        unused++;
        continue;
      }
      const content = await zip.readBuffer(t.entry, limits.hlgBytes);
      gitignoreBytes += content.length;
      gitignores.set(t.rel, content);
    }
    if (unused > 0) o.log?.(`zip: ${unused} .gitignore files past ${limits.gitignoreFiles} files or ${limits.gitignoreBytes} bytes were not used to leave out ignored files`);
    const candidates = files.filter((t) => !headModes.has(t.rel) && t.rel !== '.hlg').map((t) => t.rel);
    const ignored = await ignoredPaths(candidates, gitignores, { tmpRoot: o.tmpRoot ?? os.tmpdir(), env: o.env, timeoutMs: Math.max(1, left()), gitBinary: o.gitBinary, signal: o.signal });
    const written = writtenEntries(layout.tree, ignored);
    const executableFor = (_e: ZipEntry, rel: string): boolean => (history ? headModes.get(rel) === 0o100755 : rel.startsWith('tools/cmd/'));
    await codec.extractEntries(
      zip,
      written.map((t) => t.entry),
      o.staging,
      { stripPrefix: layout.prefix, maxBytes: limits.uncompressedBytes, signal: o.signal, executableFor },
    );
    if (ignored.size > 0) own.push({ rule: 'ignored-skipped', count: ignored.size });
    // .hlg with the dialog's title and description
    const newHlg = hlgWithDialog(hlg.value, o.slug, o);
    const commitEnv = identityEnv(user);
    if (!history) {
      if (newHlg !== null) await fsp.writeFile(path.join(o.staging, '.hlg'), newHlg);
      const init = await capped(['init', '--quiet', '--template=', '-b', user.branch], o.staging);
      if (init.code !== 0) throw new ProjectError(500, `git init failed: ${init.stderr.trim().slice(0, 300)}`);
      // every file written (`.hlg` too, even when the .zip's .gitignore names it)
      const add = await capped(['add', '-A'], o.staging);
      const addHlg = add.code === 0 ? await capped(['add', '--force', '--', '.hlg'], o.staging) : add;
      if (addHlg.code !== 0) throw new ProjectError(500, `git add failed: ${addHlg.stderr.trim().slice(0, 300)}`);
      const c = await capped(['commit', '--quiet', '--no-verify', '--allow-empty', '-m', importMessage(o.file)], o.staging, commitEnv);
      if (c.code !== 0) throw new ProjectError(500, `git commit failed: ${c.stderr.trim().slice(0, 300)}`);
    } else if (newHlg !== null) {
      const zipHlg = await capped(['hash-object', '--', '.hlg'], o.staging);
      const headHlg = await capped(['rev-parse', '--verify', '--quiet', 'HEAD:.hlg'], o.staging);
      await fsp.writeFile(path.join(o.staging, '.hlg'), newHlg);
      if (zipHlg.code === 0 && headHlg.code === 0 && zipHlg.stdout.trim() === headHlg.stdout.trim()) {
        const c = await capped(['commit', '--quiet', '--no-verify', '-m', `halugraph: new project ${o.slug} from an uploaded .zip`, '--only', '--', '.hlg'], o.staging, commitEnv);
        if (c.code !== 0) throw new ProjectError(500, `git commit failed: ${c.stderr.trim().slice(0, 300)}`);
      }
    }
    if (history) await capped(['update-index', '-q', '--refresh'], o.staging);
    const head = await capped(['rev-parse', '--verify', '--quiet', 'HEAD'], o.staging);
    commit = head.stdout.trim() || commit;
    // the agent files of what was written (D31): the warning first, and the record
    const files2 = written.filter((t) => t.entry.kind !== 'dir').map((t) => t.rel);
    const agent = await agentFilesCheck(o.staging, { paths: files2 });
    const first: ZipWarning[] = [];
    if (agent.count > 0) {
      first.push({ rule: 'agent-files', paths: agent.changed, count: agent.count });
      await writeAgentFilesRecord(o.staging, agent, 'upload');
    }
    if (layout.runtimeSkipped > 0) o.log?.(`zip: ${layout.runtimeSkipped} runtime files left out`);
    const all = [...first, ...own];
    const warnings = mergeWarnings(all, zip.warnings);
    const total = all.length + zip.warnings.length;
    return { warnings, ...(total > warnings.length ? { warningsTotal: total } : {}), commit, history };
  } finally {
    await zip.close().catch(() => undefined);
  }
}

/**
 * The import's warnings (each a count: `agent-files`, `refs-dropped`, `ignored-skipped`, `history-empty`) and the
 * reader's (`name-codepage`, a count; `case-collision` and `windows-name`, one per path) → at most 20, in the order of
 * `ZIP_WARNING_RULES` (`agent-files` first). The cap drops per-path warnings, never a count.
 */
export function mergeWarnings(own: readonly ZipWarning[], reader: readonly ZipWarning[]): ZipWarning[] {
  const perPath = (w: ZipWarning): boolean => w.rule === 'case-collision' || w.rule === 'windows-name';
  const counts = [...own, ...reader].filter((w) => !perPath(w)).slice(0, MAX_WARNINGS);
  const kept = [...counts, ...reader.filter(perPath).slice(0, MAX_WARNINGS - counts.length)];
  const order: readonly string[] = ZIP_WARNING_RULES;
  return kept.map((w, i) => ({ w, i })).sort((a, b) => order.indexOf(a.w.rule) - order.indexOf(b.w.rule) || a.i - b.i).map((x) => x.w);
}

/** The index's modes by path (after `read-tree`: HEAD's tree). */
async function indexModes(repo: string, o: { env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; addressSpaceKiB: number; gitBinary?: string }): Promise<Map<string, number>> {
  const modes = new Map<string, number>();
  let pending = '';
  // one decoder for the whole output: a character split between two chunks stays one character
  const text = new StringDecoder('utf8');
  const r = await cappedGit(['ls-files', '-z', '-s'], {
    ...o,
    cwd: repo,
    maxOutput: 0,
    onStdout: (c) => {
      const recs = (pending + text.write(c)).split('\0');
      pending = recs.pop() ?? '';
      for (const rec of recs) {
        const tab = rec.indexOf('\t');
        if (tab > 0) modes.set(rec.slice(tab + 1), Number.parseInt(rec.slice(0, rec.indexOf(' ')), 8));
      }
    },
  });
  if (r.code !== 0 || r.outOfMemory) throw r.outOfMemory ? historySize('memory', 'git ls-files ran out of memory') : historyObjects('the index cannot be read');
  return modes;
}
