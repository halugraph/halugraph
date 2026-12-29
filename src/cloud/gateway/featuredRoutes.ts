/**
 * *(featured, spec §13.16 API)* The routes of Featured works on the publish domain. Only while publishing is on — else
 * the module serves nothing (a plain 404). Every request check of §13.3 applies (the core's).
 *
 *   POST /_/api/artist {artistName?, homepage?, noFeature?}                    200 CloudSitesResponse (auth user)
 *   POST /_/api/admin/users/<id>/sites/<project>/pin {at?, approve?, build?}   200 AdminSitesResponse (admins)
 *   POST /_/api/admin/users/<id>/sites/<project>/unpin {}                      200 AdminSitesResponse (admins)
 *   GET  /_/api/admin/users/<id>/sites/<project>/card-picture                  the live build's card picture (admins)
 *
 * **The artist profile** (`setArtist`): an absent key is unchanged; `null` or `""` clears a text; a text must pass its
 * shared rule (`artistNameProblem`, `homepageProblem`: 400 `bad-request` with the rule's sentence as the hint) and is
 * stored normalised (`normalizeArtistName`, `normalizeHomepage`); `noFeature` is a boolean. A request that changes
 * nothing writes nothing. Otherwise the `artist-updated` line comes first, naming the new values (`name "<name>"` /
 * `name cleared`, `homepage <href>` / `homepage cleared`, `opt-out on` / `opt-out off`): `auditOrRefuse` (503
 * `audit-failed`, nothing written) — except a request that turns the opt-out on, which goes ahead (`auditEndingAccess`).
 * Then the profile (`users.update`; `artistUpdatedAt` when the name or the homepage changed); a failed write gets a
 * second line, result `failed`. Turning the opt-out on then unpins every work of the caller (`featured-unpin`
 * `opted-out` by the caller); a store that cannot do it then still answers 200 — the profile already hides the works,
 * and the featured sweep removes them.
 *
 * **Pin, approve, move** (`adminPinSite`; one store call, `SiteStore.pin`): a work that is not pinned is pinned with
 * its live build at `at` (1…n+1, default last); a pinned one is approved with `approve: true` (its live build, also the
 * one already approved: the approval is renewed; `at` moves it too), moved with `at` alone (1…n, in any state; never
 * an approval), or left alone. A request for a work that is not pinned with `approve`, or with `at` but no `build`,
 * comes from a page that thought it pinned (Move, Make hero, Approve): 409 `pins-changed`, never a new pin; and the
 * store refuses the same (`expectPinned`) when the pin went or came between this look and its lock (another admin, the
 * host CLI, the owner's opt-out). In memory first, in this order: `pins-changed`, `not-published` (404: a pin, an approval or a `build` without a live site
 * of that user), the work's state by `featuredPinState` for a pin or an approval (409 `feature-opt-out`, naming the
 * login only; 409 `not-served` for the other states of rules 1–2), `build` against the live build whenever it is given
 * (409 `build-changed`), `at`
 * (400), `max_featured` for a new pin (409 `too-many-pins`). Each 409's hint is its `FEATURED_REFUSAL_TEXT` sentence
 * (`optedOut`, `notServed(<state>)`, `buildChanged`, `tooMany`, or `turnedOff` at 0), the one the CLI prints and the
 * admin page's disabled Pin shows. Then the line (`auditOrRefuse`): `featured-pin` "at <n>, build <compile>" or "approved build <compile>[, at <n>]",
 * `featured-move` "<from> → <to>"; nothing changes, nothing is written. Under `sites/.lock` the store re-reads and calls
 * back (`check`: the owner's profile again — the opt-out, the project — and the work's state); a refusal there (or a
 * full disk) gets a second line, result `failed`, reason `refused <code>`, and its answer.
 *
 * **Unpin** (`adminUnpinSite`): `featured-unpin` reason `admin`, written first but never stopping it
 * (`auditEndingAccess`); a store that then cannot write gets a second line, result `failed`, reason `refused <code>`,
 * and its 503; a work that is not pinned: 200, nothing written.
 *
 * **The card picture** (`adminSiteCardPicture`): the live build's card picture (`cards.get`) — what Pin or Approve
 * would put on the apex — read from the snapshot (`sites.open`; the manifest's size and ETag must be the card's) with
 * `no-store`, CORP `same-origin`, CSP `default-src 'none'; sandbox`, nosniff and the type of its extension; 404 when
 * there is none.
 *
 * A damaged site store answers 503 `sites-unavailable`, a damaged `featured.json` 503 `featured-unavailable`. Every
 * write invalidates the featured view, so the answer (built from it) shows it.
 */
