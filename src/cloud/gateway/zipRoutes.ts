/**
 * *(M7, zip; spec §13.15 Project archives)* The gateway's routes of Download .zip and of New project → Upload a .zip
 * (`ZIP_ROUTE_KEYS` of src/shared/cloudApi.ts), `auth: 'user'`, scope `gateway`, both auth kinds:
 *
 *   POST /_/api/projects/<slug>/download/check {}     200 CloudZipCheckResponse
 *   POST /_/api/projects/<slug>/download {history}    200 CloudDownloadResponse {url, file}
 *   GET  /_/api/downloads/<token>                     the .zip, streamed from the workspace (a same-origin navigation)
 *   PUT  /_/api/operations/<id>/upload                the raw .zip of a create operation (body 'raw', application/zip)
 *
 * **The gateway never parses a `.zip`**: a download streams from the workspace to its owner's browser as an attachment
 * (`Content-Disposition: attachment`, `nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`); an upload
 * streams from the browser into the workspace (`SupervisorClient.saveUpload`), which parses it as hostile.
 *
 * **The check** makes the workspace ready (`ready`, 30 s; user activity noted), asks `zipCheck` (the gateway's 95 s,
 * then 504) and keeps only what `asZipCheck` accepts (known fields of the right types; the limits are the gateway's own).
 * The newest check of each user and project id is kept for 10 minutes (`checkReuseMs`, in memory, bounded) for the mint.
 *
 * **The mint**, in order: `history` a boolean (400); the project (404); the kept check, or a check now; the limits on
 * its numbers (409 `zip-too-large` / `history-unavailable`, in the gateway's words, zipText.ts); the stream slots (409
 * `busy`); `download-bytes` must hold min(the size in MB, its capacity) — **peeked, never taken** — and one `download`
 * token is taken (either short → 429 `cloud-rate-limited` with Retry-After; the budget is peeked first, so a budget
 * refusal costs no download token); the audit start line `project-downloaded` `started (with | without history)` (a
 * failed write → 503 `audit-failed`, no token). Then a token: 32 random bytes in base64url, single use, 60 s (the
 * gateway's clock), bound to the user, the session, the project id, `history` and the file name (`<stem>.zip`, the
 * stem from the gateway's clock in UTC: `zipStem(slug, zipStamp(…))`).
 *
 * **The download** (`GET`; HEAD and other methods 405): a token that is malformed, unknown, used, expired, of another
 * user or another session, or whose project is gone → 404 "this download link has expired"; slots full → 409 `busy`
 * with the token kept. The token is spent, a slot taken (2 per user, 6 in all), the workspace asked for the stream
 * (`zip(slug, {history, folder: stem})`; a refusal before the first byte is JSON: 404, 409 `history-unavailable` /
 * `busy`, 503 `outdated`, else 502), and the answer sent: 200, `application/zip`, `attachment; filename="<stem>.zip"`,
 * `no-store`, `nosniff`, the sandbox CSP, no Content-Length. The stream is then watched (`streamZip`): at most the
 * content limit + 512 MiB of bytes (past it: `failed (…, upstream)`); **silence** — no upstream byte for 120 s while
 * the browser accepts data (a paused browser is never cut for it) → `cut (…, silent)`; **too slow** — fewer than 32 MiB
 * sent in a 10-minute period counted from the first byte → `cut (…, slow)`; 6 hours → `cut (…, too long)`; the browser
 * gone → `cut (…, browser)`; **the budget** — each time another 64 MiB went to the browser, `download-bytes` is charged
 * 64 MiB (67.108864 MB) unconditionally (`RateLimiter.charge`), and the rest when the stream ends, however it ends; a
 * charge that leaves the bucket below zero → `cut (…, budget)`. So the workspace's own numbers never decide what a
 * download costs. An upstream failure → `failed (…, upstream)`, or `failed (…, project changed)` when the project is no
 * longer at that name in the user's profile or a rename or trash marked it first (`markZipStreamsChanged`, operations.ts:
 * the workspace cuts its streams before the profile changes). Every cut or failure
 * destroys the browser's response (no clean chunked end: the browser reports a failed download). User activity is
 * noted every 60 s while a stream runs. Deadlines are measured on the gateway's clock (`deps.clock`), checked every
 * `tickMs` (1 s). The audit line at the end: `done (…, <n> bytes)` / `cut (…, <why>)` / `failed (…, <why>)`.
 *
 * **The upload** (`PUT`): the type exactly `application/zip` (415; the core checks it first, policy.ts); the operation
 * must be the user's (404) and waiting for its upload (409 `not-waiting`: `ServicesState.uploads`, registered by the
 * create operation in apiRoutes.ts); a `Content-Length`, when there is one, must equal the announced `bytes` (400) —
 * none is required (through Cloudflare the body may arrive chunked). The waiter is taken out (a second `PUT` → 409) and
 * handed the body, **counted** as it streams: past `bytes` it is cut, an end short of `bytes`, a body silent for 120 s
 * while the workspace accepts data, or a broken one fails the upload (the operation says `upload-failed`); the workspace
 * full while it saves the body → 507 `full` "your workspace is full" (as the operation says). User activity is noted
 * every 60 s. Once the workspace saved the body → 200 `{operation}`.
 *
 * Tokens are never logged: the core writes `/_/api/downloads/…` in its lines (`loggedPath`, policy.ts).
 */
