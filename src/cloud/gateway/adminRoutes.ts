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
 *
 * *(featured, spec §13.16)* With Featured works (`deps.featured`, `deps.cards`): every row carries the work's position
 * while pinned, the owner's shown name and opt-out, and the live build's card title and picture (the cards waited for
 * at most `FEATURED_CARD_BUDGET_MS` in all); `AdminSitesResponse.featured` is the Featured works card
 * (`adminFeaturedOf`). The admin unpublish and the block also remove the pins in the same store write (the `out`
 * collector) and write a `featured-unpin` line per removed pin (`quarantined`, `blocked`; `auditEndingAccess`) — also
 * when the store fails after `featured.json` was written (its index write): the pins are gone then. The
 * pin routes themselves are featuredRoutes.ts; they share `requireAdmin`, `adminUserIdParam` and `adminSitesResponse`.
 *
 * *(halugraph AI, spec §13.17)* With the broker's client (`deps.ai`, cloud.yaml `ai:`) the overview carries the card
 * `ai` (the broker's state and today's totals, `service: 'unreachable'` when it does not answer) and each user's row
 * `ai` (today's use and budget, whether the broker listens for a running workspace) — one `overview` call for the whole
 * table (aiClient.ts caches it). A client that fails anyway costs the overview nothing but its `ai`. No buttons.
 *
 * *(spec §13.3 Sign-up with a CD-Key)* Only with `signup:` in cloud.yaml, else the route does not exist:
 *
 *   GET  /_/api/admin/cdkeys                   AdminCdKeysResponse
 *
 * Every batch and key, by number: its state, who used it and when. Never a key or a hash (the file holds only hashes,
 * and they stay there). View only: keys are made and revoked on the host. The overview's users name the key their account
 * was made with. An accounts file that cannot be used is the answer's `problem`, and costs the overview only those names.
 */
import fsp from 'node:fs/promises';
import type { AdminCdKeyRow, AdminCdKeysResponse, AdminOverviewResponse, AdminSiteBlock, AdminSiteRow, AdminSitesResponse, AdminUserRow } from '../../shared/cloudApi';
import type { FeaturedOut, GatewayDeps, GatewayModule, GatewayRoute, RouteContext, SiteCard, SiteStore, UserProfile } from '../contracts';
import { allocatedBytes, everyProfile } from '../auth/allocation';
import { createAccountsReader, keyState } from '../auth/signupStore';
import { auditEndingAccess, auditFeaturedUnpins, auditOrRefuse } from './apiRoutes';
import { FEATURED_CARD_BUDGET_MS, featuredGraceMs } from './featuredView';
import { servicesState } from './operations';
import { diskFreeOf, type StatFs } from './publishRoutes';
import { HttpError, sendJson } from './respond';
import { adminFeaturedOf, adminSiteRowOf, currentFeatured, featuredTargetOf, publishingOn, siteSlug } from './siteViews';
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

/** The signed-in admin, or the same 404 as an unknown path (spec §13.3 Admins). */
export function requireAdmin(deps: Pick<GatewayDeps, 'acl'>, c: RouteContext): UserProfile {
  const u = c.user;
  if (!u || !c.session || c.session.userId !== u.id) throw new HttpError(404, 'not found');
  const d = deps.acl.decide({ id: u.id, login: u.login, name: u.name, avatarUrl: u.avatarUrl });
  if (!d.allowed || d.role !== 'admin') throw new HttpError(404, 'not found');
  return u;
}

/** The `<id>` of an admin route (a GitHub or password id), else 404 "no such user". */
export function adminUserIdParam(c: RouteContext): number {
  const raw = c.params.id;
  if (!/^[1-9]\d{0,15}$/.test(raw ?? '')) throw new HttpError(404, 'no such user');
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) throw new HttpError(404, 'no such user');
  return id;
}

/**
 * `AdminSitesResponse` (spec §13.13 Admin page): every site and quarantined snapshot, the blocks, the totals, the free
 * disk; *(featured)* with the rows' featured fields and the Featured works card when the gateway has them.
 */
