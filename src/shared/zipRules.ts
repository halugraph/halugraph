/**
 * *(M7, zip; spec §13.15 Project archives)* The pure rules of Download .zip and New project from a .zip, shared by the
 * gateway, the supervisor, the dashboard and the hosted UI: limits, rule and warning names, the download's file name,
 * the slug a dropped file name suggests, the upload sentence's MiB figure, and the shape checks of what a workspace
 * or a project server answers about a `.zip` (untrusted). No Node or DOM dependencies, no clock (the gateway formats
 * the time stamp, `zipStamp`). Not exported from index.ts (like cloudNames.ts and sitePaths.ts).
 *
 * The gateway's sentences for these rules live in zipText.ts; the codec (`src/cloud/zip/`) and the supervisor's side
 * (`src/cloud/workspace/projectZip.ts`, `zipImport.ts`, `agentFiles.ts`) implement them.
 */
import type { AgentFilesInfo } from './api';
import { isValidSlug } from './cloudNames';

const MiB = 2 ** 20;
const GiB = 2 ** 30;

/** One download: at most 200 000 entries (files, links, `.git`'s folders) and 2 GB (decimal) of content. */
export const ZIP_DOWNLOAD_LIMITS = Object.freeze({ entries: 200_000, bytes: 2_000_000_000 });
/** The slug part of a download's file name (Explorer doubles the top folder; Windows' 260). */
export const ZIP_SLUG_PART_MAX = 32;
/** `<slug part>-<yyyymmdd>-<hhmm>`: the download's top folder and file name (without `.zip`). */
export const ZIP_STEM_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?-[0-9]{8}-[0-9]{4}$/;
/** The `.git` snapshot read into memory before `objects/` is listed. */
export const ZIP_SNAPSHOT_MAX_BYTES = 64 * MiB;
/** Pack files (`.pack` + `.idx`) a download holds open from its listing on. */
export const ZIP_HELD_PACK_FILES = 256;

/** `limits.max_zip_upload_mb` (MiB): its default and its maximum (Cloudflare refuses bodies over 100 MB). */
export const MAX_ZIP_UPLOAD_MB = 95;
/** `limits.download_gb_per_day` (GB): its default and its maximum. */
export const DEFAULT_DOWNLOAD_GB_PER_DAY = 10;
export const MAX_DOWNLOAD_GB_PER_DAY = 1000;

/** What an uploaded `.zip` may hold (the reader's defaults, `ZipReadLimits`). */
export const ZIP_UPLOAD_LIMITS = Object.freeze({
  records: 50_000,
  pathsToCreate: 50_000,
  uncompressedBytes: GiB,
  centralDirectoryBytes: 32 * MiB,
  nameBytes: 1024,
  segments: 64,
  segmentBytes: 255,
  extraBytes: 4096,
  commentBytes: 4096,
  linkTargetBytes: 4095,
  hlgBytes: MiB,
});

/** An uploaded history (`<root>/.git/`): what the import takes, and the bounds of its capped git. */
export const ZIP_HISTORY_LIMITS = Object.freeze({
  refs: 10_000,
  packs: 256,
  objects: 200_000,
  objectBytes: GiB,
  objectsTotalBytes: 4 * GiB,
  packedBytes: 512 * MiB,
  /** HEAD's tree only (revision 4, D14). */
  treeEntries: 50_000,
  treeBytes: GiB,
  addressSpaceKiB: 2_097_152,
  importMs: 5 * 60_000,
  clientWaitMs: 7 * 60_000,
});

/** The gateway's stream policy (spec §13.15 Slots and budget, The gateway does not parse the .zip; D16). */
export const ZIP_STREAM_LIMITS = Object.freeze({
  /** Streams per user, in all, and per supervisor. */
  userStreams: 2,
  streams: 6,
  supervisorStreams: 2,
  /** No upstream byte this long while the browser accepts data → cut (`silent`). */
  silenceMs: 120_000,
  /** Fewer than `floorBytes` sent to the browser in a `floorWindowMs` period → cut (`slow`). */
  floorBytes: 32 * MiB,
  floorWindowMs: 10 * 60_000,
  /** At most this long (`too long`). */
  maxMs: 6 * 3600_000,
  /** `download-bytes` is charged per this many bytes sent (and the rest at the end). */
  chargeBytes: 64 * MiB,
  /** The byte cap is the content limit plus this (headers, descriptors, the central directory). */
  slackBytes: 512 * MiB,
  /** A download token's life. */
  tokenMs: 60_000,
  /** User activity is recorded this often while a stream or an upload runs. */
  activityMs: 60_000,
  /** The mint reuses the user's check of a project this young. */
  checkReuseMs: 10 * 60_000,
  /** An upload's `PUT` must start this soon after `uploadUrl` appears (`upload-missing`). */
  putWaitMs: 20 * 60_000,
  /** The `download` and `upload` buckets (bursts equal the hourly numbers). */
  downloadsPerHour: 20,
  uploadsPerHour: 10,
});

