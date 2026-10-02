import { CLOUD_ROUTES, PUBLISH_ROUTE_KEYS } from '../../shared/cloudApi';
import type { ProjectRecord, UserProfile } from '../contracts';
import {
  FakeHttpFailure,
  fakeDeps,
  fakeSupervisor,
  invokeRoute,
  profile,
  session,
  testConfig,
  type FakeSupervisor,
} from '../testing/serviceFakes';
import { INERT_GITHUB } from '../config';
import { apiRoutes, NO_BACKUPS_NOTICE, splitFullName } from './apiRoutes';
import { fakeSites } from './fakeSites';
import { previewServiceFor } from './previewHost';
import { createOperationStore, servicesState } from './operations';
import { createWorkspaceManager } from './workspaces';

const GIB = 1024 ** 3;
const skipWin = process.platform === 'win32';

const rec = (id: string, slug: string, extra: Partial<ProjectRecord> = {}): ProjectRecord => ({ id, slug, previewId: 'abcdefghijklmnop', createdAt: '2026-09-01T00:00:00.000Z', ...extra });

function setup(o: { users?: UserProfile[]; supervisor?: FakeSupervisor; config?: ReturnType<typeof testConfig> } = {}) {
  const base = fakeDeps({
    config: o.config,
    users: o.users ?? [profile(1, 'alice', 1, [rec('aaaaaaaaaaaa', 'synth', { target: { installationId: 5, repoId: 50, fullName: 'alice/synth' } })]), profile(2, 'bob')],
  });
  const supervisor = o.supervisor ?? fakeSupervisor({ synth: { name: 'My synth' } });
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
  const sites = fakeSites(base.clock);
  const deps = { ...base, workspaces, operations, sites };
  const routes = apiRoutes(deps);
  const user = async (id: number) => (await base.users.get(id))!;
  const call = async (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, as = 1) => invokeRoute(routes, { method, path, user: await user(as), body });
  const running = async () => {
    workspaces.start(await user(1));
    await vi.waitFor(() => expect(workspaces.status(1).status).toBe('running'));
  };
  const opDone = async (id: string, as = 1) => {
    await vi.waitFor(() => expect(operations.get(id, as)?.state).not.toBe('running'), { timeout: 3000 });
    return operations.get(id, as)!;
  };
  return { deps, routes, supervisor, workspaces, operations, call, user, running, opDone, sites };
}

/** A published site of user 1's project straight in the fake store. */
async function publishedSite(sites: ReturnType<typeof fakeSites>, projectId: string, slug: string, files: string[] = ['index.html'], makeDefault = false) {
  const st = await sites.stage(1, projectId);
  for (const f of files) await st.add(f, 1, (async function* () { yield Buffer.from('x'); })());
  await st.seal({ slug, compile: '20261001-100000', skipped: 2 });
  await st.commit({ epoch: sites.ofUser(1).epoch, makeDefault, stillValid: async () => true });
}

const PUBLISHING = { domain: 'halugraph.cc', access: 'everyone' as const, maxSites: 10, maxSiteBytes: 100 * 1024 * 1024, maxSiteFiles: 5000 };

describe('the gateway API routes (spec §13.2)', () => {
  it('serves every CLOUD_ROUTES entry except identity (logout, sessions, password sign-in), admin and publishing (publishRoutes.ts)', () => {
    const { routes } = setup();
    const have = new Set(routes.map((r) => `${r.method} /_${r.path.replace(/:(\w+)/g, '<$1>')}`));
    const publishing: readonly string[] = PUBLISH_ROUTE_KEYS;
    const owned = Object.entries(CLOUD_ROUTES)
      .filter(([k]) => !['logout', 'sessions', 'endSession', 'endAllSessions', 'passwordSignIn'].includes(k) && !k.startsWith('admin') && !publishing.includes(k))
      .map(([, v]) => v);
    expect([...have].sort()).toEqual([...owned].sort());
    for (const r of routes) {
      expect(r.scope).toBe('gateway');
      expect(r.auth).toBe('user');
    }
  });
  it('serves CLOUD_ROUTES.previewHandoff, POST /_/api/preview-handoff (the completion, spec §13.7 Preview access), for signed-in users', () => {
    const { routes } = setup();
    expect(CLOUD_ROUTES.previewHandoff).toBe('POST /_/api/preview-handoff');
    expect(routes.filter((r) => r.path === '/api/preview-handoff').map((r) => [r.method, r.scope, r.auth, r.body])).toEqual([['POST', 'gateway', 'user', 'json']]);
  });
  it('splits GitHub full names strictly', () => {
    expect(splitFullName('alice/synth')).toEqual({ owner: 'alice', repo: 'synth' });
    for (const bad of ['', 'a', 'a/b/c', '../x', 'a/..', 'a b/c', '-a/b', 'a/b c', 'a/' + 'x'.repeat(101)]) expect(splitFullName(bad)).toBeNull();
  });
});

describe.skipIf(skipWin)('GET /_/api/me — cloud mode is Linux-only (spec §13)', () => {
  it('describes a stopped workspace without starting it', async () => {
    const t = setup();
    t.deps.wsd.usageOf.set(1, { bytesUsed: 10 * GIB, bytesTotal: 50 * GIB, inodesUsed: 0, inodesTotal: 0 });
    const r = await t.call('GET', '/api/me');
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.json).toMatchObject({
      user: { id: 1, login: 'alice', role: 'user', limits: { quotaBytes: 50 * GIB, maxProjects: 20 } },
      workspace: { status: 'stopped' },
      usage: { usedBytes: 10 * GIB, level: 'ok' },
      projects: [
        {
          id: 'aaaaaaaaaaaa',
          slug: 'synth',
          url: 'https://halugraph.test/alice/synth/',
          previewBaseUrl: 'https://abcdefghijklmnop.preview.test/preview/',
          running: false,
          target: { owner: 'alice', repo: 'synth', htmlUrl: 'https://github.test/alice/synth' },
        },
      ],
      githubAuthorized: false,
      githubInstallUrl: 'https://github.test/apps/halugraph/installations/new',
      notices: [NO_BACKUPS_NOTICE],
    });
    expect(t.deps.wsd.ensures).toHaveLength(0);
    t.deps.tokens.set(session(1).publicId, 'gho_x', 0);
    expect((await t.call('GET', '/api/me')).json.githubAuthorized).toBe(true);
  });

  it('adds names, sizes and projects made in a terminal while the workspace runs', async () => {
    const t = setup();
    await t.running();
    t.supervisor.projectsBySlug.set('from-terminal', { running: false, token: 'x'.repeat(43) });
    const r = await t.call('GET', '/api/me');
    expect(r.json.workspace.status).toBe('running');
    expect(r.json.projects.map((p: { slug: string }) => p.slug)).toEqual(['from-terminal', 'synth']);
    expect(r.json.projects[1]).toMatchObject({ name: 'My synth', sizeBytes: 1000, compilesBytes: 10 });
    expect(r.json.trashBytes).toBe(5);
    // malformed sizes are ignored
    t.supervisor.hooks.usage = async () => ({ projects: [{ slug: 'synth', bytes: -1, compilesBytes: 'x' }], trashBytes: 'lots' });
    const again = await t.call('GET', '/api/me');
    expect(again.json.projects[1].sizeBytes).toBeUndefined();
    expect(again.json.trashBytes).toBeUndefined();
  });

  it('answers 403 when the ACL no longer allows the user', async () => {
    const t = setup();
    (t.deps.acl as unknown as { denied: Set<number> }).denied.add(1);
    expect((await t.call('GET', '/api/me')).status).toBe(403);
  });
});

