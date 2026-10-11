import { CLOUD_ROUTES, type AdminSitesResponse } from '../../shared/cloudApi';
import type { AclDecision, AiClient, PublishConfig } from '../contracts';
import { fakeDeps, fakeSupervisor, invokeRoute, profile, testConfig } from '../testing/serviceFakes';
import { adminRoutes, adminRoutesWith } from './adminRoutes';
import { fakeSites } from './fakeSites';
import { createFeaturedView } from './featuredView';
import { createOperationStore, servicesState } from './operations';
import { fakeSiteCards, pictureCard } from './serverTestKit';
import type { PublishingConfig } from './siteViews';
import { createWorkspaceManager } from './workspaces';

/** *(featured)* The admin keys featuredRoutes.ts serves (spec §13.16). */
const FEATURED_ADMIN_KEYS = ['adminPinSite', 'adminUnpinSite', 'adminSiteCardPicture'];

const PUBLISH: PublishConfig = { domain: 'halugraph.cc', access: 'everyone', maxSites: 10, maxSiteBytes: 100 * 1024 * 1024, maxSiteFiles: 5000 };

const GIB = 1024 ** 3;
const skipWin = process.platform === 'win32';

function setup(probe: { mem: number | null; disk: number | null } = { mem: 7 * GIB, disk: 300 * GIB }, o: { publish?: PublishConfig | null; featured?: boolean; ai?: AiClient } = {}) {
  const base = fakeDeps({
    config: testConfig({ publish: o.publish === undefined ? PUBLISH : o.publish }),
    users: [
      profile(1, 'root-admin', 1, [{ id: 'aaaaaaaaaaaa', slug: 'secret-project', previewId: 'a'.repeat(16), createdAt: 'x', target: { installationId: 1, repoId: 2, fullName: 'root-admin/secret' } }]),
      profile(2, 'bob'),
      profile(3, 'alice'),
    ],
    admins: [1],
  });
  const operations = createOperationStore(base.clock);
  const workspaces = createWorkspaceManager({
    config: base.config,
    clock: base.clock,
    wsd: base.wsd,
    users: base.users,
    audit: base.audit,
    log: base.log,
    acl: base.acl,
    operations,
    supervisorClient: () => fakeSupervisor(),
    hostProbe: { memAvailableBytes: async () => probe.mem, diskFreeBytes: async () => probe.disk, loadAvg: () => [1, 2, 3] },
    pollIntervalMs: 0,
    readyTimeoutMs: 200,
    readyPollMs: 10,
  });
  const sites = fakeSites(base.clock);
  // (featured) a gateway with Featured works: the card cache and the view over the fake store
  const cards = fakeSiteCards();
  const featured = o.featured ? createFeaturedView({ config: base.config as PublishingConfig, sites, cards, users: base.users, acl: base.acl, clock: base.clock, log: base.log }) : undefined;
  const deps = { ...base, workspaces, operations, sites, ...(featured ? { featured, cards } : {}), ...(o.ai ? { ai: o.ai } : {}) };
  const statfs = async () => ({ bavail: 1000, bsize: 4096, ffree: 77 });
  const routes = adminRoutesWith({ statfs })(deps);
  const call = async (method: 'GET' | 'POST', path: string, as = 1, body: unknown = undefined) =>
    invokeRoute(routes, { method, path, user: (await base.users.get(as))!, body });
  return { deps, routes, workspaces, call, sites, cards, featured };
}

/** Publish `files` for `projectId` of `userId` straight into the fake store. */
async function published(sites: ReturnType<typeof fakeSites>, userId: number, projectId: string, slug: string, files = ['index.html']) {
  const st = await sites.stage(userId, projectId);
  for (const f of files) await st.add(f, 2, (async function* () { yield Buffer.from('ab'); })());
  await st.seal({ slug, compile: '20261001-100000', skipped: 0 });
  await st.commit({ epoch: sites.ofUser(userId).epoch, makeDefault: false, stillValid: async () => true });
}

