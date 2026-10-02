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
 *
 * Published sites (spec §13.13 Access and takedown; only while the site has a publish domain — else these routes do not
 * exist):
 *
 *   GET  /_/api/admin/sites                                     AdminSitesResponse
 *   POST /_/api/admin/users/<id>/sites/<project>/unpublish {reason?}  quarantined 30 days → AdminSitesResponse
 *   POST /_/api/admin/users/<id>/publishing {blocked, reason?}  block / unblock → AdminSitesResponse
 *
 * Every site and every quarantined snapshot with its owner, URL (published URLs are public: the admin page links them),
 * size and state; the blocks; the totals; the free space and inodes of `data_dir`; the store's state. An admin unpublish
 * and a block take content down: they abort the owner's running publish and go ahead when their audit line cannot be
 * written (`site-unpublished` reason `admin: <reason>`, `site-blocked`; the journal gets it). An unblock is refused
 * without its line (`site-unblocked`, 503 `audit-failed`). Damaged storage refuses the changes (503 `sites-unavailable`).
 */
import fsp from 'node:fs/promises';
import type { AdminOverviewResponse, AdminSiteBlock, AdminSiteRow, AdminSitesResponse, AdminUserRow } from '../../shared/cloudApi';
import type { GatewayModule, GatewayRoute, RouteContext, SiteStore, UserProfile } from '../contracts';
import { auditEndingAccess, auditOrRefuse } from './apiRoutes';
import { servicesState } from './operations';
import { diskFreeOf, type StatFs } from './publishRoutes';
import { HttpError, sendJson } from './respond';
import { adminSiteRowOf, publishingOn, siteSlug } from './siteViews';
import { workspacesExt } from './workspaces';

const GIB = 1024 ** 3;

/** A host change is shown this long ("was <old>"). */
export const HOST_CHANGE_SHOWN_MS = 30 * 86_400_000;

const PROJECT_ID_RE = /^[0-9a-f]{12}$/;

export interface AdminRouteOptions {
  /** The free space of `data_dir` for the sites card (`fs.statfs`; tests inject). */
  statfs?: StatFs;
}

/** A reason an admin gives: text of at most 200 characters without control characters (absent → ''). */
function reasonOf(b: Record<string, unknown>): string {
  const v = b.reason;
  if (v === undefined || v === null) return '';
  // eslint-disable-next-line no-control-regex
  if (typeof v !== 'string' || v.length > 200 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v)) throw new HttpError(400, 'reason must be a text of at most 200 characters', undefined, 'bad-request');
  return v;
}

export const adminRoutes: GatewayModule = (deps) => adminRoutesWith()(deps);

