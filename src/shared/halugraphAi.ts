/**
 * halugraph AI (spec §13.17): hosted Gemini for OpenCode in cloud workspaces, through a separate broker service.
 * The rules every side shares — the broker, the gateway, the workspace's forwarder, the project server, the UI and
 * the dashboard: names and paths, the refusal codes and their texts (spec §13.17 Errors), Google's error shape
 * (`aiErrorBody`), the meter's arithmetic in integers (§13.17 Metering: prices pico-USD per token, money
 * micro-USD), UTC days, the model rule and the `/me` shape check. *(the local model, §13.17 The local model)* Its provider id, path and
 * model ids; `isAiChoiceId` takes a Gemini or a local id, every other check only its own kind.
 *
 * The product name is "halugraph AI", with a lower-case "halugraph" everywhere, also at the start of a sentence.
 *
 * Refusal texts follow spec §13.17 Errors, which `halugraphAi.test.ts` checks against OpenCode 1.19.6's own
 * patterns: a text OpenCode must not retry matches none of its retry patterns (no 429 / 500 / 502 / 503 / 504 / 524,
 * "rate limit", "try again later", "resource exhausted" …) and none of its overflow patterns ("too large", "too many
 * tokens" …); only `too-big` is a 413 (OpenCode compacts, strips media and goes on); no text names an amount of money.
 *
 * Pure: no Node or DOM dependencies, no clock (callers pass milliseconds), no locale.
 */
import type { CloudAiInfo, CloudAiLocal, CloudAiModel } from './cloudApi';

export const HALUGRAPH_AI = 'halugraph AI';
/** The OpenCode provider id of the workspace's `opencode.json` (`halugraph/<model>`). */
export const AI_PROVIDER_ID = 'halugraph';
/**
 * The supervisor's forwarder inside a workspace: `127.0.0.1:7078` → the broker's socket (spec §13.17 The workspace's
 * side).
 */
export const AI_FORWARD_PORT = 7078;
/**
 * The workspace's own broker socket, inside the container (wsd's read-only run folder mount, spec §13.17 Host layout).
 */
export const AI_SOCKET_IN_CONTAINER = '/run/halugraph/ai/gemini.sock';
/**
 * Where the supervisor writes `ai.key`, `opencode.json` and the launcher `opencode` (spec §13.17 The workspace's side).
 */
export const AI_DIR_IN_CONTAINER = '/tmp/halugraph-ai';
/** cloud.yaml `ai.model`'s default (spec §13.17 Configuration). */
export const AI_DEFAULT_MODEL = 'gemini-3.8-flash';
/**
 * A Gemini model id (spec §13.17 Configuration): `gemini-` and lower-case words joined by `.` or `-`, at most 64
 * characters (the lookahead) — never a path, a query or a `models/` prefix, so it is safe in a URL path and in a shell
 * word.
 */
