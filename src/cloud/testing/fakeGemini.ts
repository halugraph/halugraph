/**
 * A fake Gemini API for halugraph AI's tests and `halugraph-cloud dev` (spec §13.11, §13.17): one local
 * HTTP server on 127.0.0.1 that answers like `generativelanguage.googleapis.com` for one or more models. **The only upstream any
 * test reaches** — never a real Google call, never a real key: it accepts only its own key (`FAKE_GEMINI_KEY` unless
 * `key` says another), set the broker's upstream origin to its `url`.
 *
 * * `POST /v1beta/models/<model>:streamGenerateContent?alt=sse` — `text/event-stream`, one `data:` event per chunk
 *   (CRLF line ends like Google; `lineEnd: '\n'` for LF), `usageMetadata` on the last event only (or cumulative on
 *   every event with `usageEvery`, or exactly `usages[i]`), `finishReason: "STOP"` on the last (none with
 *   `noFinish`). Writes wait for `drain` (a slow reader pauses the stream); `sentAt` records when each event was
 *   written, on `performance.now()`. Without `alt=sse`: a JSON array of the same chunks.
 * * `POST …:generateContent` — one JSON answer with the joined text and `usageMetadata`.
 * * `POST …:countTokens` — `{totalTokens}` from `countTokens(body)` (default: body bytes / 4, rounded up), or the
 *   next `scriptCount` reply. It never takes a `script` reply.
 * * The key: `x-goog-api-key` (or `?key=`, as Google takes both) — none → 403 PERMISSION_DENIED, another → 400
 *   INVALID_ARGUMENT with ErrorInfo `API_KEY_INVALID`; checked before any scripted reply is used.
 * * `script(reply | reply[])` queues replies for generate / stream requests, in order; then `defaultReply` (else the
 *   default stream of three chunks): an error in Google's JSON (`{status, error: {status, message, reason?, details?}}`,
 *   ready-made: `quota429PerDay`, `spendCap429`, `rpm429`, `unavailable503`, `apiKeyInvalid400`,
 *   `invalidArgument400`), a stream / answer (`{chunks, usage, usageEvery, usages, delayMs, cutAfter, noFinish,
 *   finishReason, finishAt, lineEnd}` — `cutAfter: n` destroys the connection after n events), a redirect (`{redirect, status}`)
 *   or a hang (`{hang: true}`: no answer until `close()`).
 * * `models` serves several models (`modelVersion` = the one asked). `strict` answers 400 to what Google's documentation says the
 *   current models refuse (`strictProblem`), `requireCallIds` also to a function call or response without an `id`. A request that
 *   forces a function call (`toolConfig.functionCallingConfig.mode: ANY`) gets one by default: the first allowed function, with an
 *   `id` and a `thoughtSignature`, as Google answers.
 * * `requests`: every request, with `method`, `path`, `query`, lower-case `headers`, `body` (parsed JSON, else the
 *   text), `raw` bytes, `rpc`, `model`, the answer's `status`, `sentAt`, `ended`, `cut`, `aborted`.
 * * `close()` ends every open request at once (hangs and slow streams too) and clears the timers.
 *
 * The 429 bodies of Google's daily quota and its spend cap are not documented (spec §13.12 facts to observe): the
 * ready-made ones follow Google's documented error model (QuotaFailure / RetryInfo / ErrorInfo details) and keep the
 * classifier's cases apart; the per-minute one carries Google's real "check your plan and billing details" text.
 *
 * Test-only: never imported by product code (the harness and `halugraph-cloud dev` start it).
 */
import { AI_KNOWN_LEVELS } from '../aiAccess';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export const FAKE_GEMINI_KEY = 'hlg-test-gemini-key-not-real';

