/**
 * *(featured, spec §13.16 Serving the apex)* The publish domain's apex, `<d>`, while a featured view is configured
 * (`SiteHostOptions.featured`): `siteHost.ts` hands it every apex request but `www.`'s (which keeps its 302), with its
 * own answer slots (`SiteSlots`: one accountant, so the per-client, per-network and global caps stay global) and buckets.
 *
 *   0. Before the rate limit: a trailing dot → 301 to the same path and query on `<A>`; while the view is known and
 *      shows no work — no pins, all hidden for known reasons, `publishing.max_featured: 0`, a damaged `featured.json` —
 *      → 302 `<P>/` for every path and method, `no-store` (as before Featured works).
 *   1. The site hosts' steps 1–4: the `site` bucket (429), the answer slots (429 / 503 `Retry-After: 5`), GET and HEAD
 *      only (405), no service workers (403), the path rules (`parseSiteTarget`, 400).
 *   2. Can't tell — the view `unknown` while `featured.json` holds pins, no work shown and one pin `unknown`, or the
 *      view failing — → the site hosts' 503 page, `Retry-After: 60`, `no-store`: an outage is not hidden behind a
 *      redirect.
 *   3. By path: `/` (any query) → the Featured page (`featuredPage`, memoised on `view.key`; If-None-Match compared
 *      weakly → 304 with ETag and Cache-Control; HEAD the same headers); `/_/featured/<32 hex>.<png|jpg|webp>` → a
 *      picture the view answers (`FeaturedView.picture`: shown now or within 5 minutes), its type from the extension and
 *      equal to the card's, its bytes the snapshot's own (`sites.open`, `O_NOFOLLOW`, the size checked against the
 *      manifest, else 503 logged as damaged storage; its 304 keeps `CDN-Cache-Control: no-store`), else the site 404
 *      page; `/robots.txt`, `/sitemap.xml`; the icons (`FEATURED_ICON_ANSWERS`, the public host's); any other path
 *      under `/_/` → the site 404 page; anything else → 302 `<A>/`, `no-store`.
 *
 * Bodies take from the `site-bytes` bucket before they are sent (not for HEAD or a 304) and are cut off after
 * `idleMs` without progress, so no client holds a slot for long. Error pages are the site hosts' (`siteErrorPage`)
 * with the apex's HSTS (`includeSubDomains`), never framed. Like `siteHost.ts`, this host reads no client state
 * header of a request and sets none (a test greps this file), and accepts no WebSocket (`server.ts`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { featuredMax } from '../../shared/featured';
import type { Clock, CloudConfig, FeaturedView, FeaturedViewSource, PublishConfig, RateLimiter, SiteStore } from '../contracts';
import { featuredImageHeaders, publishApexHsts } from './csp';
import { featuredApexOrigin, featuredPage, featuredRobotsTxt, featuredSitemapXml, type FeaturedPageContext } from './featuredPage';
import { SITE_PAGE_TEXT, siteErrorPage, siteNotFoundPage, type Page, type PageContext } from './pages';
import { FEATURED_ICON_ANSWERS, type PublicAnswer } from './publicFiles';
import { NOINDEX } from './site';
import type { SiteSlots } from './siteHost';
import { parseSiteTarget, siteConditional } from './siteRouting';
import { siteBrand } from '../siteBrand';

const MiB = 1024 * 1024;
/** `/_/featured/<32 hex>.<ext>`: the picture's name (group 1) and its extension (group 2). */
const PICTURE_PATH = /^\/_\/featured\/([0-9a-f]{32}\.(png|jpg|webp))$/;
const PICTURE_TYPE = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const;

export interface FeaturedHostOptions {
  /** The resolved configuration (`public_url`, `preview_port`); publishing on. */
  config: CloudConfig & { publish: PublishConfig };
  sites: Pick<SiteStore, 'open'>;
  view: FeaturedViewSource;
  /** `siteHost.ts`'s answer slots (shared with the site hosts). */
  slots: SiteSlots;
  rate: RateLimiter;
  clock: Clock;
  log: (line: string) => void;
  /** A body without progress this long is cut off (`SITE_SEND_IDLE_MS`). */
  idleMs: number;
  /** *(brands)* The icons (absent: the halugraph mark's). */
  icons?: ReadonlyMap<string, PublicAnswer>;
}

export interface FeaturedHost {
  handle(req: IncomingMessage, res: ServerResponse, host: { trailingDot: boolean }, ip: string): Promise<void>;
}

/** What the apex does with a view (step 0 / 2): the page, the 302, or the 503. */
export function featuredApexState(view: FeaturedView | null, publish: PublishConfig): 'live' | 'redirect' | 'unavailable' {
  if (featuredMax(publish) === 0) return 'redirect';
  if (view === null) return 'unavailable';
  if (view.state === 'damaged') return 'redirect';
  if (view.state === 'unknown') return view.pins > 0 ? 'unavailable' : 'redirect';
  if (view.items.length > 0) return 'live';
  return view.hidden.some((h) => h.state === 'unknown') ? 'unavailable' : 'redirect';
}

