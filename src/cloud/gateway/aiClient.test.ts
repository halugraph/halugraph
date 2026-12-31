/**
 * The gateway's side of halugraph AI's broker (spec §13.17 The gateway's side): the sync of the running
 * workspaces (derived keys only, budgets, debounce, backoff, the 30 s period), the broker's events in the audit log
 * (acked with the next sync, at least once), malformed answers dropped, `/me`'s `ai`, the admin card and rows, the start
 * options, and the unix-socket transport. A fake broker speaks the real control protocol (src/cloud/ai/protocol.ts).
 */
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AI_OFF_TEXT, cloudAiInfoOf, type AiPrice } from '../../shared/halugraphAi';
import { aiKeyOf } from '../aiKey';
import {
  AI_EVENT_TYPES,
  encodeControlAnswer,
  encodeControlRefusal,
  parseControlRequest,
  type AiEvent,
  type ControlRequest,
  type OverviewAnswer,
  type UserAnswer,
} from '../ai/protocol';
import type { AclDecision, AclLoad, AclSource, AiConfig, CloudConfig, GithubIdentity } from '../contracts';
import { asStartOptions } from '../workspace/protocol';
import { manualClock, memoryAudit, memoryUserStore, profile, testConfig } from '../testing/serviceFakes';
import { AI_NO_BROKER_TEXT, AI_UNREACHABLE_REASON, aiAuditEntryOf, aiStartOptionsFor, createAiClient, socketTransport, type AiClientOptions } from './aiClient';

const MIB = 1024 * 1024;
const DAY = Date.parse('2026-10-11T10:00:00.000Z');

const PRICES: AiPrice[] = [
  { model: 'gemini-3.8-flash', from: '2026-09-02', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 },
  { model: 'gemini-3.8-flash', from: '2027-01-01', inputPico: 1_500_000, outputPico: 7_500_000, cachedInputPico: 150_000, audioInputPico: 1_500_000 },
];

function aiConfig(over: Partial<AiConfig> = {}): AiConfig {
  return {
    access: 'everyone',
    dailyBudgetMicroUsd: 5_000_000,
    totalBudgetMicroUsd: 15_000_000,
    model: 'gemini-3.8-flash',
    thinking: 'medium',
    upstreamIp: 'ipv6',
    prices: PRICES,
    maxOutputTokens: 32_000,
    contextTokens: 1_048_576,
    maxRequestBytes: 50 * MIB,
    concurrencyPerUser: 4,
    concurrencyTotal: 12,
    ...over,
  };
}

const KEY_ALICE = 'workspace-key-of-alice-0123456789abcdef0123';
const KEY_BOB = 'workspace-key-of-bob-ffeeddccbbaa99887766554';

/** An ACL whose decisions the test sets per id (absent: allowed with the default), with a working onChange. */
function testAcl(config: CloudConfig) {
  const own = new Map<number, AclDecision>();
  const listeners = new Set<(l: AclLoad) => void>();
  const load: AclLoad = { ok: true, acl: { version: 1, users: [] }, sha256: 'a'.repeat(64), loadedAt: 0 };
  const allowed = (extra: Partial<Extract<AclDecision, { allowed: true }>> = {}): AclDecision => ({
    allowed: true,
    role: 'user',
    limits: { quotaBytes: config.limits.quotaGb * 1024 ** 3, cpus: 4, memoryBytes: 6 * 1024 ** 3, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50 * MIB },
    ...extra,
  });
  const acl: AclSource & { own: Map<number, AclDecision>; allowed: typeof allowed; change(): void; listeners: Set<(l: AclLoad) => void> } = {
    own,
    allowed,
    listeners,
    reload: async () => load,
    current: () => load,
    lastValid: () => load as AclLoad & { ok: true },
    decide: (i: GithubIdentity) => own.get(i.id) ?? allowed(),
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    change() {
      for (const l of listeners) l(load);
    },
    close() {},
  };
  return acl;
}

/** A broker that speaks the real control protocol: every line is parsed with `parseControlRequest`. */
function fakeBroker() {
  const b = {
    lines: [] as string[],
    requests: [] as ControlRequest[],
    /** The outbox: drained with seq > ackEvents, dropped up to ackEvents. */
    outbox: [] as AiEvent[],
    users: new Map<number, UserAnswer>(),
    overview: null as OverviewAnswer | null,
    /** Throw this instead of answering. */
    fail: null as Error | null,
    /** Answer this line verbatim (a malformed or hostile broker). */
    raw: null as string | null,
    /** Never answer. */
    hang: false,
    async transport(line: string): Promise<string> {
      b.lines.push(line);
      const parsed = parseControlRequest(line);
      if (!parsed.ok) throw new Error(`the gateway sent a bad line: ${parsed.error}`);
      b.requests.push(parsed.request);
      if (b.hang) return new Promise<string>(() => {});
      if (b.fail) throw b.fail;
      if (b.raw !== null) return b.raw;
      const r = parsed.request;
      switch (r.verb) {
        case 'sync': {
          const ack = r.ackEvents ?? 0;
          b.outbox = b.outbox.filter((e) => e.seq > ack);
          return encodeControlAnswer({ events: b.outbox.slice(0, 500), listening: r.workspaces.map((w) => ({ userId: w.userId, ok: true })) });
        }
        case 'user':
          return encodeControlAnswer(b.users.get(r.userId) ?? { usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0 });
        case 'overview':
          return b.overview ? encodeControlAnswer(b.overview) : encodeControlRefusal('no overview', 'failed');
        case 'hello':
          return encodeControlAnswer({ protocol: 1, version: '0.7.0', state: { on: true }, model: 'gemini-3.8-flash', day: '2026-10-11' });
      }
    },
    syncs(): Extract<ControlRequest, { verb: 'sync' }>[] {
      return b.requests.filter((r): r is Extract<ControlRequest, { verb: 'sync' }> => r.verb === 'sync');
    },
  };
  return b;
}

function event(seq: number, type: AiEvent['type'], userId: number | null, reason = 'r'): AiEvent {
  return { seq, at: '2026-10-11T09:00:00.000Z', type, userId, reason };
}

function overviewAnswer(over: Partial<OverviewAnswer> = {}): OverviewAnswer {
  return {
    state: { on: true },
    model: 'gemini-3.8-flash',
    day: '2026-10-11',
    totalBudgetMicroUsd: 15_000_000,
    usedMicroUsd: 3_100_000,
    reservedMicroUsd: 120_000,
    requests: 212,
    users: 4,
    chargedAsReserved: { requests: 3, microUsd: 390_000 },
    estimateBelowActual: 0,
    rows: [
      { userId: 1, usedMicroUsd: 420_000, requests: 12, listening: true },
      { userId: 2, usedMicroUsd: 70_000, requests: 2, listening: false },
    ],
    ...over,
  };
}