export interface FakeGeminiError {
  /** Google's `error.status`, e.g. "RESOURCE_EXHAUSTED". */
  status: string;
  message: string;
  /** Adds an ErrorInfo detail with this reason (domain googleapis.com), after `details`. */
  reason?: string;
  details?: unknown[];
}
export interface FakeGeminiErrorReply {
  status: number;
  error: FakeGeminiError;
  headers?: Record<string, string>;
}
export interface FakeGeminiStreamReply {
  /** One event per chunk (default: three chunks of `defaultText`); generateContent joins them. */
  chunks?: string[];
  /** The parts of each event instead of `chunks` (function calls, thoughts); generateContent joins the lists. */
  parts?: Record<string, unknown>[][];
  /** The request's `usageMetadata` (default: `DEFAULT_USAGE`). */
  usage?: Record<string, unknown>;
  /** Cumulative usage on every event (prompt fields whole, output fields growing), the full usage on the last. */
  usageEvery?: boolean;
  /** Exactly this `usageMetadata` per event (null: none); wins over `usage` / `usageEvery`. */
  usages?: (Record<string, unknown> | null)[];
  /** Pause between events. */
  delayMs?: number;
  /** Destroy the connection after this many events (after the headers; no end). */
  cutAfter?: number;
  /** No `finishReason` anywhere. */
  noFinish?: boolean;
  /** Default "STOP". */
  finishReason?: string;
  /** The event that carries `finishReason` (default: the last; events after it may follow, as a stream may). */
  finishAt?: number;
  /** Default CRLF, like Google. */
  lineEnd?: '\n' | '\r\n';
}
export interface FakeGeminiRedirectReply {
  redirect: string;
  status?: 301 | 302 | 303 | 307 | 308;
}
export interface FakeGeminiHangReply {
  hang: true;
}
export type FakeGeminiReply = FakeGeminiErrorReply | FakeGeminiStreamReply | FakeGeminiRedirectReply | FakeGeminiHangReply;
export type FakeGeminiCountReply = { totalTokens: number } | FakeGeminiErrorReply | FakeGeminiHangReply;

export interface FakeGeminiRequest {
  method: string;
  /** Without the query, as sent (never normalised). */
  path: string;
  query: Record<string, string>;
  /** Lower-case names. */
  headers: Record<string, string>;
  /** Parsed JSON, else the text. */
  body: unknown;
  raw: Buffer;
  bodyBytes: number;
  rpc: 'streamGenerateContent' | 'generateContent' | 'countTokens' | null;
  model: string | null;
  /** When it arrived (`performance.now()`). */
  at: number;
  /** The answer's status, once its headers were written. */
  status?: number;
  /** When each stream event was written (`performance.now()`). */
  sentAt: number[];
  /** The answer ended normally. */
  ended: boolean;
  /** The fake cut the connection (`cutAfter`). */
  cut: boolean;
  /** The connection closed before the answer ended (the client went away, a cut, or `close()`). */
  aborted: boolean;
}

export interface FakeGeminiOptions {
  /** The only key accepted (default `FAKE_GEMINI_KEY`). */
  key?: string;
  /** The model the fake serves (`modelVersion`; another model → 404). Default `gemini-3.8-flash`. */
  model?: string;
  /** The models the fake serves; wins over `model`. */
  models?: string[];
  /** Refuse what Google's documentation says it refuses (`strictProblem`). */
  strict?: true;
  /** Refuse a `functionCall` or `functionResponse` without an `id`. */
  requireCallIds?: true;
  /** The reply when nothing is scripted. */
  defaultReply?: FakeGeminiReply;
  /** countTokens' answer (default: request body bytes / 4, rounded up). */
  countTokens?: (body: unknown) => number;
}

export interface FakeGemini {
  /** `http://127.0.0.1:<port>`, no trailing slash: the broker's upstream origin. */
  url: string;
  port: number;
  address(): AddressInfo;
  requests: FakeGeminiRequest[];
  /** The default stream's text (its three chunks joined). */
  defaultText: string;
  script(next: FakeGeminiReply | FakeGeminiReply[]): void;
  scriptCount(next: FakeGeminiCountReply | FakeGeminiCountReply[]): void;
  /** Scripted generate / stream replies not used yet. */
  queued(): number;
  close(): Promise<void>;
}

export const DEFAULT_USAGE: Readonly<Record<string, unknown>> = Object.freeze({
  promptTokenCount: 1200,
  candidatesTokenCount: 30,
  thoughtsTokenCount: 20,
  totalTokenCount: 1250,
  promptTokensDetails: [{ modality: 'TEXT', tokenCount: 1200 }],
});
const DEFAULT_CHUNKS = ['Hello from the fake Gemini.', ' This is not a model:', ' no model was asked.'];