describe('admin routes (spec §13.3)', () => {
  it('serves the admin CLOUD_ROUTES, admins only', () => {
    const { routes } = setup();
    const have = routes.map((r) => `${r.method} /_${r.path.replace(/:(\w+)/g, '<$1>')}`).sort();
    const want = Object.entries(CLOUD_ROUTES)
      .filter(([k]) => k.startsWith('admin') && !FEATURED_ADMIN_KEYS.includes(k))
      .map(([, v]) => v)
      .sort();
    expect(have).toEqual(want);
    expect(new Set(routes.map((r) => r.auth))).toEqual(new Set(['admin']));
    expect(adminRoutes).toBeTypeOf('function');
  });
  it('the admin site routes exist only while publishing is on (spec §13.13: a plain 404)', () => {
    const { routes } = setup(undefined, { publish: null });
    const have = routes.map((r) => `${r.method} /_${r.path.replace(/:(\w+)/g, '<$1>')}`);
    for (const k of ['adminSites', 'adminUnpublishSite', 'adminPublishing'] as const) expect(have).not.toContain(CLOUD_ROUTES[k]);
    expect(have).toHaveLength(4);
  });
});

describe.skipIf(skipWin)('admin site routes (spec §13.13 Access and takedown) — cloud mode is Linux-only (spec §13)', () => {
  it('lists every site and quarantined snapshot with owner, URL and state, the blocks, the totals and the free disk', async () => {
    const t = setup();
    await published(t.sites, 2, 'bbbbbbbbbbbb', 'gone-project', ['index.html', 'a.js']);
    await published(t.sites, 1, 'aaaaaaaaaaaa', 'old-slug');
    (t.deps.acl as unknown as { denied: Set<number> }).denied.add(3);
    await published(t.sites, 3, 'cccccccccccc', 'c');
    await t.sites.block(2, 'root-admin', 'spam');
    const r = await t.call('GET', '/api/admin/sites');
    expect(r.status).toBe(200);
    expect(r.json.sites.map((x: { login: string; slug: string; state: string; url?: string }) => [x.login, x.slug, x.state, x.url])).toEqual([
      ['alice', 'c', 'access', undefined],
      ['bob', 'gone-project', 'project-gone', undefined],
      ['root-admin', 'secret-project', 'served', 'https://root-admin.halugraph.cc/secret-project/'],
    ]);
    expect(r.json.blocks).toEqual([{ userId: 2, login: 'bob', by: 'root-admin', at: '2026-10-01T10:00:00.000Z', reason: 'spam' }]);
    expect(r.json).toMatchObject({ totalBytes: 8, quarantinedBytes: 0, diskFreeBytes: 1000 * 4096, diskFreeInodes: 77, storage: 'ok' });
    // a quarantined snapshot after an admin unpublish
    const u = await t.call('POST', '/api/admin/users/1/sites/aaaaaaaaaaaa/unpublish', 1, { reason: 'phishing page' });
    expect(u.status).toBe(200);
    const q = u.json.sites.find((x: { state: string }) => x.state === 'quarantined');
    expect(q).toMatchObject({ userId: 1, login: 'root-admin', projectId: 'aaaaaaaaaaaa', quarantinedUntil: '2026-10-31T10:00:00.000Z' });
    expect(q.url).toBeUndefined();
    expect(u.json.quarantinedBytes).toBe(2);
    t.sites.damaged = true;
    expect((await t.call('GET', '/api/admin/sites')).json.storage).toBe('damaged');
  });

  it('shows a host change of the last 30 days as the previous login', async () => {
    const t = setup();
    await published(t.sites, 1, 'aaaaaaaaaaaa', 'x');
    const u = t.sites.users.get(1)! as typeof t.sites.users extends Map<number, infer U> ? U & { previousLogin?: { login: string; at: string } } : never;
    u.previousLogin = { login: 'old-admin', at: '2026-09-20T10:00:00.000Z' };
    expect((await t.call('GET', '/api/admin/sites')).json.sites[0].previousLogin).toBe('old-admin');
    u.previousLogin = { login: 'old-admin', at: '2026-08-31T09:00:00.000Z' };
    expect((await t.call('GET', '/api/admin/sites')).json.sites[0].previousLogin).toBeUndefined();
  });

  it('answers 404 to everyone but admins', async () => {
    const t = setup();
    await published(t.sites, 1, 'aaaaaaaaaaaa', 'x');
    for (const [m, p] of [
      ['GET', '/api/admin/sites'],
      ['POST', '/api/admin/users/1/sites/aaaaaaaaaaaa/unpublish'],
      ['POST', '/api/admin/users/1/publishing'],
    ] as const) {
      expect((await t.call(m, p, 2, {})).status, p).toBe(404);
    }
    expect(t.sites.ofUser(1).sites).toHaveLength(1);
  });

  it('unpublish: quarantined with the admin and the reason, audited, the owner\'s running publish aborted; a takedown goes on when the audit cannot be written', async () => {
    const t = setup();
    await published(t.sites, 2, 'bbbbbbbbbbbb', 'b');
    const running = new AbortController();
    servicesState(t.deps).publishing.acquire(2, { projectId: 'cccccccccccc', opId: 'op_x', abort: running });
    t.deps.audit.fail = true;
    const r = await t.call('POST', '/api/admin/users/2/sites/bbbbbbbbbbbb/unpublish', 1, { reason: 'malware' });
    expect(r.status).toBe(200);
    expect(running.signal.aborted).toBe(true);
    expect(t.sites.ofUser(2).sites).toEqual([]);
    expect(t.sites.quarantine).toMatchObject([{ userId: 2, projectId: 'bbbbbbbbbbbb', by: 'root-admin', reason: 'malware' }]);
    expect(t.deps.logs.some((l) => l.includes('site-unpublished'))).toBe(true);
    t.deps.audit.fail = false;
    await published(t.sites, 2, 'bbbbbbbbbbbb', 'b');
    await t.call('POST', '/api/admin/users/2/sites/bbbbbbbbbbbb/unpublish', 1, {});
    expect(t.deps.audit.entries.filter((e) => e.event === 'site-unpublished').map((e) => [e.target, e.reason, e.actor?.id])).toEqual([['bob/b', 'admin', 1]]);
    for (const [path, body, code] of [
      ['/api/admin/users/2/sites/bbbbbbbbbbbb/unpublish', {}, 'not-published'],
      ['/api/admin/users/2/sites/nope/unpublish', {}, 'not-published'],
      ['/api/admin/users/2/sites/bbbbbbbbbbbb/unpublish', { reason: 'x'.repeat(201) }, 'bad-request'],
      ['/api/admin/users/2/sites/bbbbbbbbbbbb/unpublish', { reason: 'a\nb' }, 'bad-request'],
      ['/api/admin/users/2/sites/bbbbbbbbbbbb/unpublish', { purge: true }, 'bad-request'],
    ] as const) {
      expect((await t.call('POST', path, 1, body)).json.code, JSON.stringify(body)).toBe(code);
    }
  });

  it('block (goes ahead without its audit line) and unblock (refused without it); damaged storage refuses changes', async () => {
    const t = setup();
    await t.deps.users.update(2, (p) => {
      p.projects.bbbbbbbbbbbb = { id: 'bbbbbbbbbbbb', slug: 'b', previewId: 'b'.repeat(16), createdAt: 'x' };
      return p;
    });
    await published(t.sites, 2, 'bbbbbbbbbbbb', 'b');
    const running = new AbortController();
    servicesState(t.deps).publishing.acquire(2, { projectId: 'bbbbbbbbbbbb', opId: 'op_x', abort: running });
    t.deps.audit.fail = true;
    const b = await t.call('POST', '/api/admin/users/2/publishing', 1, { blocked: true, reason: 'abuse' });
    expect(b.status).toBe(200);
    expect(running.signal.aborted).toBe(true);
    expect(b.json.blocks).toMatchObject([{ userId: 2, login: 'bob', by: 'root-admin', reason: 'abuse' }]);
    expect(b.json.sites[0].state).toBe('blocked');
    const refused = await t.call('POST', '/api/admin/users/2/publishing', 1, { blocked: false });
    expect([refused.status, refused.json.code]).toEqual([503, 'audit-failed']);
    expect(t.sites.ofUser(2).block).not.toBeNull();
    t.deps.audit.fail = false;
    const u = await t.call('POST', '/api/admin/users/2/publishing', 1, { blocked: false });
    expect(u.json.blocks).toEqual([]);
    expect(u.json.sites[0].state).toBe('served');
    expect(t.deps.audit.entries.map((e) => [e.event, e.target])).toEqual([['site-unblocked', 'bob']]);
    for (const body of [{}, { blocked: 'yes' }, { blocked: true, extra: 1 }]) expect((await t.call('POST', '/api/admin/users/2/publishing', 1, body)).json.code).toBe('bad-request');
    expect((await t.call('POST', '/api/admin/users/99/publishing', 1, { blocked: true })).status).toBe(404);
    t.sites.damaged = true;
    expect((await t.call('POST', '/api/admin/users/2/publishing', 1, { blocked: true })).json.code).toBe('sites-unavailable');
    expect((await t.call('POST', '/api/admin/users/2/sites/bbbbbbbbbbbb/unpublish', 1, {})).json.code).toBe('sites-unavailable');
  });
});