import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { DOWNLOAD_URL_PREFIX, ZIP_CONTENT_TYPE, type CloudDownloadResponse, type CloudZipCheckResponse, type CloudZipPartSize } from '../../shared/cloudApi';
import { asAgentFilesInfo, ZIP_DOWNLOAD_LIMITS, ZIP_HISTORY_PROBLEMS, ZIP_SKIP_REASONS, ZIP_STREAM_LIMITS, zipStamp, zipStem, type ZipHistoryProblem, type ZipSkipReason } from '../../shared/zipRules';
import { ZIP_HISTORY_PROBLEM_TEXT, zipDownloadTooLargeText, zipErrorText, zipRefusalText } from '../../shared/zipText';
import { downloadBytesPerDay } from '../config';
import { WorkspaceUnavailable, ZipWorkspaceError, type GatewayModule, type GatewayRoute, type ProjectRecord, type RouteContext, type SupervisorClient, type SupervisorZipCheck, type UserProfile } from '../contracts';
import { auditLater, auditOrRefuse, objectBody, requireUser, unavailableError } from './apiRoutes';
import { servicesState } from './operations';
import { HttpError, sendJson } from './respond';
import { failureOf, recordBySlug, workspacesExt } from './workspaces';
import { siteBrand } from '../siteBrand';

export type ZipStreamLimits = { -readonly [K in keyof typeof ZIP_STREAM_LIMITS]: number };

export interface ZipRouteOptions {
  /** The stream policy (tests lower numbers); default `ZIP_STREAM_LIMITS`. */
  limits?: Partial<ZipStreamLimits>;
  /** One download's limits (default `ZIP_DOWNLOAD_LIMITS`). */
  downloadLimits?: Partial<{ entries: number; bytes: number }>;
  /** How long a check waits for the workspace to start (default 30 s). */
  readyMs?: number;
  /** The check's answer deadline (default 95 s, spec §13.6). */
  checkTimeoutMs?: number;
  /** The real-time period of the stream and upload checks (default 1 s); every deadline is on `deps.clock`. */
  tickMs?: number;
  /** Kept checks and live tokens at most (default 10 000 each; the oldest go). */
  maxEntries?: number;
}

/** A dashboard action waits this long for the workspace (as apiRoutes.ts' READY_WAIT_MS). */
const READY_WAIT_MS = 30_000;
/** The gateway's answer deadline (spec §13.6). */
const CHECK_TIMEOUT_MS = 95_000;
const MB = 1e6;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const EXPIRED = (): HttpError => new HttpError(404, 'this download link has expired', 'Start the download again.');
const STARTING = (retry = 2): HttpError => new HttpError(503, 'your workspace is starting — try again in a moment', undefined, 'starting', { 'retry-after': String(retry) });
const outdatedError = (say: (text: string) => string): HttpError =>
  new HttpError(503, say('your workspace runs an older halugraph that cannot make a .zip'), 'Restart your workspace in the dashboard, then try again.', 'outdated');
const INVALID = (): HttpError => new HttpError(502, 'the workspace sent an invalid answer');

