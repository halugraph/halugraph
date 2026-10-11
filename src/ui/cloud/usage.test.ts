import type { CloudUsage, TerminalInfo } from '../../shared/types';
import { ApiRequestError } from '../api/client';
import { useStore } from '../state/store';
import { makeCloudMe, makeServerState, T0 } from '../test/fixtures';
import { resetUiForTests, useUi } from '../state/ui';
import { reportSessionEnd, resetCloudSessionForTests } from './session';
import type { CloudProject, CloudPublishInfo, CloudSite } from '../../shared/cloudApi';
import { AI_ME_POLL_MS, formatGb, isCloudMe, isCloudPublishInfo, isCloudSite, ME_POLL_MS, refreshMe, refreshMeIfStale, resetCloudMeForTests, startAiMePolling, startMePolling, usageNotice, useCloudMe } from './usage';
import type { CloudClient } from './client';

const GB = 2 ** 30;
const usage = (ratio: number, level?: CloudUsage['level']): CloudUsage => ({
  usedBytes: Math.round(ratio * 50 * GB),
  quotaBytes: 50 * GB,
  ratio,
  level: level ?? (ratio >= 0.98 ? 'full' : ratio >= 0.95 ? 'critical' : ratio >= 0.8 ? 'warn' : 'ok'),
  measuredAt: T0,
});

function fakeClient(me: () => Promise<unknown>): CloudClient {
  return { me: vi.fn(me), restartWorkspace: vi.fn(), operation: vi.fn() } as unknown as CloudClient;
}

beforeEach(() => {
  resetCloudMeForTests();
  resetCloudSessionForTests();
  resetUiForTests();
});

describe('usageNotice (spec §13.5: < 80 % nothing, warn, critical, full)', () => {
  it('says nothing below 80 % or without a measurement', () => {
    expect(usageNotice(null)).toBeNull();
    expect(usageNotice(usage(0.1))).toBeNull();
    expect(usageNotice(usage(0.799))).toBeNull();
  });
  it('warns at 80 %', () => {
    expect(usageNotice(usage(0.84))).toEqual({ level: 'warn', text: 'Your workspace is 84 % full (42 of 50 GB).' });
  });
  it('is critical at 95 % with what to delete', () => {
    const n = usageNotice(usage(0.96))!;
    expect(n.level).toBe('critical');
    expect(n.text).toBe('Your workspace is almost full: 96 % (48 of 50 GB). Delete old compiles (Compiles panel) or projects (dashboard), or empty the trash.');
  });
  it('is full at 98 %: uploads, compiles and pulls are refused', () => {
    const n = usageNotice(usage(0.99))!;
    expect(n.level).toBe('full');
    expect(n.text).toMatch(/^Your workspace is full \(49.5 of 50 GB\): uploads, compiles and pulls are refused\./);
  });
  it('trusts the ratio over a level that contradicts it, and survives garbage', () => {
    expect(usageNotice({ ...usage(0.9), level: 'ok' })?.level).toBe('warn');
    expect(usageNotice({ ...usage(0.5), level: 'full' })).toBeNull();
    expect(usageNotice({ ...usage(0.5), ratio: Number.NaN })).toBeNull();
    expect(usageNotice({ usedBytes: 'x', quotaBytes: 1, ratio: 0.99 } as unknown as CloudUsage)?.level).toBe('full');
  });
  it('counts inodes too (the higher ratio): a nearly full inode table warns', () => {
    expect(usageNotice({ ...usage(0.1), inodesUsed: 90, inodesTotal: 100, ratio: 0.9 })?.text).toBe('Your workspace is 90 % full (5 of 50 GB).');
  });
  it('formatGb', () => {
    expect(formatGb(0)).toBe('0');
    expect(formatGb(4.25 * GB)).toBe('4.3');
    expect(formatGb(42 * GB)).toBe('42');
    expect(formatGb(49.5 * GB)).toBe('49.5');
    expect(formatGb(-1)).toBe('0');
  });
});