describe.skipIf(skipWin)('admin routes — cloud mode is Linux-only (spec §13)', () => {
  it('answers 404 to everyone but admins, for every route', async () => {
    const t = setup();
    for (const [m, p] of [
      ['GET', '/api/admin/overview'],
      ['GET', '/api/admin/audit'],
      ['POST', '/api/admin/users/2/stop'],
      ['POST', '/api/admin/users/2/end-sessions'],
    ] as const) {
      const r = await t.call(m, p, 2);
      expect(r.status).toBe(404);
      expect(r.json.error).toBe('not found');
    }
    // an admin the ACL no longer lists is no admin
    (t.deps.acl as unknown as { denied: Set<number> }).denied.add(1);
    expect((await t.call('GET', '/api/admin/overview')).status).toBe(404);
    expect(t.deps.wsd.stops).toHaveLength(0);
    expect(t.deps.sessions.ended).toHaveLength(0);
  });

  it('gives an overview of users, the ACL and the host without project contents', async () => {
    const t = setup();
    (t.deps.acl as unknown as { denied: Set<number> }).denied.add(3);
    const r = await t.call('GET', '/api/admin/overview');
    expect(r.status).toBe(200);
    expect(r.json.users.map((u: { login: string }) => u.login)).toEqual(['alice', 'bob', 'root-admin']);
    expect(r.json.users[2]).toMatchObject({ id: 1, role: 'admin', inAcl: true, projects: 1, workspace: { status: 'stopped' }, usage: null });
    expect(r.json.users[0]).toMatchObject({ id: 3, role: 'user', inAcl: false });
    expect(r.json.acl).toMatchObject({ ok: true, path: '/nonexistent/acl.yaml', sha256: 'a'.repeat(64), users: 0 });
    expect(r.json.host).toEqual({ diskFreeBytes: 300 * GIB, memAvailableBytes: 7 * GIB, loadAvg: [1, 2, 3], runningWorkspaces: 0, allocatedBytes: 150 * GIB, budgetBytes: 600 * GIB });
    expect(r.body).not.toContain('secret');
  });

  it("(halugraph AI, spec §13.17 Dashboard and admin) the overview carries the client's card and each user's row", async () => {
    const asked: { userId: number; decision: AclDecision }[] = [];
    let overviews = 0;
    const card = {
      service: 'running' as const,
      on: true,
      model: 'gemini-3.8-flash',
      day: '2026-10-01',
      usedMicroUsd: 3_100_000,
      budgetMicroUsd: 15_000_000,
      requests: 212,
      users: 4,
      chargedAsReserved: { requests: 3, microUsd: 390_000 },
      estimateBelowActual: 0,
    };
    const ai: AiClient = {
      requestSync: () => {},
      infoFor: async () => undefined,
      adminOverview: async () => {
        overviews++;
        return card;
      },
      adminRow: async (userId, decision) => {
        asked.push({ userId, decision });
        return userId === 2 ? { usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, requests: 12, listening: true } : undefined;
      },
      startOptions: () => undefined,
      close: () => {},
    };
    const t = setup(undefined, { ai });
    (t.deps.acl as unknown as { denied: Set<number> }).denied.add(3);
    const r = await t.call('GET', '/api/admin/overview');
    expect(r.status).toBe(200);
    expect(r.json.ai).toEqual(card);
    expect(overviews).toBe(1);
    const bob = r.json.users.find((u: { login: string }) => u.login === 'bob');
    expect(bob.ai).toEqual({ usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, requests: 12, listening: true });
    const alice = r.json.users.find((u: { login: string }) => u.login === 'alice');
    expect('ai' in alice).toBe(false);
    // every user's row is asked with that user's ACL decision (a denied one too: their use of today may show)
    expect(asked.map((a) => a.userId).sort()).toEqual([1, 2, 3]);
    expect(asked.find((a) => a.userId === 3)?.decision.allowed).toBe(false);
  });

  it('(halugraph AI) no client → no ai anywhere; a client that fails anyway costs the overview nothing but its ai', async () => {
    const plain = await setup().call('GET', '/api/admin/overview');
    expect('ai' in plain.json).toBe(false);
    expect(plain.json.users.every((u: object) => !('ai' in u))).toBe(true);
    const failing: AiClient = {
      requestSync: () => {},
      infoFor: async () => undefined,
      adminOverview: async () => {
        throw new Error('boom');
      },
      adminRow: async () => {
        throw new Error('boom');
      },
      startOptions: () => undefined,
      close: () => {},
    };
    const r = await setup(undefined, { ai: failing }).call('GET', '/api/admin/overview');
    expect(r.status).toBe(200);
    expect('ai' in r.json).toBe(false);
    expect(r.json.users).toHaveLength(3);
  });

  it('host numbers it could not read are null ("unknown"), never 0 (AdminOverviewResponse)', async () => {
    const t = setup({ mem: null, disk: null });
    const r = await t.call('GET', '/api/admin/overview');
    expect(r.json.host).toMatchObject({ diskFreeBytes: null, memAvailableBytes: null });
  });

  it('pages the audit log with a checked cursor and limit', async () => {
    const t = setup();
    const reads: unknown[][] = [];
    t.deps.audit.read = async (...args: unknown[]) => {
      reads.push(args);
      return { entries: [], next: 'n1' };
    };
    expect((await t.call('GET', '/api/admin/audit?before=2026-10:17&limit=1000')).json).toEqual({ entries: [], next: 'n1' });
    expect(reads).toEqual([['2026-10:17', 500]]);
    expect((await t.call('GET', '/api/admin/audit?before=../x')).status).toBe(400);
    expect((await t.call('GET', '/api/admin/audit?limit=-1')).status).toBe(400);
  });

  it('stops a user’s workspace and ends their sessions, audited first', async () => {
    const t = setup();
    t.workspaces.start((await t.deps.users.get(2))!);
    await vi.waitFor(() => expect(t.workspaces.status(2).status).toBe('running'));
    const s = await t.call('POST', '/api/admin/users/2/stop');
    expect(s.json.workspace).toMatchObject({ status: 'stopped', reason: 'admin' });
    expect(t.deps.wsd.stops).toEqual([{ user: 2, reason: 'admin' }]);
    const e = await t.call('POST', '/api/admin/users/2/end-sessions');
    expect(e.json).toEqual({ ended: 1 });
    expect(t.deps.sessions.ended).toEqual([{ userId: 2, reason: 'admin' }]);
    expect(t.deps.audit.entries.filter((a) => a.event.startsWith('admin-')).map((a) => [a.event, a.target, a.actor?.id])).toEqual([
      ['admin-stop-workspace', 'bob (2)', 1],
      ['admin-end-sessions', 'bob (2)', 1],
    ]);
  });

  it('refuses unknown or malformed user ids', async () => {
    const t = setup();
    for (const id of ['99', '0', '-1', '1e3', 'abc', '12345678901234567']) expect((await t.call('POST', `/api/admin/users/${id}/stop`)).status).toBe(404);
  });

  it('ends access even when the audit log cannot be written (spec §13.10): the failure goes to the journal', async () => {
    const t = setup();
    t.workspaces.start((await t.deps.users.get(2))!);
    await vi.waitFor(() => expect(t.workspaces.status(2).status).toBe('running'));
    t.deps.audit.fail = true;
    const e = await t.call('POST', '/api/admin/users/2/end-sessions');
    expect(e.status).toBe(200);
    expect(t.deps.sessions.ended).toEqual([{ userId: 2, reason: 'admin' }]);
    const s = await t.call('POST', '/api/admin/users/2/stop');
    expect(s.status).toBe(200);
    expect(t.deps.wsd.stops).toEqual([{ user: 2, reason: 'admin' }]);
    expect(t.deps.logs.filter((l) => /audit log could not be written \(admin-(end-sessions|stop-workspace)\)/.test(l))).toHaveLength(2);
  });
});