/** An untrusted message for the journal: one line, no control characters, at most 300 characters. */
function journalText(message: string): string {
  // eslint-disable-next-line no-control-regex
  return message.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').slice(0, 300);
}

// ---------------------------------------------------------------------------
// the check's shape (untrusted)
// ---------------------------------------------------------------------------

const MAX_LISTED = 20;
const MAX_PATH = 1024;
const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function partSize(v: unknown): CloudZipPartSize | null {
  return isRecord(v) && whole(v.entries) && whole(v.bytes) ? { entries: v.entries, bytes: v.bytes } : null;
}

/**
 * A workspace's check (spec §13.15: untrusted) → only the known fields of the right types, or null when it is not a
 * check at all (no `tree`, or a `history` that is neither sizes nor null). Numbers are safe whole numbers ≥ 0;
 * `historyProblem` and every `why` one of their values; `skipped` at most 20 paths of at most 1024 characters
 * (`skippedCount` at least that many); `agentFiles` through `asAgentFilesInfo`, kept only with a count above 0;
 * `limits` the gateway's own (`ZIP_DOWNLOAD_LIMITS`).
 */
export function asZipCheck(v: unknown, limits: CloudZipPartSize = { ...ZIP_DOWNLOAD_LIMITS }): SupervisorZipCheck | null {
  if (!isRecord(v)) return null;
  const tree = partSize(v.tree);
  if (!tree) return null;
  const history = v.history === null || v.history === undefined ? null : partSize(v.history);
  if (history === null && v.history !== null && v.history !== undefined) return null;
  const out: SupervisorZipCheck = { tree, history, limits: { ...limits } };
  if (typeof v.historyProblem === 'string' && (ZIP_HISTORY_PROBLEMS as readonly string[]).includes(v.historyProblem)) out.historyProblem = v.historyProblem as ZipHistoryProblem;
  if (v.reflogsOmitted === true) out.reflogsOmitted = true;
  if (Array.isArray(v.skipped)) {
    const skipped: { path: string; why: ZipSkipReason }[] = [];
    for (const s of v.skipped) {
      if (skipped.length >= MAX_LISTED) break;
      if (!isRecord(s) || typeof s.path !== 'string' || s.path.length > MAX_PATH || typeof s.why !== 'string' || !(ZIP_SKIP_REASONS as readonly string[]).includes(s.why)) continue;
      skipped.push({ path: s.path, why: s.why as ZipSkipReason });
    }
    if (skipped.length > 0) out.skipped = skipped;
  }
  if (whole(v.skippedCount) || out.skipped) out.skippedCount = Math.max(whole(v.skippedCount) ? v.skippedCount : 0, out.skipped?.length ?? 0);
  if (whole(v.windowsNames) && v.windowsNames > 0) out.windowsNames = v.windowsNames;
  const agents = asAgentFilesInfo(v.agentFiles);
  if (agents && agents.count > 0) out.agentFiles = agents;
  return out;
}

// ---------------------------------------------------------------------------
// the stream watcher
// ---------------------------------------------------------------------------

/** How a download ended (the audit line's word and reason). */
export interface StreamOutcome {
  result: 'done' | 'cut' | 'failed';
  /** done: ''; cut: browser | slow | silent | too long | budget; failed: upstream. */
  why: string;
  /** Bytes sent to the browser. */
  sent: number;
}

export interface StreamZipOptions {
  res: ServerResponse;
  body: Readable;
  clock: { now(): number };
  limits: Pick<ZipStreamLimits, 'silenceMs' | 'floorBytes' | 'floorWindowMs' | 'maxMs' | 'chargeBytes' | 'activityMs'>;
  /** The byte cap: the content limit + the slack. */
  maxBytes: number;
  tickMs: number;
  /** Charge `bytes` to the budget → what is left (below zero cuts). */
  charge(bytes: number): number;
  noteActivity(): void;
  /** Stop the upstream (the workspace's request). */
  abort(): void;
}

/**
 * Pipe a `.zip` from the workspace to the browser under the gateway's rules (see the module header). The response's
 * headers must already be sent. Resolves once the stream ended, with how; a cut or a failure destroys the response.
 */
