/**
 * halugraph AI's broker (spec §13.17 The broker, One request): the request path of `halugraph-ai.service`.
 * `createAiBroker` keeps one unix socket per running workspace, takes each request through the checks of spec §13.17
 * One request, forwards it to Google with Google's key, streams the answer back, meters it in micro-USD against the
 * day's budgets, and answers the gateway's control verbs. The process around it (the control socket, signals, the CLI)
 * is `server.ts` / `control.ts`; the request scanner is `scan.ts`, the usage store `usage.ts`, the upstream call
 * `upstream.ts`.
 *
 * **The listeners** (spec §13.17 The broker: Reconcile). The gateway sends the whole desired state (`sync`: the running
 * workspaces with their derived halugraph AI keys and budgets), persisted in `attachments.json` (0600) so a broker
 * restart listens again before the gateway's next sync. One serial loop (a promise chain) reconciles after each sync
 * and every 60 s: a listener whose path is no longer wanted, or whose key changed, stops accepting, aborts its
 * requests (settled as below) and is closed — awaited, libuv unlinks its path — before anything is bound there; a
 * changed budget or login is updated in place; a wanted path without a listener needs `lstat(ai/)` to be a directory
 * (else "no ai/ folder"), a stale **socket** there is unlinked, anything else is left alone (a `why`), then `listen()`
 * with mode 0666 (`readableAll` / `writableAll`: the unit's UMask is 0077). Each (path, why) is logged once; the next
 * pass retries. The path is `aiSocketPath` — derived here, never a path from the gateway.
 *
 * **One request** (spec §13.17). Every refusal is Google's error JSON (`aiErrorBody`) with `cache-control: no-store`,
 * `x-content-type-options: nosniff`, `connection: close` before the body, and never an `Access-Control-*` header:
 *
 *   1  rate first: the user's `ai` bucket (so a flood costs nothing) → 503 busy + Retry-After (≤ 30)
 *   2  POST only → 405 route (Allow: POST; OPTIONS too)
 *   3  Host 127.0.0.1 / localhost / [::1], any port → else 400 request
 *   4  an Origin header → 400 request
 *   5  the raw path: exactly …/models/<model>:streamGenerateContent?alt=sse or …:generateContent; `key=` in the query
 *      → 400 request (never logged); a model that is not configured → 404 model; anything else → 404 route
 *   6  x-goog-api-key = the workspace's halugraph AI key (`aiKeyMatches`) → else 403 key
 *   7  Content-Type application/json (optionally ; charset=utf-8) → else 400 request
 *   8  Content-Length over max_request_mb → 413 too-big (OpenCode compacts)
 *   9  off (`aiState`) → 403 off; a configured model without a price today → 404 model; this user's budget 0 → 403 off /
 *      not-allowed
 *   10 settled + minReserve over the user's budget → 403 budget-user; over the total → 403 budget-total. minReserve is the
 *      smallest over the offered models: a day is used up when not even the cheapest one fits, whichever was asked
 *   11 room: the user's slot and in-flight body bytes (as promised: Content-Length, or max_request_mb when chunked),
 *      the `ai-bytes` bucket, a global AI_INFLIGHT_BYTES that is not full → 503 busy
 *   12 the body, within 10 s + 1 s per 8 MiB (100-continue is answered only now) → 413 too-big / 408 busy; the global
 *      AI_INFLIGHT_BYTES counts the bytes as they arrive (a promise that sends nothing holds none of it) → 503 busy
 *   13 the scan (scan.ts) → 400 request with its sentence
 *   14 the rewrite: slices of the raw body + small fresh parts (the model's thinking forced, the output capped, the safety
 *      id, `store: false`)
 *   15 the total slot (taken only now: a user trickling bodies blocks nobody) → 503 busy
 *   16 the bound and admission (spec §13.17): the input bound priced at the dearest input price + the output
 *      allowance; when that does not fit and the `ai-count` bucket allows, Google's free countTokens refines it
 *      (min(bound, count × 1.02 + 256)); `tryReserve` checks and reserves in one step → 403 budget-user /
 *      budget-total / budget-request (it names a cheaper offered model that fits), or 503 busy (others' requests in flight; Retry-After 5)
 *   17 the reservation made durable → ENOSPC / EROFS: 403 off; another error: 503 busy
 *   18 forward (upstream.ts): Google's key, nothing of the client's; the answer streamed back with backpressure (30 s
 *      of a client not reading aborts); usage read on the side as the element-wise maximum
 *   19 settle and one journal line (both below)
 *
 * **Settling**: an answer that finished normally with usage → its cost; finished without usage → the full
 * reservation; any other end after the body was sent (the client closed, backpressure, a cut, a timeout, a drain, a
 * usage too large to read) → the input (from usage, else the reserved input) + `maxOutputTokens` × output, counted as
 * "charged as reserved"; a body not fully sent or a non-2xx answer → 0. A billed prompt above the reserved input counts
 * `estimateBelowActual` (the self-check of spec §13.17 The bound and admission; one warning line an hour).
 *
 * **The journal** (spec §13.17 Audit and the journal): one line per forwarded request — never a body byte, a key, a
 * file name or the query; refusals collapse: the first per user and minute is a line, the rest one summary at the
 * minute's end, at most 60 refusal lines a minute in all. The audit events (`ai-refused` ≤ 1 a minute per user plus an
 * aggregate, `ai-upstream-failed` ≤ 1 per 10 minutes) go to the usage store's outbox; the gateway writes them.
 *
 * **`lastError`** (for the editor's "OpenCode stopped" notice, spec §13.17 The launcher): per user the latest refusal
 * that stops OpenCode (not retried), or a retried one after six in a row within 3 minutes; kept 24 h, answered with
 * `user`.
 *
 * Never a real call in a test (spec §13.11, §13.17 Secrets and environment): `createAiBroker` throws for a non-loopback
 * upstream unless `remoteUpstream` (only `runAiBroker` sets it, with Google's fixed origin).
 */
import { randomBytes } from 'node:crypto';
import { constants as FS } from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import {
  AI_BUDGET_TOTAL_TEXT,
  AI_BUDGET_USER_TEXT,
  AI_DEFAULT_MODEL,
  AI_OFF_TEXT,
  AI_REFUSALS,
  aiBudgetRequestText,
  aiErrorBody,
  aiModelQuotaText,
  aiModelText,
  aiTooBigText,
  cleanAiText,
  costBoundMicroUsd,
  costMicroUsd,
  maxTokens,
  minReserveMicroUsd,
  usageFromMetadata,
  utcDay,
  type AiPrice,
  type AiRefusalCode,
  type AiTokens,
} from '../../shared/halugraphAi';
import { aiDefaultModel, aiMinReserve, aiModelsOf, aiNoBudgetCode, aiOffered, aiState, type AiOffered, type AiState } from '../aiAccess';
import { siteAi } from '../brandAgents';
import { aiKeyMatches, aiSafetyId, googleKeyProblem } from '../aiKey';
import { readIfExists, writeFileAtomic } from '../auth/files';
import { createRateLimiter } from '../auth/rateLimit';
import type { AiConfig, Clock, CloudConfig, RateLimiter } from '../contracts';
import {
  AI_CONTROL_PROTOCOL,
  AI_MAX_EVENTS,
  AI_MAX_MODEL_ROWS,
  AI_MAX_ROWS,
  AI_MAX_TEXT,
  aiSocketPath,
  controlRequestOf,
  encodeControlAnswer,
  encodeControlRefusal,
  parseControlRequest,
  type AiBlockedModel,
  type AiListening,
  type AiSyncEntry,
  type HelloAnswer,
  type OverviewModel,
  type OverviewAnswer,
  type SyncAnswer,
  type UserAnswer,
} from './protocol';
import { aiMaxOutputTokens, buildAiRequest, buildCountTokensRequest, inputBound, scanAiRequest, type AiRewriteOptions, type ScanResult } from './scan';
import { callGemini, classifyGoogleError, GeminiCallError, upstreamOriginProblem, type GeminiMethod } from './upstream';
import { openAiUsage, type AiReservation, type AiUsageStore } from './usage';
import { siteBrand } from '../siteBrand';
import { siteRefusalText } from '../../shared/siteNames';

const MIB = 1024 * 1024;

/**
 * Request bodies and buffered answers in flight in all (spec §13.17 One request, step 11; the unit's MemoryMax is 1G).
 */