export function createFeaturedHost(o: FeaturedHostOptions): FeaturedHost {
  const publicUrl = o.config.publicUrl;
  const P = publicUrl.replace(/\/+$/, '');
  const apex = featuredApexOrigin(publicUrl, o.config.publish.domain, o.config.previewPort);
  const brand = siteBrand(o.config);
  const pageCtx: FeaturedPageContext = { publicUrl, domain: o.config.publish.domain.trim().toLowerCase().replace(/\.$/, ''), apex, brand };
  // the apex's own pages are never framed (no `apex` here) and carry the apex's HSTS
  const ctx: PageContext = { publicUrl, brand };
  const hsts = publishApexHsts(publicUrl);
  let memo: { key: string; page: Page; sitemap: Buffer } | null = null;

  const header = (req: IncomingMessage, name: string): string | undefined => {
    const v = req.headers[name];
    return Array.isArray(v) ? v.join(', ') : v;
  };
  const head = (req: IncomingMessage) => req.method === 'HEAD';
  const send = (req: IncomingMessage, res: ServerResponse, p: Page) => {
    if (res.headersSent) return void res.destroy();
    const body = Buffer.from(p.body, 'utf8');
    res.writeHead(p.status, { ...p.headers, ...hsts, 'content-length': String(body.length) });
    res.end(head(req) ? undefined : body);
  };
  const error = (req: IncomingMessage, res: ServerResponse, status: 400 | 403 | 405 | 429 | 503, title: string, message: string, extra: Record<string, string> = {}) =>
    send(req, res, siteErrorPage(ctx, status, title, message, extra));
  const notFound = (req: IncomingMessage, res: ServerResponse) => send(req, res, siteNotFoundPage(ctx));
  const bare = (res: ServerResponse, status: number, location: string) => {
    res.writeHead(status, { location, 'cache-control': 'no-store', 'content-length': '0', 'x-content-type-options': 'nosniff', ...hsts });
    res.end();
  };

  /** Write a whole body; one that makes no progress for `idleMs` (the client stopped reading) is cut off. */
  function sendBody(res: ServerResponse, status: number, headers: Record<string, string>, body: Buffer | undefined): void {
    res.writeHead(status, headers);
    if (body === undefined || body.length === 0) return void res.end();
    const idle = setTimeout(() => res.destroy(), o.idleMs);
    const progress = () => idle.refresh();
    res.on('drain', progress);
    res.once('close', () => clearTimeout(idle));
    res.end(body, () => clearTimeout(idle));
  }

  /** The body's MiB from the `site-bytes` bucket (before it is sent; not for HEAD); false when refused (429 sent). */
  function bytesOk(req: IncomingMessage, res: ServerResponse, ip: string, length: number): boolean {
    if (req.method !== 'GET' || length === 0) return true;
    const b = o.rate.take('site-bytes', ip, length / MiB);
    if (b.ok) return true;
    error(req, res, 429, SITE_PAGE_TEXT.tooManyTitle, SITE_PAGE_TEXT.slowDown, { 'retry-after': String(b.retryAfterSec) });
    return false;
  }

  function memoFor(view: FeaturedView): { page: Page; sitemap: Buffer } {
    if (!memo || memo.key !== view.key) memo = { key: view.key, page: featuredPage(view, pageCtx), sitemap: Buffer.from(featuredSitemapXml(apex, view.items), 'utf8') };
    return memo;
  }

  function servePage(req: IncomingMessage, res: ServerResponse, ip: string, view: FeaturedView): void {
    const { page } = memoFor(view);
    const etag = page.headers.etag;
    if (siteConditional({ ifNoneMatch: header(req, 'if-none-match') }, etag) === 'not-modified') {
      res.writeHead(304, { etag, 'cache-control': page.headers['cache-control'], ...hsts });
      return void res.end();
    }
    const body = Buffer.from(page.body, 'utf8');
    if (!bytesOk(req, res, ip, body.length)) return;
    sendBody(res, 200, { ...page.headers, 'content-length': String(body.length) }, head(req) ? undefined : body);
  }

  function serveText(req: IncomingMessage, res: ServerResponse, ip: string, type: string, body: Buffer): void {
    if (!bytesOk(req, res, ip, body.length)) return;
    const headers = { 'content-type': type, 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin', 'x-robots-tag': NOINDEX, ...hsts };
    sendBody(res, 200, { ...headers, 'content-length': String(body.length) }, head(req) ? undefined : body);
  }

  async function servePicture(req: IncomingMessage, res: ServerResponse, ip: string, view: FeaturedView, name: string, ext: keyof typeof PICTURE_TYPE): Promise<void> {
    const pic = view.picture(name);
    // the view names the content; its type must be the extension's, its ETag the name's
    if (!pic || pic.mime !== PICTURE_TYPE[ext] || pic.etag !== `"${name.slice(0, 32)}"`) return notFound(req, res);
    const headers: Record<string, string> = { ...featuredImageHeaders(publicUrl, ext), etag: pic.etag };
    if (siteConditional({ ifNoneMatch: header(req, 'if-none-match') }, pic.etag) === 'not-modified') {
      res.writeHead(304, { etag: pic.etag, 'cache-control': headers['cache-control'], 'cdn-cache-control': headers['cdn-cache-control'], ...hsts });
      return void res.end();
    }
    if (!bytesOk(req, res, ip, pic.size)) return;
    let fh;
    try {
      fh = await o.sites.open(pic.version, pic.index);
      const size = (await fh.stat()).size;
      if (size !== pic.size) throw new Error(`its size is ${size}, the card's ${pic.size}`);
    } catch (e) {
      await fh?.close().catch(() => undefined);
      o.log(`gateway: cloud-sites-damaged: ${pic.version} file ${pic.index} cannot be served as a featured picture: ${(e as Error).message}`);
      return error(req, res, 503, SITE_PAGE_TEXT.unavailableTitle, SITE_PAGE_TEXT.unavailable, { 'retry-after': '60' });
    }
    headers['content-length'] = String(pic.size);
    if (head(req) || pic.size === 0) {
      await fh.close();
      res.writeHead(200, headers);
      return void res.end();
    }
    res.writeHead(200, headers);
    const body = fh.createReadStream({ start: 0, end: pic.size - 1, autoClose: true });
    // no progress (no chunk read from the file, no drain of the answer) for idleMs: the client stopped reading
    const idle = setTimeout(() => res.destroy(), o.idleMs);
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

  return {
    async handle(req, res, host, ip) {
      // 0. a trailing dot: another origin to a browser
      if (host.trailingDot) {
        const raw = req.url ?? '/';
        return bare(res, 301, `${apex}${raw.startsWith('/') && !/[^\x21-\x7e]/.test(raw) ? raw : '/'}`);
      }
      let view: FeaturedView | null = null;
      try {
        view = await o.view.current();
      } catch (e) {
        o.log(`gateway: the featured view failed: ${(e as Error)?.message ?? String(e)}`);
      }
      const state = featuredApexState(view, o.config.publish);
      // 0. nothing shown, for known reasons: to the public site, as before Featured works
      if (state === 'redirect') return bare(res, 302, `${P}/`);
      // 1. the site hosts' steps 1–4
      const r = o.rate.take('site', ip);
      if (!r.ok) return error(req, res, 429, SITE_PAGE_TEXT.tooManyTitle, SITE_PAGE_TEXT.slowDown, { 'retry-after': String(r.retryAfterSec) });
      const slot = o.slots.take(ip, res);
      if (slot === 'client') return error(req, res, 429, SITE_PAGE_TEXT.tooManyTitle, SITE_PAGE_TEXT.streaming, { 'retry-after': '5' });
      if (slot === 'all') return error(req, res, 503, SITE_PAGE_TEXT.busyTitle, SITE_PAGE_TEXT.busy, { 'retry-after': '5' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return error(req, res, 405, SITE_PAGE_TEXT.notAllowedTitle, SITE_PAGE_TEXT.methods, { allow: 'GET, HEAD' });
      if ((header(req, 'service-worker') ?? '').trim().toLowerCase() === 'script') return error(req, res, 403, SITE_PAGE_TEXT.notAllowedTitle, SITE_PAGE_TEXT.noWorkers);
      const t = parseSiteTarget(req.url ?? '');
      if (!t.ok) return error(req, res, 400, SITE_PAGE_TEXT.badRequestTitle, SITE_PAGE_TEXT.badPath);
      // 2. can't tell
      if (state === 'unavailable' || view === null) return error(req, res, 503, SITE_PAGE_TEXT.unavailableTitle, SITE_PAGE_TEXT.unavailable, { 'retry-after': '60' });
      // 3. by path
      if (t.path === '/') return servePage(req, res, ip, view);
      const pic = PICTURE_PATH.exec(t.path);
      if (pic) return servePicture(req, res, ip, view, pic[1], pic[2] as keyof typeof PICTURE_TYPE);
      if (t.path.startsWith('/_/')) return notFound(req, res);
      if (t.path === '/robots.txt') return serveText(req, res, ip, 'text/plain; charset=utf-8', Buffer.from(featuredRobotsTxt(apex), 'utf8'));
      if (t.path === '/sitemap.xml') return serveText(req, res, ip, 'application/xml; charset=utf-8', memoFor(view).sitemap);
      const icon = (o.icons ?? FEATURED_ICON_ANSWERS).get(t.path);
      if (icon) {
        if (!bytesOk(req, res, ip, icon.body.length)) return;
        return sendBody(res, 200, { ...icon.headers, ...hsts, 'content-length': String(icon.body.length) }, head(req) ? undefined : icon.body);
      }
      return bare(res, 302, `${apex}/`);
    },
  };
}