interface Setup {
  config: CloudConfig;
  broker: ReturnType<typeof fakeBroker>;
  acl: ReturnType<typeof testAcl>;
  users: ReturnType<typeof memoryUserStore>;
  audit: ReturnType<typeof memoryAudit>;
  logs: string[];
  clock: ReturnType<typeof manualClock>;
  running: { userId: number; seq: number; key: string }[];
  client: ReturnType<typeof createAiClient>;
}

function setup(o: { ai?: AiConfig | null; transport?: 'none'; timing?: AiClientOptions['timing']; noEndpoints?: boolean; paused?: boolean } = {}): Setup {
  const config = testConfig({ ai: o.ai === undefined ? aiConfig() : o.ai });
  const broker = fakeBroker();
  const acl = testAcl(config);
  const users = memoryUserStore([profile(1, 'alice', 7), profile(2, 'bob', 9), profile(3, 'eve', 11)]);
  const audit = memoryAudit();
  const logs: string[] = [];
  const clock = manualClock(DAY);
  const running = [
    { userId: 1, seq: 7, key: KEY_ALICE },
    { userId: 2, seq: 9, key: KEY_BOB },
  ];
  const client = createAiClient({
    config,
    transport: o.transport === 'none' ? null : (line) => broker.transport(line),
    users,
    acl,
    workspaces: o.noEndpoints ? {} : { runningEndpoints: () => running.map((r) => ({ ...r })) },
    audit,
    clock,
    log: (l) => logs.push(l),
    ...(o.timing ? { timing: o.timing } : {}),
    ...(o.paused ? { paused: true } : {}),
  });
  return { config, broker, acl, users, audit, logs, clock, running, client };
}

/** Advance the fake timers and the manual clock together. */
async function advance(s: Setup, ms: number): Promise<void> {
  s.clock.advance(ms);
  await vi.advanceTimersByTimeAsync(ms);
}

describe('aiStartOptionsFor (spec §13.17 Start options: the capability, the same for every user)', () => {
  it('is undefined without ai:', () => {
    expect(aiStartOptionsFor(null, DAY)).toBeUndefined();
    expect(aiStartOptionsFor(undefined, DAY)).toBeUndefined();
  });

  it("carries the model, thinking, the limits and today's price in USD per 1M tokens", () => {
    expect(aiStartOptionsFor(aiConfig(), DAY)).toEqual({
      model: 'gemini-3.8-flash',
      thinking: 'medium',
      contextTokens: 1_048_576,
      maxOutputTokens: 32_000,
      price: { input: 0.75, output: 3.75, cachedInput: 0.075 },
    });
    expect(aiStartOptionsFor(aiConfig({ thinking: 'high', maxOutputTokens: 8192, contextTokens: 65_536 }), DAY)).toMatchObject({ thinking: 'high', maxOutputTokens: 8192, contextTokens: 65_536 });
  });

  it('the old thinking field stays low, medium or high: a running older supervisor refuses another one', () => {
    const got = (['minimal', 'low', 'medium', 'high', 'xhigh'] as const).map((thinking) => aiStartOptionsFor(aiConfig({ thinking }), DAY)?.thinking);
    expect(got).toEqual(['low', 'low', 'medium', 'high', 'high']);
  });

  it("the price of the UTC day: 2026-12-31T23:59:59.999Z is 2026's, 2027-01-01T00:00:00.000Z 2027's", () => {
    expect(aiStartOptionsFor(aiConfig(), Date.parse('2026-12-31T23:59:59.999Z'))?.price).toEqual({ input: 0.75, output: 3.75, cachedInput: 0.075 });
    expect(aiStartOptionsFor(aiConfig(), Date.parse('2027-01-01T00:00:00.000Z'))?.price).toEqual({ input: 1.5, output: 7.5, cachedInput: 0.15 });
  });

  it('no price for the model that day → no price (the capability stays)', () => {
    expect(aiStartOptionsFor(aiConfig(), Date.parse('2026-08-01T00:00:00.000Z'))).toEqual({ model: 'gemini-3.8-flash', thinking: 'medium', contextTokens: 1_048_576, maxOutputTokens: 32_000 });
    expect(aiStartOptionsFor(aiConfig({ model: 'gemini-3-pro' }), DAY)).not.toHaveProperty('price');
    expect(aiStartOptionsFor(aiConfig({ prices: [] }), DAY)).not.toHaveProperty('price');
  });

  it('a price of 6 decimals comes out exactly', () => {
    const p: AiPrice = { model: 'gemini-3.8-flash', from: '2026-01-01', inputPico: 123_457, outputPico: 1_000_000_000, cachedInputPico: 1, audioInputPico: 123_457 };
    expect(aiStartOptionsFor(aiConfig({ prices: [p] }), DAY)?.price).toEqual({ input: 0.123457, output: 1000, cachedInput: 0.000001 });
  });
});

const price = (model: string, from: string, input: number, output: number, cached: number, write?: number): AiPrice => ({ model, from, inputPico: input * 1e6, outputPico: output * 1e6, cachedInputPico: cached * 1e6, audioInputPico: input * 1e6, ...(write === undefined ? {} : { cacheWritePico: write * 1e6 }) });
/** Helium and Carbon as cloud.yaml lists them, Helium first. */
const TWO_MODELS: Partial<AiConfig> = {
  model: 'gemini-helium',
  thinking: 'medium',
  models: [
    { model: 'gemini-helium', thinking: 'medium' },
    { model: 'gemini-4-carbon', thinking: 'medium', note: 'strongest reasoning' },
  ],
  prices: [
    price('gemini-4-carbon', '2026-12-01', 4, 20, 0.2),
    price('gemini-4-carbon', '2027-01-12', 4, 20, 0.2, 5),
    price('gemini-helium', '2026-12-18', 1.5, 7.5, 0.075),
    price('gemini-helium', '2027-01-12', 1.5, 7.5, 0.075, 1.875),
  ],
};
const BOTH_DAY = Date.parse('2026-12-30T10:00:00.000Z');
/** Carbon has a price then, Helium not yet. */
const CARBON_DAY = Date.parse('2026-12-10T10:00:00.000Z');
const WRITE_DAY = Date.parse('2027-01-12T00:00:00.000Z');