export const AI_INFLIGHT_BYTES = 384 * MIB;
/** How long a stop waits for requests in flight (spec §13.17 The broker; the unit's TimeoutStopSec is 40). */
export const AI_DRAIN_MS = 30_000;
/** The longest a request may take in all (spec §13.17 Forwarding). */
export const AI_REQUEST_MAX_MS = 15 * 60_000;
/** `labels.safety_identifier` (spec §13.17 The rewrite — the owner said on): false turns it off. */
export const AI_SEND_SAFETY_ID = true;
/**
 * `"store":false` on every request (spec §13.17 The rewrite): Google does not log it, whatever the project's own setting. Google may
 * still cache parts of a session; that is another matter.
 */
export const AI_SEND_STORE_FALSE = true;

export interface AiBrokerTimeouts {
  /** Until Google's answer headers (300 s). */
  headersMs: number;
  /** Between two chunks of Google's answer (300 s). */
  chunkMs: number;
  /** A request in all (15 min). */
  totalMs: number;
  /** A client that does not read (30 s): the upstream is aborted, the request charged as reserved. */
  backpressureMs: number;
  /** The body's deadline: this + 1 s per 8 MiB (10 s). */
  bodyBaseMs: number;
  /** `drain()`'s default (30 s). */
  drainMs: number;
  /** Google's countTokens for the refinement (10 s). */
  countMs: number;
  /** The minute's refusal summaries and a reconcile pass that retries a failed bind without a sync (60 s). */
  reconcileMs: number;
}
const TIMEOUTS: AiBrokerTimeouts = {
  headersMs: 300_000,
  chunkMs: 300_000,
  totalMs: AI_REQUEST_MAX_MS,
  backpressureMs: 30_000,
  bodyBaseMs: 10_000,
  drainMs: AI_DRAIN_MS,
  countMs: 10_000,
  reconcileMs: 60_000,
};

export interface AiBrokerLimits {
  /** `AI_INFLIGHT_BYTES`. */
  inflightBytes: number;
}

export interface AiBroker {
  /** One control request line → one answer line (spec §13.1). */
  control(line: string): Promise<string>;
  /** One reconcile pass of the listeners (spec §13.17 The broker), after any pass already queued. */
  reconcile(): Promise<void>;
  /**
   * Stop: close the listeners, let requests in flight finish for up to `ms`, abort and settle the rest (spec §13.17 The
   * broker).
   */
  drain(ms?: number): Promise<void>;
  /** Drain at once (if not yet), stop the timers; closes the usage store only if the broker opened it. */
  close(): Promise<void>;
}

export interface AiBrokerOptions {
  config: CloudConfig;
  /**
   * Google's key: the credential's text, null when missing, 'malformed' when it is not a key (spec §13.17 Secrets and
   * environment).
   */
  key: string | null | 'malformed';
  /** The state folder: `attachments.json`, `safety-salt` (and the usage files when `usage` is null). */
  stateDir: string;
  /** The usage store; null → the broker opens one in `stateDir` when `config.ai` is set (and closes it). */
  usage: AiUsageStore | null;
  upstream: { origin: string; family: 4 | 6 };
  /** Only `runAiBroker` sets it: a non-loopback upstream (Google). */
  remoteUpstream?: boolean;
  clock: Clock;
  log: (line: string) => void;
  version: string;
  /** Tests. */
  timeouts?: Partial<AiBrokerTimeouts>;
  /** Tests. */
  limits?: Partial<AiBrokerLimits>;
  /** Tests: the broker's rate limiter (default its own, on `clock`). */
  limiter?: RateLimiter;
}

// ---------------------------------------------------------------------------------------------------------------
// Constants of the request path
// ---------------------------------------------------------------------------------------------------------------

const BASE_HEADERS = Object.freeze({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });

/**
 * The broker's own `request` sentences (spec §13.17 One request, steps 3, 4, 5, 7). Like every refusal text they match
 * none of OpenCode's retry or overflow patterns (broker.test.ts checks them against the fixture's copy).
 */
export const AI_BROKER_TEXTS = Object.freeze({
  host: 'halugraph AI answers requests to 127.0.0.1 or localhost only.',
  origin: 'halugraph AI does not answer browsers.',
  queryKey: 'halugraph AI takes its key in the x-goog-api-key header only.',
  contentType: 'halugraph AI takes application/json only.',
});
/** Google's JSON answer (generateContent) is buffered up to this, then passed through with its usage unknown. */
const JSON_ANSWER_MAX = 4 * MIB;
/** An SSE event larger than this stops the usage parser (`usageUnknown`). */
const SSE_EVENT_MAX = 8 * MIB;
/** What is read of Google's non-2xx answer. */
const ERROR_BODY_MAX = 64 * 1024;
const MINUTE_MS = 60_000;
const REFUSAL_LINES_PER_MINUTE = 60;
const LAST_ERROR_MS = 24 * 3_600_000;
const STREAK_MS = 3 * 60_000;
const STREAK_COUNT = 6;
const UPSTREAM_EVENT_MS = 10 * 60_000;
const HOURLY_LOG_MS = 3_600_000;
const SOCKET_PATH_MAX = 100;
const NO_AI_DIR = 'no ai/ folder (a workspace started by an older wsd, or before user halugraph-ai existed: restart it)';
const ATTACHMENTS = 'attachments.json';
const SALT = 'safety-salt';

/** Codes whose refusals are `ai-refused` audit events (spec §13.17 Audit and the journal). */
const EVENT_CODES: ReadonlySet<AiRefusalCode> = new Set<AiRefusalCode>(['key', 'request', 'route', 'model', 'too-big', 'not-allowed']);
/** Refusals that stop OpenCode at once (spec §13.17 Mapping Google's answers: `lastError`). */
const STOPPING_CODES: ReadonlySet<AiRefusalCode> = new Set<AiRefusalCode>(['budget-user', 'budget-total', 'budget-request', 'not-allowed', 'off', 'key', 'request', 'model', 'too-big', 'upstream-quota', 'upstream-refused', 'upstream-invalid']);
/** Refusals OpenCode retries: six in a row within 3 minutes stop it too. */
const RETRIED_CODES: ReadonlySet<AiRefusalCode> = new Set<AiRefusalCode>(['busy', 'upstream-rate', 'upstream-busy']);

const HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const PATH_RE = /^\/v1beta\/models\/([^/:]+):([A-Za-z]+)$/;
const JSON_TYPE_RE = /^application\/json\s*(?:;\s*charset\s*=\s*"?utf-8"?\s*)?$/i;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

type EndWhy = 'client' | 'backpressure' | 'timeout' | 'shutdown' | 'reconcile' | 'cut' | 'usage-unknown' | 'no-finish';

interface Binding {
  userId: number;
  seq: number;
  login: string;
  aiKey: string;
  budgetMicroUsd: number;
  path: string;
}
interface Listener {
  binding: Binding;
  server: http.Server;
  active: Set<Ctx>;
  closing: boolean;
}
interface Ctx {
  l: Listener;
  userId: number;
  login: string;
  seq: number;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  t0: number;
  /** Ends the request now (a reconcile, a drain): the body phase drops the connection, a forward aborts upstream. */
  kill(why: EndWhy): void;
  /** What this request holds (released in `handle`'s finally). */
  hold: { slot: boolean; body: number; received: number; total: boolean };
}
interface Room {
  requests: number;
  bodyBytes: number;
}
interface Answer {
  status: number;
  code: AiRefusalCode;
  message?: string;
  retryAfter?: number;
  close?: boolean;
  allow?: string;
}
type BodyResult = { ok: true; raw: Buffer } | { ok: false; why: 'too-big' | 'slow' | 'aborted' | 'busy' };
/** A request's raw body and its slices, dropped once written upstream. */
interface Job {
  raw: Buffer | null;
  slices: Buffer[] | null;
}

const errCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? 'failed';
const errText = (e: unknown) => cleanAiText(e instanceof Error ? e.message : String(e)).slice(0, 300);
const dollars = (micro: number) => `$${(micro / 1e6).toFixed(4)}`;

/**
 * The usage parser on the side of a stream (spec §13.17 Forwarding): SSE events split at blank lines, `data:` lines
 * joined, each event parsed; `usageMetadata` merged into the element-wise maximum; a candidate with a `finishReason`
 * marks the answer finished. An event over 8 MiB stops it (`unknown`).
 */
class StreamMeter {
  usage: AiTokens | null = null;
  finished = false;
  unknown = false;
  private line: Buffer[] = [];
  private lineBytes = 0;
  private data: string[] = [];
  private dataBytes = 0;

