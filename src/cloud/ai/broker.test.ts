/**
 * halugraph AI's broker (spec §13.17 The broker, One request): the listeners and their reconcile, one request step by
 * step, admission, forwarding and streaming, settlement, the control verbs and the journal.
 *
 * Unix sockets in a temp dir (the process backend's layout, `<data_dir>/run/<userId>/ai/gemini.sock`), requests with
 * `http.request({socketPath})`, the real usage store (src/cloud/ai/usage.ts) in a temp dir, the real scanner
 * (scan.ts), a manual clock. NEVER a real Google call: the only upstream is the fake Gemini, and a suite-wide spy fails
 * on any `http(s).request` to a host that is not loopback.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HALUGRAPH } from '../../shared/brands/halugraph';
import type { AgentOffer } from '../../shared/offeredAgents';
import { makeRng } from '../../shared/testHelpers';
import {
  AI_BUDGET_TOTAL_TEXT,
  AI_BUDGET_USER_TEXT,
  AI_OFF_TEXT,
  AI_REFUSALS,
  aiBudgetRequestText,
  aiModelQuotaText,
  aiModelText,
  aiTooBigText,
  costMicroUsd,
  minReserveMicroUsd,
  opencodeRetriesOrCompacts,
  OPENCODE_OVERFLOW_PATTERNS,
  OPENCODE_RETRY_PATTERNS,
  AI_EXTRA_OVERFLOW_PATTERNS,
  AI_EXTRA_RETRY_PATTERNS,
  usageFromMetadata,
  type AiPrice,
} from '../../shared/halugraphAi';
import { aiKeyOf, aiSafetyId } from '../aiKey';
import { createRateLimiter } from '../auth/rateLimit';
import type { AiConfig, CloudConfig, RateLimiter } from '../contracts';
import { isLoopbackHost } from '../loopback';
import {
  apiKeyInvalid400,
  DEFAULT_USAGE,
  FAKE_GEMINI_KEY,
  invalidArgument400,
  quota429PerDay,
  rpm429,
  startFakeGemini,
  unavailable503,
  type FakeGemini,
  type FakeGeminiOptions,
} from '../testing/fakeGemini';
import { manualClock, testConfig, type ManualClock } from '../testing/serviceFakes';
import { AI_BROKER_TEXTS, AI_INFLIGHT_BYTES, createAiBroker, type AiBroker, type AiBrokerLimits, type AiBrokerTimeouts } from './broker';
import { aiSocketPath, parseControlAnswer, type AiSyncEntry, type ControlAnswers, type ControlVerb } from './protocol';
import { openAiUsage, type AiUsageStore } from './usage';
import { GOOGLE_GEMINI_ORIGIN } from './upstream';
import type { Brand } from '../../shared/brand';
import { readBrandPack } from '../brandPack';
import { SAMPLE_PACK } from '../testing/samplePack';

const LINUX = process.platform !== 'win32';
const d = LINUX ? describe : describe.skip;
const OS_REASON = '(cloud mode is Linux-only (spec §13))';

// ---------------------------------------------------------------------------------------------------------------
// Never a real call (spec §13.11)
// ---------------------------------------------------------------------------------------------------------------

const realHttpRequest = http.request;
const realHttpsRequest = https.request;
const offLoopback: string[] = [];
function guard(real: typeof http.request) {
  return ((...args: unknown[]) => {
    const [a, b] = args;
    const host = typeof a === 'string' || a instanceof URL ? new URL(String(a)).hostname : String(((a ?? b ?? {}) as { hostname?: string; host?: string }).hostname ?? ((a ?? b ?? {}) as { host?: string }).host ?? 'localhost');
    const viaSocket = !!((a ?? {}) as { socketPath?: string }).socketPath;
    if (!viaSocket && !isLoopbackHost(host)) {
      offLoopback.push(host);
      throw new Error(`a test reached for ${host}: never a real Google call (spec §13.11)`);
    }
    return (real as (...x: unknown[]) => http.ClientRequest)(...args);
  }) as typeof http.request;
}
let oldUmask = 0;
beforeAll(() => {
  vi.spyOn(http, 'request').mockImplementation(guard(realHttpRequest));
  vi.spyOn(https, 'request').mockImplementation(guard(realHttpsRequest as typeof http.request) as typeof https.request);
  // the unit's UMask=0077 (spec §13.17 Host layout): the listeners must still be 0666
  oldUmask = process.umask(0o077);
});
afterAll(() => {
  process.umask(oldUmask);
  vi.restoreAllMocks();
  expect(offLoopback).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------------

const MIB = 1024 * 1024;
const MODEL = 'gemini-3.8-flash';
const DAY0 = Date.parse('2026-10-11T10:00:00.000Z');
const PRICE: AiPrice = { model: MODEL, from: '2026-09-02', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 };
const PRICE_2027: AiPrice = { model: MODEL, from: '2027-01-01', inputPico: 1_500_000, outputPico: 7_500_000, cachedInputPico: 150_000, audioInputPico: 1_500_000 };
const AI: AiConfig = {
  access: 'everyone',
  dailyBudgetMicroUsd: 5_000_000,
  totalBudgetMicroUsd: 15_000_000,
  model: MODEL,
  thinking: 'medium',
  upstreamIp: 'ipv4',
  prices: [PRICE, PRICE_2027],
  maxOutputTokens: 32_000,
  contextTokens: 1_048_576,
  maxRequestBytes: 50 * MIB,
  concurrencyPerUser: 4,
  concurrencyTotal: 12,
};
const MIN_RESERVE = minReserveMicroUsd(PRICE, AI.maxOutputTokens); // 123 072 µUSD
const STREAM = `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`;
const GENERATE = `/v1beta/models/${MODEL}:generateContent`;

const ALICE = { userId: 101, login: 'alice', seq: 7, aiKey: aiKeyOf('workspace-key-of-alice-1') };
const BOB = { userId: 102, login: 'bob', seq: 8, aiKey: aiKeyOf('workspace-key-of-bob-1') };
type Who = typeof ALICE;
const entry = (w: Who, budgetMicroUsd = 5_000_000, aiKey = w.aiKey): AiSyncEntry => ({ userId: w.userId, login: w.login, seq: w.seq, aiKey, budgetMicroUsd });

const TEXT_BODY = { contents: [{ role: 'user', parts: [{ text: 'Say hello.' }] }], generationConfig: { maxOutputTokens: 32000, thinkingConfig: { thinkingLevel: 'high', thinkingBudget: 2048, includeThoughts: true } } };
const PDF_DATA = randomBytes(3000).toString('base64');
const PDF_BODY = { contents: [{ role: 'user', parts: [{ text: 'Read this.' }, { inlineData: { mimeType: 'application/pdf', data: PDF_DATA } }] }], generationConfig: { maxOutputTokens: 32000 } };
const FULL_CONTEXT = { promptTokenCount: 1_048_576, candidatesTokenCount: 100, totalTokenCount: 1_048_676 };

interface World {
  dir: string;
  dataDir: string;
  stateDir: string;
  fake: FakeGemini;
  clock: ManualClock;
  logs: string[];
  usage: AiUsageStore;
  config: CloudConfig;
  broker: AiBroker;
  /** Make `<data_dir>/run/<userId>/ai/` (wsd/local.ts's job). */
  aiDir(w: Who): Promise<string>;
  sock(w: Who): string;
  sync(entries: AiSyncEntry[], ackEvents?: number): Promise<ControlAnswers['sync']>;
  ctl<V extends ControlVerb>(verb: V, args?: Record<string, unknown>): Promise<ControlAnswers[V]>;
  /** Put `microUsd` settled into today's usage of a user (through the store's own API). */
  charge(userId: number, microUsd: number): Promise<void>;
  reopen(o?: Partial<WorldOptions>): Promise<void>;
  close(): Promise<void>;
}
interface WorldOptions {
  /** The docker backend's layout: wsd's socket in `<temp>/wsd/wsd.sock`, the sockets in `<temp>/wsd/ws/<seq>/ai/`. */
  docker: boolean;
  /** A folder under the temp dir's `data/` that the data dir is in (long socket paths). */
  dataSub: string;
  limiter: RateLimiter;
  /** The clock (when a test made one for its limiter). */
  clockOf: ManualClock;
  ai: Partial<AiConfig> | null;
  /** *(brands)* The running brand's list of AIs. */
  agents?: AgentOffer;
  /** The running brand (instead of `agents`). */
  brand?: Brand;
  key: string | null | 'malformed';
  timeouts: Partial<AiBrokerTimeouts>;
  limits: Partial<AiBrokerLimits>;
  fake: FakeGeminiOptions;
  start: number;
}

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function world(o: Partial<WorldOptions> = {}): Promise<World> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-ai-broker-'));
  const dataDir = path.join(dir, 'data', o.dataSub ?? '');
  const stateDir = path.join(dir, 'state');
  await fsp.mkdir(stateDir, { mode: 0o700 });
  const fake = await startFakeGemini(o.fake);
  const clock = o.clockOf ?? manualClock(o.start ?? DAY0);
  const logs: string[] = [];
  const log = (l: string) => logs.push(l);
  let opts = o;
  const ai = (): AiConfig | null => (opts.ai === null ? null : { ...AI, ...(opts.ai ?? {}) });
  const make = async () => {
    const base = testConfig({ backend: 'process', dataDir, ai: ai(), ...(opts.brand ? { brand: opts.brand } : opts.agents ? { brand: { ...HALUGRAPH, agents: opts.agents } } : {}) });
    const config = opts.docker ? { ...base, backend: 'docker' as const, docker: { ...base.docker, wsdSocket: path.join(dir, 'wsd', 'wsd.sock') } } : base;
    const usage = await openAiUsage({ dir: stateDir, clock, log, totalBudget: () => ai()?.totalBudgetMicroUsd ?? 0 });
    const broker = await createAiBroker({
      config,
      key: opts.key === undefined ? FAKE_GEMINI_KEY : opts.key,
      stateDir,
      usage,
      upstream: { origin: fake.url, family: 4 },
      clock,
      log,
      version: '0.9.0',
      timeouts: opts.timeouts,
      limits: opts.limits,
      ...(opts.limiter ? { limiter: opts.limiter } : {}),
    });
    return { config, usage, broker };
  };
  let parts = await make();
  const w: World = {
    dir,
    dataDir,
    stateDir,
    fake,
    clock,
    logs,
    get usage() {
      return parts.usage;
    },
    get config() {
      return parts.config;
    },
    get broker() {
      return parts.broker;
    },
    async aiDir(who) {
      const p = path.dirname(w.sock(who));
      await fsp.mkdir(p, { recursive: true, mode: 0o700 });
      return p;
    },
    sock: (who) => aiSocketPath(parts.config, who),
    async sync(entries, ackEvents) {
      return w.ctl('sync', { workspaces: entries, ...(ackEvents !== undefined ? { ackEvents } : {}) });
    },
    async ctl(verb, args = {}) {
      const line = await parts.broker.control(JSON.stringify({ verb, ...args }));
      const a = parseControlAnswer(verb, line);
      if (!a.ok) throw new Error(`${verb}: ${a.error} (${a.code}) — ${line.slice(0, 300)}`);
      return a.answer;
    },
    async charge(userId, microUsd) {
      const r = parts.usage.tryReserve(userId, microUsd, 0, 1e12, 1e12, 0);
      if (!r.ok) throw new Error(`charge: ${r.code}`);
      await parts.usage.durable(r.reservation);
      parts.usage.settle(r.reservation, microUsd, null);
    },
    async reopen(more = {}) {
      await parts.broker.close();
      await parts.usage.close();
      opts = { ...opts, ...more };
      parts = await make();
    },
    async close() {
      await parts.broker.close().catch(() => undefined);
      await parts.usage.close().catch(() => undefined);
      await fake.close();
      await fsp.rm(dir, { recursive: true, force: true });
    },
  };
  worlds.push(w);
  return w;
}

/** A world with alice (and bob) listening. */
async function ready(o: Partial<WorldOptions> = {}, who: Who[] = [ALICE]): Promise<World> {
  const w = await world(o);
  for (const x of who) await w.aiDir(x);
  const a = await w.sync(who.map((x) => entry(x)));
  expect(a.listening.every((l) => l.ok)).toBe(true);
  return w;
}

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: { error?: { code: number; message: string; status: string; details: { reason: string }[] } } & Record<string, unknown>;
}

function headersFor(w: Who | null, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const h: Record<string, string | undefined> = { host: '127.0.0.1:7078', 'content-type': 'application/json', ...(w ? { 'x-goog-api-key': w.aiKey } : {}), ...extra };
  return Object.fromEntries(Object.entries(h).filter((e): e is [string, string] => e[1] !== undefined));
}

/** One request on a socket; the whole answer. */
function send(sock: string, o: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Buffer | object } = {}): Promise<Answer> {
  const body = o.body === undefined ? undefined : typeof o.body === 'string' || Buffer.isBuffer(o.body) ? o.body : JSON.stringify(o.body);
  return new Promise((resolve, reject) => {
    const req = realHttpRequest({ socketPath: sock, method: o.method ?? 'POST', path: o.path ?? STREAM, headers: { ...(o.headers ?? headersFor(ALICE)), ...(body !== undefined ? { 'content-length': String(Buffer.byteLength(body)) } : {}) }, agent: false }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json: Answer['json'] = {};
        try {
          json = JSON.parse(text) as Answer['json'];
        } catch {
          // an SSE answer
        }
        resolve({ status: res.statusCode!, headers: res.headers, text, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

const reasonOf = (a: Answer) => a.json.error?.details?.[0]?.reason;

/**
 * A request whose headers promise `bytes` of body, of which only `first` are written: the answer must come before the
 * rest (the body is never read before the checks of spec §13.17 One request, steps 1–11).
 */
function promise(sock: string, o: { method?: string; path?: string; headers: Record<string, string>; bytes: number; first?: number }): Promise<Answer & { written: number }> {
  return new Promise((resolve, reject) => {
    let written = 0;
    const req = realHttpRequest({ socketPath: sock, method: o.method ?? 'POST', path: o.path ?? STREAM, headers: { ...o.headers, 'content-length': String(o.bytes) }, agent: false }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json: Answer['json'] = {};
        try {
          json = JSON.parse(text) as Answer['json'];
        } catch {
          // none
        }
        req.destroy();
        resolve({ status: res.statusCode!, headers: res.headers, text, json, written });
      });
    });
    req.on('error', (e) => (written > 0 ? undefined : reject(e)));
    const first = Buffer.alloc(o.first ?? 64 * 1024, 0x20);
    written += first.length;
    req.write(first);
  });
}

interface Streamed {
  status: number;
  headers: http.IncomingHttpHeaders;
  events: { at: number; data: Record<string, unknown> }[];
  /** Resolves when the answer ended or broke. */
  done: Promise<{ ended: boolean }>;
  res: http.IncomingMessage;
  req: http.ClientRequest;
}

/** A streaming request: the events as they arrive (`performance.now()`, the fake's clock too). */
function stream(sock: string, body: object = TEXT_BODY, o: { headers?: Record<string, string>; path?: string; pause?: boolean } = {}): Promise<Streamed> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = realHttpRequest({ socketPath: sock, method: 'POST', path: o.path ?? STREAM, headers: { ...(o.headers ?? headersFor(ALICE)), 'content-length': String(Buffer.byteLength(data)) }, agent: false }, (res) => {
      const events: Streamed['events'] = [];
      let pending = '';
      const done = new Promise<{ ended: boolean }>((ok) => {
        res.on('end', () => ok({ ended: true }));
        res.on('aborted', () => ok({ ended: false }));
        res.on('error', () => ok({ ended: false }));
        res.on('close', () => ok({ ended: res.complete }));
      });
      res.on('data', (c: Buffer) => {
        pending += c.toString('utf8');
        let i: number;
        while ((i = pending.search(/\r?\n\r?\n/)) >= 0) {
          const ev = pending.slice(0, i);
          pending = pending.slice(i).replace(/^\r?\n\r?\n/, '');
          const line = ev.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
          if (line) events.push({ at: performance.now(), data: JSON.parse(line) as Record<string, unknown> });
        }
      });
      if (o.pause) res.pause();
      resolve({ status: res.statusCode!, headers: res.headers, events, done, res, req });
    });
    req.on('error', reject);
    req.end(data);
  });
}