describe('refreshMe', () => {
  it('stores the answer', async () => {
    const me = makeCloudMe();
    await refreshMe(fakeClient(async () => me));
    expect(useCloudMe.getState().me).toBe(me);
    expect(useCloudMe.getState().error).toBeNull();
  });
  it('keeps the last good answer on failure and records the error', async () => {
    const me = makeCloudMe();
    await refreshMe(fakeClient(async () => me));
    await refreshMe(
      fakeClient(async () => {
        throw new ApiRequestError(0, { error: 'down' });
      }),
    );
    expect(useCloudMe.getState().me).toBe(me);
    expect(useCloudMe.getState().error).toBe('down');
  });
  it('refuses a malformed answer', async () => {
    await refreshMe(fakeClient(async () => ({ user: 1 })));
    expect(useCloudMe.getState().me).toBeNull();
    expect(isCloudMe(makeCloudMe())).toBe(true);
    expect(isCloudMe({ ...makeCloudMe(), workspace: null })).toBe(false);
  });
  it('a critical or full disk shows a toast at the first load only; warn shows none', async () => {
    await refreshMe(fakeClient(async () => makeCloudMe({ usage: usage(0.85) })));
    expect(useUi.getState().toasts).toHaveLength(0);
    resetCloudMeForTests();
    await refreshMe(fakeClient(async () => makeCloudMe({ usage: usage(0.97) })));
    await refreshMe(fakeClient(async () => makeCloudMe({ usage: usage(0.97) })));
    expect(useUi.getState().toasts).toHaveLength(1);
    expect(useUi.getState().toasts[0]).toMatchObject({ level: 'warning', title: 'Workspace almost full' });
  });
  it('does nothing once the session ended', async () => {
    reportSessionEnd('signed-out');
    const client = fakeClient(async () => makeCloudMe());
    await refreshMe(client);
    expect(client.me).not.toHaveBeenCalled();
  });
});

describe('startMePolling', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('asks at once, then every ME_POLL_MS; stops when told or when the session ends', async () => {
    const client = fakeClient(async () => makeCloudMe());
    const stop = startMePolling(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.me).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ME_POLL_MS);
    expect(client.me).toHaveBeenCalledTimes(2);
    reportSessionEnd('workspace-stopped');
    await vi.advanceTimersByTimeAsync(ME_POLL_MS * 3);
    expect(client.me).toHaveBeenCalledTimes(2);
    stop();
  });

  it('never starts after the session ended', async () => {
    reportSessionEnd('signed-out');
    const client = fakeClient(async () => makeCloudMe());
    const stop = startMePolling(client);
    await vi.advanceTimersByTimeAsync(ME_POLL_MS * 2);
    expect(client.me).not.toHaveBeenCalled();
    stop();
  });

  it('stop() ends the loop', async () => {
    const client = fakeClient(async () => makeCloudMe());
    const stop = startMePolling(client);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    await vi.advanceTimersByTimeAsync(ME_POLL_MS * 3);
    expect(client.me).toHaveBeenCalledTimes(1);
  });
});