/** `agentFilesCheck` (spec §13.15 Agent files) and the record it leaves (D31). */
export const AGENT_FILES_LIMITS = Object.freeze({
  /** Files and bytes read; past them the rest counts as changed. */
  files: 2000,
  bytes: 16 * MiB,
  /** Paths kept in `AgentFilesInfo.changed` and in a warning. */
  listed: 20,
  /** Paths a launcher note or a dialog line shows before "and N more". */
  notePaths: 5,
  /** The record's size. */
  recordBytes: 64 * 1024,
});

/**
 * Why a project's history cannot go into a download (`CloudZipCheckResponse.historyProblem`). `git-metadata`: the
 * snapshot of `.git` (refs, index, …) passes `ZIP_SNAPSHOT_MAX_BYTES` even without the reflogs (spec §13.15).
 */
export const ZIP_HISTORY_PROBLEMS = ['no-git', 'nested', 'gitfile', 'alternates', 'outside', 'reftable', 'git-metadata'] as const;
export type ZipHistoryProblem = (typeof ZIP_HISTORY_PROBLEMS)[number];

/** Why a listed path is left out of a download (`CloudZipCheckResponse.skipped[].why`). */
export const ZIP_SKIP_REASONS = ['nested-repository', 'special-file', 'unsafe-name'] as const;
export type ZipSkipReason = (typeof ZIP_SKIP_REASONS)[number];

/** Every structured refusal: `code` → its rules (spec §13.15 What the user reads; Appendix A.5). */
export const ZIP_RULES = {
  'zip-too-large': ['upload-bytes', 'entries', 'uncompressed-bytes', 'central-directory', 'history-size', 'history-tree', 'download-entries', 'download-bytes', 'git-metadata'],
  'zip-invalid': [
    'not-a-zip', 'structure', 'encrypted', 'method', 'header-mismatch', 'overlap', 'size-mismatch', 'crc', 'truncated',
    'name-empty', 'name-absolute', 'name-backslash', 'name-dots', 'name-control', 'name-long', 'name-git', 'name-encoding',
    'duplicate', 'unicode-duplicate', 'type-conflict', 'entry-type', 'special-file', 'link', 'links', 'nested-git',
    'history-head', 'history-ref', 'history-shallow', 'history-alternates', 'history-sha256', 'history-reftable',
    'history-partial', 'history-objects', 'history-worktree', 'history-link', 'history-path',
  ],
  'not-a-project': ['no-hlg', 'several-roots', 'hlg-invalid'],
  'history-unavailable': ZIP_HISTORY_PROBLEMS,
} as const;
export type ZipRefusalCode = keyof typeof ZIP_RULES;
export type ZipRule = (typeof ZIP_RULES)[ZipRefusalCode][number];

/** The warnings of an upload, in the order they are listed (`agent-files` first). */
export const ZIP_WARNING_RULES = ['agent-files', 'case-collision', 'windows-name', 'name-codepage', 'refs-dropped', 'ignored-skipped', 'history-empty'] as const;
export type ZipWarningRule = (typeof ZIP_WARNING_RULES)[number];
/** Why a name cannot be stored on Windows (`windows-name`). */
export type ZipWarningWhy = 'reserved' | 'trailing' | 'character';
const WARNING_WHY: readonly string[] = ['reserved', 'trailing', 'character'];

/** A refusal as the workspace reports it; the gateway words it (zipText.ts), never the workspace. */
export interface ZipRefusalInfo {
  code: ZipRefusalCode;
  rule: ZipRule;
  path?: string;
  path2?: string;
  target?: string;
  reason?: string;
  count?: number;
  limit?: number;
}

/** A warning of an upload as the workspace reports it (structured; the gateway makes the sentence). */
export interface ZipWarning {
  rule: ZipWarningRule;
  path?: string;
  path2?: string;
  /** `agent-files`: up to 20 paths. */
  paths?: string[];
  why?: ZipWarningWhy;
  count?: number;
}

/** Strings from a workspace longer than this are dropped by the shape checks (spec §13.15: 1024-character paths). */
const MAX_TEXT = 1024;
const MAX_LISTED = AGENT_FILES_LIMITS.listed;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.length <= MAX_TEXT ? v : undefined;
}
function whole(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
}
function texts(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    const t = text(x);
    if (t !== undefined) out.push(t);
    if (out.length >= MAX_LISTED) break;
  }
  return out;
}

/** The slug cut to `ZIP_SLUG_PART_MAX` characters, every trailing `-` removed (a slug may hold an inner `--`). */
export function zipSlugPart(slug: string): string {
  return slug.slice(0, ZIP_SLUG_PART_MAX).replace(/-+$/, '');
}

/** `yyyymmdd-hhmm` from UTC parts (the gateway reads them from its clock: no `Date` in src/shared). */
export function zipStamp(t: { year: number; month: number; day: number; hour: number; minute: number }): string {
  const ok = (n: number, lo: number, hi: number) => Number.isInteger(n) && n >= lo && n <= hi;
  if (!ok(t.year, 0, 9999) || !ok(t.month, 1, 12) || !ok(t.day, 1, 31) || !ok(t.hour, 0, 23) || !ok(t.minute, 0, 59)) throw new TypeError('zipStamp: not a UTC time');
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  return `${pad(t.year, 4)}${pad(t.month, 2)}${pad(t.day, 2)}-${pad(t.hour, 2)}${pad(t.minute, 2)}`;
}

