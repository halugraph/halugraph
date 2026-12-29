/**
 * Published sites on the publish domain (spec §13.13 Serving, Headers): the host kinds `site` (`<login>.<d>`) and
 * `publish-apex` (`<d>` and `www.<d>`; *(featured)* with `www` and `trailingDot`), next to the public, `www.` and
 * preview hosts of `server.ts`.
 *
 * A site host has no session, no API, no login and no WebSocket (`server.ts` refuses upgrades with 404); it never
 * reads a request's client state headers and never sets one (a test greps this file). Every header is made here;
 * nothing comes from the workspace. Steps, in order (`handle`):
 *
 *   0. `www.` → 302 `<public_url>/` (the path dropped), `no-store`, HSTS with `includeSubDomains`; the apex the same
 *      — *(featured, spec §13.16)* unless `featured` (the featured view) is set: then `featuredHost.ts` answers it,
 *      with this host's answer slots (`createSiteSlots`, one accountant per `createSiteHost`) and buckets;
 *   1. the `site` bucket (1200 requests a minute per client IP, IPv6 by its /64, and per network: `SITE_PREFIX_RULES`)
 *      → 429; at most `MAX_SITE_RESPONSES_PER_CLIENT` answers stream at once per client (an IPv4 address or an IPv6
 *      /64) and `MAX_SITE_RESPONSES_PER_NETWORK` per network (an IPv4 /24, an IPv6 /56 and /48) → 429 `Retry-After: 5`;
 *      at most `MAX_SITE_RESPONSES` in all → 503 `Retry-After: 5` (the apex's answers count in the same slots); a
 *      trailing dot (another origin to a browser) → 301 to the same path and query on the canonical host;
 *   2. GET and HEAD only → else 405 `Allow: GET, HEAD`;
 *   3. `Service-Worker: script` → 403 (no worker can outlive an unpublish or a takedown);
 *   4. the path (`parseSiteTarget`) → 400;
 *   5. the owner, all in memory: the label must pass `publishLoginProblem` (the reserved `doctor` is the doctor's
 *      probe host: exactly `/hlg-cache-probe.js`); the user from the login index (`UserStore.loginIndex`, else a list
 *      kept for 1 s); the ACL decision and no block (`mayPublish`). Every failure is the same 404 page; a login a
 *      damaged profile may hold, an ACL that never loaded valid, or damaged site storage → 503 `Retry-After: 60`;
 *   6. the route (`routeSitePath` over the user's served sites) and the snapshot lookup (`lookupSiteFile`): a folder
 *      without the slash → 301; a miss → the routed project's own `/404.html` (status 404, no ETag, no Accept-Ranges,
 *      no Range), else the gateway's 404 page; `/` without a default → the user index (*(featured)* "Published
 *      projects by <shown name>" with the homepage, `artistOf`);
 *   7. conditionals (`If-Match` → 412, `If-None-Match` → 304), one byte range (206 / 416; HEAD ignores it; `If-Range`
 *      only with the strong ETag);
 *   8. the body's length is taken from the per-IP `site-bytes` bucket (MiB, `cost`) before it is sent → 429; then the
 *      file is opened `O_RDONLY|O_NOFOLLOW` with its size checked against the manifest (else 503, logged as damaged
 *      storage) and streamed from that descriptor, so a switch or a delete never mixes versions. A body that makes no
 *      progress for `SITE_SEND_IDLE_MS` (no chunk read from the file, no drain of the answer: the client stopped
 *      reading) is cut off, so no client holds answer slots for long.
 *
 * Files carry `siteFileHeaders` (nosniff, CORP same-origin, `strict-origin-when-cross-origin`, `no-cache`, the site
 * host's HSTS), the Content-Type of `siteContentType`, a strong content ETag and `Accept-Ranges: bytes`; 200 HTML
 * answers also `CLEAR_SITE_DATA`. Never `X-Robots-Tag` (a published site is public), CORS, `X-Frame-Options`,
 * `Service-Worker-Allowed` or `Last-Modified`. *(featured)* The gateway's own pages here carry `frame-ancestors <A>`
 * (`PageContext.apex`): a work taken down while the Featured page is open shows the 404 page in its frame.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { publishHostOf, publishLoginProblem, siteOriginOf } from '../../shared/cloudNames';
import { artistOf } from '../../shared/featured';
import type { AclSource, Clock, CloudConfig, FeaturedViewSource, PublishConfig, RateLimiter, SiteManifest, SiteStore, UserProfile, UserStore, UserSites } from '../contracts';
import { ipHierarchy } from '../auth/rateLimit';
import { mayPublish } from '../publishAccess';
import { CLEAR_SITE_DATA, publishApexHsts, siteFileHeaders } from './csp';
import { createFeaturedHost, type FeaturedHost } from './featuredHost';
import { featuredApexOrigin } from './featuredPage';
import { sendPage, SITE_PAGE_TEXT, siteErrorPage, siteIndexPage, siteNotFoundPage, type Page, type PageContext } from './pages';
import { ifRangeAllows, lookupSiteFile, parseRange, parseSiteTarget, routeSitePath, servedSites, SITE_404_NAME, siteConditional, siteContentType, type ServedSite } from './siteRouting';
import { siteBrand } from '../siteBrand';
import type { PublicAnswer } from './publicFiles';

/** Site answers streaming at once (spec §13.13 Serving, step 1); more → 503 `Retry-After: 5`. */
export const MAX_SITE_RESPONSES = 128;
/** Site answers streaming at once to one client: an IPv4 address or an IPv6 /64; more → 429 `Retry-After: 5`. */
export const MAX_SITE_RESPONSES_PER_CLIENT = 16;
/** … and to one network: an IPv4 /24, an IPv6 /56 or /48 (each counted on its own); more → 429 `Retry-After: 5`. */
export const MAX_SITE_RESPONSES_PER_NETWORK = 32;
/** A streamed site body that makes no progress this long is cut off (the client stopped reading). */
export const SITE_SEND_IDLE_MS = 30_000;
/** The doctor's probe (spec §13.13 Headers): on `doctor.<publish_domain>`, exactly this path. */
export const SITE_PROBE_PATH = '/hlg-cache-probe.js';
export const SITE_PROBE_BODY = '// halugraph: the doctor\'s cache probe (spec §13.13)\n';
export const SITE_PROBE_ETAG = '"hlg-cache-probe-1"';
/** The reserved label of the probe host. */
export const SITE_PROBE_LABEL = 'doctor';
/** How long a login index built from `UserStore.list()` is kept (a store without `loginIndex`). */
const FALLBACK_INDEX_MS = 1000;
const MiB = 1024 * 1024;

