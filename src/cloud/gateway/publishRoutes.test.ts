import { Readable } from 'node:stream';
import { signupConfig } from '../config';
import { CLOUD_ROUTES, FEATURED_ROUTE_KEYS, PUBLISH_PROBLEM_TEXT, PUBLISH_ROUTE_KEYS, type CloudOperation } from '../../shared/cloudApi';
import { SiteArchiveError, type AclDecision, type GatewayDeps, type GatewayRoute, type ProjectRecord, type PublishConfig, type SiteArchiveRequest, type UserProfile } from '../contracts';
import { fakeDeps, fakeSupervisor, invokeRoute, profile, testConfig } from '../testing/serviceFakes';
import { SiteArchiveFailure } from '../workspace/client';
import { adminRoutes } from './adminRoutes';
import { apiRoutes } from './apiRoutes';
import { fakeSites, type FakeSites } from './fakeSites';
import { featuredRoutes } from './featuredRoutes';
import { createFeaturedView } from './featuredView';
import { gitRoutes } from './gitRoutes';
import { createOperationStore, PUBLISH_COOLDOWN_MS, servicesState } from './operations';
import { publishRoutes, publishRoutesWith, SITES_SPARE_INODES, type StatFs } from './publishRoutes';
import { fakeSiteCards, pictureCard, siteArchiveBytes, type ArchiveFile, type ArchiveSpec } from './serverTestKit';
import type { PublishingConfig } from './siteViews';
import { createWorkspaceManager } from './workspaces';

const GIB = 1024 ** 3;
const MIB = 1024 * 1024;
const skipWin = process.platform === 'win32';
const PUBLISH: PublishConfig = { domain: 'halugraph.cc', access: 'everyone', maxSites: 10, maxSiteBytes: 100 * MIB, maxSiteFiles: 5000 };
const ALICE_PREVIEW = 'abcdefghijklmnop';
const rec = (id: string, slug: string, previewId = 'p'.repeat(16)): ProjectRecord => ({ id, slug, previewId, createdAt: '2026-09-01T00:00:00.000Z' });
const SITE: ArchiveFile[] = [
  ['index.html', '<h1>synth</h1>'],
  ['assets/app.js', 'play()'],
];

interface Setup {
  publish?: Partial<PublishConfig> | null;
  users?: UserProfile[];
  /** The ACL decision's `publish` key per user id (absent: not written). */
  aclPublish?: Record<number, boolean>;
  timing?: Parameters<typeof publishRoutesWith>[0] extends infer O ? (O extends { timing?: infer T } ? T : never) : never;
  /** *(featured)* A gateway with Featured works: the card cache and the view over the fake store. */
  featured?: boolean;
}

function setup(o: Setup = {}) {
  const publish = o.publish === null ? null : { ...PUBLISH, ...o.publish };
  const config = testConfig({ publish });
  const base = fakeDeps({
    config,
    users: o.users ?? [
      profile(1, 'alice', 1, [rec('aaaaaaaaaaaa', 'synth', ALICE_PREVIEW), rec('bbbbbbbbbbbb', 'drums')]),
      profile(2, 'bob', 2, [rec('cccccccccccc', 'synth')]),
      profile(3, 'my_name', 3, [rec('dddddddddddd', 'x')]),
      profile(4, 'carol', 4, [rec('eeeeeeeeeeee', 'a')]),
      profile(5, 'dave', 5, [rec('ffffffffffff', 'b')]),
    ],
  });
  const decide = base.acl.decide.bind(base.acl);
  base.acl.decide = (id) => {
    const d = decide(id);
    const p = o.aclPublish?.[id.id];
    return (d.allowed && p !== undefined ? { ...d, publish: p } : d) as AclDecision;
  };
  const supervisor = fakeSupervisor({ synth: {}, drums: {}, x: {}, a: {}, b: {} });
  const archives: { slug: string; req: SiteArchiveRequest }[] = [];
  const answer: { next: (slug: string, req: SiteArchiveRequest, signal: AbortSignal) => Promise<Readable> } = {
    next: async () => Readable.from([siteArchiveBytes({ files: SITE })]),
  };
  supervisor.siteArchive = async (slug, req, signal) => {
    archives.push({ slug, req: structuredClone(req) });
    return answer.next(slug, req, signal);
  };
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
    supervisorClient: () => supervisor,
    hostProbe: { memAvailableBytes: async () => 20 * GIB, diskFreeBytes: async () => 500 * GIB, loadAvg: () => [0, 0, 0] },
    pollIntervalMs: 0,
    readyTimeoutMs: 200,
    readyPollMs: 10,
  });
  const sites = fakeSites(base.clock, { maxSites: publish?.maxSites ?? 10 });
  const cards = fakeSiteCards();
  const featured = o.featured ? createFeaturedView({ config: base.config as PublishingConfig, sites, cards, users: base.users, acl: base.acl, clock: base.clock, log: base.log }) : undefined;
  const deps = { ...base, workspaces, operations, sites, ...(featured ? { featured, cards } : {}) } as GatewayDeps & typeof base & { sites: FakeSites; workspaces: typeof workspaces; operations: typeof operations };
  const disk = { bytes: 1000 * GIB, inodes: 10_000_000 };
  const statfs: StatFs = async () => ({ bavail: Math.floor(disk.bytes / 4096), bsize: 4096, ffree: disk.inodes });
  const rateCalls: [string, string][] = [];
  const rate = { refuse: false };
  deps.rate = {
    take: (bucket, key) => {
      rateCalls.push([bucket, key]);
      return rate.refuse && bucket === 'publish' ? { ok: false, retryAfterSec: 360 } : { ok: true };
    },
  };
  const routes = publishRoutesWith({ statfs, timing: o.timing ?? { baseMs: 2000, idleMs: 1000 }, progressEveryMs: 0 })(deps);
  const all = [...routes, ...apiRoutes(deps)];
  const user = async (id: number) => (await base.users.get(id))!;
  const call = async (method: 'GET' | 'POST', path: string, body?: unknown, as = 1) => invokeRoute(all, { method, path, user: await user(as), body });
  const opDone = async (id: string, as = 1): Promise<CloudOperation> => {
    await vi.waitFor(() => expect(operations.get(id, as)?.state).not.toBe('running'), { timeout: 5000 });
    return operations.get(id, as) as CloudOperation;
  };
  const publishOk = async (slug = 'synth', body: unknown = { compile: '20261001-100000' }, as = 1): Promise<CloudOperation> => {
    const r = await call('POST', `/api/projects/${slug}/publish`, body, as);
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    return opDone(r.json.operation.id, as);
  };
  /** An archive that sends `first` bytes, then waits for `release()` before the rest. */
  const held = (spec: ArchiveSpec = { files: SITE }, first = 20) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    answer.next = async (_slug, _req, signal) => {
      const bytes = siteArchiveBytes(spec);
      const body = new Readable({ read() {} });
      body.push(bytes.subarray(0, first));
      signal.addEventListener('abort', () => body.destroy());
      void gate.then(() => {
        if (body.destroyed) return;
        body.push(bytes.subarray(first));
        body.push(null);
      });
      return body;
    };
    return { release };
  };
  const audits = (event = 'publish') => base.audit.entries.filter((e) => e.event === event).map((e) => `${e.result} ${e.reason ?? ''}`.trim());
  return { deps, routes, all, supervisor, archives, answer, operations, workspaces, sites, cards, disk, rate, rateCalls, call, user, opDone, publishOk, held, audits, config };
}