/** The download's stem `<slug part>-<stamp>` (its top folder; the file is `<stem>.zip`). */
export function zipStem(slug: string, stamp: string): string {
  if (!/^[0-9]{8}-[0-9]{4}$/.test(stamp)) throw new TypeError('zipStem: the stamp is not yyyymmdd-hhmm');
  return `${zipSlugPart(slug)}-${stamp}`;
}

const MAX_SLUG = 40;
const MAX_SUFFIX = 999;

/**
 * The Project name New project suggests for a dropped file (spec §13.15 Dashboard): the base name without `.zip` and
 * without halugraph's own `-yyyymmdd-hhmm`, lower case, every run of other characters one `-`, hyphens trimmed, at
 * most 40 characters; empty → `project`. Then the first candidate — the base, `<base>-2` … `<base>-999` (the base cut so
 * the whole stays within 40) — that `isValidSlug` accepts and `taken` does not; none → `''`.
 */
export function slugFromZipName(file: string, taken: (slug: string) => boolean): string {
  let name = file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1);
  name = name.replace(/\.zip$/i, '').replace(/-[0-9]{8}-[0-9]{4}$/, '');
  let base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  base = base.slice(0, MAX_SLUG).replace(/-+$/, '');
  if (base === '') base = 'project';
  const fits = (s: string) => isValidSlug(s) && !taken(s);
  if (fits(base)) return base;
  for (let n = 2; n <= MAX_SUFFIX; n++) {
    const suffix = `-${n}`;
    const head = base.slice(0, MAX_SLUG - suffix.length).replace(/-+$/, '');
    if (head === '') continue;
    const s = head + suffix;
    if (fits(s)) return s;
  }
  return '';
}

/**
 * A byte count as the upload sentences show it: MiB (written "MB", as cloud.yaml's `max_*_mb` keys are) with one
 * decimal, rounded **up** so a file over the limit never reads as within it; a trailing `.0` dropped.
 */
export function zipMiB(bytes: number): string {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new TypeError('zipMiB: not a byte count');
  const tenths = Math.ceil((bytes * 10) / MiB);
  return tenths % 10 === 0 ? String(tenths / 10) : (tenths / 10).toFixed(1);
}

/** A workspace's structured refusal, or null: a known `code` with one of its rules; other fields kept only when well-formed. */
export function asZipRefusal(v: unknown): ZipRefusalInfo | null {
  if (!isRecord(v) || typeof v.code !== 'string' || typeof v.rule !== 'string') return null;
  if (!Object.prototype.hasOwnProperty.call(ZIP_RULES, v.code)) return null;
  const code = v.code as ZipRefusalCode;
  const rules: readonly string[] = ZIP_RULES[code];
  if (!rules.includes(v.rule)) return null;
  const out: ZipRefusalInfo = { code, rule: v.rule as ZipRule };
  for (const k of ['path', 'path2', 'target', 'reason'] as const) {
    const t = text(v[k]);
    if (t !== undefined) out[k] = t;
  }
  for (const k of ['count', 'limit'] as const) {
    const n = whole(v[k]);
    if (n !== undefined) out[k] = n;
  }
  return out;
}

/** A workspace's warnings: known rules only, their fields checked, at most 20 (each with at most 20 `paths`). */
export function asZipWarnings(v: unknown): ZipWarning[] {
  if (!Array.isArray(v)) return [];
  const known: readonly string[] = ZIP_WARNING_RULES;
  const out: ZipWarning[] = [];
  for (const w of v) {
    if (out.length >= MAX_LISTED) break;
    if (!isRecord(w) || typeof w.rule !== 'string' || !known.includes(w.rule)) continue;
    const r: ZipWarning = { rule: w.rule as ZipWarningRule };
    for (const k of ['path', 'path2'] as const) {
      const t = text(w[k]);
      if (t !== undefined) r[k] = t;
    }
    if (Array.isArray(w.paths)) r.paths = texts(w.paths);
    if (typeof w.why === 'string' && WARNING_WHY.includes(w.why)) r.why = w.why as ZipWarningWhy;
    const n = whole(w.count);
    if (n !== undefined) r.count = n;
    out.push(r);
  }
  return out;
}

/** `AgentFilesInfo` from an untrusted answer (a hosted project server, a workspace's check), or null. */
export function asAgentFilesInfo(v: unknown): AgentFilesInfo | null {
  if (!isRecord(v) || !Array.isArray(v.changed)) return null;
  const count = whole(v.count);
  if (count === undefined) return null;
  const changed = texts(v.changed);
  const out: AgentFilesInfo = { changed, count: Math.max(count, changed.length) };
  if (v.source === 'upload' || v.source === 'github' || v.source === 'pull') out.source = v.source;
  if (v.unknown === true) out.unknown = true;
  return out;
}
