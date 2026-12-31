/**
 * halugraph AI's shared rules (spec §13.17 Errors, Metering): texts, error bodies, OpenCode's retry and
 * overflow rules, the meter's arithmetic, days, prices and the model name.
 */
import type { CloudAiInfo } from './cloudApi';
import {
  AI_BUDGET_TOTAL_TEXT,
  AI_BUDGET_USER_TEXT,
  AI_DEFAULT_MODEL,
  AI_DIR_IN_CONTAINER,
  AI_FORWARD_PORT,
  AI_LOCAL_MAX_OUTPUT_TOKENS,
  AI_LOCAL_MODEL_RE,
  AI_LOCAL_PATH,
  AI_LOCAL_PROVIDER_ID,
  AI_LOCAL_SERVED_RE,
  AI_MODEL_RE,
  AI_OFF_TEXT,
  AI_PROVIDER_ID,
  AI_REFUSAL_CODES,
  AI_REFUSALS,
  AI_SOCKET_IN_CONTAINER,
  AI_THINKING_LEVELS,
  aiBudgetRequestText,
  aiErrorBody,
  aiLocalModelId,
  aiModelQuotaText,
  aiModelText,
  aiTooBigText,
  cloudAiInfoOf,
  costBoundMicroUsd,
  costMicroUsd,
  formatUsd,
  geminiDisplayName,
  HALUGRAPH_AI,
  isAiChoiceId,
  isAiLocalModel,
  isAiModel,
  isAiModelList,
  isAiThinking,
  isCloudAiInfo,
  isIsoInstant,
  isUtcDay,
  maxTokens,
  minReserveMicroUsd,
  nextUtcMidnight,
  OPENCODE_NO_BODY_OVERFLOW,
  OPENCODE_OVERFLOW_PATTERNS,
  OPENCODE_RETRY_PATTERNS,
  opencodeRetriesOrCompacts,
  priceFor,
  usageFromMetadata,
  utcDay,
  type AiPrice,
  type AiRefusalCode,
  type AiTokens,
} from './halugraphAi';
import { makeRng } from './testHelpers';

const MIB = 2 ** 20;
const ZERO: AiTokens = { prompt: 0, cached: 0, candidates: 0, thoughts: 0, toolPrompt: 0, audioPrompt: 0, audioCached: 0 };
/**
 * Google's paid Standard tier for gemini-3.8-flash (spec §13.17 Configuration): pico-USD per token = USD per 1M × 1e6.
 */
const P2026: AiPrice = { model: 'gemini-3.8-flash', from: '2026-09-02', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 };
const P2027: AiPrice = { model: 'gemini-3.8-flash', from: '2027-01-01', inputPico: 1_500_000, outputPico: 7_500_000, cachedInputPico: 150_000, audioInputPico: 1_500_000 };
/** A Gemini model's price from USD per 1M tokens (Google's paid Standard tier, read 2026-12-30), audio as text. */
const usd = (model: string, from: string, input: number, output: number, cached: number, cacheWrite?: number): AiPrice => ({
  model,
  from,
  inputPico: Math.round(input * 1e6),
  outputPico: Math.round(output * 1e6),
  cachedInputPico: Math.round(cached * 1e6),
  audioInputPico: Math.round(input * 1e6),
  ...(cacheWrite === undefined ? {} : { cacheWritePico: Math.round(cacheWrite * 1e6) }),
});
const HELIUM = usd('gemini-helium', '2026-12-18', 1.5, 7.5, 0.075);
const NEON = usd('gemini-4-neon', '2026-11-18', 3, 15, 0.15);
const CARBON = usd('gemini-4-carbon', '2026-12-01', 4, 20, 0.2);
/** From 2027-01-12 a cache write costs 1.25 times the input price on all Gemini 4 models, Helium included. */
const HELIUM_W = usd('gemini-helium', '2027-01-12', 1.5, 7.5, 0.075, 1.875);
const NEON_W = usd('gemini-4-neon', '2027-01-12', 3, 15, 0.15, 3.75);
const CARBON_W = usd('gemini-4-carbon', '2027-01-12', 4, 20, 0.2, 5);

/**
 * Spec §13.17 Errors' table, copied: [HTTP, status, retried by OpenCode, text]. A change of the table must change this
 * copy.
 */
const TABLE: Record<AiRefusalCode, [number, string, boolean, string]> = {
  'budget-user': [403, 'PERMISSION_DENIED', false, 'Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.'],
  'budget-total': [403, 'PERMISSION_DENIED', false, "halugraph AI has used today's budget for everyone; it resets at 00:00 UTC."],
  'budget-request': [403, 'PERMISSION_DENIED', false, 'This step needs more of your halugraph AI budget than you have left today. Start a new session (/new) to send less, or use your own AI.'],
  'not-allowed': [403, 'PERMISSION_DENIED', false, 'halugraph AI is not available to your account. You can still use your own AI.'],
  off: [403, 'PERMISSION_DENIED', false, 'halugraph AI is off on this site right now. You can still use your own AI.'],
  key: [403, 'PERMISSION_DENIED', false, 'This halugraph AI key is not valid in this workspace. Start OpenCode with halugraph AI from the Agent panel.'],
  'upstream-quota': [403, 'PERMISSION_DENIED', false, "halugraph AI has reached Google's daily limit for this site; it comes back by 08:00 UTC. You can still use your own AI."],
  request: [400, 'INVALID_ARGUMENT', false, 'halugraph AI does not take this request.'],
  'upstream-refused': [400, 'FAILED_PRECONDITION', false, "halugraph AI is not working right now: Google did not accept this site's request. The site's operator can see this. You can still use your own AI."],
  'upstream-invalid': [400, 'INVALID_ARGUMENT', false, 'Gemini: the request was not accepted.'],
  model: [404, 'NOT_FOUND', false, 'halugraph AI offers gemini-3.8-flash only.'],
  route: [404, 'NOT_FOUND', false, 'halugraph AI offers generateContent and streamGenerateContent only.'],
  'too-big': [413, 'INVALID_ARGUMENT', false, 'This request is bigger than the 50 MiB halugraph AI takes.'],
  busy: [503, 'UNAVAILABLE', true, 'halugraph AI is busy. OpenCode retries a few times; if it stops, send your message again in a minute.'],
  unreachable: [503, 'UNAVAILABLE', true, 'halugraph AI cannot be reached right now (it may be restarting). OpenCode retries a few times; if it stops, send your message again in a minute, or use your own AI.'],
  'upstream-rate': [429, 'RESOURCE_EXHAUSTED', true, 'Gemini is at its rate limit for halugraph AI right now. OpenCode retries a few times; if it stops, send your message again in a minute.'],
  'upstream-busy': [503, 'UNAVAILABLE', true, 'Gemini is not answering right now. OpenCode retries a few times; if it stops, send your message again in a minute.'],
};
const CODES = Object.keys(TABLE) as AiRefusalCode[];