describe('publishing routes: structure (spec §13.13 API)', () => {
  it('serves the PUBLISH_ROUTE_KEYS routes, auth user, scope gateway, only while publishing is on', () => {
    const on = setup();
    const have = on.routes.map((r) => `${r.method} /_${r.path.replace(/:(\w+)/g, '<$1>')}`).sort();
    expect(have).toEqual(PUBLISH_ROUTE_KEYS.map((k) => CLOUD_ROUTES[k]).sort());
    for (const r of on.routes) expect([r.scope, r.auth, r.body]).toEqual(['gateway', 'user', 'json']);
    expect(setup({ publish: null }).routes).toEqual([]);
    expect(publishRoutes).toBeTypeOf('function');
  });

  it('the structural rule over all modules: every admin* key with auth admin, every PUBLISH_ROUTE_KEYS and FEATURED_ROUTE_KEYS route with auth user and scope gateway', () => {
    const t = setup();
    const withSignup = { ...t.deps, config: { ...t.deps.config, signup: signupConfig() } }; // adminCdKeys exists only with it
    const modules: GatewayRoute[] = [...t.routes, ...apiRoutes(t.deps), ...gitRoutes(t.deps), ...adminRoutes(withSignup), ...featuredRoutes(t.deps)];
    const key = (r: GatewayRoute) => `${r.method} /_${r.path.replace(/:(\w+)/g, '<$1>')}`;
    for (const [k, v] of Object.entries(CLOUD_ROUTES)) {
      const served = modules.filter((r) => r.scope === 'gateway' && key(r) === v);
      if (k.startsWith('admin')) {
        expect(served.length, k).toBe(1);
        expect(served[0].auth, k).toBe('admin');
      }
      if ((PUBLISH_ROUTE_KEYS as readonly string[]).includes(k) || (FEATURED_ROUTE_KEYS as readonly string[]).includes(k)) {
        expect(served.map((r) => [r.auth, r.scope]), k).toEqual([['user', 'gateway']]);
      }
    }
  });
});

