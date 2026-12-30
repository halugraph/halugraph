/**
 * halugraph AI's upstream (spec §13.17 Forwarding, Mapping Google's answers): the broker's one call to Google's Gemini
 * API, and how Google's refusals become halugraph AI's.
 *
 * **`callGemini`** — `node:https.request` (`node:http` for the fake Gemini's `http://127.0.0.1` origin in tests),
 * never `fetch`:
 * * **No redirect is ever followed** (it would take the key and the body elsewhere): `http(s).request` hands a 3xx back
 *   as it is; the broker answers `upstream-refused` and tells the admin ("Google answered with a redirect"). No proxy
 *   variable is read.
 * * **The address family is fixed**: `family: 6` for `ai.upstream_ip: ipv6` (the real key is restricted to
 *   ornio's IPv6 address), else 4.
 * * The request is exactly `POST <origin>/v1beta/models/<model>:<method>[?alt=sse]` with the headers `content-type:
 *   application/json`, `content-length` (the slices' sum), `x-goog-api-key` (Google's key) and `user-agent:
 *   halugraph-ai/<version>` — plus Node's own `host` and `connection`. Nothing of the client's is forwarded.
 * * The body is the scanner's slices (spec §13.17 The rewrite), written in order with backpressure (`write()` →
 *   `drain`), never joined into one buffer. `onSent` says when the last one was written: an end after that is charged
 *   (spec §13.17 Metering).
 * * `headersMs` bounds the wait for the answer's headers; `signal` aborts the call at any time (also while the
 *   answer streams). A failure rejects with a `GeminiCallError` that says whether the body was fully sent.
 *
 * **`classifyGoogleError(status, body)`** — spec §13.17 Mapping Google's answers, in this order:
 *
 * | Google | ours |
 * |---|---|
 * | 3xx | `upstream-refused`, notice "Google answered with a redirect" |
 * | 429 with a QuotaFailure naming a per-day quota (`PerDay`, `per_day`, `requests_per_day`) | `upstream-quota` + notice |
 * | 429 with a QuotaFailure naming a per-minute quota | `upstream-rate` |
 * | 429 naming a spend / billing cap (ErrorInfo reason, or "spend cap", "monthly", "billing account / cap / limit / tier") | `upstream-refused` + notice |
 * | other 429 (RPM, the 10-minute spend window, anything it cannot place) | `upstream-rate`, Retry-After = min(`RetryInfo.retryDelay`, 30), default 10 |
 * | 5xx, 408, 409 | `upstream-busy` |
 * | 401, 402, 403, 404; 400 with ErrorInfo `API_KEY_*` or a message about an API key or billing | `upstream-refused` + notice |
 * | 413 | `too-big` (OpenCode compacts, as it does for halugraph AI's own 413) |
 * | other 4xx | `upstream-invalid`: "Gemini: " + Google's message, cleaned (`cleanGoogleMessage`) — or, when that text matches one of OpenCode 1.18.34's retry or overflow patterns (`opencodeRetriesOrCompacts`: the message, or the answer's raw body), the fixed text, with Google's in `googleMessage` for the user's `lastError` |
 *
 * Google's per-minute 429 says "check your plan and billing details" too, so "billing" alone never makes a spend cap:
 * the QuotaFailure decides first. The 429 bodies of the daily quota and the tier cap are not documented (spec §13.12
 * facts to observe); the fake Gemini's follow Google's error model.
 *
 * A notice names Google's HTTP status and its `error.status`, never Google's message (it may echo the request).
 */
import http from 'node:http';
import https from 'node:https';
import { AI_MODEL_RE, aiErrorBody, cleanAiText, opencodeRetriesOrCompacts, type AiRefusalCode } from '../../shared/halugraphAi';

/**
 * Google's Gemini API: passed only by `runAiBroker`, with `remoteUpstream: true`, and `runAiPreflight` (the CLI) (spec §13.17 Secrets and
 * environment).
 */
export const GOOGLE_GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';

export type GeminiMethod = 'streamGenerateContent' | 'generateContent' | 'countTokens';
const METHODS: readonly string[] = ['streamGenerateContent', 'generateContent', 'countTokens'];

