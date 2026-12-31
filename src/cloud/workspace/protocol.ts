/**
 * The supervisor's wire rules (M7, spec §13.1, §13.4, §13.8): shared by the supervisor (supervisor.ts), its
 * client (client.ts, used by the gateway) and the process backend (src/cloud/wsd/local.ts). Pure apart from
 * node:crypto (the constant-time key comparison).
 *
 * Everything a workspace answers is attacker-controlled input (spec §13 invariant 1): the `as…` functions
 * shape-check an untrusted JSON value and return a fresh object with only the known fields, or null. They
 * never throw.
 */
import crypto from 'node:crypto';
import type { ActivityResponse, GitErrorCode, GitOperation, GitPullResult, GitRemoteInfo } from '../../shared/api';
import { isValidBranchName, isValidSlug, LOGIN_RE } from '../../shared/cloudNames';
import type { HostedInfo } from '../../shared/types';
import type { CloudZipPartSize } from '../../shared/cloudApi';
import { AGENT_FILES_LIMITS, MAX_ZIP_UPLOAD_MB, ZIP_HISTORY_PROBLEMS, ZIP_SKIP_REASONS, asAgentFilesInfo, type ZipHistoryProblem, type ZipSkipReason } from '../../shared/zipRules';
import { isAiLocalNamed, isAiModel, isAiText, isAiThinking } from '../../shared/halugraphAi';
import { parseOffer } from '../../shared/offeredAgents';
import type { AiStartOptions, SupervisorActivity, SupervisorClient, SupervisorDiskState, SupervisorProject, SupervisorStartOptions, SupervisorZipCheck } from '../contracts';

export { WORKSPACE_KEY_HEADER, ZIP_CONTENT_TYPE } from '../../shared/cloudApi';

/** `~/projects/<slug>/` (spec §13.1). */
export const PROJECTS_DIR = 'projects';
/** `~/.halugraph-trash/<slug>-<yyyymmddThhmmssZ>/` (spec §13.1). */
export const TRASH_DIR = '.halugraph-trash';
/** Trash entries are purged after 7 days (spec §13.1). */
export const TRASH_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** The usage walk runs at most every 10 minutes (spec §13.1, §13.5). */
export const USAGE_MAX_AGE_MS = 10 * 60 * 1000;
/** Bundles (push, pull, import) are at most 2 GiB (spec §13.8). */
export const MAX_BUNDLE_BYTES = 2 * 1024 * 1024 * 1024;
/** The project server's terminal token as the gateway accepts it (spec §13.6). */
export const TERMINAL_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/** Default for `--max-running-projects` (cloud.yaml `limits.max_running_projects`). */
export const DEFAULT_MAX_RUNNING_PROJECTS = 4;
/** Upper bound of any running-projects limit the supervisor accepts. */
export const MAX_RUNNING_PROJECTS_CAP = 64;
/** Content type of a git bundle body / answer. */
export const BUNDLE_CONTENT_TYPE = 'application/x-git-bundle';
/** Largest JSON body the supervisor reads (control requests are small). */
export const MAX_CONTROL_BODY_BYTES = 1024 * 1024;
/** Content type of a site archive (spec §13.13 Wire format); the gateway accepts exactly this. */
export const SITE_ARCHIVE_CONTENT_TYPE = 'application/x-halugraph-site';
/** The archive header's `v`. */
export const SITE_ARCHIVE_VERSION = 1;
/** The archive's header line, with its "\n", is at most this long. */
export const MAX_SITE_HEADER_BYTES = 4096;
/** A refusal of the site-archive route is JSON of at most this many bytes. */
export const MAX_SITE_REFUSAL_BYTES = 65536;

/**
 * Error codes of the supervisor's own refusals (besides `GitErrorCode`s). A new project from a template (spec §13.8)
 * adds `template-unavailable` (502: the clone failed), `template-too-large` (413), `template-invalid` (422: fsck, a
 * link, no commit, an unusable branch), `timeout` (504) and `full` (507).
 */