const ERROR_INFO = 'type.googleapis.com/google.rpc.ErrorInfo';
const HELP = { '@type': 'type.googleapis.com/google.rpc.Help', links: [{ description: 'Learn more about Gemini API quotas', url: 'https://ai.google.dev/gemini-api/docs/rate-limits' }] };

/** Google's daily request quota per model (a QuotaFailure naming a per-day quota; Google also sends a RetryInfo). */
export function quota429PerDay(model = 'gemini-3.8-flash'): FakeGeminiErrorReply {
  return {
    status: 429,
    error: {
      status: 'RESOURCE_EXHAUSTED',
      message: 'You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_paid_tier_requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel', quotaDimensions: { location: 'global', model }, quotaValue: '5000' }],
        },
        HELP,
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '43s' },
      ],
    },
  };
}

/** The project's monthly spend cap (or the billing tier's cap) reached. */
export function spendCap429(): FakeGeminiErrorReply {
  return {
    status: 429,
    error: {
      status: 'RESOURCE_EXHAUSTED',
      message: "Your project has reached its monthly spend cap. Raise the cap in Google AI Studio's Spend page, or wait until the next billing month.",
      reason: 'SPEND_CAP_EXCEEDED',
    },
  };
}

/** The per-minute rate limit, with Google's RetryInfo (and its "plan and billing details" text). */
export function rpm429(retryDelay = '15s', model = 'gemini-3.8-flash'): FakeGeminiErrorReply {
  return {
    status: 429,
    error: {
      status: 'RESOURCE_EXHAUSTED',
      message: 'You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_paid_tier_requests', quotaId: 'GenerateRequestsPerMinutePerProjectPerModel', quotaDimensions: { location: 'global', model }, quotaValue: '1000' }],
        },
        HELP,
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay },
      ],
    },
  };
}

export function unavailable503(): FakeGeminiErrorReply {
  return { status: 503, error: { status: 'UNAVAILABLE', message: 'The model is overloaded. Please try again later.' } };
}

export function apiKeyInvalid400(): FakeGeminiErrorReply {
  return { status: 400, error: { status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.', reason: 'API_KEY_INVALID' } };
}

export function invalidArgument400(message: string): FakeGeminiErrorReply {
  return { status: 400, error: { status: 'INVALID_ARGUMENT', message } };
}

function errorJson(r: FakeGeminiErrorReply): string {
  const details: unknown[] = [...(r.error.details ?? [])];
  if (r.error.reason) details.push({ '@type': ERROR_INFO, reason: r.error.reason, domain: 'googleapis.com', metadata: { service: 'generativelanguage.googleapis.com' } });
  return JSON.stringify({ error: { code: r.status, message: r.error.message, status: r.error.status, details } });
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const listOf = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObj) : []);
const TOP_FIELDS = ['contents', 'systemInstruction', 'tools', 'toolConfig', 'safetySettings', 'generationConfig', 'cachedContent', 'serviceTier', 'store', 'labels', 'cacheControl'];

/**
 * Why a strict fake refuses a request, or null: an unknown top-level member, a `store` that is not a boolean, a last turn from the
 * model, `candidateCount`, a thinking level the model does not have, a `functionResponse` without a `name`.
 */
function strictProblem(model: string, body: unknown): string | null {
  if (!isObj(body)) return 'Request contains an invalid argument.';
  for (const k of Object.keys(body)) if (!TOP_FIELDS.includes(k)) return `Invalid JSON payload received. Unknown name "${k}": Cannot find field.`;
  if (body.store !== undefined && typeof body.store !== 'boolean') return "Invalid value at 'store' (TYPE_BOOL).";
  const contents = listOf(body.contents);
  if (contents[contents.length - 1]?.role === 'model') return 'Please ensure that the last turn is from the user.';
  const g = isObj(body.generationConfig) ? body.generationConfig : {};
  if (g.candidateCount !== undefined) return 'generationConfig.candidateCount is not supported by this model.';
  const level = isObj(g.thinkingConfig) ? g.thinkingConfig.thinkingLevel : undefined;
  if (level !== undefined && AI_KNOWN_LEVELS[model] && !(AI_KNOWN_LEVELS[model] as readonly unknown[]).includes(level)) return `Thinking level ${String(level)} is not supported for this model.`;
  if (contents.some((c) => listOf(c.parts).some((p) => isObj(p.functionResponse) && !p.functionResponse.name))) return 'function_response.name: Name cannot be empty.';
  return null;
}

/** countTokens' inner request names the model. */
function withoutModel(v: unknown): unknown {
  if (!isObj(v)) return v;
  const { model: _model, ...rest } = v;
  return rest;
}

function callIdProblem(body: unknown): string | null {
  const calls = listOf(isObj(body) ? body.contents : null).flatMap((c) => listOf(c.parts).flatMap((p) => [p.functionCall, p.functionResponse].filter(isObj)));
  return calls.some((c) => !c.id) ? 'Function calls and function responses must have an id.' : null;
}

/** The function a request forces, or null. */
function forcedCall(body: unknown): string | null {
  const tc = isObj(body) && isObj(body.toolConfig) ? body.toolConfig.functionCallingConfig : null;
  if (!isObj(tc) || tc.mode !== 'ANY') return null;
  if (Array.isArray(tc.allowedFunctionNames) && typeof tc.allowedFunctionNames[0] === 'string') return tc.allowedFunctionNames[0];
  const name = listOf((body as Record<string, unknown>).tools).flatMap((t) => listOf(t.functionDeclarations))[0]?.name;
  return typeof name === 'string' ? name : null;
}

const PATH_RE = /^\/v1beta\/models\/([^/:?]+):(streamGenerateContent|generateContent|countTokens)$/;

/** Headers Google sends that the broker must never pass on (it copies only `content-type`). */
const FAKE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  server: 'scaffolding on HTTPServer2',
  'x-fake-gemini': '1',
  vary: 'Origin, X-Origin, Referer',
});