// ---------------------------------------------------------------------------------------------------------------
// OpenCode 1.19.6's rules (tag v1.19.6), as fixtures copied BYTE FOR BYTE from its source (spec §13.17 Errors):
//   packages/opencode/src/session/retry.ts:33-41 — RETRYABLE_MESSAGE_PATTERNS, matched against the message AND the raw
//     response body (`retryable`, :85-100); plus the status rule: @ai-sdk/provider src/errors/api-call-error.ts:28-32
//     `isRetryable` (408 | 409 | 429 | ≥ 500) or a status ≥ 500;
//   packages/llm/src/provider-error.ts:4-34 — the context-overflow `patterns`, :36 `exclusions`, :38-40
//     `isContextOverflow` (with its "(no body)" rule), applied to the message (provider/error.ts:175, which also
//     makes `statusCode === 413` an overflow) and to the raw body (llm/src/route/executor.ts:262).
// ---------------------------------------------------------------------------------------------------------------
const RETRYABLE_MESSAGE_PATTERNS: readonly RegExp[] = [
  /429|500|502|503|504|524/i,
  /rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,
  /overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/i,
  /terminated|fetch failed|failed to fetch|network[-_\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i,
  /^timeout$|\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b/i,
  /try your request again|retry your request|resource exhausted|resource_exhausted/i,
  /\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/i,
];
const OVERFLOW_PATTERNS: readonly RegExp[] = [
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
const OVERFLOW_EXCLUSIONS: readonly RegExp[] = [/^(throttling error|service unavailable):/i, /rate limit/i, /too many requests/i];
const isContextOverflow = (message: string) =>
  !OVERFLOW_EXCLUSIONS.some((pattern) => pattern.test(message)) &&
  (OVERFLOW_PATTERNS.some((pattern) => pattern.test(message)) || /^4(00|13)\s*(status code)?\s*\(no body\)/i.test(message));

function retriedByOpenCode(status: number, body: string): boolean {
  const message = (JSON.parse(body) as { error: { message: string } }).error.message;
  if (status === 408 || status === 409 || status === 429 || status >= 500) return true;
  return RETRYABLE_MESSAGE_PATTERNS.some((p) => p.test(message) || p.test(body));
}
/** Whether OpenCode compacts: a 413, or the message or the raw body reads as an overflow. */
function isOverflow(status: number, message: string, body = ''): boolean {
  return status === 413 || isContextOverflow(message) || isContextOverflow(body);
}

describe('halugraph AI constants', () => {
  it('names, ports and paths', () => {
    expect(HALUGRAPH_AI).toBe('halugraph AI');
    expect(AI_PROVIDER_ID).toBe('halugraph');
    expect(AI_FORWARD_PORT).toBe(7078);
    expect(AI_SOCKET_IN_CONTAINER).toBe('/run/halugraph/ai/gemini.sock');
    expect(AI_DIR_IN_CONTAINER).toBe('/tmp/halugraph-ai');
    expect(AI_DEFAULT_MODEL).toBe('gemini-3.8-flash');
    expect([...AI_REFUSAL_CODES].sort()).toEqual([...CODES].sort());
  });
});

describe('isAiModelList', () => {
  it('1 to 4 model ids, none twice, the default first', () => {
    const [a, b, c, d, e] = ['gemini-a', 'gemini-b', 'gemini-c', 'gemini-d', 'gemini-e'];
    for (const v of [[a], [a, b], [a, b, c, d]]) expect(isAiModelList(v, a), v.join()).toBe(true);
    for (const v of [[], [b, a], [a, a], [a, 'x'], [a, b, c, d, e], a, null, undefined, { 0: a, length: 1 }]) expect(isAiModelList(v, a), JSON.stringify(v)).toBe(false);
  });
});

describe('the refusal texts (spec §13.17 Errors)', () => {
  it('the approved texts, verbatim', () => {
    expect(AI_BUDGET_USER_TEXT).toBe('Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.');
    expect(AI_BUDGET_TOTAL_TEXT).toBe("halugraph AI has used today's budget for everyone; it resets at 00:00 UTC.");
    expect(AI_REFUSALS['budget-user'].text).toBe(AI_BUDGET_USER_TEXT);
    expect(AI_REFUSALS['budget-total'].text).toBe(AI_BUDGET_TOTAL_TEXT);
    expect(AI_OFF_TEXT).toBe(AI_REFUSALS.off.text);
  });

  it.each(CODES)('%s: HTTP, status, retried and text as the table', (code) => {
    const [http, status, retried, text] = TABLE[code];
    expect(AI_REFUSALS[code]).toEqual({ http, status, retried, text });
  });

  it.each(CODES)('%s: "halugraph" lower-case, no money amount', (code) => {
    const text = AI_REFUSALS[code].text!;
    expect(text).not.toMatch(/Halugraph|HALUGRAPH/);
    expect(text).not.toContain('$');
    expect(text).not.toMatch(/\bUSD\b/);
  });

  it('the texts of the configured model and size', () => {
    expect(aiModelText('gemini-3.8-flash')).toBe(TABLE.model[3]);
    expect(aiModelText('gemini-4-flash')).toBe('halugraph AI offers gemini-4-flash only.');
    expect(aiTooBigText(50 * MIB)).toBe(TABLE['too-big'][3]);
    expect(aiTooBigText(1 * MIB)).toBe('This request is bigger than the 1 MiB halugraph AI takes.');
    expect(aiTooBigText(100 * MIB)).toBe('This request is bigger than the 100 MiB halugraph AI takes.');
    // a size that is not whole MiB is rounded down (the cap is never overstated)
    expect(aiTooBigText(50 * MIB + 1)).toBe(TABLE['too-big'][3]);
  });
});

describe('the texts of a site that offers several models (spec §13.17 Errors)', () => {
  const USER_NONE = TABLE['budget-request'][3];
  const TOTAL_NONE = "This step needs more than is left of halugraph AI's budget for everyone today. Start a new session (/new) to send less, or use your own AI.";
  const named = { model: 'gemini-4-carbon', cheaper: 'gemini-helium' };

  it('aiModelText: one model as before (also as a list), two, three; none', () => {
    const tail = 'Choose one with /models; if it is not there, restart your workspace.';
    expect(aiModelText(['gemini-3.8-flash'])).toBe(TABLE.model[3]);
    expect(aiModelText(['gemini-helium', 'gemini-4-carbon'])).toBe(`halugraph AI offers gemini-helium and gemini-4-carbon only. ${tail}`);
    expect(aiModelText(['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon'])).toBe(`halugraph AI offers gemini-helium, gemini-4-neon and gemini-4-carbon only. ${tail}`);
    expect(aiModelText([])).toBe('halugraph AI does not offer this model.');
    // one name OpenCode would retry leaves all of them out
    expect(aiModelText(['gemini-helium', 'gemini-5-0524'])).toBe('halugraph AI does not offer this model.');
  });

  it('aiBudgetRequestText: the user or everyone, with and without a cheaper model', () => {
    expect(aiBudgetRequestText('user')).toBe(USER_NONE);
    expect(aiBudgetRequestText('user', named)).toBe(
      'This step needs more of your halugraph AI budget than you have left today with Gemini 4 Carbon. Choose Gemini Helium (/models), start a new session (/new) to send less, or use your own AI.',
    );
    expect(aiBudgetRequestText('total')).toBe(TOTAL_NONE);
    expect(aiBudgetRequestText('total', named)).toBe(
      "This step needs more than is left of halugraph AI's budget for everyone today with Gemini 4 Carbon. Choose Gemini Helium (/models), start a new session (/new) to send less, or use your own AI.",
    );
    for (const bad of [{ ...named, model: 'gemini-5-0524' }, { ...named, cheaper: 'gemini-5-0524' }]) {
      expect(aiBudgetRequestText('user', bad)).toBe(USER_NONE);
      expect(aiBudgetRequestText('total', bad)).toBe(TOTAL_NONE);
    }
  });

  it("aiModelQuotaText: Google's daily limit is the model's, not the site's", () => {
    const rest = "has reached Google's daily limit for this site; it comes back by 08:00 UTC. Choose another model (/models) or use your own AI.";
    expect(aiModelQuotaText('gemini-4-carbon')).toBe(`Gemini 4 Carbon ${rest}`);
    expect(aiModelQuotaText('gemini-5-0524')).toBe(`This Gemini model ${rest}`);
  });

  it('OpenCode neither retries nor compacts on any of them, and none names money', () => {
    const names = ['gemini-helium', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-5-0524', 'gemini-4-500k', 'gemini-exp-1429'];
    for (const a of names) {
      const texts: [AiRefusalCode, string][] = [['upstream-quota', aiModelQuotaText(a)]];
      for (const b of names) {
        texts.push(['model', aiModelText([a, b])], ['model', aiModelText([a, 'gemini-3.8-flash', b])]);
        for (const of of ['user', 'total'] as const) texts.push(['budget-request', aiBudgetRequestText(of)], ['budget-request', aiBudgetRequestText(of, { model: a, cheaper: b })]);
      }
      for (const [code, text] of texts) {
        const http = AI_REFUSALS[code].http;
        const body = aiErrorBody(code, text);
        expect(retriedByOpenCode(http, body), text).toBe(false);
        expect(isOverflow(http, text, body), text).toBe(false);
        expect(opencodeRetriesOrCompacts(text, body), text).toBe(false);
        expect(text).not.toMatch(/\$|\bUSD\b|Halugraph/);
      }
    }
  });
});

describe('aiErrorBody (spec §13.17 Errors)', () => {
  it.each(CODES)('%s: Google’s error shape with an ErrorInfo of domain halugraph', (code) => {
    const [http, status, , text] = TABLE[code];
    const body = aiErrorBody(code);
    expect(JSON.parse(body)).toEqual({
      error: {
        code: http,
        message: text,
        status,
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: `cloud-ai-${code}`, domain: 'halugraph' }],
      },
    });
    // one line: what the forwarder writes after its headers, and what a JSON-lines reader can take
    expect(body).not.toContain('\n');
  });

  it('a custom message replaces the default; control characters are removed, line breaks and tabs become spaces', () => {
    const msg = (b: string) => (JSON.parse(b) as { error: { message: string } }).error.message;
    expect(msg(aiErrorBody('request', 'halugraph AI does not take "contents[].parts[].videoMetadata"'))).toBe('halugraph AI does not take "contents[].parts[].videoMetadata"');
    expect(msg(aiErrorBody('upstream-invalid', 'Gemini: line one\nline two\tend'))).toBe('Gemini: line one line two end');
    expect(msg(aiErrorBody('request', 'a\u0000b\u001b[31mc\u007fd\u0085e\u009bf'))).toBe('ab[31mcdef');
    expect(msg(aiErrorBody('request', ' \r\n padded \r\n '))).toBe('padded');
    // nothing left → the default
    expect(msg(aiErrorBody('busy', ''))).toBe(TABLE.busy[3]);
    expect(msg(aiErrorBody('busy', '\u0000\u0001'))).toBe(TABLE.busy[3]);
    // unicode survives
    expect(msg(aiErrorBody('request', 'Gemini: ünïcödé 名前 \u{1F600}'))).toBe('Gemini: ünïcödé 名前 \u{1F600}');
  });

  it('the HTTP status in the body can follow the answer (405 for route, 408 for busy); status and reason stay', () => {
    const route = JSON.parse(aiErrorBody('route', undefined, 405)) as { error: { code: number; status: string; details: { reason: string }[] } };
    expect(route.error.code).toBe(405);
    expect(route.error.status).toBe('NOT_FOUND');
    expect(route.error.details[0].reason).toBe('cloud-ai-route');
    expect((JSON.parse(aiErrorBody('busy', undefined, 408)) as { error: { code: number } }).error.code).toBe(408);
  });
});

describe("OpenCode 1.19.6's retry and overflow rules (spec §13.17 Errors)", () => {
  it.each(CODES)('%s: retried by OpenCode exactly when the table says so', (code) => {
    expect(retriedByOpenCode(AI_REFUSALS[code].http, aiErrorBody(code))).toBe(TABLE[code][2]);
  });

  it('the other answers of the same codes, and the texts of other models and sizes', () => {
    expect(retriedByOpenCode(405, aiErrorBody('route', undefined, 405))).toBe(false);
    expect(retriedByOpenCode(408, aiErrorBody('busy', undefined, 408))).toBe(true);
    for (const m of ['gemini-3.8-flash', 'gemini-4-pro-preview', 'gemini-2-5-flash']) expect(retriedByOpenCode(404, aiErrorBody('model', aiModelText(m))), m).toBe(false);
    // a model name cloud.yaml accepts with a digit run OpenCode retries (0524, 500, 1429): the text leaves the name out
    for (const m of ['gemini-2.5-flash-preview-0524', 'gemini-3-flash-500k', 'gemini-exp-1429', 'gemini-5029-flash']) {
      expect(isAiModel(m), m).toBe(true);
      const body = aiErrorBody('model', aiModelText(m));
      expect(retriedByOpenCode(404, body) || isOverflow(404, aiModelText(m), body), m).toBe(false);
      expect(opencodeRetriesOrCompacts(aiModelText(m), body), m).toBe(false);
      expect(aiModelText(m), m).toBe('halugraph AI does not offer this model.');
    }
    for (const mb of [1, 2, 5, 42, 50, 99, 100]) {
      const text = aiTooBigText(mb * MIB);
      expect(retriedByOpenCode(413, aiErrorBody('too-big', text)), text).toBe(false);
    }
  });

  it.each(CODES)('%s: an overflow for OpenCode only when it is too-big (413)', (code) => {
    expect(isOverflow(AI_REFUSALS[code].http, AI_REFUSALS[code].text!)).toBe(code === 'too-big');
    // the text alone never reads as an overflow: only the 413 status makes OpenCode compact
    expect(isOverflow(400, AI_REFUSALS[code].text!)).toBe(false);
  });

  it('no code but too-big answers 413', () => {
    expect(CODES.filter((c) => AI_REFUSALS[c].http === 413)).toEqual(['too-big']);
  });

  it("the runtime lists are OpenCode's, byte for byte; the check is never laxer than OpenCode", () => {
    expect(OPENCODE_RETRY_PATTERNS.map(String)).toEqual(RETRYABLE_MESSAGE_PATTERNS.map(String));
    expect(OPENCODE_OVERFLOW_PATTERNS.map(String)).toEqual(OVERFLOW_PATTERNS.map(String));
    expect(String(OPENCODE_NO_BODY_OVERFLOW)).toBe(String(/^4(00|13)\s*(status code)?\s*\(no body\)/i));
    // Google texts the real OpenCode retries (retry.ts) or compacts on (provider-error.ts), as a 400 passes them on
    const enumEcho = (v: string) => `Invalid value at 'safety_settings[0].category' (type.googleapis.com/google.ai.generativelanguage.v1beta.HarmCategory), "${v}"`;
    const opencodeActs = [
      enumEcho('server_error'),
      enumEcho('internal_error'),
      enumEcho('service_unavailable'),
      enumEcho('provider-returned-error'),
      'Could not resolve the file: getaddrinfo failed',
      'network_error while reading the tool schema',
      'The connection lost its state.',
      'The stream time out was reached.',
      'try again later',
      'Socket hang up',
      'The input token count (1048577) exceeds the maximum number of tokens allowed (1048576).',
      'request_too_large',
      'Request body too large.', // (this one and the next: since OpenCode 1.19)
      'Multimodal data size is too large',
      'exceeds the limit of 7',
      'Please reduce the length of the messages.',
      'The prompt has 1,200,000 tokens, but the configured context size is 1,048,576 tokens.',
      'model_context_window_exceeded',
      '400 status code (no body)',
    ];
    for (const m of opencodeActs) {
      const body = aiErrorBody('upstream-invalid', m);
      expect(retriedByOpenCode(400, body) || isOverflow(400, m, body), `OpenCode acts on: ${m}`).toBe(true);
      expect(opencodeRetriesOrCompacts(m, body), m).toBe(true);
    }
    // halugraph AI's own phrases of the same kinds (stricter than OpenCode: never passed on either)
    for (const m of ['This request is too large for the model', 'bad gateway', 'gateway timeout', 'connection reset by peer', 'write EPIPE', 'the call timed out', 'timeout', 'the context window is full', 'The prompt is too long.', 'The input is too long.']) {
      expect(opencodeRetriesOrCompacts(m, aiErrorBody('upstream-invalid', m)), m).toBe(true);
    }
    // texts neither OpenCode nor the check acts on
    for (const m of ['Gemini: Requests ending with a model turn are not supported', 'x', 'Please use a valid role: user, model.', AI_REFUSALS['upstream-invalid'].text!]) {
      const body = aiErrorBody('upstream-invalid', m);
      expect(retriedByOpenCode(400, body) || isOverflow(400, m, body), m).toBe(false);
      expect(opencodeRetriesOrCompacts(m, body), m).toBe(false);
    }
    // the raw body counts too: a lone surrogate before a digit is escaped into a retry digit run
    const sneaky = 'bad field \uDC50' + '0 here';
    expect(/429|500|502|503|504|524/.test(sneaky)).toBe(false);
    expect(opencodeRetriesOrCompacts(sneaky, aiErrorBody('upstream-invalid', sneaky))).toBe(true);
    expect(opencodeRetriesOrCompacts(AI_REFUSALS['upstream-invalid'].text!, aiErrorBody('upstream-invalid'))).toBe(false);
  });

  it('seeded: whenever OpenCode retries or compacts on a text built of its own phrases, so does the check', () => {
    const SEED = 20261012;
    const rng = makeRng(SEED);
    const words = ['Gemini:', 'the', 'request', 'server_error', 'Internal Server Error', 'network-error', 'read timed out', 'connection error', 'upstream connect', 'failed to fetch', 'reset before headers', 'eai_again', 'ENOTFOUND', 'input token count 9 exceeds the maximum', 'maximum prompt length is 12', 'exceeded model token limit', 'context length is only 8 tokens', 'context_length_exceeded', 'rate limit', 'too many requests', 'service unavailable:', 'field', '7', 'model', 'value', 'is', 'not', 'valid'];
    for (let i = 0; i < 2000; i++) {
      const n = 1 + rng.int(6);
      const m = Array.from({ length: n }, () => words[rng.int(words.length)]).join(' ');
      const body = aiErrorBody('upstream-invalid', m);
      if (retriedByOpenCode(400, body) || isOverflow(400, m, body)) expect(opencodeRetriesOrCompacts(m, body), `seed ${SEED} round ${i}: ${m}`).toBe(true);
    }
  });

  it('the fixtures themselves: a 429 body is retried even with a 4xx status, an overflow phrase compacts', () => {
    const quota = JSON.stringify({ error: { code: 403, message: AI_BUDGET_USER_TEXT, status: 'RESOURCE_EXHAUSTED' } });
    expect(retriedByOpenCode(403, quota)).toBe(true);
    expect(retriedByOpenCode(400, JSON.stringify({ error: { code: 400, message: 'try again later', status: 'X' } }))).toBe(true);
    expect(isOverflow(400, 'The input token count (1048577) exceeds the maximum number of tokens allowed (1048576).')).toBe(true);
    expect(isOverflow(400, 'prompt exceeds the limit of 1048576 tokens')).toBe(true);
    // OpenCode's exclusions: a rate limit text is never an overflow
    expect(isOverflow(400, 'rate limit: too many tokens')).toBe(false);
  });
});

describe('usageFromMetadata / maxTokens (spec §13.17 Metering)', () => {
  it('reads the full shape', () => {
    expect(
      usageFromMetadata({
        promptTokenCount: 100_000,
        cachedContentTokenCount: 40_000,
        candidatesTokenCount: 1_500,
        thoughtsTokenCount: 500,
        toolUsePromptTokenCount: 30,
        totalTokenCount: 102_030,
        promptTokensDetails: [
          { modality: 'TEXT', tokenCount: 90_000 },
          { modality: 'AUDIO', tokenCount: 7_000 },
          { modality: 'IMAGE', tokenCount: 3_000 },
        ],
        cacheTokensDetails: [{ modality: 'AUDIO', tokenCount: 2_000 }, { modality: 'TEXT', tokenCount: 38_000 }],
      }),
    ).toEqual({ prompt: 100_000, cached: 40_000, candidates: 1_500, thoughts: 500, toolPrompt: 30, audioPrompt: 7_000, audioCached: 2_000 });
  });

  it('missing fields are 0; an empty object is all zeros', () => {
    expect(usageFromMetadata({})).toEqual(ZERO);
    expect(usageFromMetadata({ promptTokenCount: 12 })).toEqual({ ...ZERO, prompt: 12 });
  });

  it('a non-object is null', () => {
    for (const v of [null, undefined, 0, 12, 'x', true, [], [1, 2]]) expect(usageFromMetadata(v), JSON.stringify(v)).toBeNull();
  });

  it('bad numbers: negative, NaN and non-numbers → 0; fractions round up; above 2^31 (and Infinity) → 2^31', () => {
    const one = (v: unknown) => usageFromMetadata({ promptTokenCount: v })!.prompt;
    expect(one(-1)).toBe(0);
    expect(one(-0.5)).toBe(0);
    expect(one(Number.NaN)).toBe(0);
    expect(one('123')).toBe(0);
    expect(one(null)).toBe(0);
    expect(one(true)).toBe(0);
    expect(one({})).toBe(0);
    expect(one(1.2)).toBe(2);
    expect(one(0.000001)).toBe(1);
    expect(one(2 ** 31)).toBe(2 ** 31);
    expect(one(2 ** 31 + 1)).toBe(2 ** 31);
    expect(one(Number.MAX_SAFE_INTEGER * 4)).toBe(2 ** 31);
    expect(one(Number.POSITIVE_INFINITY)).toBe(2 ** 31);
    expect(one(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  it('the AUDIO entries: summed, capped, malformed entries ignored', () => {
    const u = usageFromMetadata({
      promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 5 }, { modality: 'AUDIO', tokenCount: 6.5 }, { modality: 'AUDIO' }, { modality: 'audio', tokenCount: 99 }, null, 'AUDIO', { modality: 'AUDIO', tokenCount: -3 }],
      cacheTokensDetails: { modality: 'AUDIO', tokenCount: 9 },
    })!;
    expect(u.audioPrompt).toBe(12);
    expect(u.audioCached).toBe(0);
    expect(usageFromMetadata({ promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 2 ** 31 }, { modality: 'AUDIO', tokenCount: 2 ** 31 }] })!.audioPrompt).toBe(2 ** 31);
  });

  it('maxTokens is element-wise; null first gives the second', () => {
    const a: AiTokens = { prompt: 10, cached: 5, candidates: 1, thoughts: 0, toolPrompt: 3, audioPrompt: 0, audioCached: 9 };
    const b: AiTokens = { prompt: 4, cached: 7, candidates: 20, thoughts: 2, toolPrompt: 1, audioPrompt: 8, audioCached: 0 };
    expect(maxTokens(a, b)).toEqual({ prompt: 10, cached: 7, candidates: 20, thoughts: 2, toolPrompt: 3, audioPrompt: 8, audioCached: 9 });
    expect(maxTokens(b, a)).toEqual(maxTokens(a, b));
    expect(maxTokens(null, b)).toEqual(b);
    expect(maxTokens(null, b)).not.toBe(b);
    // a non-monotone stream (prompt high early, candidates high late) keeps the max of each field
    let running: AiTokens | null = null;
    for (const t of [{ ...ZERO, prompt: 900, candidates: 1 }, { ...ZERO, prompt: 10, candidates: 50 }, { ...ZERO, prompt: 0, candidates: 400 }]) running = maxTokens(running, t);
    expect(running).toEqual({ ...ZERO, prompt: 900, candidates: 400 });
  });
});

describe('costMicroUsd (spec §13.17 Metering)', () => {
  it('the worked example: 100 000 prompt (40 000 cached), 1 500 out, 500 thinking at 2026 prices → 55 500 µUSD', () => {
    expect(costMicroUsd({ ...ZERO, prompt: 100_000, cached: 40_000, candidates: 1_500, thoughts: 500 }, P2026)).toBe(55_500);
    expect(costMicroUsd({ ...ZERO, prompt: 100_000, cached: 40_000, candidates: 1_500, thoughts: 500 }, P2027)).toBe(111_000);
  });

  it('audio input is priced by audioInputPico (cached audio at the cached price)', () => {
    const p = { ...P2026, audioInputPico: 2_000_000 };
    // 1 000 prompt of which 400 audio (100 of it cached), 200 cached in all: text 1000 − 200 − 300 = 500
    const t = { ...ZERO, prompt: 1_000, cached: 200, audioPrompt: 400, audioCached: 100 };
    const pico = 500 * 750_000 + 300 * 2_000_000 + 200 * 75_000;
    expect(costMicroUsd(t, p)).toBe(Math.ceil(pico / 1e6));
    expect(costMicroUsd({ ...ZERO, toolPrompt: 1_000 }, P2026)).toBe(750);
  });

  it('rounds up to the next µUSD: 1 token at $0.075 / 1M → 1 µUSD', () => {
    expect(costMicroUsd({ ...ZERO, prompt: 1 }, { ...P2026, inputPico: 75_000 })).toBe(1);
    expect(costMicroUsd({ ...ZERO, prompt: 1, cached: 1 }, P2026)).toBe(1);
    expect(costMicroUsd(ZERO, P2026)).toBe(0);
  });

  it('exact for the largest counts (BigInt): 2^31 prompt tokens at $1000 / 1M', () => {
    const p = { ...P2026, inputPico: 1_000_000_000, outputPico: 1_000_000_000, cachedInputPico: 1_000_000_000, audioInputPico: 1_000_000_000 };
    expect(costMicroUsd({ ...ZERO, prompt: 2 ** 31 }, p)).toBe(2_147_483_648_000);
    const all = { prompt: 2 ** 31, cached: 0, candidates: 2 ** 31, thoughts: 2 ** 31, toolPrompt: 2 ** 31, audioPrompt: 0, audioCached: 0 };
    expect(costMicroUsd(all, p)).toBe(4 * 2_147_483_648_000);
    // one pico above a whole µUSD still rounds up (a float sum would lose it)
    expect(costMicroUsd({ ...ZERO, prompt: 2 ** 31, candidates: 1 }, { ...p, outputPico: 1 })).toBe(2_147_483_648_001);
  });

  it('inconsistent counts never go negative (cached above prompt, cached audio above audio)', () => {
    // 1M cached tokens at $0.075 / 1M: the text part is 0, not negative
    expect(costMicroUsd({ ...ZERO, prompt: 10, cached: 1_000_000 }, P2026)).toBe(75_000);
    // 1M text tokens at $0.75 / 1M: the uncached audio is 0, not negative
    expect(costMicroUsd({ ...ZERO, prompt: 1_000_000, audioPrompt: 10, audioCached: 500 }, P2026)).toBe(750_000);
  });

  it('seeded property: never lower when a billed count grows; a cache hit never costs more; never above the all-at-the-dearest bound', () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const rng = makeRng(seed);
      const n = (max: number) => rng.int(max + 1);
      for (let i = 0; i < 400; i++) {
        const price: AiPrice = { model: 'gemini-3.8-flash', from: '2026-01-01', inputPico: 1 + n(2e9), outputPico: 1 + n(2e9), cachedInputPico: 0, audioInputPico: 1 + n(2e9) };
        price.cachedInputPico = n(price.inputPico);
        // Google's counts are consistent: audio ⊂ prompt, cached audio ⊂ cached ⊂ prompt
        const prompt = n(2 ** 31);
        const audioPrompt = n(prompt);
        const audioCached = n(audioPrompt);
        const audioIn = audioPrompt - audioCached;
        const cached = audioCached + n(prompt - audioIn - audioCached);
        const t: AiTokens = { prompt, cached, candidates: n(2 ** 31), thoughts: n(2 ** 20), toolPrompt: n(2 ** 20), audioPrompt, audioCached };
        const c = costMicroUsd(t, price);
        const at = `seed ${seed} #${i} ${JSON.stringify({ t, price })}`;
        expect(c, at).toBeGreaterThanOrEqual(0);
        expect(Number.isSafeInteger(c), at).toBe(true);
        for (const k of ['prompt', 'candidates', 'thoughts', 'toolPrompt'] as const) {
          const more = { ...t, [k]: t[k] + 1 + n(1000) };
          expect(costMicroUsd(more, price), `${at} +${k}`).toBeGreaterThanOrEqual(c);
        }
        if (t.prompt - t.cached - audioIn >= 1 && price.cachedInputPico <= price.inputPico) {
          expect(costMicroUsd({ ...t, cached: t.cached + 1 }, price), `${at} +cached`).toBeLessThanOrEqual(c);
        }
        const dearIn = BigInt(Math.max(price.inputPico, price.audioInputPico, price.cachedInputPico));
        const bound = (BigInt(t.prompt + t.toolPrompt) * dearIn + BigInt(t.candidates + t.thoughts) * BigInt(price.outputPico) + 999_999n) / 1_000_000n;
        expect(BigInt(c) <= bound, `${at} bound`).toBe(true);
      }
    }
  });
});

