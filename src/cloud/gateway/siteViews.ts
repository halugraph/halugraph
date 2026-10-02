/**
 * Published sites as their owner and the admins see them (spec §13.13 API, Access and takedown): the views the routes
 * answer with — `CloudSite` (a project's `site`, `operation.site`), `CloudPublishInfo` (`GET /_/api/me`'s `publish`,
 * the answer of unpublish and default) and `AdminSiteRow` — built from the site store's records (`UserSites`), the
 * user's profile (current login and slugs) and the ACL decision. Shared by apiRoutes.ts, publishRoutes.ts and
 * adminRoutes.ts; reads only (the store's manifests for `defaultTopNames` and `shadowed`).
 *
 * * A site's path is its project's **current** slug; an orphan (its project record is gone) keeps the slug of its last
 *   publish and is not served.
 * * **Served** = the project exists, the login can be a host name, `mayPublish` (the ACL, `publishing.access`) and no
 *   block. Only a served site has a `url`; `notServed` says why not, in this order for the owner: `project-gone`,
 *   `login`, `not-allowed`, `blocked` (the user-wide reason is `CloudPublishInfo.problem` too). The admin row's
 *   `state` says `access` first (the ACL denies the user), then the same.
 * * **The default** counts only while its site is served ("a default whose site is not served counts as no default").
 *   Its `shadowed` are its top-level names equal to a served slug of the user (its own included); `defaultTopNames`
 *   are all of them (≤ 200 each), for the warning before publishing.
 */
import type { AdminSiteRow, CloudPublishInfo, CloudSite } from '../../shared/cloudApi';
import { publishLoginProblem, siteOriginOf } from '../../shared/cloudNames';
import { mayPublish, publishProblem } from '../publishAccess';
import type { AclDecision, CloudConfig, PublishConfig, SiteRecord, SiteStore, UserProfile, UserSites } from '../contracts';

/** At most this many names in `defaultTopNames` and `shadowed`. */
export const MAX_SITE_NAMES = 200;

/** `config.publish` when publishing is on. */
export type PublishingConfig = CloudConfig & { publish: PublishConfig };

export function publishingOn(config: CloudConfig): config is PublishingConfig {
  return config.publish !== undefined && config.publish !== null;
}

/** The user's host, "https://skmp.halugraph.cc" (no trailing slash). */
export function siteOrigin(config: PublishingConfig, login: string): string {
  return siteOriginOf(config.publicUrl, config.publish.domain, config.previewPort, login);
}

/** Why a site is not served now (the owner's order, see the module header), or null when it is. */
export function notServedOf(config: PublishingConfig, profile: Pick<UserProfile, 'login' | 'projects'>, decision: AclDecision, us: Pick<UserSites, 'block'>, rec: Pick<SiteRecord, 'projectId'>): CloudSite['notServed'] | null {
  if (!profile.projects[rec.projectId]) return 'project-gone';
  if (publishLoginProblem(profile.login, config.publish.domain) !== null) return 'login';
  if (!mayPublish(config, decision, false)) return 'not-allowed';
  if (us.block) return 'blocked';
  return null;
}

/** The current slug of a site (its project's), or the slug of its last publish for an orphan. */
export function siteSlug(profile: Pick<UserProfile, 'projects'>, rec: Pick<SiteRecord, 'projectId' | 'slug'>): string {
  return profile.projects[rec.projectId]?.slug ?? rec.slug;
}

/** The project id of the user's effective default (its site served), or null. */
export function effectiveDefault(config: PublishingConfig, profile: Pick<UserProfile, 'login' | 'projects'>, decision: AclDecision, us: UserSites): string | null {
  const id = us.defaultProjectId;
  if (id === null) return null;
  const rec = us.sites.find((s) => s.projectId === id);
  return rec && notServedOf(config, profile, decision, us, rec) === null ? id : null;
}