describe.skipIf(skipWin)('projects — cloud mode is Linux-only (spec §13)', () => {
  it.each([
    [{}, 'a project name is required'],
    [{ slug: '' }, 'invalid project name: a project name is required'],
    [{ slug: 'Bad Name' }, 'invalid project name'],
    [{ slug: 'con' }, 'reserved device name'],
    [{ slug: 'ok', name: 5 }, 'name must be a text'],
    [{ slug: 'ok', description: 'a\u0000b' }, 'control characters'],
    [{ slug: 'ok', fromRepoId: -1 }, 'fromRepoId'],
    [[1, 2], 'JSON object'],
  ])('refuses %j with 400', async (body, message) => {
    const t = setup();
    const r = await t.call('POST', '/api/projects', body);
    expect(r.status).toBe(400);
    expect(r.json.error).toContain(message);
  });

  it('refuses an existing name and the max_projects limit with 409', async () => {
    const t = setup();
    expect((await t.call('POST', '/api/projects', { slug: 'synth' })).status).toBe(409);
    const many = setup({ config: testConfig({ limits: { ...testConfig().limits, maxProjects: 1 } }) });
    const r = await many.call('POST', '/api/projects', { slug: 'other' });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe('you have reached your limit of 1 projects');
  });

  it('answers 507 when the workspace is full or the host is low on disk', async () => {
    const t = setup();
    await t.running();
    t.deps.wsd.usageOf.set(1, { bytesUsed: 49.5 * GIB, bytesTotal: 50 * GIB, inodesUsed: 0, inodesTotal: 0 });
    await t.workspaces.tick();
    const r = await t.call('POST', '/api/projects', { slug: 'new-one' });
    expect(r.status).toBe(507);
    expect(r.json).toMatchObject({ error: 'your workspace is full (49.5 of 50 GB)', code: 'full' });
  });

  it('creates a project as an operation, starting the workspace first', async () => {
    const t = setup();
    const r = await t.call('POST', '/api/projects', { slug: 'new-synth', name: 'New synth', description: 'Ünïcödé' });
    expect(r.status).toBe(202);
    expect(r.json.operation).toMatchObject({ kind: 'create', state: 'running' });
    const op = await t.opDone(r.json.operation.id);
    expect(op).toMatchObject({ state: 'done', project: { slug: 'new-synth', name: 'New synth', url: 'https://halugraph.test/alice/new-synth/' } });
    expect(t.supervisor.calls.find((c) => c.method === 'create')?.args[0]).toEqual({ slug: 'new-synth', name: 'New synth', description: 'Ünïcödé' });
    const p = await t.user(1);
    const created = Object.values(p.projects).find((x) => x.slug === 'new-synth')!;
    expect(created.id).toMatch(/^[0-9a-f]{12}$/);
    expect(created.target).toBeUndefined();
    expect(t.deps.audit.entries.some((a) => a.event === 'project-created' && a.target === 'new-synth')).toBe(true);
    // another user never sees the operation
    expect((await t.call('GET', `/api/operations/${op.id}`, undefined, 2)).status).toBe(404);
    expect((await t.call('GET', `/api/operations/${op.id}`)).json.operation.state).toBe('done');
  });

  it('fails the operation when the workspace cannot start', async () => {
    const t = setup({ config: testConfig({ capacity: { maxRunningWorkspaces: 0, maxCommittedMemoryGb: 36, minMemAvailableGb: 3, maxConcurrentJobs: 2 } }) });
    const r = await t.call('POST', '/api/projects', { slug: 'new-synth' });
    const op = await t.opDone(r.json.operation.id);
    expect(op).toMatchObject({ state: 'failed', error: { code: 'busy' } });
  });

  it('renames a project (id and target kept), auditing first', async () => {
    const t = setup();
    expect((await t.call('POST', '/api/projects/synth/rename', { to: 'Bad' })).status).toBe(400);
    expect((await t.call('POST', '/api/projects/synth/rename', { to: 'synth' })).status).toBe(400);
    expect((await t.call('POST', '/api/projects/nope/rename', { to: 'x' })).status).toBe(404);
    const r = await t.call('POST', '/api/projects/synth/rename', { to: 'renamed' });
    expect(r.status).toBe(200);
    expect(r.json.project).toMatchObject({ id: 'aaaaaaaaaaaa', slug: 'renamed', target: { repo: 'synth' } });
    const p = await t.user(1);
    expect(Object.values(p.projects)).toEqual([expect.objectContaining({ id: 'aaaaaaaaaaaa', slug: 'renamed', target: expect.objectContaining({ fullName: 'alice/synth' }) })]);
    expect(t.deps.audit.entries.find((a) => a.event === 'project-renamed')).toMatchObject({ target: 'synth → renamed', actor: { id: 1, login: 'alice' }, ip: '203.0.113.9' });
  });

  it('refuses an action whose audit line cannot be written', async () => {
    const t = setup();
    await t.running();
    t.deps.audit.fail = true;
    const r = await t.call('POST', '/api/projects/synth/rename', { to: 'renamed' });
    expect(r.status).toBe(503);
    expect(t.supervisor.calls.some((c) => c.method === 'rename')).toBe(false);
    expect(Object.values((await t.user(1)).projects)[0].slug).toBe('synth');
  });

  it('moves a project to the trash only with the name as confirmation', async () => {
    const t = setup();
    expect((await t.call('POST', '/api/projects/synth/trash', { confirm: 'Synth' })).status).toBe(400);
    expect((await t.call('POST', '/api/projects/synth/trash', {})).status).toBe(400);
    const r = await t.call('POST', '/api/projects/synth/trash', { confirm: 'synth' });
    expect(r.status).toBe(200);
    expect(Object.keys((await t.user(1)).projects)).toEqual([]);
    expect(t.supervisor.calls.some((c) => c.method === 'trash' && c.args[0] === 'synth')).toBe(true);
    expect(r.body).not.toContain('2026'); // the supervisor's trash path is not echoed
  });

  it('maps a supervisor 409 on rename to a conflict', async () => {
    const t = setup();
    await t.running();
    t.supervisor.projectsBySlug.set('taken', { running: false, token: 'x'.repeat(43) });
    // the record does not know "taken" yet (made in a terminal): the supervisor refuses
    const r = await t.call('POST', '/api/projects/synth/rename', { to: 'taken' });
    expect(r.status).toBe(409);
  });

  it('stops one project server', async () => {
    const t = setup();
    await t.running();
    await t.workspaces.ensureProject(await t.user(1), (await t.user(1)).projects.aaaaaaaaaaaa);
    const r = await t.call('POST', '/api/projects/synth/stop', {});
    expect(r.status).toBe(200);
    expect(r.json.project.running).toBe(false);
    expect(t.workspaces.peekProject(1, 'synth')).toBeNull();
  });

  it('rotates the preview id and restarts a running project server with the new URL', async () => {
    const t = setup();
    await t.running();
    await t.workspaces.ensureProject(await t.user(1), (await t.user(1)).projects.aaaaaaaaaaaa);
    const r = await t.call('POST', '/api/projects/synth/preview/rotate', {});
    expect(r.status).toBe(200);
    const id = (await t.user(1)).projects.aaaaaaaaaaaa.previewId;
    expect(id).toMatch(/^[a-z2-7]{16}$/);
    expect(id).not.toBe('abcdefghijklmnop');
    expect(r.json.project.previewBaseUrl).toBe(`https://${id}.preview.test/preview/`);
    expect(t.supervisor.starts.map((s) => s.o.previewBaseUrl)).toEqual(['https://abcdefghijklmnop.preview.test/preview/', `https://${id}.preview.test/preview/`]);
    expect(t.deps.audit.entries.some((a) => a.event === 'preview-rotated')).toBe(true);
  });
});