export const AI_MODEL_RE = /^(?=[a-z0-9.-]{1,64}$)gemini-[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

export function isAiModel(v: unknown): v is string {
  return typeof v === 'string' && AI_MODEL_RE.test(v);
}

/** The models a workspace's files offer: 1 to 4 model ids, none twice, `first` (the default) first. */
export function isAiModelList(v: unknown, first: string): v is string[] {
  return Array.isArray(v) && v.length >= 1 && v.length <= 4 && v.every(isAiModel) && v[0] === first && new Set(v).size === v.length;
}

// The local model (spec §13.17 The local model)

/** The local model's OpenCode provider id (`halugraph-local/<model id>`). */
export const AI_LOCAL_PROVIDER_ID = 'halugraph-local';
/** The one path of the local model on a workspace's broker socket: OpenAI's chat format, exactly this, without a query. */
export const AI_LOCAL_PATH = '/local/v1/chat/completions';
/** The longest name of the local model people see (cloud.yaml `ai.local.name`). */
export const AI_LOCAL_NAME_MAX = 40;
/** The clamp of a local request's output, and its value when the request names none. */
export const AI_LOCAL_MAX_OUTPUT_TOKENS = 32_000;
/** The name a model server knows its model by (cloud.yaml `ai.local.model`): so short that `local-` + it is a model id. */
export const AI_LOCAL_SERVED_RE = /^(?=[a-z0-9.-]{1,58}$)(?!gemini-|local-)[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
/**
 * A local model's id: `local-` + the served name. No id matches this and `AI_MODEL_RE`, and it is as safe in a shell word.
 */
export const AI_LOCAL_MODEL_RE = /^(?=[a-z0-9.-]{1,64}$)local-(?!gemini-|local-)[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

export function isAiLocalModel(v: unknown): v is string {
  return typeof v === 'string' && AI_LOCAL_MODEL_RE.test(v);
}

/** The id users and files name the local model by. */
export function aiLocalModelId(served: string): string {
  return `local-${served}`;
}

/**
 * A model a person can choose: Gemini or local. Only for a choice (the launch request, a terminal's model, the page's
 * pick); a list of Gemini models, a price and the broker's Gemini route take `isAiModel`.
 */
export function isAiChoiceId(v: unknown): v is string {
  return isAiModel(v) || isAiLocalModel(v);
}

/** Gemini's thinking levels. Not every model has every level; the broker sends the configured one as it is. */
export const AI_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type AiThinking = (typeof AI_THINKING_LEVELS)[number];

export function isAiThinking(v: unknown): v is AiThinking {
  return (AI_THINKING_LEVELS as readonly unknown[]).includes(v);
}

// ---------------------------------------------------------------------------
// OpenCode 1.19.6's retry and overflow rules (spec §13.17 Errors: the texts' rules)
// ---------------------------------------------------------------------------

/**
 * OpenCode 1.19.6's retry rule, byte for byte (packages/opencode/src/session/retry.ts:33-41
 * `RETRYABLE_MESSAGE_PATTERNS`): a message or a raw response body matching one is retried even with a 4xx status.
 * `halugraphAi.test.ts` pins it against its own copy of the source.
 */
export const OPENCODE_RETRY_PATTERNS: readonly RegExp[] = [
  /429|500|502|503|504|524/i,
  /rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,
  /overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/i,
  /terminated|fetch failed|failed to fetch|network[-_\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i,
  /^timeout$|\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b/i,
  /try your request again|retry your request|resource exhausted|resource_exhausted/i,
  /\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/i,
];
/**
 * OpenCode 1.19.6's context-overflow rule, byte for byte (packages/llm/src/provider-error.ts:4-34 `patterns`; 1.18.34 has all but the
 * two "request body" and "multimodal data size" ones): a
 * message or a raw body matching one makes it compact. Its exclusions (:36, rate-limit texts) are left out: the check
 * here is stricter, never laxer.
 */
export const OPENCODE_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /prompt is too long/i,
  /request_too_large/i,
  /input is too long for requested model/i,
  /exceeds the context window/i,
  /exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
  /input token count.*exceeds the maximum/i,
  /tokens in request more than max tokens allowed/i,
  /maximum prompt length is \d+/i,
  /reduce the length of the messages/i,
  /maximum context length is \d+ tokens/i,
  /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
  /input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)/i,
  /exceeds the limit of \d+/i,
  /exceeds the available context size/i,
  /greater than the context length/i,
  /context window exceeds limit/i,
  /exceeded model token limit/i,
  /context[_ ]length[_ ]exceeded/i,
  /request entity too large/i,
  /request body too large/i,
  /multimodal data size is too large/i,
  /context length is only \d+ tokens/i,
  /input length.*exceeds.*context length/i,
  /prompt too long; exceeded (?:max )?context length/i,
  /too large for model with \d+ maximum context length/i,
  /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i,
  /model_context_window_exceeded/i,
  /too many tokens/i,
  /token limit exceeded/i,
];
/** provider-error.ts:40's rule for a 400 / 413 without a body (part of `isContextOverflow`), byte for byte. */
export const OPENCODE_NO_BODY_OVERFLOW = /^4(00|13)\s*(status code)?\s*\(no body\)/i;
/**
 * halugraph AI's own phrases of the same kinds, never in a text it passes on or writes (stricter than OpenCode):
 * gateway and socket words, any "timeout", and the usual ways of saying a prompt is too big.
 */
export const AI_EXTRA_RETRY_PATTERNS: readonly RegExp[] = [/bad gateway|gateway timeout|connection reset|epipe/i, /timed out|timeout/i];
export const AI_EXTRA_OVERFLOW_PATTERNS: readonly RegExp[] = [/too large/i, /context length|context window|maximum context/i, /prompt is too long|input is too long/i];

const RETRY_ALL: readonly RegExp[] = [...OPENCODE_RETRY_PATTERNS, ...AI_EXTRA_RETRY_PATTERNS];
const OVERFLOW_ALL: readonly RegExp[] = [...OPENCODE_OVERFLOW_PATTERNS, OPENCODE_NO_BODY_OVERFLOW, ...AI_EXTRA_OVERFLOW_PATTERNS];

/**
 * Whether OpenCode 1.19.6 would retry or compact on an answer whose status alone retries nothing (a 4xx
 * other than 408 / 409 / 429 / 413): the message or the raw body matches one of its retry or overflow patterns, or one
 * of halugraph AI's own phrases. A text passed on from Google that does is never sent: the request can never
 * succeed, so OpenCode would only repeat it or throw the session's history away.
 */
export function opencodeRetriesOrCompacts(message: string, body: string): boolean {
  return [message, body].some((s) => RETRY_ALL.some((p) => p.test(s)) || OVERFLOW_ALL.some((p) => p.test(s)));
}

// ---------------------------------------------------------------------------
// Refusals (spec §13.17 Errors)
// ---------------------------------------------------------------------------

export type AiRefusalCode =
  | 'budget-user'
  | 'budget-total'
  | 'budget-request'
  | 'not-allowed'
  | 'off'
  | 'key'
  | 'upstream-quota'
  | 'request'
  | 'upstream-refused'
  | 'upstream-invalid'
  | 'model'
  | 'route'
  | 'too-big'
  | 'busy'
  | 'unreachable'
  | 'upstream-rate'
  | 'upstream-busy';

export interface AiRefusal {
  /** The HTTP status (`route` is also answered 405 for a method, `busy` 408 for a slow body: `aiErrorBody`'s `http`). */
  http: number;
  /** Google's `error.status` (the AI SDK requires it). */
  status: string;
  /** Whether OpenCode 1.19.6 retries it (its status decides: 408 / 409 / 429 / ≥ 500). */
  retried: boolean;
  /** The default text (`error.message`, what OpenCode shows). */
  text: string;
}

/** The approved text of `budget-user` (owner decision; verbatim). */
export const AI_BUDGET_USER_TEXT = 'Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.';
/** The approved text of `budget-total` (owner decision; verbatim). */
export const AI_BUDGET_TOTAL_TEXT = "halugraph AI has used today's budget for everyone; it resets at 00:00 UTC.";
const OFF_TEXT = 'halugraph AI is off on this site right now. You can still use your own AI.';
/** `/me`'s problem when the broker does not answer the gateway (spec §13.17 The gateway's side) = the `off` text. */
export const AI_OFF_TEXT = OFF_TEXT;
/** The end of every refusal OpenCode retries. */
export const RETRIED_TAIL = 'OpenCode retries a few times; if it stops, send your message again in a minute';
const MIB = 1024 * 1024;

/** `text`, unless a model's name in it (a digit run such as `0524` or `500`) would make OpenCode retry: then `plain`. */
const unlessRetried = (text: string, plain: string) => (opencodeRetriesOrCompacts(text, JSON.stringify(text)) ? plain : text);

/**
 * The refusal of another model, naming the offered ones: `halugraph AI offers <model> only.`, with several also how to
 * choose. When a name would make OpenCode retry: `halugraph AI does not offer this model.`
 */
export function aiModelText(models: string | readonly string[]): string {
  const plain = 'halugraph AI does not offer this model.';
  const list = typeof models === 'string' ? [models] : models;
  if (list.length === 0) return plain;
  const last = list[list.length - 1];
  if (list.length === 1) return unlessRetried(`halugraph AI offers ${last} only.`, plain);
  return unlessRetried(`halugraph AI offers ${list.slice(0, -1).join(', ')} and ${last} only. Choose one with /models; if it is not there, restart your workspace.`, plain);
}

/**
 * `budget-request`: this step does not fit what is left of the user's budget (`user`) or of everyone's (`total`).
 * `named`: the model it was for, and a cheaper offered one the step does fit.
 */
export function aiBudgetRequestText(of: 'user' | 'total', named?: { model: string; cheaper: string }): string {
  const left = of === 'user' ? 'This step needs more of your halugraph AI budget than you have left today' : "This step needs more than is left of halugraph AI's budget for everyone today";
  const plain = `${left}. Start a new session (/new) to send less, or use your own AI.`;
  if (!named) return plain;
  return unlessRetried(`${left} with ${geminiDisplayName(named.model)}. Choose ${geminiDisplayName(named.cheaper)} (/models), start a new session (/new) to send less, or use your own AI.`, plain);
}

/** `upstream-quota` where several models are offered: Google counts a day's requests per model. */
export function aiModelQuotaText(model: string): string {
  const text = (name: string) => `${name} has reached Google's daily limit for this site; it comes back by 08:00 UTC. Choose another model (/models) or use your own AI.`;
  return unlessRetried(text(geminiDisplayName(model)), text('This Gemini model'));
}

/** The refusal of a body over `max_request_mb` (whole MiB, rounded down: the cap is never overstated). */
export function aiTooBigText(maxRequestBytes: number): string {
  return `This request is bigger than the ${Math.floor(maxRequestBytes / MIB)} MiB halugraph AI takes.`;
}

/**
 * Spec §13.17 Errors. `request` and `upstream-invalid` normally carry their own sentence (the scanner's or the
 * check's; "Gemini: " + Google's cleaned message); their texts here are the fallbacks. `model` and `too-big` name the
 * configured model and size (`aiModelText`, `aiTooBigText`); the texts here are those of the defaults. `budget-request` and
 * `upstream-quota` have texts of their own where several models are offered (`aiBudgetRequestText`, `aiModelQuotaText`).
 */
export const AI_REFUSALS: Readonly<Record<AiRefusalCode, AiRefusal>> = {
  'budget-user': { http: 403, status: 'PERMISSION_DENIED', retried: false, text: AI_BUDGET_USER_TEXT },
  'budget-total': { http: 403, status: 'PERMISSION_DENIED', retried: false, text: AI_BUDGET_TOTAL_TEXT },
  'budget-request': {
    http: 403,
    status: 'PERMISSION_DENIED',
    retried: false,
    text: aiBudgetRequestText('user'),
  },
  'not-allowed': { http: 403, status: 'PERMISSION_DENIED', retried: false, text: 'halugraph AI is not available to your account. You can still use your own AI.' },
  off: { http: 403, status: 'PERMISSION_DENIED', retried: false, text: OFF_TEXT },
  key: { http: 403, status: 'PERMISSION_DENIED', retried: false, text: 'This halugraph AI key is not valid in this workspace. Start OpenCode with halugraph AI from the Agent panel.' },
  'upstream-quota': {
    http: 403,
    status: 'PERMISSION_DENIED',
    retried: false,
    text: "halugraph AI has reached Google's daily limit for this site; it comes back by 08:00 UTC. You can still use your own AI.",
  },
  request: { http: 400, status: 'INVALID_ARGUMENT', retried: false, text: 'halugraph AI does not take this request.' },
  'upstream-refused': {
    http: 400,
    status: 'FAILED_PRECONDITION',
    retried: false,
    text: "halugraph AI is not working right now: Google did not accept this site's request. The site's operator can see this. You can still use your own AI.",
  },
  'upstream-invalid': { http: 400, status: 'INVALID_ARGUMENT', retried: false, text: 'Gemini: the request was not accepted.' },
  model: { http: 404, status: 'NOT_FOUND', retried: false, text: aiModelText(AI_DEFAULT_MODEL) },
  route: { http: 404, status: 'NOT_FOUND', retried: false, text: 'halugraph AI offers generateContent and streamGenerateContent only.' },
  'too-big': { http: 413, status: 'INVALID_ARGUMENT', retried: false, text: aiTooBigText(50 * MIB) },
  busy: { http: 503, status: 'UNAVAILABLE', retried: true, text: `halugraph AI is busy. ${RETRIED_TAIL}.` },
  unreachable: {
    http: 503,
    status: 'UNAVAILABLE',
    retried: true,
    text: `halugraph AI cannot be reached right now (it may be restarting). ${RETRIED_TAIL}, or use your own AI.`,
  },
  'upstream-rate': { http: 429, status: 'RESOURCE_EXHAUSTED', retried: true, text: `Gemini is at its rate limit for halugraph AI right now. ${RETRIED_TAIL}.` },
  'upstream-busy': { http: 503, status: 'UNAVAILABLE', retried: true, text: `Gemini is not answering right now. ${RETRIED_TAIL}.` },
};

export const AI_REFUSAL_CODES: readonly AiRefusalCode[] = Object.freeze(Object.keys(AI_REFUSALS) as AiRefusalCode[]);

export function isAiRefusalCode(v: unknown): v is AiRefusalCode {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(AI_REFUSALS, v);
}

/** C0 and C1 control characters and DEL. */
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_ALL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** A text for a person: line breaks and tabs become one space, other control characters are removed, trimmed. */
export function cleanAiText(s: string): string {
  return s.replace(/[\t\n\v\f\r]+/g, ' ').replace(CONTROL_ALL_RE, '').trim();
}

/** A text the control protocol and the `/me` shape accept: a string of at most `max` characters, no control character. */
export function isAiText(v: unknown, max = 500): v is string {
  return typeof v === 'string' && v.length <= max && !CONTROL_RE.test(v);
}

/**
 * Google's error JSON with an ErrorInfo of domain `halugraph` and reason `cloud-ai-<code>` (spec §13.17 Errors), on one
 * line: `{"error":{"code":403,"message":…,"status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"cloud-ai-budget-user","domain":"halugraph"}]}}`.
 * `message` replaces the default text (`cleanAiText`; nothing left → the default). `http` is the status of the
 * answer when it is not the table's (405 for a method, 408 for a slow body).
 */
export function aiErrorBody(code: AiRefusalCode, message?: string, http?: number): string {
  const r = AI_REFUSALS[code];
  const text = message === undefined ? '' : cleanAiText(message);
  return JSON.stringify({
    error: {
      code: http ?? r.http,
      message: text || r.text,
      status: r.status,
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: `cloud-ai-${code}`, domain: 'halugraph' }],
    },
  });
}