/** The supervisor's check of `ai` at release 3228b6f (before several models), copied: a running workspace still has it. */
function oldAsAiStartOptions(v: any): object | string {
  const within = (x: unknown, lo: number, hi: number) => typeof x === 'number' && Number.isSafeInteger(x) && x >= lo && x <= hi;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'ai';
  if (!/^(?=[a-z0-9.-]{1,64}$)gemini-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(v.model)) return 'ai.model';
  if (!['low', 'medium', 'high'].includes(v.thinking)) return 'ai.thinking';
  if (!within(v.contextTokens, 32_768, 2_097_152)) return 'ai.contextTokens';
  if (!within(v.maxOutputTokens, 1024, 65_536)) return 'ai.maxOutputTokens';
  const usd = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x > 0 && x <= 1000;
  if (v.price !== undefined && !(usd(v.price?.input) && usd(v.price?.output) && usd(v.price?.cachedInput))) return 'ai.price';
  return { model: v.model };
}

describe('aiStartOptionsFor with several models', () => {
  const helium = { input: 1.5, output: 7.5, cachedInput: 0.075 };
  const carbon = { input: 4, output: 20, cachedInput: 0.2 };

  it('the old fields describe the default; models has every offered one with its level, price and note', () => {
    expect(aiStartOptionsFor(aiConfig(TWO_MODELS), BOTH_DAY)).toEqual({
      model: 'gemini-helium',
      thinking: 'medium',
      contextTokens: 1_048_576,
      maxOutputTokens: 32_000,
      price: helium,
      models: [
        { model: 'gemini-helium', thinking: 'medium', price: helium },
        { model: 'gemini-4-carbon', thinking: 'medium', price: carbon, note: 'strongest reasoning' },
      ],
    });
  });

  it('the input price is what the meter charges: with a cache-write price, that one', () => {
    const o = aiStartOptionsFor(aiConfig(TWO_MODELS), WRITE_DAY)!;
    expect(o.price).toEqual({ ...helium, input: 1.875 });
    expect(o.models!.map((m) => m.price!.input)).toEqual([1.875, 5]);
  });

  it('a model without a price that day is left out and the next one is the default; none → the first, without price and models', () => {
    const o = aiStartOptionsFor(aiConfig(TWO_MODELS), CARBON_DAY)!;
    expect(o).toMatchObject({ model: 'gemini-4-carbon', price: carbon });
    expect(o.models!.map((m) => m.model)).toEqual(['gemini-4-carbon']);
    expect(aiStartOptionsFor(aiConfig(TWO_MODELS), DAY)).toEqual({ model: 'gemini-helium', thinking: 'medium', contextTokens: 1_048_576, maxOutputTokens: 32_000 });
  });

  it('a supervisor of the release before and the current one both take them, whatever the level', () => {
    for (const thinking of ['minimal', 'low', 'medium', 'high', 'xhigh'] as const) {
      const models = TWO_MODELS.models!.map((m) => ({ ...m, thinking }));
      const o = aiStartOptionsFor(aiConfig({ ...TWO_MODELS, thinking, models }), WRITE_DAY)!;
      expect(o.models!.map((m) => m.thinking)).toEqual([thinking, thinking]);
      expect(oldAsAiStartOptions(o)).toEqual({ model: 'gemini-helium' });
      const now = asStartOptions(
        {
          hosted: { publicUrl: 'https://h.example/alice/p', basePath: '/alice/p', storageScope: 'alice.p', login: 'alice', project: 'p', dashboardUrl: 'https://h.example/', signInUrl: 'https://h.example/', version: '1' },
          previewBaseUrl: 'https://p.example/',
          publicOrigin: 'https://h.example',
          maxAttachmentMb: 50,
          codexSandbox: 'none',
          ai: o,
        },
        'p',
      );
      expect(now.ok ? now.value.ai : now.error).toEqual(o);
    }
  });
});

describe('aiAuditEntryOf (spec §13.17 Audit and the journal: actor / target / result / reason)', () => {
  it.each([
    ['ai-budget-used-up', 1, 'alice', { actor: { id: 1, login: 'alice' }, target: 'alice', result: 'ok' }],
    ['ai-budget-used-up', null, null, { actor: null, target: 'everyone', result: 'ok' }],
    ['ai-usage', 1, 'alice', { actor: { id: 1, login: 'alice' }, target: 'alice', result: 'ok' }],
    ['ai-refused', 1, 'alice', { actor: { id: 1, login: 'alice' }, target: 'alice', result: 'refused' }],
    ['ai-upstream-failed', null, null, { actor: null, target: 'google', result: 'failed' }],
    ['ai-usage-reset', null, null, { actor: null, target: 'everyone', result: 'ok' }],
  ] as const)('%s for user %s', (type, userId, login, want) => {
    expect(aiAuditEntryOf(event(4, type, userId, 'the reason'), login)).toEqual({ event: type, ...want, reason: 'the reason' });
  });

  it('every event type of the protocol has its mapping (the result is never guessed)', () => {
    for (const t of AI_EVENT_TYPES) expect(['ok', 'refused', 'failed']).toContain(aiAuditEntryOf(event(1, t, null), null).result);
  });

  it('a user the gateway does not know is named by id', () => {
    expect(aiAuditEntryOf(event(1, 'ai-usage', 77), null)).toMatchObject({ actor: { id: 77, login: 'user 77' }, target: 'user 77' });
  });
});