/** One site as its owner sees it (without `shadowed`, which needs the manifest: `publishInfoOf` adds it). */
export function cloudSiteOf(config: PublishingConfig, profile: Pick<UserProfile, 'login' | 'projects'>, decision: AclDecision, us: UserSites, rec: SiteRecord): CloudSite {
  const slug = siteSlug(profile, rec);
  const why = notServedOf(config, profile, decision, us, rec);
  const site: CloudSite = {
    projectId: rec.projectId,
    slug,
    compile: rec.compile,
    publishedAt: rec.publishedAt,
    bytes: rec.bytes,
    files: rec.files,
    isDefault: effectiveDefault(config, profile, decision, us) === rec.projectId,
  };
  if (why === null) site.url = `${siteOrigin(config, profile.login)}/${slug}/`;
  else site.notServed = why;
  if (rec.skipped > 0) site.skipped = rec.skipped;
  return site;
}

const bySlug = (a: { slug: string }, b: { slug: string }): number => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);

/** The user's sites (orphans included) from the store; none when it is absent or cannot answer. */
export function userSitesOf(store: SiteStore | undefined, userId: number): UserSites {
  const empty: UserSites = { userId, login: '', defaultProjectId: null, epoch: 0, sites: [], block: null };
  if (!store) return empty;
  try {
    return store.ofUser(userId);
  } catch {
    return empty;
  }
}

/** `CloudPublishInfo` of a user (spec §13.13 API: `GET /_/api/me`'s `publish`). */
export async function publishInfoOf(config: PublishingConfig, store: SiteStore | undefined, profile: UserProfile, decision: AclDecision): Promise<CloudPublishInfo> {
  const us = userSitesOf(store, profile.id);
  const p = config.publish;
  const sites = us.sites.map((rec) => cloudSiteOf(config, profile, decision, us, rec)).sort(bySlug);
  const info: CloudPublishInfo = {
    domain: p.domain,
    maxSites: p.maxSites,
    maxSiteBytes: p.maxSiteBytes,
    maxSiteFiles: p.maxSiteFiles,
    usedBytes: us.sites.reduce((n, s) => n + s.bytes, 0),
    sites,
  };
  if (publishLoginProblem(profile.login, p.domain) === null) info.siteUrl = `${siteOrigin(config, profile.login)}/`;
  const problem = publishProblem(config, profile.login, decision, us.block !== null);
  if (problem) info.problem = problem;
  const def = effectiveDefault(config, profile, decision, us);
  if (def !== null) {
    info.defaultProjectId = def;
    const rec = us.sites.find((s) => s.projectId === def)!;
    const manifest = store ? await store.manifest(rec.version).catch(() => null) : null;
    if (manifest) {
      const names = [...manifest.topNames];
      info.defaultTopNames = names.slice(0, MAX_SITE_NAMES);
      const served = new Set(sites.filter((s) => s.url !== undefined).map((s) => s.slug));
      const shadowed = names.filter((n) => served.has(n)).slice(0, MAX_SITE_NAMES);
      const view = sites.find((s) => s.projectId === def);
      if (view && shadowed.length > 0) view.shadowed = shadowed;
    }
  }
  return info;
}

/** One admin row of a live site (spec §13.13 Admin page): `state` with `access` first. */
export function adminSiteRowOf(config: PublishingConfig, profile: UserProfile | null, decision: AclDecision | null, us: UserSites, rec: SiteRecord, previousLogin?: string): AdminSiteRow {
  const login = profile?.login ?? us.login;
  const known: Pick<UserProfile, 'login' | 'projects'> = profile ?? { login, projects: {} };
  let state: AdminSiteRow['state'];
  if (!decision || !decision.allowed) state = 'access';
  else state = notServedOf(config, known, decision, us, rec) ?? 'served';
  const slug = siteSlug(known, rec);
  const row: AdminSiteRow = {
    userId: us.userId,
    login,
    projectId: rec.projectId,
    slug,
    compile: rec.compile,
    publishedAt: rec.publishedAt,
    bytes: rec.bytes,
    files: rec.files,
    isDefault: us.defaultProjectId === rec.projectId,
    state,
  };
  if (state === 'served') row.url = `${siteOrigin(config, login)}/${slug}/`;
  if (previousLogin !== undefined && previousLogin !== login) row.previousLogin = previousLogin;
  return row;
}