export interface CallGeminiOptions {
  /** `GOOGLE_GEMINI_ORIGIN` in production; the fake Gemini's `http://127.0.0.1:<port>` in tests. */
  origin: string;
  family: 4 | 6;
  /** Google's key (never a workspace's). */
  key: string;
  model: string;
  method: GeminiMethod;
  /** The body as slices (spec §13.17 The rewrite), written in order. */
  body: Buffer[];
  /** Aborts the call: before the headers (rejects) and while the answer streams (destroys it). */
  signal: AbortSignal;
  /** The longest wait for the answer's headers. */
  headersMs: number;
  /** The broker's own agent (keep-alive, `maxSockets`); never the global one. */
  agent: http.Agent;
  /** halugraph's version, for the user agent. */
  version: string;
  /** Called once, when the last slice was handed to the connection (the body was fully sent; spec §13.17 Metering). */
  onSent?: () => void;
}

/** Why a call failed before Google's answer: `code` is `aborted`, `timeout` or the socket's error code. */
export class GeminiCallError extends Error {
  constructor(
    message: string,
    readonly code: string,
    /** Whether the whole body had been sent: a later end is charged (spec §13.17 Metering). */
    readonly sent: boolean,
  ) {
    super(message);
    this.name = 'GeminiCallError';
  }
}

/** The origin's parts, or a reason. Only `http:` / `https:`, a host, an optional port; nothing else. */
function originParts(origin: string): { mod: typeof http | typeof https; hostname: string; port: number | undefined } | string {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return `not an origin: ${JSON.stringify(origin)}`;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `not an http(s) origin: ${JSON.stringify(origin)}`;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '') || origin.endsWith('/')) return `not a bare origin (no path, query or credentials): ${JSON.stringify(origin)}`;
  const hostname = u.hostname.startsWith('[') ? u.hostname.slice(1, -1) : u.hostname;
  return { mod: u.protocol === 'https:' ? https : http, hostname, port: u.port ? Number(u.port) : undefined };
}

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * Why an upstream origin is not allowed, or null (spec §13.17 Secrets and environment: never a real call, by
 * construction): without `remoteUpstream` only a loopback origin (127.0.0.0/8, `[::1]`, `localhost` — the fake Gemini);
 * with it an `https:` origin. `createAiBroker` throws with this text; only `runAiBroker` sets `remoteUpstream`.
 */
export function upstreamOriginProblem(origin: string, remoteUpstream: boolean | undefined): string | null {
  const p = originParts(origin);
  if (typeof p === 'string') return p;
  if (remoteUpstream) return p.mod === https ? null : `a remote upstream must be https: ${JSON.stringify(origin)}`;
  const h = p.hostname.toLowerCase();
  if (LOOPBACK_V4.test(h) || h === '::1' || h === 'localhost') return null;
  return `the upstream ${JSON.stringify(origin)} is not loopback: only the CLI (runAiBroker) reaches Google; tests use the fake Gemini`;
}

/**
 * One call to Google (spec §13.17 Forwarding): resolves with the answer once its headers arrived (any status — a 3xx is
 * never followed), rejects with a `GeminiCallError` before that.
 */