export type SupervisorErrorCode =
  | 'running-elsewhere'
  | 'too-many-projects'
  | 'not-running'
  | 'exists'
  | 'not-found'
  | 'bad-request'
  | 'start-failed'
  | 'template-unavailable'
  | 'template-too-large'
  | 'template-invalid'
  | 'timeout'
  | 'full'
  /** *(M7, zip)* a running import stopped by a shutdown; a third download stream of a supervisor. */
  | 'cancelled'
  | 'busy'
  /** *(M7, zip)* `POST /control/projects/zip`: the upload is gone (swept, or the workspace restarted). */
  | 'upload-missing';

// ---------------------------------------------------------------------------
// The workspace key
// ---------------------------------------------------------------------------

/** A key as wsd / the process backend writes it: 32 random bytes base64url (43), accepted 32…256 characters. */
export function isValidWorkspaceKey(key: string): boolean {
  return /^[A-Za-z0-9_-]{32,256}$/.test(key);
}

/** Is `given` (a header value of unknown shape) exactly `expected`? Constant time (SHA-256 of both). */
export function keyMatches(expected: string, given: unknown): boolean {
  if (typeof given !== 'string' || given.length === 0 || given.length > 1024 || expected.length === 0) return false;
  const a = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const b = crypto.createHash('sha256').update(given, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Small rules
// ---------------------------------------------------------------------------

/** `--listen host:port` (IPv6 in brackets). */
export function parseListen(spec: string): { host: string; port: number } | null {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9.-]+)):(\d{1,5})$/.exec(spec);
  if (!m) return null;
  const port = Number(m[3]);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return null;
  return { host: m[1] ?? m[2], port };
}

export function isSha(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

function isIso(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
}

/** The latest of some ISO times (nulls and garbage ignored), or null. */
export function maxIso(values: readonly (string | null | undefined)[]): string | null {
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const v of values) {
    if (!isIso(v)) continue;
    const ms = Date.parse(v);
    if (ms > bestMs) {
      best = new Date(ms).toISOString();
      bestMs = ms;
    }
  }
  return best;
}

/** `user.email` of a GitHub user's workspace: GitHub's noreply address (spec §13.4; a password user: `home.ts` `workspaceEmail`). */
export function noreplyEmail(id: number, login: string): string {
  return `${id}+${login}@users.noreply.github.com`;
}

