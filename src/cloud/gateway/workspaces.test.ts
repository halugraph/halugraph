import type { Brand } from '../../shared/brand';
import { HALUGRAPH } from '../../shared/brands/halugraph';
import { WorkspaceUnavailable, type ProjectRecord, type UserProfile, type WorkspaceEndpoint } from '../contracts';
import {
  FakeHttpFailure,
  fakeAcl,
  fakeSupervisor,
  fakeWsd,
  manualClock,
  memoryAudit,
  memoryUserStore,
  profile,
  testConfig,
  token43,
  type FakeSupervisor,
} from '../testing/serviceFakes';
import { createOperationStore } from './operations';
import {
  BEFORE_STOP_MS,
  createWorkspaceManager,
  hostedInfoFor,
  newPreviewId,
  newProjectId,
  parseProjectList,
  previewBaseUrlFor,
  reconcileRecords,
  startOptionsFor,
  type WorkspaceManagerOptions,
} from './workspaces';

const GIB = 1024 ** 3;
const MIN = 60_000;
const skipWin = process.platform === 'win32';

function setup(o: Partial<WorkspaceManagerOptions> & { profiles?: UserProfile[]; supervisors?: Record<number, FakeSupervisor>; aclOptions?: Parameters<typeof fakeAcl>[1] } = {}) {
  const config = o.config ?? testConfig();
  const clock = manualClock();
  const wsd = fakeWsd(config.version);
  const users = memoryUserStore(o.profiles ?? [profile(1, 'alice'), profile(2, 'bob')]);
  const audit = memoryAudit();
  const logs: string[] = [];
  const supervisors = o.supervisors ?? { 1: fakeSupervisor({ synth: {} }), 2: fakeSupervisor() };
  const clientFor: number[] = [];
  const operations = createOperationStore(clock);
  const mem = { value: 20 * GIB as number | null, disk: 500 * GIB as number | null };
  const m = createWorkspaceManager({
    config,
    clock,
    wsd,
    users,
    audit,
    log: (l) => logs.push(l),
    acl: fakeAcl(config, o.aclOptions),
    operations,
    supervisorClient: (e) => {
      const user = Number(/^key-(\d+)-/.exec(e.key)?.[1] ?? e.port - 17000);
      clientFor.push(user);
      return supervisors[user];
    },
    hostProbe: { memAvailableBytes: async () => mem.value, diskFreeBytes: async () => mem.disk, loadAvg: () => [0, 0, 0] },
    pollIntervalMs: 0,
    projectStartWaitMs: 2000,
    readyTimeoutMs: 100,
    readyPollMs: 10,
    ...o,
  });
  return { m, config, clock, wsd, users, audit, logs, supervisors, operations, mem };
}

async function untilRunning(m: ReturnType<typeof setup>['m'], userId: number) {
  await vi.waitFor(() => expect(m.status(userId).status).toBe('running'), { timeout: 2000, interval: 5 });
}

async function record(users: ReturnType<typeof memoryUserStore>, userId: number, slug: string): Promise<ProjectRecord> {
  const p = await users.get(userId);
  const r = Object.values(p!.projects).find((x) => x.slug === slug);
  if (!r) throw new Error(`no record ${slug}`);
  return r;
}

async function unavailable(p: Promise<unknown>): Promise<WorkspaceUnavailable> {
  try {
    await p;
  } catch (e) {
    if (e instanceof WorkspaceUnavailable) return e;
    throw e;
  }
  throw new Error('expected WorkspaceUnavailable');
}

describe('ids and URLs (spec §13.7)', () => {
  it('makes 16-character base32 preview ids and 12-hex project ids', () => {
    expect(newPreviewId(new Uint8Array(10))).toBe('aaaaaaaaaaaaaaaa');
    expect(newPreviewId(new Uint8Array(10).fill(255))).toBe('7777777777777777');
    for (let i = 0; i < 50; i++) {
      expect(newPreviewId()).toMatch(/^[a-z2-7]{16}$/);
      expect(newProjectId()).toMatch(/^[0-9a-f]{12}$/);
    }
  });
  it('builds the hosted info, preview base and start options from the config', () => {
    const config = testConfig({ publicUrl: 'https://halugraph.com', previewDomain: 'halugraph-preview.com' });
    const user = { id: 7, login: 'skmp' };
    const project = { id: 'abcdef012345', slug: 'my-synth', previewId: 'abcdefghijklmnop' };
    expect(hostedInfoFor(config, user, project, '0.7.1')).toEqual({
      publicUrl: 'https://halugraph.com/skmp/my-synth/',
      basePath: '/skmp/my-synth',
      storageScope: '7.abcdef012345',
      login: 'skmp',
      project: 'my-synth',
      dashboardUrl: 'https://halugraph.com/skmp/',
      signInUrl: 'https://halugraph.com/_/auth/login?return=%2Fskmp%2Fmy-synth%2F',
      version: '0.7.1',
    });
    expect(previewBaseUrlFor(config, project.previewId)).toBe('https://abcdefghijklmnop.halugraph-preview.com/preview/');
    const dev = testConfig({ publicUrl: 'http://hlg.localhost:4321', previewDomain: 'hlgpv.localhost', previewPort: 4321 });
    expect(previewBaseUrlFor(dev, project.previewId)).toBe('http://abcdefghijklmnop.hlgpv.localhost:4321/preview/');
    const o = startOptionsFor(dev, user, project, '0.7.1', { ...fakeAcl(dev).decide({ id: 7, login: 'skmp' }), maxAttachmentBytes: 95 * 1024 * 1024 } as never);
    expect(o).toMatchObject({ publicOrigin: 'http://hlg.localhost:4321', maxAttachmentMb: 95, codexSandbox: 'none' });
    // auth: github — Push is the gateway's (GitHub App jobs): the default, so nothing is added
    expect(o.push).toBeUndefined();
    expect(o.hosted.push).toBeUndefined();
  });
  it('auth: password: Push runs in the workspace — push and hosted.push say workspace (spec §13.8)', () => {
    const config = testConfig({ publicUrl: 'https://halugraph.com', previewDomain: 'halugraph-preview.com', auth: 'password' });
    const user = { id: 2 ** 50 + 1, login: 'alice' };
    const project = { id: 'abcdef012345', slug: 'my-synth', previewId: 'abcdefghijklmnop' };
    expect(hostedInfoFor(config, user, project, '0.7.1')).toMatchObject({ push: 'workspace', storageScope: `${2 ** 50 + 1}.abcdef012345`, signInUrl: 'https://halugraph.com/_/auth/login?return=%2Falice%2Fmy-synth%2F' });
    const o = startOptionsFor(config, user, project, '0.7.1', { ...fakeAcl(config).decide({ id: 7, login: 'skmp' }), maxAttachmentBytes: 95 * 1024 * 1024 } as never);
    expect(o.push).toBe('workspace');
    expect(o.hosted.push).toBe('workspace');
  });
});

describe('(halugraph AI, spec §13.17 Start options) the start options carry ai: the capability, the same for every user', () => {
  const AI = {
    access: 'everyone' as const,
    dailyBudgetMicroUsd: 5_000_000,
    totalBudgetMicroUsd: 15_000_000,
    model: 'gemini-3.8-flash',
    thinking: 'medium' as const,
    upstreamIp: 'ipv6' as const,
    prices: [{ model: 'gemini-3.8-flash', from: '2026-09-02', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 }],
    maxOutputTokens: 32_000,
    contextTokens: 1_048_576,
    maxRequestBytes: 50 * 1024 * 1024,
    concurrencyPerUser: 4,
    concurrencyTotal: 12,
  };
  const user = { id: 7, login: 'skmp' };
  const project = { id: 'abcdef012345', slug: 'my-synth', previewId: 'abcdefghijklmnop' };

  it('startOptionsFor copies the ai it is given, and has none without it', () => {
    const config = testConfig({ ai: AI });
    const limits = fakeAcl(config).decide({ id: 7, login: 'skmp' }) as never;
    const ai = { model: 'gemini-3.8-flash', thinking: 'medium' as const, contextTokens: 1_048_576, maxOutputTokens: 32_000, price: { input: 0.75, output: 3.75, cachedInput: 0.075 } };
    expect(startOptionsFor(config, user, project, '0.7.1', { ...(limits as object), maxAttachmentBytes: 50 * 1024 * 1024 } as never, false, ai).ai).toEqual(ai);
    expect(startOptionsFor(config, user, project, '0.7.1', { ...(limits as object), maxAttachmentBytes: 50 * 1024 * 1024 } as never)).not.toHaveProperty('ai');
    // (brands, spec §13.18) the offered AIs, only with a list: the site's own only where the site pays
    const agents = (over: Partial<typeof config>) => startOptionsFor({ ...config, ...over }, user, project, '0.7.1', { ...(limits as object), maxAttachmentBytes: 50 * 1024 * 1024 } as never).agents;
    const brand = { ...HALUGRAPH, agents: ['codex', 'site'] } as Brand;
    expect(agents({})).toBeUndefined();
    expect(agents({ brand: HALUGRAPH })).toBeUndefined();
    expect(agents({ brand })).toEqual(['codex', 'site']);
    expect(agents({ brand, ai: null })).toEqual(['codex']);
    expect(agents({ brand: { ...brand, agents: ['site'] }, ai: null })).toEqual([]);
  });

  it.skipIf(skipWin)("the manager's project starts carry ai whenever cloud.yaml has ai: — with today's price on its clock — for every user alike", async () => {
    const t = setup({ config: testConfig({ ai: AI }), profiles: [profile(1, 'alice'), profile(2, 'bob')], supervisors: { 1: fakeSupervisor({ synth: {} }), 2: fakeSupervisor({ synth: {} }) } });
    for (const id of [1, 2]) {
      const u = (await t.users.get(id))!;
      t.m.start(u);
      await untilRunning(t.m, id);
      await t.m.ensureProject(u, await record(t.users, id, 'synth'));
    }
    const want = { model: 'gemini-3.8-flash', thinking: 'medium', contextTokens: 1_048_576, maxOutputTokens: 32_000, price: { input: 0.75, output: 3.75, cachedInput: 0.075 } };
    expect(t.supervisors[1].starts[0].o.ai).toEqual(want);
    expect(t.supervisors[2].starts[0].o.ai).toEqual(want);
  });

  it.skipIf(skipWin)('without ai: in cloud.yaml the project starts carry none', async () => {
    const t = setup();
    const u = (await t.users.get(1))!;
    t.m.start(u);
    await untilRunning(t.m, 1);
    await t.m.ensureProject(u, await record(t.users, 1, 'synth'));
    expect(t.supervisors[1].starts[0].o).not.toHaveProperty('ai');
  });
});

