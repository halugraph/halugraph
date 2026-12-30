/**
 * The fake Gemini (spec §13.11, §13.17): the only upstream any test or `halugraph-cloud dev` reaches.
 */
import http from 'node:http';
import { aiErrorBody } from '../../shared/halugraphAi';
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
} from './fakeGemini';

const STREAM = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
const GENERATE = '/v1beta/models/gemini-3.8-flash:generateContent';
const COUNT = '/v1beta/models/gemini-3.8-flash:countTokens';
const BODY = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 32000 } };

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

function post(fake: FakeGemini, path: string, body: unknown = BODY, headers: Record<string, string> = {}): Promise<Answer> {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(fake.url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': FAKE_GEMINI_KEY, ...headers } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** The `data:` events of an SSE text (events end with a blank line; Google writes CRLF). */
function events(text: string): Record<string, unknown>[] {
  return text
    .split(/\r?\n\r?\n/)
    .filter((e) => e.trim() !== '')
    .map((e) => {
      const data = e
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      return JSON.parse(data) as Record<string, unknown>;
    });
}

type Cand = { content: { parts: { text: string }[]; role: string }; finishReason?: string };
const cand = (e: Record<string, unknown>) => (e.candidates as Cand[])[0];
const errorOf = (a: Answer) => JSON.parse(a.text) as { error: { code: number; message: string; status: string; details: Record<string, unknown>[] } };

let fakes: FakeGemini[] = [];
async function start(o?: Parameters<typeof startFakeGemini>[0]): Promise<FakeGemini> {
  const f = await startFakeGemini(o);
  fakes.push(f);
  return f;
}
afterEach(async () => {
  await Promise.all(fakes.map((f) => f.close()));
  fakes = [];
});

describe('the fake Gemini: where it listens', () => {
  it('127.0.0.1 on a free port only; url without a trailing slash', async () => {
    const f = await start();
    const a = f.address();
    expect(a.address).toBe('127.0.0.1');
    expect(a.family).toBe('IPv4');
    expect(a.port).toBeGreaterThan(0);
    expect(f.port).toBe(a.port);
    expect(f.url).toBe(`http://127.0.0.1:${a.port}`);
    expect(f.url.endsWith('/')).toBe(false);
    expect(FAKE_GEMINI_KEY).toBe('hlg-test-gemini-key-not-real');
  });
});

describe('the fake Gemini records every request', () => {
  it('method, path, query, lower-case headers, parsed body, raw bytes', async () => {
    const f = await start();
    await post(f, STREAM + '&x=1', BODY, { 'X-Custom-Thing': 'a b', 'User-Agent': 'halugraph-ai/test' });
    expect(f.requests).toHaveLength(1);
    const r = f.requests[0];
    expect(r.method).toBe('POST');
    expect(r.path).toBe('/v1beta/models/gemini-3.8-flash:streamGenerateContent');
    expect(r.query).toEqual({ alt: 'sse', x: '1' });
    expect(r.rpc).toBe('streamGenerateContent');
    expect(r.model).toBe('gemini-3.8-flash');
    expect(r.headers['x-custom-thing']).toBe('a b');
    expect(r.headers['user-agent']).toBe('halugraph-ai/test');
    expect(r.headers['x-goog-api-key']).toBe(FAKE_GEMINI_KEY);
    expect(Object.keys(r.headers).every((k) => k === k.toLowerCase())).toBe(true);
    expect(r.body).toEqual(BODY);
    expect(r.raw.equals(Buffer.from(JSON.stringify(BODY)))).toBe(true);
    expect(r.bodyBytes).toBe(Buffer.byteLength(JSON.stringify(BODY)));
    expect(r.status).toBe(200);
  });

  it('a body that is not JSON is kept as text', async () => {
    const f = await start();
    await post(f, GENERATE, 'not { json', { 'content-type': 'text/plain' });
    expect(f.requests[0].body).toBe('not { json');
  });
});

describe('the fake Gemini checks the key', () => {
  it('another key → 400 INVALID_ARGUMENT with ErrorInfo API_KEY_INVALID; none → 403; a scripted reply waits for a good one', async () => {
    const f = await start({ key: 'my-test-key' });
    f.script(unavailable503());
    const wrong = await post(f, STREAM, BODY, { 'x-goog-api-key': FAKE_GEMINI_KEY });
    expect(wrong.status).toBe(400);
    const e = errorOf(wrong).error;
    expect(e.status).toBe('INVALID_ARGUMENT');
    expect(e.code).toBe(400);
    expect(e.details).toContainEqual(expect.objectContaining({ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }));
    const none = await post(f, STREAM, BODY, { 'x-goog-api-key': '' });
    expect(none.status).toBe(403);
    expect(errorOf(none).error.status).toBe('PERMISSION_DENIED');
    expect(f.queued()).toBe(1);
    expect((await post(f, STREAM, BODY, { 'x-goog-api-key': 'my-test-key' })).status).toBe(503);
    expect(f.queued()).toBe(0);
  });

  it('the default key is FAKE_GEMINI_KEY; the query key is read too (Google takes both)', async () => {
    const f = await start();
    expect((await post(f, STREAM)).status).toBe(200);
    expect((await post(f, STREAM, BODY, { 'x-goog-api-key': FAKE_GEMINI_KEY + 'x' })).status).toBe(400);
    expect((await post(f, `${STREAM}&key=${FAKE_GEMINI_KEY}`, BODY, { 'x-goog-api-key': '' })).status).toBe(200);
  });
});

describe('the fake Gemini streams', () => {
  it('default: text/event-stream, three data: events, usage on the last only, which finishes with STOP', async () => {
    const f = await start();
    const a = await post(f, STREAM);
    expect(a.status).toBe(200);
    expect(a.headers['content-type']).toBe('text/event-stream');
    expect(a.text).toContain('\r\n\r\n');
    const ev = events(a.text);
    expect(ev).toHaveLength(3);
    expect(ev.map((e) => 'usageMetadata' in e)).toEqual([false, false, true]);
    expect(ev.map((e) => cand(e).finishReason)).toEqual([undefined, undefined, 'STOP']);
    expect(ev[2].usageMetadata).toMatchObject({ promptTokenCount: expect.any(Number), candidatesTokenCount: expect.any(Number), totalTokenCount: expect.any(Number) });
    expect(ev.map((e) => cand(e).content.parts[0].text).join('')).toBe(f.defaultText);
    expect(ev[0].modelVersion).toBe('gemini-3.8-flash');
    expect(f.requests[0].sentAt).toHaveLength(3);
    expect(f.requests[0].ended).toBe(true);
  });

  it('usageEvery: cumulative usage on every event, the full usage on the last', async () => {
    const f = await start();
    const usage = { promptTokenCount: 1000, cachedContentTokenCount: 400, candidatesTokenCount: 90, thoughtsTokenCount: 30, totalTokenCount: 1120 };
    f.script({ chunks: ['a', 'b', 'c'], usage, usageEvery: true });
    const ev = events((await post(f, STREAM)).text);
    expect(ev).toHaveLength(3);
    expect(ev.every((e) => 'usageMetadata' in e)).toBe(true);
    const u = ev.map((e) => e.usageMetadata as Record<string, number>);
    expect(u.map((x) => x.promptTokenCount)).toEqual([1000, 1000, 1000]);
    expect(u.map((x) => x.cachedContentTokenCount)).toEqual([400, 400, 400]);
    expect(u.map((x) => x.candidatesTokenCount)).toEqual([30, 60, 90]);
    expect(u.map((x) => x.thoughtsTokenCount)).toEqual([10, 20, 30]);
    expect(u[2]).toEqual(usage);
  });

  it('usages: an explicit usageMetadata per event (null: none), e.g. a non-monotone stream', async () => {
    const f = await start();
    f.script({ chunks: ['a', 'b', 'c'], usages: [{ promptTokenCount: 900, candidatesTokenCount: 1 }, null, { promptTokenCount: 10, candidatesTokenCount: 400 }] });
    const ev = events((await post(f, STREAM)).text);
    expect(ev.map((e) => e.usageMetadata ?? null)).toEqual([{ promptTokenCount: 900, candidatesTokenCount: 1 }, null, { promptTokenCount: 10, candidatesTokenCount: 400 }]);
  });

  it('noFinish: no finishReason anywhere; LF line ends when asked', async () => {
    const f = await start();
    f.script({ chunks: ['x', 'y'], noFinish: true, lineEnd: '\n' });
    const a = await post(f, STREAM);
    expect(a.text).not.toContain('\r');
    const ev = events(a.text);
    expect(ev).toHaveLength(2);
    expect(ev.map((e) => cand(e).finishReason)).toEqual([undefined, undefined]);
    expect(ev[1].usageMetadata).toBeDefined();
  });

  it('finishAt: finishReason on that event instead of the last (events may follow a finish)', async () => {
    const f = await start();
    f.script({ chunks: ['x', 'y', 'z'], finishAt: 0 });
    const ev = events((await post(f, STREAM)).text);
    expect(ev.map((e) => cand(e).finishReason)).toEqual(['STOP', undefined, undefined]);
  });

  it('without alt=sse: a JSON array of the same chunks', async () => {
    const f = await start();
    const a = await post(f, '/v1beta/models/gemini-3.8-flash:streamGenerateContent');
    expect(a.headers['content-type']).toMatch(/^application\/json/);
    const arr = JSON.parse(a.text) as Record<string, unknown>[];
    expect(arr).toHaveLength(3);
    expect(cand(arr[2]).finishReason).toBe('STOP');
  });
});

describe('generateContent and countTokens', () => {
  it('generateContent: one JSON answer with usageMetadata', async () => {
    const f = await start();
    f.script({ chunks: ['Hello', ' there'], usage: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 } });
    const a = await post(f, GENERATE);
    expect(a.status).toBe(200);
    expect(a.headers['content-type']).toMatch(/^application\/json/);
    const j = JSON.parse(a.text) as Record<string, unknown>;
    expect(cand(j).content.parts[0].text).toBe('Hello there');
    expect(cand(j).finishReason).toBe('STOP');
    expect(j.usageMetadata).toEqual({ promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 });
  });

  it('countTokens: body bytes / 4 by default, the option when given; it never takes a scripted reply', async () => {
    const f = await start();
    f.script(unavailable503());
    const body = { generateContentRequest: { model: 'models/gemini-3.8-flash', contents: [{ role: 'user', parts: [{ text: 'x'.repeat(1000) }] }] } };
    const a = await post(f, COUNT, body);
    expect(a.status).toBe(200);
    expect((JSON.parse(a.text) as { totalTokens: number }).totalTokens).toBe(Math.ceil(Buffer.byteLength(JSON.stringify(body)) / 4));
    expect(f.queued()).toBe(1);
    const g = await start({ countTokens: (b) => ((b as typeof body).generateContentRequest.contents.length === 1 ? 4242 : 0) });
    expect((JSON.parse((await post(g, COUNT, body)).text) as { totalTokens: number }).totalTokens).toBe(4242);
  });

  it('scriptCount: countTokens answers its own queue (a count, an error, a hang)', async () => {
    const f = await start();
    f.scriptCount([{ totalTokens: 12 }, unavailable503()]);
    expect(JSON.parse((await post(f, COUNT)).text)).toMatchObject({ totalTokens: 12 });
    expect((await post(f, COUNT)).status).toBe(503);
    expect((await post(f, COUNT)).status).toBe(200);
  });
});

describe('scripted replies, in order', () => {
  it("errors in Google's shape (the shape of aiErrorBody too), with the ready-made 429s", async () => {
    const f = await start();
    f.script([quota429PerDay(), spendCap429(), rpm429('15s'), unavailable503(), apiKeyInvalid400(), invalidArgument400('Requests ending with a model turn are not supported.'), { status: 404, error: { status: 'NOT_FOUND', message: 'models/x is not found' } }]);
    const shape = Object.keys((JSON.parse(aiErrorBody('busy')) as { error: object }).error).sort();

    const day = await post(f, STREAM);
    expect(day.status).toBe(429);
    const d = errorOf(day).error;
    expect(Object.keys(d).sort()).toEqual(shape);
    expect(d.status).toBe('RESOURCE_EXHAUSTED');
    const qf = d.details.find((x) => x['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure') as { violations: { quotaId: string; quotaMetric: string }[] };
    expect(qf.violations[0].quotaId).toMatch(/PerDay/);

    const cap = errorOf(await post(f, STREAM)).error;
    expect(cap.code).toBe(429);
    expect(cap.message).toMatch(/spend/i);

    const rpm = await post(f, STREAM);
    expect(rpm.status).toBe(429);
    const r = errorOf(rpm).error;
    expect(r.details).toContainEqual({ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '15s' });
    const rq = r.details.find((x) => x['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure') as { violations: { quotaId: string }[] };
    expect(rq.violations[0].quotaId).toMatch(/PerMinute/);
    // Google's own RPM text names "billing details": a classifier must not read that as a spend cap
    expect(r.message).toMatch(/billing details/);

    expect((await post(f, STREAM)).status).toBe(503);
    const key = errorOf(await post(f, STREAM)).error;
    expect(key.code).toBe(400);
    expect(key.details).toContainEqual(expect.objectContaining({ reason: 'API_KEY_INVALID' }));
    const turn = errorOf(await post(f, STREAM)).error;
    expect(turn.message).toBe('Requests ending with a model turn are not supported.');
    expect((await post(f, STREAM)).status).toBe(404);
    // the queue is empty again: the default reply
    expect((await post(f, STREAM)).status).toBe(200);
  });

  it('a reason gives an ErrorInfo; details are passed as given', async () => {
    const f = await start();
    f.script({ status: 400, error: { status: 'FAILED_PRECONDITION', message: 'billing', reason: 'BILLING_DISABLED', details: [{ '@type': 'type.googleapis.com/google.rpc.Help', links: [] }] } });
    const e = errorOf(await post(f, GENERATE)).error;
    expect(e.details).toEqual([
      { '@type': 'type.googleapis.com/google.rpc.Help', links: [] },
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'BILLING_DISABLED', domain: 'googleapis.com', metadata: { service: 'generativelanguage.googleapis.com' } },
    ]);
  });

  it('delayMs spaces the events (on the fake’s own timeline)', async () => {
    const f = await start();
    f.script({ chunks: ['a', 'b', 'c'], delayMs: 60 });
    await post(f, STREAM);
    const t = f.requests[0].sentAt;
    expect(t).toHaveLength(3);
    expect(t[1] - t[0]).toBeGreaterThanOrEqual(55);
    expect(t[2] - t[1]).toBeGreaterThanOrEqual(55);
  });

  it('a long slow stream keeps no listener per event (no MaxListenersExceededWarning)', async () => {
    const f = await start();
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.name);
    process.on('warning', onWarning);
    try {
      f.script({ chunks: Array.from({ length: 30 }, (_, i) => `c${i}`), delayMs: 1 });
      expect(events((await post(f, STREAM)).text)).toHaveLength(30);
      await new Promise((r) => setImmediate(r));
    } finally {
      process.off('warning', onWarning);
    }
    expect(warnings).not.toContain('MaxListenersExceededWarning');
  });

  it('cutAfter: the connection breaks after N events (headers sent, no end)', async () => {
    const f = await start();
    f.script({ chunks: ['a', 'b', 'c'], cutAfter: 2 });
    const got: string[] = [];
    const outcome = await new Promise<string>((resolve) => {
      const req = http.request(f.url + STREAM, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': FAKE_GEMINI_KEY } }, (res) => {
        res.on('data', (c: Buffer) => got.push(c.toString('utf8')));
        res.on('end', () => resolve('end'));
        res.on('error', () => resolve('error'));
        res.on('aborted', () => resolve('aborted'));
      });
      req.on('error', () => resolve('error'));
      req.end(JSON.stringify(BODY));
    });
    expect(outcome).not.toBe('end');
    expect(events(got.join(''))).toHaveLength(2);
    expect(f.requests[0].cut).toBe(true);
    expect(f.requests[0].ended).toBe(false);
  });

  it('redirect: a 3xx with a Location, and nothing else', async () => {
    const f = await start();
    const other = await start();
    f.script({ redirect: `${other.url}${STREAM}`, status: 307 });
    const a = await post(f, STREAM);
    expect(a.status).toBe(307);
    expect(a.headers.location).toBe(`${other.url}${STREAM}`);
    expect(other.requests).toHaveLength(0);
  });

  it('a slow reader pauses the stream (the fake waits for drain)', async () => {
    const f = await start();
    const big = 'x'.repeat(4 * 1024 * 1024);
    f.script({ chunks: Array.from({ length: 8 }, () => big) });
    let res!: http.IncomingMessage;
    const req = http.request(f.url + STREAM, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': FAKE_GEMINI_KEY } });
    const answered = new Promise<void>((resolve) =>
      req.on('response', (r) => {
        res = r;
        r.pause();
        resolve();
      }),
    );
    req.end(JSON.stringify(BODY));
    await answered;
    await new Promise((r) => setTimeout(r, 200));
    // a paused reader holds the socket's buffers (a few MiB on loopback), never 32 MiB
    expect(f.requests[0].sentAt.length).toBeLessThan(8);
    const done = new Promise<number>((resolve) => {
      let n = 0;
      res.on('data', (c: Buffer) => (n += c.length));
      res.on('end', () => resolve(n));
    });
    res.resume();
    expect(await done).toBeGreaterThan(8 * big.length);
    expect(f.requests[0].sentAt).toHaveLength(8);
  });
});

describe('hangs and close', () => {
  it('hang: no answer until close(), which ends the request', async () => {
    const f = await start();
    f.script({ hang: true });
    const outcome = new Promise<string>((resolve) => {
      const req = http.request(f.url + STREAM, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': FAKE_GEMINI_KEY } }, () => resolve('answered'));
      req.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
      req.end(JSON.stringify(BODY));
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].status).toBeUndefined();
    const closed = f.close();
    expect(await outcome).toBe('ECONNRESET');
    await closed;
  });

  it('close() also ends a slow stream at once, and clears its timers', async () => {
    const f = await start();
    f.script({ chunks: ['a', 'b'], delayMs: 60_000 });
    const outcome = new Promise<string>((resolve) => {
      const req = http.request(f.url + STREAM, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': FAKE_GEMINI_KEY } }, (res) => {
        res.on('data', () => undefined);
        res.on('end', () => resolve('end'));
        res.on('error', () => resolve('error'));
        res.on('aborted', () => resolve('aborted'));
      });
      req.on('error', () => resolve('error'));
      req.end(JSON.stringify(BODY));
    });
    await new Promise((r) => setTimeout(r, 100));
    const t0 = performance.now();
    await f.close();
    expect(await outcome).not.toBe('end');
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(f.requests[0].aborted).toBe(true);
  });

  it('a client that goes away mid-stream is recorded as aborted', async () => {
    const f = await start();
    f.script({ chunks: ['a', 'b', 'c'], delayMs: 100 });
    await new Promise<void>((resolve) => {
      const req = http.request(f.url + STREAM, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': FAKE_GEMINI_KEY } }, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.end(JSON.stringify(BODY));
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(f.requests[0].aborted).toBe(true);
    expect(f.requests[0].ended).toBe(false);
    expect(f.requests[0].sentAt.length).toBeLessThan(3);
  });
});

describe('the fake Gemini as Google documents the Gemini 4 models', () => {
  const at = (model: string, rpc = 'streamGenerateContent?alt=sse') => `/v1beta/models/${model}:${rpc}`;
  const HELIUM = 'gemini-helium';
  const PING = { tools: [{ functionDeclarations: [{ name: 'ping' }, { name: 'pong' }] }] };

  it('models: serves each under its own name, 404 for another', async () => {
    const f = await start({ model: 'gemini-x', models: [HELIUM, 'gemini-4-carbon'] });
    for (const m of [HELIUM, 'gemini-4-carbon']) expect(events((await post(f, at(m))).text)[0].modelVersion).toBe(m);
    for (const m of ['gemini-3.8-flash', 'gemini-x']) expect((await post(f, at(m))).status).toBe(404);
  });

  it.each([
    ['an unknown member', { nope: 1 }, /Unknown name "nope"/],
    ['a store that is no boolean', { store: 'false' }, /store/],
    ['a last turn from the model', { contents: [...BODY.contents, { role: 'model', parts: [{ text: 'hi' }] }] }, /last turn/],
    ['candidateCount', { generationConfig: { candidateCount: 1 } }, /candidateCount/],
    ['a level the model does not have', { generationConfig: { thinkingConfig: { thinkingLevel: 'xhigh' } } }, /xhigh/],
    ['a function response without a name', { contents: [{ role: 'user', parts: [{ functionResponse: { response: {} } }] }] }, /name/i],
  ])('strict: %s is a 400, which the default fake takes', async (_name, over, message) => {
    const model = 'gemini-4-carbon';
    const strict = await start({ models: [model], strict: true });
    const a = await post(strict, at(model), { ...BODY, ...over });
    expect(a.status).toBe(400);
    expect(errorOf(a).error.message).toMatch(message);
    expect((await post(strict, at(model), { ...BODY, store: false, labels: { a: 'b' } })).status).toBe(200);
    const lax = await start({ models: [model] });
    expect((await post(lax, at(model), { ...BODY, ...over })).status).toBe(200);
  });

  it('strict: temperature, topP and topK are ignored, not refused, as Google documents', async () => {
    const strict = await start({ models: [HELIUM], strict: true });
    expect((await post(strict, at(HELIUM), { ...BODY, generationConfig: { temperature: 1, topP: 0.9, topK: 64 } })).status).toBe(200);
  });

  it('a forced function call is answered with one: an id, a signature, the allowed function', async () => {
    const f = await start({ models: [HELIUM] });
    const body = { ...BODY, ...PING, toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['pong'] } } };
    const part = (cand(events((await post(f, at(HELIUM), body)).text)[0]).content.parts as unknown[])[0];
    expect(part).toEqual({ functionCall: { id: expect.stringMatching(/^call-\d+$/), name: 'pong', args: {} }, thoughtSignature: expect.any(String) });
    // not forced: text as always; scripted parts win
    expect(cand(events((await post(f, at(HELIUM), { ...BODY, ...PING })).text)[0]).content.parts[0].text).toEqual(expect.any(String));
    f.script({ parts: [[{ text: 'a', thought: true }], [{ text: 'b' }]] });
    expect(events((await post(f, at(HELIUM), body)).text).map((e) => cand(e).content.parts)).toEqual([[{ text: 'a', thought: true }], [{ text: 'b' }]]);
  });

  it('requireCallIds: a call or a response without an id is a 400, also inside countTokens', async () => {
    const f = await start({ models: [HELIUM], requireCallIds: true });
    const turns = (id: object) => ({ contents: [...BODY.contents, { role: 'model', parts: [{ functionCall: { ...id, name: 'ping', args: {} } }] }, { role: 'user', parts: [{ functionResponse: { ...id, name: 'ping', response: {} } }] }] });
    expect((await post(f, at(HELIUM), turns({}))).status).toBe(400);
    expect((await post(f, at(HELIUM), turns({ id: 'a' }))).status).toBe(200);
    expect((await post(f, at(HELIUM, 'countTokens'), { generateContentRequest: { model: `models/${HELIUM}`, ...turns({}) } })).status).toBe(400);
  });
});
