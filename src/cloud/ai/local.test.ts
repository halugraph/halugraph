/**
 * The local model's route of the broker (spec §13.17 The local model): the checks and their order, room and turns, forwarding, errors, the
 * state, the control answers, and that Gemini's side sees nothing of it.
 *
 * Unix sockets in a temp dir, the real usage store, a manual clock for days and rate limits, real but short timers. The only upstreams are the
 * fakes: `fakeLocalModel.ts` on a unix socket, `fakeGemini.ts` on loopback. A suite-wide spy fails any other request.
 */
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Brand } from '../../shared/brand';
import { AI_LOCAL_PATH, opencodeRetriesOrCompacts } from '../../shared/halugraphAi';
import { aiKeyOf, aiSafetyId } from '../aiKey';
import { readBrandPack } from '../brandPack';
import type { AiConfig } from '../contracts';
import { FAKE_GEMINI_KEY, startFakeGemini, type FakeGemini, type FakeGeminiOptions } from '../testing/fakeGemini';
import { contextError400, loading503, queueFull429, startFakeLocalModel, type FakeLocalModel, type FakeLocalReply } from '../testing/fakeLocalModel';
import { retainedArrayBuffers } from '../testing/harness';
import { SAMPLE_PACK } from '../testing/samplePack';
import { manualClock, testConfig, type ManualClock } from '../testing/serviceFakes';
import { createAiBroker, type AiBroker } from './broker';
import type * as ChatBody from './chatBody';
import { AI_LOCAL_TIMEOUTS, aiLocalTexts, type AiLocalTimeouts } from './local';
import { aiSocketPath, parseControlAnswer, type ControlAnswers, type ControlVerb } from './protocol';
import { openAiUsage, type AiUsageStore } from './usage';

/** Looks at what is held while the new body is written. */
const encoding = vi.hoisted(() => ({ look: null as (() => void) | null }));
vi.mock('./chatBody', async (original) => {
  const real = await original<typeof ChatBody>();
  return {
    ...real,
    encodeChatBody: (body: ChatBody.CheckedChatBody) => {
      encoding.look?.();
      return real.encodeChatBody(body);
    },
  };
});

const d = process.platform !== 'win32' ? describe : describe.skip;
const OS_REASON = '(cloud mode is Linux-only (spec §13))';
const MIB = 1024 * 1024;

const realRequest = http.request;
/** Requests the broker makes to the local model's chat path throw this, once. */
let crash: Error | null = null;
/** They get a connection that is never made, once. */
let unconnected = false;
beforeAll(() => {
  vi.spyOn(http, 'request').mockImplementation(((...args: unknown[]) => {
    const a = args[0] as { socketPath?: string; hostname?: string; host?: string; path?: string } | string | URL;
    const at = typeof a === 'string' || a instanceof URL ? new URL(String(a)).hostname : (a.socketPath ?? a.hostname ?? a.host ?? '');
    if (!at.startsWith(os.tmpdir()) && at !== '127.0.0.1') throw new Error(`a test reached for ${at}`);
    if (crash && typeof a === 'object' && 'path' in a && a.path === '/v1/chat/completions') {
      const e = crash;
      crash = null;
      throw e;
    }
    if (unconnected && typeof a === 'object' && 'path' in a && a.path === '/v1/chat/completions') {
      unconnected = false;
      const never = Object.assign(new net.Socket(), { connecting: true });
      return realRequest({ ...a, agent: undefined, createConnection: () => never });
    }
    return (realRequest as (...x: unknown[]) => http.ClientRequest)(...args);
  }) as typeof http.request);
});
afterAll(() => void vi.restoreAllMocks());

const DAY0 = Date.parse('2026-12-31T10:00:00.000Z');
const GEMINI = 'gemini-3.8-flash';
const AI: AiConfig = {
  access: 'everyone',
  dailyBudgetMicroUsd: 5_000_000,
  totalBudgetMicroUsd: 15_000_000,
  model: GEMINI,
  thinking: 'medium',
  upstreamIp: 'ipv4',
  prices: [{ model: GEMINI, from: '2026-09-02', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 }],
  maxOutputTokens: 32_000,
  contextTokens: 1_048_576,
  maxRequestBytes: 50 * MIB,
  concurrencyPerUser: 4,
  concurrencyTotal: 12,
  local: { model: 'test-35b', name: 'Test 35B', contextTokens: 131_072 },
};
const TEXTS = aiLocalTexts('Test 35B');

const who = (userId: number, login: string) => ({ userId, login, seq: userId - 94, aiKey: aiKeyOf(`workspace-key-of-${login}`) });
const ALICE = who(101, 'alice');
const BOB = who(102, 'bob');
const CAROL = who(103, 'carol');
type Who = typeof ALICE;

const TOOLS = [{ type: 'function', function: { name: 'read', description: 'Read a file.', parameters: { type: 'object' } } }];
const chat = (over: object = {}) => ({ model: 'local-test-35b', stream: true, messages: [{ role: 'user', content: 'Say hello.' }], ...over });
const big = (bytes: number) => chat({ messages: [{ role: 'user', content: 'x'.repeat(bytes) }] });

interface WorldOptions {
  ai?: Partial<AiConfig>;
  key?: string | null;
  brand?: Brand;
  timeouts?: Partial<AiLocalTimeouts>;
  /** Of the broker's timer that closes the refusals' minutes. */
  reconcileMs?: number;
  gemini?: FakeGeminiOptions;
  users?: Who[];
  budget?: number;
  /** The model server is not there at first. */
  off?: boolean;
  keepBodies?: boolean;
  reply?: FakeLocalReply;
}
interface World {
  dir: string;
  stateDir: string;
  model: FakeLocalModel;
  llm: string;
  gemini: FakeGemini;
  clock: ManualClock;
  logs: string[];
  usage: AiUsageStore;
  broker: AiBroker;
  sock(w: Who): string;
  ctl<V extends ControlVerb>(verb: V, args?: object): Promise<ControlAnswers[V]>;
  state(): Promise<string | undefined>;
  sync(users: Who[], budget?: number): Promise<void>;
  /** The model server appears again on its path. */
  on(): Promise<void>;
  restart(): Promise<void>;
}
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  crash = null;
  unconnected = false;
  encoding.look = null;
  for (const c of cleanups.splice(0).reverse()) await c();
});