/** *(featured)* `www`: the `www.` host (always the 302); `trailingDot`: the apex's 301 needs it. */
export type SiteHostKind = { kind: 'publish-apex'; www: boolean; trailingDot: boolean } | { kind: 'site'; label: string; trailingDot: boolean };

/**
 * The publish-domain meaning of a Host header (`publishHostOf`), with the preview origins' port rule: the port must be
 * `preview_port` (none when it is null). null: not a publish host (→ 421).
 */
export function siteHostKind(raw: string | undefined, publish: Pick<PublishConfig, 'domain'>, previewPort: number | null): SiteHostKind | null {
  const h = (raw ?? '').trim().toLowerCase();
  if (h === '' || h.startsWith('[')) return null;
  const colon = h.lastIndexOf(':');
  const port = colon >= 0 ? h.slice(colon + 1) : '';
  if (port !== (previewPort ? String(previewPort) : '')) return null;
  const k = publishHostOf(h, publish.domain);
  if (!k) return null;
  if (k.kind === 'user') return { kind: 'site', label: k.label, trailingDot: k.trailingDot };
  return { kind: 'publish-apex', www: k.kind === 'www', trailingDot: (colon >= 0 ? h.slice(0, colon) : h).endsWith('.') };
}

/**
 * The answer slots of the publish domain (spec §13.13 Serving, step 1; §13.16: the apex shares them): answers streaming
 * at once per client (an IPv4 address or an IPv6 /64), per network (an IPv4 /24, an IPv6 /56 and /48) and in all. One
 * accountant per `createSiteHost`, handed to the apex, so every cap stays global.
 */
