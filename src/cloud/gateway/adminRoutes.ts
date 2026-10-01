/**
 * The admin API (spec §13.3 "Admins", `CLOUD_ROUTES.admin*`): admins only (`role: admin`, pinned by id in the
 * ACL), everyone else gets the same 404 as an unknown path. Admins see users, usage, running workspaces, the host's
 * memory and disk, the ACL as loaded with its status and the audit log tail; they can end a user's sessions and stop
 * a workspace. They never see project contents (no names, files or targets of projects), and every action is
 * audited first; both end access, so a failed audit write never stops them — it goes to the journal (spec §13.10).
 *
 *   GET  /_/api/admin/overview                 AdminOverviewResponse
 *   GET  /_/api/admin/audit?before=&limit=     AdminAuditResponse
 *   POST /_/api/admin/users/<id>/stop          stop the user's workspace (reason admin)
 *   POST /_/api/admin/users/<id>/end-sessions  end every session of the user (reason admin)
 */
import type { AdminOverviewResponse, AdminUserRow } from '../../shared/cloudApi';
import type { GatewayModule, GatewayRoute, RouteContext, UserProfile } from '../contracts';
import { auditEndingAccess } from './apiRoutes';
import { HttpError, sendJson } from './respond';
import { workspacesExt } from './workspaces';

const GIB = 1024 ** 3;

export const adminRoutes: GatewayModule = (deps) => {
  function requireAdmin(c: RouteContext): UserProfile {
    const u = c.user;
    if (!u || !c.session || c.session.userId !== u.id) throw new HttpError(404, 'not found');
    const d = deps.acl.decide({ id: u.id, login: u.login, name: u.name, avatarUrl: u.avatarUrl });
    if (!d.allowed || d.role !== 'admin') throw new HttpError(404, 'not found');
    return u;
  }

  function userIdParam(c: RouteContext): number {
    const raw = c.params.id;
    if (!/^[1-9]\d{0,15}$/.test(raw ?? '')) throw new HttpError(404, 'no such user');
    const id = Number(raw);
    if (!Number.isSafeInteger(id)) throw new HttpError(404, 'no such user');
    return id;
  }

  async function overview(c: RouteContext) {
    requireAdmin(c);
    const ext = workspacesExt(deps.workspaces);
    const profiles = await deps.users.list();
    let allocated = 0;
    const users: AdminUserRow[] = profiles.map((p) => {
      const d = deps.acl.decide({ id: p.id, login: p.login, name: p.name, avatarUrl: p.avatarUrl });
      allocated += d.allowed ? d.limits.quotaBytes : deps.config.limits.quotaGb * GIB;
      const row: AdminUserRow = {
        id: p.id,
        login: p.login,
        role: d.allowed ? d.role : 'user',
        inAcl: d.allowed,
        workspace: deps.workspaces.status(p.id),
        usage: deps.workspaces.usage(p.id),
        projects: Object.keys(p.projects).length,
      };
      if (p.lastLoginAt) row.lastLoginAt = p.lastLoginAt;
      return row;
    });
    users.sort((a, b) => (a.login < b.login ? -1 : a.login > b.login ? 1 : a.id - b.id));
    const current = deps.acl.current();
    const lastValid = deps.acl.lastValid();
    const acl: AdminOverviewResponse['acl'] = {
      ok: current.ok,
      path: deps.config.aclPath,
      loadedAt: new Date(current.loadedAt).toISOString(),
      users: lastValid ? lastValid.acl.users.length : 0,
    };
    if (!current.ok) acl.error = current.error;
    if (current.sha256 !== undefined) acl.sha256 = current.sha256;
    const host = await ext.hostStats();
    const body: AdminOverviewResponse = {
      users,
      acl,
      host: {
        diskFreeBytes: host.diskFreeBytes,
        memAvailableBytes: host.memAvailableBytes,
        loadAvg: host.loadAvg,
        runningWorkspaces: ext.runningCount(),
        allocatedBytes: allocated,
        budgetBytes: deps.config.store.budgetGb * GIB,
      },
    };
    sendJson(c.res, 200, body);
  }

  async function audit(c: RouteContext) {
    requireAdmin(c);
    const before = c.url.searchParams.get('before') ?? undefined;
    if (before !== undefined && (before.length > 200 || !/^[A-Za-z0-9._:-]*$/.test(before))) throw new HttpError(400, 'invalid cursor');
    const rawLimit = c.url.searchParams.get('limit');
    let limit = 100;
    if (rawLimit !== null) {
      if (!/^\d{1,4}$/.test(rawLimit)) throw new HttpError(400, 'limit must be 1…500');
      limit = Math.min(500, Math.max(1, Number(rawLimit)));
    }
    sendJson(c.res, 200, await deps.audit.read(before === '' ? undefined : before, limit));
  }

  async function stopWorkspace(c: RouteContext) {
    requireAdmin(c);
    const id = userIdParam(c);
    const target = await deps.users.get(id);
    if (!target) throw new HttpError(404, 'no such user');
    // ending access never waits on the audit log (spec §13.10): a failed write goes to the journal
    await auditEndingAccess(deps, c, { event: 'admin-stop-workspace', target: `${target.login} (${target.id})` });
    await deps.workspaces.stop(id, 'admin');
    sendJson(c.res, 200, { workspace: deps.workspaces.status(id) });
  }

  async function endSessions(c: RouteContext) {
    requireAdmin(c);
    const id = userIdParam(c);
    const target = await deps.users.get(id);
    if (!target) throw new HttpError(404, 'no such user');
    await auditEndingAccess(deps, c, { event: 'admin-end-sessions', target: `${target.login} (${target.id})` });
    const ended = await deps.sessions.endAllFor(id, 'admin');
    sendJson(c.res, 200, { ended });
  }

  const route = (method: GatewayRoute['method'], path: string, handle: (c: RouteContext) => Promise<void>): GatewayRoute => ({
    method,
    path,
    scope: 'gateway',
    auth: 'admin',
    body: method === 'GET' ? 'none' : 'json',
    handle,
  });

  return [
    route('GET', '/api/admin/overview', overview),
    route('GET', '/api/admin/audit', audit),
    route('POST', '/api/admin/users/:id/stop', stopWorkspace),
    route('POST', '/api/admin/users/:id/end-sessions', endSessions),
  ];
};
