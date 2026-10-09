import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AclDecision, ProjectRecord, PublishConfig, RateBucket, UserProfile } from '../contracts';
import { fakeAcl, manualClock, memoryUserStore, profile } from '../testing/serviceFakes';
import { SITE_PAGE_TEXT } from './pages';
import { cloudConfig } from './serverTestKit';
import {
  createSiteHost,
  MAX_SITE_RESPONSES,
  MAX_SITE_RESPONSES_PER_CLIENT,
  MAX_SITE_RESPONSES_PER_NETWORK,
  SITE_PROBE_BODY,
  SITE_PROBE_ETAG,
  SITE_PROBE_PATH,
  SITE_SEND_IDLE_MS,
  siteHostKind,
  type SiteHost,
} from './siteHost';
import { openSiteStore, type LocalSiteStore } from './sites';

const WIN = process.platform === 'win32';
const DOMAIN = 'hlgpub.test';
const MiB = 1024 * 1024;
const PUBLISH: PublishConfig = { domain: DOMAIN, access: 'everyone', maxSites: 10, maxSiteBytes: 100 * MiB, maxSiteFiles: 5000 };
const P = { synth: 'aaaaaaaaaaaa', drums: 'bbbbbbbbbbbb', home: 'eeeeeeeeeeee', anna: 'cccccccccccc', eve: 'dddddddddddd', admin: 'ffffffffffff', under: '111111111111' };
const proj = (id: string, slug: string): ProjectRecord => ({ id, slug, previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' });

describe('siteHostKind (spec §13.13 Host names: the publish domain\'s hosts, the preview port rule)', () => {
  it('a user label, the apex and www.; letter case ignored; a trailing dot reported', () => {
    expect(siteHostKind('skmp.hlgpub.test', PUBLISH, null)).toEqual({ kind: 'site', label: 'skmp', trailingDot: false });
    expect(siteHostKind('SKMP.HlgPub.Test', PUBLISH, null)).toEqual({ kind: 'site', label: 'skmp', trailingDot: false });
    expect(siteHostKind('skmp.hlgpub.test.', PUBLISH, null)).toEqual({ kind: 'site', label: 'skmp', trailingDot: true });
    expect(siteHostKind('hlgpub.test', PUBLISH, null)).toEqual({ kind: 'publish-apex', www: false, trailingDot: false });
    expect(siteHostKind('www.hlgpub.test', PUBLISH, null)).toEqual({ kind: 'publish-apex', www: true, trailingDot: false });
  });
  it('(featured) the apex and www. report www and a trailing dot (the apex\'s 301 needs it)', () => {
    expect(siteHostKind('hlgpub.test.', PUBLISH, null)).toEqual({ kind: 'publish-apex', www: false, trailingDot: true });
    expect(siteHostKind('WWW.HlgPub.Test.', PUBLISH, null)).toEqual({ kind: 'publish-apex', www: true, trailingDot: true });
    expect(siteHostKind('hlgpub.test.:4321', PUBLISH, 4321)).toEqual({ kind: 'publish-apex', www: false, trailingDot: true });
    expect(siteHostKind('hlgpub.test..', PUBLISH, null)).toBeNull();
  });
  it('the port must be the preview port (none in production; the listen port in development)', () => {
    expect(siteHostKind('skmp.hlgpub.test:443', PUBLISH, null)).toBeNull();
    expect(siteHostKind('skmp.hlgpub.test:4321', PUBLISH, 4321)).toEqual({ kind: 'site', label: 'skmp', trailingDot: false });
    expect(siteHostKind('skmp.hlgpub.test', PUBLISH, 4321)).toBeNull();
    expect(siteHostKind('hlgpub.test:4321', PUBLISH, 4321)).toEqual({ kind: 'publish-apex', www: false, trailingDot: false });
  });
  it('two labels deep, other domains, IP literals and no host are not publish hosts (421)', () => {
    for (const h of ['a.b.hlgpub.test', 'hlgpub.test.evil', 'skmp.hlgpub.testx', 'xhlgpub.test', '[::1]', '127.0.0.1', '', undefined, 'skmp.hlgpub.test:x'])
      expect(siteHostKind(h, PUBLISH, null), String(h)).toBeNull();
  });
});

interface Got {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  text: string;
}

describe.skipIf(WIN)('serving published sites (spec §13.13 Serving, Headers) — cloud mode is Linux-only (spec §13)', () => {
  let dataDir: string;
  let sites: LocalSiteStore;
  let server: http.Server;
  let port: number;
  let host: SiteHost;
  let users: ReturnType<typeof memoryUserStore>;
  let acl: ReturnType<typeof fakeAcl>;
  const rateCalls: [RateBucket, string, number | undefined][] = [];
  const rateRefuse = new Set<RateBucket>();
  const logs: string[] = [];
  let publish: PublishConfig = PUBLISH;
  let decide: ((id: number, d: AclDecision) => AclDecision) | null = null;
  let neverValid = false;

  const config = () => cloudConfig('/nonexistent', { publicUrl: 'https://halugraph.test', publish });

  async function put(userId: number, projectId: string, slug: string, files: Record<string, string | Buffer>, makeDefault = false) {
    const st = await sites.stage(userId, projectId);
    for (const [p, body] of Object.entries(files)) {
      const b = Buffer.from(body);
      await st.add(p, b.length, (async function* () {
        yield b;
      })());
    }
    await st.seal({ slug, compile: '20261001-120000', skipped: 0 });
    return st.commit({ epoch: sites.ofUser(userId).epoch, makeDefault, stillValid: async () => true });
  }

  beforeAll(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg site host ü-'));
    sites = await openSiteStore({ dataDir, clock: manualClock(Date.now()), refreshMs: 0, log: (l) => logs.push(l) });
    const profiles: UserProfile[] = [
      profile(1, 'skmp', 1, [proj(P.synth, 'synth'), proj(P.drums, 'drums'), proj(P.home, 'home')]),
      profile(2, 'anna', 2, [proj(P.anna, 'synth')]),
      profile(3, 'eve', 3, [proj(P.eve, 'x')]),
      profile(4, 'admin', 4, [proj(P.admin, 'x')]),
      profile(5, 'ab_cd', 5, [proj(P.under, 'x')]),
    ];
    users = memoryUserStore(profiles);
    acl = fakeAcl(config(), { denied: [3] });
    const baseDecide = acl.decide.bind(acl);
    acl.decide = (identity) => {
      const d = baseDecide(identity);
      return decide ? decide(identity.id, d) : d;
    };
    acl.lastValid = () => (neverValid ? null : (acl.current() as ReturnType<typeof acl.lastValid>));
    const big = Buffer.alloc(16 * MiB, 7);
    await put(1, P.home, 'home', { 'index.html': '<p>home</p>', 'about.html': 'about', 'drums/x.txt': 'shadowed', 'neon/index.html': 'n', 'neon/a.css': 'body{}', 'big.bin': big }, true);
    await put(1, P.synth, 'synth', { 'index.html': '<p>synth</p>', 'assets/app.js': 'console.log(1)', 'empty.txt': '', '404.html': '<p>gone</p>', 'docs/index.html': 'docs' });
    await put(1, P.drums, 'drums', { 'index.html': '<p>drums</p>' });
    await put(2, P.anna, 'synth', { 'index.html': '<p>anna</p>' });
    await put(3, P.eve, 'x', { 'index.html': '<p>eve</p>' });
    await put(4, P.admin, 'x', { 'index.html': '<p>admin</p>' });
    await put(5, P.under, 'x', { 'index.html': '<p>under</p>' });
    server = http.createServer((req, res) => {
      const kind = siteHostKind(req.headers.host, publish, null);
      if (!kind) {
        res.writeHead(421).end();
        return;
      }
      // the client address the gateway would take from X-Halugraph-Client-IP (tests choose it)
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
    decide = null;
    neverValid = false;
    rateCalls.length = 0;
    rateRefuse.clear();
    logs.length = 0;
    host = createSiteHost({
      config: config() as Parameters<typeof createSiteHost>[0]['config'],
      sites,
      users,
      acl,
      clock: { now: () => Date.now() },
      log: (l) => logs.push(l),
      rate: {
        take: (bucket, key, cost) => {
          rateCalls.push([bucket, key, cost]);
          return rateRefuse.has(bucket) ? { ok: false, retryAfterSec: 7 } : { ok: true };
        },
      },
    });
  });

  function get(target: string, o: { host?: string; method?: string; headers?: Record<string, string> } = {}): Promise<Got> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: target, headers: { host: o.host ?? `skmp.${DOMAIN}`, ...o.headers }, agent: false }, (res) => {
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

  /** The headers no site answer ever carries. */
  function expectNever(r: Got): void {
    for (const h of ['set-cookie', 'x-robots-tag', 'access-control-allow-origin', 'service-worker-allowed', 'last-modified']) expect(r.headers[h], h).toBeUndefined();
  }

  it('without a featured view, the apex and www. → 302 to <public_url>/ (the path dropped), no-store, HSTS with includeSubDomains — no site token taken', async () => {
    for (const h of [DOMAIN, `www.${DOMAIN}`, `${DOMAIN}.`, `www.${DOMAIN}.`]) {
      const r = await get('/some/path?q=1', { host: h });
      expect(r.status).toBe(302);
      expect(r.headers.location).toBe('https://halugraph.test/');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
      expectNever(r);
    }
    expect(rateCalls).toEqual([]);
  });

  it('(featured) the gateway\'s pages on a site host may be framed by the apex (frame-ancestors <A>), still DENY', async () => {
    for (const r of [await get('/drums/nope'), await get('/', { host: `nobody.${DOMAIN}` }), await get('/x', { method: 'POST' })]) {
      expect(r.headers['content-security-policy']).toMatch(/(?:^|; )frame-ancestors https:\/\/hlgpub\.test(?:;|$)/);
      expect(r.headers['x-frame-options']).toBe('DENY');
    }
  });

  it('a trailing dot → 301 to the same path and query on the canonical host', async () => {
    const r = await get('/synth/a?x=1', { host: `skmp.${DOMAIN}.` });
    expect(r.status).toBe(301);
    expect(r.headers.location).toBe(`https://skmp.${DOMAIN}/synth/a?x=1`);
  });

  it('the default at /, a slug at /<slug>/, /<slug> → 301, shadowing (the slug wins), a folder redirect', async () => {
    expect((await get('/')).text).toBe('<p>home</p>');
    expect((await get('/about.html')).text).toBe('about');
    expect((await get('/synth/')).text).toBe('<p>synth</p>');
    expect((await get('/synth/assets/app.js')).text).toBe('console.log(1)');
    const r = await get('/synth?a=1');
    expect([r.status, r.headers.location]).toEqual([301, '/synth/?a=1']);
    // the default's own folder drums/ is hidden by the published drums; still under /home/
    expect((await get('/drums/')).text).toBe('<p>drums</p>');
    expect((await get('/drums/x.txt')).status).toBe(404);
    expect((await get('/home/drums/x.txt')).text).toBe('shadowed');
    const f = await get('/neon?b=2');
    expect([f.status, f.headers.location, f.headers['cache-control']]).toEqual([301, '/neon/?b=2', 'no-store']);
    expect((await get('/neon/')).text).toBe('n');
  });

  it('file headers: type, strong content ETag, no-cache, Accept-Ranges, nosniff, CORP, referrer policy, site HSTS; Clear-Site-Data only on 200 HTML', async () => {
    const html = await get('/synth/');
    expect(html.headers).toMatchObject({
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      'accept-ranges': 'bytes',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'strict-transport-security': 'max-age=31536000',
      'clear-site-data': '"cookies"',
    });
    expect(html.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(html.headers['content-security-policy']).toBeUndefined();
    expect(html.headers['x-frame-options']).toBeUndefined();
    expectNever(html);
    const js = await get('/synth/assets/app.js');
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(js.headers['clear-site-data']).toBeUndefined();
    const empty = await get('/synth/empty.txt');
    expect([empty.status, empty.headers['content-length'], empty.text]).toEqual([200, '0', '']);
  });

  it('no Set-Cookie ever, even when the request carries cookies; siteHost.ts never mentions them', async () => {
    const r = await get('/synth/', { headers: { cookie: '__Host-halugraph=abc; hlg_session=x; tossed=1' } });
    expect(r.status).toBe(200);
    expect(r.headers['set-cookie']).toBeUndefined();
    const source = fs.readFileSync(path.join(__dirname, 'siteHost.ts'), 'utf8');
    expect(source).not.toMatch(/cookie/i);
    expect(source).not.toMatch(/parseCookies|resolveWho/);
  });

  it('a miss: the routed project\'s own 404.html (404, no ETag, no Accept-Ranges), else the gateway\'s 404 page', async () => {
    const r = await get('/synth/nope/deeper.html', { headers: { range: 'bytes=0-1' } });
    expect(r.status).toBe(404);
    expect(r.text).toBe('<p>gone</p>');
    expect(r.headers.etag).toBeUndefined();
    expect(r.headers['accept-ranges']).toBeUndefined();
    expect(r.headers['clear-site-data']).toBeUndefined();
    expect(r.headers['cache-control']).toBe('no-cache');
    const g = await get('/drums/nope');
    expect(g.status).toBe(404);
    expect(g.text).toContain(SITE_PAGE_TEXT.notFound);
    expect(g.headers['cache-control']).toBe('no-store');
    expectNever(g);
  });

  it('conditional requests: If-None-Match → 304 (ETag, Cache-Control, no body); If-Match that does not match → 412', async () => {
    const etag = (await get('/synth/assets/app.js')).headers.etag!;
    const nm = await get('/synth/assets/app.js', { headers: { 'if-none-match': `W/${etag}` } });
    expect([nm.status, nm.headers.etag, nm.headers['cache-control'], nm.body.length]).toEqual([304, etag, 'no-cache', 0]);
    expect((await get('/synth/assets/app.js', { headers: { 'if-match': '"other"' } })).status).toBe(412);
    expect((await get('/synth/assets/app.js', { headers: { 'if-match': etag } })).status).toBe(200);
    expect((await get('/synth/assets/app.js', { headers: { 'if-modified-since': 'Wed, 21 Oct 2099 07:28:00 GMT' } })).status).toBe(200);
  });

  it('Range: 206 with Content-Range; If-Range with the ETag keeps it, anything else → 200; 416 when unsatisfiable; HEAD ignores it', async () => {
    const etag = (await get('/synth/assets/app.js')).headers.etag!;
    const r = await get('/synth/assets/app.js', { headers: { range: 'bytes=0-6' } });
    expect([r.status, r.headers['content-range'], r.text]).toEqual([206, 'bytes 0-6/14', 'console']);
    expect((await get('/synth/assets/app.js', { headers: { range: 'bytes=-3', 'if-range': etag } })).text).toBe('(1)');
    expect((await get('/synth/assets/app.js', { headers: { range: 'bytes=-3', 'if-range': '"x"' } })).status).toBe(200);
    expect((await get('/synth/assets/app.js', { headers: { range: 'bytes=0-1,4-5' } })).status).toBe(200);
    const u = await get('/synth/assets/app.js', { headers: { range: 'bytes=99-' } });
    expect([u.status, u.headers['content-range']]).toEqual([416, 'bytes */14']);
    expect((await get('/synth/empty.txt', { headers: { range: 'bytes=0-' } })).status).toBe(416);
    const h = await get('/synth/assets/app.js', { method: 'HEAD', headers: { range: 'bytes=0-1' } });
    expect([h.status, h.headers['content-length'], h.body.length]).toEqual([200, '14', 0]);
  });

  it('GET and HEAD only (405, Allow: GET, HEAD); a service-worker script → 403; bad paths → 400', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
      const r = await get('/synth/', { method });
      expect([r.status, r.headers.allow], method).toEqual([405, 'GET, HEAD']);
      expectNever(r);
    }
    expect((await get('/synth/sw.js', { headers: { 'service-worker': 'script' } })).status).toBe(403);
    for (const p of ['/.well-known/acme-challenge/x', '/%2e%2e/x', '/synth/%2Fetc', '/synth//a', '/a%zz']) expect((await get(p)).status, p).toBe(400);
  });

  it('the same 404 bytes for an unknown login, a reserved one, a login with a problem, an ACL-denied owner, a user who may not publish and a blocked one', async () => {
    const miss = await get('/nothing-here', { host: `anna.${DOMAIN}` });
    expect(miss.status).toBe(404);
    const bodies: string[] = [];
    const check = async (label: string, why: string) => {
      const r = await get('/', { host: `${label}.${DOMAIN}` });
      expect(r.status, why).toBe(404);
      expect(r.headers['content-length'], why).toBe(miss.headers['content-length']);
      bodies.push(r.text);
    };
    await check('nobody', 'unknown login');
    await check('admin', 'reserved login (with a site)');
    await check('ab_cd', 'a login that cannot be a host name (with a site)');
    await check('eve', 'ACL-denied owner (with a site)');
    decide = (id, d) => (id === 2 && d.allowed ? { ...d, publish: false } : d);
    await check('anna', 'publish: false with access everyone');
    decide = null;
    publish = { ...PUBLISH, access: 'acl' };
    host = createSiteHost({ config: config() as Parameters<typeof createSiteHost>[0]['config'], sites, users, acl, clock: { now: () => Date.now() }, log: () => undefined, rate: { take: () => ({ ok: true }) } });
    await check('anna', 'access: acl without publish: true');
    decide = (id, d) => (id === 2 && d.allowed ? { ...d, publish: true } : d);
    expect((await get('/synth/', { host: `anna.${DOMAIN}` })).text).toBe('<p>anna</p>');
    publish = PUBLISH;
    host = createSiteHost({ config: config() as Parameters<typeof createSiteHost>[0]['config'], sites, users, acl, clock: { now: () => Date.now() }, log: () => undefined, rate: { take: () => ({ ok: true }) } });
    await sites.block(2, 'skmp', 'spam');
    try {
      await check('anna', 'blocked');
    } finally {
      await sites.unblock(2);
    }
    expect((await get('/synth/', { host: `anna.${DOMAIN}` })).text).toBe('<p>anna</p>');
    for (const b of bodies) expect(b).toBe(miss.text);
  });

  it('503 (Retry-After: 60) for a login a damaged profile may hold, an ACL that never loaded valid, and damaged storage', async () => {
    users.loginIndex = async () => ({ byLogin: new Map(), maybeDamaged: new Set(['skmp']) });
    try {
      const r = await get('/');
      expect([r.status, r.headers['retry-after']]).toEqual([503, '60']);
      expect((await get('/', { host: `nobody.${DOMAIN}` })).status).toBe(404);
    } finally {
      delete users.loginIndex;
    }
    neverValid = true;
    expect((await get('/')).status).toBe(503);
    neverValid = false;
    const idx = path.join(dataDir, 'sites', 'index.json');
    const saved = fs.readFileSync(idx);
    fs.writeFileSync(idx, 'garbage');
    await sites.refresh();
    try {
      const d = await get('/');
      expect([d.status, d.headers['retry-after']]).toEqual([503, '60']);
    } finally {
      fs.writeFileSync(idx, saved);
      await sites.refresh();
    }
    expect((await get('/')).status).toBe(200);
  });

  it('no default: / is the index (links in slug order, no-cache, Clear-Site-Data); nothing served → 404', async () => {
    await sites.setDefault(1, null);
    try {
      const r = await get('/');
      expect(r.status).toBe(200);
      expect(r.text).toContain('<h1>Published projects by <bdi dir="auto">skmp</bdi></h1>');
      expect(r.text).not.toContain('class="homepage"');
      expect([...r.text.matchAll(/<a href="(\/[^"]*)">/g)].map((m) => m[1])).toEqual(['/drums/', '/home/', '/synth/']);
      expect(r.headers['cache-control']).toBe('no-cache');
      expect(r.headers['clear-site-data']).toBe('"cookies"');
      expectNever(r);
      expect((await get('/about.html')).status).toBe(404);
    } finally {
      await sites.setDefault(1, P.home);
    }
    // a user whose only site is an orphan: nothing served
    const orphanOnly = memoryUserStore([profile(2, 'anna', 2, [])]);
    const h2 = createSiteHost({ config: config() as Parameters<typeof createSiteHost>[0]['config'], sites, users: orphanOnly, acl, clock: { now: () => Date.now() }, log: () => undefined, rate: { take: () => ({ ok: true }) } });
    host = h2;
    expect((await get('/', { host: `anna.${DOMAIN}` })).status).toBe(404);
  });

  it('(featured) the user index names the artist (artistOf: the artist name, else a GitHub name that passes, else the login) and links the homepage', async () => {
    await sites.setDefault(1, null);
    const saved = structuredClone(users.profiles.get(1)!);
    // a fresh index on every request (the fallback listing is kept for a second)
    users.loginIndex = async () => ({ byLogin: new Map([...users.profiles.values()].map((p) => [p.login, p])), maybeDamaged: new Set<string>() });
    try {
      users.profiles.set(1, { ...saved, name: 'Sam Kim', artistName: 'Sam K. \u00c5berg', homepage: 'https://sam.example.net/art' });
      const r = await get('/');
      expect(r.text).toContain('<title>Published projects by Sam K. \u00c5berg</title>');
      expect(r.text).toContain('<p class="homepage"><a href="https://sam.example.net/art" rel="noopener nofollow ugc" target="_blank">sam.example.net/art</a></p>');
      users.profiles.set(1, { ...saved, name: 'Sam Kim', homepage: 'http://sam.example.net/' });
      const g = await get('/');
      expect(g.text).toContain('Published projects by <bdi dir="auto">Sam Kim</bdi>');
      expect(g.text).not.toContain('sam.example.net');
      users.profiles.set(1, { ...saved, name: 'HaluGraph Team' });
      expect((await get('/')).text).toContain('Published projects by <bdi dir="auto">skmp</bdi>');
    } finally {
      delete users.loginIndex;
      users.profiles.set(1, saved);
      await sites.setDefault(1, P.home);
    }
  });

  it('rate: the site bucket per client IP → 429; the byte bucket takes each body\'s MiB before it is sent (not for HEAD or 304)', async () => {
    await get('/synth/assets/app.js');
    expect(rateCalls).toEqual([
      ['site', '203.0.113.9', undefined],
      ['site-bytes', '203.0.113.9', 14 / MiB],
    ]);
    rateCalls.length = 0;
    await get('/synth/assets/app.js', { method: 'HEAD' });
    expect(rateCalls.map((c) => c[0])).toEqual(['site']);
    rateRefuse.add('site-bytes');
    const b = await get('/synth/assets/app.js');
    expect([b.status, b.headers['retry-after']]).toEqual([429, '7']);
    rateRefuse.clear();
    rateRefuse.add('site');
    const s = await get('/synth/');
    expect([s.status, s.headers['retry-after']]).toEqual([429, '7']);
    expectNever(s);
  });

  it(`at most ${MAX_SITE_RESPONSES} answers stream at once (here 2): the next → 503 Retry-After: 5`, async () => {
    host = createSiteHost({ config: config() as Parameters<typeof createSiteHost>[0]['config'], sites, users, acl, clock: { now: () => Date.now() }, log: () => undefined, rate: { take: () => ({ ok: true }) }, maxResponses: 2 });
    const held: http.ClientRequest[] = [];
    const opened = await Promise.all(
      [0, 1].map(
        () =>
          new Promise<http.IncomingMessage>((resolve) => {
            const req = http.request({ host: '127.0.0.1', port, path: '/big.bin', headers: { host: `skmp.${DOMAIN}` }, agent: false }, (res) => {
              res.pause();
              resolve(res);
            });
            held.push(req);
            req.end();
          }),
      ),
    );
    expect(opened.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(host.active()).toBe(2);
    const r = await get('/synth/');
    expect([r.status, r.headers['retry-after']]).toEqual([503, '5']);
    for (const req of held) req.destroy();
    for (let i = 0; host.active() > 0 && i < 100; i++) await new Promise((x) => setTimeout(x, 10));
    expect(host.active()).toBe(0);
    expect((await get('/synth/')).status).toBe(200);
  });

  /** A GET of /big.bin (16 MiB) from `ip` whose body is never read: its answer stays open until the gateway gives up. */
  function hold(ip: string): Promise<{ res: http.IncomingMessage; req: http.ClientRequest; closed: Promise<boolean> }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/big.bin', headers: { host: `skmp.${DOMAIN}`, 'x-test-ip': ip }, agent: false }, (res) => {
        res.pause();
        // true when the gateway cut it off (the body never ended)
        const closed = new Promise<boolean>((done) => {
          res.on('end', () => done(false));
          res.on('aborted', () => done(true));
          res.on('error', () => done(true));
          res.on('close', () => done(!res.complete));
        });
        resolve({ res, req, closed });
      });
      req.on('error', reject);
      req.end();
    });
  }

  it(`at most ${MAX_SITE_RESPONSES_PER_CLIENT} answers stream at once per client and ${MAX_SITE_RESPONSES_PER_NETWORK} per network (here 2 and 3): the next → 429 Retry-After: 5, others go on`, async () => {
    expect([MAX_SITE_RESPONSES_PER_CLIENT, MAX_SITE_RESPONSES_PER_NETWORK, SITE_SEND_IDLE_MS]).toEqual([16, 32, 30_000]);
    host = createSiteHost({ config: config() as Parameters<typeof createSiteHost>[0]['config'], sites, users, acl, clock: { now: () => Date.now() }, log: () => undefined, rate: { take: () => ({ ok: true }) }, maxResponsesPerClient: 2, maxResponsesPerNetwork: 3, maxResponses: 50 });
    const held = [await hold('203.0.113.9'), await hold('203.0.113.9')];
    expect(held.map((h) => h.res.statusCode)).toEqual([200, 200]);
    const busy = await get('/synth/', { headers: { 'x-test-ip': '203.0.113.9' } });
    expect([busy.status, busy.headers['retry-after'], busy.headers['cache-control']]).toEqual([429, '5', 'no-store']);
    expectNever(busy);
    // the same /24: one more (the network's third), then refused
    held.push(await hold('203.0.113.10'));
    expect((await get('/synth/', { headers: { 'x-test-ip': '203.0.113.11' } })).status).toBe(429);
    // another network, and IPv6: one client is its /64 (a new interface id is the same client)
    expect((await get('/synth/', { headers: { 'x-test-ip': '198.51.100.1' } })).status).toBe(200);
    held.push(await hold('2001:db8:1:2::1'), await hold('2001:db8:1:2::2'));
    expect((await get('/synth/', { headers: { 'x-test-ip': '2001:db8:1:2::3' } })).status).toBe(429);
    expect((await get('/synth/', { headers: { 'x-test-ip': '2001:db8:1:3::1' } })).status).toBe(200);
    expect(host.active()).toBe(5);
    for (const h of held) h.req.destroy();
    await vi.waitFor(() => expect(host.active()).toBe(0));
    expect((await get('/synth/', { headers: { 'x-test-ip': '203.0.113.9' } })).status).toBe(200);
  });

  it('a body that makes no progress for the idle time (a client that never reads) is cut off and frees its slot; a slow reader is not', async () => {
    host = createSiteHost({ config: config() as Parameters<typeof createSiteHost>[0]['config'], sites, users, acl, clock: { now: () => Date.now() }, log: () => undefined, rate: { take: () => ({ ok: true }) }, idleMs: 2000 });
    const stuck = await hold('203.0.113.20');
    expect(host.active()).toBe(1);
    await vi.waitFor(() => expect(host.active()).toBe(0), { timeout: 10_000 });
    // reading now, the client finds the answer cut off
    stuck.res.resume();
    expect(await stuck.closed).toBe(true);
    // a reader that keeps reading, slower than the idle time in all, gets every byte: progress refreshes the timer (on
    // loopback the kernel's buffers make the gateway see progress in bursts: ~0.5 s apart at this pace)
    const slow = await hold('203.0.113.21');
    const began = performance.now();
    let got = 0;
    slow.res.on('data', (c: Buffer) => {
      got += c.length;
      slow.res.pause();
      setTimeout(() => slow.res.resume(), 20);
    });
    slow.res.resume();
    expect(await slow.closed).toBe(false);
    expect(got).toBe(16 * MiB);
    expect(performance.now() - began).toBeGreaterThan(2000);
  });

  it('the doctor\'s probe host: exactly /hlg-cache-probe.js (no-cache, a fixed strong ETag), the same twice; every other path the 404 page', async () => {
    const a = await get(SITE_PROBE_PATH, { host: `doctor.${DOMAIN}` });
    const b = await get(SITE_PROBE_PATH, { host: `doctor.${DOMAIN}` });
    for (const r of [a, b]) {
      expect(r.status).toBe(200);
      expect(r.text).toBe(SITE_PROBE_BODY);
      expect(r.headers).toMatchObject({ 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', etag: SITE_PROBE_ETAG, 'x-content-type-options': 'nosniff' });
      expectNever(r);
    }
    expect((await get('/', { host: `doctor.${DOMAIN}` })).status).toBe(404);
    expect((await get(`${SITE_PROBE_PATH}/`, { host: `doctor.${DOMAIN}` })).status).toBe(404);
  });

  it('a snapshot file whose size differs from its manifest → 503, logged as damaged storage', async () => {
    const v = sites.ofUser(1).sites.find((s) => s.projectId === P.drums)!.version;
    const f = path.join(dataDir, 'sites', 'v', v, 'f', '0');
    const saved = fs.readFileSync(f);
    fs.appendFileSync(f, 'x');
    try {
      expect((await get('/drums/')).status).toBe(503);
      expect(logs.join('\n')).toMatch(/cloud-sites-damaged/);
    } finally {
      fs.writeFileSync(f, saved);
    }
  });
});