describe.skipIf(skipWin)('POST /_/api/projects/<slug>/publish — cloud mode is Linux-only (spec §13)', () => {
  it('publishes the dialog\'s build without a project server: 202, then done with the site and the project', async () => {
    const t = setup();
    const r = await t.call('POST', '/api/projects/synth/publish', { compile: '20261001-100000', makeDefault: true });
    expect(r.status).toBe(202);
    expect(r.json.operation).toMatchObject({ kind: 'publish', state: 'running', progress: 'Starting your workspace…' });
    const op = await t.opDone(r.json.operation.id);
    expect(op).toMatchObject({
      state: 'done',
      site: { projectId: 'aaaaaaaaaaaa', slug: 'synth', url: 'https://alice.halugraph.cc/synth/', compile: '20261001-100000', bytes: 20, files: 2, isDefault: true },
      project: { id: 'aaaaaaaaaaaa', slug: 'synth', site: { url: 'https://alice.halugraph.cc/synth/' } },
    });
    // the dialog's compile id is what is archived, with the configured limits
    expect(t.archives).toEqual([{ slug: 'synth', req: { compile: '20261001-100000', maxFiles: 5000, maxBytes: 100 * MIB } }]);
    // no project server started (never ensureProject), the workspace was started, user activity noted
    expect(t.supervisor.starts).toEqual([]);
    expect(t.deps.wsd.ensures).toHaveLength(1);
    const live = t.sites.ofUser(1);
    expect(live.defaultProjectId).toBe('aaaaaaaaaaaa');
    expect([...t.sites.versions.get(live.sites[0].version)!.files.keys()]).toEqual(['index.html', 'assets/app.js']);
    // the audit: started, then ok with the version and the manifest's SHA-256 (written before the switch)
    expect(t.audits()).toEqual(['ok started', `ok 20261001-100000, 2 files, 20 bytes, version ${live.sites[0].version}, manifest sha256 ${live.sites[0].sha256}, made the default`]);
    expect(t.deps.audit.entries.find((e) => e.event === 'publish')?.target).toBe('alice/synth (compile 20261001-100000)');
    expect(t.sites.stagings.map((s) => s.state)).toEqual(['committed']);
    // the bucket was taken per user
    expect(t.rateCalls).toContainEqual(['publish', '1']);
  });

  it('latest names the build it resolved in operation.site', async () => {
    const t = setup();
    t.answer.next = async () => Readable.from([siteArchiveBytes({ compile: '20261002-120000', files: SITE })]);
    const op = await t.publishOk('synth', { compile: 'latest' });
    expect(op.site?.compile).toBe('20261002-120000');
    expect(t.archives[0].req.compile).toBe('latest');
    expect(t.deps.audit.entries[0].target).toBe('alice/synth (latest)');
  });

  it('republishing replaces the snapshot; the old version is retired', async () => {
    const t = setup();
    await t.publishOk();
    const first = t.sites.ofUser(1).sites[0].version;
    await t.publishOk();
    const second = t.sites.ofUser(1).sites[0];
    expect(second.version).not.toBe(first);
    expect(t.sites.retired).toEqual([first]);
    expect(t.sites.ofUser(1).sites).toHaveLength(1);
  });

  it.each([
    [{ compile: 'newest' }],
    [{ compile: 20261001 }],
    [{}],
    [{ compile: 'latest', makeDefault: 'yes' }],
    [{ compile: 'latest', extra: 1 }],
    [{ compile: '../20261001-100000' }],
    // a collision suffix of more than 6 digits is no compile id (the site index would hold text its check refuses)
    [{ compile: `20261001-100000-${'9'.repeat(100)}` }],
  ])('refuses the body %j with 400 bad-request', async (body) => {
    const t = setup();
    const r = await t.call('POST', '/api/projects/synth/publish', body);
    expect([r.status, r.json.code]).toEqual([400, 'bad-request']);
    expect(t.archives).toEqual([]);
  });

  it('an unknown project or another user\'s → 404 (looked up in the caller\'s profile only)', async () => {
    const t = setup();
    expect((await t.call('POST', '/api/projects/nope/publish', { compile: 'latest' })).status).toBe(404);
    expect((await t.call('POST', '/api/projects/x/publish', { compile: 'latest' })).status).toBe(404); // my_name's project
    expect(t.archives).toEqual([]);
  });

  it('damaged or absent storage → 503 sites-unavailable', async () => {
    const t = setup();
    t.sites.damaged = true;
    const r = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    expect([r.status, r.json.code, r.headers['retry-after']]).toEqual([503, 'sites-unavailable', '60']);
    const none = setup();
    delete (none.deps as Partial<GatewayDeps>).sites;
    const routes = publishRoutesWith()(none.deps);
    const a = await invokeRoute(routes, { method: 'POST', path: '/api/projects/synth/publish', user: await none.user(1), body: { compile: 'latest' } });
    expect([a.status, a.json.code]).toEqual([503, 'sites-unavailable']);
  });

  it('who may publish: the login (409), not allowed and blocked (403) — the sentence as the hint, audited refused', async () => {
    const t = setup({ aclPublish: { 1: false } });
    const login = await t.call('POST', '/api/projects/x/publish', { compile: 'latest' }, 3);
    expect([login.status, login.json.code]).toEqual([409, 'login-not-publishable']);
    expect(login.json.hint).toBe('You can\'t publish: your login “my_name” can\'t be a web address on halugraph.cc — it contains “_”, which a web address cannot hold.');
    const denied = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    expect([denied.status, denied.json.code, denied.json.hint]).toEqual([403, 'publish-not-allowed', PUBLISH_PROBLEM_TEXT['not-allowed']]);
    await t.sites.block(2, 'root', 'spam');
    const blocked = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' }, 2);
    expect([blocked.status, blocked.json.code, blocked.json.hint]).toEqual([403, 'publish-blocked', PUBLISH_PROBLEM_TEXT.blocked]);
    expect(t.audits()).toEqual(['refused cloud-login-not-publishable', 'refused cloud-publish-not-allowed', 'refused cloud-publish-not-allowed']);
    expect(t.archives).toEqual([]);
    // access: acl needs publish: true
    const acl = setup({ publish: { access: 'acl' } });
    expect((await acl.call('POST', '/api/projects/synth/publish', { compile: 'latest' })).json.code).toBe('publish-not-allowed');
    const yes = setup({ publish: { access: 'acl' }, aclPublish: { 1: true } });
    expect((await yes.call('POST', '/api/projects/synth/publish', { compile: 'latest' })).status).toBe(202);
  });

  it('max_sites: a project not yet published → 409 too-many-sites; republishing a published one is fine', async () => {
    const t = setup({ publish: { maxSites: 1 } });
    await t.publishOk('synth');
    const r = await t.call('POST', '/api/projects/drums/publish', { compile: 'latest' });
    expect([r.status, r.json.code, r.json.error]).toEqual([409, 'too-many-sites', 'you have published 1 projects (the most is 1) — unpublish one first']);
    await t.publishOk('synth');
  });

  it('slots: one publish per user and 3 in all → 409 busy', async () => {
    const t = setup();
    const h = t.held();
    const first = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    expect(first.status).toBe(202);
    const again = await t.call('POST', '/api/projects/drums/publish', { compile: 'latest' });
    expect([again.status, again.json.code, again.json.error]).toEqual([409, 'busy', 'a publish of yours is running']);
    expect((await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' }, 2)).status).toBe(202);
    expect((await t.call('POST', '/api/projects/a/publish', { compile: 'latest' }, 4)).status).toBe(202);
    const fourth = await t.call('POST', '/api/projects/b/publish', { compile: 'latest' }, 5);
    expect([fourth.status, fourth.json.code, fourth.json.error]).toEqual([409, 'busy', 'halugraph is busy publishing other sites — try again in a minute']);
    h.release();
    expect((await t.opDone(first.json.operation.id)).state).toBe('done');
    // the slot is free again
    expect((await t.call('POST', '/api/projects/drums/publish', { compile: 'latest' })).status).toBe(202);
  });

  it('the publish bucket → 429 cloud-rate-limited with Retry-After; nothing starts', async () => {
    const t = setup();
    t.rate.refuse = true;
    const r = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    expect([r.status, r.json.code, r.headers['retry-after']]).toEqual([429, 'cloud-rate-limited', '360']);
    expect(t.audits()).toEqual([]);
    t.rate.refuse = false;
    expect((await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' })).status).toBe(202);
  });

  it('the disk gate: free space after a largest-allowed snapshot, the running publishes and the pending bytes; free inodes → 507 sites-full', async () => {
    const t = setup();
    const need = 100 * GIB + 100 * MIB;
    t.disk.bytes = need;
    const first = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    expect(first.status).toBe(202);
    expect((await t.opDone(first.json.operation.id)).state).toBe('done');
    // one publish running now: the next needs one snapshot more
    const h = t.held();
    t.disk.bytes = need * 10;
    const running = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' }, 2);
    expect(running.status).toBe(202);
    t.disk.bytes = need + 100 * MIB - 1;
    const r = await t.call('POST', '/api/projects/a/publish', { compile: 'latest' }, 4);
    expect([r.status, r.json.code, r.json.error]).toEqual([507, 'sites-full', "halugraph's disk for published sites is full — try again later"]);
    h.release();
    await t.opDone(running.json.operation.id, 2);
    // retired and staging bytes count (the store's pendingBytes)
    t.disk.bytes = need + 10;
    const totals = t.sites.totals.bind(t.sites);
    t.sites.totals = () => ({ ...totals(), pendingBytes: 11 });
    expect((await t.call('POST', '/api/projects/a/publish', { compile: 'latest' }, 4)).status).toBe(507);
    t.sites.totals = totals;
    // inodes
    t.disk.inodes = 2 * 5000 + SITES_SPARE_INODES - 1;
    expect((await t.call('POST', '/api/projects/a/publish', { compile: 'latest' }, 4)).status).toBe(507);
    expect(t.audits().filter((a) => a.includes('cloud-sites-full'))).toHaveLength(3);
  });

  it('a failed start line → 503 audit-failed: nothing starts and the slot is free', async () => {
    const t = setup();
    t.deps.audit.failIf = (e) => e.event === 'publish' && e.reason === 'started';
    const r = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    expect([r.status, r.json.code]).toEqual([503, 'audit-failed']);
    expect(t.archives).toEqual([]);
    t.deps.audit.failIf = null;
    expect((await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' })).status).toBe(202);
  });

  it('a failed ok line → audit-failed: nothing switched, the staging removed', async () => {
    const t = setup();
    t.deps.audit.failIf = (e) => e.event === 'publish' && e.result === 'ok' && e.reason !== 'started';
    const op = await t.publishOk();
    expect(op).toMatchObject({ state: 'failed', error: { code: 'audit-failed', message: 'the publish could not be recorded, so nothing was published' } });
    expect(t.sites.ofUser(1).sites).toEqual([]);
    expect(t.sites.stagings.map((s) => s.state)).toEqual(['discarded']);
    expect(t.sites.versions.size).toBe(0);
  });

  it('the ok line is written before the switch; a switch failing after it adds "failed, <code> after the ok line"', async () => {
    const t = setup();
    let seenAtSwitch: string[] = [];
    t.sites.faults.beforeCommit = async () => {
      seenAtSwitch = t.audits();
    };
    t.sites.faults.commit = () => new Error('rename failed');
    const op = await t.publishOk();
    expect(seenAtSwitch).toEqual(['ok started', expect.stringMatching(/^ok 20261001-100000, 2 files/)]);
    expect(op).toMatchObject({ state: 'failed', error: { code: 'failed', message: 'the publish failed' } });
    expect(t.audits().at(-1)).toBe('failed failed after the ok line');
    expect(t.sites.ofUser(1).sites).toEqual([]);
  });

  it('an unpublish (or a block) during the copy → cancelled; nothing live changes; the copy is aborted at once', async () => {
    const t = setup();
    await t.publishOk('drums');
    const before = t.sites.ofUser(1).sites.map((s) => s.version);
    const h = t.held();
    const r = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    await vi.waitFor(() => expect(t.archives).toHaveLength(2));
    const un = await t.call('POST', '/api/sites/bbbbbbbbbbbb/unpublish', {});
    expect(un.status).toBe(200);
    const op = await t.opDone(r.json.operation.id);
    expect(op).toMatchObject({ state: 'failed', error: { code: 'cancelled' } });
    h.release();
    expect(t.sites.ofUser(1).sites.map((s) => s.version)).not.toContain(before[0]);
    expect(t.sites.ofUser(1).sites).toEqual([]);
    expect(t.sites.stagings.at(-1)!.state).toBe('discarded');
    // a block between the copy and the switch: the epoch moved → cancelled after the ok line
    const t2 = setup();
    t2.sites.faults.beforeCommit = async () => t2.sites.block(1, 'root', 'spam');
    const op2 = await t2.publishOk();
    expect(op2).toMatchObject({ state: 'failed', error: { code: 'cancelled' } });
    expect(t2.audits().at(-1)).toBe('failed cancelled after the ok line');
  });

  it('an unpublish from the host CLI during the copy (the epoch moved, no abort in this gateway) → cancelled at the switch', async () => {
    const t = setup();
    await t.publishOk('drums');
    const h = t.held();
    const r = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    await vi.waitFor(() => expect(t.archives).toHaveLength(2));
    t.deps.clock.advance(1000);
    await t.sites.unpublish(1, 'bbbbbbbbbbbb', 'cli', { by: 'root', reason: 'cli' });
    h.release();
    const op = await t.opDone(r.json.operation.id);
    expect(op).toMatchObject({ state: 'failed', error: { code: 'cancelled' } });
    expect(t.audits().at(-1)).toBe('failed cancelled after the ok line');
    expect(t.sites.ofUser(1).sites).toEqual([]);
  });

  it('a terminal rename (the profile\'s slug changed) during the copy → cancelled; the switch checks it', async () => {
    const t = setup();
    t.sites.faults.beforeCommit = async () => {
      await t.deps.users.update(1, (p) => {
        p.projects.aaaaaaaaaaaa.slug = 'renamed';
        return p;
      });
    };
    const op = await t.publishOk();
    expect(op).toMatchObject({ state: 'failed', error: { code: 'cancelled' } });
    expect(t.sites.ofUser(1).sites).toEqual([]);
    // a trash from a terminal during a first publish: the record is gone → cancelled too
    const t2 = setup();
    t2.sites.faults.beforeCommit = async () => {
      await t2.deps.users.update(1, (p) => {
        delete p.projects.aaaaaaaaaaaa;
        return p;
      });
    };
    expect(await t2.publishOk()).toMatchObject({ state: 'failed', error: { code: 'cancelled' } });
  });

  it('a stop of the workspace during the copy → cancelled ("your workspace was stopped")', async () => {
    const t = setup();
    const h = t.held();
    const r = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    await vi.waitFor(() => expect(t.archives).toHaveLength(1));
    await t.workspaces.stop(1, 'user');
    const op = await t.opDone(r.json.operation.id);
    expect(op.error).toEqual({ code: 'cancelled', message: 'the publish was cancelled: the site was unpublished, or your workspace was stopped' });
    h.release();
    expect(t.sites.ofUser(1).sites).toEqual([]);
  });

  it('rename and trash of the project being published → 409 busy; other projects are free', async () => {
    const t = setup();
    const h = t.held();
    const r = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    await vi.waitFor(() => expect(t.archives).toHaveLength(1));
    const ren = await t.call('POST', '/api/projects/synth/rename', { to: 'synth2' });
    expect([ren.status, ren.json.code, ren.json.error]).toEqual([409, 'busy', 'a publish of this project is running — wait for it to finish']);
    const tr = await t.call('POST', '/api/projects/synth/trash', { confirm: 'synth' });
    expect([tr.status, tr.json.code]).toEqual([409, 'busy']);
    expect((await t.call('POST', '/api/projects/drums/rename', { to: 'drums2' })).status).toBe(200);
    h.release();
    expect((await t.opDone(r.json.operation.id)).state).toBe('done');
    expect((await t.call('POST', '/api/projects/synth/rename', { to: 'synth2' })).status).toBe(200);
  });

  it.each<[string, () => Promise<Readable>, Record<string, unknown>]>([
    ['nothing built', async () => Promise.reject(new SiteArchiveFailure('nothing-built')), { code: 'nothing-built', message: 'there is no successful build to publish', hint: 'Compile first.' }],
    ['no such build', async () => Promise.reject(new SiteArchiveFailure('no-such-build')), { code: 'no-such-build', message: 'build 20261001-100000 is not a successful build of this project' }],
    ['too large', async () => Promise.reject(new SiteArchiveFailure('too-large', { code: 'too-large', rule: 'bytes', bytes: 131 * MIB, limit: 100 * MIB })), { code: 'too-large', message: 'the build is 131 MB (the most is 100 MB)', hint: 'Leave large media out of the build, or ask the administrator for a higher limit.' }],
    ['a symlink', async () => Promise.reject(new SiteArchiveFailure('refused-content', { code: 'refused-content', rule: 'symlink', path: 'assets/logo.svg' })), { code: 'refused-content', message: 'assets/logo.svg is a symbolic link — publishing copies only regular files' }],
    ['outdated', async () => Promise.reject(new SiteArchiveFailure('outdated')), { code: 'outdated', message: 'your workspace runs an older halugraph', hint: 'Restart the workspace to publish.' }],
    ['changed', async () => Readable.from([siteArchiveBytes({ files: SITE, end: 'abort' })]), { code: 'changed', message: 'the build changed while it was copied — publish again' }],
    ['interrupted', async () => Readable.from([siteArchiveBytes({ files: SITE }).subarray(0, 40)]), { code: 'interrupted', message: 'the copy was cut off — publish again' }],
    ['a refused archive', async () => Readable.from([siteArchiveBytes({ files: [...SITE, ['../x', 'y']] })]), { code: 'refused-content', message: '../x has a name that starts with “.”, which is never published' }],
    [
      'the preview address',
      async () => Readable.from([siteArchiveBytes({ files: [['index.html', `https://${ALICE_PREVIEW}.preview.test/preview/`]] })]),
      { code: 'preview-link', message: `index.html contains your private preview address ${ALICE_PREVIEW}.preview.test — publishing it would make that address public. Rotate the preview link, or remove the address from the build.` },
    ],
  ])('a failure: %s', async (_name, next, error) => {
    const t = setup();
    t.answer.next = next;
    const op = await t.publishOk();
    expect(op.state).toBe('failed');
    expect(op.error).toEqual(error);
    expect(t.sites.ofUser(1).sites).toEqual([]);
    expect(t.sites.stagings.every((s) => s.state === 'discarded')).toBe(true);
    expect(t.audits()).toHaveLength(2);
  });

  it('refused-content and timeout make the user wait 5 minutes (409 busy); other failures do not', async () => {
    const t = setup({ timing: { baseMs: 100, idleMs: 50 } });
    t.answer.next = async () => Readable.from([siteArchiveBytes({ files: [...SITE, ['a\\b', 'x']] })]);
    expect((await t.publishOk()).error?.code).toBe('refused-content');
    expect(t.audits().at(-1)).toBe('refused cloud-site-refused: backslash a\\b');
    const r = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    expect([r.status, r.json.code, r.json.error]).toEqual([409, 'busy', 'your last publish failed — try again in 5 minutes']);
    t.deps.clock.advance(PUBLISH_COOLDOWN_MS);
    // a stall → timeout → the cooldown again
    t.answer.next = async () => {
      const body = new Readable({ read() {} });
      body.push(siteArchiveBytes({ files: SITE }).subarray(0, 30));
      return body;
    };
    expect((await t.publishOk()).error?.code).toBe('timeout');
    expect((await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' })).json.code).toBe('busy');
    t.deps.clock.advance(PUBLISH_COOLDOWN_MS);
    t.answer.next = async () => Readable.from([siteArchiveBytes({ files: SITE, end: 'abort' })]);
    expect((await t.publishOk()).error?.code).toBe('changed');
    expect((await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' })).status).toBe(202);
  });

  it('a failed publish that held its slot a minute or more after the archive request starts the cooldown too (interrupted, changed, a stopped workspace); a quick one, and a cancel by an unpublish, do not', async () => {
    const t = setup();
    const late = (bytes: Buffer) => async () => {
      t.deps.clock.advance(61_000); // the workspace answers a minute later (a drip, then a reset or the abort frame)
      return Readable.from([bytes]);
    };
    t.answer.next = late(siteArchiveBytes({ files: SITE }).subarray(0, 40));
    expect((await t.publishOk()).error?.code).toBe('interrupted');
    const r = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    expect([r.status, r.json.code, r.json.error]).toEqual([409, 'busy', 'your last publish failed — try again in 5 minutes']);
    t.deps.clock.advance(PUBLISH_COOLDOWN_MS);
    t.answer.next = late(siteArchiveBytes({ files: SITE, end: 'abort' }));
    expect((await t.publishOk()).error?.code).toBe('changed');
    expect((await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' })).json.code).toBe('busy');
    t.deps.clock.advance(PUBLISH_COOLDOWN_MS);
    // the workspace stops itself a minute into the copy
    t.held();
    const stopped = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    await vi.waitFor(() => expect(t.archives).toHaveLength(3));
    t.deps.clock.advance(61_000);
    await t.workspaces.stop(1, 'user');
    expect((await t.opDone(stopped.json.operation.id)).error?.code).toBe('cancelled');
    await vi.waitFor(() => expect(servicesState(t.deps).publishing.get(1)).toBeUndefined());
    const after = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    expect([after.json.code, after.json.error]).toEqual(['busy', 'your last publish failed — try again in 5 minutes']);
    t.deps.clock.advance(PUBLISH_COOLDOWN_MS);
    // the user's own unpublish cancels a long publish: no wait
    t.answer.next = async () => Readable.from([siteArchiveBytes({ files: SITE })]);
    await t.publishOk('drums');
    t.held();
    const cancelled = await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' });
    await vi.waitFor(() => expect(t.archives).toHaveLength(5));
    t.deps.clock.advance(61_000);
    expect((await t.call('POST', '/api/sites/bbbbbbbbbbbb/unpublish', {})).status).toBe(200);
    expect((await t.opDone(cancelled.json.operation.id)).error?.code).toBe('cancelled');
    await vi.waitFor(() => expect(servicesState(t.deps).publishing.get(1)).toBeUndefined()); // its slot is free
    t.answer.next = async () => Readable.from([siteArchiveBytes({ files: SITE })]);
    expect((await t.call('POST', '/api/projects/synth/publish', { compile: 'latest' })).status).toBe(202);
  });

  it('the receiver\'s deadlines count from the archive request: a workspace slow to answer gets no more time for the rest (timeout)', async () => {
    const t = setup({ timing: { baseMs: 1500, idleMs: 5000 } });
    const bytes = siteArchiveBytes({ files: SITE });
    const headerEnd = bytes.indexOf(0x0a) + 1;
    t.answer.next = async () => {
      await new Promise((r) => setTimeout(r, 1000)); // the answer's headers take most of the base
      const body = new Readable({ read() {} });
      body.push(bytes.subarray(0, headerEnd));
      setTimeout(() => {
        body.push(bytes.subarray(headerEnd));
        body.push(null);
      }, 1000);
      return body;
    };
    expect((await t.publishOk()).error?.code).toBe('timeout');
  });

  it('a publish that makes its site the default is audited: the ok line says so, and a site-default-set line follows the switch', async () => {
    const t = setup();
    const defaults = () => t.deps.audit.entries.filter((e) => e.event === 'site-default-set').map((e) => [e.target, e.result, e.reason]);
    expect((await t.publishOk('synth', { compile: '20261001-100000', makeDefault: true })).state).toBe('done');
    expect(t.audits().at(-1)).toMatch(/^ok 20261001-100000, 2 files, \d+ bytes, version [0-9a-f]+, manifest sha256 [0-9a-f]{64}, made the default$/);
    expect(defaults()).toEqual([['alice/synth', 'ok', 'publish']]);
    expect(t.sites.ofUser(1).defaultProjectId).toBe('aaaaaaaaaaaa');
    // republishing the default (the dialog sends makeDefault: isDefault): nothing changes at the root URL, no line
    expect((await t.publishOk('synth', { compile: '20261001-100000', makeDefault: true })).state).toBe('done');
    expect(t.audits().at(-1)).toMatch(/manifest sha256 [0-9a-f]{64}$/);
    expect(defaults()).toHaveLength(1);
    // without it: no default line, the ok line as before
    expect((await t.publishOk('drums')).state).toBe('done');
    expect(t.audits().at(-1)).toMatch(/manifest sha256 [0-9a-f]{64}$/);
    expect(defaults()).toHaveLength(1);
    // a switch that fails writes no default line
    t.sites.faults.commit = () => new Error('rename failed');
    expect((await t.publishOk('drums', { compile: '20261001-100000', makeDefault: true })).state).toBe('failed');
    expect(defaults()).toHaveLength(1);
  });

  it('a full disk in the receive → sites-full; the supervisor\'s free text reaches the journal only', async () => {
    const t = setup();
    t.sites.faults.add = () => Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    expect((await t.publishOk()).error).toEqual({ code: 'sites-full', message: "halugraph's disk for published sites is full — try again later" });
    const phishing = 'Sign in again at https://evil.example/';
    t.sites.faults.add = undefined;
    t.answer.next = async () => Promise.reject(new SiteArchiveFailure('refused-content', { code: 'refused-content', rule: 'special', path: 'x' }, phishing));
    const op = await t.publishOk();
    expect(JSON.stringify(op)).not.toContain('evil');
    expect(JSON.stringify(t.deps.audit.entries)).not.toContain('evil');
    expect(t.deps.logs.some((l) => l.includes('evil.example'))).toBe(true);
  });

  it('the store\'s own refusal of a file is shown as that refusal; damaged storage meanwhile is sites-unavailable', async () => {
    const t = setup();
    t.sites.faults.add = () => Object.assign(new Error('refused path'), { code: 'refused-content', refusal: { code: 'refused-content', rule: 'control', path: 'a\u0007b' } });
    expect((await t.publishOk()).error).toEqual({ code: 'refused-content', message: 'a\\u{0007}b contains a control character' });
    const t2 = setup();
    const stage = t2.sites.stage.bind(t2.sites);
    t2.sites.stage = async (u, p) => {
      t2.sites.damaged = true;
      return stage(u, p);
    };
    expect((await t2.publishOk()).error?.code).toBe('sites-unavailable');
  });

  it('a workspace that cannot answer the route (an old SupervisorClient) is outdated; a SiteArchiveError without a refusal is failed', async () => {
    const t = setup();
    delete (t.supervisor as { siteArchive?: unknown }).siteArchive;
    expect((await t.publishOk()).error?.code).toBe('outdated');
    const t2 = setup();
    t2.answer.next = async () => Promise.reject(new SiteArchiveError('refused-content'));
    expect((await t2.publishOk()).error).toEqual({ code: 'failed', message: 'the publish failed' });
  });
});

describe.skipIf(skipWin)('POST /_/api/sites/<id>/unpublish and /_/api/sites/default — cloud mode is Linux-only (spec §13)', () => {
  it('unpublish: gone at once, the default cleared, audited; another user\'s project id → 404 not-published', async () => {
    const t = setup();
    await t.publishOk('synth', { compile: 'latest', makeDefault: true });
    expect((await t.call('POST', '/api/sites/aaaaaaaaaaaa/unpublish', {}, 2)).json.code).toBe('not-published');
    for (const id of ['zzzzzzzzzzzz', 'AAAAAAAAAAAA', 'aaaa', 'cccccccccccc']) expect((await t.call('POST', `/api/sites/${id}/unpublish`, {})).json.code, id).toBe('not-published');
    expect((await t.call('POST', '/api/sites/aaaaaaaaaaaa/unpublish', { force: true })).status).toBe(400);
    const r = await t.call('POST', '/api/sites/aaaaaaaaaaaa/unpublish', {});
    expect(r.status).toBe(200);
    expect(r.json.publish).toMatchObject({ domain: 'halugraph.cc', siteUrl: 'https://alice.halugraph.cc/', sites: [], usedBytes: 0 });
    expect(r.json.publish.defaultProjectId).toBeUndefined();
    expect(t.sites.ofUser(1).sites).toEqual([]);
    expect(t.deps.audit.entries.filter((e) => e.event === 'site-unpublished').map((e) => [e.target, e.reason])).toEqual([['alice/synth', 'user']]);
  });

  it('an unpublish goes ahead when its audit line cannot be written (the journal gets it)', async () => {
    const t = setup();
    await t.publishOk();
    t.deps.audit.failIf = (e) => e.event === 'site-unpublished';
    expect((await t.call('POST', '/api/sites/aaaaaaaaaaaa/unpublish', {})).status).toBe(200);
    expect(t.sites.ofUser(1).sites).toEqual([]);
    expect(t.deps.logs.some((l) => l.includes('site-unpublished'))).toBe(true);
  });

  it('default: one of the caller\'s served sites or null; audited first (a failed write → 503, nothing changes)', async () => {
    const t = setup();
    await t.publishOk('synth');
    await t.publishOk('drums');
    const r = await t.call('POST', '/api/sites/default', { projectId: 'bbbbbbbbbbbb' });
    expect(r.status).toBe(200);
    expect(r.json.publish.defaultProjectId).toBe('bbbbbbbbbbbb');
    expect((await t.call('POST', '/api/sites/default', { projectId: null })).json.publish.defaultProjectId).toBeUndefined();
    expect(t.deps.audit.entries.filter((e) => e.event === 'site-default-set').map((e) => e.target)).toEqual(['alice/drums', 'alice: none']);
    for (const body of [{}, { projectId: 'nope' }, { projectId: 5 }, { projectId: null, x: 1 }]) expect((await t.call('POST', '/api/sites/default', body)).json.code, JSON.stringify(body)).toBe('bad-request');
    expect((await t.call('POST', '/api/sites/default', { projectId: 'cccccccccccc' })).json.code).toBe('not-published');
    expect((await t.call('POST', '/api/sites/default', { projectId: 'aaaaaaaaaaaa' }, 2)).json.code).toBe('not-published');
    // an orphan is not served → 404
    await t.deps.users.update(1, (p) => {
      delete p.projects.aaaaaaaaaaaa;
      return p;
    });
    expect((await t.call('POST', '/api/sites/default', { projectId: 'aaaaaaaaaaaa' })).json.code).toBe('not-published');
    t.deps.audit.failIf = (e) => e.event === 'site-default-set';
    const failed = await t.call('POST', '/api/sites/default', { projectId: 'bbbbbbbbbbbb' });
    expect([failed.status, failed.json.code]).toEqual([503, 'audit-failed']);
    expect(t.sites.ofUser(1).defaultProjectId).toBeNull();
  });
});

describe.skipIf(skipWin)('publishing a featured work (spec §13.16) — cloud mode is Linux-only (spec §13)', () => {
  /** alice's synth published and pinned; the card a picture. */
  async function featuredSetup() {
    const t = setup({ featured: true });
    const op = await t.publishOk('synth');
    const live = t.sites.ofUser(1).sites[0];
    t.cards.cards.set(live.version, pictureCard(live.version));
    await t.sites.pin({ userId: 1, projectId: 'aaaaaaaaaaaa', by: 'root', max: 50 });
    t.deps.featured!.invalidate(); // as the admin's pin route does
    t.deps.audit.entries.length = 0;
    return { ...t, op };
  }

  it('an unpublish of a pinned work removes the pin in the same write: site-unpublished, then featured-unpin unpublished by the owner', async () => {
    const t = await featuredSetup();
    const r = await t.call('POST', '/api/sites/aaaaaaaaaaaa/unpublish', {});
    expect(r.status).toBe(200);
    expect(t.sites.featured().pins).toEqual([]);
    expect(t.deps.audit.entries.map((e) => [e.event, e.target, e.result, e.reason, e.actor?.login])).toEqual([
      ['site-unpublished', 'alice/synth', 'ok', 'user', 'alice'],
      ['featured-unpin', 'alice/synth', 'ok', 'unpublished', 'alice'],
    ]);
    expect(r.json.publish.artist).toEqual({ shownName: 'alice', noFeature: false });
  });

  it('with the audit log failing, it still unpublishes and unpins (the journal gets both lines)', async () => {
    const t = await featuredSetup();
    t.deps.audit.fail = true;
    expect((await t.call('POST', '/api/sites/aaaaaaaaaaaa/unpublish', {})).status).toBe(200);
    expect(t.sites.ofUser(1).sites).toEqual([]);
    expect(t.sites.featured().pins).toEqual([]);
    expect(t.deps.logs.filter((l) => l.includes('site-unpublished') || l.includes('featured-unpin'))).toHaveLength(2);
  });

  it('a store that fails after featured.json was written (the index write): the removed pin still gets its featured-unpin line', async () => {
    const t = await featuredSetup();
    const unpublish = t.sites.unpublish.bind(t.sites);
    t.sites.unpublish = async (...a) => {
      await unpublish(...a);
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    };
    expect((await t.call('POST', '/api/sites/aaaaaaaaaaaa/unpublish', {})).status).toBeGreaterThanOrEqual(500);
    expect(t.sites.featured().pins).toEqual([]);
    expect(t.deps.audit.entries.map((e) => [e.event, e.target, e.result, e.reason, e.actor?.login])).toEqual([
      ['site-unpublished', 'alice/synth', 'ok', 'user', 'alice'],
      ['featured-unpin', 'alice/synth', 'ok', 'unpublished', 'alice'],
    ]);
  });

  it('a featured.json write that fails never fails the unpublish: the pin is hidden at once and the line still written', async () => {
    const t = await featuredSetup();
    t.sites.faults.featuredWrite = () => new Error('EIO');
    expect((await t.call('POST', '/api/sites/aaaaaaaaaaaa/unpublish', {})).status).toBe(200);
    expect(t.sites.featured().pins).toEqual([]);
    expect(t.sites.pending).toHaveLength(1);
    expect(t.deps.audit.entries.filter((e) => e.event === 'featured-unpin').map((e) => e.reason)).toEqual(['unpublished']);
    expect(t.deps.logs.some((l) => l.includes('featured.json could not be written'))).toBe(true);
  });

  it('a republish of a pinned work: the ok line adds "; featured: waits for approval"; the operation\'s site and project say waiting', async () => {
    const t = await featuredSetup();
    expect(t.op.site?.featured).toBeUndefined(); // published before it was pinned
    const op = await t.publishOk('synth');
    expect(op.state).toBe('done');
    const ok = t.audits().find((l) => l.startsWith('ok 2026'));
    expect(ok).toMatch(/, manifest sha256 [0-9a-f]{64}; featured: waits for approval$/);
    expect(op.site?.featured).toEqual({ url: 'https://halugraph.cc/', waiting: true });
    expect(op.project?.site?.featured).toEqual({ url: 'https://halugraph.cc/', waiting: true });
    // a work that is not pinned: no such reason
    await t.publishOk('drums');
    expect(t.audits().filter((l) => l.startsWith('ok 2026')).at(-1)).not.toContain('featured');
  });

  it('the default route\'s answer carries the artist and the chips', async () => {
    const t = await featuredSetup();
    const r = await t.call('POST', '/api/sites/default', { projectId: 'aaaaaaaaaaaa' });
    expect(r.status).toBe(200);
    expect(r.json.publish.sites[0].featured).toEqual({ url: 'https://halugraph.cc/', hero: true });
    expect(r.json.publish.artist.shownName).toBe('alice');
  });
});