const until = async (cond: () => boolean | Promise<boolean>, what = 'the condition') => {
  const end = performance.now() + 10_000;
  while (!(await cond())) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

async function world(o: WorldOptions = {}): Promise<World> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-ai-local-'));
  cleanups.push(() => fsp.rm(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  const stateDir = path.join(dir, 'state');
  const llm = path.join(dir, 'llm.sock');
  await fsp.mkdir(stateDir, { mode: 0o700 });
  const gemini = await startFakeGemini(o.gemini);
  cleanups.push(() => gemini.close());
  const startModel = () => startFakeLocalModel({ socket: llm, keepBodies: o.keepBodies, defaultReply: o.reply });
  let model = await startModel();
  cleanups.push(() => model.close());
  if (o.off) await model.close();
  const clock = manualClock(DAY0);
  const logs: string[] = [];
  const log = (l: string) => void logs.push(l);
  const config = testConfig({ backend: 'process', dataDir, ai: { ...AI, ...o.ai }, ...(o.brand ? { brand: o.brand } : {}) });
  const make = async () => {
    const usage = await openAiUsage({ dir: stateDir, clock, log, totalBudget: () => AI.totalBudgetMicroUsd });
    const broker = await createAiBroker({
      config,
      key: o.key === undefined ? FAKE_GEMINI_KEY : o.key,
      stateDir,
      usage,
      upstream: { origin: gemini.url, family: 4 },
      clock,
      log,
      version: '0.9.0',
      localSocket: llm,
      ...(o.reconcileMs ? { timeouts: { reconcileMs: o.reconcileMs } } : {}),
      localTimeouts: { readyEveryMs: 3_600_000, ...o.timeouts },
    });
    return { usage, broker };
  };
  let parts = await make();
  const stop = async () => {
    await parts.broker.close();
    await parts.usage.close();
  };
  cleanups.push(stop);
  const w: World = {
    dir,
    stateDir,
    llm,
    gemini,
    clock,
    logs,
    get model() { return model; },
    get usage() { return parts.usage; },
    get broker() { return parts.broker; },
    sock: (x) => aiSocketPath(config, x),
    async ctl(verb, args = {}) {
      const a = parseControlAnswer(verb, await parts.broker.control(JSON.stringify({ verb, ...args })));
      if (!a.ok) throw new Error(`${verb}: ${a.error}`);
      return a.answer;
    },
    state: async () => (await w.ctl('hello')).local?.state,
    async sync(users, budget = 5_000_000) {
      for (const x of users) await fsp.mkdir(path.dirname(w.sock(x)), { recursive: true, mode: 0o700 });
      const a = await w.ctl('sync', { workspaces: users.map((x) => ({ ...x, budgetMicroUsd: budget })) });
      expect(a.listening.every((l) => l.ok)).toBe(true);
    },
    async on() { model = await startModel(); },
    async restart() {
      await stop();
      parts = await make();
    },
  };
  await w.sync(o.users ?? [ALICE], o.budget);
  return w;
}
/** A world whose first probe has answered. */
async function ready(o: WorldOptions = {}): Promise<World> {
  const w = await world(o);
  await until(async () => (await w.state()) === (o.off ? 'off' : 'ready'), 'the first probe');
  return w;
}

interface Call {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  /** The answer ended as it should. */
  whole: boolean;
}
interface Open {
  answer: Promise<Call>;
  /** Resolves with the headers. */
  head: Promise<http.IncomingMessage>;
  req: http.ClientRequest;
}
const headersOf = (x: Who | null, more: Record<string, string | undefined> = {}) =>
  Object.fromEntries(Object.entries({ host: '127.0.0.1:7078', 'content-type': 'application/json', ...(x ? { authorization: `Bearer ${x.aiKey}` } : {}), ...more }).filter((e): e is [string, string] => e[1] !== undefined));

function open(w: World, x: Who, body: object | string | Buffer = chat(), o: { headers?: Record<string, string>; path?: string; method?: string; chunked?: boolean; pause?: boolean; promise?: number } = {}): Open {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const length = o.promise ?? Buffer.byteLength(data);
  const req = realRequest({ socketPath: w.sock(x), method: o.method ?? 'POST', path: o.path ?? AI_LOCAL_PATH, headers: { ...(o.headers ?? headersOf(x)), ...(o.chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': String(length) }) }, agent: false });
  const head = new Promise<http.IncomingMessage>((resolve, reject) => {
    req.on('response', resolve);
    req.on('error', reject);
  });
  head.catch(() => undefined);
  const answer = head.then(
    (res) =>
      new Promise<Call>((resolve) => {
        const parts: Buffer[] = [];
        if (o.pause) res.pause();
        else res.on('data', (c: Buffer) => parts.push(c));
        res.on('error', () => undefined);
        res.on('close', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(parts).toString('utf8'), whole: res.complete }));
      }),
  );
  answer.catch(() => undefined);
  if (o.promise !== undefined) req.write(data);
  else req.end(data);
  return { answer, head, req };
}
const ask = (...a: Parameters<typeof open>) => open(...a).answer;
const errorOf = (a: Call) => (JSON.parse(a.text) as { error: { message: string; details: { reason: string }[] } }).error;
const codeOf = (a: Call) => errorOf(a).details[0].reason.replace('cloud-ai-', '');
const geminiBody = { contents: [{ role: 'user', parts: [{ text: 'Say hello.' }] }] };
const gemini = (w: World, x: Who, o: { pause?: boolean } = {}) =>
  open(w, x, geminiBody, { ...o, path: `/v1beta/models/${GEMINI}:streamGenerateContent?alt=sse`, headers: { host: '127.0.0.1', 'content-type': 'application/json', 'x-goog-api-key': x.aiKey } });
const user = (w: World, x: Who = ALICE, budgetMicroUsd = 5_000_000) => w.ctl('user', { userId: x.userId, budgetMicroUsd });
const lines = (w: World) => w.logs.filter((l) => / local → /.test(l));
/** Opens a request and waits until the model server has it. */
async function running(w: World, x: Who, body?: object): Promise<Open> {
  const n = w.model.requests.length;
  const r = open(w, x, body);
  await until(() => w.model.requests.length > n, `${x.login}'s request at the model server`);
  return r;
}

/** A world whose model server is `answer`: called with the headers, before the body is read. */
async function served(timeouts: Partial<AiLocalTimeouts>, answer: http.RequestListener): Promise<World> {
  const w = await world({ off: true, timeouts: { readyEveryMs: 20, ...timeouts } });
  const server = http.createServer((req, res) => (req.url === '/ready' ? res.end('{"status":"ready"}') : answer(req, res)));
  await new Promise<void>((ok) => server.listen(w.llm, ok));
  cleanups.push(() => new Promise((ok) => { server.close(ok); server.closeAllConnections(); }));
  await until(async () => (await w.state()) === 'ready', 'the first probe');
  return w;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The bytes of `n` requests on one connection. */
const pipelined = (x: Who, n: number) => {
  const body = JSON.stringify(chat());
  return `POST ${AI_LOCAL_PATH} HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${x.aiKey}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`.repeat(n);
};

describe('the limits in time (spec §13.17 The local model)', () => {
  it('are the spec’s', () => {
    expect(AI_LOCAL_TIMEOUTS).toEqual({
      bodyBaseMs: 10_000,
      waitMs: 4 * 60_000,
      fairMs: 30_000,
      connectMs: 5_000,
      headersMs: 60_000,
      chunkMs: 300_000,
      totalMs: 30 * 60_000,
      backpressureMs: 30_000,
      readyEveryMs: 30_000,
      readyMs: 5_000,
    });
    expect(Object.isFrozen(AI_LOCAL_TIMEOUTS)).toBe(true);
  });
});

describe('the local model’s texts (spec §13.17 The local model)', () => {
  it('no text that stops OpenCode matches a retry or overflow pattern; the retried ones say what OpenCode does', () => {
    for (const t of [TEXTS.off, TEXTS.notAllowed, TEXTS.invalid]) expect(opencodeRetriesOrCompacts(t, JSON.stringify(t)), t).toBe(false);
    for (const t of [TEXTS.off, TEXTS.notAllowed, TEXTS.invalid, TEXTS.busy, TEXTS.upstreamBusy, TEXTS.tooLong, TEXTS.tooBig]) expect(t).toContain('Test 35B');
    expect(TEXTS.tooBig).toBe('This request is bigger than the 8 MiB Test 35B takes.');
    expect(TEXTS.busy).toBe('Test 35B is busy. OpenCode retries a few times; if it stops, send your message again in a minute.');
  });
});

d(`without ai.local ${OS_REASON}`, () => {
  it('the path is unknown, the control answers have no local, and nothing connects to the socket', async () => {
    const w = await world({ ai: { local: undefined } });
    const a = await ask(w, ALICE);
    expect([a.status, codeOf(a), errorOf(a).message]).toEqual([404, 'route', 'halugraph AI offers generateContent and streamGenerateContent only.']);
    expect(await w.ctl('hello')).not.toHaveProperty('local');
    expect(await user(w)).not.toHaveProperty('local');
    expect(w.model.readyRequests).toBe(0);
  });

  it('with ai.local but no socket path the broker does not start: no default could reach a real one', async () => {
    const w = await world();
    const config = testConfig({ backend: 'process', dataDir: path.join(w.dir, 'other'), ai: AI });
    await expect(createAiBroker({ config, key: null, stateDir: path.join(w.dir, 'other'), usage: null, upstream: { origin: w.gemini.url, family: 4 }, clock: w.clock, log: () => undefined, version: '0' })).rejects.toThrow(/localSocket/);
  });
});

d(`one local request ${OS_REASON}`, () => {
  it('the answer’s bytes arrive unchanged, under our own headers only', async () => {
    const w = await ready();
    w.model.script({ heartbeats: 3 });
    const a = await ask(w, ALICE);
    expect(a).toMatchObject({ status: 200, whole: true });
    expect(a.text).toBe(w.model.requests[0].sent);
    expect(a.text).toContain(': ping\n\n');
    expect(a.headers).toMatchObject({ 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    expect(Object.keys(a.headers).filter((h) => h.startsWith('x-fake') || h === 'set-cookie' || h.startsWith('access-control-'))).toEqual([]);
  });

  it('upstream: our headers only, the served name, bounded output; no key, login or client header', async () => {
    const w = await ready();
    await ask(w, ALICE, chat({ tools: TOOLS, max_tokens: 1e9, lora: 'x' }), { headers: headersOf(ALICE, { 'x-secret': 'client', cookie: 'a=b', 'user-agent': 'opencode' }) });
    const r = w.model.requests[0];
    expect(Object.keys(r.headers).sort()).toEqual(['connection', 'content-length', 'content-type', 'host', 'user-agent']);
    expect(r.headers).toMatchObject({ connection: 'close', 'content-type': 'application/json', host: 'localhost', 'user-agent': 'halugraph-ai/0.9.0' });
    expect(r.body).toMatchObject({ model: 'test-35b', stream: true, max_tokens: 32_000, stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: true } });
    expect(r.raw.toString('utf8')).not.toMatch(/alice|lora/);
    expect(r.raw.toString('utf8')).not.toContain(ALICE.aiKey);
  });

  it('the marker: constant per user, also after a restart; another for each user; not the id Google gets', async () => {
    const w = await ready({ users: [ALICE, BOB] });
    const first = async (x: Who) => {
      await ask(w, x, chat({ tools: TOOLS }));
      const raw = w.model.requests.at(-1)!.body as { tools: { function: { description: string } }[] };
      return /^Reference (\S+)\.\nRead a file\.$/.exec(raw.tools[0].function.description)![1];
    };
    const a = await first(ALICE);
    expect(await first(ALICE)).toBe(a);
    expect(await first(BOB)).not.toBe(a);
    const salt = await fsp.readFile(path.join(w.stateDir, 'safety-salt'));
    expect(aiSafetyId(salt, ALICE.userId)).not.toContain(a);
    await w.restart();
    await w.sync([ALICE, BOB]);
    expect(await first(ALICE)).toBe(a);
  });

  it('Google’s side sees nothing: no request, no reservation, the usage folder byte for byte as before', async () => {
    const w = await ready();
    await gemini(w, ALICE).answer;
    await until(async () => (await user(w)).reservedMicroUsd === 0 && (await user(w)).usedMicroUsd > 0);
    await w.restart();
    await w.sync([ALICE]);
    await until(async () => (await w.state()) === 'ready');
    const files = async () => Object.fromEntries(await Promise.all((await fsp.readdir(w.stateDir)).sort().map(async (f) => [f, await fsp.readFile(path.join(w.stateDir, f), 'utf8')])));
    const before = { files: await files(), usage: await user(w), overview: await w.ctl('overview') };
    w.model.script([{}, contextError400(), { cutAfter: 1 }]);
    for (let i = 0; i < 3; i++) await ask(w, ALICE);
    await ask(w, ALICE, 'not json');
    const after = await user(w);
    expect({ ...after, local: undefined }).toEqual({ ...before.usage, local: undefined });
    expect(await w.ctl('overview')).toEqual(before.overview);
    expect(await files()).toEqual(before.files);
    expect(w.gemini.requests).toHaveLength(1);
    expect(JSON.stringify(w.model.requests.map((r) => [r.headers, r.body]))).not.toContain(FAKE_GEMINI_KEY);
  });

  it('the journal: one line per forwarded request, dropped members by name, never a byte of a body or an answer', async () => {
    const w = await ready();
    const secret = 'sentinel-7391';
    w.model.script({ chunks: [secret] });
    const body = JSON.stringify(chat({ messages: [{ role: 'user', content: secret }], lora: secret, [`${secret} odd`]: 1 }));
    const a = await ask(w, ALICE, body);
    await until(() => lines(w).length === 1);
    expect(lines(w)[0]).toMatch(new RegExp(`^ai: alice #7 local → 200 ${body.length} ${Buffer.byteLength(a.text)} \\d+\\.\\d s dropped: lora,\\?$`));
    expect(w.logs.join('\n')).not.toContain(secret);
    expect(w.logs.join('\n')).not.toContain(ALICE.aiKey);
  });

  it.each([
    ['Google’s key is missing', { key: null }],
    ['no Gemini model has a price', { ai: { prices: [] } }],
  ] as [string, WorldOptions][])('works when %s', async (_name, o) => {
    const w = await ready(o);
    expect((await user(w)).problem?.code).toBe('off');
    expect(await ask(w, ALICE)).toMatchObject({ status: 200, whole: true });
  });

  it('works when today’s Gemini budget is used up', async () => {
    const w = await ready();
    const r = w.usage.tryReserve(ALICE.userId, 5_000_000, 0, 1e12, 1e12, 0);
    if (!r.ok) throw new Error('reserve');
    w.usage.settle(r.reservation, 5_000_000, null);
    expect((await user(w)).problem?.code).toBe('budget-user');
    expect((await ask(w, ALICE)).status).toBe(200);
  });
});

d(`the refusals and their order ${OS_REASON}`, () => {
  const over = 8 * MIB + 1;
  const wrong = { authorization: `Bearer ${BOB.aiKey}` };
  // each case is also wrong in what the next steps check, so the order shows
  it.each([
    ['a GET', { method: 'GET', headers: { host: 'evil.test' } }, 405, 'route'],
    ['a foreign Host', { headers: { host: 'evil.test', origin: 'http://x' } }, 400, 'request'],
    ['a browser', { headers: headersOf(null, { origin: 'http://x' }), path: `${AI_LOCAL_PATH}?key=1` }, 400, 'request'],
    ['key= in the query', { headers: headersOf(null), path: `${AI_LOCAL_PATH}?key=1` }, 400, 'request'],
    ['any other query', { path: `${AI_LOCAL_PATH}?a=1` }, 404, 'route'],
    ['a path beside it', { path: `${AI_LOCAL_PATH}/` }, 404, 'route'],
    ['no key', { headers: headersOf(null, { 'content-type': 'text/plain' }) }, 403, 'key'],
    ['another workspace’s key', { headers: headersOf(null, { ...wrong, 'content-type': 'text/plain' }) }, 403, 'key'],
    ['the key in Google’s header', { headers: headersOf(null, { 'x-goog-api-key': ALICE.aiKey }) }, 403, 'key'],
    ['no Bearer', { headers: headersOf(null, { authorization: ALICE.aiKey }) }, 403, 'key'],
    ['another content type', { headers: headersOf(ALICE, { 'content-type': 'text/plain' }), promise: over }, 400, 'request'],
    ['more than 8 MiB promised', { promise: over }, 413, 'too-big'],
  ] as [string, Parameters<typeof open>[3], number, string][])('%s', async (_name, o, status, code) => {
    const w = await ready();
    const r = open(w, ALICE, 'x', o);
    const a = await r.answer;
    r.req.destroy();
    expect([a.status, codeOf(a)]).toEqual([status, code]);
    if (code === 'too-big') expect(errorOf(a).message).toBe(TEXTS.tooBig);
    expect(a.headers.connection).toBe('close');
    expect(w.model.requests).toHaveLength(0);
  });

  it('a budget of 0 → not-allowed, before the state; user has no local then', async () => {
    const w = await ready({ budget: 0, off: true });
    const a = await ask(w, ALICE);
    expect([a.status, codeOf(a), errorOf(a).message]).toEqual([403, 'not-allowed', 'Test 35B is not available to your account.']);
    expect(await user(w, ALICE, 0)).not.toHaveProperty('local');
  });

  it('the body: another model, a picture by address, no JSON, more than promised by a chunked body', async () => {
    const w = await ready();
    const model = await ask(w, ALICE, chat({ model: GEMINI }));
    expect([model.status, codeOf(model), errorOf(model).message]).toEqual([404, 'model', 'This model is not offered here. Restart your workspace, or start a Gemini model in the Agent panel.']);
    const picture = await ask(w, ALICE, chat({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://10.0.0.1/x.png' } }] }] }));
    expect([picture.status, codeOf(picture)]).toEqual([400, 'request']);
    expect((await ask(w, ALICE, '{')).status).toBe(400);
    const r = open(w, ALICE, Buffer.alloc(over, 0x20), { chunked: true });
    const a = await r.answer;
    r.req.destroy();
    expect([a.status, codeOf(a)]).toEqual([413, 'too-big']);
    expect(w.model.requests).toHaveLength(0);
    // every slot is free again
    expect((await ask(w, ALICE)).status).toBe(200);
  });

  it('a body that does not come in time → 408', async () => {
    const w = await ready({ timeouts: { bodyBaseMs: 50 } });
    const r = open(w, ALICE, '{', { promise: 10 });
    expect((await r.answer).status).toBe(408);
  });

  it('a body in tiny pieces is refused after the first 64 KiB; small ones that a client may send pass', async () => {
    const w = await ready();
    const send = async (piece: number) => {
      const s = net.connect(w.sock(ALICE));
      cleanups.push(async () => s.destroy());
      s.on('error', () => undefined);
      let got = '';
      s.on('data', (c: Buffer) => (got += c.toString('utf8')));
      const body = JSON.stringify(big(200_000));
      s.write(`POST ${AI_LOCAL_PATH} HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${ALICE.aiKey}\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n`);
      let text = '';
      for (let i = 0; i < body.length; i += piece) {
        const part = body.slice(i, i + piece);
        text += `${part.length.toString(16)}\r\n${part}\r\n`;
      }
      s.write(`${text}0\r\n\r\n`);
      await until(() => got.includes('[DONE]') || got.includes('"error"'));
      return got;
    };
    const tiny = await send(1);
    expect(tiny).toMatch(/^HTTP\/1\.1 400 /);
    expect(tiny).toContain('halugraph AI takes a request in larger pieces only.');
    expect(tiny).toMatch(/connection: close/i);
    expect(w.model.requests).toHaveLength(0);
    expect(await send(100)).toMatch(/^HTTP\/1\.1 200 /);
  });

  it('100-continue is answered once there is room', async () => {
    const w = await ready();
    const s = net.connect(w.sock(ALICE));
    let got = '';
    s.on('data', (c: Buffer) => (got += c.toString('utf8')));
    const body = JSON.stringify(chat());
    s.write(`POST ${AI_LOCAL_PATH} HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${ALICE.aiKey}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nexpect: 100-continue\r\n\r\n`);
    await until(() => got.startsWith('HTTP/1.1 100'));
    s.write(body);
    await until(() => got.includes('[DONE]'));
    s.destroy();
  });

  it('an answer ends the row of retried refusals', async () => {
    const w = await ready();
    const five = async () => {
      w.model.script(Array.from({ length: 5 }, queueFull429));
      for (let i = 0; i < 5; i++) expect((await ask(w, ALICE)).status).toBe(503);
    };
    await five();
    expect((await ask(w, ALICE)).status).toBe(200);
    await five();
    expect((await user(w)).local).toEqual({ state: 'ready' });
  });

  it('refusals have a journal and a lastError of their own', async () => {
    const w = await ready({ reconcileMs: 20 });
    await ask(w, ALICE, chat({ model: 'local-other' }));
    expect(w.logs).toContain('ai: alice #7 local refused model (404)');
    let u = await user(w);
    expect(u.lastError).toBeUndefined();
    expect(u.local).toMatchObject({ state: 'ready', lastError: { code: 'model', at: new Date(DAY0).toISOString() } });
    // Gemini's first refusal in the same minute still gets its line
    await ask(w, ALICE, 'x', { path: '/v1beta/models/gemini-other:generateContent' });
    expect(w.logs).toContain('ai: alice #7 refused model (404)');
    u = await user(w);
    expect([u.lastError?.code, u.local?.lastError?.code]).toEqual(['model', 'model']);
    expect(u.lastError?.text).not.toBe(u.local?.lastError?.text);
    // the broker's timer ends the minute for both
    await ask(w, ALICE, chat({ model: 'local-other' }));
    w.clock.advance(60_000);
    await until(() => w.logs.includes('ai: alice #7 local refused 1 more in the last minute (model×1)'));
    // no audit event: the outbox belongs to the usage store
    expect((await w.ctl('sync', { workspaces: [] })).events.map((e) => e.reason)).toEqual(['model']);
  });

  it('a brand: its name for the AI, and off for everybody when its list leaves the site’s AI out', async () => {
    const pack = await readBrandPack(SAMPLE_PACK);
    const brand = (pack as { pack: { brand: Brand } }).pack.brand;
    const w = await ready({ brand: { ...brand, agents: ['site', 'opencode'] } });
    const a = await ask(w, ALICE, chat({ stream: false }));
    expect(errorOf(a).message).not.toMatch(/halugraph/);
    const none = await world({ brand: { ...brand, agents: ['opencode'] } });
    expect(await none.ctl('hello')).not.toHaveProperty('local');
    expect(codeOf(await ask(none, ALICE))).toBe('route');
  });
});

d(`room and turns ${OS_REASON}`, () => {
  it('2 requests per user and 4 in all, then 503 busy before the body; Gemini goes on', async () => {
    const w = await ready({ users: [ALICE, BOB, CAROL], reply: { hold: true } });
    const open1 = [await running(w, ALICE), await running(w, ALICE)];
    const third = open(w, ALICE, '{', { promise: 1000 });
    const a = await third.answer;
    third.req.destroy();
    expect([a.status, codeOf(a), a.headers['retry-after'], errorOf(a).message]).toEqual([503, 'busy', '10', TEXTS.busy]);
    const waiting = [open(w, BOB), open(w, BOB)];
    // bob's two hold their slots while they wait, so carol finds none
    await until(async () => (await ask(w, BOB)).status === 503);
    expect((await ask(w, CAROL)).status).toBe(503);
    expect(w.model.running).toBe(2);
    for (const x of [ALICE, BOB, CAROL]) expect(await gemini(w, x).answer).toMatchObject({ status: 200, whole: true });
    w.model.release();
    await until(() => w.model.requests.length === 4);
    await until(() => w.model.running === 2 && w.model.requests.slice(2).every((r) => r.sent));
    w.model.release();
    for (const r of [...open1, ...waiting]) expect(await r.answer).toMatchObject({ status: 200, whole: true });
    expect(w.model.maxRunning).toBe(2);
  });

  it('a free turn goes to a user who has none running, before an older request of one who has', async () => {
    const w = await ready({ users: [ALICE, BOB, CAROL], reply: { hold: true } });
    await running(w, ALICE, chat({ seed: 1 }));
    const bob = await running(w, BOB, chat({ seed: 2 }));
    open(w, ALICE, chat({ seed: 3 }));
    await until(async () => { const a = open(w, ALICE, '{', { promise: 9 }); const r = await a.answer; a.req.destroy(); return r.status === 503; }, 'alice’s second slot');
    open(w, CAROL, chat({ seed: 4 }));
    // two of alice's, one of bob's and carol's: every slot is taken
    await until(async () => { const b = open(w, BOB, '{', { promise: 9 }); const r = await b.answer; b.req.destroy(); return r.headers['retry-after'] === '10'; }, 'carol’s slot');
    bob.req.destroy();
    await until(() => w.model.requests.length === 3);
    expect(w.model.requests.map((r) => r.body.seed)).toEqual([1, 2, 4]);
    // nobody else waits: alice may have two
    w.model.release(2);
    await until(() => w.model.requests.length === 4);
    expect(w.model.requests[3].body.seed).toBe(3);
  });

  it('a user who holds both turns gives the newer one up when another user has waited; the older goes on', async () => {
    const w = await ready({ users: [ALICE, BOB], reply: { hold: true }, timeouts: { fairMs: 100 } });
    const old = await running(w, ALICE, chat({ seed: 1 }));
    const newer = await running(w, ALICE, chat({ seed: 2 }));
    await Promise.all([old.head, newer.head]);
    const bob = open(w, BOB, chat({ seed: 3 }));
    expect(await newer.answer).toMatchObject({ status: 200, whole: false });
    await until(() => w.model.requests.length === 3 && w.model.requests[2].sent !== '');
    expect(w.model.requests.map((r) => [r.body.seed, r.aborted])).toEqual([[1, false], [2, true], [3, false]]);
    expect(lines(w)[0]).toMatch(/ → 200 .* gave-way$/);
    w.model.release();
    expect((await old.answer).whole).toBe(true);
    expect((await bob.answer).whole).toBe(true);
  });

  it('one that has no headers yet gives way with a 503 that is retried', async () => {
    const w = await ready({ users: [ALICE, BOB], timeouts: { fairMs: 100 } });
    w.model.script([{ hold: true }, { hang: true }]);
    await running(w, ALICE);
    const newer = await running(w, ALICE);
    const bob = open(w, BOB);
    const a = await newer.answer;
    expect([a.status, codeOf(a), a.headers['retry-after']]).toEqual([503, 'busy', '15']);
    expect((await bob.answer).whole).toBe(true);
    expect(await w.state()).toBe('ready');
  });

  it('two users with one turn each keep them, however long a third waits', async () => {
    const w = await ready({ users: [ALICE, BOB, CAROL], reply: { hold: true }, timeouts: { fairMs: 20, waitMs: 300 } });
    const two = [await running(w, ALICE), await running(w, BOB)];
    expect((await ask(w, CAROL)).status).toBe(503);
    w.model.release();
    for (const r of two) expect((await r.answer).whole).toBe(true);
  });

  it('the wait for a turn counts from the request’s start, with its body', async () => {
    const w = await ready({ users: [ALICE, BOB], reply: { hold: true }, timeouts: { waitMs: 1000 } });
    await running(w, ALICE);
    await running(w, ALICE);
    const body = JSON.stringify(chat());
    const t0 = performance.now();
    const b = open(w, BOB, body.slice(0, 5), { promise: body.length });
    await sleep(800);
    b.req.end(body.slice(5));
    expect((await b.answer).status).toBe(503);
    expect(performance.now() - t0).toBeLessThan(1700);
  });

  it('a second request on the same connection ends with it, waiting or running', async () => {
    const w = await ready({ users: [ALICE, BOB], reply: { hold: true } });
    const s = net.connect(w.sock(ALICE));
    s.write(pipelined(ALICE, 2));
    await until(() => w.model.requests.length === 2);
    s.destroy();
    await until(() => w.model.requests.every((r) => r.aborted));
    await until(() => lines(w).length === 2);
    expect(lines(w).every((l) => / client-closed$/.test(l))).toBe(true);

    await running(w, BOB);
    await running(w, BOB);
    const waiting = net.connect(w.sock(ALICE));
    waiting.write(pipelined(ALICE, 2));
    await until(async () => (await ask(w, ALICE, '{')).status === 503, 'both slots taken');
    waiting.destroy();
    await until(async () => {
      // two slots at once: both waiting requests are gone
      const two = [open(w, ALICE, '{', { promise: 9 }), open(w, ALICE, '{', { promise: 9 })];
      const first = await Promise.race([...two.map((r) => r.head.then(() => false, () => false)), sleep(100).then(() => true)]);
      for (const r of two) r.req.destroy();
      return first;
    }, 'both slots free');
    expect(w.model.requests).toHaveLength(4);
  });

  it('a removed workspace ends its waiting requests, also a second one on the same connection', async () => {
    const w = await ready({ users: [ALICE, BOB], reply: { hold: true }, timeouts: { waitMs: 60_000 } });
    const bob = [await running(w, BOB), await running(w, BOB)];
    const s = net.connect(w.sock(ALICE));
    s.on('error', () => undefined);
    s.write(pipelined(ALICE, 2));
    await until(async () => (await ask(w, ALICE, '{')).status === 503, 'both slots taken');
    await w.sync([BOB]);
    await w.sync([ALICE, BOB]);
    // bob still has both turns, and alice's slots are free again
    await until(async () => (await ask(w, ALICE, '{')).status === 400, 'a free slot');
    w.model.release();
    for (const r of bob) expect((await r.answer).whole).toBe(true);
    expect(w.model.requests).toHaveLength(2);
  });

  it('a drain ends a request that waits, and never sends it', async () => {
    const w = await ready({ users: [ALICE, BOB], reply: { hold: true } });
    await running(w, ALICE);
    await running(w, ALICE);
    const b = [open(w, BOB), open(w, BOB)];
    await until(async () => (await ask(w, BOB, '{')).status === 503);
    await w.broker.drain(20);
    for (const r of b) await expect(r.answer).rejects.toThrow(/hang up|ECONNRESET/);
    expect(w.model.requests).toHaveLength(2);
    expect(lines(w)).toHaveLength(2);
    for (const l of lines(w)) expect(l).toMatch(/ shutdown$/);
  });

  it('a client that leaves the queue frees its slot at once', async () => {
    const w = await ready({ users: [ALICE, BOB], reply: { hold: true } });
    await running(w, ALICE);
    await running(w, ALICE);
    const gone = [open(w, BOB), open(w, BOB)];
    await until(async () => (await ask(w, BOB, '{')).status === 503);
    for (const g of gone) g.req.destroy();
    await until(async () => (await ask(w, BOB, '{')).status === 400, 'a free slot');
    expect(w.model.requests).toHaveLength(2);
  });

  it('no turn in time → 503 busy', async () => {
    const w = await ready({ users: [ALICE, BOB], reply: { hold: true }, timeouts: { waitMs: 300 } });
    await running(w, ALICE);
    await running(w, ALICE);
    let last!: Call;
    await until(async () => (last = await ask(w, BOB)).headers['retry-after'] === '15', 'bob’s turn to time out');
    expect([last.status, codeOf(last)]).toEqual([503, 'busy']);
    expect(w.model.requests).toHaveLength(2);
    w.model.release();
    await until(() => w.model.running === 0);
    const b = open(w, BOB);
    await until(() => w.model.requests.length === 3 && w.model.requests[2].sent !== '');
    w.model.release();
    expect((await b.answer).status).toBe(200);
  });

  it('a request whose turn comes when the model is off is refused, not sent', async () => {
    const w = await ready({ users: [ALICE, BOB], reply: { hold: true }, timeouts: { readyEveryMs: 20, readyMs: 60 } });
    const a = [await running(w, ALICE), await running(w, ALICE)];
    for (const r of a) await r.head;
    const b = open(w, BOB);
    open(w, BOB);
    // both of bob's have their slots: past the first look at the state
    await until(async () => (await ask(w, BOB)).status === 503);
    w.model.ready = 'hang';
    await until(async () => (await w.state()) === 'off');
    w.model.release();
    const answer = await b.answer;
    expect([answer.status, codeOf(answer)]).toEqual([403, 'off']);
    expect(w.model.requests).toHaveLength(2);
  });

  it('bytes have a limiter of their own: 512 MiB a minute, and Gemini’s is untouched', async () => {
    const w = await ready();
    const headers = headersOf(ALICE);
    let a!: Call;
    // a chunked body counts as 8 MiB: 64 of them fill the bucket (the `ai` bucket takes 120)
    for (let i = 0; i < 64; i++) expect((await ask(w, ALICE, '{', { headers, chunked: true })).status).toBe(400);
    a = await ask(w, ALICE, '{', { headers, chunked: true });
    expect([a.status, codeOf(a)]).toEqual([503, 'busy']);
    expect(await gemini(w, ALICE).answer).toMatchObject({ status: 200 });
    w.clock.advance(60_000);
    a = await ask(w, ALICE);
    expect(a.status).toBe(200);
  });

  it('the received body is gone when the new one is written', async () => {
    const w = await ready({ keepBodies: false });
    const size = 7 * MIB;
    let body: Buffer | null = Buffer.from(JSON.stringify(big(size)));
    const before = await retainedArrayBuffers();
    const gc = (globalThis as { gc?: () => void }).gc ?? (vm.runInNewContext('gc') as () => void);
    let held = Infinity;
    encoding.look = () => {
      for (let i = 0; i < 20 && held > size / 2; i++) {
        gc();
        held = process.memoryUsage().arrayBuffers - before;
      }
    };
    // the client's own copy is in `before`
    expect((await ask(w, ALICE, body)).status).toBe(200);
    body = null;
    expect(held).toBeLessThan(size / 2);
  });

  it('bodies are not kept: what is sent is let go, what waits is held once', async () => {
    const w = await ready({ users: [ALICE, BOB], reply: { hold: true }, keepBodies: false });
    const stream = gemini(w, BOB, { pause: true });
    await stream.head;
    const before = await retainedArrayBuffers();
    let body: string | null = JSON.stringify(big(7 * MIB));
    const send = async (x: Who) => {
      const r = open(w, x, body!);
      await new Promise((ok) => r.req.on('finish', ok));
      return r;
    };
    await send(ALICE);
    await send(ALICE);
    await until(() => w.model.requests.length === 2);
    await send(BOB);
    await send(BOB);
    body = null;
    await until(async () => (await ask(w, BOB)).status === 503);
    // the two that wait hold 14 MiB; a raw body or a sent one kept anywhere would add 7 more each
    let held = Infinity;
    await until(async () => (held = (await retainedArrayBuffers()) - before) < 18 * MIB, `the bodies to go (${Math.round(held / MIB)} MiB held)`);
  });
});

d(`forwarding and errors ${OS_REASON}`, () => {
  it.each([
    ['the context error', contextError400(), 413, 'too-big', TEXTS.tooLong],
    ['413', { status: 413, error: { message: 'x', type: 'x' } }, 413, 'too-big', TEXTS.tooLong],
    ['507, a prompt that can never fit', { status: 507, error: { message: 'x', type: 'server_error', code: 'insufficient_memory_permanent' } }, 413, 'too-big', TEXTS.tooLong],
    ['429', queueFull429(), 503, 'busy', TEXTS.busy],
    ['503', loading503(), 503, 'busy', TEXTS.busy],
    ['500', { status: 500, error: { message: 'secret-detail', type: 'x' } }, 503, 'upstream-busy', TEXTS.upstreamBusy],
    ['another 400', { status: 400, error: { message: 'secret-detail', type: 'x' } }, 400, 'upstream-invalid', TEXTS.invalid],
    ['404', { status: 404, error: { message: 'secret-detail', type: 'x' } }, 400, 'upstream-invalid', TEXTS.invalid],
    ['a redirect', { status: 307, error: { message: 'x', type: 'x' }, headers: { location: 'http://127.0.0.1:1/' } }, 400, 'upstream-invalid', TEXTS.invalid],
  ] as [string, FakeLocalReply, number, string, string][])('%s', async (_name, reply, status, code, text) => {
    const w = await ready();
    w.model.script(reply);
    const a = await ask(w, ALICE);
    expect([a.status, codeOf(a), errorOf(a).message]).toEqual([status, code, text]);
    expect(a.headers['retry-after']).toBe(code === 'busy' ? '15' : undefined);
    expect(a.text + w.logs.join('\n')).not.toContain('secret-detail');
    await until(() => lines(w).length === 1);
    expect(lines(w)[0]).toContain(` local → ${status} ${code} (server ${(reply as { status: number }).status}) `);
    expect(await w.state()).toBe('ready');
    expect((await ask(w, ALICE)).status).toBe(200);
  });

  it('an error event passes; a cut after the 200 breaks the client’s connection', async () => {
    const w = await ready();
    w.model.script([{ chunks: ['a'], errorEvent: 'out of memory' }, { cutAfter: 1 }]);
    const a = await ask(w, ALICE);
    expect(a.whole).toBe(true);
    expect(a.text).toContain('out of memory');
    expect(await ask(w, ALICE)).toMatchObject({ status: 200, whole: false });
    await until(() => lines(w).length === 2);
    expect(lines(w)[1]).toMatch(/ → 200 .* cut$/);
  });

  it('an answer without a length or chunks is whole only when it ends with [DONE]', async () => {
    const w = await ready();
    w.model.script([{ unframed: true }, { unframed: true, cutAfter: 1 }, { unframed: true, chunks: ['data: [DONE]'], cutAfter: 1 }]);
    const a = await ask(w, ALICE);
    expect(a.whole).toBe(true);
    expect(a.text).toBe(w.model.requests[0].sent);
    for (let i = 0; i < 2; i++) expect(await ask(w, ALICE)).toMatchObject({ status: 200, whole: false });
    await until(() => lines(w).length === 3);
    expect(lines(w)[0]).not.toMatch(/ cut$/);
    expect(lines(w)[1]).toMatch(/ → 200 .* cut$/);
  });

  it('an unframed answer that the broker ends itself is not whole either', async () => {
    const w = await ready({ timeouts: { chunkMs: 60 } });
    w.model.script({ unframed: true, hold: true });
    expect(await ask(w, ALICE)).toMatchObject({ status: 200, whole: false });
    await until(() => lines(w).length === 1);
    expect(lines(w)[0]).toMatch(/ timeout$/);
  });

  it('an upload slower than the time to connect, then headers slower than the rest of the upload’s: each has its own time', async () => {
    const w = await served({ connectMs: 150, headersMs: 1200 }, (req, res) => {
      setTimeout(() => {
        req.resume();
        req.on('end', () => setTimeout(() => res.end('data: [DONE]\n\n'), 800));
      }, 800);
    });
    expect(await ask(w, ALICE, big(6 * MIB))).toMatchObject({ status: 200, whole: true });
  });

  it('the whole time counts from when the body was sent', async () => {
    const w = await served({ totalMs: 1200 }, (req, res) => {
      setTimeout(() => {
        req.resume();
        req.on('end', () => {
          res.write(': ping\n\n');
          setTimeout(() => res.end('data: [DONE]\n\n'), 800);
        });
      }, 800);
    });
    expect(await ask(w, ALICE, big(6 * MIB))).toMatchObject({ status: 200, whole: true });
  });

  it('an answer that starts before the body is read is not cut by the time to the headers', async () => {
    const w = await served({ headersMs: 400 }, (req, res) => {
      res.write(': ping\n\n');
      setTimeout(() => {
        req.resume();
        req.on('end', () => setTimeout(() => res.end('data: [DONE]\n\n'), 1000));
      }, 100);
    });
    expect(await ask(w, ALICE, big(6 * MIB))).toMatchObject({ status: 200, whole: true });
  });

  it('… and has the whole time as its limit even when the body is never read', async () => {
    const w = await served({ totalMs: 300 }, (_req, res) => {
      const beat = setInterval(() => res.write(': ping\n\n'), 20);
      res.on('close', () => clearInterval(beat));
    });
    expect(await ask(w, ALICE, big(6 * MIB))).toMatchObject({ status: 200, whole: false });
    expect(lines(w)[0]).toMatch(/ timeout$/);
  });

  it('… and when it ends before the body is read, the connection to the server ends too', async () => {
    let seen!: http.IncomingMessage;
    const w = await served({}, (req, res) => {
      seen = req;
      res.writeHead(200, { 'content-length': 14 });
      res.write('data: [DONE]\n\n');
    });
    expect(await ask(w, ALICE, big(6 * MIB))).toMatchObject({ status: 200, whole: true });
    seen.on('error', () => undefined);
    seen.resume();
    await until(() => seen.closed);
    // the rest of the body was not sent any more
    expect(seen.complete).toBe(false);
  });

  it('a slow client that does read is not cut', async () => {
    let drained = false;
    const w = await served({ backpressureMs: 700 }, (req, res) => {
      req.resume();
      res.write('x'.repeat(8 * MIB), () => {
        drained = true;
        setTimeout(() => res.end('data: [DONE]\n\n'), 1200);
      });
    });
    const r = open(w, ALICE, chat(), { pause: true });
    const res = await r.head;
    await sleep(200);
    expect(drained).toBe(false);
    res.resume();
    expect((await r.answer).whole).toBe(true);
  });

  it('no headers in time → 503 upstream-busy; the request to the server ends', async () => {
    const w = await ready({ timeouts: { headersMs: 60 } });
    w.model.script({ hang: true });
    const a = await ask(w, ALICE);
    expect([a.status, codeOf(a), errorOf(a).message]).toEqual([503, 'upstream-busy', TEXTS.upstreamBusy]);
    await until(() => w.model.requests[0].aborted);
  });

  it.each([['chunkMs', { chunkMs: 60 }], ['totalMs', { totalMs: 60 }]] as [string, Partial<AiLocalTimeouts>][])('%s cuts an answer that stands still', async (_name, timeouts) => {
    const w = await ready({ timeouts });
    w.model.script({ hold: true });
    expect(await ask(w, ALICE)).toMatchObject({ status: 200, whole: false });
    await until(() => w.model.requests[0].aborted && lines(w).length === 1);
    expect(lines(w)[0]).toMatch(/ timeout$/);
  });

  it('heartbeats keep a silent answer alive past the chunk limit; the broker adds no line of its own', async () => {
    const w = await ready({ timeouts: { chunkMs: 400 } });
    w.model.script({ heartbeats: 12, delayMs: 50, chunks: ['x'] });
    const a = await ask(w, ALICE);
    expect(a.whole).toBe(true);
    expect(a.text).toBe(w.model.requests[0].sent);
  });

  it('a client that does not read: the server is paused, then the request ends', async () => {
    const w = await ready({ timeouts: { backpressureMs: 100 } });
    w.model.script({ chunks: Array.from({ length: 400 }, () => 'x'.repeat(64 * 1024)) });
    const r = open(w, ALICE, chat(), { pause: true });
    await r.head;
    await until(() => w.model.requests[0].aborted);
    expect(w.model.requests[0].sent.length).toBeLessThan(20 * MIB);
    r.req.destroy();
  });

  it('a client that goes away closes the server’s request, before and after the headers; the state stays', async () => {
    const w = await ready();
    const probes = w.model.readyRequests;
    w.model.script([{ hang: true }, { hold: true }]);
    const a = await running(w, ALICE);
    a.req.destroy();
    await until(() => w.model.requests[0].aborted);
    const b = await running(w, ALICE);
    await b.head;
    b.req.destroy();
    await until(() => w.model.requests[1].aborted && lines(w).length === 2);
    expect(lines(w)[0]).toMatch(/ → - .* client-closed$/);
    expect(lines(w)[1]).toMatch(/ → 200 .* client-closed$/);
    expect(await w.state()).toBe('ready');
    expect(w.model.readyRequests).toBe(probes);
    expect((await user(w)).local).toEqual({ state: 'ready' });
  });

  it('a crash in the route: 503, everything released, a Gemini stream beside it stays whole', async () => {
    const w = await ready({ gemini: { defaultReply: { chunks: Array.from({ length: 20 }, (_, i) => `part ${i};`), delayMs: 10 } } });
    const g = gemini(w, ALICE);
    await g.head;
    for (let i = 0; i < 5; i++) {
      crash = new Error('boom');
      expect((await ask(w, ALICE)).status).toBe(503);
    }
    expect(w.logs.some((l) => l.includes('internal error: boom'))).toBe(true);
    const both = [open(w, ALICE), open(w, ALICE)];
    for (const r of both) expect((await r.answer).status).toBe(200);
    const a = await g.answer;
    expect(a.whole).toBe(true);
    expect(a.text).toContain('part 19;');
  });

  it('a Gemini stream stays whole beside large local bodies', async () => {
    const w = await ready({ gemini: { defaultReply: { chunks: Array.from({ length: 30 }, (_, i) => `part ${i};`), delayMs: 10 } }, keepBodies: false });
    const g = gemini(w, ALICE);
    await g.head;
    const body = JSON.stringify(big(7 * MIB));
    for (let i = 0; i < 4; i++) expect((await ask(w, ALICE, body)).status).toBe(200);
    expect(await g.answer).toMatchObject({ whole: true, text: expect.stringContaining('part 29;') as string });
  });

  it('a drain lets a request finish, then ends it; a removed workspace ends its own at once', async () => {
    const w = await ready({ users: [ALICE, BOB], reply: { hold: true } });
    const a = await running(w, ALICE);
    await a.head;
    const b = await running(w, BOB);
    await b.head;
    await w.sync([BOB]);
    expect((await a.answer).whole).toBe(false);
    await until(() => w.model.requests[0].aborted);
    const drained = w.broker.drain(5_000);
    w.model.release();
    expect((await b.answer).whole).toBe(true);
    await drained;
    expect(lines(w)[0]).toMatch(/ reconcile$/);
  });

  it('a drain that runs out ends the request at the model server', async () => {
    const w = await ready({ reply: { hold: true } });
    const a = await running(w, ALICE);
    await a.head;
    await w.broker.drain(20);
    expect((await a.answer).whole).toBe(false);
    await until(() => w.model.requests[0].aborted);
    expect(lines(w)[0]).toMatch(/ shutdown$/);
  });
});

d(`the state ${OS_REASON}`, () => {
  it('before the first probe has answered: "starting" in the answers, at once, and a request is tried', async () => {
    const w = await world({ timeouts: { readyMs: 60_000 } });
    w.model.ready = 'hang';
    await w.restart();
    await w.sync([ALICE]);
    await until(() => w.model.readyRequests >= 2);
    expect(await w.state()).toBe('starting');
    expect((await user(w)).local).toEqual({ state: 'starting' });
    expect((await ask(w, ALICE)).status).toBe(200);
  });

  it('loading → 503 busy; no answer in time → off', async () => {
    const w = await world({ timeouts: { readyEveryMs: 20, readyMs: 100 } });
    w.model.ready = 'loading';
    await until(async () => (await w.state()) === 'starting' && w.logs.some((l) => l.includes('starting')));
    const a = await ask(w, ALICE);
    expect([a.status, codeOf(a), a.headers['retry-after']]).toEqual([503, 'busy', '15']);
    w.model.ready = 'hang';
    await until(async () => (await w.state()) === 'off');
    expect(w.model.requests).toHaveLength(0);
  });

  it('off: 403 that stops OpenCode; on again with a later probe', async () => {
    const w = await ready({ off: true, timeouts: { readyEveryMs: 20 } });
    const a = await ask(w, ALICE);
    expect([a.status, codeOf(a), errorOf(a).message]).toEqual([403, 'off', 'Test 35B cannot be reached right now: the computer it runs on may be off. Wait until it is back, or start a Gemini model in the Agent panel.']);
    expect((await user(w)).local).toMatchObject({ state: 'off', lastError: { code: 'off' } });
    // Gemini's state is not touched
    expect((await user(w)).problem).toBeUndefined();
    await w.on();
    await until(async () => (await w.state()) === 'ready');
    expect((await ask(w, ALICE)).status).toBe(200);
    // one line per change, not per probe
    expect(w.logs.filter((l) => l.startsWith('ai: local model'))).toEqual(['ai: local model test-35b: off', 'ai: local model test-35b: ready']);
  });

  it('a connection that breaks before the headers: 503 busy and a probe at once; only a failed probe turns it off', async () => {
    const w = await ready();
    const probes = w.model.readyRequests;
    w.model.script({ drop: true });
    const a = await ask(w, ALICE);
    expect([a.status, codeOf(a), a.headers['retry-after']]).toEqual([503, 'busy', '15']);
    await until(() => w.model.readyRequests === probes + 1);
    expect(await w.state()).toBe('ready');
    expect((await ask(w, ALICE)).status).toBe(200);
    await w.model.close();
    expect((await ask(w, ALICE)).status).toBe(503);
    await until(async () => (await w.state()) === 'off');
    expect((await ask(w, ALICE)).status).toBe(403);
  });

  it('a failed connection whose probe has not answered yet turns nothing off', async () => {
    const w = await ready({ timeouts: { readyMs: 60_000 } });
    const probes = w.model.readyRequests;
    w.model.ready = 'hang';
    w.model.script({ drop: true });
    expect((await ask(w, ALICE)).status).toBe(503);
    await until(() => w.model.readyRequests === probes + 1);
    expect(await w.state()).toBe('ready');
    expect((await ask(w, ALICE)).status).toBe(200);
  });

  it('a connection that is not made in time: 503 busy and a probe at once', async () => {
    const w = await ready({ timeouts: { connectMs: 50 } });
    const probes = w.model.readyRequests;
    unconnected = true;
    const a = await ask(w, ALICE);
    expect([a.status, codeOf(a), a.headers['retry-after']]).toEqual([503, 'busy', '15']);
    await until(() => w.model.readyRequests === probes + 1);
    expect(await w.state()).toBe('ready');
  });

  it('a connection that fails during a probe has it asked once more', async () => {
    const w = await ready({ timeouts: { readyMs: 400 } });
    const probes = w.model.readyRequests;
    w.model.ready = 'hang';
    w.model.script([{ drop: true }, { drop: true }]);
    await ask(w, ALICE);
    await until(() => w.model.readyRequests === probes + 1);
    await ask(w, ALICE);
    w.model.ready = 'ready';
    // the one without an answer, its repetition, and the one the second failure asked for
    await until(() => w.model.readyRequests === probes + 3);
    expect(await w.state()).toBe('ready');
  });

  it('one probe without an answer in time is asked again at once and changes nothing; two in a row are off', async () => {
    const w = await ready({ timeouts: { readyEveryMs: 30, readyMs: 300 } });
    w.model.ready = 'hang';
    const probes = w.model.readyRequests;
    await until(() => w.model.readyRequests > probes);
    w.model.ready = 'ready';
    await until(() => w.model.readyRequests > probes + 3);
    expect(w.logs.filter((l) => l.startsWith('ai: local model'))).toEqual(['ai: local model test-35b: ready']);
    w.model.ready = 'hang';
    await until(async () => (await w.state()) === 'off');
  });

  it('no probe after the broker has closed', async () => {
    const w = await ready({ timeouts: { readyEveryMs: 10 } });
    await w.broker.close();
    await sleep(30);
    const probes = w.model.readyRequests;
    await sleep(100);
    expect(w.model.readyRequests).toBe(probes);
  });

  it('a socket file nobody listens on, and anything but "ready" from /ready', async () => {
    const w = await ready({ off: true, timeouts: { readyEveryMs: 20 } });
    const raw = http.createServer((_req, res) => res.end(randomBytes(20_000).toString('hex')));
    await new Promise<void>((ok) => raw.listen(w.llm, ok));
    cleanups.push(() => new Promise((ok) => { raw.closeAllConnections(); raw.close(ok); }));
    await until(async () => (await w.state()) === 'starting');
  });
});