/** A display name made safe for `git config user.name`: one line, no control characters, ≤ 128 characters. */
export function safeGitName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = name.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return [...flat].slice(0, 128).join('').trim();
}

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** `<yyyymmddThhmmssZ>` (UTC). */
export function utcStamp(atMs: number): string {
  const d = new Date(atMs);
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/** `<slug>-<yyyymmddThhmmssZ>` (UTC). */
export function trashEntryName(slug: string, atMs: number): string {
  return `${slug}-${utcStamp(atMs)}`;
}

/** Inverse of `trashEntryName` (an optional `-<n>` suffix for two trashes in one second); null otherwise. */
export function parseTrashEntryName(name: string): { slug: string; at: number } | null {
  const m = /^(.+)-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z(?:-\d{1,6})?$/.exec(name);
  if (!m || !isValidSlug(m[1])) return null;
  const [y, mo, d, h, mi, s] = m.slice(2).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  return { slug: m[1], at: Date.UTC(y, mo - 1, d, h, mi, s) };
}

// ---------------------------------------------------------------------------
// Shape checks of untrusted answers
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isPort(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;
}

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isShortText(v: unknown, max = 1000): v is string {
  return typeof v === 'string' && v.length <= max;
}

function isNullable<T>(v: unknown, check: (x: unknown) => x is T): v is T | null {
  return v === null || check(v);
}

export function asSupervisorProject(v: unknown): SupervisorProject | null {
  if (!isObj(v) || typeof v.slug !== 'string' || !isValidSlug(v.slug) || typeof v.running !== 'boolean') return null;
  const out: SupervisorProject = { slug: v.slug, running: v.running };
  if (v.name !== undefined) {
    if (!isShortText(v.name, 500)) return null;
    out.name = v.name;
  }
  if (v.port !== undefined) {
    if (!isPort(v.port)) return null;
    out.port = v.port;
  }
  if (v.previewPort !== undefined) {
    if (!isPort(v.previewPort)) return null;
    out.previewPort = v.previewPort;
  }
  if (v.terminalToken !== undefined) {
    if (typeof v.terminalToken !== 'string' || !TERMINAL_TOKEN_RE.test(v.terminalToken)) return null;
    out.terminalToken = v.terminalToken;
  }
  if (v.startedAt !== undefined) {
    if (!isIso(v.startedAt)) return null;
    out.startedAt = v.startedAt;
  }
  return out;
}

export function asActivityResponse(v: unknown): ActivityResponse | null {
  if (!isObj(v)) return null;
  if (!isNullable(v.lastIoAt, isIso) || !isNullable(v.lastAgentActivityAt, isIso) || typeof v.compileActive !== 'boolean' || !isCount(v.uiClients)) return null;
  return { lastIoAt: v.lastIoAt, lastAgentActivityAt: v.lastAgentActivityAt, compileActive: v.compileActive, uiClients: v.uiClients };
}

export function asSupervisorActivity(v: unknown): SupervisorActivity | null {
  if (!isObj(v) || !isNullable(v.lastActivityAt, isIso) || !Array.isArray(v.projects) || v.projects.length > 1000) return null;
  const projects: SupervisorActivity['projects'] = [];
  for (const p of v.projects) {
    if (!isObj(p) || typeof p.slug !== 'string' || !isValidSlug(p.slug)) return null;
    const activity = asActivityResponse(p.activity);
    if (!activity) return null;
    projects.push({ slug: p.slug, activity });
  }
  return { lastActivityAt: v.lastActivityAt, projects };
}

export type SupervisorUsage = Awaited<ReturnType<SupervisorClient['usage']>>;

export function asSupervisorUsage(v: unknown): SupervisorUsage | null {
  if (!isObj(v) || !isCount(v.trashBytes) || !isIso(v.measuredAt) || !Array.isArray(v.projects) || v.projects.length > 10_000) return null;
  const projects: SupervisorUsage['projects'] = [];
  for (const p of v.projects) {
    if (!isObj(p) || typeof p.slug !== 'string' || !isValidSlug(p.slug) || !isCount(p.bytes) || !isCount(p.compilesBytes)) return null;
    projects.push({ slug: p.slug, bytes: p.bytes, compilesBytes: p.compilesBytes });
  }
  return { projects, trashBytes: v.trashBytes, measuredAt: v.measuredAt };
}

/** *(agent compiles)* `PUT /control/disk`'s body and the `disk.json` the project servers read are at most this long. */
export const MAX_DISK_STATE_BYTES = 4096;

const DISK_LEVELS: readonly unknown[] = ['ok', 'warn', 'critical', 'full'];
const isBytes = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;

/**
 * *(agent compiles, spec §13.5)* A disk state (`SupervisorDiskState`) from untrusted JSON — the gateway's `PUT
 * /control/disk` body, or the `disk.json` a project server reads (the agent can write that file): `hostLow` a
 * boolean; the volume part either all null (not measured yet) or a level, two byte counts (finite, 0…2^53) and an ISO
 * time. → a fresh object with only these five fields, or null.
 */
export function asDiskState(v: unknown): SupervisorDiskState | null {
  if (!isObj(v) || typeof v.hostLow !== 'boolean') return null;
  if (v.level === null && v.usedBytes === null && v.quotaBytes === null && v.measuredAt === null) {
    return { level: null, usedBytes: null, quotaBytes: null, hostLow: v.hostLow, measuredAt: null };
  }
  if (!DISK_LEVELS.includes(v.level) || !isBytes(v.usedBytes) || !isBytes(v.quotaBytes) || !isIso(v.measuredAt)) return null;
  return { level: v.level as SupervisorDiskState['level'], usedBytes: v.usedBytes, quotaBytes: v.quotaBytes, hostLow: v.hostLow, measuredAt: v.measuredAt };
}

const GIT_ERROR_CODES: readonly GitErrorCode[] = ['no-git', 'no-remote', 'no-target', 'detached-head', 'nothing-to-push', 'busy', 'rejected', 'auth-required', 'auth-failed', 'dirty', 'merge-conflict', 'repo-missing', 'not-a-project', 'full', 'timeout', 'failed'];

export function asGitErrorCode(v: unknown): GitErrorCode {
  return GIT_ERROR_CODES.includes(v as GitErrorCode) ? (v as GitErrorCode) : 'failed';
}

export function isGitErrorCode(v: unknown): v is GitErrorCode {
  return GIT_ERROR_CODES.includes(v as GitErrorCode);
}

const isStr = (x: unknown): x is string => isShortText(x, 4096);
const isCountX = (x: unknown): x is number => isCount(x);

export function asGitRemoteInfo(v: unknown): GitRemoteInfo | null {
  if (!isObj(v)) return null;
  if (!isNullable(v.branch, isStr) || !isNullable(v.head, isSha) || !isNullable(v.repoRoot, isStr) || typeof v.nested !== 'boolean') return null;
  if (!isNullable(v.remote, isStr) || !isNullable(v.url, isStr) || !isNullable(v.upstream, isStr)) return null;
  if (!isNullable(v.ahead, isCountX) || !isNullable(v.behind, isCountX) || !isCount(v.uncommitted)) return null;
  const out: GitRemoteInfo = {
    branch: v.branch,
    head: v.head,
    repoRoot: v.repoRoot,
    nested: v.nested,
    remote: v.remote,
    url: v.url,
    upstream: v.upstream,
    ahead: v.ahead,
    behind: v.behind,
    uncommitted: v.uncommitted,
    ...(typeof v.conversation === 'boolean' ? { conversation: v.conversation } : {}),
  };
  const lp = v.lastPush;
  if (isObj(lp) && typeof lp.pushed === 'boolean' && isStr(lp.remote) && isStr(lp.branch) && isNullable(lp.from, isSha) && isSha(lp.to) && isIso(lp.at)) {
    out.lastPush = { pushed: lp.pushed, remote: lp.remote, branch: lp.branch, from: lp.from, to: lp.to, at: lp.at };
    if (isStr(lp.url)) out.lastPush.url = lp.url;
  }
  return out;
}

export function asGitPullResult(v: unknown): GitPullResult | null {
  if (!isObj(v) || typeof v.merged !== 'boolean' || typeof v.fastForward !== 'boolean' || !isSha(v.head)) return null;
  return { merged: v.merged, fastForward: v.fastForward, head: v.head };
}

export function asGitOperation(v: unknown): GitOperation | null {
  if (!isObj(v) || !isShortText(v.id, 200) || v.id === '') return null;
  if (v.kind !== 'push' && v.kind !== 'pull' && v.kind !== 'import') return null;
  if (v.state !== 'running' && v.state !== 'done' && v.state !== 'failed') return null;
  if (!isIso(v.startedAt)) return null;
  const out: GitOperation = { id: v.id, kind: v.kind, state: v.state, startedAt: v.startedAt };
  if (isIso(v.endedAt)) out.endedAt = v.endedAt;
  if (isShortText(v.progress, 1000)) out.progress = v.progress;
  const pull = asGitPullResult(v.result);
  if (pull) out.result = pull;
  if (isObj(v.error)) {
    out.error = { code: asGitErrorCode(v.error.code), message: isShortText(v.error.message, 4000) ? v.error.message : 'the git operation failed' };
    if (isShortText(v.error.hint, 4000)) out.error.hint = v.error.hint;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Start options (gateway → supervisor)
// ---------------------------------------------------------------------------

/** SupervisorStartOptions plus the optional per-start limit (see README: a requested contract field). */
export type StartOptionsIn = SupervisorStartOptions & { maxRunningProjects?: number };

function isHttpUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2048) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function isOrigin(v: unknown): v is string {
  if (!isHttpUrl(v)) return false;
  return new URL(v).origin === v;
}

// eslint-disable-next-line no-control-regex
const hasControl = (s: string): boolean => /[\u0000-\u001f\u007f]/.test(s);

/** Where Push runs (`SupervisorStartOptions.push`, `HostedInfo.push`): exactly `gateway` or `workspace`. */
function isPushMode(v: unknown): v is 'gateway' | 'workspace' {
  return v === 'gateway' || v === 'workspace';
}

/**
 * *(halugraph AI, spec §13.17)* The ranges of `SupervisorStartOptions.ai` — cloud.yaml's: the context
 * 32768…2097152 tokens, the output clamp 1024…65536, a price in USD per 1M tokens above 0 and at most 1000.
 */
export const AI_START_LIMITS = { contextTokens: [32_768, 2_097_152], maxOutputTokens: [1024, 65_536], maxPrice: 1000 } as const;

const AI_THINKING: readonly unknown[] = ['low', 'medium', 'high'];

type AiStartPrice = NonNullable<AiStartOptions['price']>;
type AiStartModel = NonNullable<AiStartOptions['models']>[number];

function asAiPrice(p: unknown): AiStartPrice | null {
  const usd = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0 && x <= AI_START_LIMITS.maxPrice;
  return isObj(p) && usd(p.input) && usd(p.output) && usd(p.cachedInput) ? { input: p.input, output: p.output, cachedInput: p.cachedInput } : null;
}

/** The offered models: 1 to 4, none twice, the first one `first`; or the name of the first bad field. */
function asAiStartModels(v: unknown, first: string): AiStartModel[] | string {
  if (!Array.isArray(v) || v.length < 1 || v.length > 4) return 'ai.models';
  const out: AiStartModel[] = [];
  for (const [i, m] of (v as unknown[]).entries()) {
    const at = `ai.models[${i}]`;
    if (!isObj(m)) return at;
    const { model } = m;
    if (!isAiModel(model) || (i === 0 && model !== first) || out.some((o) => o.model === model)) return `${at}.model`;
    if (!isAiThinking(m.thinking)) return `${at}.thinking`;
    const entry: AiStartModel = { model, thinking: m.thinking };
    if (m.price !== undefined) {
      const price = asAiPrice(m.price);
      if (!price) return `${at}.price`;
      entry.price = price;
    }
    if (m.note !== undefined) {
      if (m.note === '' || !isAiText(m.note, 80)) return `${at}.note`;
      entry.note = m.note;
    }
    out.push(entry);
  }
  return out;
}

/** The local model, or null when anything about it is malformed. */
function asAiStartLocal(v: unknown): AiStartOptions['local'] | null {
  if (!isAiLocalNamed(v)) return null;
  const { contextTokens, maxOutputTokens } = v as Record<string, unknown>;
  if (!within(contextTokens, AI_START_LIMITS.contextTokens) || !within(maxOutputTokens, AI_START_LIMITS.maxOutputTokens)) return null;
  return { model: v.model, name: v.name, contextTokens, maxOutputTokens };
}

const within = (x: unknown, [lo, hi]: readonly [number, number]): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= lo && x <= hi;

/**
 * *(halugraph AI, spec §13.17 Start options)* `SupervisorStartOptions.ai` checked field by field → a fresh object with
 * only the known fields (a newer gateway's extra field is dropped), or the name of the first bad field. A malformed `local`
 * is dropped like an unknown field: an extra must not stop a project.
 */
function asAiStartOptions(v: unknown): AiStartOptions | string {
  if (!isObj(v)) return 'ai';
  if (!isAiModel(v.model)) return 'ai.model';
  if (!AI_THINKING.includes(v.thinking)) return 'ai.thinking';
  if (!within(v.contextTokens, AI_START_LIMITS.contextTokens)) return 'ai.contextTokens';
  if (!within(v.maxOutputTokens, AI_START_LIMITS.maxOutputTokens)) return 'ai.maxOutputTokens';
  const out: AiStartOptions = { model: v.model, thinking: v.thinking as AiStartOptions['thinking'], contextTokens: v.contextTokens, maxOutputTokens: v.maxOutputTokens };
  if (v.price !== undefined) {
    const price = asAiPrice(v.price);
    if (!price) return 'ai.price';
    out.price = price;
  }
  if (v.models !== undefined) {
    const models = asAiStartModels(v.models, v.model);
    if (typeof models === 'string') return models;
    out.models = models;
  }
  const local = asAiStartLocal(v.local);
  if (local) out.local = local;
  return out;
}

/** Check the body of `POST /control/projects/<slug>/start`. */
export function asStartOptions(v: unknown, slug: string): { ok: true; value: StartOptionsIn } | { ok: false; error: string } {
  const bad = (field: string): { ok: false; error: string } => ({ ok: false, error: `invalid start options: ${field}` });
  if (!isObj(v)) return bad('expected a JSON object');
  const h = v.hosted;
  if (!isObj(h)) return bad('hosted');
  for (const k of ['publicUrl', 'dashboardUrl', 'signInUrl'] as const) if (!isHttpUrl(h[k])) return bad(`hosted.${k}`);
  if (typeof h.basePath !== 'string' || !/^\/[^\s]*[^/\s]$/.test(h.basePath) || h.basePath.length > 200) return bad('hosted.basePath');
  if (typeof h.storageScope !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(h.storageScope)) return bad('hosted.storageScope');
  if (typeof h.login !== 'string' || !LOGIN_RE.test(h.login)) return bad('hosted.login');
  if (h.project !== slug) return bad('hosted.project (must be the slug)');
  if (typeof h.version !== 'string' || h.version === '' || h.version.length > 100 || hasControl(h.version)) return bad('hosted.version');
  if (!isHttpUrl(v.previewBaseUrl)) return bad('previewBaseUrl');
  if (!isOrigin(v.publicOrigin)) return bad('publicOrigin');
  if (typeof v.maxAttachmentMb !== 'number' || !(v.maxAttachmentMb > 0 && v.maxAttachmentMb <= 95)) return bad('maxAttachmentMb');
  if (v.codexSandbox !== 'none' && v.codexSandbox !== 'native') return bad('codexSandbox');
  // auth: password (spec §13.8): where Push runs — the gateway sends it top level and in `hosted`; either is enough,
  // both must agree, and the result carries it in both places (absent: the project server's default, `gateway`)
  if (h.push !== undefined && !isPushMode(h.push)) return bad('hosted.push');
  if (v.push !== undefined && !isPushMode(v.push)) return bad('push');
  if (h.push !== undefined && v.push !== undefined && h.push !== v.push) return bad('push (contradicts hosted.push)');
  const push = v.push ?? h.push;
  // publishing (spec §13.13 `HostedInfo.publishUrl`): the would-be public address, an http(s) URL ≤ 2048 characters
  if (h.publishUrl !== undefined && !isHttpUrl(h.publishUrl)) return bad('hosted.publishUrl');
  const hosted: HostedInfo = {
    publicUrl: h.publicUrl as string,
    basePath: h.basePath,
    storageScope: h.storageScope,
    login: h.login,
    project: slug,
    dashboardUrl: h.dashboardUrl as string,
    signInUrl: h.signInUrl as string,
    version: h.version,
  };
  if (push !== undefined) hosted.push = push;
  if (h.publishUrl !== undefined) hosted.publishUrl = h.publishUrl;
  const value: StartOptionsIn = { hosted, previewBaseUrl: v.previewBaseUrl, publicOrigin: v.publicOrigin, maxAttachmentMb: v.maxAttachmentMb, codexSandbox: v.codexSandbox };
  if (push !== undefined) value.push = push;
  if (v.maxRunningProjects !== undefined) {
    if (typeof v.maxRunningProjects !== 'number' || !Number.isInteger(v.maxRunningProjects) || v.maxRunningProjects < 1 || v.maxRunningProjects > MAX_RUNNING_PROJECTS_CAP) return bad('maxRunningProjects');
    value.maxRunningProjects = v.maxRunningProjects;
  }
  // (halugraph AI, spec §13.17) the capability, the same for every user: the supervisor writes the OpenCode files
  if (v.ai !== undefined) {
    const ai = asAiStartOptions(v.ai);
    if (typeof ai === 'string') return bad(ai);
    value.ai = ai;
  }
  // (brands, spec §13.18) the AIs the site offers; one only a newer gateway knows is left out, never turned into "all"
  if (v.agents !== undefined) {
    const agents = parseOffer(v.agents);
    if (agents === null) return bad('agents');
    value.agents = agents;
  }
  return { ok: true, value };
}

/** A branch from a request or an answer (spec §13.8). */
export function checkBranch(v: unknown): v is string {
  return typeof v === 'string' && isValidBranchName(v);
}

// ---------------------------------------------------------------------------
// *(M7, zip; spec §13.15)* Project archives
// ---------------------------------------------------------------------------

/** The largest upload the supervisor saves (`POST /control/uploads`): `MAX_ZIP_UPLOAD_MB` MiB. */
export const MAX_ZIP_UPLOAD_BYTES = MAX_ZIP_UPLOAD_MB * 1024 * 1024;
/** A saved upload's id (`~/.halugraph-tmp/upload-XXXXXX`, `mkdtemp`'s six characters). */
export const UPLOAD_ID_RE = /^upload-[A-Za-z0-9]{6}$/;
/** A refusal of a zip route is JSON of at most this many bytes. */
export const MAX_ZIP_REFUSAL_BYTES = 1024 * 1024;

const isPathText = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 1024;

function asPartSize(v: unknown): CloudZipPartSize | null {
  return isObj(v) && isCount(v.entries) && isCount(v.bytes) ? { entries: v.entries, bytes: v.bytes } : null;
}

/**
 * The supervisor's download check (`POST /control/projects/<slug>/zip/check`), untrusted: only known fields of the
 * right types — numbers safe non-negative integers, `historyProblem` and every `why` one of their values, `skipped` and
 * `agentFiles.changed` at most 20 paths of at most 1024 characters (`agentFiles` without `source`, the check has none).
 * `tree` and `limits` are required, `history` null or a size; anything else wrong → null.
 */
export function asZipCheck(v: unknown): SupervisorZipCheck | null {
  if (!isObj(v)) return null;
  const tree = asPartSize(v.tree);
  const limits = asPartSize(v.limits);
  if (!tree || !limits) return null;
  let history: CloudZipPartSize | null = null;
  if (v.history !== null) {
    history = asPartSize(v.history);
    if (!history) return null;
  }
  const out: SupervisorZipCheck = { tree, history, limits };
  if (typeof v.historyProblem === 'string' && (ZIP_HISTORY_PROBLEMS as readonly string[]).includes(v.historyProblem)) out.historyProblem = v.historyProblem as ZipHistoryProblem;
  if (v.reflogsOmitted === true) out.reflogsOmitted = true;
  if (Array.isArray(v.skipped)) {
    const skipped: { path: string; why: ZipSkipReason }[] = [];
    for (const s of v.skipped) {
      if (skipped.length >= AGENT_FILES_LIMITS.listed) break;
      if (isObj(s) && isPathText(s.path) && typeof s.why === 'string' && (ZIP_SKIP_REASONS as readonly string[]).includes(s.why)) skipped.push({ path: s.path, why: s.why as ZipSkipReason });
    }
    if (skipped.length > 0) out.skipped = skipped;
  }
  if (isCount(v.skippedCount)) out.skippedCount = Math.max(v.skippedCount, out.skipped?.length ?? 0);
  else if (out.skipped) out.skippedCount = out.skipped.length;
  if (isCount(v.windowsNames)) out.windowsNames = v.windowsNames;
  const files = v.agentFiles === undefined ? null : asAgentFilesInfo(v.agentFiles);
  if (files && files.count > 0 && !files.unknown) out.agentFiles = { changed: files.changed, count: files.count };
  return out;
}