/** *(Publishing, spec §13.13)* `me.publish` and `projects[].site` are what the Publish button and dialog act on. */
describe('isCloudMe — publishing', () => {
  const site = (patch: Partial<CloudSite> = {}): CloudSite => ({
    projectId: '0123456789ab',
    slug: 'neon-synth',
    url: 'https://skmp.halugraph.cc/neon-synth/',
    compile: '20260928-120000',
    publishedAt: T0,
    bytes: 1234,
    files: 3,
    isDefault: false,
    ...patch,
  });
  const publish = (patch: Partial<CloudPublishInfo> = {}): CloudPublishInfo => ({
    domain: 'halugraph.cc',
    siteUrl: 'https://skmp.halugraph.cc/',
    maxSites: 10,
    maxSiteBytes: 100 * 2 ** 20,
    maxSiteFiles: 5000,
    usedBytes: 1234,
    sites: [site()],
    ...patch,
  });
  const project = (patch: Partial<CloudProject> = {}): CloudProject => ({
    id: '0123456789ab',
    slug: 'neon-synth',
    createdAt: T0,
    url: 'https://halugraph.com/skmp/neon-synth/',
    previewBaseUrl: 'https://abcdefghijklmnop.halugraph-preview.com/preview/',
    running: true,
    ...patch,
  });

  it('accepts a me without publishing (off), and every well-formed publishing field', () => {
    expect(isCloudMe(makeCloudMe())).toBe(true);
    expect(isCloudMe(makeCloudMe({ publish: publish() }))).toBe(true);
    const full = publish({
      problem: { code: 'blocked', text: 'The administrator turned publishing off for your account. Your published sites are offline.' },
      defaultProjectId: '0123456789ab',
      defaultTopNames: ['assets', 'index.html'],
      sites: [site({ isDefault: true, skipped: 2, shadowed: ['assets'] }), site({ projectId: 'ba9876543210', slug: 'old', url: undefined, notServed: 'project-gone' })],
    });
    expect(isCloudMe(makeCloudMe({ publish: full, projects: [project({ site: site() }), project({ id: 'x', slug: 'y' })] }))).toBe(true);
    expect(isCloudMe(makeCloudMe({ publish: publish({ siteUrl: undefined, problem: { code: 'login', text: 'You can\'t publish: …' } }) }))).toBe(true);
  });

  it('refuses a malformed publish (the button and dialog would act on it)', () => {
    const bad: unknown[] = [
      null,
      [],
      'halugraph.cc',
      { ...publish(), domain: 3 },
      { ...publish(), siteUrl: 7 },
      { ...publish(), maxSites: '10' },
      { ...publish(), maxSiteBytes: Number.NaN },
      { ...publish(), maxSiteFiles: undefined },
      { ...publish(), usedBytes: -Infinity },
      { ...publish(), sites: undefined },
      { ...publish(), sites: [{}] },
      { ...publish(), sites: 'x' },
      { ...publish(), problem: { code: 'nope', text: 'x' } },
      { ...publish(), problem: { code: 'blocked' } },
      { ...publish(), problem: 'blocked' },
      { ...publish(), defaultProjectId: 12 },
      { ...publish(), defaultTopNames: [1] },
      { ...publish(), defaultTopNames: 'assets' },
    ];
    for (const b of bad) {
      expect(isCloudPublishInfo(b), JSON.stringify(b)).toBe(false);
      expect(isCloudMe({ ...makeCloudMe(), publish: b }), JSON.stringify(b)).toBe(false);
    }
  });

  it('refuses a malformed site, in me.publish.sites or in a project', () => {
    const bad: unknown[] = [
      null,
      { ...site(), projectId: 1 },
      { ...site(), slug: null },
      { ...site(), url: 5 },
      { ...site(), compile: undefined },
      { ...site(), publishedAt: 0 },
      { ...site(), bytes: '1' },
      { ...site(), files: Number.POSITIVE_INFINITY },
      { ...site(), skipped: 'two' },
      { ...site(), isDefault: 'yes' },
      { ...site(), shadowed: 'assets' },
      { ...site(), shadowed: [null] },
      { ...site(), notServed: 'gone' },
    ];
    for (const b of bad) {
      expect(isCloudSite(b), JSON.stringify(b)).toBe(false);
      expect(isCloudMe({ ...makeCloudMe(), projects: [{ ...project(), site: b }] }), JSON.stringify(b)).toBe(false);
      expect(isCloudMe({ ...makeCloudMe(), publish: { ...publish(), sites: [b] } }), JSON.stringify(b)).toBe(false);
    }
    expect(isCloudMe({ ...makeCloudMe(), projects: 'x' })).toBe(false);
    expect(isCloudMe({ ...makeCloudMe(), projects: [null] })).toBe(false);
  });

  // *(featured, spec §13.16)* the Publish dialog shows the chip and the sentences from `site.featured`
  it('accepts a well-formed featured: the Featured page and the optional hero, waiting and textCard marks', () => {
    const url = 'https://halugraph.cc/';
    for (const featured of [{ url }, { url, hero: true as const }, { url, waiting: true as const }, { url, hero: true as const, textCard: true as const }]) {
      expect(isCloudSite(site({ featured })), JSON.stringify(featured)).toBe(true);
      expect(isCloudMe(makeCloudMe({ publish: publish({ sites: [site({ featured })] }), projects: [project({ site: site({ featured }) })] })), JSON.stringify(featured)).toBe(true);
    }
  });

  it('refuses a malformed featured (a mark other than true, no address, not an object)', () => {
    const url = 'https://halugraph.cc/';
    const bad: unknown[] = [null, 'yes', true, [], {}, { url: 3 }, { url, hero: 'true' }, { url, hero: false }, { url, waiting: 1 }, { url, textCard: {} }];
    for (const featured of bad) {
      expect(isCloudSite({ ...site(), featured }), JSON.stringify(featured)).toBe(false);
      expect(isCloudMe({ ...makeCloudMe(), publish: { ...publish(), sites: [{ ...site(), featured }] } }), JSON.stringify(featured)).toBe(false);
    }
  });

  it('a refused answer keeps the last good one (the Publish button does not flicker away)', async () => {
    const good = makeCloudMe({ publish: publish() });
    await refreshMe(fakeClient(async () => good));
    await refreshMe(fakeClient(async () => ({ ...good, publish: { ...publish(), sites: 'x' } })));
    expect(useCloudMe.getState().me).toBe(good);
    expect(useCloudMe.getState().error).toBe('unexpected answer from the gateway');
  });
});