describe("createAiClient — the sync (spec §13.17 The gateway's side)", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
  afterEach(() => vi.useRealTimers());

  it('one entry per running workspace: the derived key, never the workspace key; the budget of aiBudgetFor; the login', async () => {
    const s = setup();
    s.acl.own.set(2, s.acl.allowed({ aiDailyMicroUsd: 7_500_000 }));
    s.client.requestSync();
    await advance(s, 200);
    expect(s.broker.syncs()).toHaveLength(1);
    const line = s.broker.lines.find((l) => l.includes('"sync"'))!;
    expect(line).not.toContain(KEY_ALICE);
    expect(line).not.toContain(KEY_BOB);
    expect(s.broker.syncs()[0]).toEqual({
      verb: 'sync',
      workspaces: [
        { userId: 1, login: 'alice', seq: 7, aiKey: aiKeyOf(KEY_ALICE), budgetMicroUsd: 5_000_000 },
        { userId: 2, login: 'bob', seq: 9, aiKey: aiKeyOf(KEY_BOB), budgetMicroUsd: 7_500_000 },
      ],
    });
    s.client.close();
  });

  it('a user the ACL denies or turns off is listed with budget 0; an unknown profile is left out (logged)', async () => {
    const s = setup();
    s.acl.own.set(1, { allowed: false, code: 'cloud-acl-denied', reason: 'not in the ACL' });
    s.acl.own.set(2, s.acl.allowed({ aiDailyMicroUsd: 0 }));
    s.running.push({ userId: 99, seq: 40, key: 'k'.repeat(40) });
    s.client.requestSync();
    await advance(s, 200);
    expect(s.broker.syncs()[0].workspaces.map((w) => [w.userId, w.budgetMicroUsd])).toEqual([
      [1, 0],
      [2, 0],
    ]);
    expect(s.logs.some((l) => /user 99/.test(l))).toBe(true);
    s.client.close();
  });

  it('access: acl — only entries with ai_daily_usd above 0 or default get a budget', async () => {
    const s = setup({ ai: aiConfig({ access: 'acl' }) });
    s.acl.own.set(2, s.acl.allowed({ aiDailyMicroUsd: 'default' }));
    s.client.requestSync();
    await advance(s, 200);
    expect(s.broker.syncs()[0].workspaces.map((w) => [w.userId, w.budgetMicroUsd])).toEqual([
      [1, 0],
      [2, 5_000_000],
    ]);
    s.client.close();
  });

  it('a manager without runningEndpoints syncs the empty state (the broker closes every listener)', async () => {
    const s = setup({ noEndpoints: true });
    s.client.requestSync();
    await advance(s, 200);
    expect(s.broker.syncs()[0].workspaces).toEqual([]);
    s.client.close();
  });

  it('requestSync debounces: three calls in 200 ms → one sync, then one sync every 30 s', async () => {
    const s = setup();
    s.client.requestSync();
    await advance(s, 50);
    s.client.requestSync();
    await advance(s, 100);
    s.client.requestSync();
    await advance(s, 49);
    expect(s.broker.syncs()).toHaveLength(0);
    await advance(s, 1);
    expect(s.broker.syncs()).toHaveLength(1);
    await advance(s, 29_000);
    expect(s.broker.syncs()).toHaveLength(1);
    await advance(s, 1_000);
    expect(s.broker.syncs()).toHaveLength(2);
    await advance(s, 30_000);
    expect(s.broker.syncs()).toHaveLength(3);
    s.client.close();
  });

  it('made paused (the gateway until its start re-attached every workspace): requestSync, the 30 s timer and ACL changes only remember; resume() sends one sync', async () => {
    const s = setup({ paused: true });
    s.client.requestSync();
    s.acl.change();
    await advance(s, 61_000);
    expect(s.broker.syncs()).toHaveLength(0);
    s.client.resume!();
    await advance(s, 200);
    expect(s.broker.syncs()).toHaveLength(1);
    // running from now on: a second resume changes nothing, the timer syncs again
    s.client.resume!();
    await advance(s, 30_000);
    expect(s.broker.syncs()).toHaveLength(2);
    s.client.close();
  });

  it('two running endpoints with the same workspace number (a stale manager entry): listed once, so the broker takes the sync', async () => {
    const s = setup();
    s.running.push({ userId: 3, seq: 9, key: 'k'.repeat(40) });
    s.client.requestSync();
    await advance(s, 200);
    // the fake broker parses every line with parseControlRequest (a seq twice is refused there)
    expect(s.broker.syncs()).toHaveLength(1);
    expect(s.broker.syncs()[0].workspaces.map((w) => [w.userId, w.seq])).toEqual([
      [1, 7],
      [2, 9],
    ]);
    expect(s.logs.filter((l) => /does not answer|refused|malformed/.test(l))).toEqual([]);
    s.client.close();
  });

  it('a request during a sync in flight runs once more after it (never two at once)', async () => {
    const s = setup();
    let release = () => {};
    const inner = s.broker.transport.bind(s.broker);
    let inFlight = 0;
    let most = 0;
    s.broker.transport = async (line: string) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise<void>((r) => (release = r));
      inFlight--;
      return inner(line);
    };
    s.client.requestSync();
    await advance(s, 200);
    s.client.requestSync();
    s.client.requestSync();
    await advance(s, 1_000);
    expect(s.broker.lines).toHaveLength(0);
    release();
    await advance(s, 0);
    await advance(s, 200);
    release();
    await advance(s, 0);
    expect(most).toBe(1);
    expect(s.broker.syncs()).toHaveLength(2);
    s.client.close();
  });

  it('never rejects: a failing broker is logged once and retried with backoff 2 s → 30 s; an answer again is logged and resets it', async () => {
    const s = setup();
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on('unhandledRejection', onRejection);
    try {
      s.broker.fail = new Error('connect ENOENT /run/halugraph-ai/control.sock');
      expect(() => s.client.requestSync()).not.toThrow();
      await advance(s, 200);
      const times: number[] = [];
      let seen = s.broker.lines.length;
      for (let t = 0; t < 100_000; t += 100) {
        await advance(s, 100);
        if (s.broker.lines.length > seen) {
          times.push(t + 100);
          seen = s.broker.lines.length;
        }
      }
      // 2, 4, 8, 16, 30, 30 … seconds apart
      const gaps = times.map((t, i) => t - (i === 0 ? 0 : times[i - 1]));
      expect(gaps.slice(0, 6)).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
      // requests during the backoff wait for it
      const before = s.broker.lines.length;
      s.client.requestSync();
      await advance(s, 1_000);
      expect(s.broker.lines.length).toBe(before);
      expect(s.logs.filter((l) => /does not answer/.test(l))).toHaveLength(1);
      expect(s.logs.join('\n')).toContain('ENOENT');
      s.broker.fail = null;
      await advance(s, 30_000);
      expect(s.logs.filter((l) => /answers again/.test(l))).toHaveLength(1);
      // back to the 30 s period
      const n = s.broker.syncs().length;
      await advance(s, 30_000);
      expect(s.broker.syncs().length).toBe(n + 1);
      // the next failure is logged again (once)
      s.broker.fail = new Error('ECONNREFUSED');
      await advance(s, 30_000);
      await advance(s, 2_000);
      expect(s.logs.filter((l) => /does not answer/.test(l))).toHaveLength(2);
    } finally {
      s.client.close();
      await vi.advanceTimersByTimeAsync(0);
      process.off('unhandledRejection', onRejection);
    }
    expect(rejections).toEqual([]);
  });

  it("a broker's refusal (busy) is a failure kind of its own, logged once", async () => {
    const s = setup();
    s.broker.raw = encodeControlRefusal('the broker is stopping', 'busy');
    s.client.requestSync();
    await advance(s, 200);
    await advance(s, 2_000);
    await advance(s, 4_000);
    expect(s.logs.filter((l) => /refused/.test(l) && /stopping/.test(l))).toHaveLength(1);
    s.client.close();
  });

  it('an ACL change triggers a sync; close() unsubscribes', async () => {
    const s = setup();
    s.acl.change();
    await advance(s, 200);
    expect(s.broker.syncs()).toHaveLength(1);
    s.client.close();
    expect(s.acl.listeners.size).toBe(0);
  });

  it('close() stops every timer and sends nothing more; requestSync after it does nothing', async () => {
    const s = setup();
    s.client.requestSync();
    await advance(s, 200);
    const n = s.broker.lines.length;
    s.client.close();
    s.client.requestSync();
    await advance(s, 120_000);
    expect(s.broker.lines.length).toBe(n);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('createAiClient — events → the audit log (spec §13.17 Audit and the journal)', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
  afterEach(() => vi.useRealTimers());

  it("are written with spec §13.17's actor, target, result and reason, in order, and acked with the next sync", async () => {
    const s = setup();
    s.broker.outbox.push(event(1, 'ai-budget-used-up', 1, 'user: $5.00 on 2026-10-11'), event(2, 'ai-upstream-failed', null, '429 RESOURCE_EXHAUSTED'), event(3, 'ai-refused', 2, 'key'));
    s.client.requestSync();
    await advance(s, 200);
    expect(s.audit.entries).toEqual([
      { event: 'ai-budget-used-up', actor: { id: 1, login: 'alice' }, target: 'alice', result: 'ok', reason: 'user: $5.00 on 2026-10-11' },
      { event: 'ai-upstream-failed', actor: null, target: 'google', result: 'failed', reason: '429 RESOURCE_EXHAUSTED' },
      { event: 'ai-refused', actor: { id: 2, login: 'bob' }, target: 'bob', result: 'refused', reason: 'key' },
    ]);
    await advance(s, 30_000);
    expect(s.broker.syncs()[1].ackEvents).toBe(3);
    // nothing written twice
    await advance(s, 30_000);
    expect(s.audit.entries).toHaveLength(3);
    s.client.close();
  });

  it('an answer that repeats an event already written and acked (the broker is less trusted) writes it no second time', async () => {
    const s = setup();
    s.broker.outbox.push(event(1, 'ai-refused', 1, 'key'), event(2, 'ai-refused', 1, 'model'), event(3, 'ai-refused', 2, 'key'));
    s.client.requestSync();
    await advance(s, 200);
    expect(s.audit.entries).toHaveLength(3);
    // the next answer repeats event 2 and brings event 4
    s.broker.raw = encodeControlAnswer({ events: [event(2, 'ai-refused', 1, 'model'), event(4, 'ai-usage', 2, 'day')], listening: [] });
    await advance(s, 30_000);
    expect(s.broker.syncs()[1].ackEvents).toBe(3);
    expect(s.audit.entries.map((e) => [e.event, e.reason])).toEqual([
      ['ai-refused', 'key'],
      ['ai-refused', 'model'],
      ['ai-refused', 'key'],
      ['ai-usage', 'day'],
    ]);
    s.broker.raw = null;
    await advance(s, 30_000);
    expect(s.broker.syncs()[2].ackEvents).toBe(4);
    s.client.close();
  });

  it('a full page of events (500) asks for the next page at once', async () => {
    const s = setup();
    for (let i = 1; i <= 650; i++) s.broker.outbox.push(event(i, 'ai-usage', 1, `day ${i}`));
    s.client.requestSync();
    await advance(s, 200);
    expect(s.audit.entries).toHaveLength(500);
    await advance(s, 200);
    expect(s.audit.entries).toHaveLength(650);
    expect(s.broker.syncs()[1].ackEvents).toBe(500);
    s.client.close();
  });

  it('a failed audit write goes to the journal (with the event) and is still acked — it never blocks halugraph AI', async () => {
    const s = setup();
    s.audit.fail = true;
    s.broker.outbox.push(event(1, 'ai-usage', 1, '2026-10-10: 3 requests, $0.12'));
    s.client.requestSync();
    await advance(s, 200);
    expect(s.logs.some((l) => /ai-usage/.test(l) && /alice/.test(l) && /2026-10-10: 3 requests/.test(l))).toBe(true);
    await advance(s, 30_000);
    expect(s.broker.syncs()[1].ackEvents).toBe(1);
    s.client.close();
  });

  it('at least once: a gateway that stops between the write and the ack writes the line once more after its restart, then never again', async () => {
    const first = setup();
    first.broker.outbox.push(event(1, 'ai-usage', 1, 'once'));
    first.client.requestSync();
    await advance(first, 200);
    first.client.close();
    expect(first.audit.entries.map((e) => e.reason)).toEqual(['once']);
    // the restarted gateway (a new client, the same broker and audit log)
    const second = createAiClient({
      config: first.config,
      transport: (l) => first.broker.transport(l),
      users: first.users,
      acl: first.acl,
      workspaces: { runningEndpoints: () => first.running },
      audit: first.audit,
      clock: first.clock,
      log: () => {},
    });
    second.requestSync();
    await advance(first, 200);
    await advance(first, 30_000);
    await advance(first, 30_000);
    expect(first.audit.entries.map((e) => e.reason)).toEqual(['once', 'once']);
    second.close();
  });

  it('events that arrive after close() are neither written nor acked', async () => {
    const s = setup();
    let release = () => {};
    const inner = s.broker.transport.bind(s.broker);
    s.broker.outbox.push(event(1, 'ai-usage', 1, 'late'));
    s.broker.transport = async (line: string) => {
      await new Promise<void>((r) => (release = r));
      return inner(line);
    };
    s.client.requestSync();
    await advance(s, 200);
    s.client.close();
    release();
    await advance(s, 0);
    expect(s.audit.entries).toEqual([]);
  });
});

describe('createAiClient — a malformed answer is dropped and logged, nothing written (the broker is less trusted)', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
  afterEach(() => vi.useRealTimers());

  const good = { seq: 1, at: '2026-10-11T09:00:00.000Z', type: 'ai-usage', userId: 1, reason: 'r' };
  it.each([
    ['an unknown event type', { ...good, type: 'ai-anything' }],
    ['a 600-character text', { ...good, reason: 'x'.repeat(600) }],
    ['a negative number', { ...good, seq: -1 }],
    ['a control character', { ...good, reason: 'a\u0007b' }],
    ['a user id that is a string', { ...good, userId: '1' }],
  ])('%s', async (_what, bad) => {
    const s = setup();
    s.broker.raw = JSON.stringify({ ok: true, events: [good, bad], listening: [] });
    s.client.requestSync();
    await advance(s, 200);
    expect(s.audit.entries).toEqual([]);
    expect(s.logs.filter((l) => /malformed/.test(l))).toHaveLength(1);
    // not acked: a later good answer acks only what it wrote
    s.broker.raw = null;
    s.broker.outbox.push(event(1, 'ai-usage', 1, 'r'));
    await advance(s, 2_000);
    expect(s.audit.entries).toHaveLength(1);
    expect(s.broker.syncs().every((r) => r.ackEvents === undefined)).toBe(true);
    s.client.close();
  });

  it('a line that is not JSON, or bigger than 4 MiB', async () => {
    for (const raw of ['not json', JSON.stringify({ ok: true, events: [], listening: [], pad: 'x'.repeat(4 * MIB) })]) {
      const s = setup();
      s.broker.raw = raw;
      s.client.requestSync();
      await advance(s, 200);
      expect(s.logs.filter((l) => /malformed/.test(l))).toHaveLength(1);
      expect(s.logs.join('\n').length).toBeLessThan(2_000);
      s.client.close();
    }
  });
});

