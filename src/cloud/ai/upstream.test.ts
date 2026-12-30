/**
 * halugraph AI's upstream call (spec §13.17 Forwarding, Mapping Google's answers): `callGemini` over
 * `node:http(s).request` — the exact headers, the slices with backpressure, the address family, no redirect ever
 * followed — and `classifyGoogleError`, Google's answers mapped to halugraph AI's refusals.
 *
 * NEVER a real Google call: the only upstream here is the fake Gemini (src/cloud/testing/fakeGemini.ts) or a local
 * listener on 127.0.0.1; a suite-wide spy fails on any `http(s).request` to a host that is not loopback.
 */
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_EXTRA_OVERFLOW_PATTERNS, AI_EXTRA_RETRY_PATTERNS, AI_REFUSALS, aiErrorBody, OPENCODE_OVERFLOW_PATTERNS, OPENCODE_RETRY_PATTERNS, opencodeRetriesOrCompacts } from '../../shared/halugraphAi';
import { isLoopbackHost } from '../loopback';
import {
  apiKeyInvalid400,
  FAKE_GEMINI_KEY,
  invalidArgument400,
  quota429PerDay,
  rpm429,
  spendCap429,
  startFakeGemini,
  unavailable503,
  type FakeGemini,
  type FakeGeminiErrorReply,
} from '../testing/fakeGemini';
import { callGemini, classifyGoogleError, cleanGoogleMessage, GeminiCallError, GOOGLE_GEMINI_ORIGIN, upstreamOriginProblem, type CallGeminiOptions } from './upstream';

// ---------------------------------------------------------------------------------------------------------------
// Never a real call (spec §13.11): every request this suite makes goes to a loopback host
// ---------------------------------------------------------------------------------------------------------------

const realHttpRequest = http.request;
const realHttpsRequest = https.request;
const offLoopback: string[] = [];
function hostOf(args: unknown[]): string {
  const [a, b] = args;
  if (typeof a === 'string' || a instanceof URL) return new URL(String(a)).hostname;
  const o = (a ?? b ?? {}) as { hostname?: string; host?: string };
  return String(o.hostname ?? o.host ?? 'localhost');
}
function guard(real: typeof http.request) {
  return ((...args: unknown[]) => {
    const host = hostOf(args);
    if (!isLoopbackHost(host)) {
      offLoopback.push(host);
      throw new Error(`a test reached for ${host}: never a real Google call (spec §13.11)`);
    }
    return (real as (...a: unknown[]) => http.ClientRequest)(...args);
  }) as typeof http.request;
}
beforeAll(() => {
  vi.spyOn(http, 'request').mockImplementation(guard(realHttpRequest));
  vi.spyOn(https, 'request').mockImplementation(guard(realHttpsRequest as typeof http.request) as typeof https.request);
});
afterAll(() => {
  vi.restoreAllMocks();
  expect(offLoopback).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

const MODEL = 'gemini-3.8-flash';
const BODY = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 32000 } };

function slicesOf(o: unknown, parts = 3): Buffer[] {
  const raw = Buffer.from(JSON.stringify(o));
  const out: Buffer[] = [];
  const step = Math.ceil(raw.length / parts);
  for (let i = 0; i < raw.length; i += step) out.push(raw.subarray(i, i + step));
  return out;
}

let fake: FakeGemini;
let agent: http.Agent;
beforeEach(async () => {
  fake = await startFakeGemini();
  agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
});
afterEach(async () => {
  agent.destroy();
  await fake.close();
});

function opts(o: Partial<CallGeminiOptions> = {}): CallGeminiOptions {
  return {
    origin: fake.url,
    family: 4,
    key: FAKE_GEMINI_KEY,
    model: MODEL,
    method: 'streamGenerateContent',
    body: slicesOf(BODY),
    signal: new AbortController().signal,
    headersMs: 5_000,
    agent,
    version: '1.2.3',
    ...o,
  };
}

function readAll(res: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    res.on('data', (c: Buffer) => parts.push(c));
    res.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    res.on('error', reject);
    res.on('aborted', () => reject(new Error('aborted')));
  });
}