export async function adminSitesResponse(deps: GatewayDeps, store: SiteStore, statfs: StatFs): Promise<AdminSitesResponse> {
  const config = deps.config;
  if (!publishingOn(config)) throw new HttpError(404, 'not found');
  const profiles = new Map((await deps.users.list()).map((p) => [p.id, p]));
  const view = await currentFeatured(deps.featured);
  const all = store.all();
  // the live builds' cards (each made once per version; the admin page waits for them at most the view's budget)
  let cards: ReadonlyMap<string, SiteCard> = new Map();
  if (view !== undefined && deps.cards) {
    const versions = [...new Set(all.flatMap((us) => us.sites.map((r) => r.version)))];
    try {
      cards = versions.length > 0 ? await deps.cards.getAll(versions, FEATURED_CARD_BUDGET_MS) : cards;
    } catch (e) {
      deps.log(`gateway: featured: the cards could not be read for the admin page: ${(e as Error).message}`);
    }
  }
  const positions = new Map<string, number>();
  if (view) for (const e of [...view.items, ...view.hidden]) positions.set(`${e.pin.userId} ${e.pin.projectId}`, e.position);
  const sites: AdminSiteRow[] = [];
  const blocks: AdminSiteBlock[] = [];
  for (const us of all) {
    const p = profiles.get(us.userId) ?? null;
    const d = p ? deps.acl.decide({ id: p.id, login: p.login, name: p.name, avatarUrl: p.avatarUrl }) : null;
    // a host change of the last 30 days (the store keeps it on the user's sites)
    const prev = us.previousLogin;
    const at = prev ? Date.parse(prev.at) : NaN;
    const recent = prev && deps.clock.now() - at < HOST_CHANGE_SHOWN_MS ? prev.login : undefined;
    for (const rec of us.sites) {
      const featured = view !== undefined ? { position: positions.get(`${us.userId} ${rec.projectId}`), card: cards.get(rec.version) ?? null } : undefined;
      sites.push(adminSiteRowOf(config, p, d, us, rec, recent, featured));
    }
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
  const body: AdminSitesResponse = { sites, blocks, totalBytes: totals.bytes, quarantinedBytes: totals.quarantinedBytes, diskFreeBytes: free?.bytes ?? null, diskFreeInodes: free?.inodes ?? null, storage: store.state() };
  if (view) body.featured = adminFeaturedOf(config, view, { profiles, cards, graceMs: featuredGraceMs(deps.featured) });
  return body;
}

export const adminRoutes: GatewayModule = (deps) => adminRoutesWith()(deps);

export function adminRoutesWith(opts: AdminRouteOptions = {}): GatewayModule {
  return (deps) => {
    /** The accounts file, parsed again only when it changed; null without `signup:`. */
    const signup = deps.config.signup ?? null;
    const accounts = signup ? createAccountsReader(deps.config.dataDir) : null;

    /** login → the key its account was made with. The used keys say so, also for a deleted account; no login is ever given twice. */
    async function keysByLogin(): Promise<Map<string, { batch: string; n: number }>> {
      const read = await accounts?.read();
      if (!read?.ok) return new Map();
      return new Map(read.data.batches.flatMap((b) => b.keys.flatMap((k) => (k.used ? [[k.used.login, { batch: b.id, n: k.n }] as const] : []))));
    }

    async function cdKeys(c: RouteContext) {
      requireAdmin(deps, c);
      if (!signup || !accounts) throw new HttpError(404, 'not found');
      const read = await accounts.read();
      const body: AdminCdKeysResponse = { open: signup.open, batches: [] };
      if (!read.ok) body.problem = read.error;
      else {
        const ids = new Map((await deps.users.list()).filter((p) => p.source === 'password').map((p) => [p.login, p.id]));
        const now = deps.clock.now();
        body.batches = read.data.batches.map((b) => ({
          id: b.id,
          note: b.note,
          createdAt: b.createdAt,
          ...(b.expiresAt === undefined ? {} : { expiresAt: b.expiresAt }),
          keys: b.keys.map((k): AdminCdKeyRow => {
            const row: AdminCdKeyRow = { n: k.n, state: keyState(b, k, now) };
            if (!k.used) return row;
            const userId = ids.get(k.used.login);
            return { ...row, login: k.used.login, ...(userId === undefined ? {} : { userId }), usedAt: k.used.at };
          }),
        }));
      }
      sendJson(c.res, 200, body);
    }

    async function overview(c: RouteContext) {
      requireAdmin(deps, c);
      const ext = workspacesExt(deps.workspaces);
      const profiles = await deps.users.list();
      // (halugraph AI) the card first: the rows below come from its overview (one call to the broker)
      const ai = deps.ai;
      const aiCard = ai ? await ai.adminOverview().catch((e: unknown) => void deps.log(`gateway: halugraph AI's admin card failed: ${(e as Error)?.message ?? String(e)}`)) : undefined;
      const aiRows = new Map<number, NonNullable<AdminUserRow['ai']>>();
      if (ai) {
        await Promise.all(
          profiles.map(async (p) => {
            const d = deps.acl.decide({ id: p.id, login: p.login, name: p.name, avatarUrl: p.avatarUrl });
            const row = await ai.adminRow(p.id, d).catch(() => undefined);
            if (row) aiRows.set(p.id, row);
          }),
        );
      }
      const cdKeyOf = await keysByLogin();
      const users: AdminUserRow[] = profiles.map((p) => {
        const d = deps.acl.decide({ id: p.id, login: p.login, name: p.name, avatarUrl: p.avatarUrl });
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
        const aiRow = aiRows.get(p.id);
        if (aiRow) row.ai = aiRow;
        const cdKey = p.source === 'password' ? cdKeyOf.get(p.login) : undefined;
        if (cdKey) row.cdKey = cdKey;
        if (deps.assistants?.enabled) row.assistants = deps.assistants.count(p.id);
        return row;
      });
      users.sort((a, b) => (a.login < b.login ? -1 : a.login > b.login ? 1 : a.id - b.id));
      const current = deps.acl.current();
      const lastValid = deps.acl.lastValid();
      const acl: AdminOverviewResponse['acl'] = {
        ok: current.ok,
        path: deps.config.aclPath,
        loadedAt: new Date(current.loadedAt).toISOString(),
        // acl.yaml's own entries: the accounts made with a CD-Key are in the users table
        users: lastValid ? (lastValid.file ?? lastValid.acl).users.length : 0,
      };
      if (!current.ok) acl.error = current.error;
      if (current.sha256 !== undefined) acl.sha256 = current.sha256;
      if (current.ok && current.accountsProblem !== undefined) acl.accountsProblem = current.accountsProblem;
      // the sum that decides about first sign-ins (spec §13.5)
      const allocated = allocatedBytes(deps.config, lastValid?.acl ?? null, await everyProfile(deps.users), deps.acl.signupView?.() ?? null);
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
      if (aiCard) body.ai = aiCard;
      sendJson(c.res, 200, body);
    }

    async function audit(c: RouteContext) {
      requireAdmin(deps, c);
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
      requireAdmin(deps, c);
      const id = adminUserIdParam(c);
      const target = await deps.users.get(id);
      if (!target) throw new HttpError(404, 'no such user');
      // ending access never waits on the audit log (spec §13.10): a failed write goes to the journal
      await auditEndingAccess(deps, c, { event: 'admin-stop-workspace', target: `${target.login} (${target.id})` });
      await deps.workspaces.stop(id, 'admin');
      sendJson(c.res, 200, { workspace: deps.workspaces.status(id) });
    }

    async function endSessions(c: RouteContext) {
      requireAdmin(deps, c);
      const id = adminUserIdParam(c);
      const target = await deps.users.get(id);
      if (!target) throw new HttpError(404, 'no such user');
      await auditEndingAccess(deps, c, { event: 'admin-end-sessions', target: `${target.login} (${target.id})` });
      const ended = await deps.sessions.endAllFor(id, 'admin');
      // (assistants, spec §13.19)
      await deps.assistants?.endAllFor(id, 'admin', { actor: c.user ? { id: c.user.id, login: c.user.login } : null, ip: c.clientIp, requestId: c.requestId });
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

    const sitesResponse = (store: SiteStore) => adminSitesResponse(deps, store, statfs);

    async function adminSites(c: RouteContext) {
      requireAdmin(deps, c);
      sendJson(c.res, 200, await sitesResponse(storeOr503({ changing: false })));
    }

    async function adminUnpublishSite(c: RouteContext) {
      const admin = requireAdmin(deps, c);
      const id = adminUserIdParam(c);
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
      // (featured) the work's pin goes in the same write; each removed pin gets its line — also when the store fails
      // after featured.json was written (its index write), since the pin is gone then and a retry finds nothing
      const out: FeaturedOut = {};
      try {
        await store.unpublish(id, projectId, 'admin', { by: admin.login, reason }, out);
      } finally {
        deps.featured?.invalidate();
        await auditFeaturedUnpins(deps, c, out.unpinned, (pid) => featuredTargetOf(login, owner, us.sites, pid));
      }
      sendJson(c.res, 200, await sitesResponse(store));
    }

    async function adminPublishing(c: RouteContext) {
      const admin = requireAdmin(deps, c);
      const id = adminUserIdParam(c);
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
        // (featured) every pin of the user goes in the same write; their lines also when the store fails after it
        const out: FeaturedOut = {};
        try {
          await store.block(id, admin.login, reason, out);
        } finally {
          deps.featured?.invalidate();
          await auditFeaturedUnpins(deps, c, out.unpinned, (pid) => featuredTargetOf(login, owner, us.sites, pid));
        }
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
      ...(signup ? [route('GET', '/api/admin/cdkeys', cdKeys)] : []),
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