export function adminRoutesWith(opts: AdminRouteOptions = {}): GatewayModule {
  return (deps) => {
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

    // ---- published sites (spec §13.13) ----------------------------------------------------------------------------

    const statfs: StatFs = opts.statfs ?? ((p) => fsp.statfs(p));

    function storeOr503(o: { changing: boolean }): SiteStore {
      const store = deps.sites;
      if (!store || (o.changing && store.state() !== 'ok')) throw new HttpError(503, 'published sites are unavailable right now — repair the storage first', undefined, 'sites-unavailable', { 'retry-after': '60' });
      return store;
    }

    function objectOf(c: RouteContext, keys: readonly string[]): Record<string, unknown> {
      const b = c.body ?? {};
      if (typeof b !== 'object' || b === null || Array.isArray(b)) throw new HttpError(400, 'the request body must be a JSON object', undefined, 'bad-request');
      for (const k of Object.keys(b)) if (!keys.includes(k)) throw new HttpError(400, `unknown field ${JSON.stringify(k.slice(0, 40))}`, undefined, 'bad-request');
      return b as Record<string, unknown>;
    }

    async function sitesResponse(store: SiteStore): Promise<AdminSitesResponse> {
      const config = deps.config;
      if (!publishingOn(config)) throw new HttpError(404, 'not found');
      const profiles = new Map((await deps.users.list()).map((p) => [p.id, p]));
      const sites: AdminSiteRow[] = [];
      const blocks: AdminSiteBlock[] = [];
      for (const us of store.all()) {
        const p = profiles.get(us.userId) ?? null;
        const d = p ? deps.acl.decide({ id: p.id, login: p.login, name: p.name, avatarUrl: p.avatarUrl }) : null;
        // a host change of the last 30 days (the store keeps it on the user's sites)
        const prev = us.previousLogin;
        const at = prev ? Date.parse(prev.at) : NaN;
        const recent = prev && deps.clock.now() - at < HOST_CHANGE_SHOWN_MS ? prev.login : undefined;
        for (const rec of us.sites) sites.push(adminSiteRowOf(config, p, d, us, rec, recent));
        if (us.block) blocks.push({ userId: us.userId, login: p?.login ?? us.login, ...us.block });
      }
      for (const q of store.quarantined?.() ?? []) {
        sites.push({ userId: q.userId, login: profiles.get(q.userId)?.login ?? '', projectId: q.projectId, slug: q.slug, compile: q.compile, publishedAt: q.publishedAt, bytes: q.bytes, files: q.files, isDefault: false, state: 'quarantined', quarantinedUntil: q.until });
      }
      const order = (a: AdminSiteRow, b: AdminSiteRow) => (a.login < b.login ? -1 : a.login > b.login ? 1 : a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
      sites.sort(order);
      blocks.sort((a, b) => (a.login < b.login ? -1 : a.login > b.login ? 1 : a.userId - b.userId));
      const totals = store.totals();
      const free = await diskFreeOf(statfs, config.dataDir);
      return { sites, blocks, totalBytes: totals.bytes, quarantinedBytes: totals.quarantinedBytes, diskFreeBytes: free?.bytes ?? null, diskFreeInodes: free?.inodes ?? null, storage: store.state() };
    }

    async function adminSites(c: RouteContext) {
      requireAdmin(c);
      sendJson(c.res, 200, await sitesResponse(storeOr503({ changing: false })));
    }

    async function adminUnpublishSite(c: RouteContext) {
      const admin = requireAdmin(c);
      const id = userIdParam(c);
      const reason = reasonOf(objectOf(c, ['reason']));
      const store = storeOr503({ changing: true });
      const projectId = c.params.project ?? '';
      const us = store.ofUser(id);
      const rec = PROJECT_ID_RE.test(projectId) ? us.sites.find((s) => s.projectId === projectId) : undefined;
      if (!rec) throw new HttpError(404, 'that user has no published site with that id', undefined, 'not-published');
      const owner = await deps.users.get(id);
      const login = owner?.login ?? us.login;
      // a takedown always wins: the owner's running publish stops now, and a failed audit write never stops it
      servicesState(deps).publishing.abort(id);
      await auditEndingAccess(deps, c, { event: 'site-unpublished', target: `${login}/${owner ? siteSlug(owner, rec) : rec.slug}`, reason: reason ? `admin: ${reason}` : 'admin' });
      await store.unpublish(id, projectId, 'admin', { by: admin.login, reason });
      sendJson(c.res, 200, await sitesResponse(store));
    }

    async function adminPublishing(c: RouteContext) {
      const admin = requireAdmin(c);
      const id = userIdParam(c);
      const b = objectOf(c, ['blocked', 'reason']);
      if (typeof b.blocked !== 'boolean') throw new HttpError(400, 'blocked must be true or false', undefined, 'bad-request');
      const reason = reasonOf(b);
      const store = storeOr503({ changing: true });
      const owner = await deps.users.get(id);
      const us = store.ofUser(id);
      if (!owner && us.sites.length === 0 && us.block === null) throw new HttpError(404, 'no such user');
      const login = owner?.login ?? us.login;
      if (b.blocked) {
        servicesState(deps).publishing.abort(id);
        await auditEndingAccess(deps, c, { event: 'site-blocked', target: login, ...(reason ? { reason } : {}) });
        await store.block(id, admin.login, reason);
      } else {
        await auditOrRefuse(deps, c, { event: 'site-unblocked', target: login, ...(reason ? { reason } : {}) });
        await store.unblock(id);
      }
      sendJson(c.res, 200, await sitesResponse(store));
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
      ...(publishingOn(deps.config)
        ? [
            route('GET', '/api/admin/sites', adminSites),
            route('POST', '/api/admin/users/:id/sites/:project/unpublish', adminUnpublishSite),
            route('POST', '/api/admin/users/:id/publishing', adminPublishing),
          ]
        : []),
    ];
  };
}