/** Google's error JSON as the fake writes it (src/cloud/testing/fakeGemini.ts `errorJson`). */
function googleBody(r: FakeGeminiErrorReply): string {
  const details: unknown[] = [...(r.error.details ?? [])];
  if (r.error.reason) details.push({ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: r.error.reason, domain: 'googleapis.com' });
  return JSON.stringify({ error: { code: r.status, message: r.error.message, status: r.error.status, details } });
}
const plain = (status: number, googleStatus: string, message: string, extra: unknown[] = []) => JSON.stringify({ error: { code: status, message, status: googleStatus, details: extra } });

/** A local listener that records every connection and request (the redirect's target). */
async function listener(): Promise<{ url: string; connections: number; requests: string[]; close(): Promise<void> }> {
  const s = {
    connections: 0,
    requests: [] as string[],
    url: '',
    close: (): Promise<void> => Promise.resolve(),
  };
  const server = http.createServer((req, res) => {
    s.requests.push(`${req.method} ${req.url}`);
    res.end('{}');
  });
  server.on('connection', () => s.connections++);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  s.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  s.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return s;
}

// OpenCode 1.19.6 retries a message matching this (session/retry.ts, the first RETRYABLE_MESSAGE_PATTERNS entry;
// the full fixture is in src/shared/halugraphAi.test.ts).
const RETRY_DIGITS = /429|500|502|503|504|524/;

// ---------------------------------------------------------------------------------------------------------------
// 1. The request: exact headers, the slices, backpressure
// ---------------------------------------------------------------------------------------------------------------