describe('cache writes (spec §13.17 Metering): input not read from the cache costs the dearer of the input and the write price', () => {
  it('a typical step: 50 000 cached, 10 000 new, 1 000 out', () => {
    const t = { ...ZERO, prompt: 60_000, cached: 50_000, candidates: 600, thoughts: 400 };
    expect(costMicroUsd(t, HELIUM)).toBe(26_250);
    expect(costMicroUsd(t, HELIUM_W)).toBe(30_000);
    expect(costMicroUsd(t, CARBON)).toBe(70_000);
    expect(costMicroUsd(t, CARBON_W)).toBe(80_000);
  });

  it('audio not cached costs at least the write price; a dearer audio price stays; tool prompts stay at the input price', () => {
    const t = { ...ZERO, prompt: 1_000, audioPrompt: 1_000 };
    expect(costMicroUsd(t, CARBON_W)).toBe(5_000);
    expect(costMicroUsd(t, { ...CARBON_W, audioInputPico: 9_000_000 })).toBe(9_000);
    expect(costMicroUsd({ ...ZERO, toolPrompt: 1_000 }, CARBON_W)).toBe(4_000);
    expect(costMicroUsd({ ...ZERO, prompt: 1_000, cached: 1_000 }, CARBON_W)).toBe(200);
  });

  it('a write price below the input price changes nothing', () => {
    const t = { ...ZERO, prompt: 90_000, cached: 1_000, candidates: 77, audioPrompt: 500 };
    const p = { ...CARBON, cacheWritePico: 1 };
    expect(costMicroUsd(t, p)).toBe(costMicroUsd(t, CARBON));
    expect(minReserveMicroUsd(p, 32_000)).toBe(minReserveMicroUsd(CARBON, 32_000));
    expect(costBoundMicroUsd(90_000, 77, p)).toBe(costBoundMicroUsd(90_000, 77, CARBON));
  });
});

