/**
 * Spec §13.16 Serving the apex: `featuredHost.ts` behind `createSiteHost({ featured })` — a real temp site store, fake
 * featured views (the contract's `FeaturedView`, built from e2e/featuredDemo.ts's fixtures and pointed at real
 * snapshot files). Step 0 (www., the trailing dot, the 302 while nothing is shown), the 503 while the gateway can't
 * tell, the page (exact headers, ETag / 304, HEAD, the memo on `view.key`), the pictures (the snapshot's bytes, the
 * type by extension, retention through `view.picture`, a size mismatch), robots / sitemap / icons only while live,
 * other paths, the shared answer slots, methods and service workers, and never a cookie.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { FIXTURE_WORKS, fixtureItem } from '../../../e2e/featuredDemo';
import type { FeaturedPicture, FeaturedView, FeaturedViewSource, ProjectRecord, PublishConfig, RateBucket } from '../contracts';
import { fakeAcl, manualClock, memoryUserStore, profile } from '../testing/serviceFakes';
import { featuredPageCsp, FEATURED_PERMISSIONS_POLICY } from './csp';
import { FEATURED_SCRIPT_HASH, featuredPage, featuredRobotsTxt, featuredSitemapXml } from './featuredPage';
import { SITE_PAGE_TEXT } from './pages';
import { FEATURED_ICON_ANSWERS } from './publicFiles';
import { cloudConfig, ogPng } from './serverTestKit';
import { createSiteHost, siteHostKind, type SiteHost } from './siteHost';
import { openSiteStore, type LocalSiteStore } from './sites';

const WIN = process.platform === 'win32';
const DOMAIN = 'hlgpub.test';
const APEX = 'https://hlgpub.test';
const P_URL = 'https://halugraph.test';
const MiB = 1024 * 1024;
const PUBLISH: PublishConfig = { domain: DOMAIN, access: 'everyone', maxSites: 10, maxSiteBytes: 100 * MiB, maxSiteFiles: 5000 };
const PID = { synth: 'aaaaaaaaaaaa', drums: 'bbbbbbbbbbbb' };
const proj = (id: string, slug: string): ProjectRecord => ({ id, slug, previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' });
const PNG = ogPng(1200, 630, 3);

interface Got {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  text: string;
}

describe.skipIf(WIN)('the apex (spec §13.16 Serving the apex) — cloud mode is Linux-only (spec §13)', () => {
  let dataDir: string;
  let sites: LocalSiteStore;
  let server: http.Server;
  let port: number;
  let host: SiteHost;
  const rateCalls: [RateBucket, string, number | undefined][] = [];
  const rateRefuse = new Set<RateBucket>();
  const logs: string[] = [];
  let publish: PublishConfig = PUBLISH;
  let view: FeaturedView | (() => FeaturedView) | 'throw';
  let currentCalls = 0;
  /** The bob item pointed at the real snapshot: its picture (`og-image.png`) and a 16 MiB file as a second picture. */
  let live: { view: (o?: { key?: string; extra?: number }) => FeaturedView; pictureName: string; pic: FeaturedPicture; bigName: string };
  const source: FeaturedViewSource = {
    current: async () => {
      currentCalls++;
      if (view === 'throw') throw new Error('boom');
      return typeof view === 'function' ? view() : view;
    },
    invalidate: () => undefined,
  };
  const config = () => cloudConfig('/nonexistent', { publicUrl: P_URL, publish });
  const none = (o: Partial<FeaturedView> = {}): FeaturedView => ({ state: 'ok', key: 'none', items: [], hidden: [], pins: 0, picture: () => null, ...o });

  function makeHost(over: Partial<Parameters<typeof createSiteHost>[0]> = {}): SiteHost {
    return createSiteHost({
      config: config() as Parameters<typeof createSiteHost>[0]['config'],
      sites,
      users: memoryUserStore([profile(1, 'bob', 1, [proj(PID.synth, 'synth'), proj(PID.drums, 'drums')])]),
      acl: fakeAcl(config()),
      clock: { now: () => Date.now() },
      log: (l) => logs.push(l),
      rate: {
        take: (bucket, key, cost) => {
          rateCalls.push([bucket, key, cost]);
          return rateRefuse.has(bucket) ? { ok: false, retryAfterSec: 7 } : { ok: true };
        },
      },
      featured: source,
      ...over,
    });
  }

  beforeAll(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg featured host ü-'));
    sites = await openSiteStore({ dataDir, clock: manualClock(Date.now()), refreshMs: 0, log: (l) => logs.push(l) });
    const st = await sites.stage(1, PID.synth);
    const files: Record<string, Buffer> = { 'index.html': Buffer.from('<p>synth</p>'), 'og-image.png': PNG, 'big.bin': Buffer.alloc(16 * MiB, 7) };
    for (const [p, b] of Object.entries(files)) {
      await st.add(p, b.length, (async function* () {
        yield b;
      })());
    }
    await st.seal({ slug: 'synth', compile: '20261001-120000', skipped: 0 });
    const site = await st.commit({ epoch: sites.ofUser(1).epoch, makeDefault: false, stillValid: async () => true });
    const m = (await sites.manifest(site.version))!;
    const i = m.lookup('og-image.png');
    const big = m.lookup('big.bin');
    const hex = m.etag(i).slice(1, 33);
    const bigHex = m.etag(big).slice(1, 33);
    const pic: FeaturedPicture = { version: site.version, index: i, size: m.size(i), etag: m.etag(i), mime: 'image/png' };
    const bigPic: FeaturedPicture = { version: site.version, index: big, size: m.size(big), etag: m.etag(big), mime: 'image/png' };
    const site2 = { publicUrl: P_URL, domain: DOMAIN, port: null };
    live = {
      pictureName: `${hex}.png`,
      pic,
      bigName: `${bigHex}.png`,
      view: (o = {}) => {
        const it = fixtureItem({ ...FIXTURE_WORKS[0], login: 'bob', slug: 'synth', projectId: PID.synth, picture: { width: 1200, height: 630 } }, 1, site2);
        it.site = site;
        it.card.image = { path: 'og-image.png', index: i, etag: m.etag(i), mime: 'image/png', width: 1200, height: 630, size: m.size(i) };
        it.picture = `/_/featured/${hex}.png`;
        const extra = Array.from({ length: o.extra ?? 1 }, (_, k) => fixtureItem(FIXTURE_WORKS[k + 1], k + 2, site2));
        const items = [it, ...extra];
        const pictures = new Map([
          [`${hex}.png`, pic],
          [`${bigHex}.png`, bigPic],
        ]);
        return { state: 'ok', key: o.key ?? 'k1', items, hidden: [], pins: items.length, picture: (name) => pictures.get(name) ?? null };
      },
    };
    server = http.createServer((req, res) => {
      const kind = siteHostKind(req.headers.host, publish, null);
      if (!kind) {
        res.writeHead(421).end();
        return;
      }
      const ip = typeof req.headers['x-test-ip'] === 'string' ? req.headers['x-test-ip'] : '203.0.113.9';
      host.handle(req, res, kind, ip).catch(() => res.destroy());
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await sites.close();
    await fsp.rm(dataDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    publish = PUBLISH;
    rateCalls.length = 0;
    rateRefuse.clear();
    logs.length = 0;
    currentCalls = 0;
    view = live.view();
    host = makeHost();
  });

  function get(target: string, o: { host?: string; method?: string; headers?: Record<string, string> } = {}): Promise<Got> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: target, headers: { host: o.host ?? DOMAIN, ...o.headers }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          resolve({ status: res.statusCode!, headers: res.headers, body, text: body.toString('utf8') });
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  /** The headers no apex answer ever carries. */
  function expectNever(r: Got): void {
    for (const h of ['set-cookie', 'x-robots-tag', 'access-control-allow-origin', 'cross-origin-embedder-policy', 'service-worker-allowed', 'last-modified']) expect(r.headers[h], h).toBeUndefined();
  }
  const ctx = { publicUrl: P_URL, domain: DOMAIN, apex: APEX };

  describe('step 0: before the rate limit', () => {
    it.each([
      ['no pins', () => none()],
      ['all hidden for known reasons', () => none({ pins: 3, hidden: [{ position: 1, pin: live.view().items[0].pin, state: 'changed' }, { position: 2, pin: live.view().items[1].pin, state: 'access' }, { position: 3, pin: live.view().items[1].pin, state: 'over-limit' }] })],
      ['a damaged featured.json', () => none({ state: 'damaged', pins: 0 })],
      ['a damaged featured.json, whatever else the view says', () => ({ ...live.view(), state: 'damaged' as const })],
      ['the view unknown but no pins', () => none({ state: 'unknown', pins: 0 })],
    ])('%s → 302 <P>/ on every path and method, no site token taken', async (_, v) => {
      view = v();
      for (const [target, method] of [['/', 'GET'], ['/_/featured/x.png', 'GET'], ['/robots.txt', 'HEAD'], ['/anything?q=1', 'POST']]) {
        const r = await get(target, { method });
        expect([r.status, r.headers.location, r.headers['cache-control']], target).toEqual([302, `${P_URL}/`, 'no-store']);
        expect(r.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
        expectNever(r);
      }
      expect(rateCalls).toEqual([]);
    });

    it('publishing.max_featured: 0 → 302 even while the view lists works', async () => {
      publish = { ...PUBLISH, maxFeatured: 0 };
      host = makeHost();
      const r = await get('/');
      expect([r.status, r.headers.location]).toEqual([302, `${P_URL}/`]);
      expect(rateCalls).toEqual([]);
    });

    it('www. (with or without a trailing dot) → 302 <P>/ always, without asking the view', async () => {
      for (const h of [`www.${DOMAIN}`, `www.${DOMAIN}.`]) {
        const r = await get('/x?y=1', { host: h });
        expect([r.status, r.headers.location, r.headers['cache-control']]).toEqual([302, `${P_URL}/`, 'no-store']);
      }
      expect(currentCalls).toBe(0);
      expect(rateCalls).toEqual([]);
    });

    it('the apex with a trailing dot → 301 to the same path and query on <A>', async () => {
      const r = await get('/_/featured/x.png?a=1&b=2', { host: `${DOMAIN}.` });
      expect([r.status, r.headers.location, r.headers['cache-control']]).toEqual([301, `${APEX}/_/featured/x.png?a=1&b=2`, 'no-store']);
      expect(r.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
      expectNever(r);
    });
  });

  describe('step 2: when the gateway can\'t tell', () => {
    it.each([
      ['the view unknown with pins', () => none({ state: 'unknown', pins: 2 })],
      ['none shown, one unknown', () => none({ pins: 2, hidden: [{ position: 1, pin: live.view().items[0].pin, state: 'changed' }, { position: 2, pin: live.view().items[1].pin, state: 'unknown' }] })],
      ['the view source failing', () => 'throw' as const],
    ])('%s → the site 503 page, Retry-After: 60, no-store — after the bucket', async (_, v) => {
      view = v();
      for (const target of ['/', '/robots.txt', '/elsewhere']) {
        const r = await get(target);
        expect([r.status, r.headers['retry-after'], r.headers['cache-control']], target).toEqual([503, '60', 'no-store']);
        expect(r.text).toContain(SITE_PAGE_TEXT.unavailable);
        expect(r.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
        expectNever(r);
      }
      expect(rateCalls.map((c) => c[0])).toEqual(['site', 'site', 'site']);
    });
  });

  describe('the page', () => {
    it('/ → 200 with exactly the specified headers; the body is featuredPage(view)', async () => {
      const v = live.view({ extra: 3 });
      view = v;
      const r = await get('/');
      expect(r.status).toBe(200);
      const page = featuredPage(v, ctx);
      expect(r.text).toBe(page.body);
      const { date, connection, 'keep-alive': _ka, 'transfer-encoding': _te, ...headers } = r.headers;
      void date;
      void connection;
      expect(headers).toEqual({
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(Buffer.byteLength(page.body)),
        'content-security-policy': featuredPageCsp(v.items.map((i) => i.origin), FEATURED_SCRIPT_HASH),
        'cache-control': 'no-cache',
        etag: page.headers.etag,
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'cross-origin-resource-policy': 'same-origin',
        'cross-origin-opener-policy': 'same-origin',
        'origin-agent-cluster': '?1',
        'clear-site-data': '"cookies"',
        'permissions-policy': FEATURED_PERMISSIONS_POLICY,
        'referrer-policy': 'strict-origin-when-cross-origin',
        'strict-transport-security': 'max-age=31536000; includeSubDomains',
      });
      const frames = /frame-src ([^;]*)/.exec(r.headers['content-security-policy'] as string)![1].split(' ');
      expect(frames).toEqual([...new Set(v.items.map((i) => i.origin))]);
      expect(frames[0]).toBe(`https://bob.${DOMAIN}`);
      expectNever(r);
      // any query is the page
      expect((await get('/?utm_source=x&a=%20')).text).toBe(page.body);
    });

    it('the body takes from site-bytes (not for HEAD or a 304); HEAD has the same headers and no body', async () => {
      const r = await get('/');
      expect(rateCalls).toEqual([
        ['site', '203.0.113.9', undefined],
        ['site-bytes', '203.0.113.9', r.body.length / MiB],
      ]);
      rateCalls.length = 0;
      const h = await get('/', { method: 'HEAD' });
      expect([h.status, h.body.length, h.headers['content-length'], h.headers.etag]).toEqual([200, 0, r.headers['content-length'], r.headers.etag]);
      expect(rateCalls.map((c) => c[0])).toEqual(['site']);
      rateRefuse.add('site-bytes');
      const b = await get('/');
      expect([b.status, b.headers['retry-after']]).toEqual([429, '7']);
    });

    it('If-None-Match, strong or weak (Cloudflare weakens it) → 304 with ETag and Cache-Control', async () => {
      const etag = (await get('/')).headers.etag!;
      for (const inm of [etag, `W/${etag}`, `"x", ${etag}`, '*']) {
        const r = await get('/', { headers: { 'if-none-match': inm } });
        expect([r.status, r.headers.etag, r.headers['cache-control'], r.body.length], inm).toEqual([304, etag, 'no-cache', 0]);
        expect(r.headers['clear-site-data']).toBeUndefined();
      }
      expect((await get('/', { headers: { 'if-none-match': '"other"' } })).status).toBe(200);
    });

    it('rebuilt only when view.key changes', async () => {
      let n = 0;
      const a = live.view({ key: 'same', extra: 1 });
      const b = live.view({ key: 'same', extra: 4 });
      view = () => (n++ === 0 ? a : b);
      const first = await get('/');
      const second = await get('/');
      expect(second.text).toBe(first.text);
      view = live.view({ key: 'other', extra: 4 });
      const third = await get('/');
      expect(third.text).not.toBe(first.text);
      expect(third.text).toBe(featuredPage(live.view({ extra: 4 }), ctx).body);
      expect(third.headers.etag).not.toBe(first.headers.etag);
    });

    it('development: http, the preview port in <A> and in every origin; no HSTS', async () => {
      const dev = cloudConfig('/nonexistent', { publicUrl: 'http://hlg.localhost:4321', previewPort: 4321, publish: { ...PUBLISH, domain: 'hlgpub.localhost' } });
      const site2 = { publicUrl: 'http://hlg.localhost:4321', domain: 'hlgpub.localhost', port: 4321 };
      const items = [fixtureItem(FIXTURE_WORKS[0], 1, site2), fixtureItem(FIXTURE_WORKS[1], 2, site2)];
      const v: FeaturedView = { state: 'ok', key: 'dev', items, hidden: [], pins: 2, picture: () => null };
      const devHost = createSiteHost({ config: dev as Parameters<typeof createSiteHost>[0]['config'], sites, users: memoryUserStore([]), acl: fakeAcl(dev), clock: { now: () => Date.now() }, log: () => undefined, rate: { take: () => ({ ok: true }) }, featured: { current: async () => v, invalidate: () => undefined } });
      const devServer = http.createServer((req, res) => {
        const kind = siteHostKind(req.headers.host, dev.publish!, 4321);
        if (!kind) return void res.writeHead(421).end();
        devHost.handle(req, res, kind, '203.0.113.9').catch(() => res.destroy());
      });
      await new Promise<void>((r) => devServer.listen(0, '127.0.0.1', () => r()));
      try {
        const devPort = (devServer.address() as AddressInfo).port;
        const r = await new Promise<Got>((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port: devPort, path: '/', headers: { host: 'hlgpub.localhost:4321' }, agent: false }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks), text: Buffer.concat(chunks).toString('utf8') }));
          });
          req.on('error', reject);
          req.end();
        });
        expect(r.status).toBe(200);
        expect(/frame-src ([^;]*)/.exec(r.headers['content-security-policy'] as string)![1]).toBe(`http://${FIXTURE_WORKS[0].login}.hlgpub.localhost:4321 http://${FIXTURE_WORKS[1].login}.hlgpub.localhost:4321`);
        expect(r.headers['strict-transport-security']).toBeUndefined();
        expect(r.text).toContain('<link rel="canonical" href="http://hlgpub.localhost:4321/">');
      } finally {
        devServer.closeAllConnections();
        await new Promise((r) => devServer.close(r));
      }
    });
  });

  describe('pictures', () => {
    it('/_/featured/<32 hex>.png → the snapshot\'s bytes, typed by the extension, immutable but never in a CDN, sandboxed, cross-origin', async () => {
      const r = await get(`/_/featured/${live.pictureName}`);
      expect(r.status).toBe(200);
      expect(r.body.equals(PNG)).toBe(true);
      expect(r.headers).toMatchObject({
        'content-type': 'image/png',
        'content-length': String(PNG.length),
        'cache-control': 'public, max-age=31536000, immutable',
        'cdn-cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; sandbox",
        'cross-origin-resource-policy': 'cross-origin',
        'x-content-type-options': 'nosniff',
        etag: live.pic.etag,
        'strict-transport-security': 'max-age=31536000; includeSubDomains',
      });
      expectNever(r);
      expect(r.headers['clear-site-data']).toBeUndefined();
      expect(rateCalls).toEqual([
        ['site', '203.0.113.9', undefined],
        ['site-bytes', '203.0.113.9', PNG.length / MiB],
      ]);
      const c = await get(`/_/featured/${live.pictureName}`, { headers: { 'if-none-match': `W/${live.pic.etag}` } });
      expect([c.status, c.headers.etag, c.body.length]).toEqual([304, live.pic.etag, 0]);
      // a cache in front that revalidates its copy keeps it no longer: the 304 says no-store to CDNs too
      expect([c.headers['cache-control'], c.headers['cdn-cache-control']]).toEqual(['public, max-age=31536000, immutable', 'no-store']);
      const h = await get(`/_/featured/${live.pictureName}`, { method: 'HEAD' });
      expect([h.status, h.headers['content-length'], h.body.length]).toEqual([200, String(PNG.length), 0]);
    });

    it('the extension must be the picture\'s type; a jpg / webp answer gets its own type', async () => {
      const hex = live.pictureName.slice(0, 32);
      for (const ext of ['jpg', 'webp']) {
        const r = await get(`/_/featured/${hex}.${ext}`);
        expect([r.status, r.headers['cache-control']], ext).toEqual([404, 'no-store']);
        expect(r.text).toContain(SITE_PAGE_TEXT.notFound);
      }
      const base = live.view();
      for (const [ext, mime] of [['jpg', 'image/jpeg'], ['webp', 'image/webp']] as const) {
        view = { ...base, picture: (name) => (name === `${hex}.${ext}` ? { ...live.pic, mime } : null) };
        const r = await get(`/_/featured/${hex}.${ext}`);
        expect([r.status, r.headers['content-type']]).toEqual([200, mime]);
      }
      // the view's name and the ETag must agree
      view = { ...base, picture: () => ({ ...live.pic, etag: `"${'0'.repeat(32)}"` }) };
      expect((await get(`/_/featured/${live.pictureName}`)).status).toBe(404);
    });

    it('only pictures the view answers: a hash not shown → 404; shown 4 min ago → 200, 6 min ago → 404 (asked on every request)', async () => {
      expect((await get(`/_/featured/${'c'.repeat(32)}.png`)).status).toBe(404);
      const clock = manualClock();
      const retiredAt = clock.now();
      const base = live.view();
      view = { ...base, picture: (name) => (name === live.pictureName && clock.now() - retiredAt < 5 * 60_000 ? live.pic : null) };
      clock.advance(4 * 60_000);
      expect((await get(`/_/featured/${live.pictureName}`)).status).toBe(200);
      clock.advance(2 * 60_000);
      expect((await get(`/_/featured/${live.pictureName}`)).status).toBe(404);
    });

    it('a snapshot file whose size differs from the manifest → 503, logged as damaged storage', async () => {
      // the snapshot's file of the picture (files are numbered as received, not by manifest index)
      const dir = path.join(dataDir, 'sites', 'v', live.pic.version, 'f');
      const f = path.join(dir, fs.readdirSync(dir).find((n) => fs.readFileSync(path.join(dir, n)).equals(PNG))!);
      const saved = fs.readFileSync(f);
      fs.appendFileSync(f, 'x');
      try {
        const r = await get(`/_/featured/${live.pictureName}`);
        expect([r.status, r.headers['retry-after']]).toEqual([503, '60']);
        expect(logs.join('\n')).toMatch(/cloud-sites-damaged/);
      } finally {
        fs.writeFileSync(f, saved);
      }
      // the view's size disagrees with the file
      view = { ...live.view(), picture: () => ({ ...live.pic, size: live.pic.size + 1 }) };
      expect((await get(`/_/featured/${live.pictureName}`)).status).toBe(503);
    });
  });

  describe('the other paths', () => {
    it('robots.txt and sitemap.xml while the page is shown: text, an hour, noindex', async () => {
      const v = live.view({ extra: 2 });
      view = v;
      const robots = await get('/robots.txt');
      expect([robots.status, robots.text]).toEqual([200, featuredRobotsTxt(APEX)]);
      expect(robots.headers).toMatchObject({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff', 'strict-transport-security': 'max-age=31536000; includeSubDomains' });
      const sitemap = await get('/sitemap.xml');
      expect([sitemap.status, sitemap.text]).toEqual([200, featuredSitemapXml(APEX, v.items)]);
      expect(sitemap.headers).toMatchObject({ 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600', 'x-robots-tag': 'noindex, nofollow' });
    });

    it('the icons: the public host\'s bytes and headers, with the apex\'s HSTS', async () => {
      for (const [p, a] of FEATURED_ICON_ANSWERS) {
        const r = await get(p);
        expect(r.status, p).toBe(200);
        expect(r.body.equals(a.body), p).toBe(true);
        expect(r.headers, p).toMatchObject({ ...a.headers, 'strict-transport-security': 'max-age=31536000; includeSubDomains' });
      }
    });

    it('any other path under /_/ → the site 404 page; anything else → 302 <A>/, no-store', async () => {
      for (const p of ['/_/', '/_/api/me', '/_/featured/', `/_/featured/${'A'.repeat(32)}.png`, `/_/featured/${'a'.repeat(31)}.png`, `/_/featured/${'a'.repeat(32)}.gif`, '/_/og/editor-0123456789abcdef.png']) {
        const r = await get(p);
        expect([r.status, r.headers['cache-control']], p).toEqual([404, 'no-store']);
        expect(r.text, p).toContain(SITE_PAGE_TEXT.notFound);
        expect(r.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
        expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      }
      for (const p of ['/index.html', '/bob/synth/', '/robots.txt/', '/favicon.svg?x', '/sitemap', '/x?y=1']) {
        const r = await get(p);
        if (p === '/favicon.svg?x') {
          expect(r.status).toBe(200);
          continue;
        }
        expect([r.status, r.headers.location, r.headers['cache-control']], p).toEqual([302, `${APEX}/`, 'no-store']);
        expectNever(r);
      }
    });

    it('GET and HEAD only (405, Allow: GET, HEAD); a service-worker script → 403; a bad path → 400', async () => {
      for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
        const r = await get('/', { method });
        expect([r.status, r.headers.allow], method).toEqual([405, 'GET, HEAD']);
        expect(r.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
        expectNever(r);
      }
      expect((await get('/', { headers: { 'service-worker': 'script' } })).status).toBe(403);
      for (const p of ['/%zz', '/a//b', '/.well-known/x', '/%2e%2e/x']) expect((await get(p)).status, p).toBe(400);
    });

    it('the site bucket → 429 (Retry-After from the bucket)', async () => {
      rateRefuse.add('site');
      const r = await get('/');
      expect([r.status, r.headers['retry-after']]).toEqual([429, '7']);
    });
  });

  /** A GET whose body is never read (a 16 MiB answer stays open until the gateway gives up). */
  function hold(target: string, hostName: string, ip: string): Promise<{ res: http.IncomingMessage; req: http.ClientRequest }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: target, headers: { host: hostName, 'x-test-ip': ip }, agent: false }, (res) => {
        res.pause();
        resolve({ res, req });
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('the site hosts\' answer slots are the apex\'s too: per client, per network and in all', async () => {
    host = makeHost({ maxResponsesPerClient: 2, maxResponsesPerNetwork: 3, maxResponses: 4 });
    const held = [await hold('/synth/big.bin', `bob.${DOMAIN}`, '203.0.113.9'), await hold('/synth/big.bin', `bob.${DOMAIN}`, '203.0.113.9')];
    expect(held.map((h) => h.res.statusCode)).toEqual([200, 200]);
    // the same client on the apex
    const busy = await get('/', { headers: { 'x-test-ip': '203.0.113.9' } });
    expect([busy.status, busy.headers['retry-after'], busy.headers['cache-control']]).toEqual([429, '5', 'no-store']);
    expect(busy.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    // an apex picture held by the same network counts for its site requests
    held.push(await hold(`/_/featured/${live.bigName}`, DOMAIN, '203.0.113.10'));
    expect(held[2].res.statusCode).toBe(200);
    expect((await get('/synth/', { host: `bob.${DOMAIN}`, headers: { 'x-test-ip': '203.0.113.11' } })).status).toBe(429);
    // the global cap counts both kinds
    held.push(await hold(`/_/featured/${live.bigName}`, DOMAIN, '198.51.100.1'));
    expect(host.active()).toBe(4);
    const all = await get('/', { headers: { 'x-test-ip': '192.0.2.1' } });
    expect([all.status, all.headers['retry-after']]).toEqual([503, '5']);
    const site = await get('/synth/', { host: `bob.${DOMAIN}`, headers: { 'x-test-ip': '192.0.2.1' } });
    expect(site.status).toBe(503);
    for (const h of held) h.req.destroy();
    await vi.waitFor(() => expect(host.active()).toBe(0));
    expect((await get('/', { headers: { 'x-test-ip': '203.0.113.9' } })).status).toBe(200);
  });

  it('a picture whose client stops reading is cut off after the idle time and frees its slot', async () => {
    host = makeHost({ idleMs: 1500 });
    const stuck = await hold(`/_/featured/${live.bigName}`, DOMAIN, '203.0.113.30');
    expect(host.active()).toBe(1);
    await vi.waitFor(() => expect(host.active()).toBe(0), { timeout: 10_000 });
    stuck.req.destroy();
  });

  it('no Set-Cookie ever, even with cookies; featuredHost.ts never mentions them', async () => {
    const r = await get('/', { headers: { cookie: '__Host-halugraph=abc; tossed=1' } });
    expect(r.status).toBe(200);
    expect(r.headers['set-cookie']).toBeUndefined();
    const source = fs.readFileSync(path.join(__dirname, 'featuredHost.ts'), 'utf8');
    expect(source).not.toMatch(/cookie/i);
    expect(source).not.toMatch(/parseCookies|resolveWho/);
  });
});