export function callGemini(o: CallGeminiOptions): Promise<http.IncomingMessage> {
  // the closures below hold these, never `o`: once written, the slices (and the raw buffer under them) can go
  const { origin, family, key, model, method, agent, version, signal, headersMs, onSent } = o;
  let body: Buffer[] | null = o.body;
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const p = originParts(origin);
    if (typeof p === 'string') return reject(new Error(`callGemini: ${p}`));
    if (!AI_MODEL_RE.test(model)) return reject(new Error(`callGemini: not a Gemini model: ${JSON.stringify(model)}`));
    if (!METHODS.includes(method)) return reject(new Error(`callGemini: not a method halugraph AI calls: ${JSON.stringify(method)}`));
    if (signal.aborted) return reject(new GeminiCallError('aborted before the call', 'aborted', false));

    let length = 0;
    for (const b of body!) length += b.length;
    let sent = false;
    let settled = false;
    let req: http.ClientRequest;
    let headersTimer: NodeJS.Timeout | undefined;

    const fail = (e: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(headersTimer);
      const err = e as NodeJS.ErrnoException & { hlgCode?: string };
      reject(e instanceof GeminiCallError ? e : new GeminiCallError(err?.message ?? String(e), err?.hlgCode ?? err?.code ?? 'failed', sent));
    };
    const onAbort = () => {
      const e = Object.assign(new Error('the call was aborted'), { hlgCode: 'aborted' });
      if (!settled) fail(e);
      req?.destroy(e);
    };

    try {
      req = p.mod.request({
        protocol: p.mod === https ? 'https:' : 'http:',
        hostname: p.hostname,
        port: p.port,
        family,
        method: 'POST',
        path: `/v1beta/models/${model}:${method}${method === 'streamGenerateContent' ? '?alt=sse' : ''}`,
        agent,
        headers: {
          'content-type': 'application/json',
          'content-length': String(length),
          'x-goog-api-key': key,
          'user-agent': `halugraph-ai/${version}`,
        },
      });
    } catch (e) {
      return fail(e);
    }

    signal.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    req.on('close', () => {
      // the request's connection is done: before the answer that is a failure; after it, the answer ends too
      if (!settled) fail(Object.assign(new Error('the connection closed before Google answered'), { hlgCode: 'closed' }));
      cleanup();
    });
    req.on('error', (e) => fail(e));
    headersTimer = setTimeout(() => {
      const e = Object.assign(new Error(`Google did not answer within ${headersMs} ms`), { hlgCode: 'timeout' });
      fail(e);
      req.destroy(e);
    }, headersMs);
    headersTimer.unref?.();
    req.on('response', (res) => {
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      clearTimeout(headersTimer);
      res.on('close', cleanup);
      // an abort or a cut destroys the answer with an error; its reader sees 'close' (and may listen for 'error')
      res.on('error', () => undefined);
      resolve(res);
    });

    void (async () => {
      const slices = body!;
      body = null;
      for (const b of slices) {
        if (req.destroyed) return;
        if (!req.write(b)) {
          const ok = await new Promise<boolean>((done) => {
            const onDrain = () => finish(true);
            const onClose = () => finish(false);
            const finish = (v: boolean) => {
              req.off('drain', onDrain);
              req.off('close', onClose);
              done(v);
            };
            req.on('drain', onDrain);
            req.on('close', onClose);
          });
          if (!ok) return;
        }
      }
      if (req.destroyed) return;
      req.end(() => {
        sent = true;
        onSent?.();
      });
    })();
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Google's refusals (spec §13.17 Mapping Google's answers)
// ---------------------------------------------------------------------------------------------------------------

export interface GoogleErrorClass {
  code: AiRefusalCode;
  /** `upstream-rate`: the answer's `Retry-After` (min(Google's `retryDelay`, 30), default 10). */
  retryAfterSec?: number;
  /** For the admin (`upstreamProblem`) and the journal: what happened, without Google's message. */
  notice?: string;
  /** The answer's text when it is not the code's default (`upstream-invalid`: "Gemini: " + Google's message). */
  message?: string;
  /**
   * `upstream-invalid` only: "Gemini: " + Google's cleaned message when the answer carries the fixed text
   * instead, because OpenCode would retry or compact on it — kept for the user's `lastError`, never sent to OpenCode.
   */
  googleMessage?: string;
  /** Google's `error.status` when it is an enum name (`RESOURCE_EXHAUSTED`), for the audit line. */
  googleStatus?: string;
}

const MAX_GOOGLE_MESSAGE = 1000;
/** Runs of base64url characters this long are secrets or data, never words (an API key is 39). */
const SECRET_RUN = /[A-Za-z0-9_-]{32,}/g;
/** OpenCode 1.18.34 retries any message with one of these digit runs (session/retry.ts), even with a 4xx status. */
const RETRY_DIGITS = /429|500|502|503|504|524/;

/**
 * Google's message for a person (spec §13.17 Mapping Google's answers): control characters removed, base64url runs of
 * 32 and more → `[redacted]`, digit runs that OpenCode's retry patterns would match → `#`, at most 1000 characters.
 */
export function cleanGoogleMessage(s: string): string {
  return cleanAiText(s)
    .replace(SECRET_RUN, '[redacted]')
    .replace(/\d+/g, (run) => (RETRY_DIGITS.test(run) ? '#' : run))
    .slice(0, MAX_GOOGLE_MESSAGE)
    .trim();
}

interface GoogleError {
  status?: string;
  message?: string;
  details: Record<string, unknown>[];
}

/** Google's `{error: {…}}` (also the first of an array, as a JSON stream answers), or null. */
export function googleError(body: string): GoogleError | null {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return null;
  }
  if (Array.isArray(v)) v = v[0];
  const e = v && typeof v === 'object' ? (v as { error?: unknown }).error : undefined;
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  const o = e as Record<string, unknown>;
  const details = Array.isArray(o.details) ? o.details.filter((d): d is Record<string, unknown> => !!d && typeof d === 'object' && !Array.isArray(d)) : [];
  return { status: typeof o.status === 'string' ? o.status : undefined, message: typeof o.message === 'string' ? o.message : undefined, details };
}