// ---------------------------------------------------------------------------
// The meter (spec §13.17 Metering): tokens, prices, cost
// ---------------------------------------------------------------------------

/** One price period of one model (cloud.yaml `ai.prices[]`), in pico-USD per token ($0.75 / 1M tokens = 750 000). */
export interface AiPrice {
  model: string;
  /** The first UTC day of this price, `YYYY-MM-DD`. */
  from: string;
  inputPico: number;
  outputPico: number;
  cachedInputPico: number;
  /** cloud.yaml `input_audio`; absent there = `input`. */
  audioInputPico: number;
  /** What Google charges for an input token it writes to its cache; absent = nothing beyond `inputPico`. */
  cacheWritePico?: number;
}

/** Token counts of one request (Gemini's `usageMetadata`). */
export interface AiTokens {
  /** `promptTokenCount`: all input, cached and audio included. */
  prompt: number;
  /** `cachedContentTokenCount`: the cached part of `prompt`. */
  cached: number;
  /** `candidatesTokenCount`. */
  candidates: number;
  /** `thoughtsTokenCount` (billed as output). */
  thoughts: number;
  /** `toolUsePromptTokenCount`. */
  toolPrompt: number;
  /** The AUDIO entries of `promptTokensDetails`. */
  audioPrompt: number;
  /** The AUDIO entries of `cacheTokensDetails`. */
  audioCached: number;
}