describe('callGemini: the request (spec §13.17 Forwarding)', () => {
  it('sends exactly content-type, content-length, x-goog-api-key and user-agent (plus Node’s host / connection), and the slices in order', async () => {
    const body = slicesOf({ ...BODY, systemInstruction: { parts: [{ text: 'ü — ✓' }] } }, 5);
    const res = await callGemini(opts({ body }));
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream');
    await readAll(res);
    expect(fake.requests).toHaveLength(1);
    const r = fake.requests[0];
    expect(r.method).toBe('POST');
    expect(r.path).toBe(`/v1beta/models/${MODEL}:streamGenerateContent`);
    expect(r.query).toEqual({ alt: 'sse' });
    expect(Object.keys(r.headers).sort()).toEqual(['connection', 'content-length', 'content-type', 'host', 'user-agent', 'x-goog-api-key']);
    expect(r.headers['content-type']).toBe('application/json');
    expect(r.headers['x-goog-api-key']).toBe(FAKE_GEMINI_KEY);
    expect(r.headers['user-agent']).toBe('halugraph-ai/1.2.3');
    expect(r.headers['content-length']).toBe(String(Buffer.concat(body).length));
    expect(r.raw.equals(Buffer.concat(body))).toBe(true);
  });

  it('generateContent and countTokens: no query', async () => {
    for (const method of ['generateContent', 'countTokens'] as const) {
      const res = await callGemini(opts({ method }));
      expect(res.statusCode).toBe(200);
      await readAll(res);
    }
    expect(fake.requests.map((r) => [r.path, r.query])).toEqual([
      [`/v1beta/models/${MODEL}:generateContent`, {}],
      [`/v1beta/models/${MODEL}:countTokens`, {}],
    ]);
  });

  it('an empty body is sent with content-length 0', async () => {
    const res = await callGemini(opts({ method: 'countTokens', body: [] }));
    await readAll(res);
    expect(fake.requests[0].headers['content-length']).toBe('0');
    expect(fake.requests[0].bodyBytes).toBe(0);
  });

  it('writes the slices with backpressure: a slow reader is never sent more than one slice ahead', async () => {
    // a reader that does not read for 150 ms, then reads everything
    let got: Buffer = Buffer.alloc(0);
    const server = http.createServer((req, res) => {
      req.pause();
      setTimeout(() => {
        const parts: Buffer[] = [];
        req.on('data', (c: Buffer) => parts.push(c));
        req.on('end', () => {
          got = Buffer.concat(parts);
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"totalTokens":1}');
        });
        req.resume();
      }, 150);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const SLICE = 256 * 1024;
    const body = Array.from({ length: 24 }, (_, i) => Buffer.alloc(SLICE, 0x61 + (i % 26)));
    let maxBuffered = 0;
    const spy = vi.mocked(http.request);
    const before = spy.getMockImplementation()!;
    spy.mockImplementationOnce(((...args: unknown[]) => {
      const req = (before as (...a: unknown[]) => http.ClientRequest)(...args);
      const write = req.write.bind(req) as (...a: unknown[]) => boolean;
      req.write = ((...a: unknown[]) => {
        const ok = write(...a);
        maxBuffered = Math.max(maxBuffered, req.writableLength);
        return ok;
      }) as typeof req.write;
      return req;
    }) as typeof http.request);
    try {
      const res = await callGemini(opts({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, method: 'countTokens', body }));
      expect(await readAll(res)).toBe('{"totalTokens":1}');
      expect(got.equals(Buffer.concat(body))).toBe(true);
      // without waiting for drain, all 24 slices (6 MiB) would sit in the request's buffer at once
      expect(maxBuffered).toBeLessThanOrEqual(2 * SLICE);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('onSent is called once the last slice was written, before the answer of a hanging upstream', async () => {
    fake.script({ hang: true });
    const ac = new AbortController();
    let sent = 0;
    const p = callGemini(opts({ signal: ac.signal, onSent: () => sent++ }));
    await vi.waitFor(() => expect(sent).toBe(1));
    ac.abort();
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GeminiCallError);
    expect((e as GeminiCallError).sent).toBe(true);
    expect((e as GeminiCallError).code).toBe('aborted');
  });

  it('times out when the headers do not come within headersMs (sent: true)', async () => {
    fake.script({ hang: true });
    const e = await callGemini(opts({ headersMs: 150 })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GeminiCallError);
    expect((e as GeminiCallError).code).toBe('timeout');
    expect((e as GeminiCallError).sent).toBe(true);
    await vi.waitFor(() => expect(fake.requests[0]?.aborted).toBe(true));
  });

  it('a refused connection rejects with sent: false', async () => {
    const l = await listener();
    const url = l.url;
    await l.close();
    const e = await callGemini(opts({ origin: url })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GeminiCallError);
    expect((e as GeminiCallError).sent).toBe(false);
    expect((e as GeminiCallError).code).toBe('ECONNREFUSED');
  });

  it('an already aborted signal never connects', async () => {
    const ac = new AbortController();
    ac.abort();
    const e = await callGemini(opts({ signal: ac.signal })).catch((x: unknown) => x);
    expect((e as GeminiCallError).code).toBe('aborted');
    expect((e as GeminiCallError).sent).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.requests).toHaveLength(0);
  });

  it('aborting after the headers ends the answer (the broker’s client went away)', async () => {
    fake.script({ chunks: ['a', 'b', 'c', 'd'], delayMs: 200 });
    const ac = new AbortController();
    const res = await callGemini(opts({ signal: ac.signal }));
    const closed = new Promise<void>((resolve) => res.on('close', () => resolve()));
    res.resume();
    ac.abort();
    await closed;
    await vi.waitFor(() => expect(fake.requests[0].aborted).toBe(true));
  });

  it('refuses a model outside AI_MODEL_RE, a method it does not know and an origin with a path', async () => {
    await expect(callGemini(opts({ model: 'models/gemini-3.8-flash' }))).rejects.toThrow(/model/);
    await expect(callGemini(opts({ model: 'gemini-3.8-flash:countTokens?x' }))).rejects.toThrow(/model/);
    await expect(callGemini(opts({ method: 'embedContent' as never }))).rejects.toThrow(/method/);
    await expect(callGemini(opts({ origin: fake.url + '/v1beta' }))).rejects.toThrow(/origin/);
    await expect(callGemini(opts({ origin: 'ftp://127.0.0.1' }))).rejects.toThrow(/origin/);
    expect(fake.requests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 2. Redirects are never followed
// ---------------------------------------------------------------------------------------------------------------

describe('callGemini: no redirect is ever followed', () => {
  for (const status of [301, 302, 303, 307, 308] as const) {
    it(`${status} to a second listener: the listener gets nothing; upstream-refused with an admin notice`, async () => {
      const second = await listener();
      try {
        fake.script({ redirect: `${second.url}/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`, status });
        const res = await callGemini(opts());
        expect(res.statusCode).toBe(status);
        const body = await readAll(res);
        const c = classifyGoogleError(res.statusCode!, body);
        expect(c.code).toBe('upstream-refused');
        expect(c.notice).toBe('Google answered with a redirect');
        await new Promise((r) => setTimeout(r, 100));
        expect(second.connections).toBe(0);
        expect(second.requests).toEqual([]);
      } finally {
        await second.close();
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// 3. The address family
// ---------------------------------------------------------------------------------------------------------------

describe('callGemini: the address family', () => {
  it('passes family 6 / 4 to http.request, with the dedicated agent and the origin’s host', async () => {
    const spy = vi.mocked(http.request);
    for (const family of [6, 4] as const) {
      spy.mockClear();
      const res = await callGemini(opts({ family }));
      await readAll(res);
      expect(spy).toHaveBeenCalledTimes(1);
      const o = spy.mock.calls[0][0] as http.RequestOptions;
      expect(o.family).toBe(family);
      expect(o.agent).toBe(agent);
      expect(o.hostname).toBe('127.0.0.1');
      expect(o.port).toBe(fake.port);
    }
  });

  it('an https origin goes through https.request with the family (no connection: the stub throws first)', async () => {
    const spy = vi.mocked(https.request);
    const before = spy.getMockImplementation()!;
    let seen: https.RequestOptions | undefined;
    spy.mockImplementationOnce(((o: https.RequestOptions) => {
      seen = o;
      throw new Error('stub: no connection');
    }) as typeof https.request);
    try {
      const e = await callGemini(opts({ origin: 'https://127.0.0.1:1', family: 6, agent: new https.Agent() })).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      expect(seen?.family).toBe(6);
      expect(seen?.hostname).toBe('127.0.0.1');
      expect(seen?.path).toBe(`/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`);
      expect(seen?.method).toBe('POST');
    } finally {
      spy.mockImplementation(before);
    }
  });

  it('an IPv6 literal origin loses its brackets for the hostname', async () => {
    const spy = vi.mocked(https.request);
    const before = spy.getMockImplementation()!;
    let seen: https.RequestOptions | undefined;
    spy.mockImplementationOnce(((o: https.RequestOptions) => {
      seen = o;
      throw new Error('stub: no connection');
    }) as typeof https.request);
    try {
      await callGemini(opts({ origin: 'https://[::1]:8443', family: 6, agent: new https.Agent() })).catch(() => undefined);
      expect(seen?.hostname).toBe('::1');
      expect(seen?.port).toBe(8443);
    } finally {
      spy.mockImplementation(before);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 4. classifyGoogleError (spec §13.17 Mapping Google's answers)
// ---------------------------------------------------------------------------------------------------------------

describe("classifyGoogleError (spec §13.17 Mapping Google's answers)", () => {
  it('429 with a per-day QuotaFailure → upstream-quota with a notice (even though its text says "billing details")', () => {
    const c = classifyGoogleError(429, googleBody(quota429PerDay()));
    expect(c.code).toBe('upstream-quota');
    expect(c.notice).toMatch(/daily/);
    expect(c.googleStatus).toBe('RESOURCE_EXHAUSTED');
    expect(c.retryAfterSec).toBeUndefined();
  });

  it('per-day spellings: PerDay, per_day, requests_per_day in quotaId or quotaMetric', () => {
    for (const v of [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel' }, { quotaMetric: 'x/requests_per_day' }, { quotaId: 'generate_content_per_day' }]) {
      const body = plain(429, 'RESOURCE_EXHAUSTED', 'quota', [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [v] }]);
      expect(classifyGoogleError(429, body).code).toBe('upstream-quota');
    }
  });

  it('429 spend cap → upstream-refused with a notice', () => {
    const c = classifyGoogleError(429, googleBody(spendCap429()));
    expect(c.code).toBe('upstream-refused');
    expect(c.notice).toMatch(/spend|billing/i);
    // the message alone, or the ErrorInfo alone
    expect(classifyGoogleError(429, plain(429, 'RESOURCE_EXHAUSTED', 'The monthly spending cap of this project is reached.')).code).toBe('upstream-refused');
    expect(classifyGoogleError(429, plain(429, 'RESOURCE_EXHAUSTED', 'x', [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'BILLING_TIER_CAP_EXCEEDED' }])).code).toBe('upstream-refused');
  });

  it('429 per minute with RetryInfo → upstream-rate with Retry-After min(retryDelay, 30), default 10', () => {
    expect(classifyGoogleError(429, googleBody(rpm429('15s')))).toMatchObject({ code: 'upstream-rate', retryAfterSec: 15 });
    expect(classifyGoogleError(429, googleBody(rpm429('90s')))).toMatchObject({ code: 'upstream-rate', retryAfterSec: 30 });
    expect(classifyGoogleError(429, googleBody(rpm429('1.5s')))).toMatchObject({ code: 'upstream-rate', retryAfterSec: 2 });
    expect(classifyGoogleError(429, googleBody(rpm429('0s')))).toMatchObject({ code: 'upstream-rate', retryAfterSec: 1 });
    expect(classifyGoogleError(429, googleBody(rpm429('soon')))).toMatchObject({ code: 'upstream-rate', retryAfterSec: 10 });
    expect(classifyGoogleError(429, plain(429, 'RESOURCE_EXHAUSTED', 'Resource has been exhausted (e.g. check quota).'))).toMatchObject({ code: 'upstream-rate', retryAfterSec: 10 });
    // the per-minute text names "billing details": still the rate, never the spend cap (F1's note)
    expect(classifyGoogleError(429, googleBody(rpm429('15s'))).notice).toBeUndefined();
    // the QuotaFailure decides first: a per-minute quota is the rate even beside a spend-like reason or text
    const perMinute = { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel' }] };
    const billing = { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'BILLING_TIER_CAP_EXCEEDED' };
    expect(classifyGoogleError(429, plain(429, 'RESOURCE_EXHAUSTED', 'x', [perMinute, billing]))).toMatchObject({ code: 'upstream-rate', retryAfterSec: 10 });
    expect(classifyGoogleError(429, plain(429, 'RESOURCE_EXHAUSTED', 'The monthly spending cap of this project is reached.', [perMinute]))).toMatchObject({ code: 'upstream-rate' });
    // without the per-minute quota the same reason or text is the spend cap
    expect(classifyGoogleError(429, plain(429, 'RESOURCE_EXHAUSTED', 'x', [billing])).code).toBe('upstream-refused');
  });

  it('anything it cannot place in a 429 falls back to upstream-rate (not JSON, an empty body, an array)', () => {
    expect(classifyGoogleError(429, '<html>Too Many Requests</html>')).toMatchObject({ code: 'upstream-rate', retryAfterSec: 10 });
    expect(classifyGoogleError(429, '')).toMatchObject({ code: 'upstream-rate', retryAfterSec: 10 });
    expect(classifyGoogleError(429, `[${googleBody(quota429PerDay())}]`).code).toBe('upstream-quota');
  });

  it('5xx → upstream-busy', () => {
    for (const s of [500, 502, 503, 504, 524, 599]) expect(classifyGoogleError(s, googleBody(unavailable503())).code).toBe('upstream-busy');
    expect(classifyGoogleError(408, '').code).toBe('upstream-busy');
  });

  it('401 / 402 / 403 / 404 and 400 API_KEY_INVALID / API_KEY_SERVICE_BLOCKED / a key or billing message → upstream-refused + notice', () => {
    for (const s of [401, 402, 403, 404]) {
      const c = classifyGoogleError(s, plain(s, 'PERMISSION_DENIED', 'nope'));
      expect(c.code).toBe('upstream-refused');
      expect(c.notice).toContain(String(s));
      expect(c.notice).not.toContain('nope');
    }
    expect(classifyGoogleError(400, googleBody(apiKeyInvalid400())).code).toBe('upstream-refused');
    expect(classifyGoogleError(400, plain(400, 'PERMISSION_DENIED', 'x', [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_SERVICE_BLOCKED' }])).code).toBe('upstream-refused');
    expect(classifyGoogleError(400, plain(400, 'INVALID_ARGUMENT', 'API key expired. Please renew the API key.')).code).toBe('upstream-refused');
    expect(classifyGoogleError(400, plain(400, 'FAILED_PRECONDITION', 'Billing is not enabled for this project.')).code).toBe('upstream-refused');
  });

  it('another 400 → upstream-invalid with "Gemini: " + Google’s cleaned message', () => {
    const c = classifyGoogleError(400, googleBody(invalidArgument400('Requests ending with a model turn are not supported')));
    expect(c.code).toBe('upstream-invalid');
    expect(c.message).toBe('Gemini: Requests ending with a model turn are not supported');
    expect(c.notice).toBeUndefined();
  });

  it('cleans Google’s message: base64url runs ≥ 32 → [redacted], retry digit runs → #, control characters, ≤ 1000 characters', () => {
    const run40 = 'AIzaSyD-abcdefghijklmnopqrstuvwxyz_0123'.padEnd(40, 'Q');
    expect(run40).toHaveLength(40);
    expect(classifyGoogleError(400, plain(400, 'INVALID_ARGUMENT', `Bad token ${run40} here`)).message).toBe('Gemini: Bad token [redacted] here');
    expect(classifyGoogleError(400, plain(400, 'INVALID_ARGUMENT', 'Error 503 in field 15003, keep 1048576')).message).toBe('Gemini: Error # in field #, keep 1048576');
    expect(classifyGoogleError(400, plain(400, 'INVALID_ARGUMENT', 'a\u0000b\nc\u009f d')).message).toBe('Gemini: ab c d');
    const long = classifyGoogleError(400, plain(400, 'INVALID_ARGUMENT', 'x '.repeat(2000))).message!;
    expect(long.length).toBeLessThanOrEqual('Gemini: '.length + 1000);
    for (const n of ['429', '500', '502', '503', '504', '524', '15240', '75003']) {
      expect(classifyGoogleError(400, plain(400, 'INVALID_ARGUMENT', `count ${n}`)).message).not.toMatch(RETRY_DIGITS);
    }
    expect(cleanGoogleMessage('')).toBe('');
  });

  it("a 400 text OpenCode 1.19.6 would retry or compact on → the fixed text instead, Google's (cleaned) kept as googleMessage; every pattern of the pinned fixture", () => {
    /** Google-like 400 messages, each matching at least one of OpenCode's patterns after cleaning. */
    const samples = [
      // retry: the digit runs — cleaning turns them into #, but a lone surrogate before a digit escapes into one in the body
      'Invalid value at contents[0].parts[0] (\uDC50' + '0)',
      'Invalid JSON payload received. Unknown name "rate_limit" at \'generation_config\': Cannot find field.',
      'An internal error has occurred while checking the function declarations.',
      'The string in contents[3].parts[0].text is not terminated.',
      'Invalid value for field timeout.',
      'The request is malformed: please retry your request without the cached content.',
      'This model is temporarily at capacity for requests of this shape.',
      // retry: Google echoes a bad enum value of a field copied verbatim (safety categories), and network words
      `Invalid value at 'safety_settings[0].category' (type.googleapis.com/google.ai.generativelanguage.v1beta.HarmCategory), "server_error"`,
      `Invalid value at 'safety_settings[0].category' (type.googleapis.com/google.ai.generativelanguage.v1beta.HarmCategory), "internal_error"`,
      `Invalid value at 'safety_settings[0].category' (type.googleapis.com/google.ai.generativelanguage.v1beta.HarmCategory), "service_unavailable"`,
      'The file URI could not be read: getaddrinfo failed.',
      'The read timed out while reading the tool schema.',
      'timeout',
      'The proxy said: bad gateway.',
      // overflow: one sample per pattern of provider-error.ts (and halugraph AI's own phrases)
      'The prompt is too long.',
      'request_too_large',
      'The input is too long for requested model gemini.',
      'The request exceeds the context window.',
      'The prompt exceeds the maximum context length of 1,048,576 tokens.',
      'The input token count (1048577) exceeds the maximum number of tokens allowed (1048576).',
      'Tokens in request more than max tokens allowed.',
      'The maximum prompt length is 1048576.',
      'Please reduce the length of the messages.',
      "This model's maximum context length is 1048576 tokens.",
      'The prompt exceeds the maximum allowed input length of 1048576 tokens.',
      "The input (1048577 tokens) is longer than the model's context length (1048576 tokens).",
      'The input token count (1048577) exceeds the limit of 1048576 tokens.',
      'The request exceeds the available context size.',
      'The token count is greater than the context length.',
      'Context window exceeds limit.',
      'The request exceeded model token limit.',
      'context_length_exceeded',
      'Request entity too large for the tool schema.',
      'Request body too large for this method.',
      'The multimodal data size is too large.',
      'The context length is only 1048576 tokens.',
      'The input length 1048577 exceeds the context length.',
      'Prompt too long; exceeded max context length.',
      'The prompt is too large for model with 1048576 maximum context length.',
      'The prompt has 1,048,577 tokens, but the configured context size is 1,048,576 tokens.',
      'model_context_window_exceeded',
      'The function declaration has too many tokens.',
      'Token limit exceeded for the system instruction.',
      'The value of response_schema is too large.',
      'The prompt is longer than the maximum context of this model.',
      'The input is too long.',
    ];
    const answered = (m: string) => {
      const c = classifyGoogleError(400, plain(400, 'INVALID_ARGUMENT', m));
      return { c, body: aiErrorBody(c.code, c.message) };
    };
    for (const m of samples) {
      const { c, body } = answered(m);
      const google = `Gemini: ${cleanGoogleMessage(m)}`;
      expect(opencodeRetriesOrCompacts(google, aiErrorBody('upstream-invalid', google)), m).toBe(true);
      expect(c.code, m).toBe('upstream-invalid');
      // the answer: the fixed text, which OpenCode neither retries nor compacts on
      expect(c.message, m).toBeUndefined();
      expect(JSON.parse(body).error.message, m).toBe(AI_REFUSALS['upstream-invalid'].text);
      expect(opencodeRetriesOrCompacts(JSON.parse(body).error.message, body), m).toBe(false);
      // Google's text, cleaned (redacted), only for the user's lastError
      expect(c.googleMessage, m).toBe(google);
    }
    // every pattern of the fixture is exercised (the message, or the raw body for the retry patterns)
    const asGoogle = samples.map((m) => `Gemini: ${cleanGoogleMessage(m)}`);
    for (const p of [...OPENCODE_RETRY_PATTERNS, ...AI_EXTRA_RETRY_PATTERNS]) expect(asGoogle.some((g) => p.test(g) || p.test(aiErrorBody('upstream-invalid', g))), String(p)).toBe(true);
    for (const p of [...OPENCODE_OVERFLOW_PATTERNS, ...AI_EXTRA_OVERFLOW_PATTERNS]) expect(asGoogle.some((g) => p.test(g)), String(p)).toBe(true);
    // a text that matches none is passed on as before (redacted as before)
    for (const m of ['Requests ending with a model turn are not supported', 'Please use a valid role: user, model.', '* GenerateContentRequest.contents: contents is not specified']) {
      const { c } = answered(m);
      expect(c.message, m).toBe(`Gemini: ${m}`);
      expect(c.googleMessage, m).toBeUndefined();
    }
    const run40 = 'AIzaSyD-abcdefghijklmnopqrstuvwxyz_0123'.padEnd(40, 'Q');
    const secret = answered(`The request timed out for key ${run40}`).c;
    expect(secret.message).toBeUndefined();
    expect(secret.googleMessage).toBe('Gemini: The request timed out for key [redacted]');
  });

  it('a 400 without a message → upstream-invalid with the default text', () => {
    const c = classifyGoogleError(400, 'not json');
    expect(c.code).toBe('upstream-invalid');
    expect(c.message).toBeUndefined();
    expect(JSON.parse(aiErrorBody(c.code, c.message)).error.message).toBe(AI_REFUSALS['upstream-invalid'].text);
  });

  it('413 → too-big (OpenCode compacts); other 4xx → upstream-invalid; 409 → upstream-busy', () => {
    expect(classifyGoogleError(413, plain(413, 'INVALID_ARGUMENT', 'Request payload size exceeds the limit: 104857600 bytes.')).code).toBe('too-big');
    expect(classifyGoogleError(409, '').code).toBe('upstream-busy');
    expect(classifyGoogleError(422, plain(422, 'INVALID_ARGUMENT', 'bad')).code).toBe('upstream-invalid');
  });

  it('googleStatus is kept only when it is an enum name', () => {
    expect(classifyGoogleError(403, plain(403, 'PERMISSION_DENIED', 'x')).googleStatus).toBe('PERMISSION_DENIED');
    expect(classifyGoogleError(403, plain(403, 'perm denied <script>', 'x')).googleStatus).toBeUndefined();
    expect(classifyGoogleError(403, 'x').googleStatus).toBeUndefined();
  });

  it('every non-retried answer it gives keeps OpenCode from retrying (no retry digit run in the body)', () => {
    const bodies: [number, string][] = [
      [400, plain(400, 'INVALID_ARGUMENT', 'too 503 many 429')],
      [403, plain(403, 'PERMISSION_DENIED', 'x 500')],
      [429, googleBody(quota429PerDay())],
      [429, googleBody(spendCap429())],
    ];
    for (const [s, b] of bodies) {
      const c = classifyGoogleError(s, b);
      expect(AI_REFUSALS[c.code].retried).toBe(false);
      expect(JSON.parse(aiErrorBody(c.code, c.message)).error.message).not.toMatch(RETRY_DIGITS);
    }
  });

  it('through the fake: each scripted error reaches the classifier as Google sends it', async () => {
    const cases: [FakeGeminiErrorReply, string][] = [
      [quota429PerDay(), 'upstream-quota'],
      [spendCap429(), 'upstream-refused'],
      [rpm429('15s'), 'upstream-rate'],
      [unavailable503(), 'upstream-busy'],
      [apiKeyInvalid400(), 'upstream-refused'],
      [invalidArgument400('Requests ending with a model turn are not supported'), 'upstream-invalid'],
    ];
    for (const [reply, code] of cases) {
      fake.script(reply);
      const res = await callGemini(opts());
      const c = classifyGoogleError(res.statusCode!, await readAll(res));
      expect(c.code).toBe(code);
    }
  });

  it('the fake’s own key check: a wrong key → 400 API_KEY_INVALID → upstream-refused', async () => {
    const res = await callGemini(opts({ key: 'not-the-key' }));
    expect(res.statusCode).toBe(400);
    expect(classifyGoogleError(400, await readAll(res)).code).toBe('upstream-refused');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 5. Never a real call (spec §13.11, §13.17 Secrets and environment)
// ---------------------------------------------------------------------------------------------------------------

describe('upstreamOriginProblem: a non-loopback upstream only with remoteUpstream (spec §13.17 Secrets and environment)', () => {
  it('Google’s origin without remoteUpstream → a problem; with it → none', () => {
    expect(GOOGLE_GEMINI_ORIGIN).toBe('https://generativelanguage.googleapis.com');
    expect(upstreamOriginProblem(GOOGLE_GEMINI_ORIGIN, false)).toMatch(/loopback/);
    expect(upstreamOriginProblem(GOOGLE_GEMINI_ORIGIN, undefined)).toMatch(/loopback/);
    expect(upstreamOriginProblem(GOOGLE_GEMINI_ORIGIN, true)).toBeNull();
  });

  it('loopback origins pass: 127.0.0.0/8, [::1], localhost', () => {
    for (const o of ['http://127.0.0.1:9', 'http://127.1.2.3:80', 'http://[::1]:7', 'http://localhost:5', 'https://127.0.0.1']) expect(upstreamOriginProblem(o, false)).toBeNull();
  });

  it('everything else is refused: other hosts, *.localhost names, 0.0.0.0, a path, a query, credentials, another scheme, garbage', () => {
    for (const o of [
      'http://10.0.0.1:9',
      'http://0.0.0.0:9',
      'http://example.localhost:9',
      'http://127.0.0.1.nip.io:9',
      'http://[::ffff:127.0.0.1]:9',
      'http://127.0.0.1:9/v1beta',
      'http://127.0.0.1:9?x=1',
      'http://u:p@127.0.0.1:9',
      'ftp://127.0.0.1',
      'not a url',
      '',
    ]) {
      expect(upstreamOriginProblem(o, false), o).not.toBeNull();
    }
    // with remoteUpstream an https origin passes, but never a path, credentials or http to a remote host
    expect(upstreamOriginProblem(`${GOOGLE_GEMINI_ORIGIN}/x`, true)).not.toBeNull();
    expect(upstreamOriginProblem(GOOGLE_GEMINI_ORIGIN.replace('https:', 'http:'), true)).not.toBeNull();
  });
});