export interface SiteSlots {
  /** Take a slot for `ip` until `res` closes → `ok`; `client`: its client or network is at its cap (429); `all`: the global cap (503). */
  take(ip: string, res: ServerResponse): 'ok' | 'client' | 'all';
  /** Answers streaming now. */
  active(): number;
}

export function createSiteSlots(o: { max: number; perClient: number; perNetwork: number }): SiteSlots {
  let active = 0;
  /** Answers streaming now per client and per network (`<level> <prefix>`; entries at 0 are dropped). */
  const streaming = new Map<string, number>();
  /** The counting keys of a client address and the most each may have open: the client itself last. */
  const slotsOf = (ip: string): { key: string; max: number }[] => {
    const levels = ipHierarchy(ip);
    return levels.map((p, i) => ({ key: `${p.level} ${p.key.slice(0, 128)}`, max: i === levels.length - 1 ? o.perClient : o.perNetwork }));
  };
  return {
    active: () => active,
    take(ip, res) {
      const slots = slotsOf(ip);
      if (slots.some((s) => (streaming.get(s.key) ?? 0) >= s.max)) return 'client';
      if (active >= o.max) return 'all';
      active++;
      for (const s of slots) streaming.set(s.key, (streaming.get(s.key) ?? 0) + 1);
      let released = false;
      res.once('close', () => {
        if (released) return;
        released = true;
        active--;
        for (const s of slots) {
          const n = (streaming.get(s.key) ?? 1) - 1;
          if (n > 0) streaming.set(s.key, n);
          else streaming.delete(s.key);
        }
      });
      return 'ok';
    },
  };
}

export interface SiteHostOptions {
  /** The resolved configuration (`public_url` and `preview_port` with their real ports); publishing on. */
  config: CloudConfig & { publish: PublishConfig };
  sites: SiteStore;
  users: Pick<UserStore, 'list' | 'loginIndex'>;
  acl: Pick<AclSource, 'decide' | 'lastValid'>;
  rate: RateLimiter;
  clock: Clock;
  log: (line: string) => void;
  /** Default `MAX_SITE_RESPONSES`. */
  maxResponses?: number;
  /** Default `MAX_SITE_RESPONSES_PER_CLIENT`. */
  maxResponsesPerClient?: number;
  /** Default `MAX_SITE_RESPONSES_PER_NETWORK`. */
  maxResponsesPerNetwork?: number;
  /** Default `SITE_SEND_IDLE_MS`. */
  idleMs?: number;
  /** *(featured, spec §13.16)* The featured view: the apex serves the Featured page through featuredHost.ts (absent: its 302). */
  featured?: FeaturedViewSource;
  /** *(brands)* The apex's icons (absent: the halugraph mark's). */
  icons?: ReadonlyMap<string, PublicAnswer>;
}

export interface SiteHost {
  handle(req: IncomingMessage, res: ServerResponse, host: SiteHostKind, ip: string): Promise<void>;
  /** Site answers streaming now. */
  active(): number;
}

type Owner = { kind: 'not-found' } | { kind: 'unavailable' } | { kind: 'ok'; user: UserProfile; sites: UserSites };