describe('costBoundMicroUsd (spec §13.17 The bound and admission)', () => {
  it('the input at the dearest input price, the output at its price, rounded up', () => {
    expect(costBoundMicroUsd(100_000, 32_000, P2026)).toBe(195_000);
    expect(costBoundMicroUsd(1_000, 0, { ...P2026, audioInputPico: 2_000_000 })).toBe(2_000);
    expect(costBoundMicroUsd(1_000, 0, { ...P2026, cachedInputPico: 3_000_000 })).toBe(3_000);
    expect(costBoundMicroUsd(1, 0, { ...P2026, inputPico: 1, cachedInputPico: 1, audioInputPico: 1 })).toBe(1);
    expect(costBoundMicroUsd(0.2, -5, P2026)).toBe(1);
    // 500 000 tokens not cached, and a nearly full context
    expect(costBoundMicroUsd(500_000, 32_000, CARBON_W)).toBe(3_140_000);
    expect(costBoundMicroUsd(500_000, 32_000, HELIUM_W)).toBe(1_177_500);
    expect(costBoundMicroUsd(1_048_576, 32_000, CARBON_W)).toBe(5_882_880);
  });

  it('seeded property: no usage within the bound costs more than the bound, whatever the prices', () => {
    for (const seed of [11, 12, 13, 14, 15, 16]) {
      const rng = makeRng(seed);
      const n = (max: number) => rng.int(max + 1);
      for (let i = 0; i < 400; i++) {
        const price: AiPrice = { model: 'gemini-x', from: '2026-01-01', inputPico: 1 + n(1e9), outputPico: 1 + n(1e9), cachedInputPico: 1 + n(1e9), audioInputPico: 1 + n(1e9) };
        if (rng.chance(0.7)) price.cacheWritePico = 1 + n(1e9);
        const input = n(2 ** 21);
        const out = n(65_536);
        const prompt = n(input);
        const cached = n(prompt);
        const audioPrompt = n(prompt);
        const candidates = n(out);
        const t: AiTokens = { prompt, cached, candidates, thoughts: n(out - candidates), toolPrompt: n(input - prompt), audioPrompt, audioCached: Math.max(n(Math.min(audioPrompt, cached)), audioPrompt - (prompt - cached)) };
        const at = `seed ${seed} #${i} ${JSON.stringify({ t, price })}`;
        const c = costMicroUsd(t, price);
        expect(c, at).toBeLessThanOrEqual(costBoundMicroUsd(input, out, price));
        const { cacheWritePico: _, ...without } = price;
        expect(c, at).toBeGreaterThanOrEqual(costMicroUsd(t, without));
      }
    }
  });
});