/** The largest count `usageFromMetadata` keeps (Google's counts are int32). */
const TOKEN_CAP = 2 ** 31;

/** A count: a number > 0 rounds up (never under-counts), capped at 2^31 (Infinity too); anything else is 0. */
function tokenCount(v: unknown): number {
  if (typeof v !== 'number' || Number.isNaN(v) || v <= 0) return 0;
  return v >= TOKEN_CAP ? TOKEN_CAP : Math.ceil(v);
}

function audioTokens(details: unknown): number {
  if (!Array.isArray(details)) return 0;
  let sum = 0;
  for (const d of details) {
    if (d && typeof d === 'object' && (d as { modality?: unknown }).modality === 'AUDIO') sum += tokenCount((d as { tokenCount?: unknown }).tokenCount);
  }
  return Math.min(sum, TOKEN_CAP);
}

/**
 * One `usageMetadata` object → counts (spec §13.17 Metering): missing or malformed fields are 0, fractions round up,
 * counts are capped at 2^31; a value that is not an object (or an array) → null.
 */
export function usageFromMetadata(u: unknown): AiTokens | null {
  if (!u || typeof u !== 'object' || Array.isArray(u)) return null;
  const o = u as Record<string, unknown>;
  return {
    prompt: tokenCount(o.promptTokenCount),
    cached: tokenCount(o.cachedContentTokenCount),
    candidates: tokenCount(o.candidatesTokenCount),
    thoughts: tokenCount(o.thoughtsTokenCount),
    toolPrompt: tokenCount(o.toolUsePromptTokenCount),
    audioPrompt: audioTokens(o.promptTokensDetails),
    audioCached: audioTokens(o.cacheTokensDetails),
  };
}