describe("createAiClient — /me's ai (spec §13.17 The gateway's side, Dashboard and admin)", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
  afterEach(() => vi.useRealTimers());

  const alice = profile(1, 'alice', 7);

  it('undefined without ai:, or with a budget of 0 (no call to the broker)', async () => {
    const off = setup({ ai: null });
    expect(await off.client.infoFor(alice, off.acl.decide(alice))).toBeUndefined();
    const s = setup({ ai: aiConfig({ dailyBudgetMicroUsd: 0 }) });
    expect(await s.client.infoFor(alice, s.acl.decide(alice))).toBeUndefined();
    const t = setup();
    expect(await t.client.infoFor(alice, t.acl.allowed({ aiDailyMicroUsd: 0 }))).toBeUndefined();
    expect(await t.client.infoFor(alice, { allowed: false, code: 'cloud-acl-denied', reason: 'x' })).toBeUndefined();
    expect([...off.broker.lines, ...s.broker.lines, ...t.broker.lines]).toEqual([]);
    off.client.close();
    s.client.close();
    t.client.close();
  });

  it("today's numbers, the user's budget, the next 00:00 UTC; the problem and the last error as the broker says", async () => {
    const s = setup();
    s.broker.users.set(1, {
      usedMicroUsd: 4_880_000,
      reservedMicroUsd: 120_000,
      requests: 40,
      problem: { code: 'budget-user', text: 'Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.' },
      lastError: { code: 'budget-request', text: 'This step needs more.', at: '2026-10-11T09:59:00.000Z' },
    });
    const info = await s.client.infoFor(alice, s.acl.allowed({ aiDailyMicroUsd: 7_000_000 }));
    expect(info).toEqual({
      model: 'gemini-3.8-flash',
      usedMicroUsd: 4_880_000,
      budgetMicroUsd: 7_000_000,
      resetsAt: '2026-10-12T00:00:00.000Z',
      problem: { code: 'budget-user', text: 'Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.' },
      lastError: { code: 'budget-request', text: 'This step needs more.', at: '2026-10-11T09:59:00.000Z' },
    });
    expect(s.broker.requests).toEqual([{ verb: 'user', userId: 1, budgetMicroUsd: 7_000_000 }]);
    s.client.close();
  });

  it('cached 5 s per user and budget; another user asks on its own', async () => {
    const s = setup();
    await s.client.infoFor(alice, s.acl.decide(alice));
    await advance(s, 4_999);
    await s.client.infoFor(alice, s.acl.decide(alice));
    expect(s.broker.requests).toHaveLength(1);
    await s.client.infoFor(profile(2, 'bob', 9), s.acl.decide(profile(2, 'bob', 9)));
    expect(s.broker.requests).toHaveLength(2);
    // a new budget is a new question
    await s.client.infoFor(alice, s.acl.allowed({ aiDailyMicroUsd: 1_000_000 }));
    expect(s.broker.requests).toHaveLength(3);
    await advance(s, 1);
    await s.client.infoFor(alice, s.acl.decide(alice));
    expect(s.broker.requests).toHaveLength(4);
    s.client.close();
  });

  it('a broker that does not answer within 1 s → problem off (AI_OFF_TEXT), the numbers 0; never rejects', async () => {
    const s = setup();
    s.broker.hang = true;
    const pending = s.client.infoFor(alice, s.acl.decide(alice));
    await advance(s, 1_000);
    await expect(pending).resolves.toEqual({ model: 'gemini-3.8-flash', usedMicroUsd: 0, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z', problem: { code: 'off', text: AI_OFF_TEXT } });
    s.client.close();
  });

  it('several models: the offered ones, how much faster each uses the budget, and what the broker says is blocked', async () => {
    const s = setup({ ai: aiConfig(TWO_MODELS) });
    s.clock.advance(BOTH_DAY - DAY);
    s.broker.users.set(1, { usedMicroUsd: 4_600_000, reservedMicroUsd: 0, requests: 9, blocked: [{ model: 'gemini-4-carbon', by: 'user' }, { model: 'gemini-9', by: 'total' }] });
    const info = await s.client.infoFor(alice, s.acl.decide(alice));
    expect(info).toMatchObject({ model: 'gemini-helium', usedMicroUsd: 4_600_000 });
    expect(info!.models).toEqual([
      { model: 'gemini-helium', thinking: 'medium', costFactor: 1 },
      { model: 'gemini-4-carbon', thinking: 'medium', note: 'strongest reasoning', costFactor: 2.7, blocked: 'user' },
    ]);
    expect(cloudAiInfoOf(info)).toEqual(info);
    // an older broker says nothing about models: none is blocked; a silent one: the list stays, too
    await advance(s, 5_000);
    s.broker.users.delete(1);
    expect((await s.client.infoFor(alice, s.acl.decide(alice)))!.models!.some((m) => m.blocked)).toBe(false);
    await advance(s, 5_000);
    s.broker.fail = new Error('EACCES');
    const off = await s.client.infoFor(alice, s.acl.decide(alice));
    expect(off).toMatchObject({ model: 'gemini-helium', problem: { code: 'off' } });
    expect(off!.models!.map((m) => m.model)).toEqual(['gemini-helium', 'gemini-4-carbon']);
    s.client.close();
  });

  it('several models: one without a price that day is not listed and not the default; none offered → no list', async () => {
    const s = setup({ ai: aiConfig(TWO_MODELS) });
    expect(await s.client.infoFor(alice, s.acl.decide(alice))).toEqual({ model: 'gemini-helium', usedMicroUsd: 0, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' });
    s.clock.advance(CARBON_DAY - DAY);
    expect(await s.client.infoFor(alice, s.acl.decide(alice))).toMatchObject({ model: 'gemini-4-carbon', models: [{ model: 'gemini-4-carbon', costFactor: 1 }] });
    s.client.close();
  });

  const LOCAL = { model: 'test-35b', name: 'Test 35B', contextTokens: 524_288 };
  const named = { model: 'local-test-35b', name: 'Test 35B' };

  it('the local model: its last known state and its own last error, whatever Gemini\'s problem is; nobody without halugraph AI gets it', async () => {
    const s = setup({ ai: aiConfig({ local: LOCAL }) });
    const lastError = { code: 'off' as const, text: 'x', at: '2026-10-11T09:00:00.000Z' };
    const problem = { code: 'budget-user' as const, text: 'used up' };
    s.broker.users.set(1, { usedMicroUsd: 5_000_000, reservedMicroUsd: 0, requests: 9, problem, local: { state: 'ready', lastError } });
    const info = await s.client.infoFor(alice, s.acl.decide(alice));
    expect(info).toEqual({ model: 'gemini-3.8-flash', usedMicroUsd: 5_000_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z', problem, local: { ...named, state: 'ready', lastError } });
    expect(cloudAiInfoOf(info)).toEqual(info);
    expect(await s.client.infoFor(alice, s.acl.allowed({ aiDailyMicroUsd: 0 }))).toBeUndefined();
    // a broker from before the local model says nothing about it; one that does not answer neither
    await advance(s, 5_000);
    s.broker.users.delete(1);
    expect((await s.client.infoFor(alice, s.acl.decide(alice)))!.local).toEqual({ ...named, state: 'off' });
    await advance(s, 5_000);
    s.broker.fail = new Error('EACCES');
    expect(await s.client.infoFor(alice, s.acl.decide(alice))).toMatchObject({ problem: { code: 'off' }, local: { ...named, state: 'off' } });
    s.client.close();
  });

  it('without ai.local nothing about it, whatever the broker says', async () => {
    const s = setup();
    s.broker.users.set(1, { usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0, local: { state: 'ready' } });
    expect(await s.client.infoFor(alice, s.acl.decide(alice))).not.toHaveProperty('local');
    expect(aiStartOptionsFor(aiConfig(), DAY)).not.toHaveProperty('local');
    s.client.close();
  });

  it('start options with a local model: a field of its own, also on a day without any price', () => {
    const local = { ...named, contextTokens: 524_288, maxOutputTokens: 32_000 };
    expect(aiStartOptionsFor(aiConfig({ local: LOCAL }), DAY)).toEqual({ ...aiStartOptionsFor(aiConfig(), DAY), local });
    expect(aiStartOptionsFor(aiConfig({ ...TWO_MODELS, local: LOCAL }), BOTH_DAY)).toEqual({ ...aiStartOptionsFor(aiConfig(TWO_MODELS), BOTH_DAY), local });
    expect(aiStartOptionsFor(aiConfig({ prices: [], local: LOCAL }), DAY)?.local).toEqual(local);
  });

  it('a refusal, a malformed answer or a thrown transport → problem off', async () => {
    for (const make of [
      (s: Setup) => (s.broker.raw = encodeControlRefusal('stopping', 'busy')),
      (s: Setup) => (s.broker.raw = JSON.stringify({ ok: true, usedMicroUsd: -5, reservedMicroUsd: 0, requests: 0 })),
      (s: Setup) => (s.broker.fail = new Error('EACCES')),
    ]) {
      const s = setup();
      make(s);
      expect((await s.client.infoFor(alice, s.acl.decide(alice)))?.problem).toEqual({ code: 'off', text: AI_OFF_TEXT });
      s.client.close();
    }
  });

  it('no broker at all (the process backend outside dev and tests) → problem off', async () => {
    const s = setup({ transport: 'none' });
    expect((await s.client.infoFor(alice, s.acl.decide(alice)))?.problem).toEqual({ code: 'off', text: AI_OFF_TEXT });
    s.client.close();
  });
});

describe('createAiClient — the admin page (spec §13.17 Dashboard and admin)', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
  afterEach(() => vi.useRealTimers());

  it("the card: the broker's state and today's totals", async () => {
    const s = setup();
    s.broker.overview = overviewAnswer({ upstreamProblem: { at: '2026-10-11T08:00:00.000Z', text: 'Google answered with a redirect' } });
    expect(await s.client.adminOverview()).toEqual({
      service: 'running',
      on: true,
      model: 'gemini-3.8-flash',
      day: '2026-10-11',
      usedMicroUsd: 3_100_000,
      budgetMicroUsd: 15_000_000,
      requests: 212,
      users: 4,
      chargedAsReserved: { requests: 3, microUsd: 390_000 },
      estimateBelowActual: 0,
      upstreamProblem: { at: '2026-10-11T08:00:00.000Z', text: 'Google answered with a redirect' },
    });
    s.broker.overview = overviewAnswer({ state: { on: false, reason: 'no price for gemini-3.8-flash on 2026-10-11' } });
    await advance(s, 5_000);
    expect(await s.client.adminOverview()).toMatchObject({ service: 'running', on: false, reason: 'no price for gemini-3.8-flash on 2026-10-11' });
    s.client.close();
  });

  it('several models: the use per model as the broker counts it; the default of the day when it does not answer', async () => {
    const s = setup({ ai: aiConfig(TWO_MODELS) });
    s.clock.advance(CARBON_DAY - DAY);
    s.broker.overview = overviewAnswer({ model: 'gemini-helium', models: [{ model: 'gemini-helium', thinking: 'xhigh', microUsd: 1_200_000, requests: 14 }] });
    expect(await s.client.adminOverview()).toMatchObject({ model: 'gemini-helium', models: [{ model: 'gemini-helium', thinking: 'xhigh', usedMicroUsd: 1_200_000, requests: 14 }] });
    await advance(s, 5_000);
    s.broker.fail = new Error('EACCES');
    const off = await s.client.adminOverview();
    expect(off).toMatchObject({ service: 'unreachable', model: 'gemini-4-carbon' });
    expect(off).not.toHaveProperty('models');
    s.client.close();
  });

  it('a broker that does not answer → unreachable, off, the reason, the numbers 0', async () => {
    const s = setup();
    s.broker.hang = true;
    const pending = s.client.adminOverview();
    await advance(s, 2_000);
    expect(await pending).toEqual({
      service: 'unreachable',
      on: false,
      reason: AI_UNREACHABLE_REASON,
      model: 'gemini-3.8-flash',
      day: '2026-10-11',
      usedMicroUsd: 0,
      budgetMicroUsd: 15_000_000,
      requests: 0,
      users: 0,
      chargedAsReserved: { requests: 0, microUsd: 0 },
      estimateBelowActual: 0,
    });
    expect(AI_UNREACHABLE_REASON).toBe('the halugraph AI service does not answer');
    s.client.close();
  });

  it('no broker (the process backend outside dev and tests) → unreachable with its reason; without ai: → undefined', async () => {
    const s = setup({ transport: 'none' });
    expect(await s.client.adminOverview()).toMatchObject({ service: 'unreachable', on: false, reason: AI_NO_BROKER_TEXT });
    expect(AI_NO_BROKER_TEXT).toBe('halugraph AI runs only in halugraph-cloud dev and tests with the process backend');
    s.client.close();
    const off = setup({ ai: null });
    expect(await off.client.adminOverview()).toBeUndefined();
    expect(await off.client.adminRow(1, off.acl.decide(profile(1, 'alice')))).toBeUndefined();
    off.client.close();
  });

  it("the rows: today's use from one overview (cached), the user's budget, listening only while the workspace runs", async () => {
    const s = setup();
    s.broker.overview = overviewAnswer();
    s.running.splice(1); // only alice runs
    await s.client.adminOverview();
    expect(await s.client.adminRow(1, s.acl.decide(profile(1, 'alice')))).toEqual({ usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, requests: 12, listening: true });
    expect(await s.client.adminRow(2, s.acl.decide(profile(2, 'bob')))).toEqual({ usedMicroUsd: 70_000, budgetMicroUsd: 5_000_000, requests: 2 });
    // a user without use who has a budget
    expect(await s.client.adminRow(3, s.acl.decide(profile(3, 'eve')))).toEqual({ usedMicroUsd: 0, budgetMicroUsd: 5_000_000, requests: 0 });
    // budget 0 and no use: no row; budget 0 with use: the row
    expect(await s.client.adminRow(3, s.acl.allowed({ aiDailyMicroUsd: 0 }))).toBeUndefined();
    expect(await s.client.adminRow(2, { allowed: false, code: 'cloud-acl-denied', reason: 'x' })).toEqual({ usedMicroUsd: 70_000, budgetMicroUsd: 0, requests: 2 });
    expect(s.broker.requests.filter((r) => r.verb === 'overview')).toHaveLength(1);
    s.client.close();
  });

  it('rows without an overview yet ask for one (once for many rows); unreachable → zeros', async () => {
    const s = setup();
    s.broker.overview = overviewAnswer();
    const rows = await Promise.all([1, 2, 3].map((id) => s.client.adminRow(id, s.acl.decide(profile(id, 'x')))));
    expect(rows.map((r) => r?.usedMicroUsd)).toEqual([420_000, 70_000, 0]);
    expect(s.broker.requests.filter((r) => r.verb === 'overview')).toHaveLength(1);
    const t = setup();
    t.broker.fail = new Error('ENOENT');
    expect(await t.client.adminRow(1, t.acl.decide(profile(1, 'alice')))).toEqual({ usedMicroUsd: 0, budgetMicroUsd: 5_000_000, requests: 0, listening: false });
    s.client.close();
    t.client.close();
  });
});

describe('createAiClient — startOptions (spec §13.17 Start options: the same for every user)', () => {
  it("the capability from cloud.yaml with today's price on the client's clock; undefined without ai:", () => {
    const s = setup();
    expect(s.client.startOptions()).toEqual(aiStartOptionsFor(aiConfig(), DAY));
    s.clock.set(Date.parse('2027-01-01T00:00:00.000Z'));
    expect(s.client.startOptions()?.price).toEqual({ input: 1.5, output: 7.5, cachedInput: 0.15 });
    s.client.close();
    const off = setup({ ai: null });
    expect(off.client.startOptions()).toBeUndefined();
    off.client.close();
  });
});

const linuxOnly = process.platform === 'win32';

describe.skipIf(linuxOnly)('socketTransport (one request per connection) — cloud mode is Linux-only (spec §13)', () => {
  let dir: string;
  const servers: net.Server[] = [];
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ai ctl ü-'));
  });
  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
    await fsp.rm(dir, { recursive: true, force: true });
  });

  async function serve(onLine: (line: string, sock: net.Socket) => void): Promise<string> {
    const p = path.join(dir, 'control.sock');
    const server = net.createServer((sock) => {
      let buf = '';
      sock.on('data', (c) => {
        buf += c.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) onLine(buf.slice(0, nl), sock);
      });
      sock.on('error', () => {});
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(p, () => r()));
    return p;
  }

  it('writes one line, reads one line, and the broker closes', async () => {
    const seen: string[] = [];
    const p = await serve((line, sock) => {
      seen.push(line);
      sock.end('{"ok":true,"x":1}\n');
    });
    await expect(socketTransport(p)('{"verb":"hello"}')).resolves.toBe('{"ok":true,"x":1}');
    expect(seen).toEqual(['{"verb":"hello"}']);
  });

  it('an answer split across writes is joined; bytes after the line are ignored', async () => {
    const p = await serve((_line, sock) => {
      sock.write('{"ok":tr');
      setTimeout(() => sock.end('ue}\nrest'), 20);
    });
    await expect(socketTransport(p)('{"verb":"hello"}')).resolves.toBe('{"ok":true}');
  });

  it('no socket, a broker that says nothing in time, an answer without its line end, an answer over 4 MiB → rejected', async () => {
    await expect(socketTransport(path.join(dir, 'none.sock'))('{}')).rejects.toThrow(/ENOENT|connect/);
    const silent = await serve(() => {});
    await expect(socketTransport(silent, 200)('{}')).rejects.toThrow(/did not answer/);
    await fsp.rm(silent);
    const cut = await serve((_l, sock) => sock.end('{"ok":true}'));
    await expect(socketTransport(cut)('{}')).rejects.toThrow(/ended|line/);
    await fsp.rm(cut);
    const huge = await serve((_l, sock) => {
      const chunk = 'x'.repeat(MIB);
      for (let i = 0; i < 5; i++) sock.write(chunk);
      sock.end('\n');
    });
    await expect(socketTransport(huge)('{}')).rejects.toThrow(/4 MiB/);
  });
});