describe.skipIf(skipWin)('publishing in the dashboard API (spec §13.13) — cloud mode is Linux-only (spec §13)', () => {
  const users = () => [profile(1, 'alice', 1, [rec('aaaaaaaaaaaa', 'synth'), rec('bbbbbbbbbbbb', 'drums')]), profile(2, 'bob')];

  it('publishing off: no publish in /_/api/me and no site on any project', async () => {
    const t = setup({ users: users() });
    await publishedSite(t.sites, 'aaaaaaaaaaaa', 'synth');
    const r = await t.call('GET', '/api/me');
    expect('publish' in r.json).toBe(false);
    expect(r.json.projects.every((p: Record<string, unknown>) => !('site' in p))).toBe(true);
  });

  it('/_/api/me carries publish, and each published project its site (the default with what it shadows)', async () => {
    const t = setup({ users: users(), config: testConfig({ publish: PUBLISHING }) });
    await publishedSite(t.sites, 'aaaaaaaaaaaa', 'synth', ['index.html', 'drums/x.html'], true);
    await publishedSite(t.sites, 'bbbbbbbbbbbb', 'drums');
    const r = await t.call('GET', '/api/me');
    expect(r.json.publish).toMatchObject({ domain: 'halugraph.cc', siteUrl: 'https://alice.halugraph.cc/', maxSites: 10, usedBytes: 3, defaultProjectId: 'aaaaaaaaaaaa', defaultTopNames: ['drums', 'index.html'] });
    expect(r.json.publish.problem).toBeUndefined();
    const synth = r.json.projects.find((p: { slug: string }) => p.slug === 'synth');
    expect(synth.site).toMatchObject({ projectId: 'aaaaaaaaaaaa', url: 'https://alice.halugraph.cc/synth/', isDefault: true, skipped: 2, shadowed: ['drums'] });
    expect(r.json.projects.find((p: { slug: string }) => p.slug === 'drums').site).toMatchObject({ url: 'https://alice.halugraph.cc/drums/', isDefault: false });
    // the problem for a user who may not publish (access: acl, no publish: true)
    const acl = setup({ users: users(), config: testConfig({ publish: { ...PUBLISHING, access: 'acl' } }) });
    expect((await acl.call('GET', '/api/me')).json.publish.problem).toEqual({ code: 'not-allowed', text: "Publishing isn't turned on for your account — ask the administrator." });
  });

  it('a rename keeps the site (its path follows the project); the answer shows the new address', async () => {
    const t = setup({ users: users(), config: testConfig({ publish: PUBLISHING }) });
    await publishedSite(t.sites, 'aaaaaaaaaaaa', 'synth');
    t.supervisor.projectsBySlug.set('drums', { running: false, token: 'x'.repeat(43) });
    const r = await t.call('POST', '/api/projects/synth/rename', { to: 'neon-synth' });
    expect(r.status).toBe(200);
    expect(r.json.project.site).toMatchObject({ slug: 'neon-synth', url: 'https://alice.halugraph.cc/neon-synth/' });
    expect(t.sites.ofUser(1).sites).toHaveLength(1);
  });

  it('a trash takes the site down (reason trash, audited; a failed audit line still takes it down); a project without a site writes no such line', async () => {
    const t = setup({ users: users(), config: testConfig({ publish: PUBLISHING }) });
    t.supervisor.projectsBySlug.set('drums', { running: false, token: 'x'.repeat(43) });
    await publishedSite(t.sites, 'aaaaaaaaaaaa', 'synth');
    const epoch = t.sites.ofUser(1).epoch;
    t.deps.clock.advance(1000);
    const running = new AbortController();
    servicesState(t.deps).publishing.acquire(1, { projectId: 'bbbbbbbbbbbb', opId: 'op_x', abort: running });
    t.deps.audit.failIf = (e) => e.event === 'site-unpublished';
    expect((await t.call('POST', '/api/projects/synth/trash', { confirm: 'synth' })).status).toBe(200);
    expect(t.sites.ofUser(1).sites).toEqual([]);
    expect(t.sites.ofUser(1).epoch).toBeGreaterThan(epoch);
    expect(t.sites.calls).toContain('unpublish 1 aaaaaaaaaaaa trash');
    expect(running.signal.aborted).toBe(true);
    expect(t.deps.logs.some((l) => l.includes('site-unpublished'))).toBe(true);
    t.deps.audit.failIf = null;
    const t2 = setup({ users: users(), config: testConfig({ publish: PUBLISHING }) });
    t2.supervisor.projectsBySlug.set('drums', { running: false, token: 'x'.repeat(43) });
    await publishedSite(t2.sites, 'aaaaaaaaaaaa', 'synth');
    expect((await t2.call('POST', '/api/projects/drums/trash', { confirm: 'drums' })).status).toBe(200);
    expect((await t2.call('POST', '/api/projects/synth/trash', { confirm: 'synth' })).status).toBe(200);
    expect(t2.deps.audit.entries.filter((e) => e.event === 'site-unpublished').map((e) => [e.target, e.reason])).toEqual([['alice/synth', 'trash']]);
  });

  it('rename and trash answer 409 busy while that project publishes', async () => {
    const t = setup({ users: users(), config: testConfig({ publish: PUBLISHING }) });
    t.supervisor.projectsBySlug.set('drums', { running: false, token: 'x'.repeat(43) });
    servicesState(t.deps).publishing.acquire(1, { projectId: 'aaaaaaaaaaaa', opId: 'op_x', abort: new AbortController() });
    for (const [path, body] of [
      ['/api/projects/synth/rename', { to: 'other' }],
      ['/api/projects/synth/trash', { confirm: 'synth' }],
    ] as const) {
      const r = await t.call('POST', path, body);
      expect([r.status, r.json.code, r.json.error]).toEqual([409, 'busy', 'a publish of this project is running — wait for it to finish']);
    }
    expect((await t.call('POST', '/api/projects/drums/rename', { to: 'drums2' })).status).toBe(200);
    expect(t.supervisor.calls.some((c) => c.method === 'trash')).toBe(false);
  });
});

describe.skipIf(skipWin)('auth: password — no GitHub (spec §13.3 Password sign-in) — cloud mode is Linux-only (spec §13)', () => {
  const pw = () => testConfig({ auth: 'password', github: { ...INERT_GITHUB } });

  it('GitHub repositories, push targets and import answer 409 not-available — even with a token in the vault', async () => {
    const t = setup({ config: pw() });
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    let asked = 0;
    t.deps.github.pushableRepos = async () => {
      asked++;
      return [{ id: 77, installationId: 9, owner: 'alice', repo: 'other', private: true, htmlUrl: '' }];
    };
    for (const [m, p, b] of [
      ['GET', '/api/github/repos', undefined],
      ['PUT', '/api/projects/synth/target', { repoId: 77 }],
      ['PUT', '/api/projects/synth/target', { repoId: null }],
      ['POST', '/api/projects', { slug: 'imported', fromRepoId: 77 }],
    ] as const) {
      const r = await t.call(m, p, b);
      expect([m, p, r.status]).toEqual([m, p, 409]);
      expect(r.json).toMatchObject({ error: 'GitHub is not connected on this server', code: 'not-available' });
    }
    expect(asked).toBe(0);
    expect(t.deps.wsd.jobs).toHaveLength(0);
    expect(t.deps.audit.entries).toEqual([]);
    expect((await t.user(1)).projects.aaaaaaaaaaaa.target).toEqual({ installationId: 5, repoId: 50, fullName: 'alice/synth' });
  });

  it('a project without fromRepoId is created as usual', async () => {
    const t = setup({ config: pw() });
    const r = await t.call('POST', '/api/projects', { slug: 'fresh', fromRepoId: null });
    expect(r.status).toBe(202);
    expect((await t.opDone(r.json.operation.id)).state).toBe('done');
  });

  it('/_/api/me says auth: password and shows nothing of GitHub (no install link, no targets, never authorized)', async () => {
    const t = setup({ config: pw() });
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    const r = await t.call('GET', '/api/me');
    expect(r.status).toBe(200);
    expect(r.json.auth).toBe('password');
    expect(r.json.githubAuthorized).toBe(false);
    expect(r.json.githubInstallUrl).toBe('');
    expect(r.json.projects[0].target).toBeUndefined();
    expect(JSON.stringify(r.json)).not.toMatch(/github\.invalid|installations/);
  });

  it('with auth: github, /_/api/me says so', async () => {
    const r = await setup().call('GET', '/api/me');
    expect(r.json.auth).toBe('github');
  });
});