/**
 * The element-wise maximum (spec §13.17 Metering: a stream's usage may come once, cumulative, or neither); `a` null → a
 * copy of `b`.
 */
export function maxTokens(a: AiTokens | null, b: AiTokens): AiTokens {
  if (!a) return { ...b };
  return {
    prompt: Math.max(a.prompt, b.prompt),
    cached: Math.max(a.cached, b.cached),
    candidates: Math.max(a.candidates, b.candidates),
    thoughts: Math.max(a.thoughts, b.thoughts),
    toolPrompt: Math.max(a.toolPrompt, b.toolPrompt),
    audioPrompt: Math.max(a.audioPrompt, b.audioPrompt),
    audioCached: Math.max(a.audioCached, b.audioCached),
  };
}

/** A whole number ≥ 0 for the BigInt products (callers pass whole numbers; anything else rounds up or is 0). */
function big(n: number): bigint {
  return BigInt(Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0);
}
const PICO_PER_MICRO = 1_000_000n;
/** pico-USD → micro-USD, rounded up (the meter never charges less than the price). */
function microOf(pico: bigint): number {
  return Number((pico + PICO_PER_MICRO - 1n) / PICO_PER_MICRO);
}

/**
 * The price of an input token that was not read from the cache. Google does not report how many of them it wrote to
 * its cache, so where writes cost extra every one counts as written: never too little, and 25 % too much at most.
 */