describe.skipIf(skipWin)("(halugraph AI, spec §13.17 The gateway's side) runningEndpoints: the broker's sync — cloud mode is Linux-only (spec §13)", () => {
  it('lists the running workspaces with their number and per-start key; never in a CloudWorkspace', async () => {
    const t = setup({ profiles: [profile(1, 'alice', 7), profile(2, 'bob', 9)] });
    expect(t.m.runningEndpoints!()).toEqual([]);
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    expect(t.m.runningEndpoints!()).toEqual([]); // starting: not yet
    await untilRunning(t.m, 1);
    expect(t.m.runningEndpoints!()).toEqual([{ userId: 1, seq: 7, key: 'key-1-1' }]);
    const snapshot = JSON.stringify(t.m.status(1));
    expect(snapshot).not.toContain('key-1-1');
    expect(snapshot).not.toMatch(/"seq"/);
    // a copy: changing it changes nothing
    t.m.runningEndpoints!()[0].key = 'changed';
    expect(t.m.runningEndpoints!()[0].key).toBe('key-1-1');
    // stopping and stopped are not listed (the broker closes the listener)
    await t.m.stop(1, 'user');
    expect(t.m.runningEndpoints!()).toEqual([]);
  });

  it("after a gateway restart: the re-attached workspace with wsd's number; one that went away is gone", async () => {
    const t = setup({ profiles: [profile(1, 'alice', 7)] });
    t.wsd.running.set(1, { user: 1, seq: 7, endpoint: { host: '10.213.0.2', port: 7070, key: 'key-1-9', startedAt: '2026-10-01T09:00:00.000Z', version: '0.7.0' } });
    await t.m.reconcile();
    expect(t.m.runningEndpoints!()).toEqual([{ userId: 1, seq: 7, key: 'key-1-9' }]);
    t.wsd.running.clear();
    await t.m.reconcile();
    expect(t.m.runningEndpoints!()).toEqual([]);
  });
});

describe('HostedInfo.publishUrl (spec §13.13): set when the user may publish', () => {
  const user = { id: 7, login: 'skmp' };
  const project = { id: 'abcdef012345', slug: 'my-synth', previewId: 'abcdefghijklmnop' };
  const publish = { domain: 'halugraph.cc', access: 'everyone' as const, maxSites: 10, maxSiteBytes: 100 * 1024 * 1024, maxSiteFiles: 5000 };
  const limits = { ...fakeAcl(testConfig()).decide({ id: 7, login: 'skmp' }), maxAttachmentBytes: 95 * 1024 * 1024 } as never;

  it('is the slug path on the user host, also in the start options; absent unless the caller says the user may publish', () => {
    const config = testConfig({ publicUrl: 'https://halugraph.com', previewDomain: 'halugraph-preview.com', publish });
    expect(hostedInfoFor(config, user, project, '0.7.1', true).publishUrl).toBe('https://skmp.halugraph.cc/my-synth/');
    expect(startOptionsFor(config, user, project, '0.7.1', limits, true).hosted.publishUrl).toBe('https://skmp.halugraph.cc/my-synth/');
    for (const info of [hostedInfoFor(config, user, project, '0.7.1'), hostedInfoFor(config, user, project, '0.7.1', false), startOptionsFor(config, user, project, '0.7.1', limits).hosted]) {
      expect('publishUrl' in info).toBe(false);
    }
  });
  it('follows the scheme of public_url and the preview port rule (development)', () => {
    const dev = testConfig({ publicUrl: 'http://hlg.localhost:4321', previewDomain: 'hlgpv.localhost', previewPort: 4321, publish: { ...publish, domain: 'hlgpub.localhost' } });
    expect(hostedInfoFor(dev, { id: 1, login: 'Alice' }, project, '0.7.1', true).publishUrl).toBe('http://alice.hlgpub.localhost:4321/my-synth/');
  });
  it('is absent when publishing is off or the login cannot be a host name', () => {
    expect('publishUrl' in hostedInfoFor(testConfig(), user, project, '0.7.1', true)).toBe(false);
    expect('publishUrl' in hostedInfoFor(testConfig({ publish: null }), user, project, '0.7.1', true)).toBe(false);
    const config = testConfig({ publish });
    for (const login of ['my_name', 'admin', 'halugraph-fan', 'hlg', 'ab--c', '_unbound-7']) {
      expect('publishUrl' in hostedInfoFor(config, { id: 7, login }, project, '0.7.1', true), login).toBe(false);
    }
  });
  it.skipIf(skipWin)('the manager decides with the ACL, publishing.access and the block — cloud mode is Linux-only (spec §13)', async () => {
    const cases: [string, Parameters<typeof testConfig>[0], ((id: number) => boolean) | undefined, ((d: object) => object) | undefined, boolean][] = [
      ['everyone', { publish }, undefined, undefined, true],
      ['everyone, publish: false', { publish }, undefined, (d) => ({ ...d, publish: false }), false],
      ['acl without publish: true', { publish: { ...publish, access: 'acl' } }, undefined, undefined, false],
      ['acl with publish: true', { publish: { ...publish, access: 'acl' } }, undefined, (d) => ({ ...d, publish: true }), true],
      ['blocked', { publish }, () => true, undefined, false],
      ['off', {}, undefined, undefined, false],
    ];
    for (const [name, over, publishBlocked, decision, want] of cases) {
      const config = testConfig(over);
      const acl = fakeAcl(config);
      const decide = acl.decide.bind(acl);
      if (decision) acl.decide = (id) => decision(decide(id)) as ReturnType<typeof decide>;
      const t = setup({ config, acl, ...(publishBlocked ? { publishBlocked } : {}), profiles: [profile(1, 'alice', 1, [{ id: 'aaaaaaaaaaaa', slug: 'synth', previewId: 'p'.repeat(16), createdAt: '2026-10-01T00:00:00.000Z' }])] });
      const alice = (await t.users.get(1))!;
      t.m.start(alice);
      await untilRunning(t.m, 1);
      await t.m.ensureProject(alice, alice.projects.aaaaaaaaaaaa);
      const hosted = t.supervisors[1].starts[0].o.hosted;
      expect(hosted.publishUrl, name).toBe(want ? 'https://alice.halugraph.cc/synth/' : undefined);
      await t.m.close();
    }
  });
});