import fsp from 'node:fs/promises';
import type { CloudSitesResponse, FeaturedState } from '../../shared/cloudApi';
import { isCompileIdText } from '../../shared/compileIds';
import { artistNameProblem, CARD_IMAGE_MAX_BYTES, FEATURED_REFUSAL_TEXT, featuredMax, homepageProblem, normalizeArtistName, normalizeHomepage } from '../../shared/featured';
import type { FeaturedPin, FeaturedStoreErrorCode, GatewayModule, GatewayRoute, RouteContext, SiteRecord, SiteStore, UserProfile, UserSites } from '../contracts';
import { adminSitesResponse, adminUserIdParam, requireAdmin } from './adminRoutes';
import { auditEndingAccess, auditFeaturedUnpins, auditOrRefuse, requireUser } from './apiRoutes';
import { findPin } from './featuredFile';
import type { StatFs } from './publishRoutes';
import { HttpError, sendJson } from './respond';
import { featuredPinState } from './siteRouting';
import { currentFeatured, featuredTargetOf, publishInfoOf, publishingOn, userSitesOf, type PublishingConfig } from './siteViews';
import { siteBrand } from '../siteBrand';

const PROJECT_ID_RE = /^[0-9a-f]{12}$/;

export interface FeaturedRouteOptions {
  /** The free space of `data_dir` for the admin answer (`fs.statfs`; tests inject). */
  statfs?: StatFs;
}

const bad = (message: string, hint?: string) => new HttpError(400, message, hint, 'bad-request');
const notPublished = () => new HttpError(404, 'that user has no published site with that id', undefined, 'not-published');

/** The JSON object body with only `keys`, else 400 `bad-request`. */
function bodyOf(c: RouteContext, keys: readonly string[]): Record<string, unknown> {
  const b = c.body ?? {};
  if (typeof b !== 'object' || b === null || Array.isArray(b)) throw bad('the request body must be a JSON object');
  for (const k of Object.keys(b)) if (!keys.includes(k)) throw bad(`unknown field ${JSON.stringify(k.slice(0, 40))}`);
  return b as Record<string, unknown>;
}

/** An artist text: undefined (absent), null (clear: `null` or ""), or its stored form; 400 with the rule's sentence. */
function artistText(b: Record<string, unknown>, key: 'artistName' | 'homepage', reserved: readonly string[]): string | null | undefined {
  const v = b[key];
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v !== 'string') throw bad(`${key} must be a text or null`);
  if (key === 'artistName') {
    const problem = artistNameProblem(v, reserved);
    if (problem !== null) throw bad('this artist name cannot be used', problem);
    return normalizeArtistName(v)!;
  }
  const problem = homepageProblem(v);
  if (problem !== null) throw bad('this homepage cannot be used', problem);
  return normalizeHomepage(v)!;
}

/** The answer of a store refusal (`SiteStore.pin`'s codes, `sites-unavailable`, anything else: the store failed). */
function storeRefusal(code: string, words: { login: string; slug: string; notServed: () => Exclude<FeaturedState, 'over-limit'>; pins: () => number; max: number }): HttpError {
  switch (code as FeaturedStoreErrorCode | 'sites-unavailable') {
    case 'not-published':
      return notPublished();
    case 'not-served':
      return new HttpError(409, "this work can't be featured", FEATURED_REFUSAL_TEXT.notServed(words.notServed()), 'not-served');
    case 'feature-opt-out':
      return new HttpError(409, "this work can't be featured", FEATURED_REFUSAL_TEXT.optedOut(words.login), 'feature-opt-out');
    case 'build-changed':
      return new HttpError(409, 'the live build is not the one shown', FEATURED_REFUSAL_TEXT.buildChanged(words.login, words.slug), 'build-changed');
    case 'too-many-pins':
      return new HttpError(409, 'no more works can be pinned', words.max === 0 ? FEATURED_REFUSAL_TEXT.turnedOff : FEATURED_REFUSAL_TEXT.tooMany(words.pins(), words.max), 'too-many-pins');
    case 'bad-position':
      return bad(`the position is not between 1 and ${words.pins()}`);
    case 'pins-changed':
      return pinsChanged(words);
    case 'featured-unavailable':
      return featuredUnavailable();
    default:
      return sitesUnavailable();
  }
}