function uncachedPico(p: AiPrice): number {
  return Math.max(p.inputPico, p.cacheWritePico ?? 0);
}

/**
 * The cost of a request in micro-USD, rounded up (spec §13.17 Metering; BigInt products, exact for every count):
 * `audioIn = max(0, audioPrompt − audioCached)`, `textIn = max(0, prompt − cached − audioIn)`,
 * `uncached = max(input, cacheWrite)`, `textIn·uncached + audioIn·max(audioInput, uncached) + cached·cachedInput +
 * (candidates + thoughts)·output + toolPrompt·input`.
 */
export function costMicroUsd(t: AiTokens, p: AiPrice): number {
  const audioIn = Math.max(0, t.audioPrompt - t.audioCached);
  const textIn = Math.max(0, t.prompt - t.cached - audioIn);
  const pico =
    big(textIn) * big(uncachedPico(p)) +
    big(audioIn) * big(Math.max(p.audioInputPico, uncachedPico(p))) +
    big(t.cached) * big(p.cachedInputPico) +
    (big(t.candidates) + big(t.thoughts)) * big(p.outputPico) +
    big(t.toolPrompt) * big(p.inputPico);
  return microOf(pico);
}

/**
 * The most a request can cost (spec §13.17 The bound and admission): `input` tokens at the dearest input price +
 * `maxOutputTokens` × output, micro-USD rounded up. Never below `costMicroUsd` of a usage within both counts.
 */
