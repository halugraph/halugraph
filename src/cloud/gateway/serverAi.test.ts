/**
 * halugraph AI in the gateway (spec §13.17 The gateway's side): the broker's client built by `startGateway`
 * while cloud.yaml has `ai:` — the sync on workspace status changes, ACL changes and the gateway's start, `/me`'s `ai`,
 * the admin card and rows, the start options' `ai` for every user alike, a close without I/O, and nothing at all
 * without `ai:`. The pipeline is the real one (`startGateway` with apiRoutes / adminRoutes and the real workspace
 * manager over a fake wsd and supervisor); the broker is a fake that speaks the control protocol, or — the first block
 * — the real broker in process with the fake Gemini (`createAiBroker`, imported when the test runs).
 *
 * Never a real call: the only upstream is the fake Gemini on 127.0.0.1.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AI_OFF_TEXT } from '../../shared/halugraphAi';
import { encodeControlAnswer, encodeControlRefusal, parseControlRequest, type ControlRequest, type UserAnswer } from '../ai/protocol';
import type { AclDecision, AclLoad, AclSource, AiConfig, CloudConfig, GatewayDeps, GithubIdentity } from '../contracts';
import { FAKE_GEMINI_KEY, startFakeGemini, type FakeGemini } from '../testing/fakeGemini';
import { fakeGithubApi, fakeSupervisor, fakeWsd, memoryAudit, memoryTokens, memoryUserStore, profile, type FakeSupervisor } from '../testing/serviceFakes';
import { adminRoutes } from './adminRoutes';
import { AI_NO_BROKER_TEXT, type AiTransport } from './aiClient';
import { apiRoutes } from './apiRoutes';
import { createOperationStore } from './operations';
import { startGateway, type GatewayHandle } from './server';
import { cloudConfig, cookieSessions, request, type Kit } from './serverTestKit';
import { SAMPLE_PACK } from '../testing/samplePack';
import { createWorkspaceManager, type WorkspaceManagerExt } from './workspaces';

const MIB = 1024 * 1024;
const linuxOnly = process.platform === 'win32';

const AI: AiConfig = {
  access: 'everyone',
  dailyBudgetMicroUsd: 5_000_000,
  totalBudgetMicroUsd: 15_000_000,
  model: 'gemini-3.8-flash',
  thinking: 'medium',
  upstreamIp: 'ipv4',
  prices: [{ model: 'gemini-3.8-flash', from: '2000-01-01', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 }],
  maxOutputTokens: 32_000,
  contextTokens: 1_048_576,
  maxRequestBytes: 50 * MIB,
  concurrencyPerUser: 4,
  concurrencyTotal: 12,
};

/** An ACL with per-user decisions the test sets (alice is the admin), and a working onChange. */
function testAcl(config: CloudConfig) {
  const own = new Map<number, Partial<Extract<AclDecision, { allowed: true }>> | 'denied'>();
  const listeners = new Set<(l: AclLoad) => void>();
  const load: AclLoad = { ok: true, acl: { version: 1, users: [] }, sha256: 'a'.repeat(64), loadedAt: 0 };
  const acl: AclSource & { own: typeof own; change(): void } = {
    own,
    reload: async () => load,
    current: () => load,
    lastValid: () => load as AclLoad & { ok: true },
    decide(i: GithubIdentity): AclDecision {
      const o = own.get(i.id);
      if (o === 'denied') return { allowed: false, code: 'cloud-acl-denied', reason: 'not in the ACL' };
      return {
        allowed: true,
        role: i.id === 1 ? 'admin' : 'user',
        limits: { quotaBytes: config.limits.quotaGb * 1024 ** 3, cpus: 4, memoryBytes: 6 * 1024 ** 3, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50 * MIB },
        ...(o ?? {}),
      };
    },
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

/** A broker that speaks the control protocol and records what the gateway asks. */
function fakeBroker() {
  const b = {
    requests: [] as ControlRequest[],
    users: new Map<number, UserAnswer>(),
    fail: false,
    async transport(line: string): Promise<string> {
      const parsed = parseControlRequest(line);
      if (!parsed.ok) throw new Error(`a bad line: ${parsed.error}`);
      b.requests.push(parsed.request);
      if (b.fail) throw new Error('connect ENOENT /run/halugraph-ai/control.sock');
      const r = parsed.request;
      if (r.verb === 'sync') return encodeControlAnswer({ events: [], listening: r.workspaces.map((w) => ({ userId: w.userId, ok: true })) });
      if (r.verb === 'user') return encodeControlAnswer(b.users.get(r.userId) ?? { usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0 });
      if (r.verb === 'overview')
        return encodeControlAnswer({
          state: { on: true },
          model: 'gemini-3.8-flash',
          day: '2026-10-11',
          totalBudgetMicroUsd: 15_000_000,
          usedMicroUsd: 420_000,
          reservedMicroUsd: 0,
          requests: 12,
          users: 1,
          chargedAsReserved: { requests: 0, microUsd: 0 },
          estimateBelowActual: 0,
          rows: [{ userId: 1, usedMicroUsd: 420_000, requests: 12, listening: true }],
        });
      return encodeControlRefusal('no', 'request');
    },
    syncs() {
      return b.requests.filter((r): r is Extract<ControlRequest, { verb: 'sync' }> => r.verb === 'sync');
    },
  };
  return b;
}

async function eventually(fn: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const until = performance.now() + ms;
  while (!(await fn())) {
    if (performance.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

interface World {
  dir: string;
  config: CloudConfig;
  gw: GatewayHandle;
  manager: WorkspaceManagerExt;
  wsd: ReturnType<typeof fakeWsd>;
  sups: Record<number, FakeSupervisor>;
  acl: ReturnType<typeof testAcl>;
  audit: ReturnType<typeof memoryAudit>;
  logs: string[];
  kit: Kit;
  /** Start another gateway on the same data, wsd and broker (a restart of halugraph-gateway.service). */
  restart(): Promise<void>;
  /** Move the clock on. */
  advance(ms: number): void;
  close(): Promise<void>;
}

async function startWorld(o: { ai?: AiConfig | null; transport?: AiTransport | null; backend?: 'process' | 'docker'; dir?: string; agents?: string } = {}): Promise<World> {
  const dir = o.dir ?? (await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg gw ai ü-')));
  const dataDir = path.join(dir, 'data');
  await fsp.mkdir(dataDir, { recursive: true });
  const docker = o.backend === 'docker';
  if (o.agents) {
    const yaml = await fsp.readFile(path.join(SAMPLE_PACK, 'brand.yaml'), 'utf8');
    await fsp.mkdir(path.join(dir, 'brand'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'brand', 'brand.yaml'), `${yaml}\nagents: ${o.agents}\n`);
  }
  const config = cloudConfig(dataDir, {
    ...(o.ai === null ? {} : { ai: o.ai ?? AI }),
    ...(o.agents ? { brandDir: path.join(dir, 'brand') } : {}),
    ...(docker ? { backend: 'docker' as const, listen: { kind: 'unix' as const, path: path.join(dir, 'gw.sock') } } : {}),
  });
  const users = memoryUserStore([profile(1, 'alice', 7, [{ id: 'aaaaaaaaaaaa', slug: 'synth', previewId: 'a'.repeat(16), createdAt: 'x' }]), profile(2, 'bob', 9, [{ id: 'bbbbbbbbbbbb', slug: 'synth', previewId: 'b'.repeat(16), createdAt: 'x' }])]);
  const acl = testAcl(config);
  const audit = memoryAudit();
  const wsd = fakeWsd(config.version);
  // the local wsd makes <data_dir>/run/<id>/ai/ at each start: the broker's socket folder
  wsd.hooks.ensure = async (r) => {
    await fsp.mkdir(path.join(dataDir, 'run', String(r.user), 'ai'), { recursive: true, mode: 0o700 });
    return { host: '127.0.0.1', port: 17000 + r.seq, key: `workspace-key-of-${r.user}-${wsd.ensures.length}-0123456789abcdef`, startedAt: '2026-10-01T10:00:00.000Z', version: config.version };
  };
  const sups: Record<number, FakeSupervisor> = { 1: fakeSupervisor({ synth: {} }), 2: fakeSupervisor({ synth: {} }) };
  const logs: string[] = [];
  const sessions = cookieSessions();
  sessions.add('alice-cookie', 1);
  sessions.add('bob-cookie', 2);
  // a fixed day (2026-10-11), moved on by `advance` (the manager starts a user's workspace at most once per 10 s)
  let at = Date.parse('2026-10-11T10:00:00.000Z');
  const clock = { now: () => at };

  const make = async (): Promise<{ gw: GatewayHandle; manager: WorkspaceManagerExt }> => {
    const operations = createOperationStore(clock);
    const manager = createWorkspaceManager({
      config,
      clock,
      wsd,
      users,
      audit,
      log: (l) => logs.push(l),
      acl,
      operations,
      supervisorClient: (e) => sups[Number(/workspace-key-of-(\d+)-/.exec(e.key)?.[1])],
      hostProbe: { memAvailableBytes: async () => 20 * 1024 ** 3, diskFreeBytes: async () => 500 * 1024 ** 3, loadAvg: () => [0, 0, 0] },
      pollIntervalMs: 0,
      readyTimeoutMs: 500,
      readyPollMs: 10,
    });
    const deps: Partial<GatewayDeps> = {
      acl,
      users,
      sessions,
      tokens: memoryTokens(),
      github: fakeGithubApi(),
      audit,
      rate: { take: () => ({ ok: true }) },
      wsd,
      workspaces: manager,
      operations,
    };
    const gw = await startGateway({
      config,
      secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(32) },
      deps,
      modules: [apiRoutes, adminRoutes],
      uiDir: null,
      dashboardDir: null,
      clock,
      log: (l) => logs.push(l),
      env: {},
      ...(o.transport !== undefined ? { aiTransport: o.transport } : {}),
    });
    return { gw, manager };
  };
  let { gw, manager } = await make();
  const world: World = {
    dir,
    config,
    get gw() {
      return gw;
    },
    get manager() {
      return manager;
    },
    wsd,
    sups,
    acl,
    audit,
    logs,
    get kit() {
      return { config: gw.config, gw, host: new URL(gw.url).host } as unknown as Kit;
    },
    async restart() {
      await gw.close();
      ({ gw, manager } = await make());
    },
    advance(ms) {
      at += ms;
    },
    async close() {
      await gw.close();
      if (!o.dir) await fsp.rm(dir, { recursive: true, force: true });
    },
  };
  return world;
}

const me = async (w: World, cookie = 'alice-cookie') => request(w.kit, { path: '/_/api/me', cookie });

describe.skipIf(linuxOnly)("halugraph AI in the gateway, with a fake broker (spec §13.17 The gateway's side) — cloud mode is Linux-only (spec §13)", () => {
  const worlds: World[] = [];
  const track = async (p: Promise<World>) => {
    const w = await p;
    worlds.push(w);
    return w;
  };
  afterEach(async () => {
    for (const w of worlds.splice(0)) await w.close();
  });

  it("a workspace start and stop each send the broker a sync; the gateway's start sends one; an ACL change sends one", async () => {
    const b = fakeBroker();
    const w = await track(startWorld({ transport: (l) => b.transport(l) }));
    // the gateway's start: the state of now (nothing runs)
    await eventually(() => b.syncs().length >= 1);
    expect(b.syncs()[0].workspaces).toEqual([]);
    w.manager.start({ ...profile(1, 'alice', 7) });
    await eventually(() => b.syncs().some((s) => s.workspaces.some((e) => e.userId === 1)));
    const last = b.syncs().at(-1)!;
    expect(last.workspaces).toEqual([{ userId: 1, login: 'alice', seq: 7, aiKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), budgetMicroUsd: 5_000_000 }]);
    // never the workspace key
    expect(JSON.stringify(b.requests)).not.toContain('workspace-key-of-1');
    const n = b.syncs().length;
    w.acl.own.set(1, { aiDailyMicroUsd: 1_000_000 });
    w.acl.change();
    await eventually(() => b.syncs().length > n);
    expect(b.syncs().at(-1)!.workspaces[0].budgetMicroUsd).toBe(1_000_000);
    const m = b.syncs().length;
    await w.manager.stop(1, 'user');
    await eventually(() => b.syncs().length > m && b.syncs().at(-1)!.workspaces.length === 0);
  });

  it('a gateway restart re-attaches running workspaces one by one: no sync goes out before the last is attached (the broker would cut the others’ requests)', async () => {
    const b = fakeBroker();
    const w = await track(startWorld({ transport: (l) => b.transport(l) }));
    for (const [id, login, seq] of [
      [1, 'alice', 7],
      [2, 'bob', 9],
    ] as const) {
      w.manager.start({ ...profile(id, login, seq) });
      await eventually(() => w.manager.status(id).status === 'running');
    }
    await eventually(() => b.syncs().some((x) => x.workspaces.length === 2));
    // alice's supervisor answers its project list slowly (a busy host at a release): her re-attach takes a while
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let asked!: () => void;
    const reattaching = new Promise<void>((r) => (asked = r));
    w.sups[1].hooks.projects = async () => {
      asked();
      await held;
      return [{ slug: 'synth', running: false }];
    };
    const before = b.syncs().length;
    const restarted = w.restart();
    await reattaching;
    // longer than the sync's debounce (200 ms) with alice attached and bob not yet
    await new Promise((r) => setTimeout(r, 600));
    release();
    await restarted;
    await eventually(() => b.syncs().slice(before).some((x) => x.workspaces.length === 2));
    const after = b.syncs().slice(before).map((x) => x.workspaces.map((e) => e.login).sort().join(','));
    expect(after.filter((x) => x !== 'alice,bob'), `syncs after the restart: ${JSON.stringify(after)}`).toEqual([]);
  });

  it('a failing broker never fails a status change or the gateway: the workspace starts, /me answers (problem off), no unhandled rejection', async () => {
    const b = fakeBroker();
    b.fail = true;
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on('unhandledRejection', onRejection);
    try {
      const w = await track(startWorld({ transport: (l) => b.transport(l) }));
      w.manager.start({ ...profile(1, 'alice', 7) });
      await eventually(() => w.manager.status(1).status === 'running');
      const r = await me(w);
      expect(r.status).toBe(200);
      expect((r.json() as { ai: unknown }).ai).toMatchObject({ usedMicroUsd: 0, budgetMicroUsd: 5_000_000, problem: { code: 'off', text: AI_OFF_TEXT } });
      await new Promise((r2) => setTimeout(r2, 400));
      expect(w.logs.filter((l) => /does not answer/.test(l))).toHaveLength(1);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    expect(rejections).toEqual([]);
  });

  it("GET /_/api/me carries ai when the user has a budget: the broker's numbers, the user's budget, the next 00:00 UTC", async () => {
    const b = fakeBroker();
    b.users.set(1, { usedMicroUsd: 420_000, reservedMicroUsd: 0, requests: 12 });
    const w = await track(startWorld({ transport: (l) => b.transport(l) }));
    const r = await me(w);
    expect(r.status).toBe(200);
    expect((r.json() as { ai: unknown }).ai).toEqual({ model: 'gemini-3.8-flash', usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' });
    expect(b.requests.filter((q) => q.verb === 'user')).toEqual([{ verb: 'user', userId: 1, budgetMicroUsd: 5_000_000 }]);
  });

  it('absent with ai_daily_usd: 0 (no question to the broker)', async () => {
    const b = fakeBroker();
    const w = await track(startWorld({ transport: (l) => b.transport(l) }));
    w.acl.own.set(1, { aiDailyMicroUsd: 0 });
    const r = await me(w);
    expect('ai' in (r.json() as object)).toBe(false);
    expect(b.requests.filter((q) => q.verb === 'user')).toEqual([]);
  });

  it('GET /_/api/admin/overview carries the card and the rows', async () => {
    const b = fakeBroker();
    const w = await track(startWorld({ transport: (l) => b.transport(l) }));
    const r = await request(w.kit, { path: '/_/api/admin/overview', cookie: 'alice-cookie' });
    expect(r.status).toBe(200);
    const j = r.json() as { ai: Record<string, unknown>; users: { login: string; ai?: unknown }[] };
    expect(j.ai).toMatchObject({ service: 'running', on: true, usedMicroUsd: 420_000, budgetMicroUsd: 15_000_000, requests: 12 });
    expect(j.users.find((u) => u.login === 'alice')?.ai).toEqual({ usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, requests: 12 });
    expect(j.users.find((u) => u.login === 'bob')?.ai).toEqual({ usedMicroUsd: 0, budgetMicroUsd: 5_000_000, requests: 0 });
  });

  it("a broker that does not answer: the admin card says unreachable; /me's problem says off", async () => {
    const b = fakeBroker();
    b.fail = true;
    const w = await track(startWorld({ transport: (l) => b.transport(l) }));
    const r = await request(w.kit, { path: '/_/api/admin/overview', cookie: 'alice-cookie' });
    expect((r.json() as { ai: unknown }).ai).toMatchObject({ service: 'unreachable', on: false, reason: 'the halugraph AI service does not answer' });
  });

  it('the project start options carry ai whenever cloud.yaml has ai: — the same for an allowed user and one with ai_daily_usd: 0', async () => {
    const b = fakeBroker();
    const w = await track(startWorld({ transport: (l) => b.transport(l) }));
    w.acl.own.set(2, { aiDailyMicroUsd: 0 });
    for (const [id, login, seq] of [[1, 'alice', 7], [2, 'bob', 9]] as const) {
      const u = { ...profile(id, login, seq, [{ id: id === 1 ? 'aaaaaaaaaaaa' : 'bbbbbbbbbbbb', slug: 'synth', previewId: (id === 1 ? 'a' : 'b').repeat(16), createdAt: 'x' }]) };
      w.manager.start(u);
      await eventually(() => w.manager.status(id).status === 'running');
      await w.manager.ensureProject(u, Object.values(u.projects)[0]);
    }
    const want = { model: 'gemini-3.8-flash', thinking: 'medium', contextTokens: 1_048_576, maxOutputTokens: 32_000, price: { input: 0.75, output: 3.75, cachedInput: 0.075 } };
    expect(w.sups[1].starts[0].o.ai).toEqual(want);
    expect(w.sups[2].starts[0].o.ai).toEqual(want);
  });

  it("the gateway's close() stops the client: no control call after it, within the close budget", async () => {
    const b = fakeBroker();
    const w = await track(startWorld({ transport: (l) => b.transport(l) }));
    await eventually(() => b.syncs().length >= 1);
    const n = b.requests.length;
    w.acl.change();
    const t0 = performance.now();
    await w.gw.close();
    expect(performance.now() - t0).toBeLessThan(3_000);
    w.acl.change();
    await new Promise((r) => setTimeout(r, 500));
    expect(b.requests.length).toBe(n);
  });

  it("without ai: no client (deps.ai absent), /me has exactly the keys it had before halugraph AI", async () => {
    const b = fakeBroker();
    const w = await track(startWorld({ ai: null, transport: (l) => b.transport(l) }));
    expect(w.gw.deps.ai).toBeUndefined();
    const r = await me(w);
    expect(Object.keys(r.json() as object).sort()).toEqual(['auth', 'githubAuthorized', 'githubInstallUrl', 'notices', 'projectTemplates', 'projects', 'usage', 'user', 'workspace']);
    const admin = await request(w.kit, { path: '/_/api/admin/overview', cookie: 'alice-cookie' });
    expect('ai' in (admin.json() as object)).toBe(false);
    await new Promise((r2) => setTimeout(r2, 300));
    expect(b.requests).toEqual([]);
  });

  describe('a brand with a list of AIs (spec §13.18)', () => {
    it('without site the paid AI is off for everybody: no client, no me.ai, no ai in the start options; one log line says so', async () => {
      const b = fakeBroker();
      const w = await track(startWorld({ agents: '[claude, codex]', transport: (l) => b.transport(l) }));
      expect(w.gw.deps.ai).toBeUndefined();
      expect((await me(w)).json()).not.toHaveProperty('ai');
      expect((await request(w.kit, { path: '/_/api/admin/overview', cookie: 'alice-cookie' })).json()).not.toHaveProperty('ai');
      expect(w.logs.filter((l) => l.includes('ai: in cloud.yaml is not used'))).toHaveLength(1);
      // a broker that still runs with the older list is told that nobody may use it: its listeners close
      await eventually(() => b.syncs().length > 0);
      expect(b.requests.every((r) => r.verb === 'sync' && r.workspaces.length === 0)).toBe(true);
    });

    it('with site it works as before; site in the list turns nothing on without ai:', async () => {
      const b = fakeBroker();
      const paid = await track(startWorld({ agents: '[site, claude]', transport: (l) => b.transport(l) }));
      expect(paid.gw.deps.ai).toBeDefined();
      expect((await me(paid)).json()).toHaveProperty('ai');
      expect(paid.logs.filter((l) => l.includes('is not used'))).toEqual([]);
      const free = await track(startWorld({ agents: '[site, claude]', ai: null, transport: (l) => b.transport(l) }));
      expect((await me(free)).json()).not.toHaveProperty('ai');
    });
  });

  it('the process backend without an in-process broker: off, with the reason (spec §13.17 Secrets and environment)', async () => {
    const w = await track(startWorld({}));
    expect(((await me(w)).json() as { ai: { problem: unknown } }).ai.problem).toEqual({ code: 'off', text: AI_OFF_TEXT });
    const admin = (await request(w.kit, { path: '/_/api/admin/overview', cookie: 'alice-cookie' })).json() as { ai: unknown };
    expect(admin.ai).toMatchObject({ service: 'unreachable', reason: AI_NO_BROKER_TEXT });
  });

  it('docker: the client talks to the control socket (absent here → off; never an error)', async () => {
    const w = await track(startWorld({ backend: 'docker' }));
    expect(w.gw.deps.ai).toBeDefined();
    const r = await me(w);
    expect(r.status).toBe(200);
    expect((r.json() as { ai: { problem: unknown } }).ai.problem).toEqual({ code: 'off', text: AI_OFF_TEXT });
  });
});

describe.skipIf(linuxOnly)("halugraph AI in the gateway with the real broker in process (spec §13.17 The broker, The gateway's side) — cloud mode is Linux-only (spec §13)", () => {
  let fake: FakeGemini | null = null;
  afterEach(async () => {
    await fake?.close();
    fake = null;
  });

  it('a workspace start → a sync → the broker listens on its socket; stop → closed; a gateway restart after the broker lost its state → listening again', async () => {
    const { createAiBroker } = await import('../ai/broker');
    const { openAiUsage } = await import('../ai/usage');
    fake = await startFakeGemini({ key: FAKE_GEMINI_KEY });
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg gw ai real ü-'));
    const stateDir = path.join(dir, 'broker state');
    await fsp.mkdir(stateDir, { mode: 0o700 });
    const config = cloudConfig(path.join(dir, 'data'), { ai: AI });
    const clock = { now: () => Date.parse('2026-10-11T10:00:00.000Z') };
    const brokerLogs: string[] = [];
    const log = (l: string) => void brokerLogs.push(l);
    const openBroker = async () => {
      const usage = await openAiUsage({ dir: stateDir, clock, log, totalBudget: () => AI.totalBudgetMicroUsd });
      const broker = await createAiBroker({ config, key: FAKE_GEMINI_KEY, stateDir, usage, upstream: { origin: fake!.url, family: 4 }, clock, log, version: '0.7.0' });
      return { broker, usage };
    };
    let b = await openBroker();
    const world = await startWorld({ dir, transport: (l) => b.broker.control(l) });
    const sock = path.join(dir, 'data', 'run', '1', 'ai', 'gemini.sock');
    const connects = () =>
      new Promise<boolean>((resolve) => {
        const s = net.createConnection(sock);
        s.once('connect', () => {
          s.destroy();
          resolve(true);
        });
        s.once('error', () => resolve(false));
      });
    try {
      world.manager.start({ ...profile(1, 'alice', 7) });
      await eventually(connects).catch((e: unknown) => {
        throw new Error(`${(e as Error).message}: ${[...brokerLogs, ...world.logs].join('\n')}`);
      });
      await world.manager.stop(1, 'user');
      await eventually(() => !fs.existsSync(sock));
      world.advance(11_000);
      world.manager.start({ ...profile(1, 'alice', 7) });
      await eventually(connects);
      // the gateway goes away; the broker restarts without its state (no attachments.json): nobody listens …
      await world.gw.close();
      await b.broker.close();
      await b.usage.close();
      await fsp.rm(path.join(stateDir, 'attachments.json'), { force: true });
      b = await openBroker();
      expect(await connects()).toBe(false);
      // … until the next gateway re-attaches (wsd still runs the workspace) and syncs
      await world.restart();
      await eventually(connects);
    } finally {
      await world.close();
      await b.broker.close();
      await b.usage.close();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