describe.skipIf(skipWin)('push targets and GitHub repositories — cloud mode is Linux-only (spec §13)', () => {
  const repos = [
    { id: 77, installationId: 9, owner: 'alice', repo: 'other', private: true, htmlUrl: 'https://evil.test/x' },
    { id: 78, installationId: 9, owner: '../x', repo: 'y', private: false, htmlUrl: '' },
  ];

  it('needs a GitHub authorization (409 auth-required, never 401)', async () => {
    const t = setup();
    for (const [m, p, b] of [
      ['GET', '/api/github/repos', undefined],
      ['PUT', '/api/projects/synth/target', { repoId: 77 }],
      ['POST', '/api/projects', { slug: 'imported', fromRepoId: 77 }],
    ] as const) {
      const r = await t.call(m, p, b);
      expect(r.status).toBe(409);
      expect(r.json.code).toBe('auth-required');
      expect(r.json.hint).toContain('/_/auth/login?return=%2Falice%2F');
    }
  });

  it('lists only well-formed repositories, with GitHub links built by the gateway', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    t.deps.github.pushableRepos = async () => repos;
    const r = await t.call('GET', '/api/github/repos');
    expect(r.json).toEqual({ repos: [{ id: 77, installationId: 9, owner: 'alice', repo: 'other', private: true, htmlUrl: 'https://github.test/alice/other' }] });
  });

  it('drops a token GitHub rejects', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_old', 0);
    t.deps.github.fail = new FakeHttpFailure(401, 'Bad credentials');
    const r = await t.call('GET', '/api/github/repos');
    expect(r.json.code).toBe('auth-required');
    expect(t.deps.tokens.get(session(1).publicId)).toBeNull();
  });

  it('binds only a repository the user can push to, and unbinds with null', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    t.deps.github.pushableRepos = async () => repos;
    expect((await t.call('PUT', '/api/projects/synth/target', { repoId: 999 })).json.code).toBe('repo-missing');
    expect((await t.call('PUT', '/api/projects/synth/target', { repoId: 78 })).status).toBe(404);
    expect((await t.call('PUT', '/api/projects/synth/target', { repoId: 'x' })).status).toBe(400);
    expect((await t.call('PUT', '/api/projects/synth/target', {})).status).toBe(400);
    const r = await t.call('PUT', '/api/projects/synth/target', { repoId: 77 });
    expect(r.status).toBe(200);
    expect(r.json.project.target).toEqual({ owner: 'alice', repo: 'other', htmlUrl: 'https://github.test/alice/other' });
    expect((await t.user(1)).projects.aaaaaaaaaaaa.target).toEqual({ installationId: 9, repoId: 77, fullName: 'alice/other' });
    const u = await t.call('PUT', '/api/projects/synth/target', { repoId: null });
    expect(u.json.project.target).toBeUndefined();
    expect((await t.user(1)).projects.aaaaaaaaaaaa.target).toBeUndefined();
    expect(t.deps.audit.entries.map((a) => a.event)).toEqual(['target-bound', 'target-unbound']);
  });

  it('imports only a repository the user can push to', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    t.deps.github.pushableRepos = async () => [repos[0]];
    const r = await t.call('POST', '/api/projects', { slug: 'imported', fromRepoId: 999 });
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('repo-missing');
    const bad = await t.call('POST', '/api/projects', { slug: 'imported', fromRepoId: 78 });
    expect(bad.status).toBe(404);
    expect(t.deps.wsd.jobs).toHaveLength(0);
  });

  it('imports a repository through an import job (branch \'\': the job finds the default branch) and makes it the project target', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    // the listing's default branch is only a fallback: the job's own answer (JobOutcome.branch) wins
    t.deps.github.pushableRepos = async () => [{ ...repos[0], defaultBranch: 'trunk' } as never];
    t.deps.wsd.hooks.job = async () => ({ outcome: { ok: true, new: 'c'.repeat(40), branch: 'develop' }, bundle: Buffer.from('remote bundle') });
    const r = await t.call('POST', '/api/projects', { slug: 'imported', fromRepoId: 77 });
    expect(r.status).toBe(202);
    expect(r.json.operation.kind).toBe('import');
    const op = await t.opDone(r.json.operation.id);
    expect(op).toMatchObject({ state: 'done', project: { slug: 'imported', target: { owner: 'alice', repo: 'other' } } });
    expect(t.deps.wsd.jobs).toEqual([
      { r: { user: 1, seq: 1, kind: 'import', installationId: 9, repoId: 77, fullName: 'alice/other', branch: '', userToken: 'gho_a' }, input: null },
    ]);
    // the clone's tracking ref is the branch the job fetched
    expect(t.supervisor.imported).toEqual([{ slug: 'imported', branch: 'develop', bytes: Buffer.from('remote bundle') }]);
    const created = Object.values((await t.user(1)).projects).find((p) => p.slug === 'imported')!;
    expect(created.target).toEqual({ installationId: 9, repoId: 77, fullName: 'alice/other' });
    expect(t.deps.audit.entries.filter((a) => a.event === 'import').at(-1)).toMatchObject({ result: 'ok', target: 'alice/other#develop' });
  });

  it('falls back to the listing\'s default branch when the job names none, and refuses a branch it cannot use', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    t.deps.github.pushableRepos = async () => [{ ...repos[0], defaultBranch: 'trunk' } as never];
    t.deps.wsd.hooks.job = async () => ({ outcome: { ok: true, new: 'c'.repeat(40) }, bundle: Buffer.from('remote bundle') });
    const r = await t.call('POST', '/api/projects', { slug: 'imported', fromRepoId: 77 });
    expect(await t.opDone(r.json.operation.id)).toMatchObject({ state: 'done' });
    expect(t.supervisor.imported).toEqual([{ slug: 'imported', branch: 'trunk', bytes: Buffer.from('remote bundle') }]);
    // a job that names a branch halugraph cannot use, or no branch and no listing → nothing is imported
    for (const [outcomeBranch, listed] of [['-f', 'trunk'], ['x:main', undefined], [undefined, undefined]] as const) {
      t.deps.github.pushableRepos = async () => [{ ...repos[0], ...(listed ? { defaultBranch: listed } : {}) } as never];
      t.deps.wsd.hooks.job = async () => ({ outcome: { ok: true, new: 'c'.repeat(40), ...(outcomeBranch ? { branch: outcomeBranch } : {}) }, bundle: Buffer.from('remote bundle') });
      const bad = await t.call('POST', '/api/projects', { slug: 'other-one', fromRepoId: 77 });
      expect(bad.status).toBe(202);
      expect(await t.opDone(bad.json.operation.id), String(outcomeBranch)).toMatchObject({ state: 'failed', error: { code: 'failed' } });
    }
    expect(t.supervisor.imported).toHaveLength(1);
  });

  it('does not refuse a repository for its listed default branch (the job decides)', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    t.deps.github.pushableRepos = async () => [{ ...repos[0], defaultBranch: '+evil' } as never];
    t.deps.wsd.hooks.job = async () => ({ outcome: { ok: true, new: 'c'.repeat(40), branch: 'main' }, bundle: Buffer.from('remote bundle') });
    const r = await t.call('POST', '/api/projects', { slug: 'imported', fromRepoId: 77 });
    expect(r.status).toBe(202);
    expect(await t.opDone(r.json.operation.id)).toMatchObject({ state: 'done' });
    expect(t.supervisor.imported.map((i) => i.branch)).toEqual(['main']);
  });

  it('refuses a repository without .hlg (nothing is left behind) and passes job failures on', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    t.deps.github.pushableRepos = async () => [repos[0]];
    t.supervisor.hooks.importBundle = async () => {
      throw new FakeHttpFailure(409, 'not a halugraph project', 'not-a-project');
    };
    const r = await t.call('POST', '/api/projects', { slug: 'imported', fromRepoId: 77 });
    expect(await t.opDone(r.json.operation.id)).toMatchObject({ state: 'failed', error: { code: 'not-a-project' } });
    expect(Object.values((await t.user(1)).projects).map((p) => p.slug)).toEqual(['synth']);
    t.deps.wsd.hooks.job = async () => ({ outcome: { ok: false, code: 'repo-missing', error: 'gone' } });
    const again = await t.call('POST', '/api/projects', { slug: 'imported2', fromRepoId: 77 });
    expect(await t.opDone(again.json.operation.id)).toMatchObject({ state: 'failed', error: { code: 'repo-missing' } });
  });

  it('writes the start of a create or import before it begins, and refuses it (503) when that line cannot be written', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    t.deps.github.pushableRepos = async () => [repos[0]];
    t.deps.audit.failIf = (e) => e.reason === 'started';
    const create = await t.call('POST', '/api/projects', { slug: 'new-one' });
    expect(create.status).toBe(503);
    const imp = await t.call('POST', '/api/projects', { slug: 'imported', fromRepoId: 77 });
    expect(imp.status).toBe(503);
    expect(t.supervisor.calls.some((c) => c.method === 'create')).toBe(false);
    expect(t.deps.wsd.jobs).toHaveLength(0);
    expect(t.deps.wsd.ensures).toHaveLength(0);
    // the user's transfer slot was released: the import goes ahead once the line can be written
    t.deps.audit.failIf = null;
    const again = await t.call('POST', '/api/projects', { slug: 'imported', fromRepoId: 77 });
    expect(again.status).toBe(202);
    expect(await t.opDone(again.json.operation.id)).toMatchObject({ state: 'done' });
    expect(t.deps.audit.entries.filter((a) => a.event === 'import').map((a) => [a.result, a.reason])).toEqual([
      ['ok', 'started'],
      ['ok', '→ imported'],
    ]);
    const created = await t.call('POST', '/api/projects', { slug: 'new-one' });
    expect(await t.opDone(created.json.operation.id)).toMatchObject({ state: 'done' });
    expect(t.deps.audit.entries.filter((a) => a.event === 'project-created').map((a) => [a.target, a.result, a.reason])).toEqual([
      ['new-one', 'ok', 'started'],
      ['new-one', 'ok', 'done'],
    ]);
  });

  it('a result line that cannot be written goes to the journal; the project is created', async () => {
    const t = setup();
    t.deps.audit.failIf = (e) => e.event === 'project-created' && e.reason !== 'started';
    const r = await t.call('POST', '/api/projects', { slug: 'new-one' });
    expect(await t.opDone(r.json.operation.id)).toMatchObject({ state: 'done' });
    await vi.waitFor(() => expect(t.deps.logs.some((l) => /audit log could not be written \(project-created\)/.test(l))).toBe(true));
  });

  it('stopping the workspace (or a revocation) cancels a running import or create', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    t.deps.github.pushableRepos = async () => [repos[0]];
    let aborted = false;
    t.deps.wsd.hooks.job = (_r, _input, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    const imp = await t.call('POST', '/api/projects', { slug: 'imported', fromRepoId: 77 });
    await vi.waitFor(() => expect(t.deps.wsd.jobs).toHaveLength(1));
    await t.workspaces.stop(1, 'acl');
    expect(t.operations.get(imp.json.operation.id, 1)).toMatchObject({ state: 'failed', error: { code: 'cancelled' } });
    await vi.waitFor(() => expect(aborted).toBe(true));
    await vi.waitFor(() => expect(t.deps.audit.entries.filter((a) => a.event === 'import').at(-1)).toMatchObject({ result: 'failed', reason: 'cancelled' }));
    expect(t.supervisor.imported).toHaveLength(0);
    // a create waiting on the workspace is cancelled the same way
    let unblock!: () => void;
    t.supervisor.hooks.create = () => new Promise<void>((r) => (unblock = r));
    t.deps.clock.advance(20_000);
    const create = await t.call('POST', '/api/projects', { slug: 'new-one' });
    await vi.waitFor(() => expect(t.supervisor.calls.some((c) => c.method === 'create')).toBe(true));
    await t.workspaces.stop(1, 'user');
    expect(t.operations.get(create.json.operation.id, 1)).toMatchObject({ state: 'failed', error: { code: 'cancelled' } });
    unblock();
    // the transfer slot is free again
    t.deps.wsd.hooks.job = undefined;
    t.deps.clock.advance(20_000);
    const next = await t.call('POST', '/api/projects', { slug: 'imported2', fromRepoId: 77 });
    expect(next.status).toBe(202);
  });

  it('runs at most one transfer per user', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    t.deps.github.pushableRepos = async () => [repos[0]];
    let release!: () => void;
    t.deps.wsd.hooks.job = () =>
      new Promise((resolve) => {
        release = () => resolve({ outcome: { ok: false, code: 'failed' } });
      });
    const first = await t.call('POST', '/api/projects', { slug: 'one', fromRepoId: 77 });
    await vi.waitFor(() => expect(t.deps.wsd.jobs).toHaveLength(1));
    const second = await t.call('POST', '/api/projects', { slug: 'two', fromRepoId: 77 });
    expect(second.status).toBe(409);
    expect(second.json.code).toBe('busy');
    release();
    await t.opDone(first.json.operation.id);
    expect((await t.call('POST', '/api/projects', { slug: 'three', fromRepoId: 77 })).status).toBe(202);
  });
});