export function streamZip(o: StreamZipOptions): Promise<StreamOutcome> {
  const { res, body, clock, limits } = o;
  return new Promise((resolve) => {
    const start = clock.now();
    let sent = 0;
    let charged = 0;
    let ended = false;
    let upstreamDone = false;
    let paused = false;
    /** The last time the gateway was ready for an upstream byte and got one (or became ready again). */
    let readySince = start;
    let periodStart: number | null = null;
    let periodBase = 0;
    let lastActivity = start;

    const chargeRest = () => {
      const rest = sent - charged;
      charged = sent;
      if (rest > 0) o.charge(rest);
    };
    const finish = (result: StreamOutcome['result'], why: string) => {
      if (ended) return;
      ended = true;
      clearInterval(timer);
      body.removeListener('data', onData);
      if (result !== 'done') {
        o.abort();
        body.destroy();
        // no clean chunked end: the browser reports a failed download
        res.destroy();
      }
      chargeRest();
      resolve({ result, why, sent });
    };
    const onData = (chunk: Buffer) => {
      if (ended) return;
      if (sent + chunk.length > o.maxBytes) return finish('failed', 'upstream');
      if (periodStart === null) {
        periodStart = clock.now();
        periodBase = 0;
      }
      sent += chunk.length;
      const more = res.write(chunk);
      readySince = clock.now();
      while (sent - charged >= limits.chargeBytes) {
        charged += limits.chargeBytes;
        if (o.charge(limits.chargeBytes) < 0) return finish('cut', 'budget');
      }
      if (!more && !paused) {
        paused = true;
        body.pause();
        res.once('drain', () => {
          paused = false;
          readySince = clock.now();
          if (!ended) body.resume();
        });
      }
    };
    body.on('data', onData);
    body.once('end', () => {
      if (ended) return;
      upstreamDone = true;
      res.end(() => finish('done', ''));
    });
    body.once('error', () => finish('failed', 'upstream'));
    body.once('close', () => {
      if (!upstreamDone) finish('failed', 'upstream');
    });
    res.once('close', () => {
      if (!ended && !res.writableFinished) finish('cut', 'browser');
    });

    const timer = setInterval(() => {
      if (ended) return;
      const now = clock.now();
      if (now - start >= limits.maxMs) return finish('cut', 'too long');
      if (periodStart !== null && now - periodStart >= limits.floorWindowMs) {
        if (sent - periodBase < limits.floorBytes) return finish('cut', 'slow');
        periodStart = now;
        periodBase = sent;
      }
      if (!upstreamDone && !paused && now - readySince >= limits.silenceMs) return finish('cut', 'silent');
      if (now - lastActivity >= limits.activityMs) {
        lastActivity = now;
        o.noteActivity();
      }
    }, o.tickMs);
    timer.unref?.();
  });
}

// ---------------------------------------------------------------------------
// the module
// ---------------------------------------------------------------------------

interface KeptCheck {
  at: number;
  check: SupervisorZipCheck;
}

interface TokenRecord {
  userId: number;
  sessionId: string;
  projectId: string;
  history: boolean;
  stem: string;
  expiresAt: number;
}

/** An upload body that broke the rules (the operation says `upload-failed`). */
export class UploadBodyError extends Error {
  constructor(readonly why: 'long' | 'short' | 'silent' | 'broken') {
    super(`the upload body is ${why}`);
    this.name = 'UploadBodyError';
  }
}

/** Counts a body: past `bytes` → error at once; an end short of it → error. */
class CountedBody extends Transform {
  got = 0;
  lastByteAt: number;
  constructor(
    private readonly bytes: number,
    private readonly clock: { now(): number },
  ) {
    super();
    this.lastByteAt = clock.now();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.got += chunk.length;
    this.lastByteAt = this.clock.now();
    if (this.got > this.bytes) return cb(new UploadBodyError('long'));
    cb(null, chunk);
  }
  override _flush(cb: TransformCallback): void {
    cb(this.got < this.bytes ? new UploadBodyError('short') : null);
  }
}

/** The stamp of `ms` in UTC (the file name and the top folder). */
function stampOf(ms: number): string {
  const d = new Date(ms);
  return zipStamp({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes() });
}