export function costBoundMicroUsd(input: number, maxOutputTokens: number, p: AiPrice): number {
  const dearest = Math.max(uncachedPico(p), p.audioInputPico, p.cachedInputPico);
  return microOf(big(input) * big(dearest) + big(maxOutputTokens) * big(p.outputPico));
}

/**
 * The price of `model` on `day` (`YYYY-MM-DD`): the last entry of that model whose `from` is on or before the day, in
 * any list order (the parser sorts by model, then `from`); null when there is none — halugraph AI is then off.
 */
export function priceFor(prices: readonly AiPrice[], model: string, day: string): AiPrice | null {
  let best: AiPrice | null = null;
  for (const p of prices) {
    if (p.model === model && p.from <= day && (best === null || p.from >= best.from)) best = p;
  }
  return best;
}

/**
 * The smallest reservation (spec §13.17 One request, step 10): `maxOutputTokens × output + 4096 × input` (the uncached
 * price), micro-USD rounded up — "used up" for a day means that not even this fits any more ($0.123 at 2026's prices with 32 000 output
 * tokens).
 */
export function minReserveMicroUsd(p: AiPrice, maxOutputTokens: number): number {
  return microOf(big(maxOutputTokens) * big(p.outputPico) + 4096n * big(uncachedPico(p)));
}

// ---------------------------------------------------------------------------
// UTC days (halugraph AI's day runs 00:00–24:00 UTC)
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;