describe('project records ↔ the supervisor list', () => {
  const ids = (() => {
    let n = 0;
    return { project: () => `00000000000${n++}`, preview: () => 'p'.repeat(16) };
  })();
  it('adds records for new folders, drops records of gone ones, and returns the same object when unchanged', () => {
    const p = profile(1, 'alice', 1, [
      { id: 'aaaaaaaaaaaa', slug: 'keep', previewId: 'a'.repeat(16), createdAt: 'x', target: { installationId: 1, repoId: 2, fullName: 'alice/keep' } },
      { id: 'bbbbbbbbbbbb', slug: 'gone', previewId: 'b'.repeat(16), createdAt: 'x', target: { installationId: 1, repoId: 3, fullName: 'alice/gone' } },
    ]);
    const next = reconcileRecords(p, ['keep', 'new'], Date.parse('2026-10-01T10:00:00.000Z'), ids);
    expect(Object.values(next.projects).map((r) => r.slug).sort()).toEqual(['keep', 'new']);
    expect(next.projects.aaaaaaaaaaaa.target?.fullName).toBe('alice/keep');
    const added = Object.values(next.projects).find((r) => r.slug === 'new')!;
    expect(added).toEqual({ id: added.id, slug: 'new', previewId: 'p'.repeat(16), createdAt: '2026-10-01T10:00:00.000Z' });
    expect(reconcileRecords(next, ['keep', 'new'], 0, ids)).toBe(next);
  });
  it('keeps one record per slug (a duplicated record is dropped)', () => {
    const p = profile(1, 'alice', 1, [
      { id: 'aaaaaaaaaaaa', slug: 'x', previewId: 'a'.repeat(16), createdAt: 'x' },
      { id: 'bbbbbbbbbbbb', slug: 'x', previewId: 'b'.repeat(16), createdAt: 'x' },
    ]);
    expect(Object.keys(reconcileRecords(p, ['x'], 0, ids).projects)).toEqual(['aaaaaaaaaaaa']);
  });
  it('checks untrusted lists: invalid slugs, duplicates and garbage are dropped; tokens only when valid', () => {
    expect(parseProjectList('nope')).toBeNull();
    expect(parseProjectList({ length: 1 })).toBeNull();
    const list = parseProjectList([
      { slug: 'ok', running: true, terminalToken: token43('ok'), name: 'My\u0000 synth\n' },
      { slug: 'ok', running: false },
      { slug: '../etc', running: true },
      { slug: 'con', running: false },
      { slug: 'UPPER', running: false },
      null,
      7,
      { slug: 'short-token', running: true, terminalToken: 'abc' },
      { slug: 'stopped', running: 'yes', terminalToken: token43('s') },
    ]);
    expect(list).toEqual([
      { slug: 'ok', running: true, terminalToken: token43('ok'), name: 'My  synth' },
      { slug: 'short-token', running: true },
      { slug: 'stopped', running: false },
    ]);
  });
});