describe.skipIf(skipWin)('admin site routes with Featured works (spec §13.16) — cloud mode is Linux-only (spec §13)', () => {
  /** Give the users of `setup` the project records of these works (a pin is shown only while its project exists). */
  const own = (t: ReturnType<typeof setup>, works: [number, string, string][]) => {
    const profiles = (t.deps.users as unknown as { profiles: Map<number, { projects: Record<string, unknown> }> }).profiles;
    for (const [u, id, slug] of works) profiles.get(u)!.projects[id] = { id, slug, previewId: 'b'.repeat(16), createdAt: 'x' };
  };
  it('the rows carry the position while pinned, the shown name, the opt-out and the card; the response carries the Featured works card', async () => {
    const t = setup(undefined, { featured: true });
    own(t, [[2, 'bbbbbbbbbbbb', 'b'], [3, 'cccccccccccc', 'c']]);
    await published(t.sites, 2, 'bbbbbbbbbbbb', 'b');
    await published(t.sites, 3, 'cccccccccccc', 'c');
    const live = t.sites.ofUser(2).sites[0];
    t.cards.cards.set(live.version, pictureCard(live.version, { title: 'Bob\u2019s waves' }));
    t.cards.cards.set(t.sites.ofUser(3).sites[0].version, {});
    await t.sites.pin({ userId: 2, projectId: 'bbbbbbbbbbbb', by: 'root-admin', max: 50 });
    (t.deps.users as unknown as { profiles: Map<number, { noFeature?: true; artistName?: string }> }).profiles.get(3)!.noFeature = true;
    const r = await t.call('GET', '/api/admin/sites');
    expect(r.status).toBe(200);
    const body = r.json as AdminSitesResponse;
    expect(body.sites.map((x) => [x.login, x.featured, x.artist, x.noFeature, x.title, x.hasPicture])).toEqual([
      ['alice', undefined, 'alice', true, undefined, undefined],
      ['bob', 1, 'bob', undefined, 'Bob\u2019s waves', true],
    ]);
    expect(body.featured).toMatchObject({ url: 'https://halugraph.cc/', max: 50, live: true, storage: 'ok', waiting: 0 });
    expect(body.featured!.pins.map((p) => [p.position, p.place, p.login, p.state, p.title])).toEqual([[1, 1, 'bob', 'shown', 'Bob\u2019s waves']]);
    // the cards were asked for once, for the live builds, within the view's budget
    expect(t.cards.asked.at(-1)).toEqual({ versions: expect.arrayContaining([live.version, t.sites.ofUser(3).sites[0].version]), budgetMs: 2000 });
  });

  it('a gateway without Featured works: no featured card, no featured fields', async () => {
    const t = setup();
    await published(t.sites, 2, 'bbbbbbbbbbbb', 'b');
    const body = (await t.call('GET', '/api/admin/sites')).json as AdminSitesResponse;
    expect('featured' in body).toBe(false);
    for (const k of ['featured', 'artist', 'noFeature', 'title', 'hasPicture']) expect(k in body.sites[0], k).toBe(false);
  });

  it('an admin unpublish removes the pin in the same write: featured-unpin quarantined, by the admin, after site-unpublished', async () => {
    const t = setup(undefined, { featured: true });
    await published(t.sites, 2, 'bbbbbbbbbbbb', 'b');
    await t.sites.pin({ userId: 2, projectId: 'bbbbbbbbbbbb', by: 'root-admin', max: 50 });
    const r = await t.call('POST', '/api/admin/users/2/sites/bbbbbbbbbbbb/unpublish', 1, { reason: 'malware' });
    expect(r.status).toBe(200);
    expect(t.sites.featured().pins).toEqual([]);
    expect((r.json as AdminSitesResponse).featured!.pins).toEqual([]);
    expect(t.deps.audit.entries.map((e) => [e.event, e.target, e.reason, e.actor?.login])).toEqual([
      ['site-unpublished', 'bob/b', 'admin: malware', 'root-admin'],
      ['featured-unpin', 'bob/b', 'quarantined', 'root-admin'],
    ]);
    // with the audit log failing, the takedown and the unpin still happen
    await published(t.sites, 2, 'bbbbbbbbbbbb', 'b');
    await t.sites.pin({ userId: 2, projectId: 'bbbbbbbbbbbb', by: 'root-admin', max: 50 });
    t.deps.audit.fail = true;
    expect((await t.call('POST', '/api/admin/users/2/sites/bbbbbbbbbbbb/unpublish', 1, {})).status).toBe(200);
    expect(t.sites.featured().pins).toEqual([]);
    expect(t.deps.logs.some((l) => l.includes('featured-unpin'))).toBe(true);
  });

  it('a takedown whose store fails after featured.json was written (the index write): the removed pins still get their featured-unpin lines', async () => {
    const t = setup(undefined, { featured: true });
    await published(t.sites, 2, 'bbbbbbbbbbbb', 'b');
    await published(t.sites, 2, 'bbbbbbbbbbb2', 'b2');
    await t.sites.pin({ userId: 2, projectId: 'bbbbbbbbbbbb', by: 'root-admin', max: 50 });
    await t.sites.pin({ userId: 2, projectId: 'bbbbbbbbbbb2', by: 'root-admin', max: 50 });
    const enospc = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    // the store removes the pins (featured.json first, out filled), then its index write fails
    const unpublish = t.sites.unpublish.bind(t.sites);
    t.sites.unpublish = async (...a) => {
      await unpublish(...a);
      throw enospc();
    };
    const u = await t.call('POST', '/api/admin/users/2/sites/bbbbbbbbbbbb/unpublish', 1, { reason: 'malware' });
    expect(u.status).toBeGreaterThanOrEqual(500);
    const block = t.sites.block.bind(t.sites);
    t.sites.block = async (...a) => {
      await block(...a);
      throw enospc();
    };
    const b = await t.call('POST', '/api/admin/users/2/publishing', 1, { blocked: true, reason: 'spam' });
    expect(b.status).toBeGreaterThanOrEqual(500);
    expect(t.sites.featured().pins).toEqual([]);
    expect(t.deps.audit.entries.filter((e) => e.event === 'featured-unpin').map((e) => [e.target, e.reason, e.actor?.login])).toEqual([
      ['bob/b', 'quarantined', 'root-admin'],
      ['bob/b2', 'blocked', 'root-admin'],
    ]);
  });

  it('a block removes every pin of the user: featured-unpin blocked for each, in position order', async () => {
    const t = setup(undefined, { featured: true });
    await published(t.sites, 2, 'bbbbbbbbbbbb', 'b');
    await published(t.sites, 2, 'bbbbbbbbbbb2', 'b2');
    await published(t.sites, 3, 'cccccccccccc', 'c');
    for (const [u, p] of [[2, 'bbbbbbbbbbbb'], [3, 'cccccccccccc'], [2, 'bbbbbbbbbbb2']] as const) await t.sites.pin({ userId: u, projectId: p, by: 'root-admin', max: 50 });
    const r = await t.call('POST', '/api/admin/users/2/publishing', 1, { blocked: true, reason: 'spam' });
    expect(r.status).toBe(200);
    expect(t.sites.featured().pins.map((p) => p.projectId)).toEqual(['cccccccccccc']);
    expect(t.deps.audit.entries.filter((e) => e.event === 'featured-unpin').map((e) => [e.target, e.reason, e.actor?.login])).toEqual([
      ['bob/b', 'blocked', 'root-admin'],
      ['bob/b2', 'blocked', 'root-admin'],
    ]);
    // an unblock brings nothing back
    expect((await t.call('POST', '/api/admin/users/2/publishing', 1, { blocked: false })).status).toBe(200);
    expect(t.sites.featured().pins.map((p) => p.projectId)).toEqual(['cccccccccccc']);
  });
});

