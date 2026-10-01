import { CLOUD_ROUTES } from '../../shared/cloudApi';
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
import { apiRoutes, NO_BACKUPS_NOTICE, splitFullName } from './apiRoutes';
import { createOperationStore } from './operations';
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
  const deps = { ...base, workspaces, operations };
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
  return { deps, routes, supervisor, workspaces, operations, call, user, running, opDone };
}

describe('the gateway API routes (spec §13.2)', () => {
  it('serves every CLOUD_ROUTES entry except identity (logout, sessions) and admin', () => {
    const { routes } = setup();
    const have = new Set(routes.map((r) => `${r.method} /_${r.path.replace(/:(\w+)/g, '<$1>')}`));
    const owned = Object.entries(CLOUD_ROUTES)
      .filter(([k]) => !['logout', 'sessions', 'endSession', 'endAllSessions'].includes(k) && !k.startsWith('admin'))
      .map(([, v]) => v);
    expect([...have].sort()).toEqual([...owned].sort());
    for (const r of routes) {
      expect(r.scope).toBe('gateway');
      expect(r.auth).toBe('user');
    }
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

  it('imports a repository through an import job and makes it the project target', async () => {
    const t = setup();
    t.deps.tokens.set(session(1).publicId, 'gho_a', 0);
    t.deps.github.pushableRepos = async () => [{ ...repos[0], defaultBranch: 'trunk' } as never];
    const r = await t.call('POST', '/api/projects', { slug: 'imported', fromRepoId: 77 });
    expect(r.status).toBe(202);
    expect(r.json.operation.kind).toBe('import');
    const op = await t.opDone(r.json.operation.id);
    expect(op).toMatchObject({ state: 'done', project: { slug: 'imported', target: { owner: 'alice', repo: 'other' } } });
    expect(t.deps.wsd.jobs).toEqual([
      { r: { user: 1, seq: 1, kind: 'import', installationId: 9, repoId: 77, fullName: 'alice/other', branch: 'trunk', userToken: 'gho_a' }, input: null },
    ]);
    expect(t.supervisor.imported).toEqual([{ slug: 'imported', branch: 'trunk', bytes: Buffer.from('remote bundle') }]);
    const created = Object.values((await t.user(1)).projects).find((p) => p.slug === 'imported')!;
    expect(created.target).toEqual({ installationId: 9, repoId: 77, fullName: 'alice/other' });
    expect(t.deps.audit.entries.find((a) => a.event === 'import')).toMatchObject({ result: 'ok', target: 'alice/other#trunk' });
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