export function zipRoutesWith(opts: ZipRouteOptions = {}): GatewayModule {
  return (deps) => {
    const { say } = siteBrand(deps.config);
    const OUTDATED = () => outdatedError(say);
    const limits: ZipStreamLimits = { ...ZIP_STREAM_LIMITS, ...opts.limits };
    const dl = { ...ZIP_DOWNLOAD_LIMITS, ...opts.downloadLimits };
    const tickMs = opts.tickMs ?? 1000;
    const maxEntries = opts.maxEntries ?? 10_000;
    const state = servicesState(deps);
    const ext = () => workspacesExt(deps.workspaces);
    const now = () => deps.clock.now();

    const checks = new Map<string, KeptCheck>();
    const tokens = new Map<string, TokenRecord>();
    const userStreams = new Map<number, number>();
    let streams = 0;

    const keep = <V>(m: Map<string, V>, k: string, v: V) => {
      m.delete(k);
      while (m.size >= maxEntries) m.delete(m.keys().next().value as string);
      m.set(k, v);
    };
    const sweepTokens = () => {
      const t = now();
      for (const [k, r] of tokens) if (r.expiresAt <= t) tokens.delete(k);
    };

    function projectOr404(user: UserProfile, slug: string): ProjectRecord {
      const r = recordBySlug(user, slug);
      if (!r) throw new HttpError(404, 'no such project');
      return r;
    }

    function onlyKeys(b: Record<string, unknown>, keys: readonly string[]): void {
      for (const k of Object.keys(b)) if (!keys.includes(k)) throw new HttpError(400, `unknown field ${JSON.stringify(k.slice(0, 40))}`, undefined, 'bad-request');
    }

    async function readySupervisor(user: UserProfile): Promise<SupervisorClient> {
      try {
        const sup = await ext().ready(user, opts.readyMs ?? READY_WAIT_MS);
        deps.workspaces.noteUserActivity(user.id);
        return sup;
      } catch (e) {
        if (e instanceof WorkspaceUnavailable) throw e.reason === 'starting' ? STARTING(e.retryAfterSec) : unavailableError(e, say);
        throw e;
      }
    }

    /** A refusal of the workspace before any byte → the gateway's answer (its words, never the workspace's). */
    function workspaceRefusal(e: unknown, what: string, user: UserProfile): HttpError {
      if (e instanceof HttpError) return e;
      if (e instanceof WorkspaceUnavailable) return e.reason === 'starting' ? STARTING(e.retryAfterSec) : unavailableError(e, say);
      const f = failureOf(e);
      const code = e instanceof ZipWorkspaceError ? e.code : f.code;
      const journal = (e as { journal?: unknown } | null)?.journal;
      if (typeof journal === 'string') deps.log(`gateway: the workspace of ${user.login} refused ${what}: ${journalText(journal)}`);
      if (code === 'outdated') return OUTDATED();
      if (code === 'not-found' || f.status === 404) return new HttpError(404, 'no such project');
      if (code === 'busy') return new HttpError(409, 'another download is still running — try again when it is done', undefined, 'busy');
      if (code === 'history-unavailable') {
        const r = e instanceof ZipWorkspaceError ? e.refusal : undefined;
        const text = r && r.rule in ZIP_HISTORY_PROBLEM_TEXT ? ZIP_HISTORY_PROBLEM_TEXT[r.rule as ZipHistoryProblem] : 'This project has no history that can go into a .zip.';
        return new HttpError(409, say(text), 'Download it without history.', 'history-unavailable');
      }
      if (code === 'timeout' || f.status === 504) return new HttpError(504, 'Counting the files took too long — try again.', undefined, 'timeout');
      if (code === 'full' || f.status === 507) return new HttpError(507, 'your workspace is full', undefined, 'full');
      deps.log(`gateway: ${what} for ${user.login} failed in the workspace: ${journalText(f.message)}`);
      return INVALID();
    }

    /** The check now (and kept for the mint). */
    async function checkNow(user: UserProfile, project: ProjectRecord): Promise<SupervisorZipCheck> {
      const sup = await readySupervisor(user);
      if (typeof sup.zipCheck !== 'function') throw OUTDATED();
      const ac = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ac.abort();
          reject(new HttpError(504, 'Counting the files took too long — try again.', undefined, 'timeout'));
        }, opts.checkTimeoutMs ?? CHECK_TIMEOUT_MS);
      });
      let raw: unknown;
      try {
        raw = await Promise.race([sup.zipCheck(project.slug, ac.signal), timeout]);
      } catch (e) {
        throw workspaceRefusal(e, 'the download check', user);
      } finally {
        clearTimeout(timer);
      }
      const check = asZipCheck(raw, { ...dl });
      if (!check) {
        deps.log(`gateway: the workspace of ${user.login} sent an invalid download check`);
        throw INVALID();
      }
      keep(checks, `${user.id} ${project.id}`, { at: now(), check });
      return check;
    }

    const fileName = (slug: string, at: number) => `${zipStem(slug, stampOf(at))}.zip`;

    async function check(c: RouteContext): Promise<void> {
      const { user } = requireUser(c);
      onlyKeys(objectBody(c), []);
      const project = projectOr404(user, c.params.slug);
      const result = await checkNow(user, project);
      const body: CloudZipCheckResponse = { file: fileName(project.slug, now()), ...result };
      sendJson(c.res, 200, body);
    }

    const userKey = (u: UserProfile) => String(u.id);
    const slotsFull = (userId: number) => (userStreams.get(userId) ?? 0) >= limits.userStreams || streams >= limits.streams;
    const busy = (userId: number) =>
      (userStreams.get(userId) ?? 0) >= limits.userStreams
        ? new HttpError(409, 'another download is still running — try again when it is done', undefined, 'busy')
        : new HttpError(409, say('halugraph is busy with other downloads — try again in a minute'), undefined, 'busy');

    async function mint(c: RouteContext): Promise<void> {
      const { user, sessionId } = requireUser(c);
      const b = objectBody(c);
      onlyKeys(b, ['history']);
      if (typeof b.history !== 'boolean') throw new HttpError(400, 'history must be true or false', undefined, 'bad-request');
      const history = b.history;
      const project = projectOr404(user, c.params.slug);
      // (1) the user's check of this project from the last 10 minutes, or one now
      const kept = checks.get(`${user.id} ${project.id}`);
      const result = kept && now() - kept.at <= limits.checkReuseMs ? kept.check : await checkNow(user, project);
      if (history && result.history === null) {
        const problem = result.historyProblem ?? 'no-git';
        // git metadata past the snapshot's limit: the history is too large, in the git-metadata sentence (no size made up)
        if (problem === 'git-metadata') {
          const t = zipRefusalText({ code: 'zip-too-large', rule: 'git-metadata' }, {});
          throw new HttpError(409, t.message, t.hint, 'zip-too-large');
        }
        throw new HttpError(409, say(ZIP_HISTORY_PROBLEM_TEXT[problem]), 'Download it without history.', 'history-unavailable');
      }
      const entries = result.tree.entries + (history && result.history ? result.history.entries : 0);
      const bytes = result.tree.bytes + (history && result.history ? result.history.bytes : 0);
      if (entries > dl.entries || bytes > dl.bytes) {
        const fitsWithout = result.tree.entries <= dl.entries && result.tree.bytes <= dl.bytes;
        const t = zipDownloadTooLargeText({ entries, bytes, history, fitsWithout });
        throw new HttpError(409, t.message, t.hint, 'zip-too-large');
      }
      // (2) the slots (taken by the download itself; a full house refuses now)
      if (slotsFull(user.id)) throw busy(user.id);
      // (3) the budget, peeked (never taken here: the stream charges what it sends), then one download token
      const budget = deps.rate.peek ? deps.rate.peek('download-bytes', userKey(user), bytes / MB) : { ok: true as const };
      if (!budget.ok) {
        const hours = Math.max(1, Math.ceil(budget.retryAfterSec / 3600));
        const gb = Math.round(downloadBytesPerDay(deps.config.limits) / 1e9);
        throw new HttpError(429, `Your downloads for today are used up (${gb} GB a day) — try again in ${hours} hour${hours === 1 ? '' : 's'}.`, undefined, 'cloud-rate-limited', { 'retry-after': String(budget.retryAfterSec) });
      }
      const rate = deps.rate.take('download', userKey(user));
      if (!rate.ok) {
        const minutes = Math.max(1, Math.ceil(rate.retryAfterSec / 60));
        throw new HttpError(429, `Too many downloads — try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, undefined, 'cloud-rate-limited', { 'retry-after': String(rate.retryAfterSec) });
      }
      // (4) the audit start line, before the token exists
      await auditOrRefuse(deps, c, { event: 'project-downloaded', target: project.slug, reason: `started (${history ? 'with' : 'without'} history)` });
      sweepTokens();
      const token = randomBytes(32).toString('base64url');
      const at = now();
      const stem = zipStem(project.slug, stampOf(at));
      keep(tokens, token, { userId: user.id, sessionId, projectId: project.id, history, stem, expiresAt: at + limits.tokenMs });
      const answer: CloudDownloadResponse = { url: `${DOWNLOAD_URL_PREFIX}${token}`, file: `${stem}.zip` };
      sendJson(c.res, 200, answer);
    }

    async function download(c: RouteContext): Promise<void> {
      if (c.req.method !== 'GET') throw new HttpError(405, `${c.req.method ?? 'that method'} is not supported here`, undefined, undefined, { allow: 'GET' });
      const { user, sessionId } = requireUser(c);
      const token = c.params.token ?? '';
      const rec = TOKEN_RE.test(token) ? tokens.get(token) : undefined;
      if (rec && rec.expiresAt <= now()) tokens.delete(token);
      if (!rec || rec.expiresAt <= now() || rec.userId !== user.id || rec.sessionId !== sessionId) throw EXPIRED();
      const profile = (await deps.users.get(user.id)) ?? user;
      const project = profile.projects[rec.projectId];
      if (!project) {
        tokens.delete(token);
        throw EXPIRED();
      }
      if (slotsFull(user.id)) throw busy(user.id);
      tokens.delete(token);
      userStreams.set(user.id, (userStreams.get(user.id) ?? 0) + 1);
      streams++;
      const how = rec.history ? 'with history' : 'without history';
      const audit = (result: 'ok' | 'failed', reason: string) => auditLater(deps, user, c, { event: 'project-downloaded', target: project.slug, result, reason });
      const abort = new AbortController();
      // a rename or trash marks it before the workspace cuts it (markZipStreamsChanged): `project changed`
      const live = { changed: false };
      const lives = state.zipStreams.get(project.id) ?? new Set<{ changed: boolean }>();
      lives.add(live);
      state.zipStreams.set(project.id, lives);
      try {
        let body: Readable;
        try {
          const sup = await readySupervisor(user);
          if (typeof sup.zip !== 'function') throw OUTDATED();
          body = await sup.zip(project.slug, { history: rec.history, folder: rec.stem }, abort.signal);
          const type = (body as { headers?: Record<string, unknown> }).headers?.['content-type'];
          if (type !== undefined && (typeof type !== 'string' || type.trim().toLowerCase() !== ZIP_CONTENT_TYPE)) {
            body.destroy();
            deps.log(`gateway: the workspace of ${user.login} answered a download with ${journalText(String(type))}`);
            throw INVALID();
          }
        } catch (e) {
          abort.abort();
          // a rename or a trash may cut it before its first byte too (the workspace still checking its history)
          audit('failed', `failed (${how}, ${live.changed ? 'project changed' : 'upstream'})`);
          throw workspaceRefusal(e, 'a download', user);
        }
        c.res.writeHead(200, {
          'content-type': ZIP_CONTENT_TYPE,
          'content-disposition': `attachment; filename="${rec.stem}.zip"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "sandbox; default-src 'none'",
        });
        // the headers go at once (the workspace sends its first bytes at once too: Cloudflare's 100 s to the first byte)
        c.res.flushHeaders();
        deps.workspaces.noteUserActivity(user.id);
        const out = await streamZip({
          res: c.res,
          body,
          clock: deps.clock,
          limits,
          maxBytes: dl.bytes + limits.slackBytes,
          tickMs,
          charge: (n) => (deps.rate.charge ? deps.rate.charge('download-bytes', userKey(user), n / MB).left : 1),
          noteActivity: () => deps.workspaces.noteUserActivity(user.id),
          abort: () => abort.abort(),
        });
        if (out.result === 'done') return audit('ok', `done (${how}, ${out.sent} bytes)`);
        if (out.result === 'cut') return audit('failed', `cut (${how}, ${out.why})`);
        // a rename or trash of the project cuts the workspace's streams (spec §13.15)
        const fresh = live.changed ? null : await deps.users.get(user.id).catch(() => null);
        const changed = live.changed || !fresh || fresh.projects[project.id]?.slug !== project.slug;
        audit('failed', `failed (${how}, ${changed ? 'project changed' : 'upstream'})`);
      } finally {
        lives.delete(live);
        if (lives.size === 0 && state.zipStreams.get(project.id) === lives) state.zipStreams.delete(project.id);
        abort.abort();
        const n = (userStreams.get(user.id) ?? 1) - 1;
        if (n <= 0) userStreams.delete(user.id);
        else userStreams.set(user.id, n);
        streams--;
      }
    }

    async function upload(c: RouteContext): Promise<void> {
      const { user } = requireUser(c);
      const id = c.params.id ?? '';
      const op = deps.operations.get(id, user.id);
      if (!op) throw new HttpError(404, 'no such operation');
      const type = c.req.headers['content-type'];
      if (typeof type !== 'string' || type.trim().toLowerCase() !== ZIP_CONTENT_TYPE) throw new HttpError(415, 'the upload must be sent as application/zip');
      const waiter = state.uploads.get(id);
      if (!waiter || waiter.userId !== user.id) throw new HttpError(409, 'this operation is not waiting for an upload', undefined, 'not-waiting');
      const declared = c.req.headers['content-length'];
      if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) !== waiter.bytes)) {
        throw new HttpError(400, `the upload must be the ${waiter.bytes} bytes announced`, undefined, 'bad-request');
      }
      state.uploads.delete(id);
      const counted = new CountedBody(waiter.bytes, deps.clock);
      const req = c.req;
      const broken = () => {
        if (!counted.destroyed) counted.destroy(new UploadBodyError('broken'));
      };
      req.once('aborted', broken);
      req.once('error', broken);
      req.once('close', () => {
        if (!req.complete) broken();
      });
      req.pipe(counted);
      deps.workspaces.noteUserActivity(user.id);
      let lastActivity = now();
      const timer = setInterval(() => {
        const t = now();
        // silent: nothing from the browser while the workspace takes data (a paused request waits on the workspace)
        if (req.isPaused?.() || counted.writableNeedDrain) counted.lastByteAt = t;
        else if (t - counted.lastByteAt >= limits.silenceMs) {
          counted.destroy(new UploadBodyError('silent'));
          req.destroy();
        }
        if (t - lastActivity >= limits.activityMs) {
          lastActivity = t;
          deps.workspaces.noteUserActivity(user.id);
        }
      }, tickMs);
      timer.unref?.();
      const abort = new AbortController();
      try {
        await waiter.deliver(counted, abort.signal);
      } catch (e) {
        abort.abort();
        if (!counted.destroyed) counted.destroy();
        // the rest of a body that broke the rules is not read: the connection closes after the answer
        c.res.setHeader('connection', 'close');
        if (typeof c.res.once === 'function') c.res.once('finish', () => req.socket?.destroy());
        // the workspace full while it saved the body: what the operation says too (never "the upload broke off")
        const f = e instanceof UploadBodyError ? null : failureOf(e);
        if (f && (f.status === 507 || f.code === 'full')) {
          throw new HttpError(507, zipErrorText('full', {}).message, undefined, 'full');
        }
        const why = e instanceof UploadBodyError ? e.why : 'failed';
        throw new HttpError(why === 'long' ? 413 : 400, 'the upload broke off (or ended before the size the dashboard announced)', undefined, 'upload-failed');
      } finally {
        clearInterval(timer);
      }
      const after = deps.operations.get(id, user.id);
      sendJson(c.res, 200, { operation: after ?? op });
    }

    const route = (method: GatewayRoute['method'], path: string, handle: (c: RouteContext) => Promise<void>, body: GatewayRoute['body']): GatewayRoute => ({
      method,
      path,
      scope: 'gateway',
      auth: 'user',
      body,
      handle,
    });
    return [
      route('POST', '/api/projects/:slug/download/check', check, 'json'),
      route('POST', '/api/projects/:slug/download', mint, 'json'),
      route('GET', '/api/downloads/:token', download, 'none'),
      route('PUT', '/api/operations/:id/upload', upload, 'raw'),
    ];
  };
}

/** The module the gateway registers (both auth kinds; `routeModulesFor`). */
export const zipRoutes: GatewayModule = zipRoutesWith();