describe('priceFor (spec §13.17 Configuration)', () => {
  const OTHER: AiPrice = { ...P2026, model: 'gemini-4-flash', from: '2026-10-01', inputPico: 9, outputPico: 9, cachedInputPico: 9, audioInputPico: 9 };
  const prices = [P2026, P2027, OTHER];

  it('the last entry of that model whose from is on or before the day', () => {
    expect(priceFor(prices, 'gemini-3.8-flash', '2026-10-11')).toBe(P2026);
    expect(priceFor(prices, 'gemini-3.8-flash', '2026-12-31')).toBe(P2026);
    expect(priceFor(prices, 'gemini-3.8-flash', '2027-01-01')).toBe(P2027);
    expect(priceFor(prices, 'gemini-3.8-flash', '2031-05-05')).toBe(P2027);
  });

  it('on a from day → that entry; before the first → null', () => {
    expect(priceFor(prices, 'gemini-3.8-flash', '2026-09-02')).toBe(P2026);
    expect(priceFor(prices, 'gemini-3.8-flash', '2026-09-01')).toBeNull();
  });

  it("another model's entries are ignored; an unknown model or an empty list → null", () => {
    expect(priceFor(prices, 'gemini-4-flash', '2026-10-11')).toBe(OTHER);
    expect(priceFor(prices, 'gemini-4-flash', '2026-09-30')).toBeNull();
    expect(priceFor([OTHER], 'gemini-3.8-flash', '2027-06-01')).toBeNull();
    expect(priceFor(prices, 'gemini-5', '2027-06-01')).toBeNull();
    expect(priceFor([], 'gemini-3.8-flash', '2027-06-01')).toBeNull();
  });

  it('does not depend on the order of the list', () => {
    expect(priceFor([P2027, OTHER, P2026], 'gemini-3.8-flash', '2026-12-31')).toBe(P2026);
    expect(priceFor([P2027, OTHER, P2026], 'gemini-3.8-flash', '2027-01-01')).toBe(P2027);
  });
});