const until = async (cond: () => boolean, ms = 10_000) => {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const settled = (w: World, who: Who = ALICE) => w.usage.userToday(who.userId);
const refusalLines = (w: World) => w.logs.filter((l) => / refused /.test(l));
const NO_CORS = (a: { headers: http.IncomingHttpHeaders }) => Object.keys(a.headers).filter((h) => h.startsWith('access-control-'));

/** A PDF's input bound is the whole context: what such a request reserves ($0.906 at 2026's prices). */
const COST_PDF_BOUND = costMicroUsd({ prompt: AI.contextTokens, cached: 0, candidates: AI.maxOutputTokens, thoughts: 0, toolPrompt: 0, audioPrompt: 0, audioCached: 0 }, PRICE);

// ---------------------------------------------------------------------------------------------------------------
// 0. The broker's own texts (spec §13.17 Errors: the texts' rules; every OS)
// ---------------------------------------------------------------------------------------------------------------

// OpenCode 1.18.34's retry and overflow patterns (src/shared/halugraphAi.ts, pinned byte for byte against OpenCode's
// source by src/shared/halugraphAi.test.ts) and halugraph AI's own phrases of the same kinds.
const RETRYABLE: readonly RegExp[] = [...OPENCODE_RETRY_PATTERNS, ...AI_EXTRA_RETRY_PATTERNS];
const OVERFLOW: readonly RegExp[] = [...OPENCODE_OVERFLOW_PATTERNS, ...AI_EXTRA_OVERFLOW_PATTERNS];

describe('the broker’s own refusal sentences (spec §13.17 Errors)', () => {
  it('lower-case "halugraph AI", no retry or overflow phrase, no money', () => {
    for (const [k, text] of Object.entries(AI_BROKER_TEXTS)) {
      expect(text, k).toMatch(/^halugraph AI /);
      for (const p of [...RETRYABLE, ...OVERFLOW]) expect(text, `${k} ~ ${p}`).not.toMatch(p);
      expect(text, k).not.toMatch(/\$\d/);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 0. Construction
// ---------------------------------------------------------------------------------------------------------------

d(`createAiBroker ${OS_REASON}`, () => {
  it('refuses Google’s origin (any non-loopback origin) without remoteUpstream: never a real call', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-ai-broker-'));
    try {
      const base = { config: testConfig({ backend: 'process', dataDir: dir, ai: AI }), key: FAKE_GEMINI_KEY, stateDir: dir, usage: null, clock: manualClock(DAY0), log: () => undefined, version: '0.9.0' };
      await expect(createAiBroker({ ...base, upstream: { origin: GOOGLE_GEMINI_ORIGIN, family: 6 } })).rejects.toThrow(/loopback/);
      await expect(createAiBroker({ ...base, upstream: { origin: 'http://10.1.2.3:443', family: 4 } })).rejects.toThrow(/loopback/);
      expect(offLoopback).toEqual([]);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('makes the safety salt once (0600) and keeps it across restarts', async () => {
    const w = await world();
    const salt = await fsp.readFile(path.join(w.stateDir, 'safety-salt'));
    expect(salt.length).toBe(32);
    expect((await fsp.stat(path.join(w.stateDir, 'safety-salt'))).mode & 0o777).toBe(0o600);
    await w.reopen();
    expect((await fsp.readFile(path.join(w.stateDir, 'safety-salt'))).equals(salt)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 1. Reconcile
// ---------------------------------------------------------------------------------------------------------------

d(`reconcile: the listeners (spec §13.17 The broker) ${OS_REASON}`, () => {
  it('a sync makes the socket at aiSocketPath, mode 0666 under umask 077', async () => {
    const w = await world();
    await w.aiDir(ALICE);
    const a = await w.sync([entry(ALICE)]);
    expect(a.listening).toEqual([{ userId: ALICE.userId, ok: true }]);
    expect(w.sock(ALICE)).toBe(path.join(w.dataDir, 'run', '101', 'ai', 'gemini.sock'));
    const st = await fsp.lstat(w.sock(ALICE));
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o666);
    expect((await send(w.sock(ALICE), { method: 'GET' })).status).toBe(405);
  });

  it('the docker layout: <dirname(wsd_socket)>/ws/<seq>/ai/gemini.sock — the path follows the workspace number', async () => {
    const w = await world({ docker: true });
    expect(w.sock(ALICE)).toBe(path.join(w.dir, 'wsd', 'ws', '7', 'ai', 'gemini.sock'));
    // wsd's shape: the broker owns ai/, 0710 — it binds as the owner, needs nothing of the group or others, and
    // leaves the folder's mode as wsd set it
    const dir = await w.aiDir(ALICE);
    await fsp.chmod(dir, 0o710);
    expect((await w.sync([entry(ALICE)])).listening[0].ok).toBe(true);
    expect((await fsp.lstat(dir)).mode & 0o7777).toBe(0o710);
    expect((await fsp.lstat(w.sock(ALICE))).mode & 0o777).toBe(0o666);
    expect((await send(w.sock(ALICE), { body: TEXT_BODY })).status).toBe(200);
    // a restart of alice's workspace as #9 (a new key): the old path is closed, the new one listens
    const again = { ...ALICE, seq: 9, aiKey: aiKeyOf('workspace-key-of-alice-9') };
    await w.aiDir(again);
    expect((await w.sync([entry(again)])).listening[0].ok).toBe(true);
    await expect(fsp.lstat(w.sock(ALICE))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await send(w.sock(again), { body: TEXT_BODY, headers: headersFor(again) })).status).toBe(200);
    expect(w.logs.some((l) => /^ai: alice #9 gemini-3\.8-flash streamGenerateContent → 200 /.test(l))).toBe(true);
  });

  it('a stale socket is unlinked first; a stale regular file never is (why, logged once)', async () => {
    const w = await world();
    const dir = await w.aiDir(ALICE);
    // a stale socket: a hard link to a socket whose listener is gone
    const other = path.join(dir, 'x.sock');
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(other, r));
    await fsp.link(other, w.sock(ALICE));
    await new Promise<void>((r) => s.close(() => r()));
    expect((await fsp.lstat(w.sock(ALICE))).isSocket()).toBe(true);
    expect((await w.sync([entry(ALICE)])).listening[0].ok).toBe(true);
    expect((await send(w.sock(ALICE), { method: 'GET' })).status).toBe(405);

    // bob: a regular file in the way
    await w.aiDir(BOB);
    await fsp.writeFile(w.sock(BOB), 'not a socket');
    for (let i = 0; i < 3; i++) {
      const a = await w.sync([entry(ALICE), entry(BOB)]);
      const b = a.listening.find((l) => l.userId === BOB.userId)!;
      expect(b.ok).toBe(false);
      expect(b.why).toMatch(/not a socket/);
    }
    expect(await fsp.readFile(w.sock(BOB), 'utf8')).toBe('not a socket');
    expect(w.logs.filter((l) => l.includes(w.sock(BOB)))).toHaveLength(1);
  });

  it('a missing ai/ folder → why (logged once); the next sync after wsd made it listens', async () => {
    const w = await world();
    for (let i = 0; i < 2; i++) {
      const a = await w.sync([entry(ALICE)]);
      expect(a.listening[0]).toEqual({ userId: ALICE.userId, ok: false, why: 'no ai/ folder (a workspace started by an older wsd, or before user halugraph-ai existed: restart it)' });
    }
    expect(w.logs.filter((l) => /no ai\/ folder/.test(l))).toHaveLength(1);
    await w.aiDir(ALICE);
    expect((await w.sync([entry(ALICE)])).listening[0].ok).toBe(true);
  });

  it('a socket path over 100 bytes → why (logged once), never a listen', async () => {
    const w = await world({ dataSub: 'x'.repeat(90) });
    const dir = await w.aiDir(ALICE);
    expect(Buffer.byteLength(w.sock(ALICE))).toBeGreaterThan(100);
    const a = await w.sync([entry(ALICE)]);
    expect(a.listening[0]).toEqual({ userId: ALICE.userId, ok: false, why: 'the socket path is longer than 100 bytes' });
    expect(await fsp.readdir(dir)).toEqual([]);
  });

  it('an aiKey change: the old listener is closed (awaited) before the new bind; the path accepts the new key only', async () => {
    const w = await ready();
    const key2 = aiKeyOf('workspace-key-of-alice-2');
    const a = await w.sync([entry(ALICE, 5_000_000, key2)]);
    expect(a.listening[0].ok).toBe(true);
    const old = await send(w.sock(ALICE), { body: 'x', headers: headersFor(ALICE, { 'content-type': 'text/plain' }) });
    expect(old.status).toBe(403);
    expect(reasonOf(old)).toBe('cloud-ai-key');
    const now = await send(w.sock(ALICE), { body: 'x', headers: headersFor({ ...ALICE, aiKey: key2 }, { 'content-type': 'text/plain' }) });
    expect(now.status).toBe(400); // past the key: the content type
  });

  it('interleaved syncs (stop → start → key change → stop → start, not awaited) end with the last state and a connectable path (seeded)', async () => {
    const seed = 0x5eed11;
    const rng = makeRng(seed);
    const w = await world();
    await w.aiDir(ALICE);
    for (let round = 0; round < 12; round++) {
      const keys = Array.from({ length: 5 }, (_, i) => aiKeyOf(`ws-${round}-${i}`));
      const states: AiSyncEntry[][] = [[], [entry(ALICE, 5e6, keys[0])], [entry(ALICE, 5e6, keys[1])], [], [entry(ALICE, 5e6, keys[2])]];
      // sometimes one more key change at the end
      if (rng.chance(0.5)) states.push([entry(ALICE, 5e6, keys[3])]);
      const last = states[states.length - 1][0].aiKey;
      const all = await Promise.all(states.map((s) => w.sync(s)));
      expect(all[all.length - 1].listening, `seed ${seed} round ${round}`).toEqual([{ userId: ALICE.userId, ok: true }]);
      expect((await fsp.lstat(w.sock(ALICE))).isSocket(), `seed ${seed} round ${round}`).toBe(true);
      const good = await send(w.sock(ALICE), { body: 'x', headers: headersFor({ ...ALICE, aiKey: last }, { 'content-type': 'text/plain' }) });
      expect(good.status, `seed ${seed} round ${round}`).toBe(400);
      const stale = await send(w.sock(ALICE), { body: 'x', headers: headersFor({ ...ALICE, aiKey: keys[1] }, { 'content-type': 'text/plain' }) });
      expect(stale.status, `seed ${seed} round ${round}`).toBe(403);
    }
  });

  it('a budget change updates the binding in place (no rebind)', async () => {
    const w = await ready();
    const ino = (await fsp.lstat(w.sock(ALICE))).ino;
    await w.sync([entry(ALICE, 0)]);
    expect((await fsp.lstat(w.sock(ALICE))).ino).toBe(ino);
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(a.status).toBe(403);
    expect(reasonOf(a)).toBe('cloud-ai-not-allowed');
  });

  it('a stopped workspace: its socket is gone; its in-flight upstream call is aborted and settled per spec §13.17 Metering', async () => {
    const w = await ready();
    w.fake.script({ chunks: ['a', 'b', 'c', 'd', 'e'], delayMs: 300, usageEvery: true });
    const s = await stream(w.sock(ALICE));
    await until(() => s.events.length >= 1);
    await w.sync([]);
    expect((await s.done).ended).toBe(false);
    await expect(fsp.lstat(w.sock(ALICE))).rejects.toMatchObject({ code: 'ENOENT' });
    await until(() => w.fake.requests[0].aborted);
    await until(() => w.usage.totalToday().chargedAsReserved.requests === 1);
    expect(settled(w).reservedMicroUsd).toBe(0);
  });

  it('attachments.json (0600) restores the listeners after a broker restart, before any sync', async () => {
    const w = await ready();
    const file = path.join(w.stateDir, 'attachments.json');
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
    expect(await fsp.readFile(file, 'utf8')).not.toContain('workspace-key-of-alice');
    await w.reopen();
    expect((await fsp.lstat(w.sock(ALICE))).isSocket()).toBe(true);
    expect((await send(w.sock(ALICE), { method: 'GET' })).status).toBe(405);
    expect((await w.ctl('overview')).rows.find((r) => r.userId === ALICE.userId)?.listening).toBe(true);
  });

  it('a damaged attachments.json is ignored (logged), never a crash', async () => {
    const w = await ready();
    await fsp.writeFile(path.join(w.stateDir, 'attachments.json'), '{"schema":1,"workspaces":[{"userId":-1}]}');
    await w.reopen();
    await expect(fsp.lstat(w.sock(ALICE))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(w.logs.some((l) => /attachments\.json/.test(l))).toBe(true);
  });

  it('a link at ai/ is never followed (lstat only): "no ai/ folder", nothing bound in the link’s target', async () => {
    const w = await world();
    const elsewhere = path.join(w.dir, 'elsewhere');
    await fsp.mkdir(elsewhere, { mode: 0o700 });
    const ai = path.dirname(w.sock(ALICE));
    await fsp.mkdir(path.dirname(ai), { recursive: true, mode: 0o700 });
    await fsp.symlink(elsewhere, ai);
    const a = await w.sync([entry(ALICE)]);
    expect(a.listening[0]).toMatchObject({ userId: ALICE.userId, ok: false });
    expect(a.listening[0].why).toMatch(/no ai\/ folder/);
    expect(await fsp.readdir(elsewhere)).toEqual([]);
  });

  it('the reconcile pass (every 60 s, injected small) binds a path that failed, without a sync', async () => {
    const w = await world({ timeouts: { reconcileMs: 50 } });
    const a = await w.sync([entry(ALICE)]);
    expect(a.listening[0]).toMatchObject({ ok: false });
    await w.aiDir(ALICE);
    await until(() => fs.existsSync(w.sock(ALICE)));
    expect((await send(w.sock(ALICE), { method: 'GET' })).status).toBe(405);
  });

  it('a sync that gives the same path and key to another user reopens the listener: requests in flight end, the next is that user’s', async () => {
    const w = await world({ docker: true });
    await w.aiDir(ALICE);
    await w.sync([entry(ALICE)]);
    w.fake.script({ hang: true });
    const held = send(w.sock(ALICE), { body: TEXT_BODY }).then(
      (a) => a.status,
      () => -1,
    );
    await until(() => w.fake.requests.length === 1);
    // the docker layout: the path follows the workspace number, so another user with alice's number has her path
    const mallory = { ...ALICE, userId: 999, login: 'mallory' };
    expect(w.sock(mallory)).toBe(w.sock(ALICE));
    expect((await w.sync([entry(mallory)])).listening).toEqual([{ userId: 999, ok: true }]);
    expect(await held).not.toBe(200);
    expect((await send(w.sock(mallory), { body: TEXT_BODY, headers: headersFor(mallory) })).status).toBe(200);
    // the cut request was alice's (its body had reached Google: charged to her); the new one is mallory's
    expect(w.usage.userToday(999).requests).toBe(1);
    expect(w.usage.userToday(ALICE.userId).requests).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 2. Identity
// ---------------------------------------------------------------------------------------------------------------

d(`identity: the listener is the user (spec §13.17 One request, step 6) ${OS_REASON}`, () => {
  it('A’s key on A’s socket is charged to A; B’s key on A’s socket → 403 key', async () => {
    const w = await ready({}, [ALICE, BOB]);
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(a.status).toBe(200);
    expect(settled(w, ALICE).requests).toBe(1);
    expect(settled(w, ALICE).usedMicroUsd).toBeGreaterThan(0);
    expect(settled(w, BOB).requests).toBe(0);
    const b = await send(w.sock(ALICE), { body: TEXT_BODY, headers: headersFor(BOB) });
    expect(b.status).toBe(403);
    expect(reasonOf(b)).toBe('cloud-ai-key');
    expect(b.json.error?.message).toBe(AI_REFUSALS.key.text);
    expect(settled(w, BOB).requests).toBe(0);
    expect(w.fake.requests).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3. Before the body (spec §13.17 One request, steps 2–11)
// ---------------------------------------------------------------------------------------------------------------

d(`before the body: answered without reading it ${OS_REASON}`, () => {
  const TEN = 10 * MIB;
  const cases: { name: string; o: { method?: string; path?: string; headers: Record<string, string> }; status: number; reason: string; agents?: AgentOffer; ai?: Partial<AiConfig>; key?: string | null | 'malformed'; budget?: number; check?: (a: Answer, w: World) => void }[] = [
    { name: 'GET', o: { method: 'GET', headers: headersFor(ALICE) }, status: 405, reason: 'route', check: (a) => expect(a.headers.allow).toBe('POST') },
    { name: 'OPTIONS (a preflight)', o: { method: 'OPTIONS', headers: headersFor(ALICE, { origin: 'http://evil.example', 'access-control-request-method': 'POST' }) }, status: 405, reason: 'route' },
    { name: 'Host evil.example:7078', o: { headers: headersFor(ALICE, { host: 'evil.example:7078' }) }, status: 400, reason: 'request', check: (a) => expect(a.json.error?.message).toBe(AI_BROKER_TEXTS.host) },
    { name: 'Host 127.0.0.1.evil.example', o: { headers: headersFor(ALICE, { host: '127.0.0.1.evil.example' }) }, status: 400, reason: 'request' },
    { name: 'an Origin', o: { headers: headersFor(ALICE, { origin: 'http://127.0.0.1:7078' }) }, status: 400, reason: 'request', check: (a) => expect(a.json.error?.message).toBe(AI_BROKER_TEXTS.origin) },
    { name: 'another model', o: { path: '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse', headers: headersFor(ALICE) }, status: 404, reason: 'model', check: (a) => expect(a.json.error?.message).toBe('halugraph AI offers gemini-3.8-flash only.') },
    { name: ':countTokens', o: { path: `/v1beta/models/${MODEL}:countTokens`, headers: headersFor(ALICE) }, status: 404, reason: 'route' },
    { name: '/v1beta/files', o: { path: '/v1beta/files', headers: headersFor(ALICE) }, status: 404, reason: 'route' },
    { name: '/v1beta/interactions', o: { path: '/v1beta/interactions', headers: headersFor(ALICE) }, status: 404, reason: 'route' },
    { name: '/v1beta/cachedContents', o: { path: '/v1beta/cachedContents', headers: headersFor(ALICE) }, status: 404, reason: 'route' },
    { name: 'streamGenerateContent without alt=sse', o: { path: `/v1beta/models/${MODEL}:streamGenerateContent`, headers: headersFor(ALICE) }, status: 404, reason: 'route' },
    { name: 'streamGenerateContent with another query', o: { path: `${STREAM}&x=1`, headers: headersFor(ALICE) }, status: 404, reason: 'route' },
    { name: 'generateContent with a query', o: { path: `${GENERATE}?alt=sse`, headers: headersFor(ALICE) }, status: 404, reason: 'route' },
    { name: 'a path that a normaliser would fold', o: { path: `/v1beta/models/x/../${MODEL}:generateContent`, headers: headersFor(ALICE) }, status: 404, reason: 'route' },
    { name: 'v1 instead of v1beta', o: { path: `/v1/models/${MODEL}:generateContent`, headers: headersFor(ALICE) }, status: 404, reason: 'route' },
    { name: 'no key', o: { headers: headersFor(null) }, status: 403, reason: 'key' },
    { name: 'a wrong key', o: { headers: headersFor({ ...ALICE, aiKey: aiKeyOf('another') }) }, status: 403, reason: 'key' },
    { name: 'the key with one more character', o: { headers: headersFor({ ...ALICE, aiKey: ALICE.aiKey + 'A' }) }, status: 403, reason: 'key' },
    { name: 'the key without its last character', o: { headers: headersFor({ ...ALICE, aiKey: ALICE.aiKey.slice(0, -1) }) }, status: 403, reason: 'key' },
    { name: 'the key in another case', o: { headers: headersFor({ ...ALICE, aiKey: ALICE.aiKey.toUpperCase() === ALICE.aiKey ? ALICE.aiKey.toLowerCase() : ALICE.aiKey.toUpperCase() }) }, status: 403, reason: 'key' },
    { name: 'the key twice', o: { headers: headersFor(ALICE, { 'x-goog-api-key': `${ALICE.aiKey}, ${ALICE.aiKey}` }) }, status: 403, reason: 'key' },
    { name: 'text/plain', o: { headers: headersFor(ALICE, { 'content-type': 'text/plain' }) }, status: 400, reason: 'request', check: (a) => expect(a.json.error?.message).toBe(AI_BROKER_TEXTS.contentType) },
    { name: 'application/x-www-form-urlencoded', o: { headers: headersFor(ALICE, { 'content-type': 'application/x-www-form-urlencoded' }) }, status: 400, reason: 'request' },
    { name: 'no price today (off)', o: { headers: headersFor(ALICE) }, status: 403, reason: 'off', ai: { prices: [PRICE_2027] }, check: (a) => expect(a.json.error?.message).toBe(AI_OFF_TEXT) },
    { name: 'a malformed Google key (off)', o: { headers: headersFor(ALICE) }, status: 403, reason: 'off', key: 'malformed' },
    // the one rule of aiKey.ts googleKeyProblem, and a key as given must be trimmed (it goes into a header as it is)
    { name: 'a Google key with a control character (off)', o: { headers: headersFor(ALICE) }, status: 403, reason: 'off', key: 'AIza\u0085not-a-real-key' },
    { name: 'a Google key over 512 bytes (off)', o: { headers: headersFor(ALICE) }, status: 403, reason: 'off', key: 'k'.repeat(513) },
    { name: 'a Google key not trimmed (off)', o: { headers: headersFor(ALICE) }, status: 403, reason: 'off', key: ' AIza-not-a-real-key' },
    { name: 'no Google key (off)', o: { headers: headersFor(ALICE) }, status: 403, reason: 'off', key: null },
    // the key (step 6) before the state (step 9): a wrong key is answered key, and queues its ai-refused event, also while off
    { name: 'the brand does not list the site\'s AI (off)', o: { headers: headersFor(ALICE) }, status: 403, reason: 'off', agents: ['claude', 'opencode'], check: (a) => expect(a.json.error?.message).toBe(AI_OFF_TEXT) },
    { name: 'a wrong key while off (no Google key): the key first', o: { headers: headersFor({ ...ALICE, aiKey: aiKeyOf('another') }) }, status: 403, reason: 'key', key: null },
    { name: 'a wrong key while off (no price today): the key first', o: { headers: headersFor({ ...ALICE, aiKey: aiKeyOf('another') }) }, status: 403, reason: 'key', ai: { prices: [PRICE_2027] } },
    { name: 'daily_usd_per_user: 0 (off)', o: { headers: headersFor(ALICE) }, status: 403, reason: 'off', ai: { dailyBudgetMicroUsd: 0 } },
    { name: 'this user’s budget 0 (not-allowed)', o: { headers: headersFor(ALICE) }, status: 403, reason: 'not-allowed', budget: 0, check: (a) => expect(a.json.error?.message).toBe(AI_REFUSALS['not-allowed'].text) },
  ];
  for (const c of cases) {
    it(`${c.name} → ${c.status} ${c.reason}, no access-control-*, the 10 MiB body not waited for`, async () => {
      const w = await world({ ...(c.agents ? { agents: c.agents } : {}), ...(c.ai ? { ai: c.ai } : {}), ...(c.key !== undefined ? { key: c.key } : {}) });
      await w.aiDir(ALICE);
      await w.sync([entry(ALICE, c.budget ?? 5_000_000)]);
      const a = await promise(w.sock(ALICE), { ...c.o, bytes: TEN });
      expect(a.status).toBe(c.status);
      expect(reasonOf(a)).toBe(`cloud-ai-${c.reason}`);
      expect(a.json.error?.code).toBe(c.status);
      expect(a.json.error?.status).toBe(AI_REFUSALS[c.reason as keyof typeof AI_REFUSALS].status);
      expect(a.written).toBeLessThan(TEN);
      expect(NO_CORS(a)).toEqual([]);
      expect(a.headers['cache-control']).toBe('no-store');
      expect(a.headers['x-content-type-options']).toBe('nosniff');
      expect(a.headers.connection).toBe('close');
      expect(a.headers['retry-after']).toBeUndefined();
      c.check?.(a, w);
      expect(w.fake.requests).toHaveLength(0);
    });
  }

  it('Content-Length over max_request_mb → 413 too-big with the configured size, unread', async () => {
    const w = await ready({ ai: { maxRequestBytes: 2 * MIB } });
    const a = await promise(w.sock(ALICE), { headers: headersFor(ALICE), bytes: 2 * MIB + 1 });
    expect(a.status).toBe(413);
    expect(reasonOf(a)).toBe('cloud-ai-too-big');
    expect(a.json.error?.message).toBe(aiTooBigText(2 * MIB));
    expect(a.written).toBeLessThan(2 * MIB);
  });

  it('a chunked body over max_request_mb → 413 too-big once the cap is passed', async () => {
    const w = await ready({ ai: { maxRequestBytes: 1 * MIB } });
    const a = await new Promise<number>((resolve, reject) => {
      const req = realHttpRequest({ socketPath: w.sock(ALICE), method: 'POST', path: STREAM, headers: { ...headersFor(ALICE), 'transfer-encoding': 'chunked' }, agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode!);
        req.destroy();
      });
      req.on('error', () => undefined);
      const chunk = Buffer.alloc(256 * 1024, 0x20);
      let n = 0;
      const pump = () => {
        while (n < 40 && req.write(chunk)) n++;
        if (n < 40) req.once('drain', pump);
      };
      pump();
      setTimeout(() => reject(new Error('no answer')), 10_000).unref();
    });
    expect(a).toBe(413);
  });

  it('?key= in the query → 400 request, and no log line names the key', async () => {
    const w = await ready();
    const a = await promise(w.sock(ALICE), { path: `${GENERATE}?key=zzQUERYKEYzz`, headers: headersFor(ALICE), bytes: 100, first: 10 });
    expect(a.status).toBe(400);
    expect(reasonOf(a)).toBe('cloud-ai-request');
    expect(a.json.error?.message).toBe(AI_BROKER_TEXTS.queryKey);
    const b = await promise(w.sock(ALICE), { path: `${STREAM}&key=zzQUERYKEYzz`, headers: headersFor(ALICE), bytes: 100, first: 10 });
    expect(b.status).toBe(400);
    w.clock.advance(61_000);
    await send(w.sock(ALICE), { method: 'GET' });
    expect(w.logs.join('\n')).not.toContain('zzQUERYKEYzz');
  });

  it('application/json with ; charset=utf-8 (any case) is taken', async () => {
    const w = await ready();
    for (const ct of ['application/json; charset=utf-8', 'Application/JSON', 'application/json;charset=UTF-8']) {
      const a = await send(w.sock(ALICE), { body: TEXT_BODY, headers: headersFor(ALICE, { 'content-type': ct }) });
      expect(a.status, ct).toBe(200);
    }
  });

  it('Host: localhost and [::1] with any port, any case, are taken', async () => {
    const w = await ready();
    for (const host of ['localhost', 'LOCALHOST:7078', '[::1]:7078', '127.0.0.1']) {
      const a = await send(w.sock(ALICE), { body: TEXT_BODY, headers: headersFor(ALICE, { host }) });
      expect(a.status, host).toBe(200);
    }
  });

  it('an upgrade request is dropped', async () => {
    const w = await ready();
    const r = await new Promise<string>((resolve) => {
      const req = realHttpRequest({ socketPath: w.sock(ALICE), path: STREAM, headers: { ...headersFor(ALICE), connection: 'upgrade', upgrade: 'websocket' }, agent: false });
      req.on('upgrade', () => resolve('upgraded'));
      req.on('response', (res) => resolve(`answered ${res.statusCode}`));
      req.on('error', () => resolve('dropped'));
      req.end();
    });
    expect(r).not.toBe('upgraded');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 4. Rate first
// ---------------------------------------------------------------------------------------------------------------

d(`rate first, refusals aggregated ${OS_REASON}`, () => {
  it('10 000 wrong-key requests: 403 key until the ai bucket is empty, then 503 busy; one line, then one summary a minute', async () => {
    const w = await ready();
    const bad = headersFor({ ...ALICE, aiKey: aiKeyOf('not-alice') });
    const statuses = new Map<number, number>();
    const order: number[] = [];
    let next = 0;
    const N = 10_000;
    const worker = async () => {
      while (next < N) {
        next++;
        const a = await send(w.sock(ALICE), { method: 'POST', headers: bad });
        statuses.set(a.status, (statuses.get(a.status) ?? 0) + 1);
        order.push(a.status);
        if (a.status === 503) {
          expect(reasonOf(a)).toBe('cloud-ai-busy');
          expect(Number(a.headers['retry-after'])).toBeGreaterThanOrEqual(1);
          expect(Number(a.headers['retry-after'])).toBeLessThanOrEqual(30);
        }
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    // the clock does not move: the bucket holds 120
    expect(statuses.get(403)).toBe(120);
    expect(statuses.get(503)).toBe(N - 120);
    expect(order.slice(0, 120).every((s) => s === 403)).toBe(true);
    expect(refusalLines(w)).toEqual([`ai: alice #7 refused key (403)`]);
    w.clock.advance(60_000);
    await send(w.sock(ALICE), { method: 'POST', headers: bad });
    const lines = refusalLines(w);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe(`ai: alice #7 refused ${N - 1} more in the last minute (key×119, busy×${N - 120})`);
    expect(lines[2]).toMatch(/^ai: alice #7 refused (key \(403\)|busy \(503\))$/);
    // audit: ai-refused once a minute, the rest aggregated (busy is not one of its codes)
    const ev = (await w.sync([entry(ALICE)])).events.filter((e) => e.type === 'ai-refused');
    expect(ev.map((e) => e.reason)).toEqual(['key', expect.stringMatching(/^aggregated: 119 refusal\(s\) in the minute from 2026-10-11T10:00:00\.000Z \(key×119\)$/), expect.any(String)]);
    expect(ev.every((e) => e.userId === ALICE.userId)).toBe(true);
  }, 120_000);

  it('at most 60 refusal lines a minute in all, then one summary line', async () => {
    const users = Array.from({ length: 70 }, (_, i) => ({ userId: 1000 + i, login: `u${i}`, seq: 100 + i, aiKey: aiKeyOf(`ws-${i}`) }));
    const w = await world();
    for (const u of users) await w.aiDir(u);
    await w.sync(users.map((u) => entry(u)));
    for (const u of users) await send(w.sock(u), { method: 'GET', headers: headersFor(u) });
    expect(refusalLines(w)).toHaveLength(60);
    w.clock.advance(60_000);
    await send(w.sock(users[0]), { method: 'GET', headers: headersFor(users[0]) });
    expect(w.logs.filter((l) => /10 refusal line\(s\) left out in the last minute/.test(l))).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 5. Budgets (spec §13.17 The bound and admission)
// ---------------------------------------------------------------------------------------------------------------

d(`budgets and admission (spec §13.17 The bound and admission) ${OS_REASON}`, () => {
  it('settled + minReserve > budget → 403 budget-user (the approved text, no Retry-After); exactly at the edge → admitted', async () => {
    const w = await ready();
    await w.charge(ALICE.userId, 5_000_000 - MIN_RESERVE);
    const ok = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(ok.status).toBe(200);
    const w2 = await ready();
    await w2.charge(ALICE.userId, 5_000_000 - MIN_RESERVE + 1);
    const a = await send(w2.sock(ALICE), { body: TEXT_BODY });
    expect(a.status).toBe(403);
    expect(reasonOf(a)).toBe('cloud-ai-budget-user');
    expect(a.json.error?.message).toBe(AI_BUDGET_USER_TEXT);
    expect(a.headers['retry-after']).toBeUndefined();
    expect(w2.fake.requests).toHaveLength(0);
  });

  it('the total: → 403 budget-total; the user’s check comes first', async () => {
    const w = await ready({}, [ALICE, BOB]);
    await w.charge(BOB.userId, 15_000_000 - MIN_RESERVE + 1);
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(a.status).toBe(403);
    expect(reasonOf(a)).toBe('cloud-ai-budget-total');
    expect(a.json.error?.message).toBe(AI_BUDGET_TOTAL_TEXT);
    expect(a.headers['retry-after']).toBeUndefined();
    await w.charge(ALICE.userId, 4_900_000);
    expect(reasonOf(await send(w.sock(ALICE), { body: TEXT_BODY }))).toBe('cloud-ai-budget-user');
  });

  it('the bound does not fit but Google’s count does → admitted after one :countTokens call', async () => {
    const w = await ready();
    await w.charge(ALICE.userId, 4_400_000);
    const a = await send(w.sock(ALICE), { body: PDF_BODY });
    expect(a.status).toBe(200);
    expect(w.fake.requests.filter((r) => r.rpc === 'countTokens')).toHaveLength(1);
    expect(w.fake.requests.filter((r) => r.rpc === 'streamGenerateContent')).toHaveLength(1);
    const count = w.fake.requests.find((r) => r.rpc === 'countTokens')!;
    expect(count.headers['x-goog-api-key']).toBe(FAKE_GEMINI_KEY);
    expect((count.body as { generateContentRequest: { model: string } }).generateContentRequest.model).toBe(`models/${MODEL}`);
    expect(w.logs.some((l) => /streamGenerateContent → 200 .*\(reserved \$[\d.]+, counted\)/.test(l))).toBe(true);
  });

  it('the refined cost does not fit → 403 budget-request (not "used up")', async () => {
    const w = await ready({ fake: { countTokens: () => 1_048_576 } });
    await w.charge(ALICE.userId, 4_400_000);
    const a = await send(w.sock(ALICE), { body: PDF_BODY });
    expect(a.status).toBe(403);
    expect(reasonOf(a)).toBe('cloud-ai-budget-request');
    expect(a.json.error?.message).toBe(AI_REFUSALS['budget-request'].text);
    expect(a.headers['retry-after']).toBeUndefined();
    expect(w.fake.requests.filter((r) => r.rpc === 'countTokens')).toHaveLength(1);
    expect(w.fake.requests.filter((r) => r.rpc !== 'countTokens')).toHaveLength(0);
  });

  it('fits alone but not with the others in flight → 503 busy, Retry-After 5', async () => {
    const w = await ready({ fake: { countTokens: () => 1_048_576 } });
    await w.charge(ALICE.userId, 4_000_000);
    w.fake.script({ hang: true });
    const first = stream(w.sock(ALICE), PDF_BODY);
    await until(() => w.fake.requests.some((r) => r.rpc === 'streamGenerateContent'));
    const b = await send(w.sock(ALICE), { body: PDF_BODY });
    expect(b.status).toBe(503);
    expect(reasonOf(b)).toBe('cloud-ai-busy');
    expect(b.headers['retry-after']).toBe('5');
    void first.catch(() => undefined);
  });

  it('the total binds at admission too: S + c > total → 403 budget-request; S + R + c > total → 503 busy (spec §13.17 The bound and admission)', async () => {
    // the settled total leaves more than the smallest reservation (step 10 passes) but less than the PDF's bound
    const w = await ready({ fake: { countTokens: () => 1_048_576 } }, [ALICE, BOB]);
    await w.charge(BOB.userId, 15_000_000 - 500_000);
    const a = await send(w.sock(ALICE), { body: PDF_BODY });
    expect([a.status, reasonOf(a), a.headers['retry-after']]).toEqual([403, 'cloud-ai-budget-request', undefined]);
    expect(a.json.error?.message).toBe(aiBudgetRequestText('total'));
    expect(w.fake.requests.filter((r) => r.rpc !== 'countTokens')).toHaveLength(0);
    // in flight: bob's PDF holds $0.906 of a $1.50 total; alice's fits the settled total, not with bob's
    const w2 = await ready({ ai: { totalBudgetMicroUsd: 1_500_000 }, fake: { countTokens: () => 1_048_576 } }, [ALICE, BOB]);
    w2.fake.script({ hang: true });
    void stream(w2.sock(BOB), PDF_BODY, { headers: headersFor(BOB) }).catch(() => undefined);
    await until(() => w2.fake.requests.some((r) => r.rpc === 'streamGenerateContent'));
    const b = await send(w2.sock(ALICE), { body: PDF_BODY });
    expect([b.status, reasonOf(b), b.headers['retry-after']]).toEqual([503, 'cloud-ai-busy', '5']);
    expect(w2.fake.requests.filter((r) => r.rpc === 'streamGenerateContent')).toHaveLength(1);
  });

  it('the refinement reserves ceil(n × 1.02) + 256 input tokens and the whole output allowance (spec §13.17 The bound and admission)', async () => {
    const n = 100_000;
    const w = await ready({ fake: { countTokens: () => n } });
    await w.charge(ALICE.userId, 4_400_000);
    w.fake.script({ hang: true });
    void stream(w.sock(ALICE), PDF_BODY).catch(() => undefined);
    await until(() => w.fake.requests.some((r) => r.rpc === 'streamGenerateContent'));
    const input = BigInt(Math.ceil((n * 102) / 100) + 256);
    const expected = Number((input * 750_000n + 32_000n * 3_750_000n + 999_999n) / 1_000_000n);
    expect(expected).toBe(196_692);
    expect(settled(w).reservedMicroUsd).toBe(expected);
  });

  for (const [code, status, reason] of [
    ['off', 403, 'off'],
    ['busy', 503, 'busy'],
  ] as const) {
    it(`step 17: the reservation cannot be made durable (${code}) → ${status} ${reason}; released, nothing forwarded`, async () => {
      const w = await ready();
      (w.usage as unknown as { durable: () => Promise<void> }).durable = () => Promise.reject(Object.assign(new Error('the usage store cannot be written'), { code }));
      const a = await send(w.sock(ALICE), { body: TEXT_BODY });
      expect([a.status, reasonOf(a)]).toEqual([status, `cloud-ai-${reason}`]);
      expect(w.fake.requests).toHaveLength(0);
      expect(settled(w)).toMatchObject({ usedMicroUsd: 0, reservedMicroUsd: 0 });
    });
  }

  it('step 17: nothing reaches Google before the reservation is durable', async () => {
    const w = await ready();
    const real = w.usage.durable.bind(w.usage);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let asked!: () => void;
    const durableAsked = new Promise<void>((r) => (asked = r));
    (w.usage as unknown as { durable: AiUsageStore['durable'] }).durable = async (r) => {
      asked();
      await gate;
      return real(r);
    };
    const answer = send(w.sock(ALICE), { body: TEXT_BODY });
    await durableAsked;
    // a forwarded request would reach the fake within this while (the gate is closed: it must not)
    await new Promise((x) => setTimeout(x, 300));
    expect(w.fake.requests).toHaveLength(0);
    open();
    expect((await answer).status).toBe(200);
    expect(w.fake.requests).toHaveLength(1);
  });

  it('an error inside a request is answered 503 busy with connection: close — never left hanging', async () => {
    const w = await ready();
    (w.usage as unknown as { userToday: () => never }).userToday = () => {
      throw new Error('boom');
    };
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect([a.status, reasonOf(a), a.headers.connection]).toEqual([503, 'cloud-ai-busy', 'close']);
    expect(w.logs.some((l) => /alice #7 internal error: boom/.test(l))).toBe(true);
  });

  it('the ai-count bucket empty → no refinement: the bound decides', async () => {
    const w = await ready({ fake: { countTokens: () => 1_048_576 } });
    await w.charge(ALICE.userId, 4_400_000);
    for (let i = 0; i < 10; i++) expect(reasonOf(await send(w.sock(ALICE), { body: PDF_BODY }))).toBe('cloud-ai-budget-request');
    expect(w.fake.requests.filter((r) => r.rpc === 'countTokens')).toHaveLength(10);
    expect(reasonOf(await send(w.sock(ALICE), { body: PDF_BODY }))).toBe('cloud-ai-budget-request');
    expect(w.fake.requests.filter((r) => r.rpc === 'countTokens')).toHaveLength(10);
    w.clock.advance(6_000);
    await send(w.sock(ALICE), { body: PDF_BODY });
    expect(w.fake.requests.filter((r) => r.rpc === 'countTokens')).toHaveLength(11);
  });

  it('a failed :countTokens leaves the bound standing', async () => {
    const w = await ready();
    await w.charge(ALICE.userId, 4_400_000);
    w.fake.scriptCount(unavailable503());
    expect(reasonOf(await send(w.sock(ALICE), { body: PDF_BODY }))).toBe('cloud-ai-budget-request');
    w.fake.scriptCount({ totalTokens: -5 });
    expect(reasonOf(await send(w.sock(ALICE), { body: PDF_BODY }))).toBe('cloud-ai-budget-request');
  });

  it('4 concurrent PDF requests at $4.40 settled, Google billing (and counting) the full context: the day ends ≤ $5.00', async () => {
    const w = await ready({ fake: { countTokens: () => 1_048_576, defaultReply: { usage: FULL_CONTEXT } } });
    await w.charge(ALICE.userId, 4_400_000);
    expect(4_400_000 + COST_PDF_BOUND).toBeGreaterThan(5_000_000);
    const all = await Promise.all(Array.from({ length: 4 }, () => send(w.sock(ALICE), { body: PDF_BODY })));
    expect(all.map(reasonOf)).toEqual(Array(4).fill('cloud-ai-budget-request'));
    expect(settled(w).usedMicroUsd).toBeLessThanOrEqual(5_000_000);
  });

  it('4 concurrent PDF requests at $4.00 settled: one runs, three are busy; the day ends ≤ $5.00', async () => {
    const w = await ready({ fake: { countTokens: () => 1_048_576, defaultReply: { usage: FULL_CONTEXT, delayMs: 400 } } });
    await w.charge(ALICE.userId, 4_000_000);
    const all = await Promise.all(Array.from({ length: 4 }, () => send(w.sock(ALICE), { body: PDF_BODY })));
    expect(all.filter((a) => a.status === 200)).toHaveLength(1);
    expect(all.filter((a) => reasonOf(a) === 'cloud-ai-busy')).toHaveLength(3);
    expect(settled(w).usedMicroUsd).toBeLessThanOrEqual(5_000_000);
    expect(settled(w).usedMicroUsd).toBe(4_000_000 + costMicroUsd(usageFromMetadata(FULL_CONTEXT)!, PRICE));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 6. Room
// ---------------------------------------------------------------------------------------------------------------

/**
 * A request that sends its headers and part of its body, then holds. It asks `Expect: 100-continue`, which the broker
 * answers only at step 12 of spec §13.17 One request, after it took the request's room: `inside` resolves then (no time
 * window).
 */
function trickle(sock: string, who: Who, bytes: number): { req: http.ClientRequest; answer: Promise<number>; inside: Promise<void> } {
  const req = realHttpRequest({ socketPath: sock, method: 'POST', path: STREAM, headers: { ...headersFor(who), 'content-length': String(bytes), expect: '100-continue' }, agent: false });
  const answer = new Promise<number>((resolve) => {
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on('error', () => resolve(-1));
  });
  const inside = new Promise<void>((resolve) => {
    req.on('continue', () => {
      req.write('{"contents":[');
      resolve();
    });
  });
  req.flushHeaders();
  return { req, answer, inside };
}

/**
 * A request whose headers promise a body (a length, or chunked: max_request_mb) and which sends none of it. It asks
 * `Expect: 100-continue`: `inside` resolves once the broker took its room (spec §13.17 One request, step 12).
 */
function holdBody(sock: string, who: Who, length?: number): { req: http.ClientRequest; inside: Promise<void> } {
  const headers = { ...headersFor(who), expect: '100-continue', ...(length !== undefined ? { 'content-length': String(length) } : { 'transfer-encoding': 'chunked' }) };
  const req = realHttpRequest({ socketPath: sock, method: 'POST', path: STREAM, headers, agent: false });
  req.on('response', (res) => res.resume());
  req.on('error', () => undefined);
  const inside = new Promise<void>((resolve) => req.on('continue', () => resolve()));
  req.flushHeaders();
  return { req, inside };
}

/** Poll (sparingly: the manual clock never refills the `ai` bucket) until a request is answered 200. */
async function untilOk(w: World, who: Who = ALICE): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if ((await send(w.sock(who), { body: TEXT_BODY, headers: headersFor(who) })).status === 200) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the room never came back');
}

d(`room before the body ${OS_REASON}`, () => {
  it('concurrency_per_user + 1 requests in flight → the last 503 busy, Retry-After 5', async () => {
    const w = await ready({ ai: { concurrencyPerUser: 2 } });
    w.fake.script([{ hang: true }, { hang: true }]);
    void stream(w.sock(ALICE)).catch(() => undefined);
    void stream(w.sock(ALICE)).catch(() => undefined);
    await until(() => w.fake.requests.length === 2);
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(a.status).toBe(503);
    expect(reasonOf(a)).toBe('cloud-ai-busy');
    expect(a.headers['retry-after']).toBe('5');
  });

  it('the total slot is taken only after the body: a user trickling bodies does not block another user’s complete request', async () => {
    const w = await ready({ ai: { concurrencyTotal: 2 } }, [ALICE, BOB]);
    const t = [trickle(w.sock(ALICE), ALICE, 4096), trickle(w.sock(ALICE), ALICE, 4096)];
    await Promise.all(t.map((x) => x.inside));
    const b = await send(w.sock(BOB), { body: TEXT_BODY, headers: headersFor(BOB) });
    expect(b.status).toBe(200);
    for (const x of t) x.req.destroy();
  });

  it('the user’s in-flight body bytes over max_request_mb → busy', async () => {
    const w = await ready({ ai: { maxRequestBytes: 1 * MIB } });
    const t = trickle(w.sock(ALICE), ALICE, 700 * 1024);
    await t.inside;
    const a = await promise(w.sock(ALICE), { headers: headersFor(ALICE), bytes: 700 * 1024, first: 10 });
    expect(a.status).toBe(503);
    expect(reasonOf(a)).toBe('cloud-ai-busy');
    expect(a.headers['retry-after']).toBe('5');
    t.req.destroy();
  });

  it('the global AI_INFLIGHT_BYTES counts the bytes that arrived: two bodies sending 700 KiB into a 1 MiB pool → one is 503 busy before it is whole', async () => {
    expect(AI_INFLIGHT_BYTES).toBe(384 * MIB);
    const w = await ready({ limits: { inflightBytes: 1 * MIB } }, [ALICE, BOB]);
    const a = promise(w.sock(ALICE), { headers: headersFor(ALICE), bytes: 900 * 1024, first: 700 * 1024 });
    const b = promise(w.sock(BOB), { headers: headersFor(BOB), bytes: 900 * 1024, first: 700 * 1024 });
    const first = await Promise.race([a, b]);
    expect([first.status, reasonOf(first), first.headers.connection]).toEqual([503, 'cloud-ai-busy', 'close']);
  });

  it('promised bodies take no room of the global pool before they arrive: seven chunked and one 34 MiB promise that send nothing block no one else', async () => {
    const users = Array.from({ length: 9 }, (_, i) => ({ userId: 201 + i, login: `user${i}`, seq: 21 + i, aiKey: aiKeyOf(`workspace-key-of-user-${i}`) }));
    const w = await ready({}, users);
    // 7 × 50 MiB (a chunked body may be max_request_mb) + 34 MiB − 10 = AI_INFLIGHT_BYTES − 10, all promised, none sent
    const holds = [...users.slice(0, 7).map((u) => holdBody(w.sock(u), u)), holdBody(w.sock(users[7]), users[7], 34 * MIB - 10)];
    await Promise.all(holds.map((h) => h.inside));
    const a = await send(w.sock(users[8]), { body: TEXT_BODY, headers: headersFor(users[8]) });
    expect(a.status).toBe(200);
    for (const h of holds) h.req.destroy();
  });

  it('concurrency_total requests in flight (two users) → the next complete request 503 busy, Retry-After 5; nothing more reaches Google', async () => {
    const w = await ready({ ai: { concurrencyTotal: 2 } }, [ALICE, BOB]);
    w.fake.script([{ hang: true }, { hang: true }]);
    void stream(w.sock(ALICE)).catch(() => undefined);
    void stream(w.sock(ALICE)).catch(() => undefined);
    await until(() => w.fake.requests.length === 2);
    const b = await send(w.sock(BOB), { body: TEXT_BODY, headers: headersFor(BOB) });
    expect([b.status, reasonOf(b), b.headers['retry-after']]).toEqual([503, 'cloud-ai-busy', '5']);
    expect(w.fake.requests).toHaveLength(2);
  });

  it('the size edges: a Content-Length of exactly max_request_mb and a chunked body of exactly it are taken', async () => {
    const max = 1 * MIB;
    const w = await ready({ ai: { maxRequestBytes: max } });
    const skeleton = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: '' }] }] });
    const body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'x'.repeat(max - Buffer.byteLength(skeleton)) }] }] });
    expect(Buffer.byteLength(body)).toBe(max);
    expect((await send(w.sock(ALICE), { body })).status).toBe(200);
    const chunked = await new Promise<number>((resolve, reject) => {
      const req = realHttpRequest({ socketPath: w.sock(ALICE), method: 'POST', path: STREAM, headers: { ...headersFor(ALICE), 'transfer-encoding': 'chunked' }, agent: false }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode!));
      });
      req.on('error', reject);
      req.write(body.slice(0, 1000));
      req.end(body.slice(1000));
    });
    expect(chunked).toBe(200);
  });

  it('the ai-bytes bucket (512 MiB, refilled 512 a minute) → busy with its Retry-After', async () => {
    const clock = manualClock(DAY0);
    const limiter = createRateLimiter(clock);
    // 500 MiB of alice's bodies already taken this minute
    expect(limiter.take('ai-bytes', String(ALICE.userId), 500).ok).toBe(true);
    const w = await ready({ limiter, clockOf: clock, ai: { maxRequestBytes: 100 * MIB } });
    const a = await promise(w.sock(ALICE), { headers: headersFor(ALICE), bytes: 50 * MIB, first: 10 });
    expect(a.status).toBe(503);
    expect(reasonOf(a)).toBe('cloud-ai-busy');
    // 12 MiB left, 50 needed at 512 / 60 s: 4.4 s
    expect(a.headers['retry-after']).toBe('5');
    // a body that fits what is left goes on
    expect((await send(w.sock(ALICE), { body: TEXT_BODY })).status).toBe(200);
  });

  it('slots and bytes come back after a completion, a client abort and an upstream error', async () => {
    const w = await ready({ ai: { concurrencyPerUser: 1, maxRequestBytes: 1 * MIB }, limits: { inflightBytes: 1 * MIB } });
    expect((await send(w.sock(ALICE), { body: TEXT_BODY })).status).toBe(200);
    expect((await send(w.sock(ALICE), { body: TEXT_BODY })).status).toBe(200);
    // a client abort in the body
    const t = trickle(w.sock(ALICE), ALICE, 900 * 1024);
    await t.inside;
    t.req.destroy();
    await untilOk(w);
    // a client abort while streaming
    w.fake.script({ chunks: ['a', 'b', 'c'], delayMs: 500 });
    const s = await stream(w.sock(ALICE));
    await until(() => s.events.length >= 1);
    s.req.destroy();
    await untilOk(w);
    // an upstream error
    w.fake.script(unavailable503());
    expect((await send(w.sock(ALICE), { body: TEXT_BODY })).status).toBe(503);
    expect((await send(w.sock(ALICE), { body: TEXT_BODY })).status).toBe(200);
  });

  it('a body slower than 10 s + 1 s / 8 MiB (injected small) → 408 with the busy body', async () => {
    const w = await ready({ timeouts: { bodyBaseMs: 200 }, ai: { concurrencyPerUser: 1 } });
    const t = trickle(w.sock(ALICE), ALICE, 4096);
    await t.inside;
    expect(await t.answer).toBe(408);
    t.req.destroy();
    // the slot came back
    await untilOk(w);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 7. Forwarding (spec §13.17 The rewrite, Forwarding)
// ---------------------------------------------------------------------------------------------------------------

d(`forwarding: the rebuilt request, Google’s key, nothing of the client’s ${OS_REASON}`, () => {
  it('the fake sees the rewritten body, the real key, halugraph-ai/<v>, the safety id; none of the client’s headers', async () => {
    const w = await ready();
    const a = await send(w.sock(ALICE), {
      body: { ...TEXT_BODY, cachedContent: 'cachedContents/x', serviceTier: 'priority', store: true, labels: { a: 'b' } },
      headers: headersFor(ALICE, { 'x-session-affinity': 's1', 'x-session-id': 's2', 'x-opencode-session-id': 's3', 'user-agent': 'opencode/1.18.34', cookie: 'a=b', 'x-goog-api-client': 'genai-js' }),
    });
    expect(a.status).toBe(200);
    expect(a.headers['content-type']).toBe('text/event-stream');
    expect(a.headers['x-fake-gemini']).toBeUndefined();
    expect(a.headers.server).toBeUndefined();
    const r = w.fake.requests[0];
    expect(r.path).toBe(`/v1beta/models/${MODEL}:streamGenerateContent`);
    expect(r.query).toEqual({ alt: 'sse' });
    expect(r.headers['x-goog-api-key']).toBe(FAKE_GEMINI_KEY);
    expect(r.headers['user-agent']).toBe('halugraph-ai/0.9.0');
    for (const h of ['x-session-affinity', 'x-session-id', 'x-opencode-session-id', 'cookie', 'x-goog-api-client', 'origin']) expect(r.headers[h]).toBeUndefined();
    expect(JSON.stringify(r.headers)).not.toContain(ALICE.aiKey);
    const body = r.body as { generationConfig: { maxOutputTokens: number; thinkingConfig: Record<string, unknown> }; labels: Record<string, string> } & Record<string, unknown>;
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'medium', includeThoughts: true });
    expect(body.generationConfig.maxOutputTokens).toBe(32000);
    const salt = await fsp.readFile(path.join(w.stateDir, 'safety-salt'));
    expect(body.labels).toEqual({ safety_identifier: aiSafetyId(salt, ALICE.userId) });
    for (const k of ['cachedContent', 'serviceTier']) expect(body[k]).toBeUndefined();
    expect(body.store).toBe(false); // the client's true is dropped
    expect(w.logs.some((l) => /dropped: .*serviceTier/.test(l))).toBe(true);
  });

  it('generateContent: no query, the JSON answer with its length', async () => {
    const w = await ready();
    const a = await send(w.sock(ALICE), { path: GENERATE, body: TEXT_BODY });
    expect(a.status).toBe(200);
    expect(a.headers['content-type']).toMatch(/^application\/json/);
    expect(Number(a.headers['content-length'])).toBe(Buffer.byteLength(a.text));
    expect((a.json as { usageMetadata?: unknown }).usageMetadata).toBeDefined();
    expect(w.fake.requests[0].path).toBe(GENERATE);
    expect(w.fake.requests[0].query).toEqual({});
    expect(settled(w).usedMicroUsd).toBe(costMicroUsd(usageFromMetadata(DEFAULT_USAGE)!, PRICE));
  });

  it('a request the scanner refuses → 400 request with its sentence; nothing forwarded, nothing charged', async () => {
    const w = await ready();
    const a = await send(w.sock(ALICE), { body: { contents: [{ role: 'user', parts: [{ fileData: { fileUri: 'https://x' } }] }] } });
    expect(a.status).toBe(400);
    expect(reasonOf(a)).toBe('cloud-ai-request');
    expect(a.json.error?.message).toMatch(/fileData/);
    expect(w.fake.requests).toHaveLength(0);
    expect(settled(w).requests).toBe(0);
    expect((await send(w.sock(ALICE), { body: 'not json' })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 8. Streaming (spec §13.17 Forwarding)
// ---------------------------------------------------------------------------------------------------------------

d(`streaming (spec §13.17 Forwarding) ${OS_REASON}`, () => {
  it('each event reaches the client before the fake sends the next (the fake’s own timeline)', async () => {
    const w = await ready();
    w.fake.script({ chunks: ['one ', 'two ', 'three'], delayMs: 300 });
    const s = await stream(w.sock(ALICE));
    expect(s.status).toBe(200);
    expect((await s.done).ended).toBe(true);
    const sent = w.fake.requests[0].sentAt;
    expect(s.events).toHaveLength(3);
    for (let i = 0; i + 1 < sent.length; i++) expect(s.events[i].at).toBeLessThan(sent[i + 1]);
  });

  it('a client that stops reading pauses the upstream; 30 s of backpressure (injected small) → aborted, charged as reserved', async () => {
    const w = await ready({ timeouts: { backpressureMs: 600 } });
    const big = Array.from({ length: 64 }, (_, i) => String.fromCharCode(97 + (i % 26)).repeat(256 * 1024));
    w.fake.script({ chunks: big });
    const s = await stream(w.sock(ALICE), TEXT_BODY, { pause: true });
    const r = () => w.fake.requests[0];
    // stalls: the fake stops sending long before 64 events
    let last = -1;
    let still = 0;
    while (still < 5) {
      await new Promise((x) => setTimeout(x, 30));
      const n = r().sentAt.length;
      still = n === last ? still + 1 : 0;
      last = n;
      if (r().aborted) break;
    }
    expect(last).toBeLessThan(64);
    await until(() => r().aborted);
    // the client reads again: what was sent, then the broken end (never a whole answer)
    s.res.resume();
    expect((await s.done).ended).toBe(false);
    await until(() => w.usage.totalToday().chargedAsReserved.requests === 1);
    expect(w.logs.some((l) => /charged-as-reserved/.test(l))).toBe(true);
  });

  it('a client that pauses, then reads again within the backpressure window, gets the whole stream, charged by its usage', async () => {
    const w = await ready({ timeouts: { backpressureMs: 10_000 } });
    const big = Array.from({ length: 64 }, (_, i) => String.fromCharCode(97 + (i % 26)).repeat(256 * 1024));
    w.fake.script({ chunks: big });
    const s = await stream(w.sock(ALICE), TEXT_BODY, { pause: true });
    const r = () => w.fake.requests[0];
    let last = -1;
    let still = 0;
    while (still < 5) {
      await new Promise((x) => setTimeout(x, 30));
      const n = r().sentAt.length;
      still = n === last ? still + 1 : 0;
      last = n;
    }
    // the upstream is paused, not aborted
    expect(last).toBeLessThan(64);
    expect(r().aborted).toBeFalsy();
    s.res.resume();
    expect((await s.done).ended).toBe(true);
    expect(s.events).toHaveLength(64);
    await until(() => settled(w).requests === 1 && settled(w).reservedMicroUsd === 0);
    expect(w.usage.totalToday().chargedAsReserved.requests).toBe(0);
  });

  it('the total cap of a request (15 minutes, injected small) cuts a stream that is still going: charged as reserved', async () => {
    const w = await ready({ timeouts: { totalMs: 400 } });
    w.fake.script({ chunks: Array.from({ length: 10 }, (_, i) => `part ${i} `), delayMs: 200 });
    const s = await stream(w.sock(ALICE));
    expect(await s.done).toEqual({ ended: false });
    expect(s.events.length).toBeLessThan(10);
    await until(() => w.usage.totalToday().chargedAsReserved.requests === 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 9. Settlement (spec §13.17 Metering)
// ---------------------------------------------------------------------------------------------------------------

const T = (o: Partial<{ prompt: number; cached: number; candidates: number; thoughts: number }>) => ({ prompt: 0, cached: 0, candidates: 0, thoughts: 0, toolPrompt: 0, audioPrompt: 0, audioCached: 0, ...o });

d(`settlement (spec §13.17 Metering) ${OS_REASON}`, () => {
  it('usage on the last event → its cost', async () => {
    const w = await ready();
    await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(settled(w).usedMicroUsd).toBe(costMicroUsd(usageFromMetadata(DEFAULT_USAGE)!, PRICE));
    expect(settled(w).reservedMicroUsd).toBe(0);
    expect(w.usage.totalToday().chargedAsReserved.requests).toBe(0);
  });

  it('cumulative usage on every event → the element-wise maximum (the last)', async () => {
    const w = await ready();
    w.fake.script({ usageEvery: true });
    await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(settled(w).usedMicroUsd).toBe(costMicroUsd(usageFromMetadata(DEFAULT_USAGE)!, PRICE));
  });

  it('a non-monotone sequence (prompt high early, candidates high late) → the max of each field', async () => {
    const w = await ready();
    w.fake.script({ chunks: ['a', 'b', 'c'], usages: [{ promptTokenCount: 9000, candidatesTokenCount: 5 }, null, { promptTokenCount: 100, candidatesTokenCount: 4000, thoughtsTokenCount: 50 }] });
    await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(settled(w).usedMicroUsd).toBe(costMicroUsd(T({ prompt: 9000, candidates: 4000, thoughts: 50 }), PRICE));
  });

  it('finished but no usage at all → the full reservation (not counted as charged-as-reserved)', async () => {
    const w = await ready();
    w.fake.script({ chunks: ['a', 'b'], usages: [null, null] });
    await send(w.sock(ALICE), { body: TEXT_BODY });
    const used = settled(w).usedMicroUsd;
    expect(used).toBeGreaterThanOrEqual(MIN_RESERVE - 4096 * 0.75); // input bound + 32 000 output tokens
    expect(used).toBeGreaterThan(120_000);
    expect(settled(w).reservedMicroUsd).toBe(0);
    expect(w.usage.totalToday().chargedAsReserved.requests).toBe(0);
  });

  it('finished with a usage that names no input → the full reservation too: a real request always has input', async () => {
    const w = await ready();
    const odd = [{}, { promptTokenCount: 0 }, { totalTokenCount: 90_000 }, { promptTokenCount: '90000', candidatesTokenCount: '5' }, { candidatesTokenCount: 5 }];
    w.fake.script({ chunks: ['a'], usages: [null] });
    await send(w.sock(ALICE), { body: TEXT_BODY });
    const whole = settled(w).usedMicroUsd;
    expect(whole).toBeGreaterThan(120_000);
    for (const [i, usage] of odd.entries()) {
      w.fake.script({ chunks: ['a'], usage });
      await send(w.sock(ALICE), { body: TEXT_BODY });
      expect(settled(w).usedMicroUsd, JSON.stringify(usage)).toBe((i + 2) * whole);
    }
    expect(settled(w).reservedMicroUsd).toBe(0);
    // said once an hour, with the model
    const said = () => w.logs.filter((l) => /no input tokens in Google's usage/.test(l));
    expect(said()).toEqual([expect.stringContaining(MODEL)]);
    w.clock.advance(3_600_000);
    w.fake.script({ chunks: ['a'], usage: {} });
    await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(said()).toHaveLength(2);
  });

  it('an event over 8 MiB makes the usage unknown, even after a finish: charged as reserved (spec §13.17 Metering)', async () => {
    const w = await ready();
    // the finish and a usage early, then one event too large for the meter
    w.fake.script({ chunks: ['a', 'x'.repeat(9 * MIB)], finishAt: 0, usages: [{ promptTokenCount: 2000, candidatesTokenCount: 3 }, null] });
    const s = await stream(w.sock(ALICE));
    expect(await s.done).toEqual({ ended: true });
    // the whole answer reached the client; the charge is the input seen + the whole output allowance
    expect(s.events).toHaveLength(2);
    await until(() => w.usage.totalToday().chargedAsReserved.requests === 1);
    expect(settled(w).usedMicroUsd).toBe(costMicroUsd(T({ prompt: 2000, candidates: AI.maxOutputTokens }), PRICE));
  });

  it('the client closes after two events with usage seen → input from usage + maxOutputTokens × output, counted', async () => {
    const w = await ready();
    w.fake.script({ chunks: ['a', 'b', 'c', 'd'], delayMs: 500, usages: [{ promptTokenCount: 2000, cachedContentTokenCount: 500, candidatesTokenCount: 3 }, { promptTokenCount: 2000, cachedContentTokenCount: 500, candidatesTokenCount: 9 }, null, null] });
    const s = await stream(w.sock(ALICE));
    await until(() => s.events.length >= 2);
    s.req.destroy();
    await until(() => w.usage.totalToday().chargedAsReserved.requests === 1);
    expect(settled(w).usedMicroUsd).toBe(costMicroUsd(T({ prompt: 2000, cached: 500, candidates: 32_000 }), PRICE));
    expect(w.usage.totalToday().chargedAsReserved.microUsd).toBe(settled(w).usedMicroUsd);
    await until(() => w.fake.requests[0].aborted);
  });

  it('the upstream breaks after 200 → the client stream is destroyed, the same charge', async () => {
    const w = await ready();
    w.fake.script({ chunks: ['a', 'b', 'c', 'd'], cutAfter: 2, usages: [{ promptTokenCount: 3000, candidatesTokenCount: 4 }, { promptTokenCount: 3000, candidatesTokenCount: 8 }, null, null] });
    const s = await stream(w.sock(ALICE));
    expect((await s.done).ended).toBe(false);
    await until(() => w.usage.totalToday().chargedAsReserved.requests === 1);
    expect(settled(w).usedMicroUsd).toBe(costMicroUsd(T({ prompt: 3000, candidates: 32_000 }), PRICE));
  });

  it('upstream 429 / 503 / 400 → nothing charged and the mapped error', async () => {
    const w = await ready();
    w.fake.script([rpm429('15s'), unavailable503(), invalidArgument400('Requests ending with a model turn are not supported')]);
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect([a.status, reasonOf(a), a.headers['retry-after']]).toEqual([429, 'cloud-ai-upstream-rate', '15']);
    const b = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect([b.status, reasonOf(b), b.headers['retry-after']]).toEqual([503, 'cloud-ai-upstream-busy', undefined]);
    const c = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect([c.status, reasonOf(c)]).toEqual([400, 'cloud-ai-upstream-invalid']);
    expect(c.json.error?.message).toBe('Gemini: Requests ending with a model turn are not supported');
    for (const x of [a, b, c]) expect(NO_CORS(x)).toEqual([]);
    expect(settled(w).usedMicroUsd).toBe(0);
    expect(settled(w).reservedMicroUsd).toBe(0);
  });

  it('a refused connection before the body was sent → 503 upstream-busy, nothing charged', async () => {
    const w = await ready();
    await w.fake.close();
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect([a.status, reasonOf(a)]).toEqual([503, 'cloud-ai-upstream-busy']);
    expect(settled(w).usedMicroUsd).toBe(0);
    expect(settled(w).reservedMicroUsd).toBe(0);
  });

  it('no answer within headersMs after the body was sent → upstream-busy, charged as reserved', async () => {
    const w = await ready({ timeouts: { headersMs: 200 } });
    w.fake.script({ hang: true });
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect([a.status, reasonOf(a)]).toEqual([503, 'cloud-ai-upstream-busy']);
    expect(w.usage.totalToday().chargedAsReserved.requests).toBe(1);
    expect(settled(w).usedMicroUsd).toBeGreaterThan(120_000);
  });

  it('the total cap fires before Google’s headers (totalMs < headersMs) → upstream-busy, charged as reserved', async () => {
    const w = await ready({ timeouts: { totalMs: 300, headersMs: 600_000 } });
    w.fake.script({ hang: true });
    // without the answer the client would wait for the headers timeout (ten minutes here): the guard names it
    let guard: NodeJS.Timeout | undefined;
    const a = await Promise.race([
      send(w.sock(ALICE), { body: TEXT_BODY }),
      new Promise<never>((_, reject) => {
        guard = setTimeout(() => reject(new Error('no answer 20 s after the total cap')), 20_000);
      }),
    ]).finally(() => clearTimeout(guard));
    expect(w.fake.requests).toHaveLength(1);
    expect([a.status, reasonOf(a)]).toEqual([503, 'cloud-ai-upstream-busy']);
    expect(w.usage.totalToday().chargedAsReserved.requests).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 10. Self-check (spec §13.17 The bound and admission)
// ---------------------------------------------------------------------------------------------------------------

d(`self-check: Google billed more input than the bound (spec §13.17 The bound and admission) ${OS_REASON}`, () => {
  it('estimateBelowActual counts it; one warning line an hour', async () => {
    const w = await ready({ fake: { defaultReply: { usage: { promptTokenCount: 400_000, candidatesTokenCount: 10 } } } });
    await send(w.sock(ALICE), { body: TEXT_BODY });
    await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(w.usage.totalToday().estimateBelowActual).toBe(2);
    expect(w.logs.filter((l) => /Google billed more input than halugraph AI's bound/.test(l))).toHaveLength(1);
    w.clock.advance(3_600_001);
    await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(w.logs.filter((l) => /Google billed more input than halugraph AI's bound/.test(l))).toHaveLength(2);
    expect((await w.ctl('overview')).estimateBelowActual).toBe(3);
  });

  it('within the bound: nothing counted', async () => {
    const w = await ready();
    await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(w.usage.totalToday().estimateBelowActual).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 11. Mapping Google's refusals (spec §13.17 Mapping Google's answers, Audit and the journal)
// ---------------------------------------------------------------------------------------------------------------

d(`Google’s refusals: notices and events (spec §13.17 Mapping Google’s answers) ${OS_REASON}`, () => {
  it('upstream-refused sets upstreamProblem and queues one ai-upstream-failed per 10 minutes', async () => {
    const w = await ready();
    w.fake.script([apiKeyInvalid400(), apiKeyInvalid400(), apiKeyInvalid400()]);
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect([a.status, reasonOf(a)]).toEqual([400, 'cloud-ai-upstream-refused']);
    expect(a.json.error?.message).toBe(AI_REFUSALS['upstream-refused'].text);
    w.clock.advance(5 * 60_000);
    await send(w.sock(ALICE), { body: TEXT_BODY });
    let ev = (await w.sync([entry(ALICE)])).events.filter((e) => e.type === 'ai-upstream-failed');
    expect(ev).toEqual([{ seq: expect.any(Number), at: expect.any(String), type: 'ai-upstream-failed', userId: null, reason: '400 INVALID_ARGUMENT' }]);
    const o = await w.ctl('overview');
    expect(o.upstreamProblem?.text).toMatch(/key or billing/);
    w.clock.advance(6 * 60_000);
    await send(w.sock(ALICE), { body: TEXT_BODY });
    ev = (await w.sync([entry(ALICE)], ev[0].seq)).events.filter((e) => e.type === 'ai-upstream-failed');
    expect(ev).toHaveLength(1);
  });

  it('upstream-quota: 403, the same notice and event', async () => {
    const w = await ready();
    w.fake.script(quota429PerDay());
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect([a.status, reasonOf(a), a.headers['retry-after']]).toEqual([403, 'cloud-ai-upstream-quota', undefined]);
    expect((await w.ctl('overview')).upstreamProblem?.text).toMatch(/daily quota/);
    expect((await w.sync([entry(ALICE)])).events.filter((e) => e.type === 'ai-upstream-failed').map((e) => e.reason)).toEqual(['429 RESOURCE_EXHAUSTED']);
  });

  it('a redirect → upstream-refused; nothing followed', async () => {
    const w = await ready();
    w.fake.script({ redirect: 'http://127.0.0.1:9/elsewhere', status: 307 });
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(reasonOf(a)).toBe('cloud-ai-upstream-refused');
    expect((await w.ctl('overview')).upstreamProblem?.text).toBe('Google answered with a redirect');
    expect(w.fake.requests).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 12. lastError (spec §13.17 Mapping Google's answers, The launcher)
// ---------------------------------------------------------------------------------------------------------------

d(`lastError: what stopped OpenCode ${OS_REASON}`, () => {
  it('a budget-request → the user answer’s lastError', async () => {
    const w = await ready({ fake: { countTokens: () => 1_048_576 } });
    await w.charge(ALICE.userId, 4_400_000);
    await send(w.sock(ALICE), { body: PDF_BODY });
    const u = await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5_000_000 });
    expect(u.lastError).toEqual({ code: 'budget-request', text: AI_REFUSALS['budget-request'].text, at: new Date(DAY0).toISOString() });
    expect(u.problem).toBeUndefined();
  });

  it('six upstream-busy in a row within 3 minutes → lastError; five → none', async () => {
    const w = await ready({}, [ALICE, BOB]);
    w.fake.script(Array.from({ length: 11 }, () => unavailable503()));
    for (let i = 0; i < 5; i++) await send(w.sock(ALICE), { body: TEXT_BODY });
    expect((await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).lastError).toBeUndefined();
    await send(w.sock(ALICE), { body: TEXT_BODY });
    expect((await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).lastError).toMatchObject({ code: 'upstream-busy', text: AI_REFUSALS['upstream-busy'].text });
    // bob: five, a success, five more → none (a success ends the run: "in a row")
    for (let i = 0; i < 5; i++) w.clock.advance(1), await send(w.sock(BOB), { body: TEXT_BODY, headers: headersFor(BOB) });
    expect((await send(w.sock(BOB), { body: TEXT_BODY, headers: headersFor(BOB) })).status).toBe(200); // the 12th reply: the default stream
    w.fake.script(Array.from({ length: 5 }, () => unavailable503()));
    for (let i = 0; i < 5; i++) w.clock.advance(1), expect((await send(w.sock(BOB), { body: TEXT_BODY, headers: headersFor(BOB) })).status).toBe(503);
    expect((await w.ctl('user', { userId: BOB.userId, budgetMicroUsd: 5e6 })).lastError).toBeUndefined();
  });

  it("a Google 400 text OpenCode would retry or compact on: OpenCode gets the fixed text, lastError keeps Google's (cleaned), the journal neither", async () => {
    const w = await ready();
    const google = 'An internal error has occurred while checking the function declarations of AIzaSyD-abcdefghijklmnopqrstuvwxyz_0123QQ.';
    w.fake.script([invalidArgument400(google), invalidArgument400('Requests ending with a model turn are not supported')]);
    const a = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect([a.status, reasonOf(a)]).toEqual([400, 'cloud-ai-upstream-invalid']);
    expect(a.json.error?.message).toBe(AI_REFUSALS['upstream-invalid'].text);
    expect(opencodeRetriesOrCompacts(a.json.error!.message!, a.text)).toBe(false);
    expect((await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).lastError).toMatchObject({
      code: 'upstream-invalid',
      text: 'Gemini: An internal error has occurred while checking the function declarations of [redacted].',
    });
    expect(w.logs.join('\n')).not.toMatch(/internal error|function declarations/);
    // a text OpenCode reads as nothing special: passed on, and kept, as before
    const b = await send(w.sock(ALICE), { body: TEXT_BODY });
    expect(b.json.error?.message).toBe('Gemini: Requests ending with a model turn are not supported');
    expect((await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).lastError?.text).toBe('Gemini: Requests ending with a model turn are not supported');
  });

  it('six spread over more than 3 minutes → none; kept 24 h, then gone', async () => {
    const w = await ready();
    w.fake.script(Array.from({ length: 6 }, () => unavailable503()));
    for (let i = 0; i < 6; i++) {
      await send(w.sock(ALICE), { body: TEXT_BODY });
      w.clock.advance(40_000);
    }
    expect((await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).lastError).toBeUndefined();
    const k = await send(w.sock(ALICE), { body: TEXT_BODY, headers: headersFor({ ...ALICE, aiKey: aiKeyOf('x') }) });
    expect(k.status).toBe(403);
    expect((await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).lastError?.code).toBe('key');
    w.clock.advance(24 * 3_600_000 + 1);
    expect((await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).lastError).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 13. Control verbs (spec §13.1)
// ---------------------------------------------------------------------------------------------------------------

d(`(brands, spec §13.18) the refusals of a site with a brand ${OS_REASON}`, () => {
  const sample = async (agents: Brand['agents']) => {
    const r = await readBrandPack(SAMPLE_PACK);
    if (!r.ok) throw new Error(r.problem);
    return { ...r.pack.brand, agents };
  };
  it.each([
    [['site', 'claude'], 'Sample AI is not available to your account. You can still use your own AI.', 'Your Sample AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.'],
    [['site'], 'Sample AI is not available to your account.', 'Your Sample AI budget for today is used up; it resets at 00:00 UTC.'],
  ] as const)('%s: they name its AI, and an AI of one’s own only where there is one; so does /me', async (agents, refused, spent) => {
    const w = await world({ brand: await sample([...agents]) });
    await w.aiDir(ALICE);
    await w.sync([entry(ALICE, 0)]);
    expect((await promise(w.sock(ALICE), { headers: headersFor(ALICE), bytes: 10 })).json.error?.message).toBe(refused);
    const model = await promise(w.sock(ALICE), { path: '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse', headers: headersFor(ALICE), bytes: 10 });
    expect(model.json.error?.message).toBe('Sample AI offers gemini-3.8-flash only.');
    const origin = await promise(w.sock(ALICE), { headers: headersFor(ALICE, { origin: 'http://x.test' }), bytes: 10 });
    expect(origin.json.error?.message).toBe('Sample AI does not answer browsers.');
    expect((await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 1 })).problem).toEqual({ code: 'budget-user', text: spent });
  });
});

d(`control verbs (spec §13.1) ${OS_REASON}`, () => {
  it('hello: on, the model and the day; off with the reason', async () => {
    const w = await world();
    expect(await w.ctl('hello')).toEqual({ protocol: 1, version: '0.9.0', state: { on: true }, model: MODEL, models: [MODEL], day: '2026-10-11' });
    const off = await world({ ai: { prices: [PRICE_2027] } });
    expect((await off.ctl('hello')).state).toEqual({ on: false, reason: `no price for ${MODEL} on 2026-10-11` });
    const nokey = await world({ key: null });
    expect((await nokey.ctl('hello')).state).toEqual({ on: false, reason: 'no gemini-api-key credential' });
    const noai = await world({ ai: null });
    // (brands, spec §13.18) a list without `site`: off for everybody, whatever ai: says; with it, as before
    const unlisted = await world({ agents: ['claude'] });
    expect((await unlisted.ctl('hello')).state).toEqual({ on: false, reason: 'the brand does not list site' });
    expect((await (await world({ agents: ['claude', 'site'] })).ctl('hello')).state).toEqual({ on: true });
    expect(await noai.ctl('hello')).toMatchObject({ state: { on: false, reason: 'no ai: in cloud.yaml' }, model: MODEL });
  });

  it('a malformed or unknown request → {ok: false, code: request}', async () => {
    const w = await world();
    for (const line of ['', 'not json', '{"verb":"nope"}', '{"verb":"sync","workspaces":[{"userId":1}]}', 'x'.repeat(1024 * 1024 + 1)]) {
      const a = JSON.parse(await w.broker.control(line)) as { ok: boolean; code: string; error: string };
      expect(a.ok).toBe(false);
      expect(a.code).toBe('request');
    }
  });

  it('sync: events after ackEvents; listening per entry', async () => {
    const w = await ready({}, [ALICE]);
    await send(w.sock(ALICE), { method: 'GET' });
    w.clock.advance(60_000);
    await send(w.sock(ALICE), { method: 'GET' });
    const first = await w.sync([entry(ALICE), entry(BOB)]);
    expect(first.listening).toEqual([{ userId: ALICE.userId, ok: true }, { userId: BOB.userId, ok: false, why: expect.stringMatching(/no ai\/ folder/) }]);
    expect(first.events.length).toBeGreaterThan(0);
    const top = Math.max(...first.events.map((e) => e.seq));
    const second = await w.sync([entry(ALICE)], top);
    expect(second.events.every((e) => e.seq > top)).toBe(true);
    expect(second.events).toEqual([]);
    // acked means gone from the outbox: a sync that acks nothing does not get them again
    expect((await w.sync([entry(ALICE)])).events).toEqual([]);
  });

  it('user: the numbers; the problem exactly when budget-user would be answered; off when off', async () => {
    const w = await ready();
    expect(await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).toEqual({ usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0 });
    await w.charge(ALICE.userId, 5_000_000 - MIN_RESERVE);
    expect((await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).problem).toBeUndefined();
    await w.charge(ALICE.userId, 1);
    expect((await w.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).problem).toEqual({ code: 'budget-user', text: AI_BUDGET_USER_TEXT });
    expect(reasonOf(await send(w.sock(ALICE), { body: TEXT_BODY }))).toBe('cloud-ai-budget-user');
    // the total
    const t = await ready({}, [ALICE, BOB]);
    await t.charge(BOB.userId, 15_000_000 - MIN_RESERVE + 1);
    expect((await t.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).problem).toEqual({ code: 'budget-total', text: AI_BUDGET_TOTAL_TEXT });
    const off = await world({ key: 'malformed' });
    expect((await off.ctl('user', { userId: ALICE.userId, budgetMicroUsd: 5e6 })).problem).toEqual({ code: 'off', text: AI_OFF_TEXT });
  });

  it('overview: totals, users, rows with listening', async () => {
    const w = await ready({}, [ALICE, BOB]);
    await send(w.sock(ALICE), { body: TEXT_BODY });
    const o = await w.ctl('overview');
    expect(o).toMatchObject({ state: { on: true }, model: MODEL, day: '2026-10-11', totalBudgetMicroUsd: 15_000_000, requests: 1, users: 1, chargedAsReserved: { requests: 0, microUsd: 0 }, estimateBelowActual: 0 });
    expect(o.usedMicroUsd).toBe(settled(w).usedMicroUsd);
    expect(o.rows).toEqual(
      expect.arrayContaining([
        { userId: ALICE.userId, usedMicroUsd: settled(w).usedMicroUsd, requests: 1, listening: true },
        { userId: BOB.userId, usedMicroUsd: 0, requests: 0, listening: true },
      ]),
    );
    expect(o.upstreamProblem).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 14. The journal (spec §13.17 Audit and the journal)
// ---------------------------------------------------------------------------------------------------------------

d(`the journal line (spec §13.17 Audit and the journal) ${OS_REASON}`, () => {
  it('one line per forwarded request; never a body byte, either key or the query', async () => {
    const w = await ready();
    const body = { contents: [{ role: 'user', parts: [{ text: 'SENTINEL-BODY-TEXT' }] }] };
    await send(w.sock(ALICE), { body });
    await send(w.sock(ALICE), { path: GENERATE, body });
    const lines = w.logs.filter((l) => /^ai: alice #7 gemini-3\.8-flash (streamGenerateContent|generateContent) → /.test(l));
    expect(lines).toHaveLength(2);
    const u = usageFromMetadata(DEFAULT_USAGE)!;
    const cost = costMicroUsd(u, PRICE);
    expect(lines[0]).toMatch(new RegExp(`^ai: alice #7 gemini-3\\.8-flash streamGenerateContent → 200 in=${u.prompt} cached=0 out=${u.candidates + u.thoughts} \\$${(cost / 1e6).toFixed(4).replace('.', '\\.')} \\(reserved \\$\\d+\\.\\d{4}\\) \\d+ ms$`));
    const all = w.logs.join('\n');
    for (const secret of ['SENTINEL-BODY-TEXT', ALICE.aiKey, FAKE_GEMINI_KEY, 'alt=sse']) expect(all).not.toContain(secret);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 15. Drain (spec §13.17 The broker)
// ---------------------------------------------------------------------------------------------------------------

d(`drain (spec §13.17 The broker) ${OS_REASON}`, () => {
  it('listeners close first; a request in flight that ends within the drain completes; the rest are aborted and charged as reserved', async () => {
    const w = await ready({}, [ALICE, BOB]);
    w.fake.script([{ chunks: ['a', 'b'], delayMs: 50 }, { hang: true }]);
    const quick = await stream(w.sock(ALICE));
    void stream(w.sock(BOB), TEXT_BODY, { headers: headersFor(BOB) }).catch(() => null);
    await until(() => w.fake.requests.length === 2);
    const drained = w.broker.drain(1_500);
    await new Promise((r) => setTimeout(r, 20));
    await expect(fsp.lstat(w.sock(ALICE))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await quick.done).ended).toBe(true);
    await drained;
    expect(w.usage.totalToday().chargedAsReserved.requests).toBe(1);
    await until(() => w.fake.requests[1].aborted);
    expect(settled(w, ALICE).requests).toBe(1);
  });

  it('a request on an open keep-alive connection while draining → 503 busy, Connection: close', async () => {
    const w = await ready({}, [ALICE, BOB]);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const text = JSON.stringify(TEXT_BODY);
    const onAgent = () =>
      new Promise<{ status: number; connection?: string; reason?: string }>((resolve, reject) => {
        const req = realHttpRequest({ socketPath: w.sock(ALICE), method: 'POST', path: STREAM, headers: { ...headersFor(ALICE), 'content-length': String(Buffer.byteLength(text)) }, agent }, (res) => {
          const parts: Buffer[] = [];
          res.on('data', (c: Buffer) => parts.push(c));
          res.on('end', () => {
            const body = Buffer.concat(parts).toString();
            resolve({ status: res.statusCode!, connection: res.headers.connection, reason: body.startsWith('{') ? (JSON.parse(body) as { error: { details: { reason: string }[] } }).error.details[0].reason : undefined });
          });
        });
        req.on('error', reject);
        req.end(text);
      });
    try {
      expect((await onAgent()).status).toBe(200);
      // bob's request keeps the drain going
      w.fake.script({ hang: true });
      void stream(w.sock(BOB), TEXT_BODY, { headers: headersFor(BOB) }).catch(() => undefined);
      await until(() => w.fake.requests.length === 2);
      const drained = w.broker.drain(1_500);
      await new Promise((r) => setTimeout(r, 20));
      expect(await onAgent()).toEqual({ status: 503, connection: 'close', reason: 'cloud-ai-busy' });
      await drained;
      expect(w.usage.totalToday().chargedAsReserved.requests).toBe(1);
    } finally {
      agent.destroy();
    }
  });

  it('after the drain, a sync is refused as busy and nothing listens again', async () => {
    const w = await ready();
    await w.broker.drain(50);
    const a = JSON.parse(await w.broker.control(JSON.stringify({ verb: 'sync', workspaces: [entry(ALICE)] }))) as { ok: boolean; code: string };
    expect(a).toMatchObject({ ok: false, code: 'busy' });
    await w.broker.reconcile();
    await expect(fsp.lstat(w.sock(ALICE))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await w.ctl('hello')).state).toEqual({ on: true });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 16. Several models (spec §13.17 One request, The bound and admission, Mapping Google's answers)
// ---------------------------------------------------------------------------------------------------------------

d(`several models: Gemini Helium (the default) and Gemini 4 Carbon ${OS_REASON}`, () => {
  const HELIUM = 'gemini-helium';
  const CARBON = 'gemini-4-carbon';
  const P_HELIUM: AiPrice = { model: HELIUM, from: '2026-09-02', inputPico: 1_500_000, outputPico: 7_500_000, cachedInputPico: 75_000, audioInputPico: 1_500_000 };
  const P_CARBON: AiPrice = { model: CARBON, from: '2026-09-02', inputPico: 4_000_000, outputPico: 20_000_000, cachedInputPico: 200_000, audioInputPico: 4_000_000 };
  const W_HELIUM: AiPrice = { ...P_HELIUM, from: '2027-01-12', cacheWritePico: 1_875_000 };
  const W_CARBON: AiPrice = { ...P_CARBON, from: '2027-01-12', cacheWritePico: 5_000_000 };
  const TWO: Partial<AiConfig> = {
    model: HELIUM,
    thinking: 'medium',
    models: [{ model: HELIUM, thinking: 'medium' }, { model: CARBON, thinking: 'high' }],
    prices: [P_CARBON, W_CARBON, P_HELIUM, W_HELIUM],
  };
  const strict: FakeGeminiOptions = { models: [HELIUM, CARBON], strict: true };
  const two = (o: Partial<WorldOptions> = {}, who?: Who[]) => ready({ ...o, ai: { ...TWO, ...o.ai }, fake: { ...strict, ...o.fake } }, who);
  const pathOf = (model: string) => `/v1beta/models/${model}:streamGenerateContent?alt=sse`;
  const ask = (w: World, model: string, o: { body?: object; who?: Who } = {}) => send(w.sock(o.who ?? ALICE), { path: pathOf(model), body: o.body ?? TEXT_BODY, ...(o.who ? { headers: headersFor(o.who) } : {}) });
  const userOf = (w: World, who = ALICE) => w.ctl('user', { userId: who.userId, budgetMicroUsd: 5_000_000 });

  it('each model goes to its own upstream path with its own level and price; the use is counted per model', async () => {
    const w = await two();
    const u = usageFromMetadata(DEFAULT_USAGE)!;
    const sampling = { ...TEXT_BODY, store: true, generationConfig: { ...TEXT_BODY.generationConfig, temperature: 1, topP: 0.95, topK: 64 } };
    expect((await ask(w, HELIUM, { body: sampling })).status).toBe(200);
    expect((await ask(w, CARBON)).status).toBe(200);
    expect((await ask(w, CARBON)).status).toBe(200);
    expect(w.fake.requests.map((r) => [r.model, (r.body as any).generationConfig, (r.body as any).store])).toEqual([
      [HELIUM, { maxOutputTokens: 32_000, thinkingConfig: { thinkingLevel: 'medium', includeThoughts: true } }, false],
      ...[1, 2].map(() => [CARBON, { maxOutputTokens: 32_000, thinkingConfig: { thinkingLevel: 'high', includeThoughts: true } }, false]),
    ]);
    const [h, c] = [costMicroUsd(u, P_HELIUM), costMicroUsd(u, P_CARBON)];
    expect(c).toBeGreaterThan(h);
    const o = await w.ctl('overview');
    expect(o).toMatchObject({ model: HELIUM, usedMicroUsd: h + 2 * c });
    expect(o.models).toEqual([
      { model: HELIUM, thinking: 'medium', microUsd: h, requests: 1 },
      { model: CARBON, thinking: 'high', microUsd: 2 * c, requests: 2 },
    ]);
    expect(await w.ctl('hello')).toMatchObject({ model: HELIUM, models: [HELIUM, CARBON] });
    expect(w.logs.filter((l) => /^ai: alice #7 gemini-4-carbon streamGenerateContent → 200 /.test(l))).toHaveLength(2);
  });

  it('countTokens asks the same model, without store', async () => {
    const w = await two({ fake: { countTokens: () => 1000 } });
    // counted because the PDF's bound (the whole context) does not fit
    await w.charge(ALICE.userId, 1_000_000);
    expect((await ask(w, CARBON, { body: PDF_BODY })).status).toBe(200);
    const [count] = w.fake.requests;
    expect([count.rpc, count.model]).toEqual(['countTokens', CARBON]);
    expect((count.body as any).generateContentRequest).toMatchObject({ model: `models/${CARBON}`, generationConfig: { thinkingConfig: { thinkingLevel: 'high' } } });
    expect(JSON.stringify(count.body)).not.toContain('"store"');
  });

  it('a model that is not configured, or has no price today → 404 model naming the offered ones; the first priced one is the default', async () => {
    const w = await two({ ai: { prices: [P_CARBON] } });
    for (const model of ['gemini-4-neon', HELIUM]) {
      const a = await ask(w, model);
      expect([a.status, reasonOf(a)]).toEqual([404, 'cloud-ai-model']);
      expect(a.json.error?.message).toBe(aiModelText([CARBON]));
    }
    expect((await ask(w, CARBON)).status).toBe(200);
    expect(w.fake.requests).toHaveLength(1);
    expect(await w.ctl('hello')).toMatchObject({ state: { on: true }, model: CARBON, models: [CARBON] });
    expect((await w.ctl('overview')).model).toBe(CARBON);
    // a model the owner took out: the notice in the workspace needs the reason
    expect((await ask(w, 'gemini-4-neon')).status).toBe(404);
    expect((await userOf(w)).lastError).toMatchObject({ code: 'model' });
  });

  it('$0.40 left: Carbon is refused naming Helium, Helium passes; no problem, Carbon is blocked by the user\'s budget', async () => {
    const w = await two();
    await w.charge(ALICE.userId, 4_600_000);
    const state = await userOf(w);
    expect(state.problem).toBeUndefined();
    expect(state.blocked).toEqual([{ model: CARBON, by: 'user' }]);
    const c = await ask(w, CARBON);
    expect([c.status, reasonOf(c)]).toEqual([403, 'cloud-ai-budget-request']);
    expect(c.json.error?.message).toBe(aiBudgetRequestText('user', { model: CARBON, cheaper: HELIUM }));
    expect((await ask(w, HELIUM)).status).toBe(200);
    expect(w.fake.requests.filter((r) => r.rpc !== 'countTokens').map((r) => r.model)).toEqual([HELIUM]);
  });

  it('a step that does not fit the cheaper model either names none', async () => {
    const fake = { countTokens: () => 500_000 };
    const w = await two({ fake, start: Date.parse('2027-01-12T10:00:00.000Z') });
    await w.charge(ALICE.userId, 4_000_000);
    // 500 000 tokens at the cache write prices: over $1.00 on both
    const body = { contents: [{ role: 'user', parts: [{ text: 'x'.repeat(500_000) }] }], generationConfig: { maxOutputTokens: 32_000 } };
    for (const model of [CARBON, HELIUM]) expect((await ask(w, model, { body })).json.error?.message).toBe(aiBudgetRequestText('user'));
    // the user's money would do for Helium, everyone's does not: none named either
    const t = await two({ fake, ai: { totalBudgetMicroUsd: 1_000_000 }, start: Date.parse('2027-01-12T10:00:00.000Z') });
    expect((await ask(t, CARBON, { body })).json.error?.message).toBe(aiBudgetRequestText('total'));
    expect(t.fake.requests.filter((r) => r.rpc !== 'countTokens')).toHaveLength(0);
  });

  it('$0.50 of the total left: Carbon is blocked by the total, Helium goes on', async () => {
    const w = await two({}, [ALICE, BOB]);
    await w.charge(BOB.userId, 14_500_000);
    const state = await userOf(w);
    expect([state.problem, state.blocked]).toEqual([undefined, [{ model: CARBON, by: 'total' }]]);
    const a = await ask(w, CARBON);
    expect(a.json.error?.message).toBe(aiBudgetRequestText('total', { model: CARBON, cheaper: HELIUM }));
    expect((await ask(w, HELIUM)).status).toBe(200);
  });

  it('$0.20 left: used up, whichever model is asked, with one event; the same for the total', async () => {
    // the request that crosses costs $0.60: 150 000 input tokens on Carbon, 400 000 on Helium
    const crossing = (model: string) => ({ usage: { promptTokenCount: model === CARBON ? 150_000 : 400_000, candidatesTokenCount: 0, totalTokenCount: 400_000 } });
    for (const order of [[CARBON, HELIUM], [HELIUM, CARBON]]) {
      const w = await two();
      await w.charge(ALICE.userId, 4_200_000);
      w.fake.script(crossing(order[0]));
      expect((await ask(w, order[0])).status).toBe(200);
      for (const model of order) expect(reasonOf(await ask(w, model))).toBe('cloud-ai-budget-user');
      expect((await userOf(w)).problem?.code).toBe('budget-user');
      const { events } = await w.sync([entry(ALICE)]);
      expect(events.filter((e) => e.type === 'ai-budget-used-up' && e.userId === ALICE.userId)).toHaveLength(1);

      const t = await two({}, [ALICE, BOB]);
      await t.charge(BOB.userId, 14_200_000);
      t.fake.script(crossing(order[0]));
      expect((await ask(t, order[0])).status).toBe(200);
      for (const model of order) expect(reasonOf(await ask(t, model))).toBe('cloud-ai-budget-total');
      expect((await userOf(t)).problem?.code).toBe('budget-total');
      expect((await t.sync([entry(ALICE), entry(BOB)])).events.filter((e) => e.type === 'ai-budget-used-up' && e.userId === null)).toHaveLength(1);
    }
  });

  it('Google\'s daily quota is the model\'s: its name in the answer and in the operator\'s notice', async () => {
    const w = await two();
    w.fake.script(quota429PerDay());
    const a = await ask(w, CARBON);
    expect(reasonOf(a)).toBe('cloud-ai-upstream-quota');
    expect(a.json.error?.message).toBe(aiModelQuotaText(CARBON));
    expect((await w.ctl('overview')).upstreamProblem?.text).toContain(` for ${CARBON}`);
    // one model: the site's text and notice, as before
    const one = await ready();
    one.fake.script(quota429PerDay());
    expect((await send(one.sock(ALICE), { body: TEXT_BODY })).json.error?.message).toBe(AI_REFUSALS['upstream-quota'].text);
    expect((await one.ctl('overview')).upstreamProblem?.text).not.toContain(' for gemini');
  });

  it('a model the owner took out is still in the day\'s overview', async () => {
    const w = await two();
    await ask(w, CARBON);
    await w.reopen({ ai: { ...TWO, models: [{ model: HELIUM, thinking: 'medium' }] } });
    const o = await w.ctl('overview');
    expect(o.models?.map((m) => [m.model, m.requests])).toEqual([[HELIUM, 0], [CARBON, 1]]);
  });

  /** A request whose body ends after the clock moved to `to`. */
  async function across(w: World, model: string, to: string): Promise<number> {
    const text = JSON.stringify(TEXT_BODY);
    const req = realHttpRequest({ socketPath: w.sock(ALICE), method: 'POST', path: pathOf(model), headers: { ...headersFor(ALICE), 'content-length': String(Buffer.byteLength(text)), expect: '100-continue' }, agent: false });
    const status = new Promise<number>((resolve, reject) => {
      req.on('error', reject);
      req.on('response', (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode!));
      });
    });
    await new Promise<void>((resolve) => {
      req.on('continue', () => resolve());
      req.flushHeaders();
    });
    w.clock.advance(Date.parse(to) - w.clock.now());
    req.end(text);
    return status;
  }

  it('a body that ends after midnight is reserved and charged at the new day\'s price', async () => {
    const usage = usageFromMetadata(DEFAULT_USAGE)!;
    const w = await two({ start: Date.parse('2027-01-11T23:59:59.000Z') });
    expect(await across(w, CARBON, '2027-01-12T00:00:05.000Z')).toBe(200);
    expect(costMicroUsd(usage, W_CARBON)).toBeGreaterThan(costMicroUsd(usage, P_CARBON));
    expect(settled(w).usedMicroUsd).toBe(costMicroUsd(usage, W_CARBON));
    // the reservation too: a finished answer without usage is charged all of it
    const r = await two({ start: Date.parse('2027-01-11T23:59:59.000Z') });
    r.fake.script({ chunks: ['a'], usages: [null] });
    expect(await across(r, CARBON, '2027-01-12T00:00:05.000Z')).toBe(200);
    const across0 = settled(r).usedMicroUsd;
    const same = await two({ start: Date.parse('2027-01-12T00:00:05.000Z') });
    same.fake.script({ chunks: ['a'], usages: [null] });
    await ask(same, CARBON);
    expect(across0).toBe(settled(same).usedMicroUsd);
  });

  it('midnight during Google\'s count: the second try has the new day\'s price', async () => {
    let w: World;
    const fake = { countTokens: () => (w.clock.advance(5_000), 1000) };
    w = await two({ fake, start: Date.parse('2027-01-11T23:59:58.000Z') });
    // the PDF's bound does not fit, so Google counts
    await w.charge(ALICE.userId, 1_000_000);
    expect((await ask(w, CARBON, { body: PDF_BODY })).status).toBe(200);
    expect(w.fake.requests.map((x) => x.rpc)).toEqual(['countTokens', 'streamGenerateContent']);
    expect(settled(w).usedMicroUsd).toBe(costMicroUsd(usageFromMetadata(DEFAULT_USAGE)!, W_CARBON));
  });

  it('context_tokens does not lower the bound of a PDF: Google still takes the whole context', async () => {
    const w = await two({ ai: { contextTokens: 32_768 }, fake: { countTokens: () => null as never } });
    await w.charge(ALICE.userId, 4_000_000);
    // $1.00 left: 1 048 576 x $1.50 per 1M alone is $1.57
    const a = await ask(w, HELIUM, { body: PDF_BODY });
    expect([a.status, reasonOf(a)]).toEqual([403, 'cloud-ai-budget-request']);
    expect(w.fake.requests.filter((r) => r.rpc !== 'countTokens')).toHaveLength(0);
  });
});