describe.skipIf(skipWin)('workspace and trash — cloud mode is Linux-only (spec §13)', () => {
  it('empties the trash, stops and restarts the workspace', async () => {
    const t = setup();
    expect((await t.call('POST', '/api/trash/empty', {})).status).toBe(200);
    expect(t.supervisor.emptied).toBe(1);
    const s = await t.call('POST', '/api/workspace/stop', {});
    expect(s.json.workspace).toMatchObject({ status: 'stopped', reason: 'user' });
    expect(t.deps.wsd.stops.at(-1)).toEqual({ user: 1, reason: 'user' });
    t.deps.clock.advance(20_000);
    const r = await t.call('POST', '/api/workspace/restart', {});
    expect(r.status).toBe(202);
    expect(r.json.operation.kind).toBe('restart');
    expect(await t.opDone(r.json.operation.id)).toMatchObject({ state: 'done' });
  });

  it('keeps the restart operation in deps.operations even when the manager has its own store', async () => {
    const t = setup();
    const own = createWorkspaceManager({
      config: t.deps.config,
      clock: t.deps.clock,
      wsd: t.deps.wsd,
      users: t.deps.users,
      audit: t.deps.audit,
      log: t.deps.log,
      supervisorClient: () => t.supervisor,
      hostProbe: { memAvailableBytes: async () => 20 * GIB, diskFreeBytes: async () => 500 * GIB, loadAvg: () => [0, 0, 0] },
      pollIntervalMs: 0,
      readyTimeoutMs: 200,
      readyPollMs: 10,
    });
    const routes = apiRoutes({ ...t.deps, workspaces: own });
    const r = await invokeRoute(routes, { method: 'POST', path: '/api/workspace/restart', user: await t.user(1), body: {} });
    expect(r.status).toBe(202);
    await vi.waitFor(() => expect(t.operations.get(r.json.operation.id, 1)?.state).toBe('done'));
    await own.close();
  });

  it('answers 503 "starting" with Retry-After when the workspace does not come up in time', async () => {
    const t = setup();
    t.deps.wsd.hooks.ensure = () => new Promise(() => {});
    const ws = t.workspaces as unknown as { ready: (u: UserProfile, ms: number) => Promise<unknown> };
    const orig = ws.ready;
    ws.ready = (u) => orig(u, 20);
    const r = await t.call('POST', '/api/trash/empty', {});
    expect(r.status).toBe(503);
    expect(r.headers['retry-after']).toBe('2');
    expect(r.json.error).toBe('your workspace is starting');
  });

  it('answers 404 for unknown operations and projects', async () => {
    const t = setup();
    expect((await t.call('GET', '/api/operations/op_nope')).status).toBe(404);
    expect((await t.call('POST', '/api/projects/nope/stop', {})).status).toBe(404);
  });
});