describe('utcDay / nextUtcMidnight', () => {
  it('fixed instants: the last millisecond of a day and the first of the next', () => {
    expect(utcDay(1_791_763_199_999)).toBe('2026-10-11'); // 2026-10-11T23:59:59.999Z
    expect(utcDay(1_791_763_200_000)).toBe('2026-10-12'); // 2026-10-12T00:00:00.000Z
    expect(utcDay(1_798_761_599_999)).toBe('2026-12-31');
    expect(utcDay(1_798_761_600_000)).toBe('2027-01-01');
    expect(utcDay(1_835_438_400_000)).toBe('2028-02-29');
    expect(utcDay(0)).toBe('1970-01-01');
    expect(utcDay(-1)).toBe('1969-12-31');
    expect(nextUtcMidnight(1_791_763_199_999)).toBe(1_791_763_200_000);
    expect(nextUtcMidnight(1_791_763_200_000)).toBe(1_791_849_600_000);
    expect(nextUtcMidnight(-1)).toBe(0);
  });

  it('the same under a time zone far east and far west of UTC (a local-time slip shows on any machine)', () => {
    const saved = process.env.TZ;
    try {
      for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'UTC']) {
        process.env.TZ = tz;
        expect(utcDay(1_791_763_199_999), tz).toBe('2026-10-11');
        expect(utcDay(1_791_763_200_000), tz).toBe('2026-10-12');
        expect(nextUtcMidnight(1_791_763_199_999), tz).toBe(1_791_763_200_000);
      }
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });

  it('seeded property: equal to the ISO date of the instant, from 1900 to 2400', () => {
    const rng = makeRng(17);
    const lo = Date.UTC(1900, 0, 1);
    const hi = Date.UTC(2400, 0, 1);
    for (let i = 0; i < 5000; i++) {
      const ms = lo + Math.floor(rng.next() * (hi - lo));
      const at = `seed 17 #${i} ms ${ms}`;
      expect(utcDay(ms), at).toBe(new Date(ms).toISOString().slice(0, 10));
      const next = nextUtcMidnight(ms);
      expect(next > ms && next - ms <= 86_400_000 && next % 86_400_000 === 0, at).toBe(true);
      expect(utcDay(next - 1), at).toBe(utcDay(ms));
    }
  });
});

