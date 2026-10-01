import { CLOUD_ROUTES } from '../../shared/cloudApi';
import { fakeDeps, fakeSupervisor, invokeRoute, profile } from '../testing/serviceFakes';
import { adminRoutes } from './adminRoutes';
import { createOperationStore } from './operations';
import { createWorkspaceManager } from './workspaces';

const GIB = 1024 ** 3;
const skipWin = process.platform === 'win32';

function setup(probe: { mem: number | null; disk: number | null } = { mem: 7 * GIB, disk: 300 * GIB }) {
  const base = fakeDeps({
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
  const deps = { ...base, workspaces, operations };
  const routes = adminRoutes(deps);
  const call = async (method: 'GET' | 'POST', path: string, as = 1, body: unknown = undefined) =>
    invokeRoute(routes, { method, path, user: (await base.users.get(as))!, body });
  return { deps, routes, workspaces, call };
}

describe('admin routes (spec §13.3)', () => {
  it('serves the admin CLOUD_ROUTES, admins only', () => {
    const { routes } = setup();
    const have = routes.map((r) => `${r.method} /_${r.path.replace(/:(\w+)/g, '<$1>')}`).sort();
    const want = Object.entries(CLOUD_ROUTES)
      .filter(([k]) => k.startsWith('admin'))
      .map(([, v]) => v)
      .sort();
    expect(have).toEqual(want);
    expect(new Set(routes.map((r) => r.auth))).toEqual(new Set(['admin']));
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