/** 409 `pins-changed`: the request was made for a pin that is gone (a Move, an Approve) or there now (a Pin, an Undo). */
function pinsChanged(words: { login: string; slug: string }): HttpError {
  return new HttpError(409, 'the featured works changed since this page loaded', FEATURED_REFUSAL_TEXT.pinsChanged(words.login, words.slug), 'pins-changed');
}

function sitesUnavailable(): HttpError {
  return new HttpError(503, 'published sites are unavailable right now — repair the storage first', undefined, 'sites-unavailable', { 'retry-after': '60' });
}

function featuredUnavailable(): HttpError {
  return new HttpError(503, 'the featured works cannot be changed right now: featured.json is damaged — restore or delete it', undefined, 'featured-unavailable', { 'retry-after': '60' });
}

export function featuredRoutesWith(opts: FeaturedRouteOptions = {}): GatewayModule {
  return (deps) => {
    const { brand, names } = siteBrand(deps.config);
    // the brand's own name is taken too, as the dashboard's form says
    const reserved = names === null ? brand.reserved : [brand.name, ...brand.reserved];
    if (!publishingOn(deps.config)) return [];
    const config: PublishingConfig = deps.config;
    const statfs: StatFs = opts.statfs ?? ((p) => fsp.statfs(p));
    const iso = () => new Date(deps.clock.now()).toISOString();
    const decide = (p: UserProfile) => deps.acl.decide({ id: p.id, login: p.login, name: p.name, avatarUrl: p.avatarUrl });

    /** A line after the first one went through, for a step that failed (written, else the journal). */
    const auditFailed = (c: RouteContext, entry: { event: string; target: string; reason: string }) =>
      deps.audit
        .write({ event: entry.event, actor: c.user ? { id: c.user.id, login: c.user.login } : null, ip: c.clientIp, requestId: c.requestId, target: entry.target, result: 'failed', reason: entry.reason })
        .catch((e: Error) => deps.log(`gateway: the audit log could not be written (${entry.event} ${entry.target} failed): ${e.message}`));

    async function sitesAnswer(c: RouteContext, profile: UserProfile): Promise<void> {
      const body: CloudSitesResponse = { publish: await publishInfoOf(config, deps.sites, profile, decide(profile), (await currentFeatured(deps.featured)) ?? null) };
      sendJson(c.res, 200, body);
    }

    // ---- the artist profile -----------------------------------------------------------------------------------------

    async function setArtist(c: RouteContext): Promise<void> {
      const { user } = requireUser(c);
      const b = bodyOf(c, ['artistName', 'homepage', 'noFeature']);
      const name = artistText(b, 'artistName', reserved);
      const homepage = artistText(b, 'homepage', reserved);
      if (b.noFeature !== undefined && typeof b.noFeature !== 'boolean') throw bad('noFeature must be true or false');
      const current = (await deps.users.get(user.id)) ?? user;
      const nameChanged = name !== undefined && (name ?? undefined) !== current.artistName;
      const homepageChanged = homepage !== undefined && (homepage ?? undefined) !== current.homepage;
      const optedOut = current.noFeature === true;
      const optOutOn = b.noFeature === true && !optedOut;
      const optOutOff = b.noFeature === false && optedOut;
      const changes: string[] = [];
      if (nameChanged) changes.push(name === null ? 'name cleared' : `name ${JSON.stringify(name)}`);
      if (homepageChanged) changes.push(homepage === null ? 'homepage cleared' : `homepage ${homepage}`);
      if (optOutOn) changes.push('opt-out on');
      if (optOutOff) changes.push('opt-out off');
      if (changes.length === 0) return sitesAnswer(c, current);
      const entry = { event: 'artist-updated', target: user.login, reason: changes.join(', ') };
      // turning the opt-out on takes works off the apex: like a takedown, it never waits on the audit log
      if (optOutOn) await auditEndingAccess(deps, c, entry);
      else await auditOrRefuse(deps, c, entry);
      let profile: UserProfile;
      try {
        profile = await deps.users.update(user.id, (p) => {
          if (nameChanged) {
            if (name === null) delete p.artistName;
            else p.artistName = name;
          }
          if (homepageChanged) {
            if (homepage === null) delete p.homepage;
            else p.homepage = homepage;
          }
          if (optOutOn) p.noFeature = true;
          if (optOutOff) delete p.noFeature;
          if (nameChanged || homepageChanged) p.artistUpdatedAt = iso();
          return p;
        });
      } catch (e) {
        deps.log(`gateway: the artist profile of ${user.login} could not be written: ${(e as Error).message}`);
        await auditFailed(c, { event: 'artist-updated', target: user.login, reason: 'the profile could not be written' });
        throw new HttpError(503, 'your artist profile could not be saved — try again later');
      }
      deps.featured?.invalidate();
      if (optOutOn) {
        const sitesBefore = userSitesOf(deps.sites, user.id).sites;
        try {
          const removed = (await deps.sites?.unpin?.(user.id, null, 'opted-out')) ?? [];
          deps.featured?.invalidate();
          await auditFeaturedUnpins(deps, c, removed, (pid) => featuredTargetOf(profile.login, profile, sitesBefore, pid));
        } catch (e) {
          deps.log(`gateway: featured: the works of ${user.login} could not be unpinned after the opt-out (the profile hides them; the featured sweep removes them): ${(e as Error).message}`);
        }
      }
      await sitesAnswer(c, profile);
    }

    // ---- the admin's pins -------------------------------------------------------------------------------------------

    /** The store, with Featured works usable now; else 503. */
    function featuredStore(o: { needOk: boolean }): SiteStore & Required<Pick<SiteStore, 'featured' | 'pin' | 'unpin'>> {
      const store = deps.sites;
      if (!store || (o.needOk && store.state() !== 'ok')) throw sitesUnavailable();
      if (typeof store.featured !== 'function' || typeof store.pin !== 'function' || typeof store.unpin !== 'function') throw featuredUnavailable();
      if (store.featured().state !== 'ok') throw featuredUnavailable();
      return store as SiteStore & Required<Pick<SiteStore, 'featured' | 'pin' | 'unpin'>>;
    }

    /** The owner: their profile (undefined: it could not be read), sites, login and the work's slug. */
    async function ownerOf(store: SiteStore, userId: number, projectId: string) {
      let profile: UserProfile | null | undefined;
      try {
        profile = await deps.users.get(userId);
      } catch {
        profile = undefined;
      }
      const us: UserSites = store.ofUser(userId);
      const login = profile?.login ?? (us.login || String(userId));
      const target = featuredTargetOf(login, profile, us.sites, projectId);
      return { profile, us, login, target, slug: target.slice(login.length + 1) };
    }

    /** The work's state by rules 1–5, now (the pin, or a new pin of the live build). */
    function stateOf(profile: UserProfile | null | undefined, us: UserSites, pin: Pick<FeaturedPin, 'projectId' | 'version'>, site: SiteRecord | null) {
      return featuredPinState({ publish: config.publish, decision: profile ? decide(profile) : null, profile, blocked: us.block !== null, pin, site });
    }

    async function adminPin(c: RouteContext): Promise<void> {
      const admin = requireAdmin(deps, c);
      const userId = adminUserIdParam(c);
      const b = bodyOf(c, ['at', 'approve', 'build']);
      if (b.at !== undefined && !(typeof b.at === 'number' && Number.isInteger(b.at) && b.at >= 1)) throw bad('at must be a whole number from 1');
      if (b.approve !== undefined && b.approve !== true) throw bad('approve must be true');
      if (b.build !== undefined && !isCompileIdText(b.build)) throw bad('build must be a compile id');
      const at = b.at as number | undefined;
      const build = b.build as string | undefined;
      const store = featuredStore({ needOk: true });
      const projectId = c.params.project ?? '';
      if (!PROJECT_ID_RE.test(projectId)) throw notPublished();
      const o = await ownerOf(store, userId, projectId);
      const site = o.us.sites.find((s) => s.projectId === projectId) ?? null;
      const pins = store.featured().pins;
      const index = findPin(pins, userId, projectId);
      const n = pins.length;
      const max = featuredMax(config.publish);
      const words = { login: o.login, slug: o.slug, pins: () => store.featured().pins.length, max, notServed: () => 'unknown' as const };
      // a page that thought the work pinned (Move, Make hero: `at` alone; Approve) for a work that is not: never a new
      // pin of a live build nobody looked at — Pin and Undo name the build they showed
      if (index < 0 && (b.approve === true || (at !== undefined && build === undefined))) throw pinsChanged(words);
      // what this request does: a new pin, an approval (also of the build already approved: renewed), a move, or nothing
      const action = index < 0 ? 'pin' : b.approve === true ? 'approve' : at !== undefined && at !== index + 1 ? 'move' : null;
      // a pin, an approval or a build to compare need the live site
      if ((action === 'pin' || action === 'approve' || build !== undefined) && !site) throw notPublished();
      if ((action === 'pin' || action === 'approve') && site) {
        const state = stateOf(o.profile, o.us, { projectId, version: index < 0 ? site.version : pins[index].version }, site);
        if (state === 'opted-out') throw storeRefusal('feature-opt-out', words);
        if (state !== 'shown' && state !== 'changed') throw storeRefusal('not-served', { ...words, notServed: () => state });
      }
      if (build !== undefined && build !== site?.compile) throw storeRefusal('build-changed', words);
      const limit = index < 0 ? n + 1 : n;
      if (at !== undefined && at > limit) throw bad(`at must be between 1 and ${limit}`);
      if (action === 'pin' && n >= max) throw storeRefusal('too-many-pins', words);
      if (action === null) {
        // nothing to change, nothing written
        sendJson(c.res, 200, await adminSitesResponse(deps, store, statfs));
        return;
      }
      const entry =
        action === 'pin'
          ? { event: 'featured-pin', target: o.target, reason: `at ${at ?? n + 1}, build ${site!.compile}` }
          : action === 'approve'
            ? { event: 'featured-pin', target: o.target, reason: `approved build ${site!.compile}${at !== undefined && at !== index + 1 ? `, at ${at}` : ''}` }
            : { event: 'featured-move', target: o.target, reason: `${index + 1} → ${at}` };
      await auditOrRefuse(deps, c, entry);
      // under the lock: the owner's profile again (the opt-out, the project) and the work's state; moves need none
      const check =
        action === 'move'
          ? undefined
          : async (): Promise<FeaturedStoreErrorCode | null> => {
              let profile: UserProfile | null;
              try {
                profile = await deps.users.get(userId);
              } catch {
                return 'not-served';
              }
              const us = store.ofUser(userId);
              const live = us.sites.find((s) => s.projectId === projectId) ?? null;
              const state = stateOf(profile, us, { projectId, version: live?.version ?? '' }, live);
              if (state === 'opted-out') return 'feature-opt-out';
              if (state === 'not-published') return 'not-published';
              return state === 'shown' ? null : 'not-served';
            };
      try {
        await store.pin({
          userId,
          projectId,
          ...(at !== undefined ? { at } : {}),
          ...(action === 'approve' ? { approve: true } : {}),
          ...(build !== undefined ? { build } : {}),
          by: admin.login,
          max,
          ...(check ? { check } : {}),
          // under the lock, the pin must still be there (an approval, a move) or still not be (a new pin)
          expectPinned: action !== 'pin',
        });
      } catch (e) {
        const code = String((e as { code?: unknown }).code ?? 'failed');
        if (!['not-published', 'not-served', 'build-changed', 'feature-opt-out', 'too-many-pins', 'bad-position', 'pins-changed', 'featured-unavailable', 'sites-unavailable'].includes(code)) {
          deps.log(`gateway: featured: the store could not ${action} ${o.target}: ${(e as Error).message}`);
        }
        await auditFailed(c, { event: entry.event, target: o.target, reason: `refused ${/^[A-Za-z0-9-]{1,40}$/.test(code) ? code : 'failed'}` });
        deps.featured?.invalidate();
        throw storeRefusal(code, {
          ...words,
          notServed: () => {
            const now = store.ofUser(userId);
            const live = now.sites.find((s) => s.projectId === projectId) ?? null;
            const s = stateOf(o.profile, now, { projectId, version: live?.version ?? '' }, live);
            return s === 'shown' || s === 'changed' ? 'unknown' : s;
          },
        });
      }
      deps.featured?.invalidate();
      sendJson(c.res, 200, await adminSitesResponse(deps, store, statfs));
    }

    async function adminUnpin(c: RouteContext): Promise<void> {
      requireAdmin(deps, c);
      const userId = adminUserIdParam(c);
      bodyOf(c, []);
      const store = featuredStore({ needOk: false });
      const projectId = c.params.project ?? '';
      if (!PROJECT_ID_RE.test(projectId)) throw notPublished();
      if (findPin(store.featured().pins, userId, projectId) >= 0) {
        const o = await ownerOf(store, userId, projectId);
        // an unpin takes a work off the apex: it never waits on the audit log
        await auditEndingAccess(deps, c, { event: 'featured-unpin', target: o.target, reason: 'admin' });
        try {
          await store.unpin(userId, projectId, 'admin');
        } catch (e) {
          const code = String((e as { code?: unknown }).code ?? '');
          if (code !== 'featured-unavailable' && code !== 'sites-unavailable') deps.log(`gateway: featured: the store could not unpin ${o.target}: ${(e as Error).message}`);
          // the line above says it was unpinned: a second one says it was not
          await auditFailed(c, { event: 'featured-unpin', target: o.target, reason: `refused ${/^[A-Za-z0-9-]{1,40}$/.test(code) ? code : 'failed'}` });
          throw code === 'featured-unavailable' ? featuredUnavailable() : sitesUnavailable();
        } finally {
          deps.featured?.invalidate();
        }
      }
      sendJson(c.res, 200, await adminSitesResponse(deps, store, statfs));
    }

    // ---- the admin's preview of a card picture ------------------------------------------------------------------------

    async function adminCardPicture(c: RouteContext): Promise<void> {
      requireAdmin(deps, c);
      const userId = adminUserIdParam(c);
      const projectId = c.params.project ?? '';
      const none = () => new HttpError(404, 'this build has no link-preview picture');
      const store = deps.sites;
      if (!store || !deps.cards || !PROJECT_ID_RE.test(projectId)) throw none();
      const site = userSitesOf(store, userId).sites.find((s) => s.projectId === projectId);
      if (!site) throw none();
      const card = await deps.cards.get(site.version).catch(() => null);
      const img = card?.image;
      if (!img || !Number.isSafeInteger(img.size) || img.size < 1 || img.size > CARD_IMAGE_MAX_BYTES) throw none();
      const m = await store.manifest(site.version).catch(() => null);
      let same = false;
      try {
        same = m !== null && m.size(img.index) === img.size && m.etag(img.index) === img.etag;
      } catch {
        same = false;
      }
      if (!same) throw none();
      let bytes: Buffer;
      try {
        const fh = await store.open(site.version, img.index);
        try {
          bytes = Buffer.alloc(img.size);
          let got = 0;
          while (got < img.size) {
            const { bytesRead } = await fh.read(bytes, got, img.size - got, got);
            if (bytesRead === 0) break;
            got += bytesRead;
          }
          if (got !== img.size) throw new Error(`${got} of ${img.size} bytes`);
        } finally {
          await fh.close();
        }
      } catch (e) {
        deps.log(`gateway: featured: the card picture of ${site.version} could not be read: ${(e as Error).message}`);
        throw none();
      }
      c.res.writeHead(200, {
        'content-type': img.mime,
        'content-length': String(bytes.length),
        'cache-control': 'no-store',
        'cross-origin-resource-policy': 'same-origin',
        'content-security-policy': "default-src 'none'; sandbox",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
      });
      c.res.end(c.req.method === 'HEAD' ? undefined : bytes);
    }

    const route = (method: 'GET' | 'POST', path: string, auth: GatewayRoute['auth'], handle: (c: RouteContext) => Promise<void>): GatewayRoute => ({
      method,
      path,
      scope: 'gateway',
      auth,
      body: method === 'GET' ? 'none' : 'json',
      handle,
    });
    return [
      route('POST', '/api/artist', 'user', setArtist),
      route('POST', '/api/admin/users/:id/sites/:project/pin', 'admin', adminPin),
      route('POST', '/api/admin/users/:id/sites/:project/unpin', 'admin', adminUnpin),
      route('GET', '/api/admin/users/:id/sites/:project/card-picture', 'admin', adminCardPicture),
    ];
  };
}

/** The module the gateway registers (both auth kinds; `routeModulesFor`). */
export const featuredRoutes: GatewayModule = featuredRoutesWith();