  push(chunk: Buffer): void {
    let start = 0;
    while (!this.unknown) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl < 0) {
        this.add(chunk.subarray(start));
        return;
      }
      this.add(chunk.subarray(start, nl));
      this.endLine();
      start = nl + 1;
    }
  }
  /** The stream ended: an event without its blank line still counts (it only informs the meter). */
  end(): void {
    if (this.unknown) return;
    if (this.lineBytes) this.endLine();
    this.dispatch();
  }
  object(v: unknown): void {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return;
    const o = v as { usageMetadata?: unknown; candidates?: unknown };
    const u = usageFromMetadata(o.usageMetadata);
    if (u) this.usage = maxTokens(this.usage, u);
    if (Array.isArray(o.candidates)) {
      for (const c of o.candidates) if (c && typeof c === 'object' && typeof (c as { finishReason?: unknown }).finishReason === 'string' && (c as { finishReason: string }).finishReason) this.finished = true;
    }
  }
  private add(b: Buffer): void {
    if (!b.length) return;
    this.line.push(b);
    this.lineBytes += b.length;
    if (this.lineBytes + this.dataBytes > SSE_EVENT_MAX) this.giveUp();
  }
  private giveUp(): void {
    this.unknown = true;
    this.line = [];
    this.data = [];
  }
  private endLine(): void {
    let s = Buffer.concat(this.line, this.lineBytes).toString('utf8');
    this.line = [];
    this.lineBytes = 0;
    if (s.endsWith('\r')) s = s.slice(0, -1);
    if (s === '') return this.dispatch();
    if (s.startsWith('data:')) {
      const v = s.charCodeAt(5) === 0x20 ? s.slice(6) : s.slice(5);
      this.data.push(v);
      this.dataBytes += v.length;
    }
  }
  private dispatch(): void {
    if (!this.data.length) return;
    const text = this.data.join('\n');
    this.data = [];
    this.dataBytes = 0;
    try {
      this.object(JSON.parse(text));
    } catch {
      // not JSON: nothing to meter
    }
  }
}

/** The cheapest offered model by output price, if it is cheaper than `asked` and `fits`; else null. */
function cheaperModel(offered: readonly AiOffered[], asked: AiOffered, fits: (p: AiPrice) => boolean): string | null {
  const best = offered.reduce((a, b) => (b.price.outputPico < a.price.outputPico ? b : a));
  return best.price.outputPico < asked.price.outputPico && fits(best.price) ? best.config.model : null;
}

/** Read a request body of at most `cap` bytes within `ms`. */
function readBody(req: http.IncomingMessage, length: number | null, cap: number, ms: number, take: (n: number) => boolean): Promise<BodyResult> {
  return new Promise<BodyResult>((resolve) => {
    // chunks as they arrive (`take` counts each into the global bytes in flight first: memory follows what was sent,
    // never what was promised), joined once at the end
    const parts: Buffer[] = [];
    let n = 0;
    let done = false;
    const finish = (r: BodyResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('close', onClose);
      if (!r.ok) req.pause();
      resolve(r);
    };
    const onData = (c: Buffer) => {
      if (n + c.length > cap || (length !== null && n + c.length > length)) return finish({ ok: false, why: 'too-big' });
      if (!take(c.length)) return finish({ ok: false, why: 'busy' });
      parts.push(c);
      n += c.length;
    };
    const onEnd = () => finish({ ok: true, raw: Buffer.concat(parts, n) });
    const onClose = () => finish({ ok: false, why: 'aborted' });
    const timer = setTimeout(() => finish({ ok: false, why: 'slow' }), Math.max(0, ms));
    timer.unref?.();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', onClose);
  });
}

/** Read at most `max` bytes of an answer (the rest is dropped), within `ms` between chunks. */
function readSome(res: http.IncomingMessage, max: number, ms: number): Promise<string> {
  return new Promise<string>((resolve) => {
    const parts: Buffer[] = [];
    let n = 0;
    let done = false;
    let timer: NodeJS.Timeout;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(Buffer.concat(parts).toString('utf8'));
      res.destroy();
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(finish, ms);
      timer.unref?.();
    };
    arm();
    res.on('data', (c: Buffer) => {
      arm();
      const take = Math.min(c.length, max - n);
      if (take > 0) parts.push(c.subarray(0, take));
      n += take;
      if (n >= max) finish();
    });
    res.on('end', finish);
    res.on('close', finish);
  });
}

