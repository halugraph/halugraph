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
 *
 * *(featured, spec §13.16)* From the featured view (featuredView.ts; `currentFeatured` reads it, null when it cannot be
 * read), when the gateway has Featured works:
 * * `CloudSite.featured` (`cloudSiteFeaturedOf`): `{url: <A>/}` while the work is shown — with `hero` at place 1 and
 *   `textCard` when its card has no picture —, `{url, waiting}` while its pin is `changed`; nothing in any other state
 *   or while the view is not `ok`. `<A>/` is `featuredPageUrl`.
 * * `CloudPublishInfo.artist` (`artistOf` of the profile), set whenever a view (or null) is passed.
 * * The admin rows' `featured` (the 1-based position in `featured.json`), `noFeature`, `artist` (the shown name),
 *   `title` (the live build's card) and `hasPicture`, when the featured part is passed.
 * * `adminFeaturedOf`: the admin page's Featured works card — every pin in file order with its state (`shown` with
 *   its place, or the view's hidden state), the live build's card (title, else the slug), facts and address (the
 *   address while rules 1–3 pass), the approved build, who pinned and approved it, `profileChanged` (the artist name or
 *   homepage changed after the approval, else the pin), and for a graced state the sweep's `unpinAt`.
 */
import type { AdminFeatured, AdminFeaturedPin, AdminSiteRow, CloudPublishInfo, CloudSite, CloudSiteFeatured } from '../../shared/cloudApi';
import { publishLoginProblem, siteOriginOf } from '../../shared/cloudNames';
import { artistOf, featuredMax } from '../../shared/featured';
import { mayPublish, publishProblem } from '../publishAccess';
import { FEATURED_GRACED_STATES } from './featuredFile';
import { featuredApexOrigin } from './featuredPage';
import type { AclDecision, CloudConfig, FeaturedView, FeaturedViewSource, PublishConfig, SiteCard, SiteRecord, SiteStore, UserProfile, UserSites } from '../contracts';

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

/** *(featured)* The Featured page, `<A>/`: the publish domain with `public_url`'s scheme and the preview port rule. */
export function featuredPageUrl(config: PublishingConfig): string {
  return `${featuredApexOrigin(config.publicUrl, config.publish.domain, config.previewPort)}/`;
}

/**
 * *(featured)* `<login>/<slug>` of a pinned work for an audit line: the project's current slug, else its site's (an
 * orphan, or a project just trashed), else the project id.
 */
export function featuredTargetOf(login: string, profile: Pick<UserProfile, 'projects'> | null | undefined, sites: readonly Pick<SiteRecord, 'projectId' | 'slug'>[], projectId: string): string {
  const record = profile && Object.prototype.hasOwnProperty.call(profile.projects, projectId) ? profile.projects[projectId] : undefined;
  return `${login}/${record?.slug ?? sites.find((s) => s.projectId === projectId)?.slug ?? projectId}`;
}

/** *(featured)* The view now: undefined without Featured works (no source), null when it cannot be read. */
export async function currentFeatured(source: FeaturedViewSource | undefined): Promise<FeaturedView | null | undefined> {
  if (!source) return undefined;
  try {
    return await source.current();
  } catch {
    return null;
  }
}

/** *(featured)* `CloudSite.featured` of the user's work (see the module header), or undefined. */
export function cloudSiteFeaturedOf(config: PublishingConfig, view: FeaturedView | null | undefined, userId: number, projectId: string): CloudSiteFeatured | undefined {
  if (!view || view.state !== 'ok') return undefined;
  const item = view.items.find((i) => i.pin.userId === userId && i.pin.projectId === projectId);
  if (item) {
    const f: CloudSiteFeatured = { url: featuredPageUrl(config) };
    if (item.place === 1) f.hero = true;
    if (!item.card.image) f.textCard = true;
    return f;
  }
  const waiting = view.hidden.some((h) => h.state === 'changed' && h.pin.userId === userId && h.pin.projectId === projectId);
  return waiting ? { url: featuredPageUrl(config), waiting: true } : undefined;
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

/**
 * One site as its owner sees it (without `shadowed`, which needs the manifest: `publishInfoOf` adds it); *(featured)*
 * with `featured` from the view when one is given.
 */
export function cloudSiteOf(config: PublishingConfig, profile: Pick<UserProfile, 'login' | 'projects'>, decision: AclDecision, us: UserSites, rec: SiteRecord, featured?: FeaturedView | null): CloudSite {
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
  const f = cloudSiteFeaturedOf(config, featured, us.userId, rec.projectId);
  if (f) site.featured = f;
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

/**
 * `CloudPublishInfo` of a user (spec §13.13 API: `GET /_/api/me`'s `publish`). *(featured)* `featured`: the view of a
 * gateway with Featured works (null: it could not be read) — the sites' chips and the artist.
 */
export async function publishInfoOf(config: PublishingConfig, store: SiteStore | undefined, profile: UserProfile, decision: AclDecision, featured?: FeaturedView | null): Promise<CloudPublishInfo> {
  const us = userSitesOf(store, profile.id);
  const p = config.publish;
  const sites = us.sites.map((rec) => cloudSiteOf(config, profile, decision, us, rec, featured)).sort(bySlug);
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
  if (featured !== undefined) info.artist = artistOf(profile);
  return info;
}

/**
 * One admin row of a live site (spec §13.13 Admin page): `state` with `access` first. *(featured)* `featured`: the
 * work's 1-based position in `featured.json` while pinned and the live build's card (null: none) — then the row also
 * gets the owner's shown name and opt-out, the card's title and whether it has a picture.
 */
export function adminSiteRowOf(config: PublishingConfig, profile: UserProfile | null, decision: AclDecision | null, us: UserSites, rec: SiteRecord, previousLogin?: string, featured?: { position?: number; card?: SiteCard | null }): AdminSiteRow {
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
  if (featured) {
    if (featured.position !== undefined) row.featured = featured.position;
    if (profile) {
      const artist = artistOf(profile);
      row.artist = artist.shownName;
      if (artist.noFeature) row.noFeature = true;
    }
    if (featured.card?.title !== undefined) row.title = featured.card.title;
    if (featured.card?.image) row.hasPicture = true;
  }
  return row;
}

const GRACED_STATES: ReadonlySet<string> = new Set<string>(FEATURED_GRACED_STATES);
/** Pin states whose work is still addressable (rules 1–3 of spec §13.16 pass). */
const ADDRESSABLE: ReadonlySet<string> = new Set(['shown', 'changed', 'opted-out', 'over-limit']);

/**
 * *(featured)* The admin page's Featured works card (spec §13.16 Admin) from the view, the profiles (by id) and the
 * live builds' cards (by version; absent: a text card); `graceMs` is the sweep's (`unpinAt`).
 */
export function adminFeaturedOf(config: PublishingConfig, view: FeaturedView, o: { profiles: ReadonlyMap<number, UserProfile>; cards: ReadonlyMap<string, SiteCard>; graceMs: number }): AdminFeatured {
  const pins: AdminFeaturedPin[] = [];
  const entries = [
    ...view.items.map((i) => ({ position: i.position, pin: i.pin, state: 'shown' as const, place: i.place, site: i.site as SiteRecord | undefined, login: i.login as string | undefined, slug: i.slug as string | undefined, card: i.card as SiteCard | undefined })),
    ...view.hidden.map((h) => ({ position: h.position, pin: h.pin, state: h.state, place: undefined, site: h.site, login: h.login, slug: h.slug, card: h.site ? o.cards.get(h.site.version) : undefined })),
  ].sort((a, b) => a.position - b.position);
  for (const e of entries) {
    const profile = o.profiles.get(e.pin.userId);
    const login = e.login ?? profile?.login ?? String(e.pin.userId);
    const slug = e.slug ?? e.pin.projectId;
    const artist = profile ? artistOf(profile) : null;
    const card = e.card ?? {};
    const p: AdminFeaturedPin = {
      position: e.position,
      userId: e.pin.userId,
      login,
      projectId: e.pin.projectId,
      slug,
      artist: artist?.shownName ?? login,
      title: card.title ?? slug,
      hasPicture: card.image !== undefined,
      approvedCompile: e.pin.compile,
      pinnedAt: e.pin.pinnedAt,
      pinnedBy: e.pin.pinnedBy,
      state: e.state,
    };
    if (e.place !== undefined) p.place = e.place;
    if (e.site && ADDRESSABLE.has(e.state)) p.url = `${siteOrigin(config, login)}/${slug}/`;
    if (artist?.homepage !== undefined) p.homepage = artist.homepage;
    if (card.description !== undefined) p.description = card.description;
    if (card.scriptHosts && card.scriptHosts.length > 0) p.scriptHosts = [...card.scriptHosts];
    if (e.site) {
      p.bytes = e.site.bytes;
      p.compile = e.site.compile;
      p.publishedAt = e.site.publishedAt;
    }
    if (e.pin.approvedAt !== undefined) p.approvedAt = e.pin.approvedAt;
    if (e.pin.approvedBy !== undefined) p.approvedBy = e.pin.approvedBy;
    const changedAt = profile?.artistUpdatedAt !== undefined ? Date.parse(profile.artistUpdatedAt) : NaN;
    if (changedAt > Date.parse(e.pin.approvedAt ?? e.pin.pinnedAt)) p.profileChanged = true;
    const since = e.pin.hiddenSince !== undefined ? Date.parse(e.pin.hiddenSince) : NaN;
    if (GRACED_STATES.has(e.state) && e.pin.hiddenAs === e.state && Number.isFinite(since)) p.unpinAt = new Date(since + o.graceMs).toISOString();
    pins.push(p);
  }
  return {
    url: featuredPageUrl(config),
    max: featuredMax(config.publish),
    live: view.state === 'ok' && view.items.length > 0,
    storage: view.state,
    waiting: view.hidden.filter((h) => h.state === 'changed').length,
    pins,
  };
}