describe('isUtcDay / isIsoInstant', () => {
  it('a real calendar day YYYY-MM-DD: months, month lengths and the Gregorian leap rules (4, 100, 400)', () => {
    for (const d of ['2026-10-11', '2026-01-31', '2026-12-31', '2028-02-29', '2000-02-29', '2400-02-29', '1600-02-29', '0000-01-01']) expect(isUtcDay(d), d).toBe(true);
    for (const d of ['2026-13-01', '2026-00-10', '2026-10-00', '2026-02-29', '2026-04-31', '2026-02-30', '2100-02-29', '1900-02-29', '2200-02-29', '2026-1-01', '2026-10-1', ' 2026-10-11', '2026-10-11T00:00:00Z', '20261011', '']) {
      expect(isUtcDay(d), d).toBe(false);
    }
    for (const v of [null, undefined, 20261011, new Date(0), ['2026-10-11']]) expect(isUtcDay(v), String(v)).toBe(false);
    // seeded: the same as the calendar of Date.UTC for every day of 1600–2400
    const SEED = 1011;
    const rng = makeRng(SEED);
    for (let i = 0; i < 3000; i++) {
      const y = 1600 + rng.int(801);
      const m = 1 + rng.int(12);
      const d = 1 + rng.int(31);
      const text = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const real = new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d;
      expect(isUtcDay(text), `seed ${SEED} #${i} ${text}`).toBe(real);
    }
  });

  it('an ISO instant in UTC as toISOString writes it, on a real day', () => {
    for (const t of ['2026-10-12T00:00:00.000Z', '2026-10-12T23:59:59Z', '2000-02-29T12:00:00.5Z', '2026-10-12T00:00:00.123456789Z']) expect(isIsoInstant(t), t).toBe(true);
    for (const t of ['2026-10-12T24:00:00.000Z', '2026-10-12T00:60:00Z', '2100-02-29T00:00:00Z', '2026-10-12T00:00:00.000+00:00', '2026-10-12 00:00:00Z', '2026-10-12T00:00:00.0123456789Z', '2026-10-12']) {
      expect(isIsoInstant(t), t).toBe(false);
    }
  });
});

describe('minReserveMicroUsd (spec §13.17 One request, step 10)', () => {
  it('maxOutputTokens × output + 4 096 × input', () => {
    expect(minReserveMicroUsd(P2026, 32_000)).toBe(123_072);
    expect(minReserveMicroUsd(P2027, 32_000)).toBe(246_144);
    expect(minReserveMicroUsd({ ...P2026, inputPico: 1, outputPico: 1 }, 1)).toBe(1);
  });

  it.each([
    ['Helium', HELIUM, 246_144],
    ['Helium with cache writes', HELIUM_W, 247_680],
    ['Neon', NEON, 492_288],
    ['Neon with cache writes', NEON_W, 495_360],
    ['Carbon', CARBON, 656_384],
    ['Carbon with cache writes', CARBON_W, 660_480],
  ] as const)('%s', (_name, price, micro) => {
    expect(minReserveMicroUsd(price, 32_000)).toBe(micro);
  });
});

describe('formatUsd', () => {
  it('cents, "<$0.01" for a little, half a cent rounds up', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(1)).toBe('<$0.01');
    expect(formatUsd(4_999)).toBe('<$0.01');
    expect(formatUsd(5_000)).toBe('$0.01');
    expect(formatUsd(14_999)).toBe('$0.01');
    expect(formatUsd(420_000)).toBe('$0.42');
    expect(formatUsd(4_875_000)).toBe('$4.88');
    expect(formatUsd(5_000_000)).toBe('$5.00');
    expect(formatUsd(15_000_000)).toBe('$15.00');
    expect(formatUsd(100_000_000_000)).toBe('$100000.00');
  });

  it('a negative or non-finite amount reads $0.00', () => {
    expect(formatUsd(-1)).toBe('$0.00');
    expect(formatUsd(Number.NaN)).toBe('$0.00');
    expect(formatUsd(Number.POSITIVE_INFINITY)).toBe('$0.00');
  });
});

describe('geminiDisplayName', () => {
  it('capitalises the words', () => {
    expect(geminiDisplayName('gemini-3.8-flash')).toBe('Gemini 3.8 Flash');
    expect(geminiDisplayName('gemini-3-pro-preview')).toBe('Gemini 3 Pro Preview');
    expect(geminiDisplayName('gemini-3.8-flash-lite')).toBe('Gemini 3.8 Flash Lite');
    expect(geminiDisplayName('gemini-helium')).toBe('Gemini Helium');
    expect(geminiDisplayName('gemini-4-carbon')).toBe('Gemini 4 Carbon');
  });
});

describe('AI_MODEL_RE / isAiModel (spec §13.17 Configuration)', () => {
  it('accepts Gemini model ids', () => {
    for (const m of ['gemini-3.8-flash', 'gemini-3-pro-preview', 'gemini-x', 'gemini-2.5-flash-lite-preview-09-2025']) {
      expect(AI_MODEL_RE.test(m), m).toBe(true);
      expect(isAiModel(m), m).toBe(true);
    }
    const longest = 'gemini-' + 'a'.repeat(57);
    expect(longest).toHaveLength(64);
    expect(AI_MODEL_RE.test(longest)).toBe(true);
  });

  it('refuses everything else, 65 characters included', () => {
    for (const m of ['models/gemini-3.8-flash', 'gemini-', 'Gemini-3', 'gemini-3.8-flash/../x', "gemini-3'x", 'gemini-3..8', 'gemini-3.8-', 'gemini--3', 'claude-x', 'gemini 3', 'gemini-3\n', ' gemini-3', 'gemini-3.8-flash?alt=sse', 'gemini-3.8-flash:generateContent', 'gemini-ü', '', 'gemini-' + 'a'.repeat(58)]) {
      expect(AI_MODEL_RE.test(m), JSON.stringify(m)).toBe(false);
      expect(isAiModel(m), JSON.stringify(m)).toBe(false);
    }
    for (const v of [undefined, null, 42, ['gemini-3']]) expect(isAiModel(v)).toBe(false);
  });
});

describe('the local model\'s ids (spec §13.17 The local model)', () => {
  const NAME = 'qwen4-35b-a3b';

  it('the constants of the format', () => {
    expect(AI_LOCAL_PROVIDER_ID).toBe('halugraph-local');
    expect(AI_LOCAL_PROVIDER_ID).not.toBe(AI_PROVIDER_ID);
    expect(AI_LOCAL_PATH).toBe('/local/v1/chat/completions');
    expect(AI_LOCAL_MAX_OUTPUT_TOKENS).toBe(32_000);
  });

  it('an id is local- and the served name: every served name makes one, at most 64 characters', () => {
    for (const served of [NAME, 'x', 'llama-3.3', '7b', 'geminix', 'a'.repeat(58)]) {
      expect(AI_LOCAL_SERVED_RE.test(served), served).toBe(true);
      expect(isAiLocalModel(aiLocalModelId(served)), served).toBe(true);
    }
    expect(aiLocalModelId(NAME)).toBe(`local-${NAME}`);
    expect(aiLocalModelId('a'.repeat(58))).toHaveLength(64);
  });

  it('refuses everything else: other prefixes, paths, shell words, capitals, line breaks, 65 characters', () => {
    for (const served of ['', 'gemini-3.8-flash', 'local-x', 'Qwen4', 'a/b', 'a b', "a'b", 'a$b', 'a*', 'a|b', 'a..b', 'a-', '-a', 'a_b', 'a:b', 'a\n', 'ü', 'a'.repeat(59)]) {
      expect(AI_LOCAL_SERVED_RE.test(served), JSON.stringify(served)).toBe(false);
      expect(isAiLocalModel(aiLocalModelId(served)), JSON.stringify(served)).toBe(false);
    }
    for (const v of [NAME, 'local', 'local-', 'Local-x', ' local-x', 'local-x\n', 'halugraph-local/x', undefined, null, 4, ['local-x'], { length: 1 }]) expect(isAiLocalModel(v), JSON.stringify(v)).toBe(false);
  });

  it('no id is both Gemini and local; a choice is either', () => {
    const rng = makeRng(20261231);
    const parts = ['gemini', 'local', 'gemini-', 'local-', '3.8', 'flash', '-', '.', 'x', 'A', '/', ' '];
    for (let i = 0; i < 5000; i++) {
      const id = Array.from({ length: 1 + rng.int(6) }, () => parts[rng.int(parts.length)]).join('');
      const both = [isAiModel(id), isAiLocalModel(id)];
      expect(both, `seed 20261231 round ${i}: ${id}`).not.toEqual([true, true]);
      expect(isAiChoiceId(id), id).toBe(both.includes(true));
    }
    expect(isAiChoiceId('gemini-3.8-flash')).toBe(true);
    expect(isAiChoiceId(aiLocalModelId(NAME))).toBe(true);
    for (const v of [NAME, 'claude-x', '', null, undefined, 1, ['gemini-x']]) expect(isAiChoiceId(v)).toBe(false);
  });

  it('a list of Gemini models and the Gemini rule never take a local id', () => {
    const id = aiLocalModelId(NAME);
    expect(isAiModel(id)).toBe(false);
    expect(isAiModelList([id], id)).toBe(false);
    expect(isAiModelList(['gemini-x', id], 'gemini-x')).toBe(false);
    expect(AI_LOCAL_MODEL_RE.test('gemini-3.8-flash')).toBe(false);
  });
});