const typeIs = (d: Record<string, unknown>, name: string) => typeof d['@type'] === 'string' && (d['@type'] as string).endsWith(`google.rpc.${name}`);

function quotaNames(e: GoogleError): string[] {
  const out: string[] = [];
  for (const d of e.details) {
    if (!typeIs(d, 'QuotaFailure') || !Array.isArray(d.violations)) continue;
    for (const v of d.violations) {
      if (!v || typeof v !== 'object') continue;
      for (const k of ['quotaId', 'quotaMetric']) {
        const s = (v as Record<string, unknown>)[k];
        if (typeof s === 'string') out.push(s);
      }
    }
  }
  return out;
}
function reasons(e: GoogleError): string[] {
  return e.details.filter((d) => typeIs(d, 'ErrorInfo') && typeof d.reason === 'string').map((d) => d.reason as string);
}
function retryDelaySec(e: GoogleError | null): number {
  for (const d of e?.details ?? []) {
    if (!typeIs(d, 'RetryInfo') || typeof d.retryDelay !== 'string') continue;
    const m = /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay.trim());
    if (m) return Math.min(30, Math.max(1, Math.ceil(Number(m[1]))));
  }
  return 10;
}

const PER_DAY = /per_?day|requests_per_day/i;
const PER_MINUTE = /per_?minute/i;
const SPEND_REASON = /SPEND|BILLING|MONTHLY/i;
const SPEND_TEXT = /\bspend(?:ing)?\s+cap\b|\bmonthly\b|\bbilling\s+(?:account|cap|limit|tier)\b|\btier\s+cap\b/i;
const KEY_TEXT = /\bapi[ _-]?key\b|\bbilling\b/i;
const ENUM = /^[A-Z][A-Z_]{0,63}$/;

/**
 * Map one of Google's non-2xx answers (status, at most 64 KiB of its body) to halugraph AI's refusal (spec §13.17
 * Mapping Google's answers).
 */
export function classifyGoogleError(status: number, body: string): GoogleErrorClass {
  const e = googleError(body);
  const googleStatus = e?.status && ENUM.test(e.status) ? e.status : undefined;
  const said = `${status}${googleStatus ? ` ${googleStatus}` : ''}`;
  const out = (c: GoogleErrorClass): GoogleErrorClass => (googleStatus ? { ...c, googleStatus } : c);

  if (status >= 300 && status <= 399) return out({ code: 'upstream-refused', notice: 'Google answered with a redirect' });
  if (status === 429) {
    const quotas = e ? quotaNames(e) : [];
    if (quotas.some((q) => PER_DAY.test(q))) return out({ code: 'upstream-quota', notice: `Google's daily quota for this site is used up (${said})` });
    if (!quotas.some((q) => PER_MINUTE.test(q)) && e && (reasons(e).some((r) => SPEND_REASON.test(r)) || SPEND_TEXT.test(e.message ?? ''))) {
      return out({ code: 'upstream-refused', notice: `Google refused: a spend or billing cap is reached (${said})` });
    }
    return out({ code: 'upstream-rate', retryAfterSec: retryDelaySec(e) });
  }
  if (status >= 500 || status === 408 || status === 409) return out({ code: 'upstream-busy' });
  if (status === 401 || status === 402 || status === 403 || status === 404) return out({ code: 'upstream-refused', notice: `Google refused this site's key or project (${said})` });
  if (status === 413) return out({ code: 'too-big', message: 'This request is bigger than Gemini takes.' });
  if (status >= 400 && status <= 499) {
    if (status === 400 && e && (reasons(e).some((r) => r.startsWith('API_KEY_')) || KEY_TEXT.test(e.message ?? ''))) {
      return out({ code: 'upstream-refused', notice: `Google refused this site's key or billing (${said})` });
    }
    const text = e?.message ? cleanGoogleMessage(e.message) : '';
    if (!text) return out({ code: 'upstream-invalid' });
    const message = `Gemini: ${text}`;
    // a request Google refused can never succeed: a text OpenCode would retry or compact on gets the fixed one
    if (opencodeRetriesOrCompacts(message, aiErrorBody('upstream-invalid', message))) return out({ code: 'upstream-invalid', googleMessage: message });
    return out({ code: 'upstream-invalid', message });
  }
  // 1xx / 2xx never come here; anything else is Google not answering properly
  return out({ code: 'upstream-busy' });
}