describe.skipIf(skipWin)('workspace manager (spec §13.4) — cloud mode is Linux-only (spec §13)', () => {
  it('starts a workspace on demand: "starting" first, wsd gets the profile and the ACL limits, records are reconciled', async () => {
    const t = setup({ aclOptions: { overrides: { 1: { memoryBytes: 8 * GIB, maxRunningProjects: 2 } } } });
    const alice = (await t.users.get(1))!;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    t.wsd.hooks.ensure = async (r) => {
      await held;
      return { host: '127.0.0.1', port: 17000 + r.seq, key: `key-${r.user}-1`, startedAt: '2026-10-01T10:00:00.000Z', version: '0.7.0' };
    };
    const e = await unavailable(t.m.ensureProject(alice, { id: 'x', slug: 'synth', previewId: 'a'.repeat(16), createdAt: '' }));
    expect(e.reason).toBe('starting');
    expect(e.retryAfterSec).toBe(2);
    expect(t.m.status(1).status).toBe('starting');
    // more requests while it starts: "starting" again, no second start
    expect((await unavailable(t.m.ensureProject(alice, { id: 'x', slug: 'synth', previewId: 'a'.repeat(16), createdAt: '' }))).reason).toBe('starting');
    release();
    await untilRunning(t.m, 1);
    expect(t.wsd.ensures).toEqual([
      {
        user: 1,
        seq: 1,
        login: 'alice',
        limits: { quotaBytes: 50 * GIB, cpus: 4, memoryBytes: 8 * GIB, pids: 2048, maxProjects: 20, maxRunningProjects: 2, maxAttachmentBytes: 50 * 1024 * 1024, tmpBytes: 2 * GIB },
        version: '0.7.0',
      },
    ]);
    const rec = await record(t.users, 1, 'synth');
    expect(rec.id).toMatch(/^[0-9a-f]{12}$/);
    expect(rec.previewId).toMatch(/^[a-z2-7]{16}$/);
    expect(t.audit.entries.map((a) => a.event)).toContain('workspace-started');
    expect(t.m.status(1)).toMatchObject({ status: 'running', version: '0.7.0' });
    expect(t.m.status(1).outdated).toBeUndefined();
  });

  it('the bandwidth caps reach wsd with the limits (spec §13.4 Resources): cloud.yaml\'s without an ACL, an ACL override wins', async () => {
    const config = testConfig({ limits: { ...testConfig().limits, netDownMbit: 100, netUpMbit: 50 } });
    const plain = setup({ config, acl: undefined });
    plain.m.start((await plain.users.get(1))!);
    await untilRunning(plain.m, 1);
    expect(plain.wsd.ensures[0].limits).toMatchObject({ netDownMbit: 100, netUpMbit: 50 });
    const acl = setup({ config, aclOptions: { overrides: { 1: { netDownMbit: 1000 } } } });
    acl.m.start((await acl.users.get(1))!);
    await untilRunning(acl.m, 1);
    expect(acl.wsd.ensures[0].limits).toMatchObject({ netDownMbit: 1000, netUpMbit: 50 });
    // no cap configured: no key at all (wsd shapes nothing)
    const none = setup({ acl: undefined });
    none.m.start((await none.users.get(1))!);
    await untilRunning(none.m, 1);
    expect(none.wsd.ensures[0].limits).not.toHaveProperty('netDownMbit');
    expect(none.wsd.ensures[0].limits).not.toHaveProperty('netUpMbit');
  });

  it('starts the project server with the hosted options and answers its target; never contacts it again within 5 s', async () => {
    const t = setup();
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    await untilRunning(t.m, 1);
    const rec = await record(t.users, 1, 'synth');
    const target = await t.m.ensureProject((await t.users.get(1))!, rec);
    expect(target).toEqual({
      host: '127.0.0.1',
      port: 17001,
      key: 'key-1-1',
      pathPrefix: '/p/synth',
      previewPathPrefix: '/pv/synth',
      terminalToken: token43('synth'),
      version: '0.7.0',
    });
    const sup = t.supervisors[1];
    expect(sup.starts).toHaveLength(1);
    expect(sup.starts[0].o).toEqual(startOptionsFor(t.config, alice, rec, '0.7.0', t.m.limitsFor(alice)));
    expect(sup.starts[0].o.hosted.storageScope).toBe(`1.${rec.id}`);
    const calls = sup.calls.length;
    await t.m.ensureProject(alice, rec);
    expect(sup.calls.length).toBe(calls);
    expect(t.m.peekProject(1, 'synth')).toEqual(target);
    // after 5 s the token is re-checked (a restarted project server has a new one)
    t.clock.advance(5000);
    sup.projectsBySlug.get('synth')!.token = token43('fresh');
    expect((await t.m.ensureProject(alice, rec)).terminalToken).toBe(token43('fresh'));
    expect(sup.calls.at(-1)?.method).toBe('project');
  });

  it('refuses a project server answer without a valid terminal token', async () => {
    const t = setup();
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    await untilRunning(t.m, 1);
    t.supervisors[1].hooks.start = async () => ({ slug: 'synth', running: true, terminalToken: 'short' });
    const e = await unavailable(t.m.ensureProject(alice, await record(t.users, 1, 'synth')));
    expect(e).toMatchObject({ reason: 'failed', message: 'the workspace sent an invalid answer' });
    t.supervisors[1].hooks.start = async () => ({ slug: 'other', running: true, terminalToken: token43('x') });
    expect((await unavailable(t.m.ensureProject(alice, await record(t.users, 1, 'synth')))).reason).toBe('failed');
    expect(t.m.peekProject(1, 'synth')).toBeNull();
  });

  it('maps a 409 "running from a terminal" to running-elsewhere', async () => {
    const t = setup();
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    await untilRunning(t.m, 1);
    t.supervisors[1].hooks.start = async () => {
      throw new FakeHttpFailure(409, 'already running from a terminal (pid 42) — stop it with `halugraph stop ~/projects/synth`', 'running-elsewhere');
    };
    const e = await unavailable(t.m.ensureProject(alice, await record(t.users, 1, 'synth')));
    expect(e.reason).toBe('running-elsewhere');
    expect(e.message).toContain('pid 42');
  });

  it('starts a project server once for concurrent requests', async () => {
    const t = setup();
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    await untilRunning(t.m, 1);
    const rec = await record(t.users, 1, 'synth');
    const results = await Promise.all([t.m.ensureProject(alice, rec), t.m.ensureProject(alice, rec), t.m.ensureProject(alice, rec)]);
    expect(new Set(results.map((r) => r.terminalToken)).size).toBe(1);
    expect(t.supervisors[1].starts).toHaveLength(1);
  });

  it('stops the least recently used quiet project beyond max_running_projects, else lists the running ones', async () => {
    const sup = fakeSupervisor({ a: {}, b: {}, c: {} });
    const t = setup({ supervisors: { 1: sup }, aclOptions: { overrides: { 1: { maxRunningProjects: 2 } } } });
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    await untilRunning(t.m, 1);
    await t.m.ensureProject(alice, await record(t.users, 1, 'a'));
    t.clock.advance(MIN);
    await t.m.ensureProject(alice, await record(t.users, 1, 'b'));
    // both used within 5 minutes → nothing qualifies
    const e = await unavailable(t.m.ensureProject(alice, await record(t.users, 1, 'c')));
    expect(e.reason).toBe('too-many-projects');
    expect(e.running).toEqual(['a', 'b']);
    t.clock.advance(10 * MIN);
    // b has an open page → a goes
    sup.hooks.activity = async () => ({
      lastActivityAt: null,
      projects: [{ slug: 'b', activity: { lastIoAt: null, lastAgentActivityAt: null, compileActive: false, uiClients: 1 } }],
    });
    await t.m.ensureProject(alice, await record(t.users, 1, 'c'));
    expect(sup.calls.filter((c) => c.method === 'stop').map((c) => c.args[0])).toEqual(['a']);
    expect(t.m.peekProject(1, 'a')).toBeNull();
    expect(t.m.peekProject(1, 'c')).not.toBeNull();
  });

  it("(assistants) evict: false pushes nothing out, however quiet the others are, and restarts nothing after a rename", async () => {
    const sup = fakeSupervisor({ a: {}, b: {}, c: {} });
    const t = setup({ supervisors: { 1: sup }, aclOptions: { overrides: { 1: { maxRunningProjects: 2 } } } });
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    await untilRunning(t.m, 1);
    for (const slug of ['a', 'b']) await t.m.ensureProject(alice, await record(t.users, 1, slug));
    t.clock.advance(60 * MIN);
    const c = await record(t.users, 1, 'c');
    const e = await unavailable(t.m.ensureProject(alice, c, { evict: false }));
    expect([e.reason, e.running]).toEqual(['too-many-projects', ['a', 'b']]);
    await t.m.ensureProject({ ...alice, login: 'alicia' }, await record(t.users, 1, 'a'), { evict: false });
    expect(sup.calls.filter((x) => x.method === 'stop')).toEqual([]);
    // a page does make room
    await t.m.ensureProject(alice, c);
    expect(sup.calls.filter((x) => x.method === 'stop')).toHaveLength(1);
  });

  it('(assistants) `before` has the last word before the workspace and the project start; a page that joined such a start gets its own', async () => {
    const sup = fakeSupervisor({ synth: {} });
    const t = setup({ supervisors: { 1: sup } });
    const alice = (await t.users.get(1))!;
    const rec = Object.values(alice.projects)[0] ?? { id: 'x', slug: 'synth', previewId: 'a'.repeat(16), createdAt: '' };
    const asked: string[] = [];
    const refuse = async (what: string) => {
      asked.push(what);
      throw new Error('access ended');
    };
    await expect(t.m.ensureProject(alice, rec, { before: refuse })).rejects.toThrow('access ended');
    expect([t.m.status(1).status, t.wsd.ensures.length]).toEqual(['stopped', 0]);
    expect((await unavailable(t.m.ensureProject(alice, rec, { before: async (w) => void asked.push(w) }))).reason).toBe('starting');
    await untilRunning(t.m, 1);
    const synth = await vi.waitFor(() => record(t.users, 1, 'synth'));
    let refuseNow!: () => void;
    const held = new Promise<void>((r) => (refuseNow = r));
    const own = t.m.ensureProject(alice, synth, { evict: false, before: async (w) => (await held, refuse(w)) });
    const page = t.m.ensureProject(alice, synth);
    void own.catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(sup.starts).toHaveLength(0);
    refuseNow();
    await expect(own).rejects.toThrow('access ended');
    await expect(page).resolves.toMatchObject({ pathPrefix: '/p/synth' });
    expect(sup.starts).toHaveLength(1);
    expect(asked).toEqual(['workspace', 'workspace', 'project']);
  });

  it('(assistants) onBeforeStop hears of every stop while the project still runs, except a revocation', async () => {
    const sup = fakeSupervisor({ a: {}, b: {} });
    const t = setup({ supervisors: { 1: sup } });
    const alice = (await t.users.get(1))!;
    const heard: string[] = [];
    t.m.onBeforeStop!(async (id, slugs) => {
      expect(slugs.every((x) => t.m.peekProject(id, x) !== null)).toBe(true);
      heard.push(slugs.join());
      throw new Error('no matter');
    });
    const up = async () => {
      t.clock.advance(MIN);
      t.m.start(alice);
      await untilRunning(t.m, 1);
      for (const slug of ['a', 'b']) await t.m.ensureProject(alice, await record(t.users, 1, slug));
    };
    await up();
    await t.m.stopProject(1, 'a');
    expect(heard).toEqual(['a']);
    await t.m.stop(1, 'user');
    expect(heard).toEqual(['a', 'b']);
    await up();
    await t.m.stop(1, 'acl');
    expect(heard).toHaveLength(2);
    expect(t.m.status(1).status).toBe('stopped');
  });

  it('(assistants) a listener that hangs delays a stop by two seconds at most', async () => {
    const t = setup();
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    await untilRunning(t.m, 1);
    await t.m.ensureProject(alice, await record(t.users, 1, 'synth'));
    t.m.onBeforeStop!(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const stop = t.m.stop(1, 'user');
      await vi.advanceTimersByTimeAsync(BEFORE_STOP_MS - 1);
      expect(t.m.status(1).status).toBe('running');
      await vi.advanceTimersByTimeAsync(1);
      await stop;
    } finally {
      vi.useRealTimers();
    }
    expect(t.m.status(1).status).toBe('stopped');
  });

  it('never starts anything on a peek (previews)', async () => {
    const t = setup();
    expect(t.m.peekProject(1, 'synth')).toBeNull();
    expect(t.wsd.ensures).toHaveLength(0);
    expect(t.m.status(1).status).toBe('stopped');
  });

  it('admits at most max_running_workspaces: the next user gets the busy page (retry 15 s) and an audit line', async () => {
    const config = testConfig({ capacity: { maxRunningWorkspaces: 1, maxCommittedMemoryGb: 36, minMemAvailableGb: 3, maxConcurrentJobs: 2 } });
    const t = setup({ config });
    t.m.start((await t.users.get(1))!);
    await untilRunning(t.m, 1);
    const bob = (await t.users.get(2))!;
    const e = await unavailable(t.m.ensureProject(bob, { id: 'x', slug: 'x', previewId: 'a'.repeat(16), createdAt: '' }));
    expect(e).toMatchObject({ reason: 'busy', retryAfterSec: 15 });
    expect(t.audit.entries.filter((a) => a.event === 'workspace-refused')).toHaveLength(1);
    // the refusal is audited at most once a minute
    await unavailable(t.m.ensureProject(bob, { id: 'x', slug: 'x', previewId: 'a'.repeat(16), createdAt: '' }));
    expect(t.audit.entries.filter((a) => a.event === 'workspace-refused')).toHaveLength(1);
    const op = t.m.start(bob);
    expect(op).toMatchObject({ kind: 'start', state: 'failed', error: { code: 'cloud-capacity' } });
  });

  it('refuses starts while MemAvailable is low, and with store-full while the disk is low', async () => {
    const t = setup();
    const alice = (await t.users.get(1))!;
    await t.m.hostStats(); // the first measurement is done
    t.mem.value = 1 * GIB;
    t.clock.advance(6000); // the probe is cached for 5 s
    expect((await unavailable(t.m.ensureProject(alice, await recordOrFake(t, 'synth')))).reason).toBe('busy');
    t.mem.value = 20 * GIB;
    t.mem.disk = 10 * GIB;
    t.clock.advance(6000);
    expect((await unavailable(t.m.ensureProject(alice, await recordOrFake(t, 'synth')))).reason).toBe('store-full');
    expect(t.wsd.ensures).toHaveLength(0);
  });

  it('reports a failed volume check, cleans nothing up it did not start, and does not retry for a while', async () => {
    const t = setup();
    t.wsd.hooks.ensure = async () => {
      throw Object.assign(new Error('e2fsck exit 4'), { code: 'cloud-volume-check-failed' });
    };
    const alice = (await t.users.get(1))!;
    const op = t.m.start(alice);
    await vi.waitFor(() => expect(t.m.status(1).status).toBe('failed'));
    expect(t.m.status(1).reason).toBe('volume-check-failed');
    expect(t.operations.get(op.id, 1)).toMatchObject({ state: 'failed', error: { code: 'cloud-volume-check-failed', message: 'Your workspace needs a check by the administrator' } });
    expect(t.wsd.stops).toHaveLength(0);
    t.clock.advance(30_000);
    const e = await unavailable(t.m.ensureProject(alice, await recordOrFake(t, 'synth')));
    expect(e.reason).toBe('volume-check-failed');
    expect(t.wsd.ensures).toHaveLength(1);
    // its own event (spec §13.5, §13.10), not workspace-failed
    expect(t.audit.entries.filter((a) => a.event === 'volume-check-failed')).toEqual([
      expect.objectContaining({ actor: { id: 1, login: 'alice' }, target: 'alice', result: 'failed' }),
    ]);
    expect(t.audit.entries.some((a) => a.event === 'workspace-failed')).toBe(false);
  });

  it('a workspace under maintenance on the host (wsd answers maintenance while a volume verb holds its lock): "under maintenance", busy, retried later', async () => {
    const t = setup();
    t.wsd.hooks.ensure = async () => {
      throw Object.assign(new Error('your workspace is under maintenance — try again in a few minutes'), { code: 'maintenance' });
    };
    const alice = (await t.users.get(1))!;
    const op = t.m.start(alice);
    await vi.waitFor(() => expect(t.m.status(1).status).toBe('failed'));
    expect(t.m.status(1).reason).toBe('maintenance');
    expect(t.operations.get(op.id, 1)).toMatchObject({ state: 'failed', error: { code: 'maintenance', message: expect.stringMatching(/under maintenance/) } });
    const e = await unavailable(t.m.ensureProject(alice, await recordOrFake(t, 'synth')));
    expect(e.reason).toBe('busy');
    expect(e.message).toMatch(/under maintenance/);
    expect(t.audit.entries.filter((a) => a.event.startsWith('workspace-')).map((a) => [a.event, a.reason])).toEqual([['workspace-refused', 'maintenance']]);
    expect(t.wsd.stops).toEqual([]);
    // a caller that waits for the start (ready) is told to come back in a minute
    const r = setup();
    r.wsd.hooks.ensure = t.wsd.hooks.ensure;
    await expect(r.m.ready((await r.users.get(1))!)).rejects.toMatchObject({ reason: 'busy', retryAfterSec: 60, message: expect.stringMatching(/under maintenance/) });
    // once the maintenance is over, the next start goes through
    t.wsd.hooks.ensure = undefined;
    t.clock.advance(11_000);
    expect((await unavailable(t.m.ensureProject(alice, await recordOrFake(t, 'synth')))).reason).toBe('starting');
    await untilRunning(t.m, 1);
  });

  it('every other wsd busy (no free network, too many connections, a stuck mount) is the busy page, never "under maintenance" (round 4, decision f)', async () => {
    for (const why of ['no free workspace network', 'too many connections', 'a leftover mount of workspace 1 could not be unmounted']) {
      const t = setup();
      t.wsd.hooks.ensure = async () => {
        throw Object.assign(new Error(why), { code: 'busy' });
      };
      const alice = (await t.users.get(1))!;
      const op = t.m.start(alice);
      await vi.waitFor(() => expect(t.m.status(1).status).toBe('failed'));
      expect(t.m.status(1).reason, why).toBe('busy');
      expect(t.operations.get(op.id, 1)).toMatchObject({ state: 'failed', error: { code: 'busy', message: 'halugraph is busy — try again in a moment' } });
      const e = await unavailable(t.m.ensureProject(alice, await recordOrFake(t, 'synth')));
      expect(e.reason).toBe('busy');
      expect(e.message).not.toMatch(/maintenance/);
      const r = setup();
      r.wsd.hooks.ensure = t.wsd.hooks.ensure;
      await expect(r.m.ready((await r.users.get(1))!)).rejects.toMatchObject({ reason: 'busy', retryAfterSec: 15, message: 'halugraph is busy — try again in a moment' });
      expect(t.audit.entries.filter((a) => a.event.startsWith('workspace-')).map((a) => [a.event, a.reason])).toEqual([['workspace-refused', 'capacity: wsd is busy']]);
      expect(t.wsd.stops).toEqual([]);
    }
  });

  it('audits the volume events wsd reports with the start: volume-created, volume-grown (spec §13.10)', async () => {
    const t = setup();
    const volumes: unknown[] = [{ created: true }, { grownToGb: 80 }, { created: true, grownToGb: 60 }, { grownToGb: -3, created: 'yes' }, 'junk', undefined];
    let n = 0;
    t.wsd.hooks.ensure = async (r) => {
      const volume = volumes[n++];
      return { host: '127.0.0.1', port: 17000 + r.seq, key: `key-${r.user}-${n}`, startedAt: '2026-10-01T10:00:00.000Z', version: '0.7.0', ...(volume !== undefined ? { volume } : {}) } as WorkspaceEndpoint;
    };
    const alice = (await t.users.get(1))!;
    for (let i = 0; i < volumes.length; i++) {
      t.m.start(alice);
      await untilRunning(t.m, 1);
      await t.m.stop(1, 'user');
      t.clock.advance(11_000);
    }
    expect(t.audit.entries.filter((a) => a.event.startsWith('volume-')).map((a) => [a.event, a.actor?.id, a.target, a.result, a.reason])).toEqual([
      ['volume-created', 1, 'alice', 'ok', '50 GiB'],
      ['volume-grown', 1, 'alice', 'ok', '→ 80 GiB'],
      ['volume-created', 1, 'alice', 'ok', '50 GiB'],
      ['volume-grown', 1, 'alice', 'ok', '→ 60 GiB'],
    ]);
  });

  it('a workspace that went away (stopped from the host CLI, crashed) cancels the user’s running operations', async () => {
    const t = setup();
    const failed: string[] = [];
    t.m.start((await t.users.get(1))!);
    await untilRunning(t.m, 1);
    const op = t.m.operationScope(1, (reason) => failed.push(reason));
    const bob = t.m.operationScope(2, (reason) => failed.push(`bob ${reason}`));
    t.wsd.running.delete(1);
    await t.m.reconcile();
    expect(t.m.status(1)).toMatchObject({ status: 'stopped', reason: 'gone' });
    expect(failed).toEqual(['gone']);
    expect(op.signal.aborted).toBe(true);
    expect(bob.signal.aborted).toBe(false);
    bob.done();
  });

  it('a stop that wsd could not do is "failed / stop-failed"; the next stop retries it and audits it as stopped', async () => {
    const t = setup();
    t.m.start((await t.users.get(1))!);
    await untilRunning(t.m, 1);
    let fail = true;
    t.wsd.hooks.stop = async () => {
      if (fail) throw new Error('wsd is restarting');
    };
    await t.m.stop(1, 'acl');
    expect(t.m.status(1)).toMatchObject({ status: 'failed', reason: 'stop-failed' });
    expect(t.audit.entries.some((a) => a.event === 'workspace-stopped')).toBe(false);
    fail = false;
    await t.m.stop(1, 'acl');
    expect(t.m.status(1)).toMatchObject({ status: 'stopped', reason: 'acl' });
    expect(t.wsd.stops).toEqual([
      { user: 1, reason: 'acl' },
      { user: 1, reason: 'acl' },
    ]);
    expect(t.audit.entries.filter((a) => a.event === 'workspace-stopped').map((a) => a.reason)).toEqual(['acl']);
  });

  it('a GitHub rename restarts a running project server, so its hosted info names the new login', async () => {
    const t = setup();
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    await untilRunning(t.m, 1);
    const rec = await record(t.users, 1, 'synth');
    await vi.waitFor(async () => expect(await t.m.ensureProject(alice, rec)).toMatchObject({ pathPrefix: '/p/synth' }));
    expect(t.supervisors[1].starts.map((s) => s.o.hosted.login)).toEqual(['alice']);
    const renamed = { ...alice, login: 'alice-renamed' };
    await vi.waitFor(async () => expect(await t.m.ensureProject(renamed, rec)).toMatchObject({ pathPrefix: '/p/synth' }));
    expect(t.supervisors[1].starts.map((s) => [s.o.hosted.login, s.o.hosted.basePath])).toEqual([
      ['alice', '/alice/synth'],
      ['alice-renamed', '/alice-renamed/synth'],
    ]);
    expect(t.supervisors[1].calls.filter((c) => c.method === 'stop').map((c) => c.args[0])).toEqual(['synth']);
    // the same login again: no restart
    await t.m.ensureProject(renamed, rec);
    expect(t.supervisors[1].starts).toHaveLength(2);
  });

  it('polls usage on its own interval when one is given (no idle tick needed)', async () => {
    const t = setup({ pollIntervalMs: 0, usageIntervalMs: 10 });
    t.m.start((await t.users.get(1))!);
    await untilRunning(t.m, 1);
    t.wsd.usageOf.set(1, { bytesUsed: 45 * GIB, bytesTotal: 50 * GIB, inodesUsed: 1, inodesTotal: 100 });
    await vi.waitFor(() => expect(t.m.usage(1)).toMatchObject({ level: 'warn' }), { timeout: 2000, interval: 5 });
    await t.m.close();
  });

  it('stops a workspace whose supervisor never answers (nothing is left running)', async () => {
    const sup = fakeSupervisor();
    sup.hooks.projects = async () => {
      throw new Error('ECONNREFUSED');
    };
    const t = setup({ supervisors: { 1: sup } });
    t.m.start((await t.users.get(1))!);
    await vi.waitFor(() => expect(t.m.status(1).status).toBe('failed'), { timeout: 3000 });
    expect(t.wsd.stops).toEqual([{ user: 1, reason: 'failed' }]);
  });

  it('a failed start whose clean-up stop fails is "failed / stop-failed", so the next stop (a revocation) retries it (round 4, decision c)', async () => {
    const sup = fakeSupervisor();
    sup.hooks.projects = async () => {
      throw new Error('ECONNREFUSED');
    };
    const t = setup({ supervisors: { 1: sup } });
    t.wsd.hooks.stop = async () => {
      throw new Error('wsd is restarting');
    };
    t.m.start((await t.users.get(1))!);
    await vi.waitFor(() => expect(t.m.status(1).status).toBe('failed'), { timeout: 3000 });
    expect(t.m.status(1)).toMatchObject({ status: 'failed', reason: 'stop-failed' });
    expect(t.wsd.running.has(1)).toBe(true);
    t.wsd.hooks.stop = undefined;
    await t.m.stop(1, 'acl');
    expect(t.wsd.running.has(1)).toBe(false);
    expect(t.m.status(1)).toMatchObject({ status: 'stopped', reason: 'acl' });
    expect(t.wsd.stops).toEqual([
      { user: 1, reason: 'failed' },
      { user: 1, reason: 'acl' },
    ]);
  });

  it('a lost ensure_workspace answer (wsd may have started it) is cleaned up with a stop; when that fails too, stop-failed (round 4, decision c)', async () => {
    const t = setup();
    t.wsd.hooks.ensure = async (r) => {
      // wsd started the container, then the answer was lost
      t.wsd.running.set(r.user, { user: r.user, seq: r.seq, endpoint: { host: '127.0.0.1', port: 17001, key: 'key-1-1', startedAt: '', version: '0.7.0' }, memoryBytes: 1, cpuPercent: 0 });
      throw Object.assign(new Error('wsd closed the connection without an answer to ensure_workspace'), { code: 'failed' });
    };
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    await vi.waitFor(() => expect(t.m.status(1).status).toBe('failed'));
    expect(t.wsd.stops).toEqual([{ user: 1, reason: 'failed' }]);
    expect(t.wsd.running.has(1)).toBe(false);
    expect(t.m.status(1).reason).toBe('failed');
    // the same, with wsd gone for the clean-up too
    const u = setup();
    u.wsd.hooks.ensure = async () => {
      throw new Error('wsd is not reachable');
    };
    u.wsd.hooks.stop = async () => {
      throw new Error('wsd is not reachable');
    };
    u.m.start((await u.users.get(1))!);
    await vi.waitFor(() => expect(u.m.status(1).status).toBe('failed'));
    expect(u.m.status(1)).toMatchObject({ status: 'failed', reason: 'stop-failed' });
  });

  it('a refusal from wsd starts nothing, so nothing is cleaned up (busy, maintenance, store, firewall, volume check)', async () => {
    for (const code of ['busy', 'maintenance', 'cloud-store-full', 'cloud-firewall-missing', 'cloud-volume-check-failed', 'cloud-capacity', 'bad-request', 'conflict', 'not-configured']) {
      const t = setup();
      t.wsd.hooks.ensure = async () => {
        throw Object.assign(new Error(`refused: ${code}`), { code });
      };
      t.m.start((await t.users.get(1))!);
      await vi.waitFor(() => expect(t.m.status(1).status).toBe('failed'));
      expect(t.wsd.stops, code).toEqual([]);
    }
  });

  it('starts at most once per user per 10 s', async () => {
    const t = setup();
    t.wsd.hooks.ensure = async () => {
      throw new Error('boom');
    };
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    await vi.waitFor(() => expect(t.m.status(1).status).toBe('failed'));
    const e = await unavailable(t.m.ensureProject(alice, await recordOrFake(t, 'synth')));
    expect(e.reason).toBe('failed');
    expect(e.retryAfterSec).toBeLessThanOrEqual(10);
    expect(t.wsd.ensures).toHaveLength(1);
    t.clock.advance(10_000);
    t.wsd.hooks.ensure = undefined;
    expect((await unavailable(t.m.ensureProject(alice, await recordOrFake(t, 'synth')))).reason).toBe('starting');
    await untilRunning(t.m, 1);
  });

  it('refuses users the ACL no longer allows', async () => {
    const t = setup({ aclOptions: { denied: [1] } });
    const e = await unavailable(t.m.ensureProject((await t.users.get(1))!, await recordOrFake(t, 'synth')));
    expect(e).toMatchObject({ reason: 'failed', message: 'your access was removed' });
    expect(t.wsd.ensures).toHaveLength(0);
  });

  it('stops after stop_after_min without activity, keeps a workspace with an active compile, and stops unattended ones', async () => {
    const t = setup();
    const alice = (await t.users.get(1))!;
    const statuses: string[] = [];
    t.m.onStatus((id, ws) => statuses.push(`${id}:${ws.status}:${ws.reason ?? ''}`));
    t.m.start(alice);
    await untilRunning(t.m, 1);
    t.clock.advance(29 * MIN);
    await t.m.tick();
    expect(t.m.status(1).status).toBe('running');
    // a compile keeps it running past 30 min…
    t.supervisors[1].hooks.activity = async () => ({
      lastActivityAt: null,
      projects: [{ slug: 'synth', activity: { lastIoAt: null, lastAgentActivityAt: null, compileActive: true, uiClients: 0 } }],
    });
    t.clock.advance(2 * MIN);
    await t.m.tick();
    expect(t.m.status(1).status).toBe('running');
    // …user activity keeps resetting the unattended clock…
    t.clock.advance(7 * 60 * MIN);
    t.m.noteUserActivity(1);
    t.clock.advance(60 * MIN);
    await t.m.tick();
    expect(t.m.status(1).status).toBe('running');
    // …but 8 h without the user stops it whatever the workspace reports
    t.clock.advance(7 * 60 * MIN);
    await t.m.tick();
    expect(t.m.status(1)).toMatchObject({ status: 'stopped', reason: 'unattended' });
    expect(t.wsd.stops).toEqual([{ user: 1, reason: 'unattended' }]);
    expect(t.audit.entries.find((a) => a.event === 'workspace-stopped')).toMatchObject({ reason: 'unattended', actor: { id: 1, login: 'alice' } });
    expect(statuses).toEqual(['1:starting:', '1:running:', '1:stopping:unattended', '1:stopped:unattended']);
  });

  it('stops an idle workspace (no activity of either kind for 30 min); an open page is not activity', async () => {
    const t = setup();
    t.m.start((await t.users.get(1))!);
    await untilRunning(t.m, 1);
    t.supervisors[1].hooks.activity = async () => ({
      lastActivityAt: null,
      projects: [{ slug: 'synth', activity: { lastIoAt: null, lastAgentActivityAt: null, compileActive: false, uiClients: 2 } }],
    });
    t.clock.advance(30 * MIN);
    await t.m.tick();
    expect(t.m.status(1)).toMatchObject({ status: 'stopped', reason: 'idle' });
  });

  it('polls usage while running and audits rising thresholds; hostLowOnDisk only for sparse images', async () => {
    const t = setup({ config: testConfig({ store: { ...testConfig().store, preallocate: false } }) });
    t.m.start((await t.users.get(1))!);
    await untilRunning(t.m, 1);
    t.wsd.usageOf.set(1, { bytesUsed: 45 * GIB, bytesTotal: 50 * GIB, inodesUsed: 1, inodesTotal: 100 });
    await t.m.tick();
    expect(t.m.usage(1)).toMatchObject({ level: 'warn', ratio: 0.9, quotaBytes: 50 * GIB });
    t.wsd.usageOf.set(1, { bytesUsed: 49.5 * GIB, bytesTotal: 50 * GIB, inodesUsed: 1, inodesTotal: 100 });
    await t.m.tick();
    expect(t.m.usage(1)?.level).toBe('full');
    expect(t.audit.entries.filter((a) => a.event === 'usage-threshold').map((a) => a.reason)).toEqual(['warn (90 %)', 'full (99 %)']);
    expect(t.m.hostLowOnDisk()).toBe(false);
    t.mem.disk = 50 * GIB;
    await t.m.tick();
    expect(t.m.hostLowOnDisk()).toBe(true);
    const pre = setup();
    pre.mem.disk = 1;
    await pre.m.tick();
    expect(pre.m.hostLowOnDisk()).toBe(false);
  });

  describe('(agent compiles) the disk state pushed to the supervisor (PUT /control/disk, spec §13.5)', () => {
    const sparse = () => testConfig({ store: { ...testConfig().store, preallocate: false } });
    const iso = (t: number) => new Date(t).toISOString();
    const diskLogs = (logs: string[]) => logs.filter((l) => l.includes('PUT /control/disk'));

    it('right after a start, after every usage poll (the numbers), and whenever the host\'s low-disk state flips — both ways', async () => {
      const t = setup({ config: sparse() });
      const sup = t.supervisors[1];
      t.wsd.usageOf.set(1, { bytesUsed: 45 * GIB, bytesTotal: 50 * GIB, inodesUsed: 1, inodesTotal: 100 });
      t.m.start((await t.users.get(1))!);
      await untilRunning(t.m, 1);
      // right after the start: the first measurement and the host
      await vi.waitFor(() => expect(sup.disks).toHaveLength(1), { timeout: 2000, interval: 5 });
      expect(sup.disks[0]).toEqual({ level: 'warn', usedBytes: 45 * GIB, quotaBytes: 50 * GIB, hostLow: false, measuredAt: iso(t.clock.now()) });
      // every usage poll: the new numbers
      t.clock.advance(MIN);
      t.wsd.usageOf.set(1, { bytesUsed: 49.5 * GIB, bytesTotal: 50 * GIB, inodesUsed: 1, inodesTotal: 100 });
      await t.m.tick();
      await vi.waitFor(() => expect(sup.disks).toHaveLength(2), { timeout: 2000, interval: 5 });
      expect(sup.disks[1]).toEqual({ level: 'full', usedBytes: 49.5 * GIB, quotaBytes: 50 * GIB, hostLow: false, measuredAt: iso(t.clock.now()) });
      // the host gets low on disk (outside a tick: the admin page's probe) → pushed at once
      t.mem.disk = 50 * GIB;
      t.clock.advance(6000);
      await t.m.hostStats();
      expect(t.m.hostLowOnDisk()).toBe(true);
      await vi.waitFor(() => expect(sup.disks).toHaveLength(3), { timeout: 2000, interval: 5 });
      expect(sup.disks[2]).toMatchObject({ level: 'full', hostLow: true });
      // no flip → no push
      t.clock.advance(6000);
      await t.m.hostStats();
      await new Promise((r) => setTimeout(r, 30));
      expect(sup.disks).toHaveLength(3);
      // and back
      t.mem.disk = 500 * GIB;
      t.clock.advance(6000);
      await t.m.hostStats();
      await vi.waitFor(() => expect(sup.disks).toHaveLength(4), { timeout: 2000, interval: 5 });
      expect(sup.disks[3]).toMatchObject({ level: 'full', hostLow: false });
      // only running workspaces get it
      expect(t.supervisors[2].disks).toEqual([]);
    });
    it('a start pushes even before the volume could be measured (all null: the project server measures it then)', async () => {
      const t = setup({ config: sparse() });
      t.mem.disk = 120 * GIB;
      await t.m.tick();
      t.m.start((await t.users.get(1))!);
      await untilRunning(t.m, 1);
      await vi.waitFor(() => expect(t.supervisors[1].disks).toHaveLength(1), { timeout: 2000, interval: 5 });
      expect(t.supervisors[1].disks[0]).toEqual({ level: null, usedBytes: null, quotaBytes: null, hostLow: false, measuredAt: null });
    });
    it('a supervisor older than the route (404 outdated): skipped and logged once until the workspace restarts; other failures are retried', async () => {
      const t = setup();
      const sup = t.supervisors[1];
      let attempts = 0;
      sup.hooks.disk = async () => {
        attempts++;
        throw new FakeHttpFailure(404, 'the workspace is older than the disk state route', 'outdated');
      };
      const alice = (await t.users.get(1))!;
      t.m.start(alice);
      await untilRunning(t.m, 1);
      await vi.waitFor(() => expect(attempts).toBe(1), { timeout: 2000, interval: 5 });
      await t.m.tick();
      await t.m.tick();
      await new Promise((r) => setTimeout(r, 30));
      expect(attempts).toBe(1);
      expect(diskLogs(t.logs)).toHaveLength(1);
      expect(diskLogs(t.logs)[0]).toMatch(/alice.*older/);
      // a restart (a new image) asks again
      await t.m.stop(1, 'user');
      sup.hooks.disk = undefined;
      t.clock.advance(MIN);
      t.m.start(alice);
      await untilRunning(t.m, 1);
      await vi.waitFor(() => expect(sup.disks).toHaveLength(1), { timeout: 2000, interval: 5 });
      // another failure (the workspace busy, a timeout) is logged and tried again at the next poll
      sup.hooks.disk = async () => {
        throw new FakeHttpFailure(500, 'the supervisor failed');
      };
      await t.m.tick();
      await vi.waitFor(() => expect(diskLogs(t.logs).filter((l) => l.includes('could not'))).toHaveLength(1), { timeout: 2000, interval: 5 });
      sup.hooks.disk = undefined;
      await t.m.tick();
      await vi.waitFor(() => expect(sup.disks).toHaveLength(2), { timeout: 2000, interval: 5 });
      expect(diskLogs(t.logs).filter((l) => l.includes('could not'))).toHaveLength(1);
    });
    it('one push at a time per workspace, and the last one carries the newest state (pushes asked for meanwhile are merged)', async () => {
      const t = setup({ config: sparse() });
      const sup = t.supervisors[1];
      let inFlight = 0;
      let most = 0;
      let release!: () => void;
      let gate: Promise<void> = new Promise((r) => (release = r));
      sup.hooks.disk = async () => {
        inFlight++;
        most = Math.max(most, inFlight);
        await gate;
        inFlight--;
      };
      t.wsd.usageOf.set(1, { bytesUsed: 10 * GIB, bytesTotal: 50 * GIB, inodesUsed: 1, inodesTotal: 100 });
      t.m.start((await t.users.get(1))!);
      await untilRunning(t.m, 1);
      await vi.waitFor(() => expect(inFlight).toBe(1), { timeout: 2000, interval: 5 });
      // while the first push hangs: two polls and a flip
      t.wsd.usageOf.set(1, { bytesUsed: 49.5 * GIB, bytesTotal: 50 * GIB, inodesUsed: 1, inodesTotal: 100 });
      const ticks = [t.m.tick()];
      t.mem.disk = 50 * GIB;
      t.clock.advance(6000);
      await t.m.hostStats();
      ticks.push(t.m.tick());
      gate = Promise.resolve();
      release();
      await Promise.all(ticks);
      await vi.waitFor(() => expect(sup.disks.at(-1)).toMatchObject({ hostLow: true }), { timeout: 2000, interval: 5 });
      await vi.waitFor(() => expect(inFlight).toBe(0), { timeout: 2000, interval: 5 });
      expect(most).toBe(1);
      expect(sup.disks.length).toBeLessThanOrEqual(3);
      expect(sup.disks.at(-1)).toMatchObject({ level: 'full', usedBytes: 49.5 * GIB, hostLow: true });
    });

    /** A fake supervisor per workspace address: each start or re-attach gets its own client, as in production. */
    const perEndpoint = (sups: Record<string, FakeSupervisor>) => (e: WorkspaceEndpoint): FakeSupervisor => {
      const s = sups[e.key];
      if (!s) throw new Error(`no fake supervisor for ${e.key}`);
      return s;
    };

    it('a push of the client before a restart that fails as outdated afterwards never marks the new workspace outdated', async () => {
      const before = fakeSupervisor();
      const after = fakeSupervisor();
      const t = setup({ supervisorClient: perEndpoint({ 'key-1-1': before, 'key-1-2': after }) });
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let attempts = 0;
      before.hooks.disk = async () => {
        attempts++;
        await held;
        throw new FakeHttpFailure(404, 'the workspace is older than the disk state route', 'outdated');
      };
      const alice = (await t.users.get(1))!;
      t.m.start(alice);
      await untilRunning(t.m, 1);
      await vi.waitFor(() => expect(attempts).toBe(1), { timeout: 2000, interval: 5 });
      // the first workspace's push hangs; the workspace restarts (a new image with the route) meanwhile
      await t.m.stop(1, 'user');
      t.clock.advance(MIN);
      t.m.start(alice);
      await untilRunning(t.m, 1);
      expect(t.m.supervisor(1)).toBe(after);
      // only now the old push fails: it is the old client's, not the new workspace's
      release();
      await vi.waitFor(() => expect(after.disks).toHaveLength(1), { timeout: 2000, interval: 5 });
      await t.m.tick();
      await vi.waitFor(() => expect(after.disks).toHaveLength(2), { timeout: 2000, interval: 5 });
      expect(diskLogs(t.logs)).toEqual([]);
    });
    it('a workspace re-attached at a new address (wsd restarted it) is pushed again after an outdated mark', async () => {
      const old = fakeSupervisor({}, { preDisk: true });
      const renewed = fakeSupervisor();
      const t = setup({ supervisorClient: perEndpoint({ 'key-1-1': old, 'key-1-9': renewed }) });
      t.m.start((await t.users.get(1))!);
      await untilRunning(t.m, 1);
      await vi.waitFor(() => expect(diskLogs(t.logs)).toHaveLength(1), { timeout: 2000, interval: 5 });
      expect(diskLogs(t.logs)[0]).toMatch(/alice.*older/);
      // wsd now runs the workspace at another address (with a newer image): the next tick re-attaches and pushes
      t.wsd.running.set(1, {
        user: 1,
        seq: 1,
        endpoint: { host: '10.213.0.2', port: 7070, key: 'key-1-9', startedAt: '2026-10-01T11:00:00.000Z', version: t.config.version },
        memoryBytes: 1,
        cpuPercent: 0,
      });
      await t.m.tick();
      expect(t.m.supervisor(1)).toBe(renewed);
      await vi.waitFor(() => expect(renewed.disks).toHaveLength(1), { timeout: 2000, interval: 5 });
      expect(diskLogs(t.logs)).toHaveLength(1);
    });
    it('the separate usage poll (usageIntervalMs, no idle tick) pushes the new numbers too', async () => {
      const t = setup({ pollIntervalMs: 0, usageIntervalMs: 10 });
      const sup = t.supervisors[1];
      try {
        t.m.start((await t.users.get(1))!);
        await untilRunning(t.m, 1);
        await vi.waitFor(() => expect(sup.disks.length).toBeGreaterThanOrEqual(1), { timeout: 2000, interval: 5 });
        t.wsd.usageOf.set(1, { bytesUsed: 49.5 * GIB, bytesTotal: 50 * GIB, inodesUsed: 1, inodesTotal: 100 });
        await vi.waitFor(() => expect(sup.disks.at(-1)).toMatchObject({ level: 'full', usedBytes: 49.5 * GIB, quotaBytes: 50 * GIB }), { timeout: 2000, interval: 5 });
      } finally {
        await t.m.close();
      }
    });
  });

  it('re-attaches to running workspaces after a restart (wsd status) and notices workspaces that went away', async () => {
    const t = setup();
    t.wsd.running.set(1, {
      user: 1,
      seq: 1,
      endpoint: { host: '10.213.0.2', port: 7070, key: 'key-1-9', startedAt: '2026-10-01T09:00:00.000Z', version: '0.6.9' },
    });
    t.supervisors[1].projectsBySlug.get('synth')!.running = true;
    await t.m.reconcile();
    expect(t.m.status(1)).toMatchObject({ status: 'running', version: '0.6.9', outdated: true });
    expect(t.m.peekProject(1, 'synth')).toMatchObject({ host: '10.213.0.2', port: 7070, key: 'key-1-9', terminalToken: token43('synth') });
    expect(t.m.supervisor(1)).toBe(t.supervisors[1]);
    // a gateway restart is not activity: the idle clock counts from the re-attach
    t.wsd.running.clear();
    await t.m.reconcile();
    expect(t.m.status(1)).toMatchObject({ status: 'stopped', reason: 'gone' });
    expect(t.m.peekProject(1, 'synth')).toBeNull();
  });

  it('ignores malformed wsd status rows and unknown users', async () => {
    const t = setup();
    t.wsd.hooks.status = async () => [
      { user: 1, seq: 1, endpoint: { host: '', port: 0, key: '', startedAt: '', version: '' } },
      { user: 99, seq: 9, endpoint: { host: '10.0.0.1', port: 7070, key: 'k', startedAt: 'x', version: 'v' } },
      null as never,
    ];
    await t.m.reconcile();
    expect(t.m.status(1).status).toBe('stopped');
    expect(t.m.status(99).status).toBe('stopped');
    expect(t.logs.some((l) => l.includes('unknown user 99'))).toBe(true);
  });

  it('stops on request (stopping → stopped), aborting a start in progress', async () => {
    const t = setup();
    let release!: () => void;
    t.wsd.hooks.ensure = (r, signal) =>
      new Promise((resolve, reject) => {
        release = () => resolve({ host: '127.0.0.1', port: 17001, key: 'key-1-1', startedAt: '2026-10-01T10:00:00.000Z', version: '0.7.0' });
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const op = t.m.start((await t.users.get(1))!);
    expect(t.m.status(1).status).toBe('starting');
    await t.m.stop(1, 'user');
    expect(t.m.status(1)).toMatchObject({ status: 'stopped', reason: 'user' });
    expect(t.operations.get(op.id, 1)?.state).toBe('failed');
    expect(t.wsd.stops).toEqual([{ user: 1, reason: 'user' }]);
    release();
  });

  it('restarts a workspace as an operation', async () => {
    const t = setup();
    const alice = (await t.users.get(1))!;
    t.m.start(alice);
    await untilRunning(t.m, 1);
    t.clock.advance(5000);
    const early = t.m.restart(alice);
    expect(early).toMatchObject({ kind: 'restart' });
    await vi.waitFor(() => expect(t.operations.get(early.id, 1)).toMatchObject({ state: 'failed', error: { code: 'busy' } }));
    await expect(t.m.restartNow(alice)).rejects.toMatchObject({ reason: 'busy', retryAfterSec: 5 });
    expect(t.wsd.stops).toHaveLength(0);
    t.clock.advance(10_000);
    const op = t.m.restart(alice);
    await vi.waitFor(() => expect(t.operations.get(op.id, 1)?.state).toBe('done'));
    expect(t.wsd.stops).toEqual([{ user: 1, reason: 'restart' }]);
    expect(t.wsd.ensures).toHaveLength(2);
  });

  it('a stop (and a revocation through it) cancels the user\'s running operations, not other users\'', async () => {
    const t = setup();
    const failed: string[] = [];
    const a = t.m.operationScope(1, (reason) => failed.push(`a ${reason}`));
    const b = t.m.operationScope(1, (reason) => failed.push(`b ${reason}`));
    const bob = t.m.operationScope(2, (reason) => failed.push(`bob ${reason}`));
    b.done(); // ended before the stop: left alone
    await t.m.stop(1, 'acl');
    expect(failed).toEqual(['a acl']);
    expect(a.signal.aborted).toBe(true);
    expect(b.signal.aborted).toBe(false);
    expect(bob.signal.aborted).toBe(false);
    // once cancelled, a later stop does not cancel it again; a new operation is cancelled by the next stop
    const c = t.m.operationScope(1, (reason) => failed.push(`c ${reason}`));
    await t.m.stop(1, 'user');
    expect(failed).toEqual(['a acl', 'c user']);
    expect(c.signal.aborted).toBe(true);
    bob.done();
  });

  it('audits refused starts with the reasons of spec §13.10 (capacity, firewall, store)', async () => {
    const config = testConfig({ capacity: { maxRunningWorkspaces: 1, maxCommittedMemoryGb: 36, minMemAvailableGb: 3, maxConcurrentJobs: 2 } });
    const t = setup({ config });
    t.m.start((await t.users.get(1))!);
    await untilRunning(t.m, 1);
    const bob = (await t.users.get(2))!;
    await unavailable(t.m.ensureProject(bob, { id: 'x', slug: 'x', previewId: 'a'.repeat(16), createdAt: '' }));
    expect(t.audit.entries.find((a) => a.event === 'workspace-refused')?.reason).toMatch(/^capacity\b/);
    // wsd refuses: the firewall is incomplete, the store is over its budget
    const u = setup();
    u.wsd.hooks.ensure = async () => {
      throw Object.assign(new Error('a rule is missing'), { code: 'cloud-firewall-missing' });
    };
    u.m.start((await u.users.get(1))!);
    await vi.waitFor(() => expect(u.m.status(1).status).toBe('failed'));
    u.wsd.hooks.ensure = async () => {
      throw Object.assign(new Error('over budget'), { code: 'cloud-store-full' });
    };
    u.m.start((await u.users.get(2))!);
    await vi.waitFor(() => expect(u.m.status(2).status).toBe('failed'));
    expect(u.audit.entries.filter((a) => a.event === 'workspace-refused').map((a) => [a.target, a.result, a.reason])).toEqual([
      ['alice', 'refused', 'firewall'],
      ['bob', 'refused', 'store'],
    ]);
    expect(u.audit.entries.filter((a) => a.event === 'workspace-failed')).toEqual([]);
  });

  it('close() never stops workspaces', async () => {
    const t = setup();
    t.m.start((await t.users.get(1))!);
    await untilRunning(t.m, 1);
    await t.m.close();
    expect(t.wsd.stops).toHaveLength(0);
  });

  it('serializes project mutations per user', async () => {
    const t = setup();
    const order: string[] = [];
    const slow = t.m.withProjects(1, async () => {
      order.push('a1');
      await new Promise((r) => setTimeout(r, 20));
      order.push('a2');
    });
    const fast = t.m.withProjects(1, async () => {
      order.push('b');
    });
    const other = t.m.withProjects(2, async () => {
      order.push('c');
    });
    await Promise.all([slow, fast, other]);
    expect(order.indexOf('b')).toBeGreaterThan(order.indexOf('a2'));
    expect(order.indexOf('c')).toBeLessThan(order.indexOf('a2'));
    // a failing body does not wedge the lock
    await expect(t.m.withProjects(1, async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await t.m.withProjects(1, async () => 5)).toBe(5);
  });
});

async function recordOrFake(t: ReturnType<typeof setup>, slug: string): Promise<ProjectRecord> {
  try {
    return await record(t.users, 1, slug);
  } catch {
    return { id: '0123456789ab', slug, previewId: 'a'.repeat(16), createdAt: '' };
  }
}