describe('isAiThinking', () => {
  it("Gemini's five levels, lower case only", () => {
    expect(AI_THINKING_LEVELS).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh']);
    for (const t of AI_THINKING_LEVELS) expect(isAiThinking(t)).toBe(true);
    for (const v of ['', 'max', 'HIGH', 'none', null, undefined, 3, ['low']]) expect(isAiThinking(v)).toBe(false);
  });
});

describe('isCloudAiInfo (spec §13.17 Dashboard and admin)', () => {
  const ok: CloudAiInfo = { model: 'gemini-3.8-flash', usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' };

  it('accepts the shape, with and without problem and lastError', () => {
    expect(isCloudAiInfo(ok)).toBe(true);
    expect(isCloudAiInfo({ ...ok, problem: { code: 'budget-user', text: AI_BUDGET_USER_TEXT } })).toBe(true);
    expect(isCloudAiInfo({ ...ok, problem: { code: 'off', text: AI_OFF_TEXT }, lastError: { code: 'budget-request', text: 'x', at: '2026-10-11T10:00:00.000Z' } })).toBe(true);
  });

  it('refuses a malformed one', () => {
    const bad: unknown[] = [
      null,
      [],
      'x',
      { ...ok, model: 'models/x' },
      { ...ok, usedMicroUsd: -1 },
      { ...ok, usedMicroUsd: 1.5 },
      { ...ok, budgetMicroUsd: '5' },
      { ...ok, resetsAt: 12 },
      { ...ok, resetsAt: 'tomorrow' },
      { ...ok, problem: { code: 'key', text: 'x' } },
      { ...ok, problem: { code: 'off' } },
      { ...ok, problem: { code: 'off', text: 'x'.repeat(501) } },
      { ...ok, lastError: { code: 'nope', text: 'x', at: '2026-10-11T10:00:00.000Z' } },
      { ...ok, lastError: { code: 'busy', text: 'a\u0000b', at: '2026-10-11T10:00:00.000Z' } },
      { ...ok, lastError: { code: 'busy', text: 'x', at: 'yesterday' } },
    ];
    for (const v of bad) expect(isCloudAiInfo(v), JSON.stringify(v)).toBe(false);
  });
});

describe('cloudAiInfoOf (spec §13.17 Dashboard and admin): a bad list of models never hides the budget', () => {
  const ok: CloudAiInfo = { model: 'gemini-helium', usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-12-31T00:00:00.000Z' };
  const helium = { model: 'gemini-helium', thinking: 'medium' };
  const carbon = { model: 'gemini-4-carbon', thinking: 'medium' };

  it('without models, and with well-formed ones: everything is kept', () => {
    for (const v of [
      ok,
      { ...ok, problem: { code: 'off', text: AI_OFF_TEXT } },
      { ...ok, models: [helium] },
      { ...ok, models: [{ ...helium, costFactor: 1 }, { ...carbon, note: 'strongest reasoning', costFactor: 2.7, blocked: 'user' }] },
      { ...ok, models: [helium, { ...carbon, thinking: 'xhigh', note: 'x'.repeat(80), blocked: 'total' }, { ...carbon, model: 'gemini-4-neon' }, { ...carbon, model: 'gemini-3.8-flash' }] },
    ])
      expect(cloudAiInfoOf(v), JSON.stringify(v)).toEqual(v);
  });

  it('malformed models: a copy without them', () => {
    const bad: unknown[] = [
      null,
      {},
      'gemini-helium',
      [],
      [helium, carbon, { ...carbon, model: 'gemini-a' }, { ...carbon, model: 'gemini-b' }, { ...carbon, model: 'gemini-c' }],
      [helium, helium],
      [carbon, helium], // the first is `model`
      [helium, null],
      [helium, { ...carbon, model: 'models/x' }],
      [helium, { ...carbon, thinking: 'max' }],
      [helium, { model: 'gemini-4-carbon' }],
      ...['', 'x'.repeat(81), 'a\nb', 7].map((note) => [helium, { ...carbon, note }]),
      ...[0.9, Number.NaN, Number.POSITIVE_INFINITY, '2'].map((costFactor) => [helium, { ...carbon, costFactor }]),
      ...['everyone', true, null].map((blocked) => [helium, { ...carbon, blocked }]),
    ];
    for (const models of bad) {
      const v = Object.freeze({ ...ok, models });
      const got = cloudAiInfoOf(v);
      expect(got, JSON.stringify(models)).toEqual(ok);
      expect(got).not.toHaveProperty('models');
    }
  });

  const local = { model: 'local-test-35b', name: 'Test 35B', state: 'ready' };
  const lastError = { code: 'off', text: 'x', at: '2026-12-30T10:00:00.000Z' };

  it('a well-formed local model is kept, beside any problem of Gemini\'s; a malformed one goes alone', () => {
    for (const state of ['ready', 'starting', 'off']) expect(cloudAiInfoOf({ ...ok, models: [helium], local: { ...local, state } })).toEqual({ ...ok, models: [helium], local: { ...local, state } });
    const used = { ...ok, problem: { code: 'budget-user', text: 'x' }, local: { ...local, name: 'x'.repeat(40), lastError } };
    expect(cloudAiInfoOf(used)).toEqual(used);
    const bad: unknown[] = [
      null,
      [],
      'local-test-35b',
      { ...local, model: 'gemini-helium' },
      { ...local, model: 'test-35b' },
      { ...local, name: '' },
      { ...local, name: 'x'.repeat(41) },
      { ...local, name: 'a\nb' },
      { ...local, state: 'used-up' },
      { model: local.model, name: local.name },
      { ...local, lastError: { ...lastError, code: 'nope' } },
      { ...local, lastError: null },
    ];
    for (const b of bad) {
      expect(cloudAiInfoOf(Object.freeze({ ...ok, models: [helium], local: b })), JSON.stringify(b)).toStrictEqual({ ...ok, models: [helium] });
      expect(cloudAiInfoOf({ ...ok, models: [], local: b })).toStrictEqual(ok);
    }
    expect(cloudAiInfoOf({ ...ok, models: [], local })).toStrictEqual({ ...ok, local });
  });

  it('a malformed rest is null, whatever the models', () => {
    for (const v of [null, undefined, 'x', [], { ...ok, usedMicroUsd: -1 }, { ...ok, model: 'x', models: [helium] }]) expect(cloudAiInfoOf(v)).toBeNull();
  });
});