// ---------------------------------------------------------------------------
// *(halugraph AI, spec §13.17 The launcher)*
// ---------------------------------------------------------------------------

describe('(halugraph AI) me.ai', () => {
  const AI = { model: 'gemini-3.8-flash', usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' };

  it('a well-formed ai is kept (with its problem and lastError)', async () => {
    const ai = { ...AI, problem: { code: 'budget-user' as const, text: 'used up' }, lastError: { code: 'budget-request', text: 'too much', at: '2026-10-11T10:05:00.000Z' } };
    expect(isCloudMe(makeCloudMe({ ai }))).toBe(true);
    await refreshMe(fakeClient(async () => makeCloudMe({ ai })));
    expect(useCloudMe.getState().me?.ai).toEqual(ai);
  });

  it('a malformed ai is dropped, the rest of the answer kept (never a whole answer refused for it)', async () => {
    for (const bad of [
      'x',
      { ...AI, model: 'Gemini' },
      { ...AI, usedMicroUsd: -1 },
      { ...AI, resetsAt: 'tomorrow' },
      { ...AI, problem: { code: 'other', text: 'x' } },
      { ...AI, lastError: { code: 'budget-user', text: 'x', at: 'yesterday' } },
      { ...AI, lastError: { code: 'nope', text: 'x', at: '2026-10-11T10:05:00.000Z' } },
    ]) {
      const answer = { ...makeCloudMe({ usage: usage(0.5) }), ai: bad };
      expect(isCloudMe(answer), JSON.stringify(bad)).toBe(true);
      await refreshMe(fakeClient(async () => answer));
      const me = useCloudMe.getState().me!;
      expect(me, JSON.stringify(bad)).not.toHaveProperty('ai');
      expect(me.usage, JSON.stringify(bad)).toEqual(usage(0.5));
      expect(useCloudMe.getState().error).toBeNull();
    }
  });
});

describe('(halugraph AI) the 60 s poll while a halugraph AI terminal runs (AI_ME_POLL_MS)', () => {
  const initialStore = useStore.getState();
  const aiTerm = (patch: Partial<TerminalInfo> = {}): TerminalInfo => ({
    id: 't1',
    title: 'OpenCode · halugraph AI',
    kind: 'agent',
    agent: 'opencode',
    ai: 'halugraph',
    shell: 'bash',
    cols: 80,
    rows: 24,
    running: true,
    createdAt: T0,
    ...patch,
  });
  const setTerminals = (terminals: TerminalInfo[]) => useStore.setState({ server: makeServerState({ terminals }) });
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    useStore.setState(initialStore, true);
  });

  it('AI_ME_POLL_MS is 60 s', () => {
    expect(AI_ME_POLL_MS).toBe(60_000);
  });

  it('asks every 60 s only while one runs; stops when it exits or closes; an own-AI OpenCode does not count', async () => {
    const client = fakeClient(async () => makeCloudMe());
    setTerminals([aiTerm({ ai: undefined, title: 'OpenCode' })]);
    const stop = startAiMePolling(client);
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS * 3);
    expect(client.me).not.toHaveBeenCalled();
    setTerminals([aiTerm()]);
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS - 1);
    expect(client.me).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.me).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS * 2);
    expect(client.me).toHaveBeenCalledTimes(3);
    // a state broadcast that changes nothing about it keeps the rhythm (no extra ask, no restart)
    setTerminals([aiTerm(), aiTerm({ id: 't2', kind: 'shell', agent: undefined, ai: undefined })]);
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS);
    expect(client.me).toHaveBeenCalledTimes(4);
    // it exits: no more asks
    setTerminals([aiTerm({ running: false, exitCode: 0 })]);
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS * 3);
    expect(client.me).toHaveBeenCalledTimes(4);
    // another one starts, then its tab closes
    setTerminals([aiTerm({ id: 't3' })]);
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS);
    expect(client.me).toHaveBeenCalledTimes(5);
    setTerminals([]);
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS * 3);
    expect(client.me).toHaveBeenCalledTimes(5);
    stop();
  });

  it('the e2e hook `aiPollMs` (state of useCloudMe) shortens it; resetCloudMeForTests forgets it', async () => {
    const client = fakeClient(async () => makeCloudMe());
    useCloudMe.setState({ aiPollMs: 1500 });
    setTerminals([aiTerm()]);
    const stop = startAiMePolling(client);
    await vi.advanceTimersByTimeAsync(1499);
    expect(client.me).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.me).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1500 * 2);
    expect(client.me).toHaveBeenCalledTimes(3);
    stop();
    resetCloudMeForTests();
    expect(useCloudMe.getState().aiPollMs).toBeUndefined();
  });

  it('an `aiPollMs` below 100 ms (0, 50, negative, NaN, Infinity) is ignored: every 60 s, never a tight loop of /me', async () => {
    for (const ms of [0, 50, 99, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const client = fakeClient(async () => makeCloudMe());
      useCloudMe.setState({ aiPollMs: ms });
      setTerminals([aiTerm()]);
      const stop = startAiMePolling(client);
      await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS - 1);
      expect(client.me, String(ms)).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(client.me, String(ms)).toHaveBeenCalledTimes(1);
      stop();
      resetCloudMeForTests();
    }
  });

  it('stop() and the end of the session end it', async () => {
    const client = fakeClient(async () => makeCloudMe());
    setTerminals([aiTerm()]);
    const stop = startAiMePolling(client);
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS);
    expect(client.me).toHaveBeenCalledTimes(1);
    stop();
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS * 3);
    expect(client.me).toHaveBeenCalledTimes(1);
    const again = startAiMePolling(client);
    reportSessionEnd('workspace-stopped');
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS * 3);
    expect(client.me).toHaveBeenCalledTimes(1);
    again();
  });

  it('startMePolling runs it too (a hosted page): the 5-minute rhythm plus 60 s while halugraph AI runs', async () => {
    const client = fakeClient(async () => makeCloudMe());
    setTerminals([aiTerm()]);
    const stop = startMePolling(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.me).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS);
    expect(client.me).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(ME_POLL_MS * 2);
    expect(client.me).toHaveBeenCalledTimes(2);
  });

  it('refreshMeIfStale: at most once a minute', async () => {
    const client = fakeClient(async () => makeCloudMe());
    await refreshMeIfStale(client);
    await refreshMeIfStale(client);
    expect(client.me).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(AI_ME_POLL_MS - 1);
    await refreshMeIfStale(client);
    expect(client.me).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await refreshMeIfStale(client);
    expect(client.me).toHaveBeenCalledTimes(2);
  });
});