/** The UTC day of an instant, `YYYY-MM-DD` (pure arithmetic: no time zone, no Date object). */
export function utcDay(ms: number): string {
  if (!Number.isFinite(ms)) throw new RangeError(`not a time: ${ms}`);
  // civil_from_days (H. Hinnant): days since 1970-01-01 → proleptic Gregorian year, month, day
  const z = Math.floor(ms / DAY_MS) + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** The next 00:00 UTC after `ms` (when the day's budgets reset). */
export function nextUtcMidnight(ms: number): number {
  return (Math.floor(ms / DAY_MS) + 1) * DAY_MS;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar day written `YYYY-MM-DD` (`2026-13-01` and `2026-02-30` are not). */
export function isUtcDay(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = DAY_RE.exec(v);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  return d <= days;
}

const INSTANT_RE = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z$/;

/** An ISO instant in UTC as `toISOString` writes it (`2026-10-12T00:00:00.000Z`; the fraction optional). */
export function isIsoInstant(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = INSTANT_RE.exec(v);
  return m !== null && isUtcDay(m[1]);
}

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

/** Micro-USD as dollars and cents (`$4.88`; `$0.00`; `<$0.01` below half a cent; half a cent rounds up). */
export function formatUsd(microUsd: number): string {
  if (!Number.isFinite(microUsd) || microUsd <= 0) return '$0.00';
  if (microUsd < 5_000) return '<$0.01';
  const cents = Math.floor((microUsd + 5_000) / 10_000);
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

/** `gemini-3.8-flash` → `Gemini 3.8 Flash` (OpenCode's model name, the card's secondary text). */
export function geminiDisplayName(model: string): string {
  return model
    .split('-')
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}

// ---------------------------------------------------------------------------
// `GET /_/api/me` `ai` (spec §13.17 Dashboard and admin)
// ---------------------------------------------------------------------------

const isMicro = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const PROBLEM_CODES: readonly string[] = ['budget-user', 'budget-total', 'off'];

function isLastError(v: unknown): v is NonNullable<CloudAiInfo['lastError']> {
  const e = v as Record<string, unknown> | null;
  return !!e && typeof e === 'object' && isAiRefusalCode(e.code) && isAiText(e.text) && isIsoInstant(e.at);
}

/** Whether a value is a well-formed `CloudAiInfo` (a page drops a malformed `ai` and keeps the rest of `/me`). */
export function isCloudAiInfo(v: unknown): v is CloudAiInfo {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (!isAiModel(o.model) || !isMicro(o.usedMicroUsd) || !isMicro(o.budgetMicroUsd) || !isIsoInstant(o.resetsAt)) return false;
  if (o.problem !== undefined) {
    const p = o.problem as Record<string, unknown> | null;
    if (!p || typeof p !== 'object' || !PROBLEM_CODES.includes(p.code as string) || !isAiText(p.text)) return false;
  }
  return o.lastError === undefined || isLastError(o.lastError);
}

/** `/me` `ai.models`: 1 to 4 well-formed models, none twice, the first one `model`. */
function isCloudAiModels(v: unknown, model: string): v is CloudAiModel[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > 4) return false;
  const seen = new Set<string>();
  for (const m of v as unknown[]) {
    if (!m || typeof m !== 'object') return false;
    const o = m as Record<string, unknown>;
    if (!isAiModel(o.model) || seen.has(o.model) || !isAiThinking(o.thinking)) return false;
    if (o.note !== undefined && (o.note === '' || !isAiText(o.note, 80))) return false;
    if (o.costFactor !== undefined && !(typeof o.costFactor === 'number' && Number.isFinite(o.costFactor) && o.costFactor >= 1)) return false;
    if (o.blocked !== undefined && o.blocked !== 'user' && o.blocked !== 'total') return false;
    seen.add(o.model);
  }
  return (v[0] as CloudAiModel).model === model;
}

const LOCAL_STATES: readonly unknown[] = ['ready', 'starting', 'off'];

/** A local model's id and name, as `/me`, the start options and `AgentCliInfo.halugraphAi.local` carry them. */
export function isAiLocalNamed(v: unknown): v is { model: string; name: string } {
  const o = v as Record<string, unknown> | null;
  return !!o && typeof o === 'object' && isAiLocalModel(o.model) && isAiText(o.name, AI_LOCAL_NAME_MAX) && o.name !== '';
}

/** `/me` `ai.local`. */
function isCloudAiLocal(v: unknown): v is CloudAiLocal {
  if (!isAiLocalNamed(v)) return false;
  const o = v as Partial<CloudAiLocal>;
  return LOCAL_STATES.includes(o.state) && (o.lastError === undefined || isLastError(o.lastError));
}

/**
 * `/me`'s `ai` as a page may use it: null when malformed (`isCloudAiInfo`). Malformed `models` or a malformed `local` alone
 * are left out, so neither hides the budget or the other.
 */
export function cloudAiInfoOf(v: unknown): CloudAiInfo | null {
  if (!isCloudAiInfo(v)) return null;
  const badModels = 'models' in v && !isCloudAiModels(v.models, v.model);
  const badLocal = 'local' in v && !isCloudAiLocal(v.local);
  if (!badModels && !badLocal) return v;
  const out = { ...v };
  if (badModels) delete out.models;
  if (badLocal) delete out.local;
  return out;
}