describe.skipIf(skipWin)('new project from a template (spec §13.8) — cloud mode is Linux-only (spec §13)', () => {
  const TEMPLATES = [
    { id: 'haluworld', title: 'haluworld', description: 'Hello, world: a small halugraph project.', repo: 'https://github.com/acme/haluworld.git' },
    { id: 'synth-starter', title: 'Synth starter', description: 'One oscillator.', repo: 'http://127.0.0.1:4000/templates/synth-starter.git', branch: 'stable' },
  ];
  const withTemplates = (over: Parameters<typeof testConfig>[0] = {}) => setup({ config: testConfig({ projectTemplates: TEMPLATES, ...over }) });
  const templateCalls = (t: ReturnType<typeof setup>) => t.supervisor.calls.filter((c) => c.method === 'createFromTemplate').map((c) => c.args[0]);
  const created = (t: ReturnType<typeof setup>) => t.deps.audit.entries.filter((a) => a.event === 'project-created').map((a) => [a.target, a.result, a.reason]);

  it('GET /_/api/me lists the templates in order, never their repositories (both auth kinds); none configured → []', async () => {
    for (const t of [withTemplates(), withTemplates({ auth: 'password', github: { ...INERT_GITHUB } })]) {
      const r = await t.call('GET', '/api/me');
      expect(r.json.projectTemplates).toEqual([
        { id: 'haluworld', title: 'haluworld', description: 'Hello, world: a small halugraph project.' },
        { id: 'synth-starter', title: 'Synth starter', description: 'One oscillator.' },
      ]);
      expect(r.body).not.toMatch(/github\.com\/acme|127\.0\.0\.1:4000|stable/);
    }
    expect((await setup().call('GET', '/api/me')).json.projectTemplates).toEqual([]);
  });

  it.each([
    [{ slug: 'Bad', template: 'haluworld' }, 400, { error: expect.stringContaining('invalid project name') }],
    [{ slug: 'ok', name: 'x'.repeat(201), template: 'haluworld' }, 400, { error: 'name must be a text of at most 200 characters' }],
    [{ slug: 'ok', template: 5 }, 400, { error: 'template must be a template id' }],
    [{ slug: 'ok', template: { id: 'haluworld' } }, 400, { error: 'template must be a template id' }],
    [{ slug: 'ok', template: 'haluworld', fromRepoId: 77 }, 400, { error: 'choose a template or a repository to import, not both' }],
    [{ slug: 'ok', template: 'nope' }, 400, { error: 'that template is not offered here', hint: 'Reload the page and choose another one.', code: 'unknown-template' }],
    [{ slug: 'ok', template: '' }, 400, { code: 'unknown-template' }],
    [{ slug: 'ok', template: 'empty' }, 400, { code: 'unknown-template' }],
    [{ slug: 'synth', template: 'haluworld' }, 409, { code: 'exists' }],
  ])('refuses %j synchronously (not audited, nothing asked of the workspace)', async (body, status, json) => {
    const t = withTemplates();
    const r = await t.call('POST', '/api/projects', body);
    expect(r.status).toBe(status);
    expect(r.json).toMatchObject(json);
    if (!('code' in json)) expect(r.json.code).toBeUndefined();
    expect(t.deps.audit.entries).toEqual([]);
    expect(t.deps.wsd.ensures).toHaveLength(0);
  });

  it('an unknown id when no template is configured; template: null is the Empty project', async () => {
    const t = setup();
    expect((await t.call('POST', '/api/projects', { slug: 'ok', template: 'haluworld' })).json.code).toBe('unknown-template');
    const r = await t.call('POST', '/api/projects', { slug: 'plain', template: null });
    expect(r.status).toBe(202);
    expect(r.json.operation.template).toBeUndefined();
    expect(await t.opDone(r.json.operation.id)).toMatchObject({ state: 'done' });
    expect(t.supervisor.calls.some((c) => c.method === 'create')).toBe(true);
    expect(templateCalls(t)).toEqual([]);
  });

  it('creates from a template: the operation names it, shows the download, asks the supervisor with the URL; audited with the template', async () => {
    const t = withTemplates();
    let progressDuringClone: string | undefined;
    let opId = '';
    t.supervisor.hooks.createFromTemplate = async () => {
      progressDuringClone = t.operations.get(opId, 1)?.progress;
    };
    const r = await t.call('POST', '/api/projects', { slug: 'hello', name: 'Hello', description: 'Mine ✨', template: 'haluworld' });
    expect(r.status).toBe(202);
    opId = r.json.operation.id;
    expect(r.json.operation).toMatchObject({ kind: 'create', state: 'running', progress: 'Starting your workspace…', template: 'haluworld' });
    const op = await t.opDone(opId);
    expect(op).toMatchObject({ state: 'done', progress: 'Done', template: 'haluworld', project: { slug: 'hello', name: 'Hello', url: 'https://halugraph.test/alice/hello/' } });
    expect(progressDuringClone).toBe('Downloading the template “haluworld”…');
    expect(templateCalls(t)).toEqual([{ slug: 'hello', name: 'Hello', description: 'Mine ✨', template: { id: 'haluworld', url: 'https://github.com/acme/haluworld.git' } }]);
    expect(t.supervisor.calls.some((c) => c.method === 'create')).toBe(false);
    expect(Object.values((await t.user(1)).projects).map((p) => p.slug).sort()).toEqual(['hello', 'synth']);
    expect(created(t)).toEqual([
      ['hello', 'ok', 'started (template haluworld)'],
      ['hello', 'ok', 'done (template haluworld)'],
    ]);
    // http:// (insecure_dev, loopback) says so; the configured branch goes along
    const h = await t.call('POST', '/api/projects', { slug: 'synthy', template: 'synth-starter' });
    expect(await t.opDone(h.json.operation.id)).toMatchObject({ state: 'done' });
    expect(templateCalls(t)[1]).toEqual({ slug: 'synthy', template: { id: 'synth-starter', url: 'http://127.0.0.1:4000/templates/synth-starter.git', branch: 'stable', insecureHttp: true } });
  });

  it('the clone runs outside the user\'s project lock: a rename answers while the download is slow', async () => {
    const t = withTemplates();
    await t.running();
    let unblock!: () => void;
    t.supervisor.hooks.createFromTemplate = () => new Promise<void>((r) => (unblock = r));
    const r = await t.call('POST', '/api/projects', { slug: 'hello', template: 'haluworld' });
    await vi.waitFor(() => expect(templateCalls(t)).toHaveLength(1));
    const renamed = await Promise.race([t.call('POST', '/api/projects/synth/rename', { to: 'renamed' }), new Promise<'stuck'>((res) => setTimeout(() => res('stuck'), 2000))]);
    expect(renamed === 'stuck' ? 'stuck' : renamed.status).toBe(200);
    unblock();
    expect(await t.opDone(r.json.operation.id)).toMatchObject({ state: 'done', project: { slug: 'hello' } });
  });

  const FIX = 'Nothing was created. Tell the administrator.';
  it.each([
    [409, 'exists', 'exists', 'failed', 'a project named hello already exists', undefined, false],
    [409, undefined, 'exists', 'failed', 'a project named hello already exists', undefined, false],
    [409, 'not-a-project', 'not-a-project', 'refused', 'the template “haluworld” is not a halugraph project (it has no usable .hlg file at its root)', FIX, true],
    [502, 'template-unavailable', 'template-unavailable', 'failed', 'the template “haluworld” could not be downloaded', 'Try again in a minute. If it keeps failing, tell the administrator — its repository may have moved or become private.', true],
    [413, 'template-too-large', 'template-too-large', 'refused', 'the template “haluworld” is larger than halugraph accepts for a template', FIX, true],
    [422, 'template-invalid', 'template-invalid', 'refused', "the template “haluworld” did not pass halugraph's checks", FIX, true],
    [504, 'timeout', 'timeout', 'failed', 'downloading the template “haluworld” took too long', 'Try again later.', true],
    [504, undefined, 'timeout', 'failed', 'downloading the template “haluworld” took too long', 'Try again later.', true],
    [507, 'full', 'full', 'failed', 'your workspace is full', undefined, true],
    [507, undefined, 'full', 'failed', 'your workspace is full', undefined, true],
    [405, undefined, 'outdated', 'refused', 'your workspace runs an older halugraph that cannot use templates', 'Restart your workspace in the dashboard, then try again.', true],
    [404, undefined, 'outdated', 'refused', 'your workspace runs an older halugraph that cannot use templates', 'Restart your workspace in the dashboard, then try again.', true],
    [404, 'not-found', 'failed', 'failed', 'the project could not be created', undefined, true],
    [500, undefined, 'failed', 'failed', 'the project could not be created', undefined, true],
    [502, 'unreachable', 'failed', 'failed', 'the project could not be created', undefined, true],
    [400, 'bad-request', 'failed', 'failed', 'the project could not be created', undefined, true],
  ] as const)('the supervisor answers %i %s → %s (%s), the gateway\'s own words; the supervisor\'s go to the journal', async (status, code, want, result, message, hint, journal) => {
    const t = withTemplates();
    t.supervisor.hooks.createFromTemplate = async () => {
      throw new FakeHttpFailure(status, '<b>evil</b>\u0007 from the repository\nsecond line', code);
    };
    const r = await t.call('POST', '/api/projects', { slug: 'hello', template: 'haluworld' });
    const op = await t.opDone(r.json.operation.id);
    expect(op.state).toBe('failed');
    expect(op.error).toEqual(hint === undefined ? { code: want, message } : { code: want, message, hint });
    expect(JSON.stringify(op)).not.toContain('evil');
    await vi.waitFor(() => expect(created(t)).toEqual([
      ['hello', 'ok', 'started (template haluworld)'],
      ['hello', result, `${want} (template haluworld)`],
    ]));
    const lines = t.deps.logs.filter((l) => l.includes('from the template haluworld failed'));
    if (journal) {
      expect(lines).toEqual(['gateway: alice/hello from the template haluworld failed: <b>evil</b> from the repository second line']);
    } else expect(lines).toEqual([]);
    expect(Object.values((await t.user(1)).projects).map((p) => p.slug)).toEqual(['synth']);
  });

  it('one create from a template per user at a time (409 busy); an Empty project, an import or another user go ahead', async () => {
    const t = withTemplates();
    let unblock!: () => void;
    t.supervisor.hooks.createFromTemplate = () => new Promise<void>((r) => (unblock = r));
    const first = await t.call('POST', '/api/projects', { slug: 'one', template: 'haluworld' });
    expect(first.status).toBe(202);
    const second = await t.call('POST', '/api/projects', { slug: 'two', template: 'synth-starter' });
    expect(second.status).toBe(409);
    expect(second.json).toEqual({ error: 'another new project from a template is still being made — wait for it to finish', code: 'busy' });
    expect((await t.call('POST', '/api/projects', { slug: 'plain' })).status).toBe(202);
    expect((await t.call('POST', '/api/projects', { slug: 'bobs', template: 'haluworld' }, 2)).status).toBe(202);
    await vi.waitFor(() => expect(templateCalls(t).length).toBeGreaterThanOrEqual(1));
    unblock();
    await t.opDone(first.json.operation.id);
    t.supervisor.hooks.createFromTemplate = undefined;
    const again = await t.call('POST', '/api/projects', { slug: 'two', template: 'synth-starter' });
    expect(again.status).toBe(202);
    expect(await t.opDone(again.json.operation.id)).toMatchObject({ state: 'done' });
  });

  it('the name being made from a template is taken: an Empty project, an import, another template or a rename to it → 409 at once; free again when it fails', async () => {
    const t = withTemplates();
    await t.running();
    let fail!: (e: Error) => void;
    t.supervisor.hooks.createFromTemplate = () => new Promise<void>((_r, reject) => (fail = reject));
    const r = await t.call('POST', '/api/projects', { slug: 'hello', template: 'haluworld' });
    await vi.waitFor(() => expect(templateCalls(t)).toHaveLength(1));
    const taken = { error: 'a project named hello is being made from a template — choose another name', code: 'exists' };
    for (const body of [{ slug: 'hello' }, { slug: 'hello', fromRepoId: 77 }, { slug: 'hello', template: 'synth-starter' }]) {
      const a = await t.call('POST', '/api/projects', body);
      expect([a.status, a.json], JSON.stringify(body)).toEqual([409, taken]);
    }
    const renamed = await t.call('POST', '/api/projects/synth/rename', { to: 'hello' });
    expect([renamed.status, renamed.json]).toEqual([409, taken]);
    expect(t.supervisor.calls.filter((c) => ['create', 'importBundle', 'rename'].includes(c.method) || (c.method === 'createFromTemplate' && (c.args[0] as { slug: string }).slug !== 'hello'))).toEqual([]);
    expect(templateCalls(t)).toHaveLength(1);
    // another user's "hello" is their own (one fake workspace serves both users here: it is forgotten afterwards)
    const bobs = await t.call('POST', '/api/projects', { slug: 'hello' }, 2);
    expect(bobs.status).toBe(202);
    expect(await t.opDone(bobs.json.operation.id, 2)).toMatchObject({ state: 'done' });
    t.supervisor.projectsBySlug.delete('hello');
    fail(new FakeHttpFailure(502, 'down', 'template-unavailable'));
    expect(await t.opDone(r.json.operation.id)).toMatchObject({ state: 'failed', error: { code: 'template-unavailable' } });
    const after = await t.call('POST', '/api/projects/synth/rename', { to: 'hello' });
    expect(after.status).toBe(200);
  });

  it('a start line that cannot be written refuses it (503) and frees the slot; a failed create frees it too', async () => {
    const t = withTemplates();
    t.deps.audit.failIf = (e) => e.reason === 'started (template haluworld)';
    expect((await t.call('POST', '/api/projects', { slug: 'hello', template: 'haluworld' })).status).toBe(503);
    expect(templateCalls(t)).toEqual([]);
    t.deps.audit.failIf = null;
    t.supervisor.hooks.createFromTemplate = async () => {
      throw new FakeHttpFailure(502, 'down', 'template-unavailable');
    };
    const failed = await t.call('POST', '/api/projects', { slug: 'hello', template: 'haluworld' });
    expect(failed.status).toBe(202);
    expect(await t.opDone(failed.json.operation.id)).toMatchObject({ state: 'failed' });
    t.supervisor.hooks.createFromTemplate = undefined;
    const ok = await t.call('POST', '/api/projects', { slug: 'hello', template: 'haluworld' });
    expect(ok.status).toBe(202);
    expect(await t.opDone(ok.json.operation.id)).toMatchObject({ state: 'done' });
  });

  it('stopping the workspace cancels it (audited as cancelled with the template); the slot is free again', async () => {
    const t = withTemplates();
    let fail!: (e: Error) => void;
    t.supervisor.hooks.createFromTemplate = () => new Promise<void>((_r, reject) => (fail = reject));
    const r = await t.call('POST', '/api/projects', { slug: 'hello', template: 'haluworld' });
    await vi.waitFor(() => expect(templateCalls(t)).toHaveLength(1));
    await t.workspaces.stop(1, 'user');
    expect(t.operations.get(r.json.operation.id, 1)).toMatchObject({ state: 'failed', error: { code: 'cancelled' } });
    fail(new FakeHttpFailure(502, 'the workspace closed the connection', 'unreachable'));
    await vi.waitFor(() => expect(created(t).at(-1)).toEqual(['hello', 'failed', 'cancelled (template haluworld)']));
    expect(t.deps.logs.filter((l) => l.includes('from the template haluworld failed'))).toEqual([]);
    t.supervisor.hooks.createFromTemplate = undefined;
    t.deps.clock.advance(20_000);
    const again = await t.call('POST', '/api/projects', { slug: 'hello', template: 'haluworld' });
    expect(again.status).toBe(202);
  });
});