export function createSiteHost(o: SiteHostOptions): SiteHost {
  const publish = o.config.publish;
  const publicUrl = o.config.publicUrl;
  // the gateway's pages here may be framed by the Featured page on the apex (spec §13.16 Headers)
  const ctx: PageContext = { publicUrl, brand: siteBrand(o.config), apex: featuredApexOrigin(publicUrl, publish.domain, o.config.previewPort) };
  const idleMs = o.idleMs ?? SITE_SEND_IDLE_MS;
  const slots = createSiteSlots({ max: o.maxResponses ?? MAX_SITE_RESPONSES, perClient: o.maxResponsesPerClient ?? MAX_SITE_RESPONSES_PER_CLIENT, perNetwork: o.maxResponsesPerNetwork ?? MAX_SITE_RESPONSES_PER_NETWORK });
  const apex: FeaturedHost | null = o.featured ? createFeaturedHost({ config: o.config, sites: o.sites, view: o.featured, slots, rate: o.rate, clock: o.clock, log: o.log, idleMs, ...(o.icons ? { icons: o.icons } : {}) }) : null;

  // the login index: the store's own (rebuilt at most once a second), else a listing kept for a second
  let fallback: { at: number; byLogin: Map<string, UserProfile> } | null = null;
  let fallbackBuilding: Promise<Map<string, UserProfile>> | null = null;
  const loginIndex = async (): Promise<{ byLogin: ReadonlyMap<string, UserProfile>; maybeDamaged: ReadonlySet<string> }> => {
    if (typeof o.users.loginIndex === 'function') return o.users.loginIndex();
    if (!fallback || o.clock.now() - fallback.at >= FALLBACK_INDEX_MS) {
      const byLogin = await (fallbackBuilding ??= o.users
        .list()
        .then((list) => new Map(list.map((p) => [p.login, p])))
        .finally(() => (fallbackBuilding = null)));
      fallback = { at: o.clock.now(), byLogin };
    }
    return { byLogin: fallback.byLogin, maybeDamaged: new Set() };
  };

  const head = (req: IncomingMessage) => req.method === 'HEAD';
  const send = (req: IncomingMessage, res: ServerResponse, p: Page) => sendPage(res, p, head(req));
  const notFound = (req: IncomingMessage, res: ServerResponse) => send(req, res, siteNotFoundPage(ctx));
  const unavailable = (req: IncomingMessage, res: ServerResponse) => send(req, res, siteErrorPage(ctx, 503, SITE_PAGE_TEXT.unavailableTitle, SITE_PAGE_TEXT.unavailable, { 'retry-after': '60' }));
  const bare = (res: ServerResponse, status: number, extra: Record<string, string>) => {
    res.writeHead(status, { ...siteFileHeaders(publicUrl), 'cache-control': 'no-store', 'content-length': '0', ...extra });
    res.end();
  };
  const header = (req: IncomingMessage, name: string): string | undefined => {
    const v = req.headers[name];
    return Array.isArray(v) ? v.join(', ') : v;
  };

  async function ownerOf(label: string): Promise<Owner> {
    if (publishLoginProblem(label, publish.domain) !== null) return { kind: 'not-found' };
    if (o.sites.state() !== 'ok' || o.acl.lastValid() === null) return { kind: 'unavailable' };
    const idx = await loginIndex();
    const user = idx.byLogin.get(label);
    if (!user) return idx.maybeDamaged.has(label) ? { kind: 'unavailable' } : { kind: 'not-found' };
    const decision = o.acl.decide({ id: user.id, login: user.login });
    const sites = o.sites.ofUser(user.id);
    if (!mayPublish(o.config, decision, sites.block !== null)) return { kind: 'not-found' };
    return { kind: 'ok', user, sites };
  }

  async function serveFile(req: IncomingMessage, res: ServerResponse, ip: string, site: ServedSite, m: SiteManifest, i: number, name: string, mode: 'file' | 'not-found'): Promise<void> {
    const size = m.size(i);
    const etag = m.etag(i);
    const type = siteContentType(name);
    const headers: Record<string, string> = { ...siteFileHeaders(publicUrl), 'content-type': type };
    let status = mode === 'file' ? 200 : 404;
    let start = 0;
    let end = size - 1;
    if (mode === 'file') {
      headers.etag = etag;
      headers['accept-ranges'] = 'bytes';
      const cond = siteConditional({ ifMatch: header(req, 'if-match'), ifNoneMatch: header(req, 'if-none-match') }, etag);
      if (cond === 'precondition-failed') return bare(res, 412, {});
      if (cond === 'not-modified') {
        res.writeHead(304, { ...siteFileHeaders(publicUrl), etag });
        res.end();
        return;
      }
      if (req.method === 'GET' && ifRangeAllows(header(req, 'if-range'), etag)) {
        const r = parseRange(header(req, 'range'), size);
        if (r.kind === 'unsatisfiable') return bare(res, 416, { 'content-range': `bytes */${size}` });
        if (r.kind === 'range') {
          status = 206;
          start = r.start;
          end = r.end;
          headers['content-range'] = `bytes ${start}-${end}/${size}`;
        }
      }
    }
    const length = size === 0 ? 0 : end - start + 1;
    if (status === 200 && type.startsWith('text/html')) Object.assign(headers, CLEAR_SITE_DATA);
    headers['content-length'] = String(length);
    if (req.method === 'GET' && length > 0) {
      const b = o.rate.take('site-bytes', ip, length / MiB);
      if (!b.ok) return send(req, res, siteErrorPage(ctx, 429, SITE_PAGE_TEXT.tooManyTitle, SITE_PAGE_TEXT.slowDown, { 'retry-after': String(b.retryAfterSec) }));
    }
    let fh;
    try {
      fh = await o.sites.open(site.version, i);
    } catch (e) {
      o.log(`gateway: cloud-sites-damaged: ${site.version} file ${i} cannot be served: ${(e as Error).message}`);
      return unavailable(req, res);
    }
    if (head(req) || length === 0) {
      await fh.close();
      res.writeHead(status, headers);
      res.end();
      return;
    }
    res.writeHead(status, headers);
    const body = fh.createReadStream({ start, end, autoClose: true });
    // no progress (no chunk read from the file, no drain of the answer) for idleMs: the client stopped reading
    const idle = setTimeout(() => res.destroy(), idleMs);
    const progress = () => idle.refresh();
    body.on('data', progress);
    res.on('drain', progress);
    try {
      await pipeline(body, res);
    } catch {
      res.destroy();
    } finally {
      clearTimeout(idle);
      res.off('drain', progress);
    }
  }

  async function serveSite(req: IncomingMessage, res: ServerResponse, ip: string, label: string): Promise<void> {
    // 2. methods
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, siteErrorPage(ctx, 405, SITE_PAGE_TEXT.notAllowedTitle, SITE_PAGE_TEXT.methods, { allow: 'GET, HEAD' }));
    // 3. no service workers: an unpublish or a takedown must not be outlived in visitors' browsers
    if ((header(req, 'service-worker') ?? '').trim().toLowerCase() === 'script') return send(req, res, siteErrorPage(ctx, 403, SITE_PAGE_TEXT.notAllowedTitle, SITE_PAGE_TEXT.noWorkers));
    // 4. the path
    const t = parseSiteTarget(req.url ?? '');
    if (!t.ok) return send(req, res, siteErrorPage(ctx, 400, SITE_PAGE_TEXT.badRequestTitle, SITE_PAGE_TEXT.badPath));
    // 5. the owner (the probe host first: it is no user)
    if (label === SITE_PROBE_LABEL) return probe(req, res, t.segments, t.trailingSlash);
    const owner = await ownerOf(label);
    if (owner.kind === 'not-found') return notFound(req, res);
    if (owner.kind === 'unavailable') return unavailable(req, res);
    const served = servedSites(owner.user, owner.sites);
    if (served.bySlug.size === 0) return notFound(req, res);
    // 6. route and look up
    const route = routeSitePath(t, { slugs: new Set(served.bySlug.keys()), defaultSlug: served.defaultSlug });
    switch (route.kind) {
      case 'redirect':
        return bare(res, 301, { location: route.location });
      case 'index':
        return send(req, res, siteIndexPage(ctx, owner.user.login, [...served.bySlug.keys()], artistOf(owner.user)));
      case 'not-found':
        return notFound(req, res);
      default:
        break;
    }
    const site = route.kind === 'project' ? served.bySlug.get(route.slug)! : served.defaultSite!;
    let m: SiteManifest | null;
    try {
      m = await o.sites.manifest(site.version);
    } catch {
      return unavailable(req, res);
    }
    if (!m) {
      o.log(`gateway: cloud-sites-damaged: the index names ${site.version}, which has no manifest`);
      return unavailable(req, res);
    }
    const look = lookupSiteFile(m, route.rest, route.trailingSlash);
    if (look.kind === 'folder-redirect') return bare(res, 301, { location: `${t.path}/${t.query}` });
    if (look.kind === 'file') return serveFile(req, res, ip, site, m, look.index, look.path, 'file');
    const own404 = m.lookup(SITE_404_NAME);
    if (own404 >= 0) return serveFile(req, res, ip, site, m, own404, SITE_404_NAME, 'not-found');
    return notFound(req, res);
  }

  function probe(req: IncomingMessage, res: ServerResponse, segments: readonly string[], trailingSlash: boolean): void {
    if (!(segments.length === 1 && `/${segments[0]}` === SITE_PROBE_PATH && !trailingSlash)) return notFound(req, res);
    const body = Buffer.from(SITE_PROBE_BODY, 'utf8');
    const headers = { ...siteFileHeaders(publicUrl), 'content-type': 'text/javascript; charset=utf-8', etag: SITE_PROBE_ETAG };
    if (siteConditional({ ifNoneMatch: header(req, 'if-none-match') }, SITE_PROBE_ETAG) === 'not-modified') {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': String(body.length) });
    res.end(head(req) ? undefined : body);
  }

  return {
    active: () => slots.active(),
    async handle(req, res, host, ip) {
      // 0. www. (and the apex without a featured view): to the public site; the apex with one: the Featured page
      if (host.kind === 'publish-apex') {
        if (apex && !host.www) return apex.handle(req, res, host, ip);
        res.writeHead(302, { location: `${publicUrl.replace(/\/+$/, '')}/`, 'cache-control': 'no-store', 'content-length': '0', 'x-content-type-options': 'nosniff', ...publishApexHsts(publicUrl) });
        res.end();
        return;
      }
      // 1. the rate and the answer cap
      const r = o.rate.take('site', ip);
      if (!r.ok) return send(req, res, siteErrorPage(ctx, 429, SITE_PAGE_TEXT.tooManyTitle, SITE_PAGE_TEXT.slowDown, { 'retry-after': String(r.retryAfterSec) }));
      const slot = slots.take(ip, res);
      if (slot === 'client') return send(req, res, siteErrorPage(ctx, 429, SITE_PAGE_TEXT.tooManyTitle, SITE_PAGE_TEXT.streaming, { 'retry-after': '5' }));
      if (slot === 'all') return send(req, res, siteErrorPage(ctx, 503, SITE_PAGE_TEXT.busyTitle, SITE_PAGE_TEXT.busy, { 'retry-after': '5' }));
      if (host.trailingDot) {
        const raw = req.url ?? '/';
        const target = raw.startsWith('/') && !/[^\x21-\x7e]/.test(raw) ? raw : '/';
        return bare(res, 301, { location: `${siteOriginOf(publicUrl, publish.domain, o.config.previewPort, host.label)}${target}` });
      }
      return serveSite(req, res, ip, host.label);
    },
  };
}