export async function startFakeGemini(o: FakeGeminiOptions = {}): Promise<FakeGemini> {
  const key = o.key ?? FAKE_GEMINI_KEY;
  const models = o.models ?? [o.model ?? 'gemini-3.8-flash'];
  const requests: FakeGeminiRequest[] = [];
  const queue: FakeGeminiReply[] = [];
  const countQueue: FakeGeminiCountReply[] = [];
  const timers = new Set<{ timer: NodeJS.Timeout; wake: () => void }>();
  const sockets = new Set<Socket>();
  /** Answers not ended yet: `close()` marks them aborted at once. */
  const open = new Map<ServerResponse, FakeGeminiRequest>();
  let closing = false;
  let responses = 0;

  const send = (rec: FakeGeminiRequest, res: ServerResponse, status: number, headers: Record<string, string>, body: string) => {
    rec.status = status;
    res.writeHead(status, { ...headers, 'content-length': String(Buffer.byteLength(body)) });
    res.end(body);
  };
  const sendError = (rec: FakeGeminiRequest, res: ServerResponse, r: FakeGeminiErrorReply) =>
    send(rec, res, r.status, { 'content-type': 'application/json; charset=UTF-8', ...(r.headers ?? {}) }, errorJson(r));

  /** Wait `ms` unless the connection or the fake closes first; false when it did. Leaves no listener behind. */
  const sleep = (ms: number, res: ServerResponse) =>
    new Promise<boolean>((resolve) => {
      if (closing || res.destroyed) return resolve(false);
      const finish = (ok: boolean) => {
        clearTimeout(entry.timer);
        timers.delete(entry);
        res.off('close', onClose);
        resolve(ok);
      };
      const onClose = () => finish(false);
      const entry = { timer: setTimeout(() => finish(!closing && !res.destroyed), ms), wake: () => finish(false) };
      timers.add(entry);
      res.on('close', onClose);
    });
  const drained = (res: ServerResponse) =>
    new Promise<boolean>((resolve) => {
      if (closing || res.destroyed) return resolve(false);
      const done = (ok: boolean) => {
        res.off('drain', onDrain);
        res.off('close', onClose);
        resolve(ok);
      };
      const onDrain = () => done(true);
      const onClose = () => done(false);
      res.on('drain', onDrain);
      res.on('close', onClose);
    });

  const usageAt = (r: FakeGeminiStreamReply, i: number, n: number): Record<string, unknown> | null => {
    if (r.usages) return r.usages[i] ?? null;
    const u = r.usage ?? DEFAULT_USAGE;
    if (i === n - 1) return u;
    if (!r.usageEvery) return null;
    const grow = (v: unknown) => (typeof v === 'number' ? Math.ceil((v * (i + 1)) / n) : v);
    const out: Record<string, unknown> = { ...u, candidatesTokenCount: grow(u.candidatesTokenCount), thoughtsTokenCount: grow(u.thoughtsTokenCount) };
    for (const k of ['candidatesTokenCount', 'thoughtsTokenCount']) if (u[k] === undefined) delete out[k];
    if (typeof u.totalTokenCount === 'number') {
      const num = (k: string) => (typeof out[k] === 'number' ? (out[k] as number) : 0);
      out.totalTokenCount = num('promptTokenCount') + num('candidatesTokenCount') + num('thoughtsTokenCount') + num('toolUsePromptTokenCount');
    }
    return out;
  };
  const eventOf = (r: FakeGeminiStreamReply, chunks: Record<string, unknown>[][], i: number, responseId: string, model: string | null): Record<string, unknown> => {
    const finishing = i === (r.finishAt ?? chunks.length - 1);
    const candidate: Record<string, unknown> = { content: { parts: chunks[i], role: 'model' }, index: 0 };
    if (finishing && !r.noFinish) candidate.finishReason = r.finishReason ?? 'STOP';
    const e: Record<string, unknown> = { candidates: [candidate] };
    const usage = usageAt(r, i, chunks.length);
    if (usage) e.usageMetadata = usage;
    e.modelVersion = model;
    e.responseId = responseId;
    return e;
  };

  const answer = async (rec: FakeGeminiRequest, res: ServerResponse, r: FakeGeminiReply) => {
    if ('error' in r) return sendError(rec, res, r);
    if ('redirect' in r) {
      rec.status = r.status ?? 307;
      res.writeHead(rec.status, { location: r.redirect, 'content-length': '0' });
      res.end();
      return;
    }
    if ('hang' in r) return; // nothing, until close()
    const responseId = `fake-${++responses}`;
    const model = rec.model;
    const forced = r.chunks || r.parts ? null : forcedCall(rec.body);
    const chunks: Record<string, unknown>[][] =
      r.parts ?? (forced !== null ? [[{ functionCall: { id: `call-${responses}`, name: forced, args: {} }, thoughtSignature: 'ZmFrZS1zaWduYXR1cmU=' }]] : (r.chunks ?? DEFAULT_CHUNKS).map((text) => [{ text }]));
    if (rec.rpc === 'generateContent') {
      const candidate: Record<string, unknown> = { content: { parts: r.parts || forced !== null ? chunks.flat() : [{ text: chunks.flat().map((p) => p.text).join('') }], role: 'model' }, index: 0 };
      if (!r.noFinish) candidate.finishReason = r.finishReason ?? 'STOP';
      const usage = r.usages ? r.usages[r.usages.length - 1] : (r.usage ?? DEFAULT_USAGE);
      return send(rec, res, 200, { 'content-type': 'application/json; charset=UTF-8', ...FAKE_HEADERS }, JSON.stringify({ candidates: [candidate], ...(usage ? { usageMetadata: usage } : {}), modelVersion: model, responseId }));
    }
    if (rec.query.alt !== 'sse') {
      const all = chunks.map((_, i) => eventOf(r, chunks, i, responseId, model));
      return send(rec, res, 200, { 'content-type': 'application/json; charset=UTF-8', ...FAKE_HEADERS }, JSON.stringify(all));
    }
    const eol = r.lineEnd ?? '\r\n';
    rec.status = 200;
    res.writeHead(200, { 'content-type': 'text/event-stream', ...FAKE_HEADERS });
    let flushed: Promise<void> = Promise.resolve();
    /** Break the connection once what was written reached the socket (a destroy drops queued bytes). */
    const cut = async () => {
      await flushed;
      rec.cut = true;
      res.destroy();
    };
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0 && r.delayMs && !(await sleep(r.delayMs, res))) return;
      if (closing || res.destroyed) return;
      if (r.cutAfter !== undefined && i >= r.cutAfter) return cut();
      let wrote!: () => void;
      flushed = new Promise<void>((resolve) => (wrote = resolve));
      const ok = res.write(`data: ${JSON.stringify(eventOf(r, chunks, i, responseId, model))}${eol}${eol}`, () => wrote());
      rec.sentAt.push(performance.now());
      if (!ok && !(await drained(res))) return;
    }
    // with cutAfter ≥ the events: every event was written, and the connection breaks before the end
    if (r.cutAfter !== undefined) return cut();
    res.end();
  };

  const handle = (req: IncomingMessage, res: ServerResponse, raw: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://fake-gemini');
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
    const text = raw.toString('utf8');
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // kept as text
    }
    const path = (req.url ?? '/').split('?')[0];
    const m = PATH_RE.exec(path);
    const rec: FakeGeminiRequest = {
      method: req.method ?? '',
      path,
      query: Object.fromEntries(url.searchParams),
      headers,
      body,
      raw,
      bodyBytes: raw.length,
      rpc: m ? (m[2] as FakeGeminiRequest['rpc']) : null,
      model: m ? m[1] : null,
      at: performance.now(),
      sentAt: [],
      ended: false,
      cut: false,
      aborted: false,
    };
    requests.push(rec);
    open.set(res, rec);
    res.on('finish', () => (rec.ended = true));
    res.on('close', () => {
      open.delete(res);
      if (!res.writableFinished) rec.aborted = true;
    });

    const given = headers['x-goog-api-key'] || url.searchParams.get('key') || '';
    if (!given) {
      return sendError(rec, res, {
        status: 403,
        error: { status: 'PERMISSION_DENIED', message: "Method doesn't allow unregistered callers (callers without established identity). Please use API Key or other form of API consumer identity to call this API." },
      });
    }
    if (given !== key) return sendError(rec, res, apiKeyInvalid400());
    if (rec.method !== 'POST' || !m) return sendError(rec, res, { status: 404, error: { status: 'NOT_FOUND', message: 'Requested entity was not found.' } });
    if (!models.includes(m[1])) return sendError(rec, res, { status: 404, error: { status: 'NOT_FOUND', message: `models/${m[1]} is not found for API version v1beta, or is not supported for generateContent.` } });

    const asked = rec.rpc === 'countTokens' && isObj(body) ? withoutModel(body.generateContentRequest) : body;
    const refused = (o.strict ? strictProblem(m[1], asked) : null) ?? (o.requireCallIds ? callIdProblem(asked) : null);
    if (refused !== null) return sendError(rec, res, invalidArgument400(refused));

    if (rec.rpc === 'countTokens') {
      const next = countQueue.shift();
      if (next && 'error' in next) return sendError(rec, res, next);
      if (next && 'hang' in next) return;
      const total = next ? next.totalTokens : o.countTokens ? o.countTokens(body) : Math.ceil(raw.length / 4);
      return send(rec, res, 200, { 'content-type': 'application/json; charset=UTF-8', ...FAKE_HEADERS }, JSON.stringify({ totalTokens: total, promptTokensDetails: [{ modality: 'TEXT', tokenCount: total }] }));
    }
    const reply = queue.shift() ?? o.defaultReply ?? {};
    void answer(rec, res, reply).catch(() => res.destroy());
  };

  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => handle(req, res, Buffer.concat(parts)));
    req.on('error', () => res.destroy());
  });
  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = () => server.address() as AddressInfo;
  const port = address().port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    address,
    requests,
    defaultText: DEFAULT_CHUNKS.join(''),
    script: (next) => {
      queue.push(...(Array.isArray(next) ? next : [next]));
    },
    scriptCount: (next) => {
      countQueue.push(...(Array.isArray(next) ? next : [next]));
    },
    queued: () => queue.length,
    close: () =>
      new Promise<void>((resolve) => {
        closing = true;
        for (const t of [...timers]) t.wake();
        for (const [res, rec] of open) if (!res.writableFinished) rec.aborted = true;
        open.clear();
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