describe('the completion, POST /_/api/preview-handoff (spec §13.7 Preview access)', () => {
  const ALICE_PREVIEW = 'abcdefghijklmnop';
  const H = 'H'.repeat(43);
  const handoff = (t: ReturnType<typeof setup>, body: unknown, as = 1) => t.call('POST', '/api/preview-handoff', body, as);

  it('the owner → 200 {url}: the callback on the gateway record\'s preview origin, with a token bound to the session, the user and h; no-store; no workspace asked', async () => {
    const t = setup();
    const a = await handoff(t, { id: ALICE_PREVIEW, h: H, r: '/preview/latest/?x=1' });
    expect(a.status).toBe(200);
    expect(a.headers['cache-control']).toBe('no-store');
    expect(Object.keys(a.json)).toEqual(['url']);
    const url = new URL(a.json.url);
    expect(url.origin).toBe(`https://${ALICE_PREVIEW}.preview.test`);
    expect(url.pathname).toBe('/_/preview-auth');
    expect([...url.searchParams.keys()]).toEqual(['t', 'r']);
    expect(url.searchParams.get('r')).toBe('/preview/latest/?x=1');
    const redeemed = previewServiceFor(t.deps).access.redeemToken(url.searchParams.get('t'), ALICE_PREVIEW);
    expect(redeemed).toMatchObject({ ok: true, token: { p: ALICE_PREVIEW, u: 1, s: 's-1', h: H } });
    // the workspace was never asked (its own idea of the preview URL decides nothing)
    expect(t.supervisor.calls).toEqual([]);
    expect(t.deps.wsd.ensures).toEqual([]);
  });

  it('another user\'s preview id (an admin\'s too) and an unknown one → 404 not-found, one request-refused line preview-not-owner each (the path only)', async () => {
    const t = setup({ users: [profile(1, 'alice', 1, [rec('aaaaaaaaaaaa', 'synth')]), profile(2, 'bob', 2, [rec('bbbbbbbbbbbb', 'drums', { previewId: 'bbbbbbbbbbbbbbbb' })])] });
    for (const [id, as] of [[ALICE_PREVIEW, 2], ['bbbbbbbbbbbbbbbb', 1], ['zzzzzzzzzzzzzzzz', 1]] as const) {
      const a = await handoff(t, { id, h: H, r: '/' }, as);
      expect([a.status, a.json.code], `${id} as ${as}`).toEqual([404, 'not-found']);
    }
    const lines = t.deps.audit.entries.filter((e) => e.event === 'request-refused');
    // one a minute per session: bob's line, then alice's first (her second is within her minute)
    expect(lines.map((e) => [e.actor?.login, e.reason, e.target])).toEqual([
      ['bob', 'preview-not-owner', '/_/api/preview-handoff'],
      ['alice', 'preview-not-owner', '/_/api/preview-handoff'],
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/HHHH|abcdefghijklmnop|bbbbbbbbbbbbbbbb|zzzz/);
  });

  it('a bad id, h or r → 400 (r: anything safePreviewPath would change); signed out → 401', async () => {
    const t = setup();
    const bad: unknown[] = [
      { h: H, r: '/' },
      { id: 'ABCDEFGHIJKLMNOP', h: H, r: '/' },
      { id: ALICE_PREVIEW, h: 'short', r: '/' },
      { id: ALICE_PREVIEW, h: H + 'x', r: '/' },
      { id: ALICE_PREVIEW, h: H },
      { id: ALICE_PREVIEW, h: H, r: 7 },
      { id: ALICE_PREVIEW, h: H, r: '//evil.example/' },
      { id: ALICE_PREVIEW, h: H, r: '/_/preview-auth' },
      { id: ALICE_PREVIEW, h: H, r: '/ü' },
      { id: ALICE_PREVIEW, h: H, r: '/' + 'a'.repeat(600) },
      { id: ALICE_PREVIEW, h: H, r: 'relative' },
      [ALICE_PREVIEW, H, '/'],
    ];
    for (const b of bad) expect((await handoff(t, b)).status, JSON.stringify(b)).toBe(400);
    expect((await handoff(t, { id: ALICE_PREVIEW, h: H, r: '/' + 'a'.repeat(599) })).status).toBe(200);
    const out = await invokeRoute(t.routes, { method: 'POST', path: '/api/preview-handoff', user: null, body: { id: ALICE_PREVIEW, h: H, r: '/' } });
    expect(out.status).toBe(401);
  });

  it('429 cloud-rate-limited from the preview-handoff bucket of the session (shared with the hand-off)', async () => {
    const t = setup();
    const taken: [string, string][] = [];
    t.deps.rate = { take: (bucket, key) => (taken.push([bucket, key]), bucket === 'preview-handoff' ? { ok: false, retryAfterSec: 2 } : { ok: true }) };
    const a = await handoff(t, { id: ALICE_PREVIEW, h: H, r: '/' });
    expect([a.status, a.json.code, a.headers['retry-after']]).toEqual([429, 'cloud-rate-limited', '2']);
    expect(taken).toContainEqual(['preview-handoff', 's-1']);
  });
});