/** `safety-salt`: 32 random bytes made once (0600), read back on every start (spec §13.17 The rewrite). */
async function loadSalt(stateDir: string, log: (l: string) => void): Promise<Buffer> {
  const file = path.join(stateDir, SALT);
  const have = await readIfExists(file);
  if (have && have.length >= 16) return have;
  if (have) log(`ai: ${SALT} is too short; a new one is made`);
  const salt = randomBytes(32);
  if (have) {
    await writeFileAtomic(file, salt, { mode: 0o600 });
    return salt;
  }
  try {
    const fh = await fsp.open(file, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
    try {
      await fh.writeFile(salt);
      await fh.chmod(0o600);
      await fh.sync();
    } finally {
      await fh.close();
    }
    return salt;
  } catch (e) {
    if (errCode(e) !== 'EEXIST') throw e;
    return (await readIfExists(file)) ?? salt;
  }
}

/** The desired state saved by the last sync, checked like a sync; a damaged file → nothing (logged). */
async function loadAttachments(stateDir: string, log: (l: string) => void): Promise<AiSyncEntry[]> {
  let raw: Buffer | null;
  try {
    raw = await readIfExists(path.join(stateDir, ATTACHMENTS));
  } catch (e) {
    log(`ai: cannot read ${ATTACHMENTS} (${errCode(e)}); waiting for the gateway's sync`);
    return [];
  }
  if (!raw) return [];
  try {
    const v = JSON.parse(raw.toString('utf8')) as { schema?: unknown; workspaces?: unknown };
    if (v.schema !== 1) throw new Error('unknown schema');
    const r = controlRequestOf({ verb: 'sync', workspaces: v.workspaces });
    if (!r.ok || r.request.verb !== 'sync') throw new Error(r.ok ? 'not a sync' : r.error);
    return r.request.workspaces;
  } catch (e) {
    log(`ai: ${ATTACHMENTS} is damaged (${errText(e)}); waiting for the gateway's sync`);
    return [];
  }
}

/**
 * Google's key as the state sees it (spec §13.17 Secrets and environment): missing, malformed (aiKey.ts
 * `googleKeyProblem`: empty, a control character, > 512 bytes; or not trimmed — the loader trims, and the key goes into
 * a header as given) or ok.
 */
function keyState(key: string | null): 'ok' | 'missing' | 'malformed' {
  if (key === null) return 'missing';
  if (key === 'malformed' || key !== key.trim() || googleKeyProblem(key) !== null) return 'malformed';
  return 'ok';
}

export async function createAiBroker(o: AiBrokerOptions): Promise<AiBroker> {
  const problem = upstreamOriginProblem(o.upstream.origin, o.remoteUpstream);
  if (problem) throw new Error(`createAiBroker: ${problem}`);
  const { config, clock, log } = o;
  const ai: AiConfig | null = siteAi(config);
  const { names } = siteBrand(config);
  const configured = ai ? aiModelsOf(ai).map((m) => m.model) : [AI_DEFAULT_MODEL];
  const maxRequestBytes = ai?.maxRequestBytes ?? 50 * MIB;
  const t: AiBrokerTimeouts = { ...TIMEOUTS, ...(o.timeouts ?? {}) };
  const inflightLimit = o.limits?.inflightBytes ?? AI_INFLIGHT_BYTES;
  const kState = keyState(o.key);
  const googleKey = kState === 'ok' ? (o.key as string) : null;
  const version = cleanAiText(o.version).slice(0, 64) || 'unknown';
  const limiter = o.limiter ?? createRateLimiter(clock);
  const maxSockets = (ai?.concurrencyTotal ?? 12) + 2;
  const agent: http.Agent = o.upstream.origin.startsWith('https:') ? new https.Agent({ keepAlive: true, maxSockets }) : new http.Agent({ keepAlive: true, maxSockets });

  await fsp.mkdir(o.stateDir, { recursive: true, mode: 0o700 });
  const salt = await loadSalt(o.stateDir, log);
  let usage: AiUsageStore | null = o.usage;
  let ownUsage = false;
  let storeProblem = 'the usage store is not open';
  if (!usage && ai) {
    try {
      usage = await openAiUsage({ dir: o.stateDir, clock, log, totalBudget: () => ai.totalBudgetMicroUsd });
      ownUsage = true;
    } catch (e) {
      storeProblem = `the usage store cannot be opened (${errCode(e)})`;
      log(`ai: ${storeProblem}: ${errText(e)}`);
    }
  }

  let closed = false;
  let draining = false;
  let drainDone: Promise<void> | null = null;

  // -----------------------------------------------------------------------------------------------------------
  // State
  // -----------------------------------------------------------------------------------------------------------

  const day = () => utcDay(clock.now());
  const defaultModel = () => (ai ? aiDefaultModel(ai, day()) : AI_DEFAULT_MODEL);
  const offeredNames = () => (ai ? aiOffered(ai, day()).map((m) => m.config.model) : []);
  const iso = (ms = clock.now()) => new Date(ms).toISOString();
  function state(): AiState {
    const s = usage ? usage.state() : storeProblem;
    const store = s === 'ok' ? 'ok' : cleanAiText(String(s)).slice(0, AI_MAX_TEXT) || 'the usage store is not ok';
    return aiState({ config: ai, unlisted: ai === null && !!config.ai, key: kState, store, day: day() });
  }

  // -----------------------------------------------------------------------------------------------------------
  // The journal and the audit events of refusals (spec §13.17 Audit and the journal)
  // -----------------------------------------------------------------------------------------------------------

  interface Win {
    minute: number;
    login: string;
    seq: number;
    logged: boolean;
    more: Map<string, number>;
    evFirst: boolean;
    evMore: Map<string, number>;
  }
  const wins = new Map<number, Win>();
  let lineMinute = -1;
  let lines = 0;
  let leftOut = 0;

  const queueEvent = (type: 'ai-refused' | 'ai-upstream-failed', userId: number | null, reason: string) => {
    if (!usage) return;
    try {
      usage.queueEvent({ at: iso(), type, userId, reason: cleanAiText(reason).slice(0, AI_MAX_TEXT) });
    } catch (e) {
      log(`ai: cannot queue an event (${errText(e)})`);
    }
  };
  /** One more refusal line this minute, or false (counted, summarized at the minute's end). */
  const lineAllowed = (): boolean => {
    if (lines >= REFUSAL_LINES_PER_MINUTE) {
      leftOut++;
      return false;
    }
    lines++;
    return true;
  };
  const counts = (m: Map<string, number>) => [...m].map(([c, k]) => `${c}×${k}`).join(', ');
  const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);

  /** Close the minutes that ended: the summaries, the left-out count, the aggregated events. */
  function flushRefusals(now: number): void {
    const minute = Math.floor(now / MINUTE_MS);
    if (minute !== lineMinute) {
      if (leftOut > 0) log(`ai: ${leftOut} refusal line(s) left out in the last minute (at most ${REFUSAL_LINES_PER_MINUTE} a minute)`);
      lineMinute = minute;
      lines = 0;
      leftOut = 0;
    }
    for (const [userId, w] of wins) {
      if (w.minute >= minute) continue;
      wins.delete(userId);
      if (w.more.size && lineAllowed()) log(`ai: ${w.login} #${w.seq} refused ${sum(w.more)} more in the last minute (${counts(w.more)})`);
      if (w.evMore.size) queueEvent('ai-refused', userId, `aggregated: ${sum(w.evMore)} refusal(s) in the minute from ${iso(w.minute * MINUTE_MS)} (${counts(w.evMore)})`);
    }
  }

  const lastErrors = new Map<number, { code: AiRefusalCode; text: string; at: number }>();
  const streaks = new Map<number, { count: number; first: number }>();

  function recordRefusal(ctx: Pick<Ctx, 'userId' | 'login' | 'seq'>, a: Answer, text: string): void {
    const now = clock.now();
    flushRefusals(now);
    let w = wins.get(ctx.userId);
    if (!w) wins.set(ctx.userId, (w = { minute: Math.floor(now / MINUTE_MS), login: ctx.login, seq: ctx.seq, logged: false, more: new Map(), evFirst: false, evMore: new Map() }));
    if (!w.logged && lineAllowed()) {
      w.logged = true;
      log(`ai: ${ctx.login} #${ctx.seq} refused ${a.code} (${a.status})`);
    } else {
      w.logged = true;
      w.more.set(a.code, (w.more.get(a.code) ?? 0) + 1);
    }
    if (EVENT_CODES.has(a.code)) {
      if (!w.evFirst) {
        w.evFirst = true;
        queueEvent('ai-refused', ctx.userId, a.code);
      } else w.evMore.set(a.code, (w.evMore.get(a.code) ?? 0) + 1);
    }
    if (STOPPING_CODES.has(a.code)) {
      lastErrors.set(ctx.userId, { code: a.code, text: text.slice(0, AI_MAX_TEXT), at: now });
      streaks.delete(ctx.userId);
    } else if (RETRIED_CODES.has(a.code)) {
      let s = streaks.get(ctx.userId);
      if (!s || now - s.first > STREAK_MS) streaks.set(ctx.userId, (s = { count: 0, first: now }));
      s.count++;
      if (s.count >= STREAK_COUNT) lastErrors.set(ctx.userId, { code: a.code, text: text.slice(0, AI_MAX_TEXT), at: now });
    }
  }

  // -----------------------------------------------------------------------------------------------------------
  // Answers
  // -----------------------------------------------------------------------------------------------------------

  /** *(brands, spec §13.18)* The answer's text; what Google says about a request (`upstream-invalid`) is not ours to change. */
  const inSiteWords = (a: Answer): string => siteRefusalText(a.code === 'upstream-invalid' && a.message !== undefined ? null : names, a.code, a.message);

  function sendError(res: http.ServerResponse, a: Answer): void {
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    const body = aiErrorBody(a.code, inSiteWords(a), a.status !== AI_REFUSALS[a.code].http ? a.status : undefined);
    const headers: http.OutgoingHttpHeaders = { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...BASE_HEADERS };
    if (a.retryAfter !== undefined) headers['retry-after'] = String(a.retryAfter);
    if (a.allow) headers.allow = a.allow;
    if (a.close) headers.connection = 'close';
    res.writeHead(a.status, headers);
    res.end(body);
  }
  /** Answer a refusal; `recorded` is the user's `lastError` text when it is not the answer's (Google's own). */
  function refuse(ctx: Ctx, a: Answer, recorded?: string): void {
    const text = (recorded !== undefined && cleanAiText(recorded)) || inSiteWords(a);
    recordRefusal(ctx, a, text);
    sendError(ctx.res, a);
  }
  const busy = (retryAfter = 5, close = false): Answer => ({ status: 503, code: 'busy', retryAfter, close });

  // -----------------------------------------------------------------------------------------------------------
  // Room (spec §13.17 One request, steps 11, 15)
  // -----------------------------------------------------------------------------------------------------------

  const rooms = new Map<number, Room>();
  let totalSlots = 0;
  let inflightBytes = 0;
  const roomOf = (userId: number): Room => {
    let r = rooms.get(userId);
    if (!r) rooms.set(userId, (r = { requests: 0, bodyBytes: 0 }));
    return r;
  };
  /** Give back `n` of the body bytes the request promised (the user's count). */
  function releaseBody(ctx: Ctx, n = ctx.hold.body): void {
    const take = Math.min(n, ctx.hold.body);
    if (take <= 0) return;
    ctx.hold.body -= take;
    roomOf(ctx.userId).bodyBytes -= take;
  }
  /** Count `n` more received body bytes into the global bytes in flight; false when they do not fit. */
  function takeReceived(ctx: Ctx, n: number): boolean {
    if (inflightBytes + n > inflightLimit) return false;
    inflightBytes += n;
    ctx.hold.received += n;
    return true;
  }
  /** Give back the request's received body bytes (the global count). */
  function releaseReceived(ctx: Ctx): void {
    inflightBytes -= ctx.hold.received;
    ctx.hold.received = 0;
  }
  function releaseAll(ctx: Ctx): void {
    releaseBody(ctx);
    releaseReceived(ctx);
    const r = roomOf(ctx.userId);
    if (ctx.hold.slot) {
      ctx.hold.slot = false;
      r.requests--;
    }
    if (ctx.hold.total) {
      ctx.hold.total = false;
      totalSlots--;
    }
    if (r.requests === 0 && r.bodyBytes === 0) rooms.delete(ctx.userId);
  }

  // -----------------------------------------------------------------------------------------------------------
  // Upstream notices (spec §13.17 Mapping Google's answers) and the self-check (The bound and admission)
  // -----------------------------------------------------------------------------------------------------------

  let upstreamProblem: { at: string; text: string } | null = null;
  let lastUpstreamEvent = -Infinity;
  let lastBelowLog = -Infinity;
  let lastNoInputLog = -Infinity;
  function upstreamNotice(notice: string, status: number, googleStatus: string | undefined): void {
    const now = clock.now();
    upstreamProblem = { at: iso(now), text: cleanAiText(notice).slice(0, AI_MAX_TEXT) };
    log(`ai: Google: ${upstreamProblem.text}`);
    if (now - lastUpstreamEvent >= UPSTREAM_EVENT_MS) {
      lastUpstreamEvent = now;
      queueEvent('ai-upstream-failed', null, `${status}${googleStatus ? ` ${googleStatus}` : ''}`);
    }
  }

  // -----------------------------------------------------------------------------------------------------------
  // One request (spec §13.17)
  // -----------------------------------------------------------------------------------------------------------

  let activeCount = 0;
  const idleWaiters = new Set<() => void>();
  const whenIdle = (ms: number) =>
    new Promise<void>((resolve) => {
      if (activeCount === 0) return resolve();
      const done = () => {
        clearTimeout(timer);
        idleWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      idleWaiters.add(done);
    });

  async function handle(l: Listener, req: http.IncomingMessage, res: http.ServerResponse, expectContinue: boolean): Promise<void> {
    const b = l.binding;
    const ctx: Ctx = {
      l,
      userId: b.userId,
      login: b.login,
      seq: b.seq,
      req,
      res,
      t0: performance.now(),
      kill: () => {
        req.destroy();
        res.destroy();
      },
      hold: { slot: false, body: 0, received: 0, total: false },
    };
    l.active.add(ctx);
    activeCount++;
    try {
      await steps(ctx, expectContinue);
    } catch (e) {
      log(`ai: ${ctx.login} #${ctx.seq} internal error: ${errText(e)}`);
      if (!res.headersSent && !res.destroyed) sendError(res, busy(5, true));
      else res.destroy();
    } finally {
      releaseAll(ctx);
      l.active.delete(ctx);
      activeCount--;
      if (activeCount === 0) for (const w of [...idleWaiters]) w();
    }
  }

  async function steps(ctx: Ctx, expectContinue: boolean): Promise<void> {
    const { req, res } = ctx;
    const b = ctx.l.binding;
    const key = String(ctx.userId);
    if (draining || closed || ctx.l.closing) return refuse(ctx, busy(5, true));

    // 1. rate first, so a flood costs nothing
    const rate = limiter.take('ai', key);
    if (!rate.ok) return refuse(ctx, busy(Math.min(30, rate.retryAfterSec), true));
    // 2. the method
    if (req.method !== 'POST') return refuse(ctx, { status: 405, code: 'route', allow: 'POST', close: true });
    // 3. the Host: a page elsewhere (DNS rebinding) names its own host
    if (!HOST_RE.test(req.headers.host ?? '')) return refuse(ctx, { status: 400, code: 'request', message: AI_BROKER_TEXTS.host, close: true });
    // 4. no browser
    if (req.headers.origin !== undefined) return refuse(ctx, { status: 400, code: 'request', message: AI_BROKER_TEXTS.origin, close: true });
    // 5. the path, raw (never normalised)
    const url = req.url ?? '';
    const q = url.indexOf('?');
    const query = q >= 0 ? url.slice(q + 1) : null;
    if (query !== null && /key=/i.test(query)) return refuse(ctx, { status: 400, code: 'request', message: AI_BROKER_TEXTS.queryKey, close: true });
    const m = PATH_RE.exec(q >= 0 ? url.slice(0, q) : url);
    const rpc = m?.[2];
    if (!m || (rpc !== 'streamGenerateContent' && rpc !== 'generateContent')) return refuse(ctx, { status: 404, code: 'route', close: true });
    const model = m[1];
    const noModel = (): Answer => {
      const names = offeredNames();
      return { status: 404, code: 'model', message: aiModelText(names.length > 0 ? names : configured), close: true };
    };
    if (!configured.includes(model)) return refuse(ctx, noModel());
    if (rpc === 'streamGenerateContent' ? query !== 'alt=sse' : query !== null) return refuse(ctx, { status: 404, code: 'route', close: true });
    // 6. the workspace's key
    const given = req.headers['x-goog-api-key'];
    if (typeof given !== 'string' || !aiKeyMatches(b.aiKey, given)) return refuse(ctx, { status: 403, code: 'key', close: true });
    // 7. JSON only
    if (!JSON_TYPE_RE.test(req.headers['content-type'] ?? '')) return refuse(ctx, { status: 400, code: 'request', message: AI_BROKER_TEXTS.contentType, close: true });
    // 8. the size
    const cl = req.headers['content-length'];
    const length = cl === undefined ? null : Number(cl);
    if (length !== null && !(Number.isSafeInteger(length) && length >= 0)) return refuse(ctx, { status: 400, code: 'request', close: true });
    if (length !== null && length > maxRequestBytes) return refuse(ctx, { status: 413, code: 'too-big', message: aiTooBigText(maxRequestBytes), close: true });
    // 9. on, and a budget for this user
    const offer = (): { ok: true; offered: AiOffered[]; asked: AiOffered; minReserve: number } | { ok: false; answer: Answer } => {
      const st = state();
      if (!st.on || !ai || !usage) return { ok: false, answer: { status: 403, code: 'off', close: true } };
      const asked = st.offered.find((x) => x.config.model === model);
      if (!asked) return { ok: false, answer: noModel() }; // no price today
      return { ok: true, offered: st.offered, asked, minReserve: aiMinReserve(st.offered, ai.maxOutputTokens) };
    };
    const first = offer();
    if (!first.ok) return refuse(ctx, first.answer);
    if (!ai || !usage) return; // never: `offer` says off
    let today = first;
    if (b.budgetMicroUsd <= 0) return refuse(ctx, { status: 403, code: aiNoBudgetCode(ai, 0) ?? 'not-allowed', close: true });
    // 10. the quick budget: settled use only (in-flight reservations are step 16's busy)
    if (usage.userToday(ctx.userId).usedMicroUsd + today.minReserve > b.budgetMicroUsd) return refuse(ctx, { status: 403, code: 'budget-user', message: AI_BUDGET_USER_TEXT, close: true });
    if (usage.totalToday().usedMicroUsd + today.minReserve > ai.totalBudgetMicroUsd) return refuse(ctx, { status: 403, code: 'budget-total', message: AI_BUDGET_TOTAL_TEXT, close: true });
    // 11. room before the body
    const expected = length ?? maxRequestBytes;
    const room = roomOf(ctx.userId);
    if (room.requests >= ai.concurrencyPerUser || room.bodyBytes + expected > maxRequestBytes || inflightBytes >= inflightLimit) return refuse(ctx, busy(5, true));
    const bytes = limiter.take('ai-bytes', key, expected / MIB);
    if (!bytes.ok) return refuse(ctx, busy(Math.min(30, bytes.retryAfterSec), true));
    room.requests++;
    ctx.hold.slot = true;
    room.bodyBytes += expected;
    ctx.hold.body = expected;

    // 12. the body
    if (expectContinue) res.writeContinue();
    const deadline = t.bodyBaseMs + (expected * 1000) / (8 * MIB) - (performance.now() - ctx.t0);
    let got: BodyResult | null = await readBody(req, length, maxRequestBytes, deadline, (n) => takeReceived(ctx, n));
    if (!got.ok) {
      if (got.why === 'too-big') return refuse(ctx, { status: 413, code: 'too-big', message: aiTooBigText(maxRequestBytes), close: true });
      if (got.why === 'slow') return refuse(ctx, { status: 408, code: 'busy', close: true });
      if (got.why === 'busy') return refuse(ctx, busy(5, true));
      return; // the client went away
    }
    // the raw body and its slices live in `job` only, so they can go once written upstream
    const job: Job = { raw: got.raw, slices: null };
    got = null;
    releaseBody(ctx, expected - job.raw!.length);

    // 13. the scan
    const scan = scanAiRequest(job.raw!);
    if (!scan.ok) return refuse(ctx, { status: 400, code: 'request', message: scan.message });
    // 14. the rewrite
    const rewrite: AiRewriteOptions = { maxOutputTokens: ai.maxOutputTokens, thinking: today.asked.config.thinking, ...(AI_SEND_SAFETY_ID ? { safetyId: aiSafetyId(salt, ctx.userId) } : {}), ...(AI_SEND_STORE_FALSE ? { store: false } : {}) };
    job.slices = buildAiRequest(job.raw!, scan, rewrite);
    // 15. the total slot, only now
    if (totalSlots >= ai.concurrencyTotal) return refuse(ctx, busy(5));
    totalSlots++;
    ctx.hold.total = true;

    // 16. the bound and admission (spec §13.17)
    const maxOut = aiMaxOutputTokens(scan, ai.maxOutputTokens);
    const bound = inputBound(scan, { contextTokens: ai.contextTokens });
    let input = bound;
    let counted = false;
    // the store charges the day it is now: 00:00 UTC may have passed since step 9 (the body, Google's count), and with it a price
    const reserve = () => {
      const now = offer();
      if (!now.ok) return { ok: false as const, code: 'refused' as const, answer: now.answer };
      today = now;
      return usage!.tryReserve(ctx.userId, costBoundMicroUsd(input, maxOut, now.asked.price), input, b.budgetMicroUsd, ai.totalBudgetMicroUsd, now.minReserve, model);
    };
    let r = reserve();
    if (!r.ok && r.code !== 'refused' && r.code !== 'budget-user' && limiter.take('ai-count', key).ok) {
      const n = await countTokens(job.raw!, scan, rewrite, ctx, model);
      if (res.destroyed || closed) return;
      if (n !== null) {
        input = Math.min(bound, Math.ceil((n * 102) / 100) + 256);
        counted = true;
        r = reserve();
      }
    }
    if (!r.ok) {
      if (r.code === 'refused') return refuse(ctx, r.answer);
      if (r.code === 'busy') return refuse(ctx, busy(5));
      if (r.code !== 'budget-request') return refuse(ctx, { status: 403, code: r.code, message: r.code === 'budget-user' ? AI_BUDGET_USER_TEXT : AI_BUDGET_TOTAL_TEXT });
      const cheaper = cheaperModel(today.offered, today.asked, (p) => {
        const c = costBoundMicroUsd(input, maxOut, p);
        return usage!.userToday(ctx.userId).usedMicroUsd + c <= b.budgetMicroUsd && usage!.totalToday().usedMicroUsd + c <= ai.totalBudgetMicroUsd;
      });
      return refuse(ctx, { status: 403, code: r.code, message: aiBudgetRequestText(r.of, cheaper === null ? undefined : { model, cheaper }) });
    }
    const reservation = r.reservation;
    // 17. durable before forwarding
    try {
      await usage.durable(reservation);
    } catch (e) {
      usage.release(reservation);
      const code = (e as { code?: unknown }).code;
      if (code === 'off') return refuse(ctx, { status: 403, code: 'off' });
      return refuse(ctx, busy(5));
    }
    if (res.destroyed || closed) {
      usage.release(reservation);
      return;
    }
    // 18–19. forward, settle, the journal line
    await forward(ctx, job, { model, several: today.offered.length > 1, rpc, scan, reservation, price: today.asked.price, maxOut, counted });
  }

  /** Google's count for the refinement (spec §13.17 The bound and admission), or null. Never charged. */
  async function countTokens(raw: Buffer, scan: ScanResult, rewrite: AiRewriteOptions, ctx: Ctx, model: string): Promise<number | null> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), t.countMs);
    const onClose = () => ac.abort();
    ctx.res.on('close', onClose);
    try {
      const res = await callGemini({
        origin: o.upstream.origin,
        family: o.upstream.family,
        key: googleKey ?? '',
        model,
        method: 'countTokens',
        body: buildCountTokensRequest(raw, scan, { ...rewrite, model }),
        signal: ac.signal,
        headersMs: t.countMs,
        agent,
        version,
      });
      const text = await readSome(res, ERROR_BODY_MAX, t.countMs);
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) > 299) return null;
      const n = (JSON.parse(text) as { totalTokens?: unknown }).totalTokens;
      return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      ctx.res.off('close', onClose);
    }
  }

  interface Flight {
    model: string;
    /** Several models were offered: Google's daily quota is then the model's, not the site's. */
    several: boolean;
    rpc: GeminiMethod;
    scan: ScanResult;
    reservation: AiReservation;
    price: AiPrice;
    maxOut: number;
    counted: boolean;
  }

  async function forward(ctx: Ctx, job: Job, f: Flight): Promise<void> {
    const { res } = ctx;
    const ac = new AbortController();
    let why: EndWhy | null = null;
    const kill = (w: EndWhy) => {
      if (!why) why = w;
      ac.abort();
    };
    ctx.kill = kill;
    const total = setTimeout(() => kill('timeout'), t.totalMs);
    total.unref?.();
    const onClientClose = () => {
      if (!res.writableFinished) kill('client');
    };
    res.on('close', onClientClose);
    let sent = false;
    let status = 0;
    let code: AiRefusalCode | null = null;
    let charge = 0;
    let tokens: AiTokens | null = null;
    let asReserved = false;
    const meter = new StreamMeter();

    try {
      let up: http.IncomingMessage;
      try {
        up = await callGemini({
          origin: o.upstream.origin,
          family: o.upstream.family,
          key: googleKey ?? '',
          model: f.model,
          method: f.rpc,
          body: job.slices ?? [],
          signal: ac.signal,
          headersMs: t.headersMs,
          agent,
          version,
          onSent: () => {
            sent = true;
            // the raw buffer is written: its bytes are no longer in flight
            job.slices = null;
            job.raw = null;
            releaseBody(ctx);
            releaseReceived(ctx);
          },
        });
      } catch (e) {
        const wasSent = e instanceof GeminiCallError ? e.sent : sent;
        if (wasSent) {
          asReserved = true;
          charge = f.reservation.microUsd;
        }
        if (!why || why === 'timeout') {
          code = 'upstream-busy';
          status = AI_REFUSALS['upstream-busy'].http;
          refuse(ctx, { status, code });
        }
        return;
      }

      status = up.statusCode ?? 0;
      if (status < 200 || status > 299) {
        const text = await readSome(up, ERROR_BODY_MAX, t.chunkMs);
        const c = classifyGoogleError(status, text);
        if (c.notice) upstreamNotice(configured.length > 1 ? `${c.notice} for ${f.model}` : c.notice, status, c.googleStatus);
        const message = c.code === 'upstream-quota' && f.several ? aiModelQuotaText(f.model) : c.message;
        code = c.code;
        if (!why) {
          status = AI_REFUSALS[c.code].http;
          // a Google text OpenCode would retry or compact on is answered with the fixed one; the user's
          // lastError keeps Google's (cleaned) — never the journal
          refuse(ctx, { status, code: c.code, ...(message ? { message } : {}), ...(c.code === 'upstream-rate' ? { retryAfter: c.retryAfterSec ?? 10 } : {}) }, c.googleMessage);
        }
        return;
      }

      // 2xx: Google's content type, our headers, nothing else of Google's
      const sse = f.rpc === 'streamGenerateContent';
      const type = typeof up.headers['content-type'] === 'string' ? up.headers['content-type'] : sse ? 'text/event-stream' : 'application/json';
      const ended = await relay(ctx, up, sse, type, meter, kill, () => why);
      tokens = meter.usage;
      if (ended === 'ended' && meter.finished && !meter.unknown) {
        // finished normally: its usage, or the whole reservation when Google sent none, or one without input tokens (never true)
        const metered = tokens !== null && tokens.prompt > 0;
        charge = tokens && metered ? costMicroUsd(tokens, f.price) : f.reservation.microUsd;
        if (!metered && clock.now() - lastNoInputLog >= HOURLY_LOG_MS) {
          lastNoInputLog = clock.now();
          log(`ai: no input tokens in Google's usage for ${f.model}: charged the whole reservation (${ctx.login} #${ctx.seq}) — report it`);
        }
      } else {
        // any other end after the body was sent (spec §13.17 Metering): the input + the whole output allowance
        if (!why) why = ended !== 'ended' ? ended : meter.unknown ? 'usage-unknown' : 'no-finish';
        asReserved = true;
        charge = tokens && tokens.prompt > 0 ? costMicroUsd({ ...tokens, candidates: Math.max(f.maxOut, tokens.candidates + tokens.thoughts), thoughts: 0 }, f.price) : f.reservation.microUsd;
        // the upstream broke after 200: the client must not take a cut answer for a whole one
        if (ended !== 'ended' && !res.destroyed) res.destroy();
      }
    } finally {
      clearTimeout(total);
      res.off('close', onClientClose);
      releaseBody(ctx);
      settle(ctx, f, { charge, tokens, asReserved, status, code, why });
    }
  }

  /** Pass Google's 2xx answer to the client; resolves how it ended. */
  function relay(ctx: Ctx, up: http.IncomingMessage, sse: boolean, type: string, meter: StreamMeter, kill: (w: EndWhy) => void, why: () => EndWhy | null): Promise<'ended' | EndWhy> {
    const { res } = ctx;
    return new Promise<'ended' | EndWhy>((resolve) => {
      let done = false;
      let chunkTimer: NodeJS.Timeout | undefined;
      let bpTimer: NodeJS.Timeout | undefined;
      let buffered: Buffer[] | null = sse ? null : [];
      let bufferedBytes = 0;
      const finish = (r: 'ended' | EndWhy) => {
        if (done) return;
        done = true;
        clearTimeout(chunkTimer);
        clearTimeout(bpTimer);
        inflightBytes -= bufferedBytes;
        bufferedBytes = 0;
        resolve(r);
      };
      const arm = () => {
        clearTimeout(chunkTimer);
        chunkTimer = setTimeout(() => kill('timeout'), t.chunkMs);
        chunkTimer.unref?.();
      };
      const head = (length?: number) => {
        if (res.headersSent) return;
        res.writeHead(200, { 'content-type': type, ...BASE_HEADERS, ...(length !== undefined ? { 'content-length': length } : {}) });
      };
      const write = (c: Buffer) => {
        if (res.destroyed) return;
        if (!res.write(c)) {
          up.pause();
          if (!bpTimer) {
            bpTimer = setTimeout(() => kill('backpressure'), t.backpressureMs);
            bpTimer.unref?.();
          }
        }
      };
      res.on('drain', () => {
        clearTimeout(bpTimer);
        bpTimer = undefined;
        if (!done) up.resume();
      });
      if (sse) head();
      arm();
      up.on('data', (c: Buffer) => {
        arm();
        if (sse) {
          meter.push(c);
          write(c);
          return;
        }
        if (buffered) {
          buffered.push(c);
          bufferedBytes += c.length;
          inflightBytes += c.length;
          if (bufferedBytes <= JSON_ANSWER_MAX) return;
          // too large to hold: passed through, its usage unknown
          meter.unknown = true;
          head();
          const all = buffered;
          buffered = null;
          inflightBytes -= bufferedBytes;
          bufferedBytes = 0;
          for (const x of all) write(x);
          return;
        }
        write(c);
      });
      up.on('end', () => {
        if (sse) meter.end();
        if (buffered) {
          const all = Buffer.concat(buffered, bufferedBytes);
          try {
            meter.object(JSON.parse(all.toString('utf8')));
          } catch {
            meter.unknown = true;
          }
          head(all.length);
          res.end(all);
        } else res.end();
        finish('ended');
      });
      up.on('close', () => {
        if (!up.complete) finish(why() ?? 'cut');
      });
    });
  }

  function settle(ctx: Ctx, f: Flight, s: { charge: number; tokens: AiTokens | null; asReserved: boolean; status: number; code: AiRefusalCode | null; why: EndWhy | null }): void {
    if (!usage) return;
    const below = !!s.tokens && s.tokens.prompt > f.reservation.inputTokens;
    try {
      usage.settle(f.reservation, s.charge, s.tokens, { ...(s.asReserved ? { chargedAsReserved: true } : {}), ...(below ? { belowActual: true } : {}) });
    } catch (e) {
      log(`ai: cannot settle a request of ${ctx.login} #${ctx.seq} (${errText(e)})`);
    }
    if (below) {
      const now = clock.now();
      if (now - lastBelowLog >= HOURLY_LOG_MS) {
        lastBelowLog = now;
        log(`ai: Google billed more input than halugraph AI's bound: ${s.tokens!.prompt} > ${f.reservation.inputTokens} tokens (${ctx.login} #${ctx.seq}) — report it`);
      }
    }
    if (s.status >= 200 && s.status <= 299 && !s.asReserved) streaks.delete(ctx.userId);
    // ai: <login> #<n> <model> <method> → <status>[ <code>] in=… cached=… out=… $<cost> (reserved $<r>[, counted]) <ms> ms[ charged-as-reserved][ dropped: …]
    const u = s.tokens;
    const dropped = f.scan.dropped.filter((n) => NAME_RE.test(n)).slice(0, 10);
    const tag = s.code ?? (s.why === 'client' ? 'client-closed' : s.why);
    log(
      `ai: ${ctx.login} #${ctx.seq} ${f.model} ${f.rpc} → ${s.status || '-'}${tag ? ` ${tag}` : ''} in=${u?.prompt ?? 0} cached=${u?.cached ?? 0} out=${u ? u.candidates + u.thoughts : 0} ${dollars(s.charge)} (reserved ${dollars(f.reservation.microUsd)}${f.counted ? ', counted' : ''}) ${Math.round(performance.now() - ctx.t0)} ms${s.asReserved ? ' charged-as-reserved' : ''}${dropped.length ? ` dropped: ${dropped.join(',')}` : ''}`,
    );
  }

  // -----------------------------------------------------------------------------------------------------------
  // The listeners (spec §13.17 The broker)
  // -----------------------------------------------------------------------------------------------------------

  let desired: AiSyncEntry[] = await loadAttachments(o.stateDir, log);
  let savedDesired = JSON.stringify(desired);
  const listeners = new Map<string, Listener>();
  let listenState = new Map<number, AiListening>();
  const whyLogged = new Set<string>();
  let chain: Promise<void> = Promise.resolve();

  function makeServer(l: Listener): http.Server {
    const server = http.createServer({ maxHeaderSize: 16_384, headersTimeout: 10_000, requestTimeout: 0, keepAliveTimeout: 30_000 });
    server.maxConnections = 32;
    server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => void handle(l, req, res, false));
    server.on('checkContinue', (req: http.IncomingMessage, res: http.ServerResponse) => void handle(l, req, res, true));
    server.on('upgrade', (_req: http.IncomingMessage, socket: net.Socket) => socket.destroy());
    server.on('error', (e) => log(`ai: listener of ${l.binding.login} #${l.binding.seq}: ${errText(e)}`));
    return server;
  }

  function logWhy(p: string, e: AiSyncEntry, why: string): void {
    const k = `${p}\0${why}`;
    if (whyLogged.has(k)) return;
    whyLogged.add(k);
    log(`ai: not listening for ${e.login} #${e.seq} at ${p}: ${why}`);
  }

  /** Why the path cannot be bound now, or null after a stale socket was unlinked (lstat only: never followed). */
  async function prepare(p: string): Promise<string | null> {
    if (Buffer.byteLength(p) > SOCKET_PATH_MAX) return `the socket path is longer than ${SOCKET_PATH_MAX} bytes`;
    try {
      if (!(await fsp.lstat(path.dirname(p))).isDirectory()) return NO_AI_DIR;
    } catch (e) {
      const c = errCode(e);
      return c === 'ENOENT' || c === 'ENOTDIR' ? NO_AI_DIR : `cannot use the ai/ folder (${c})`;
    }
    try {
      const st = await fsp.lstat(p);
      // no listener of ours holds it (closed in step 1): a socket is stale; anything else is someone's, left alone
      if (!st.isSocket()) return 'something that is not a socket is in the way (left alone)';
      await fsp.unlink(p);
    } catch (e) {
      if (errCode(e) !== 'ENOENT') return `cannot check the socket path (${errCode(e)})`;
    }
    return null;
  }

  async function open(p: string, e: AiSyncEntry): Promise<string | null> {
    const why = await prepare(p);
    if (why) {
      logWhy(p, e, why);
      return why;
    }
    const l: Listener = { binding: { ...e, path: p }, server: null as unknown as http.Server, active: new Set(), closing: false };
    l.server = makeServer(l);
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        l.server.once('error', onError);
        l.server.listen({ path: p, readableAll: true, writableAll: true }, () => {
          l.server.off('error', onError);
          resolve();
        });
      });
    } catch (err) {
      const w = `cannot listen (${errCode(err)})`;
      logWhy(p, e, w);
      return w;
    }
    for (const k of [...whyLogged]) if (k.startsWith(`${p}\0`)) whyLogged.delete(k);
    listeners.set(p, l);
    return null;
  }

  /** Stop accepting, end the requests, close — awaited (libuv unlinks the path when the handle closes). */
  async function closeListener(l: Listener, why: EndWhy): Promise<void> {
    l.closing = true;
    for (const ctx of [...l.active]) ctx.kill(why);
    await new Promise<void>((resolve) => {
      l.server.close(() => resolve());
      l.server.closeAllConnections();
    });
  }

  async function pass(): Promise<void> {
    if (closed || draining) return;
    const want = new Map<string, AiSyncEntry>();
    for (const e of desired) {
      try {
        want.set(aiSocketPath(config, e), e);
      } catch (err) {
        log(`ai: no socket path for ${e.login} #${e.seq} (${errText(err)})`);
      }
    }
    // 1. close what is no longer wanted, or whose key changed — awaited, before anything is bound there
    for (const [p, l] of [...listeners]) {
      const w = want.get(p);
      if (!w || w.aiKey !== l.binding.aiKey || w.userId !== l.binding.userId) {
        listeners.delete(p);
        await closeListener(l, 'reconcile');
      }
    }
    const status = new Map<number, AiListening>();
    for (const [p, w] of want) {
      if (closed || draining) return;
      const l = listeners.get(p);
      if (l) {
        // 2. a changed budget or login: in place
        l.binding.budgetMicroUsd = w.budgetMicroUsd;
        l.binding.login = w.login;
        l.binding.seq = w.seq;
        status.set(w.userId, { userId: w.userId, ok: true });
        continue;
      }
      // 3. a wanted path without a listener
      const why = await open(p, w);
      status.set(w.userId, why ? { userId: w.userId, ok: false, why } : { userId: w.userId, ok: true });
    }
    listenState = status;
  }

  function reconcile(): Promise<void> {
    const run = chain.then(pass);
    chain = run.catch((e) => log(`ai: a reconcile pass failed (${errText(e)})`));
    return chain;
  }

  async function saveDesired(): Promise<void> {
    const text = JSON.stringify(desired);
    if (text === savedDesired) return;
    try {
      await writeFileAtomic(path.join(o.stateDir, ATTACHMENTS), JSON.stringify({ schema: 1, workspaces: desired }) + '\n', { mode: 0o600 });
      savedDesired = text;
    } catch (e) {
      log(`ai: cannot write ${ATTACHMENTS} (${errCode(e)})`);
    }
  }

  // -----------------------------------------------------------------------------------------------------------
  // Control (spec §13.1)
  // -----------------------------------------------------------------------------------------------------------

  const stateAnswer = (s: AiState): HelloAnswer['state'] => (s.on ? { on: true } : { on: false, reason: cleanAiText(s.reason).slice(0, AI_MAX_TEXT) || 'off' });

  function userAnswer(userId: number, budget: number): UserAnswer {
    const u = usage ? usage.userToday(userId) : { usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0 };
    const a: UserAnswer = { usedMicroUsd: u.usedMicroUsd, reservedMicroUsd: u.reservedMicroUsd, requests: u.requests };
    const s = state();
    if (!s.on || !ai || !usage) a.problem = { code: 'off', text: siteRefusalText(names, 'off', AI_OFF_TEXT) };
    else {
      const total = usage.totalToday().usedMicroUsd;
      const min = aiMinReserve(s.offered, ai.maxOutputTokens);
      if (u.usedMicroUsd + min > budget) a.problem = { code: 'budget-user', text: siteRefusalText(names, 'budget-user', AI_BUDGET_USER_TEXT) };
      else if (total + min > ai.totalBudgetMicroUsd) a.problem = { code: 'budget-total', text: siteRefusalText(names, 'budget-total', AI_BUDGET_TOTAL_TEXT) };
      const blocked = s.offered.flatMap(({ config: { model }, price }): AiBlockedModel[] => {
        const own = minReserveMicroUsd(price, ai.maxOutputTokens);
        return u.usedMicroUsd + own > budget ? [{ model, by: 'user' }] : total + own > ai.totalBudgetMicroUsd ? [{ model, by: 'total' }] : [];
      });
      if (blocked.length > 0) a.blocked = blocked;
    }
    const e = lastErrors.get(userId);
    if (e && clock.now() - e.at <= LAST_ERROR_MS) a.lastError = { code: e.code, text: e.text, at: iso(e.at) };
    return a;
  }

  /** The models offered today, then those only used today (a removed model's own level is not known any more: the site's stands in). */
  function overviewModels(): OverviewModel[] {
    if (!ai) return [];
    const used = new Map((usage ? usage.models() : []).map((m) => [m.model, m]));
    const levels = new Map(aiModelsOf(ai).map((m) => [m.model, m.thinking]));
    const names = new Set([...offeredNames(), ...used.keys()]);
    return [...names].slice(0, AI_MAX_MODEL_ROWS).map((model) => ({ model, thinking: levels.get(model) ?? ai.thinking, microUsd: used.get(model)?.microUsd ?? 0, requests: used.get(model)?.requests ?? 0 }));
  }

  function overviewAnswer(): OverviewAnswer {
    const tt = usage
      ? usage.totalToday()
      : { usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0, users: 0, chargedAsReserved: { requests: 0, microUsd: 0 }, estimateBelowActual: 0 };
    const rows = new Map<number, OverviewAnswer['rows'][number]>();
    for (const r of usage ? usage.rows() : []) rows.set(r.userId, { userId: r.userId, usedMicroUsd: r.usedMicroUsd, requests: r.requests, listening: listenState.get(r.userId)?.ok ?? false });
    for (const e of desired) if (!rows.has(e.userId)) rows.set(e.userId, { userId: e.userId, usedMicroUsd: 0, requests: 0, listening: listenState.get(e.userId)?.ok ?? false });
    const models = overviewModels();
    const a: OverviewAnswer = {
      state: stateAnswer(state()),
      model: defaultModel(),
      ...(models.length > 0 ? { models } : {}),
      day: day(),
      totalBudgetMicroUsd: ai?.totalBudgetMicroUsd ?? 0,
      usedMicroUsd: tt.usedMicroUsd,
      reservedMicroUsd: tt.reservedMicroUsd,
      requests: tt.requests,
      users: tt.users,
      chargedAsReserved: { requests: tt.chargedAsReserved.requests, microUsd: tt.chargedAsReserved.microUsd },
      estimateBelowActual: tt.estimateBelowActual,
      rows: [...rows.values()].slice(0, AI_MAX_ROWS),
    };
    if (upstreamProblem) a.upstreamProblem = upstreamProblem;
    return a;
  }

  async function control(line: string): Promise<string> {
    const r = parseControlRequest(line);
    if (!r.ok) return encodeControlRefusal(r.error, 'request');
    if (closed) return encodeControlRefusal('halugraph AI is stopping', 'busy');
    try {
      const q = r.request;
      switch (q.verb) {
        case 'hello': {
          const models = offeredNames();
          return encodeControlAnswer({ protocol: AI_CONTROL_PROTOCOL, version, state: stateAnswer(state()), model: defaultModel(), ...(models.length > 0 ? { models } : {}), day: day() } satisfies HelloAnswer);
        }
        case 'sync': {
          if (draining) return encodeControlRefusal('halugraph AI is stopping', 'busy');
          desired = q.workspaces.map((e) => ({ ...e }));
          await saveDesired();
          if (q.ackEvents !== undefined) usage?.ack(q.ackEvents);
          await reconcile();
          const events = usage ? usage.drainEvents(q.ackEvents ?? 0).slice(0, AI_MAX_EVENTS) : [];
          const listening = q.workspaces.map((e) => listenState.get(e.userId) ?? { userId: e.userId, ok: false, why: draining || closed ? 'halugraph AI is stopping' : 'not reconciled yet' });
          return encodeControlAnswer({ events, listening } satisfies SyncAnswer);
        }
        case 'user':
          return encodeControlAnswer(userAnswer(q.userId, q.budgetMicroUsd));
        case 'overview':
          return encodeControlAnswer(overviewAnswer());
      }
    } catch (e) {
      log(`ai: a control request failed (${errText(e)})`);
      return encodeControlRefusal(errText(e) || 'failed', 'failed');
    }
  }

  // -----------------------------------------------------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------------------------------------------------

  // every 60 s: the minute's refusal summaries and a reconcile pass (a failed bind is retried); the usage store rolls
  // its days on its own timer
  const timer = setInterval(() => {
    flushRefusals(clock.now());
    void reconcile();
  }, t.reconcileMs);
  timer.unref?.();

  async function drain(ms = t.drainMs): Promise<void> {
    if (drainDone) return drainDone;
    draining = true;
    clearInterval(timer);
    drainDone = (async () => {
      await chain;
      const all = [...listeners.values()];
      // stop accepting (the path is unlinked at once); open keep-alive connections stay, and get 503 busy
      for (const l of all) {
        l.closing = true;
        net.Server.prototype.close.call(l.server);
      }
      await whenIdle(ms);
      for (const l of all) for (const ctx of [...l.active]) ctx.kill('shutdown');
      await whenIdle(2_000);
      for (const l of all) {
        l.server.closeAllConnections();
        // the http close also stops the server's connection timer (the listening handle is closed already)
        http.Server.prototype.close.call(l.server);
      }
      listeners.clear();
      flushRefusals(clock.now());
    })();
    return drainDone;
  }

  async function close(): Promise<void> {
    if (closed) return;
    await drain(0);
    closed = true;
    flushRefusals(clock.now() + MINUTE_MS);
    agent.destroy();
    if (ownUsage && usage) await usage.close();
  }

  // the listeners of the last sync (attachments.json), before the gateway's next sync
  await reconcile();

  return { control, reconcile, drain, close };
}
