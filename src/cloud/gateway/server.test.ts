import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { BRAND } from '../../ui/brand';
import { WorkspaceUnavailable, type GatewayDeps, type GatewayModule } from '../contracts';
import { sendJson } from './respond';
import { PARENT_WATCH_URL, forceKill } from '../../server/testSpawn';
import { SIGN_UP_PAGE_TITLE, routeModulesFor, runGateway, startGateway } from './server';
import { manualClock, memoryAudit, memoryUserStore } from '../testing/serviceFakes';
import { freePort, harnessConfig } from '../testing/harness';
import { createSessionStore } from '../auth/sessions';
import { DASH_HTML, INDEX_HTML, TOKEN, cloudConfig, closedWith, ogHash, ogPng, openWs, request, startKit, type Answer, type Kit } from './serverTestKit';
import { INERT_GITHUB, signupConfig } from '../config';
import { makeRng } from '../../shared/testHelpers';
import { inlineScriptHashes, PUBLIC_PAGE_CSP } from './csp';
import { downloadsDataBlock, NOINDEX, ogImagePath, PREVIEW_ROBOTS_TXT, robotsTxt, shareTags, sitemapXml } from './site';
import { REALISTIC_PACKAGE_SIZES, testReleaseKey, writeTestDownloads, type TestDownloads } from './downloadsTestKit';
import { MACOS_PREVIEW, parseDownloadsBlock } from '../../shared/desktop';
import { APPLE_TOUCH_ICON_PNG_BASE64, FAVICON_ICO_BASE64, SITE_ICON_SVG } from './siteIconData';

const sha = (s: string) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;
const UI_INLINE = "document.documentElement.style.background = '#1f1f1f';";

/** Route modules that record what they got. */
const seen: { route: string; user?: number; project?: string; body?: unknown; params?: Record<string, string>; url?: string }[] = [];
const testModule: GatewayModule = () => [
  { method: 'GET', path: '/api/open', scope: 'gateway', auth: 'none', handle: async (c) => (seen.push({ route: 'open', url: c.url.href }), sendJson(c.res, 200, { open: true, user: c.user?.id ?? null })) },
  { method: 'GET', path: '/api/me', scope: 'gateway', auth: 'user', handle: async (c) => (seen.push({ route: 'me', user: c.user!.id }), sendJson(c.res, 200, { id: c.user!.id })) },
  { method: 'POST', path: '/api/things/:id', scope: 'gateway', auth: 'user', handle: async (c) => (seen.push({ route: 'things', body: c.body, params: c.params }), sendJson(c.res, 200, { got: c.body })) },
  { method: 'GET', path: '/api/admin/x', scope: 'gateway', auth: 'admin', handle: async (c) => sendJson(c.res, 200, { admin: c.user!.id }) },
  { method: 'GET', path: '/auth/login', scope: 'gateway', auth: 'none', body: 'none', handle: async (c) => (seen.push({ route: 'login', url: c.url.href }), sendJson(c.res, 200, { login: true })) },
  { method: 'POST', path: '/api/git/push', scope: 'project', auth: 'user', handle: async (c) => (seen.push({ route: 'push', user: c.user!.id, project: c.project!.slug, body: c.body }), sendJson(c.res, 202, { op: 1 })) },
];

describe.skipIf(process.platform === 'win32')('gateway pipeline — cloud mode is Linux-only (spec §13)', () => {
  let k: Kit;
  beforeAll(async () => {
    k = await startKit({ modules: [testModule] });
  });
  afterAll(async () => {
    await k.close();
  });
  beforeEach(() => {
    seen.length = 0;
    k.ws.calls.length = 0;
    k.ws.activity.length = 0;
    k.sup.seen.length = 0;
    k.ws.unavailable = null;
    k.rateRefuse.clear();
  });

  describe('hosts (spec §13.2)', () => {
    it('another host → 421 with Connection: close; www → 301 to the public host', async () => {
      for (const host of ['evil.example', '127.0.0.1', 'halugraph.test.', 'HALUGRAPH.TEST.evil', 'x.preview.test', 'abcdefghijklmnop.preview.test:443']) {
        const r = await request(k, { path: '/', host });
        expect(r.status, host).toBe(421);
        expect(r.headers.connection).toBe('close');
      }
      const w = await request(k, { path: '/skmp/?x=1', host: 'www.halugraph.test' });
      expect(w.status).toBe(301);
      expect(w.headers.location).toBe('https://halugraph.test/skmp/?x=1');
    });
    it('request headers up to 64 KiB are fine (cookies a same-site preview tossed cannot lock a user out); more → 431', async () => {
      const junk = Array.from({ length: 50 }, (_, i) => `junk${i}=${'x'.repeat(1000)}`).join('; ');
      const ok = await request(k, { path: '/_/api/me', headers: { cookie: `${junk}; __Host-halugraph=anna-cookie` } });
      expect(ok.status).toBe(200);
      const big = await request(k, { path: '/_/api/me', headers: { cookie: `${junk}; ${'y'.repeat(20_000)}=1; __Host-halugraph=anna-cookie` } });
      expect(big.status).toBe(431);
    });
    it('the host is matched case-insensitively; /_/health answers without a login, no-store, HSTS over https', async () => {
      const r = await request(k, { path: '/_/health', host: 'HaluGraph.test' });
      expect(r.status).toBe(200);
      expect(r.json()).toEqual({ ok: true, version: '0.7.0' });
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    });
  });

  describe('paths (parseCloudPath)', () => {
    it.each([
      ['/%2e%2e/etc', 400],
      ['/skmp/%2e%2e/x', 400],
      ['/skmp%2fx/', 400],
      ['/skmp\\x/', 400],
      ['/_x', 404],
      ['/no_such_login!', 404],
    ])('%s → %i', async (p, status) => {
      expect((await request(k, { path: p, cookie: 'skmp-cookie' })).status).toBe(status);
    });
    it('upper-case login and a missing trailing slash → 301 (query kept)', async () => {
      const a = await request(k, { path: '/SKMP/synth/?a=1' });
      expect(a.status).toBe(301);
      expect(a.headers.location).toBe('/skmp/synth/?a=1');
      const b = await request(k, { path: '/skmp/synth' });
      expect(b.headers.location).toBe('/skmp/synth/');
      expect(k.ws.calls).toEqual([]);
    });
  });

  describe('the request checks (spec §13.3)', () => {
    it('OPTIONS → 405 without any CORS header; Service-Worker: script → 403', async () => {
      const o = await request(k, { method: 'OPTIONS', path: '/_/api/me', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
      expect(o.status).toBe(405);
      expect(Object.keys(o.headers).filter((h) => h.startsWith('access-control'))).toEqual([]);
      expect((await request(k, { path: '/skmp/synth/', cookie: 'skmp-cookie', headers: { 'service-worker': 'script' } })).status).toBe(403);
    });
    it('a mutating request without the exact Origin → 403 (audited at most once a minute); with it → on to the route', async () => {
      k.audit.entries.length = 0;
      const json = { 'content-type': 'application/json' };
      expect((await request(k, { method: 'POST', path: '/_/api/things/1', cookie: 'skmp-cookie', headers: json, body: '{}' })).status).toBe(403);
      expect((await request(k, { method: 'POST', path: '/_/api/things/1', cookie: 'skmp-cookie', headers: { ...json, origin: 'https://evil.example' }, body: '{}' })).status).toBe(403);
      expect(k.audit.entries.filter((e) => e.event === 'request-refused')).toHaveLength(1);
      expect(k.audit.entries[0]).toMatchObject({ actor: { id: 1, login: 'skmp' }, result: 'refused', reason: 'origin-missing' });
      const ok = await request(k, { method: 'POST', path: '/_/api/things/a%20b', cookie: 'skmp-cookie', headers: { ...json, origin: k.origin }, body: '{"x":"ü"}' });
      expect(ok.status).toBe(200);
      expect(seen).toEqual([{ route: 'things', body: { x: 'ü' }, params: { id: 'a b' } }]);
    });
    it('a mutating request that is not JSON → 415 (a form post cannot get through)', async () => {
      const r = await request(k, { method: 'POST', path: '/_/api/things/1', cookie: 'skmp-cookie', headers: { origin: k.origin, 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=b' });
      expect(r.status).toBe(415);
      expect(seen).toEqual([]);
    });
    it('Fetch Metadata: a cross-site request to the API → 403; a top-level navigation to a page passes', async () => {
      const api = await request(k, { path: '/_/api/me', cookie: 'skmp-cookie', headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
      expect(api.status).toBe(403);
      const img = await request(k, { path: '/skmp/synth/api/assets/x.png', cookie: 'skmp-cookie', headers: { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' } });
      expect(img.status).toBe(403);
      const nav = await request(k, { path: '/', headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
      expect(nav.status).toBe(200);
      const callback = await request(k, { path: '/_/auth/login?return=%2F', headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
      expect(callback.status).toBe(200);
    });
    it('Fetch Metadata: a frame navigation from any site reaches only GET /_/preview-handoff (spec §13.3, §13.7 Preview access)', async () => {
      const handoff = `/_/preview-handoff?id=abcdefghijklmnop&h=${'H'.repeat(43)}&r=%2F`;
      for (const site of ['same-site', 'cross-site']) {
        for (const dest of ['iframe', 'frame']) {
          const frame = { 'sec-fetch-site': site, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': dest };
          const a = await request(k, { path: handoff, cookie: 'skmp-cookie', headers: frame });
          expect(a.status, `${site} ${dest}`).toBe(302);
          expect(String(a.headers.location)).toMatch(/^https:\/\/abcdefghijklmnop\.preview\.test\/_\/preview-auth\?t=/);
          // the same frame navigation to any other page is still refused
          for (const p of ['/', '/skmp/', '/skmp/synth/', '/_/auth/login?return=%2F', '/_/preview-handoff/', '/_/Preview-Handoff']) {
            expect((await request(k, { path: p, cookie: 'skmp-cookie', headers: frame })).status, `${site} ${dest} ${p}`).toBe(403);
          }
        }
      }
    });
    it('invalid JSON → 400; a body over 10 MB → 413', async () => {
      const h = { origin: k.origin, 'content-type': 'application/json' };
      expect((await request(k, { method: 'POST', path: '/_/api/things/1', cookie: 'skmp-cookie', headers: h, body: '{nope' })).status).toBe(400);
      expect((await request(k, { method: 'POST', path: '/_/api/things/1', cookie: 'skmp-cookie', headers: h, body: Buffer.alloc(10 * 1024 * 1024 + 1, 32) })).status).toBe(413);
    });
  });

  describe('signed out (spec §13.2 Access)', () => {
    it('pages → 302 to the login with the path; API → 401 JSON; no workspace is contacted', async () => {
      const page = await request(k, { path: '/skmp/synth/graphs/main?x=1' });
      expect(page.status).toBe(302);
      expect(page.headers.location).toBe('/_/auth/login?return=%2Fskmp%2Fsynth%2Fgraphs%2Fmain%3Fx%3D1');
      const dash = await request(k, { path: '/skmp/' });
      expect(dash.headers.location).toBe('/_/auth/login?return=%2Fskmp%2F');
      const api = await request(k, { path: '/skmp/synth/api/state' });
      expect(api.status).toBe(401);
      expect(api.json()).toMatchObject({ error: 'signed out' });
      const gw = await request(k, { path: '/_/api/me' });
      expect(gw.status).toBe(401);
      const unknownCookie = await request(k, { path: '/skmp/synth/api/state', cookie: 'forged' });
      expect(unknownCookie.status).toBe(401);
      await expect(openWs(k, { path: '/skmp/synth/ws' })).rejects.toMatchObject({ status: 401 });
      expect(k.ws.calls).toEqual([]);
      expect(k.sup.seen).toEqual([]);
    });
    it('the landing page, for everyone (spec §13.14): signed in, access removed or an unknown cookie — the same bytes, never a redirect, no session read', async () => {
      const l = await request(k, { path: '/' });
      expect(l.status).toBe(200);
      expect(l.text).toContain('Sign in with GitHub');
      expect(l.headers['content-security-policy']).toMatch(/default-src 'none'/);
      const reads = k.sessions.calls.get;
      for (const cookie of ['skmp-cookie', 'anna-cookie', 'eve-cookie', 'forged']) {
        for (const method of ['GET', 'HEAD']) {
          const s = await request(k, { method, path: '/', cookie });
          expect([cookie, method, s.status, s.headers.location]).toEqual([cookie, method, 200, undefined]);
          expect(s.text, `${cookie} ${method}`).toBe(method === 'HEAD' ? '' : l.text);
          expect(s.headers['content-length'], `${cookie} ${method}`).toBe(l.headers['content-length']);
        }
      }
      // the landing page never depends on the session: it is not even read
      expect(k.sessions.calls.get).toBe(reads);
      expect(k.ws.calls).toEqual([]);
    });
    it('only the session cookie of this scheme counts (the http name is ignored over https)', async () => {
      const r = await request(k, { path: '/_/api/me', headers: { cookie: 'hlg_session=skmp-cookie' } });
      expect(r.status).toBe(401);
    });
  });

  describe('owner-only access (spec §13.2)', () => {
    it('another user — an admin too — gets the same 404 page for every path, and no workspace is contacted', async () => {
      const bodies = new Set<string>();
      for (const p of ['/anna/synth/', '/anna/synth/api/state', '/anna/synth/api/git/push', '/anna/', '/anna/nothing/', '/nobody/synth/', '/skmp/nothing/']) {
        const r = await request(k, { path: p, cookie: 'skmp-cookie' });
        expect(r.status, p).toBe(404);
        bodies.add(r.text);
      }
      const post = await request(k, { method: 'POST', path: '/anna/synth/api/save', cookie: 'skmp-cookie', headers: { origin: k.origin, 'content-type': 'application/json' }, body: '{}' });
      expect(post.status).toBe(404);
      bodies.add(post.text);
      expect(bodies.size).toBe(1);
      await expect(openWs(k, { path: '/anna/synth/ws', cookie: 'skmp-cookie' })).rejects.toMatchObject({ status: 404 });
      expect(k.ws.calls).toEqual([]);
      expect(k.sup.seen).toEqual([]);
      expect(seen).toEqual([]);
    });
    it('a session whose user the ACL no longer admits → 403 (access removed)', async () => {
      expect((await request(k, { path: '/eve/x/', cookie: 'eve-cookie' })).status).toBe(403);
      expect((await request(k, { path: '/eve/x/api/state', cookie: 'eve-cookie' })).status).toBe(403);
      expect((await request(k, { path: '/_/api/me', cookie: 'eve-cookie' })).status).toBe(403);
      await expect(openWs(k, { path: '/eve/x/ws', cookie: 'eve-cookie' })).rejects.toMatchObject({ status: 403 });
      expect(k.ws.calls).toEqual([]);
    });
  });

  describe('the project page (spec §13.6)', () => {
    it('the UI of the workspace\'s version: rewritten asset URLs, the metas, the CSP with the inline script\'s hash', async () => {
      const r = await request(k, { path: '/skmp/synth/', cookie: 'skmp-cookie' });
      expect(r.status).toBe(200);
      expect(r.text).toContain(`<meta name="halugraph-terminal-token" content="${TOKEN}">`);
      expect(r.text).toContain('<meta name="halugraph-storage-scope" content="1.aaaaaaaaaaaa">');
      expect(r.text).toContain('src="/_/ui/0.7.0/assets/index-abc.js"');
      const csp = r.headers['content-security-policy'] as string;
      expect(csp).toContain(`script-src https://halugraph.test/_/ui/ ${sha(UI_INLINE)};`);
      expect(csp).toContain("frame-src https://*.preview.test 'self';");
      expect(csp).toContain("connect-src 'self' wss://halugraph.test;");
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(r.headers['cross-origin-opener-policy']).toBe('same-origin');
      expect(k.ws.calls).toEqual(['ensure 1 synth']);
      expect(k.ws.activity).toEqual([1]);
      // every inline script of the page is covered by a hash
      for (const m of r.text.matchAll(/<script>([\s\S]*?)<\/script>/g)) expect(csp).toContain(sha(m[1]));
    });
    it('a deeper path without an extension → 302 to the project root, query kept, no workspace contacted (spec §5.4: appBase stays right); one with an extension is a 404', async () => {
      for (const [p, location] of [
        ['/skmp/synth/graphs/main', '/skmp/synth/'],
        ['/skmp/synth/graphs/main/', '/skmp/synth/'],
        ['/skmp/synth/foo/', '/skmp/synth/'],
        ['/skmp/synth/graphs/main?node=a&x=%20', '/skmp/synth/?node=a&x=%20'],
        ['/skmp/synth/Graphs', '/skmp/synth/'],
      ]) {
        for (const method of ['GET', 'HEAD']) {
          const r = await request(k, { method, path: p, cookie: 'skmp-cookie' });
          expect([p, method, r.status, r.headers.location]).toEqual([p, method, 302, location]);
          expect(r.headers['cache-control']).toBe('no-store');
        }
      }
      expect(k.ws.calls).toEqual([]);
      // the project root itself is the page
      expect((await request(k, { path: '/skmp/synth/', cookie: 'skmp-cookie' })).status).toBe(200);
      expect((await request(k, { path: '/skmp/synth/main.js', cookie: 'skmp-cookie' })).status).toBe(404);
      // owner-only still comes first: another user gets the 404 page, signed out the login
      expect((await request(k, { path: '/skmp/synth/graphs/main', cookie: 'anna-cookie' })).status).toBe(404);
      const out = await request(k, { path: '/skmp/synth/graphs/main' });
      expect([out.status, out.headers.location]).toEqual([302, `/_/auth/login?return=${encodeURIComponent('/skmp/synth/graphs/main')}`]);
    });
    it.each([
      [new WorkspaceUnavailable('starting', 'starting'), 200, /Starting your workspace/],
      [new WorkspaceUnavailable('busy', 'Too many workspaces run', 15), 503, /halugraph is busy/],
      [new WorkspaceUnavailable('too-many-projects', 'Stop one first', undefined, ['drums', 'beats']), 409, /<code>drums<\/code>/],
      [new WorkspaceUnavailable('store-full', 'halugraph.com is full'), 507, /halugraph is full/],
    ])('a workspace that is not ready (%s) → its page', async (err, status, text) => {
      k.ws.unavailable = err;
      const r = await request(k, { path: '/skmp/synth/', cookie: 'skmp-cookie' });
      expect(r.status).toBe(status);
      expect(r.text).toMatch(text);
      expect(r.text).not.toContain('<script');
    });
    it('the API of a workspace that is starting → 503 JSON with Retry-After: 2; an upgrade → 503', async () => {
      k.ws.unavailable = new WorkspaceUnavailable('starting', 'starting');
      const r = await request(k, { path: '/skmp/synth/api/state', cookie: 'skmp-cookie' });
      expect(r.status).toBe(503);
      expect(r.headers['retry-after']).toBe('2');
      expect(r.json()).toMatchObject({ error: 'your workspace is starting' });
      await expect(openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie' })).rejects.toMatchObject({ status: 503 });
    });
    it('a terminal token that is not 43 URL-safe characters → 502, never put into the page', async () => {
      const keep = k.ws.target!;
      k.ws.target = { ...keep, terminalToken: '"><script>alert(1)</script>' };
      try {
        const r = await request(k, { path: '/skmp/synth/', cookie: 'skmp-cookie' });
        expect(r.status).toBe(502);
        expect(r.text).not.toContain('alert(1)');
      } finally {
        k.ws.target = keep;
      }
    });
    it('preview… → 302 to the project\'s preview host with the same path and query', async () => {
      const r = await request(k, { path: '/skmp/synth/preview/abc/index.html?x=1', cookie: 'skmp-cookie' });
      expect(r.status).toBe(302);
      expect(r.headers.location).toBe('https://abcdefghijklmnop.preview.test/preview/abc/index.html?x=1');
      expect(k.ws.calls).toEqual([]);
    });
  });

  describe('the project scope routes', () => {
    it('api/git/… goes to the gateway\'s own routes (with the project), never to the workspace', async () => {
      const r = await request(k, { method: 'POST', path: '/skmp/synth/API/Git/push', cookie: 'skmp-cookie', headers: { origin: k.origin, 'content-type': 'application/json' }, body: '{"asNewBranch":true}' });
      expect(r.status).toBe(202);
      expect(seen).toEqual([{ route: 'push', user: 1, project: 'synth', body: { asNewBranch: true } }]);
      const unknown = await request(k, { method: 'POST', path: '/skmp/synth/api/git/remote', cookie: 'skmp-cookie', headers: { origin: k.origin, 'content-type': 'application/json' }, body: '{}' });
      expect(unknown.status).toBe(404);
      expect(k.sup.seen).toEqual([]);
    });
    it.each(['/api/shutdown', '/API/shutdown/', '/%61pi/shutdown', '/mcp', '/MCP/x'])('%s → 404, never forwarded', async (rest) => {
      const r = await request(k, { method: 'POST', path: `/skmp/synth${rest}`, cookie: 'skmp-cookie', headers: { origin: k.origin, 'content-type': 'application/json' }, body: '{}' });
      expect(r.status).toBe(404);
      expect(k.sup.seen).toEqual([]);
    });
    it('a dot segment or encoded slash deeper in the path → 400, never forwarded', async () => {
      for (const p of ['/skmp/synth/api/%2e%2e/%2e%2e/control/projects', '/skmp/synth/api/a%2fb', '/skmp/synth/api//x']) {
        const r = await request(k, { path: p, cookie: 'skmp-cookie' });
        expect(r.status, p).toBe(400);
      }
      expect(k.sup.seen).toEqual([]);
    });
  });

  describe('gateway scope routes', () => {
    it('auth none / user / admin; HEAD falls back to GET; another method → 405 with Allow', async () => {
      expect((await request(k, { path: '/_/api/open' })).json()).toEqual({ open: true, user: null });
      expect((await request(k, { path: '/_/api/open', cookie: 'anna-cookie' })).json()).toEqual({ open: true, user: 2 });
      expect(seen[0].url).toBe('https://halugraph.test/_/api/open');
      expect((await request(k, { path: '/_/api/me', cookie: 'anna-cookie' })).json()).toEqual({ id: 2 });
      expect((await request(k, { path: '/_/api/admin/x', cookie: 'anna-cookie' })).status).toBe(404);
      expect((await request(k, { path: '/_/api/admin/x', cookie: 'skmp-cookie' })).json()).toEqual({ admin: 1 });
      expect((await request(k, { method: 'HEAD', path: '/_/api/me', cookie: 'anna-cookie' })).status).toBe(200);
      const m = await request(k, { method: 'DELETE', path: '/_/api/me', cookie: 'anna-cookie', headers: { origin: k.origin, 'content-type': 'application/json' } });
      expect(m.status).toBe(405);
      expect(m.headers.allow).toBe('GET, HEAD');
      expect((await request(k, { path: '/_/api/nothing', cookie: 'anna-cookie' })).json()).toEqual({ error: 'not found' });
    });
    it('the API rate limit per session → 429 with Retry-After', async () => {
      k.rateRefuse.add('api');
      const r = await request(k, { path: '/_/api/me', cookie: 'anna-cookie' });
      expect(r.status).toBe(429);
      expect(r.headers['retry-after']).toBe('7');
      expect(k.rateCalls).toContainEqual(['api', 'pub-anna-cookie']);
    });
    it('unauthenticated 404s are rate limited per IP', async () => {
      k.rateRefuse.add('not-found');
      expect((await request(k, { path: '/_/nothing' })).status).toBe(429);
      expect((await request(k, { path: '/_/nothing', cookie: 'anna-cookie' })).status).toBe(404);
      expect(k.rateCalls).toContainEqual(['not-found', 'unknown']);
    });
  });

  describe('static files, the dashboard and the admin page', () => {
    it('/_/ui/<version>/… is immutable; an unknown version or index.html → 404', async () => {
      const r = await request(k, { path: '/_/ui/0.7.0/assets/index-abc.js' });
      expect(r.status).toBe(200);
      expect(r.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(r.text).toBe('console.log("ui")');
      expect((await request(k, { path: '/_/ui/0.6.0/assets/index-abc.js' })).status).toBe(404);
      expect((await request(k, { path: '/_/ui/0.7.0/index.html' })).status).toBe(404);
      expect((await request(k, { path: '/_/dash/assets/dash.js' })).headers['cache-control']).toBe('public, max-age=31536000, immutable');
    });
    it('the dashboard at /<login>/ for its owner only, with its CSP; /_/admin/ for admins only', async () => {
      const own = await request(k, { path: '/anna/', cookie: 'anna-cookie' });
      expect(own.status).toBe(200);
      expect(own.text).toContain('src="/_/dash/assets/dash.js"');
      expect(own.headers['content-security-policy']).toContain(`script-src https://halugraph.test/_/dash/ ${sha('window.dash = 1;')};`);
      expect((await request(k, { path: '/skmp/', cookie: 'anna-cookie' })).status).toBe(404);
      expect((await request(k, { path: '/_/admin/', cookie: 'anna-cookie' })).status).toBe(404);
      const admin = await request(k, { path: '/_/admin/', cookie: 'skmp-cookie' });
      expect(admin.status).toBe(200);
      expect(admin.text).toContain('dashboard');
      expect((await request(k, { path: '/_/admin', cookie: 'skmp-cookie' })).headers.location).toBe('/_/admin/');
      expect((await request(k, { path: '/_/admin/' })).status).toBe(302);
      expect(DASH_HTML).toContain('dashboard');
    });
    it('/_/signin is only for auth: password (here, with GitHub sign-in: the 404 page)', async () => {
      expect((await request(k, { path: '/_/signin' })).status).toBe(404);
      expect((await request(k, { path: '/_/signin', cookie: 'anna-cookie' })).status).toBe(404);
    });
  });

  describe('WebSocket checks', () => {
    it('an upgrade needs the exact Origin', async () => {
      await expect(openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie', origin: 'https://evil.example' })).rejects.toMatchObject({ status: 403 });
      await expect(openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie', origin: null })).rejects.toMatchObject({ status: 403 });
      await expect(openWs(k, { path: '/skmp/synth/api/state', cookie: 'skmp-cookie' })).rejects.toMatchObject({ status: 404 });
      await expect(openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie', host: 'abcdefghijklmnop.preview.test' })).rejects.toMatchObject({ status: 404 });
      await expect(openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie', host: 'evil.example' })).rejects.toMatchObject({ status: 421 });
      expect(k.ws.calls).toEqual([]);
    });
  });
});

/** auth: password — what identity's POST /_/auth/password would be (the core only routes it). */
const pwSeen: { route: string; body?: unknown; user?: number | null }[] = [];
const passwordModule: GatewayModule = () => [
  { method: 'POST', path: '/auth/password', scope: 'gateway', auth: 'none', handle: async (c) => (pwSeen.push({ route: 'password', body: c.body, user: c.user?.id ?? null }), sendJson(c.res, 200, { redirect: '/skmp/' })) },
];

describe.skipIf(process.platform === 'win32')('auth: password in the core (spec §13.3 Password sign-in) — cloud mode is Linux-only (spec §13)', () => {
  let k: Kit;
  const navigate = { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  const fetchJson = (origin: string) => ({ origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' });
  beforeAll(async () => {
    k = await startKit({ config: { auth: 'password', github: { ...INERT_GITHUB } }, modules: [passwordModule], defaultDeps: ['github'] });
  });
  afterAll(async () => {
    await k.close();
  });
  beforeEach(() => {
    pwSeen.length = 0;
    k.ws.calls.length = 0;
    k.sup.seen.length = 0;
    k.rateRefuse.clear();
  });

  it('the landing page says "Sign in" (no GitHub) and links the sign-in', async () => {
    const l = await request(k, { path: '/', headers: navigate });
    expect(l.status).toBe(200);
    expect(l.text).toContain('>Sign in</a>');
    expect(l.text).not.toMatch(/GitHub/);
    expect(l.text).toContain('href="/_/auth/login?return=%2F"');
  });

  it('GET /_/signin is the dashboard build under the dashboard CSP, signed out too (no-store, no workspace)', async () => {
    for (const p of ['/_/signin', '/_/signin?return=%2Fskmp%2Fsynth%2F']) {
      const r = await request(k, { path: p, headers: navigate });
      expect(r.status, p).toBe(200);
      expect(r.headers['content-type']).toMatch(/^text\/html/);
      expect(r.text).toContain('src="/_/dash/assets/dash.js"');
      expect(r.headers['content-security-policy']).toContain(`script-src https://halugraph.test/_/dash/ ${sha('window.dash = 1;')};`);
      expect(r.headers['content-security-policy']).toContain("frame-ancestors 'self'");
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-frame-options']).toBe('SAMEORIGIN');
    }
    expect((await request(k, { method: 'HEAD', path: '/_/signin' })).status).toBe(200);
    // a session of a user the ACL no longer admits, or an unknown cookie: the page, as signed out
    for (const cookie of ['eve-cookie', 'forged']) expect((await request(k, { path: '/_/signin', cookie, headers: navigate })).status, cookie).toBe(200);
    expect(k.ws.calls).toEqual([]);
    expect(k.sup.seen).toEqual([]);
  });

  it('GET / HEAD /_/signin signed in (a session the ACL admits) → 302 to the account: the validated return, / → /<login>/, as a completed sign-in', async () => {
    const cases: [string, string][] = [
      ['/_/signin', '/anna/'],
      ['/_/signin?return=%2F', '/anna/'],
      ['/_/signin?return=', '/anna/'],
      ['/_/signin?return=%2Fanna%2Fsynth%2F%3Fx%3D1', '/anna/synth/?x=1'],
      ['/_/signin?return=%2F_%2Fpreview-handoff%3Fid%3Dabcdefghijklmnop%26r%3D%252F', '/_/preview-handoff?id=abcdefghijklmnop&r=%2F'],
      // the return rule (spec §13.3): never another site, never back into the sign-in
      ['/_/signin?return=%2F%2Fevil.example%2F', '/anna/'],
      ['/_/signin?return=https%3A%2F%2Fevil.example%2F', '/anna/'],
      ['/_/signin?return=%2F_%2Fsignin', '/anna/'],
      ['/_/signin?return=%2F_%2Fauth%2Flogin%3Freturn%3D%2Fx', '/anna/'],
    ];
    for (const method of ['GET', 'HEAD']) {
      for (const [p, location] of cases) {
        const r = await request(k, { method, path: p, cookie: 'anna-cookie', headers: navigate });
        expect([method, p, r.status, r.headers.location]).toEqual([method, p, 302, location]);
        expect(r.headers['cache-control'], p).toBe('no-store');
        expect(r.headers['referrer-policy'], p).toBe('no-referrer');
        expect(r.headers['x-content-type-options'], p).toBe('nosniff');
        expect(r.headers['set-cookie'], p).toBeUndefined();
        expect(r.body.length, p).toBe(0);
      }
    }
    // the admin's account is their own dashboard too
    expect((await request(k, { path: '/_/signin', cookie: 'skmp-cookie', headers: navigate })).headers.location).toBe('/skmp/');
    // nothing is signed in: no audit line, no login token, no workspace
    expect(k.audit.entries.filter((e) => /login|session|logout/.test(e.event))).toEqual([]);
    expect(k.rateCalls.filter(([b]) => b === 'login')).toEqual([]);
    expect(k.ws.calls).toEqual([]);
  });

  it('only /_/signin itself: a deeper path or a file → 404; another method → 404 (never a form target)', async () => {
    for (const p of ['/_/signin/x', '/_/signin/', '/_/signin.html', '/_/signinx']) expect((await request(k, { path: p })).status, p).toBe(404);
    const post = await request(k, { method: 'POST', path: '/_/signin', headers: fetchJson(k.origin), body: '{}' });
    expect(post.status).toBe(404);
  });

  it('POST /_/auth/password is reachable signed out with the exact Origin, JSON and same-origin Fetch Metadata', async () => {
    const r = await request(k, { method: 'POST', path: '/_/auth/password', headers: fetchJson(k.origin), body: '{"login":"skmp","password":"pässword ✨"}' });
    expect(r.status).toBe(200);
    expect(pwSeen).toEqual([{ route: 'password', body: { login: 'skmp', password: 'pässword ✨' }, user: null }]);
  });

  it.each([
    ['no Origin', 403, { 'content-type': 'application/json' }],
    ['another Origin', 403, { origin: 'https://evil.example', 'content-type': 'application/json' }],
    ['a preview Origin', 403, { origin: 'https://abcdefghijklmnop.preview.test', 'content-type': 'application/json' }],
    ['the Origin with a trailing slash', 403, { origin: 'https://halugraph.test/', 'content-type': 'application/json' }],
    ['a form post', 415, { origin: 'https://halugraph.test', 'content-type': 'application/x-www-form-urlencoded' }],
    ['text/plain (a CORS-safelisted type)', 415, { origin: 'https://halugraph.test', 'content-type': 'text/plain' }],
    ['multipart', 415, { origin: 'https://halugraph.test', 'content-type': 'multipart/form-data; boundary=x' }],
    ['no Content-Type', 415, { origin: 'https://halugraph.test' }],
    ['Sec-Fetch-Site: cross-site', 403, { ...fetchJson('https://halugraph.test'), 'sec-fetch-site': 'cross-site' }],
    ['Sec-Fetch-Site: same-site (a preview page)', 403, { ...fetchJson('https://halugraph.test'), 'sec-fetch-site': 'same-site' }],
    ['a cross-site top-level navigation', 403, { ...fetchJson('https://halugraph.test'), 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }],
  ])('POST /_/auth/password with %s → %i JSON, never reaching the route', async (_name, status, headers) => {
    const r = await request(k, { method: 'POST', path: '/_/auth/password', headers: headers as Record<string, string>, body: '{"login":"skmp","password":"x"}' });
    expect(r.status).toBe(status);
    expect(r.headers['content-type']).toMatch(/^application\/json/);
    expect(pwSeen).toEqual([]);
  });

  it('POST /_/auth/password: invalid JSON → 400, over 10 MB → 413, OPTIONS → 405 without CORS', async () => {
    expect((await request(k, { method: 'POST', path: '/_/auth/password', headers: fetchJson(k.origin), body: '{nope' })).status).toBe(400);
    expect((await request(k, { method: 'POST', path: '/_/auth/password', headers: fetchJson(k.origin), body: Buffer.alloc(10 * 1024 * 1024 + 1, 32) })).status).toBe(413);
    const o = await request(k, { method: 'OPTIONS', path: '/_/auth/password', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(o.status).toBe(405);
    expect(Object.keys(o.headers).filter((h) => h.startsWith('access-control'))).toEqual([]);
    expect(pwSeen).toEqual([]);
  });

  it("a project's api/git/… goes to the project server (Push runs in the workspace, spec §13.8), with the usual proxy checks", async () => {
    const json = { origin: k.origin, 'content-type': 'application/json' };
    const push = await request(k, { method: 'POST', path: '/skmp/synth/api/git/push', cookie: 'skmp-cookie', headers: json, body: '{"asNewBranch":true}' });
    expect(push.status).toBe(200);
    expect(push.json()).toEqual({ ok: true, url: '/p/synth/api/git/push', method: 'POST' });
    const remote = await request(k, { method: 'POST', path: '/skmp/synth/api/git/remote', cookie: 'skmp-cookie', headers: json, body: '{"url":"/srv/bare.git"}' });
    expect(remote.json()).toMatchObject({ url: '/p/synth/api/git/remote' });
    const info = await request(k, { path: '/skmp/synth/api/git/remote?x=1', cookie: 'skmp-cookie' });
    expect(info.json()).toMatchObject({ url: '/p/synth/api/git/remote?x=1', method: 'GET' });
    expect(k.sup.seen.map((r) => `${r.method} ${r.url}`)).toEqual(['POST /p/synth/api/git/push', 'POST /p/synth/api/git/remote', 'GET /p/synth/api/git/remote?x=1']);
    // the gateway's checks still apply: no Origin → 403, another user → 404, signed out → 401; never forwarded
    k.sup.seen.length = 0;
    expect((await request(k, { method: 'POST', path: '/skmp/synth/api/git/push', cookie: 'skmp-cookie', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(403);
    expect((await request(k, { method: 'POST', path: '/skmp/synth/api/git/push', cookie: 'anna-cookie', headers: json, body: '{}' })).status).toBe(404);
    expect((await request(k, { method: 'POST', path: '/skmp/synth/api/git/push', headers: json, body: '{}' })).status).toBe(401);
    expect((await request(k, { path: '/skmp/synth/api/git/%2e%2e/%2e%2e/control/projects', cookie: 'skmp-cookie' })).status).toBe(400);
    expect(k.sup.seen).toEqual([]);
    // the response policy too: a workspace's 3xx or non-JSON answer never reaches the browser
    k.sup.handlers.set('/p/synth/api/git/remote', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'x=y' });
      res.end('<script>alert(1)</script>');
    });
    try {
      const bad = await request(k, { path: '/skmp/synth/api/git/remote', cookie: 'skmp-cookie' });
      expect(bad.status).toBe(502);
      expect(bad.headers['set-cookie']).toBeUndefined();
    } finally {
      k.sup.handlers.delete('/p/synth/api/git/remote');
    }
  });

  it('a session the ACL no longer admits: "This account" (no GitHub wording)', async () => {
    const r = await request(k, { path: '/eve/', cookie: 'eve-cookie' });
    expect(r.status).toBe(403);
    expect(r.text).not.toMatch(/GitHub/);
    expect(r.text).toMatch(/This account is no longer invited/);
  });

  it('the GitHub user API is not built: every call answers 409 not-available (nothing talks to GitHub)', async () => {
    const gh = k.gw.deps.github;
    expect(() => gh.authorizeUrl({ state: 's', codeChallenge: 'c', redirectUri: 'r' })).toThrow(/GitHub is not connected/);
    for (const call of [() => gh.exchangeCode({ code: 'c', codeVerifier: 'v', redirectUri: 'r' }), () => gh.user('t'), () => gh.pushableRepos('t')]) {
      await expect(call()).rejects.toMatchObject({ status: 409, code: 'not-available', message: 'GitHub is not connected on this server' });
    }
  });
});

describe('routeModulesFor (the default route modules per auth)', () => {
  it('auth: github has the gateway\'s git routes; auth: password does not (api/git/… goes to the project server); both publish (spec §13.13), feature (§13.16) and serve project archives (§13.15)', async () => {
    const { gitRoutes } = await import('./gitRoutes');
    const { apiRoutes } = await import('./apiRoutes');
    const { adminRoutes } = await import('./adminRoutes');
    const { publishRoutes } = await import('./publishRoutes');
    const { featuredRoutes } = await import('./featuredRoutes');
    const { zipRoutes } = await import('./zipRoutes');
    const { authRoutes } = await import('../auth/routes');
    expect(await routeModulesFor('github')).toEqual([authRoutes, apiRoutes, gitRoutes, adminRoutes, publishRoutes, featuredRoutes, zipRoutes]);
    expect(await routeModulesFor('password')).toEqual([authRoutes, apiRoutes, adminRoutes, publishRoutes, featuredRoutes, zipRoutes]);
  });
});

describe.skipIf(process.platform === 'win32')('runGateway — cloud mode is Linux-only (spec §13)', () => {
  it('--help → 0; an unknown option → 2; a bad configuration or missing secrets → 1', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l), env: {} };
    expect(await runGateway(['--help'], io)).toBe(0);
    expect(out.join('\n')).toMatch(/--config/);
    expect(out.join('\n')).toMatch(/--og-dir <dir> +the link-preview pictures/);
    expect(out.join('\n')).toMatch(/--downloads-dir <dir> +the desktop packages and their signed latest\.json \(default <app>\/dist\/downloads; none from the sources\)/);
    expect(await runGateway(['--bogus'], io)).toBe(2);
    expect(await runGateway(['--config'], io)).toBe(2);
    expect(await runGateway(['--og-dir'], io)).toBe(2);
    expect(err.join('\n')).toMatch(/--og-dir needs a value/);
    expect(await runGateway(['--downloads-dir'], io)).toBe(2);
    expect(err.join('\n')).toMatch(/--downloads-dir needs a value/);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg run gw ü-'));
    try {
      expect(await runGateway(['--config', path.join(dir, 'missing.yaml')], io)).toBe(1);
      await fs.writeFile(path.join(dir, 'cloud.yaml'), 'public_url: https://h.test\npreview_domain: p.test\ngithub: { app_id: 1, app_slug: a, client_id: b }\n');
      expect(await runGateway(['--config', path.join(dir, 'cloud.yaml')], io)).toBe(1);
      expect(err.join('\n')).toMatch(/CREDENTIALS_DIRECTORY/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('starts with the default dependencies and route modules (process backend), answers, and stops on the signal', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg run gw ü-'));
    const ui = path.join(dir, 'ui build');
    await fs.mkdir(ui, { recursive: true });
    await fs.writeFile(path.join(ui, 'index.html'), INDEX_HTML);
    const yaml = [
      'public_url: http://hlg.localhost:0',
      'preview_domain: hlgpv.localhost',
      'preview_port: 0',
      'listen: 127.0.0.1:0',
      'insecure_dev: true',
      'backend: process',
      `data_dir: ${JSON.stringify(path.join(dir, 'data'))}`,
      `acl: ${JSON.stringify(path.join(dir, 'acl.yaml'))}`,
      "github: { app_id: 1, app_slug: halugraph-dev, client_id: dev, api_url: 'http://127.0.0.1:9', web_url: 'http://127.0.0.1:9', git_url: 'http://127.0.0.1:9' }",
    ].join('\n');
    await fs.writeFile(path.join(dir, 'cloud.yaml'), yaml);
    const out: string[] = [];
    let stop!: () => void;
    const stopSignal = new Promise<void>((r) => (stop = r));
    const env: Record<string, string> = { HALUGRAPH_DEV_GITHUB_CLIENT_SECRET: 'dev', HALUGRAPH_DEV_SESSION_KEY: Buffer.alloc(32, 3).toString('base64') };
    try {
      // --og-dir: the release's link-preview picture (spec §13.14), here a folder with a space and a non-ASCII letter
      const ogDir = path.join(dir, 'og ✨');
      const png = ogPng(1200, 630, 7);
      await fs.mkdir(ogDir);
      await fs.writeFile(path.join(ogDir, 'editor.png'), png);
      // (installers) --downloads-dir with a test-key set: trusted through HALUGRAPH_UPDATE_KEYS of the given environment
      const dl = await writeTestDownloads(path.join(dir, 'downloads ✨'));
      env.HALUGRAPH_UPDATE_KEYS = dl.key.key.publicKey;
      const done = runGateway(['--config', path.join(dir, 'cloud.yaml'), '--ui-dir', ui, '--dashboard-dir', path.join(dir, 'no dash'), '--og-dir', ogDir, '--downloads-dir', dl.dir], { stdout: (l) => out.push(l), stderr: (l) => out.push(l), env, stopSignal });
      await expect.poll(() => out.find((l) => l.includes('listening on'))).toBeTruthy();
      const url = /— (http:\/\/hlg\.localhost:\d+)/.exec(out.find((l) => l.includes('listening on'))!)![1];
      const port = Number(new URL(url).port);
      expect(env.HALUGRAPH_DEV_SESSION_KEY).toBeUndefined();
      const get = (p: string, host = `hlg.localhost:${port}`) =>
        new Promise<{ status: number; body: string; location?: string }>((resolve, reject) => {
          http.get({ host: '127.0.0.1', port, path: p, headers: { host } }, (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ status: res.statusCode!, body, location: res.headers.location }));
          }).on('error', reject);
        });
      expect(JSON.parse((await get('/_/health')).body)).toMatchObject({ ok: true });
      const login = await get('/_/auth/login?return=%2F');
      expect(login.status).toBe(302);
      expect(login.location).toMatch(/^http:\/\/127\.0\.0\.1:9\/login\/oauth\/authorize\?/);
      expect((await get('/_/api/me')).status).toBe(401);
      // the picture given with --og-dir is served under its hash and named by the landing page and robots.txt's sitemap
      const ogPath = `/_/og/editor-${ogHash(png)}.png`;
      expect((await get(ogPath)).status).toBe(200);
      expect((await get('/')).body).toContain(`${url}${ogPath}`);
      expect((await get('/robots.txt')).body).toContain(`Sitemap: ${url}/sitemap.xml\n`);
      // the downloads given with --downloads-dir
      expect((await get('/install.sh')).body).toBe(dl.files[4].bytes.toString('utf8'));
      expect((await get('/')).body).toContain(`<code class="cmd">curl -fsSL ${url.replace('://', '://<wbr>')}<wbr>/install.sh | sh</code>`);
      expect(out.filter((l) => /download/i.test(l))).toEqual([]);
      // a preview without the owner's preview cookie (spec §13.7 Preview access): the same 401 for every id, no lookup
      const anon = await get('/', 'zzzzzzzzzzzzzzzz.hlgpv.localhost:' + port);
      expect(anon.status).toBe(401);
      expect(anon.body).toContain('Open this preview from halugraph');
      stop();
      expect(await done).toBe(0);
    } finally {
      stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === 'win32')('runGateway with auth: password — cloud mode is Linux-only (spec §13)', () => {
  it('starts from a cloud.yaml without a github: block and only the session key, and never mentions GitHub', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg run gw pw ü-'));
    const ui = path.join(dir, 'ui build');
    const dash = path.join(dir, 'dash build');
    for (const [d, html] of [
      [ui, INDEX_HTML],
      [dash, DASH_HTML],
    ] as const) {
      await fs.mkdir(d, { recursive: true });
      await fs.writeFile(path.join(d, 'index.html'), html);
    }
    await fs.writeFile(path.join(dir, 'acl.yaml'), 'version: 1\nusers: []\n', { mode: 0o600 });
    const yaml = [
      'public_url: http://hlg.localhost:0',
      'preview_domain: hlgpv.localhost',
      'preview_port: 0',
      'listen: 127.0.0.1:0',
      'insecure_dev: true',
      'backend: process',
      'auth: password',
      `data_dir: ${JSON.stringify(path.join(dir, 'data'))}`,
      `acl: ${JSON.stringify(path.join(dir, 'acl.yaml'))}`,
    ].join('\n');
    await fs.writeFile(path.join(dir, 'cloud.yaml'), yaml);
    const out: string[] = [];
    let stop!: () => void;
    const stopSignal = new Promise<void>((r) => (stop = r));
    // no client secret: auth: password has no GitHub App (spec §13.3)
    const env: Record<string, string> = { HALUGRAPH_DEV_SESSION_KEY: Buffer.alloc(32, 5).toString('base64') };
    try {
      const done = runGateway(['--config', path.join(dir, 'cloud.yaml'), '--ui-dir', ui, '--dashboard-dir', dash], { stdout: (l) => out.push(l), stderr: (l) => out.push(l), env, stopSignal });
      await expect.poll(() => out.find((l) => l.includes('listening on') || l.startsWith('halugraph-cloud gateway: ')), { timeout: 30_000 }).toBeTruthy();
      const line = out.find((l) => l.includes('listening on'));
      expect(line, out.join('\n')).toBeTruthy();
      const url = /— (http:\/\/hlg\.localhost:\d+)/.exec(line!)![1];
      const port = Number(new URL(url).port);
      const get = (p: string) =>
        new Promise<{ status: number; body: string; location?: string }>((resolve, reject) => {
          http.get({ host: '127.0.0.1', port, path: p, headers: { host: `hlg.localhost:${port}` } }, (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ status: res.statusCode!, body, location: res.headers.location }));
          }).on('error', reject);
        });
      expect(JSON.parse((await get('/_/health')).body)).toMatchObject({ ok: true });
      const landing = await get('/');
      expect(landing.body).toContain('>Sign in</a>');
      expect(landing.body).not.toMatch(/GitHub/);
      const signin = await get('/_/signin?return=%2F');
      expect(signin.status).toBe(200);
      expect(signin.body).toContain('/_/dash/assets/dash.js');
      const login = await get('/_/auth/login?return=%2Falice%2F');
      expect(login.status).toBe(302);
      expect(login.location).toBe('/_/signin?return=%2Falice%2F');
      expect((await get('/_/auth/callback?code=x&state=y')).status).toBe(404);
      expect((await get('/_/api/me')).status).toBe(401);
      stop();
      expect(await done).toBe(0);
    } finally {
      stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === 'win32')('systemd socket activation — cloud mode is Linux-only (spec §13)', () => {
  it('serves on the socket passed as fd 3 through the launcher, and exits on its own after SIGTERM', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg systemd ü-'));
    const listener = net.createServer();
    await new Promise<void>((r) => listener.listen(0, '127.0.0.1', () => r()));
    const port = (listener.address() as net.AddressInfo).port;
    const fd = (listener as unknown as { _handle: { fd: number } })._handle.fd;
    const creds = path.join(dir, 'creds');
    await fs.mkdir(creds);
    await fs.writeFile(path.join(creds, 'github-client-secret'), 'sekrit\n');
    await fs.writeFile(path.join(creds, 'session-key'), Buffer.alloc(32, 9));
    await fs.mkdir(path.join(dir, 'ui'));
    await fs.writeFile(path.join(dir, 'ui', 'index.html'), INDEX_HTML);
    await fs.writeFile(
      path.join(dir, 'cloud.yaml'),
      [
        'public_url: https://halugraph.test',
        'preview_domain: preview.test',
        'listen: systemd',
        `data_dir: ${JSON.stringify(path.join(dir, 'data'))}`,
        `acl: ${JSON.stringify(path.join(dir, 'acl.yaml'))}`,
        `docker: { wsd_socket: ${JSON.stringify(path.join(dir, 'no-wsd.sock'))} }`,
        'github: { app_id: 1, app_slug: halugraph, client_id: Iv1.x }',
      ].join('\n'),
    );
    // systemd sets LISTEN_PID to the service's own pid: a wrapper does the same, then runs the launcher
    const wrapper = path.join(dir, 'as-systemd.mjs');
    const launcher = path.join(__dirname, '..', '..', '..', 'bin', 'halugraph-cloud.js');
    await fs.writeFile(wrapper, `process.env.LISTEN_PID = String(process.pid);\nprocess.argv = [process.argv[0], ${JSON.stringify(launcher)}, ...process.argv.slice(2)];\nawait import(${JSON.stringify(pathToFileUrl(launcher))});\n`);
    const child = spawn(process.execPath, ['--import', PARENT_WATCH_URL, wrapper, 'gateway', '--config', path.join(dir, 'cloud.yaml'), '--ui-dir', path.join(dir, 'ui'), '--dashboard-dir', path.join(dir, 'none')], {
      stdio: ['pipe', 'pipe', 'pipe', fd],
      env: { PATH: process.env.PATH, HOME: dir, LISTEN_FDS: '1', CREDENTIALS_DIRECTORY: creds, HALUGRAPH_FROM_SOURCE: '1' },
    });
    listener.close();
    let output = '';
    child.stdout!.on('data', (d) => (output += d));
    child.stderr!.on('data', (d) => (output += d));
    const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
    try {
      await expect.poll(() => output, { timeout: 60_000 }).toMatch(/listening on the systemd socket/);
      const health = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/_/health', headers: { host: 'halugraph.test' } }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode!, body }));
        }).on('error', reject);
      });
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({ ok: true });
      const t0 = performance.now();
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
      expect(performance.now() - t0).toBeLessThan(5000);
      expect(output).toMatch(/workspaces keep running/);
    } finally {
      if (child.exitCode === null) forceKill(child);
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it('listen: systemd without a socket from systemd is a startup error', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg-nosd-'));
    try {
      await expect(
        startGateway({ config: cloudConfig(path.join(dir, 'data'), { listen: { kind: 'systemd' }, backend: 'docker' }), secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(32) }, modules: [], uiDir: null, log: () => {} }),
      ).rejects.toThrow(/LISTEN_PID/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

function pathToFileUrl(p: string): string {
  return new URL(`file://${p.split(path.sep).map(encodeURIComponent).join('/')}`).href;
}

describe.skipIf(process.platform === 'win32')('gateway lifecycle — cloud mode is Linux-only (spec §13)', () => {
  it('a development configuration with port 0 gets the real port in its public URL and preview port', async () => {
    const k = await startKit({ config: { publicUrl: 'http://hlg.localhost:0', previewDomain: 'hlgpv.localhost', previewPort: 0 } });
    try {
      expect(k.gw.url).toBe(`http://hlg.localhost:${k.gw.port}`);
      expect(k.gw.config.previewPort).toBe(k.gw.port);
      const r = await request(k, { path: '/_/health' });
      expect(r.status).toBe(200);
      expect(r.headers['strict-transport-security']).toBeUndefined();
      const page = await request(k, { path: '/skmp/synth/', cookie: 'skmp-cookie' });
      expect(page.headers['content-security-policy']).toContain(`frame-src http://*.hlgpv.localhost:${k.gw.port} 'self';`);
      expect(page.headers['content-security-policy']).toContain(`connect-src 'self' ws://hlg.localhost:${k.gw.port};`);
    } finally {
      await k.close();
    }
  });

  it('refuses to start, before it listens, when a profile was written by a newer halugraph — naming the file (spec §13.9 rollback)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg-gw-schema-'));
    try {
      const data = path.join(dir, 'data');
      const folder = path.join(data, 'users', '9999');
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      const now = '2026-10-01T00:00:00.000Z';
      await fs.writeFile(path.join(folder, 'profile.json'), JSON.stringify({ schema: 2, id: 9999, login: 'future', seq: 7, createdAt: now, lastLoginAt: now, projects: {} }), { mode: 0o600 });
      const sock = path.join(dir, 'gw.sock');
      const config = cloudConfig(data, { listen: { kind: 'unix', path: sock }, backend: 'docker' });
      const started = startGateway({ config, secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(32) }, modules: [], uiDir: null, dashboardDir: null, log: () => {} });
      await expect(started.then((g) => g.close().then(() => 'started'))).rejects.toThrow(/users\/9999\/profile\.json/);
      await expect(fs.lstat(sock)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('a user store that reports problems (checkProfiles) refuses the start, naming every file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg-gw-check-'));
    try {
      const sock = path.join(dir, 'gw.sock');
      const config = cloudConfig(path.join(dir, 'data'), { listen: { kind: 'unix', path: sock }, backend: 'docker' });
      const users = Object.assign(memoryUserStore([]), {
        checkProfiles: async () => [
          { file: '/srv/data/users/12/profile.json', problem: 'written by a newer halugraph (schema 2)' },
          { file: '/srv/data/users/34/profile.json', problem: 'damaged: not JSON' },
        ],
      });
      let listed = 0;
      users.list = async () => (listed++, []);
      const err = (await startGateway({ config, secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(32) }, deps: { users }, modules: [], uiDir: null, dashboardDir: null, log: () => {} }).then(
        async (g) => (await g.close(), null),
        (e: unknown) => e,
      )) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/users\/12\/profile\.json: written by a newer halugraph \(schema 2\)/);
      expect(err.message).toMatch(/users\/34\/profile\.json: damaged: not JSON/);
      await expect(fs.lstat(sock)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('listens on a unix socket (Apache in production)', async () => {
    const k = await startKit({ unix: true });
    try {
      expect(k.gw.port).toBe(0);
      expect((await request(k, { path: '/_/health' })).status).toBe(200);
      // behind the unix socket the client IP header is believed
      k.rateRefuse.add('not-found');
      await request(k, { path: '/_/nothing', headers: { 'x-halugraph-client-ip': '203.0.113.5' } });
      expect(k.rateCalls).toContainEqual(['not-found', '203.0.113.5']);
    } finally {
      await k.close();
    }
  });

  it('close() takes at most 3 s with an open WebSocket and a hanging request, and never stops a workspace', async () => {
    const k = await startKit({ limits: { shutdownGraceMs: 300 } });
    try {
      k.sup.handlers.set('/p/synth/api/hang', () => {});
      const ws = await openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie' });
      const code = closedWith(ws);
      const hanging = request(k, { path: '/skmp/synth/api/hang', cookie: 'skmp-cookie' }).catch((e: Error) => e);
      await expect.poll(() => k.sup.seen.some((s) => s.url === '/p/synth/api/hang')).toBe(true);
      const t0 = performance.now();
      await k.gw.close();
      expect(performance.now() - t0).toBeLessThan(3000);
      expect(await code).toBe(1001);
      await hanging;
      expect(k.ws.stops).toEqual([]);
      expect(k.ws.calls).not.toContain('close'); // an injected manager belongs to the caller
    } finally {
      await k.sup.close();
      await fs.rm(k.dir, { recursive: true, force: true });
    }
  });

  it('close() waits for the request-refused lines in flight, then writes the global line to the audit log, not the journal (round 6)', async () => {
    const k = await startKit({ limits: { shutdownGraceMs: 100 } });
    try {
      // the audit log hangs on the plain request-refused lines (a slow disk), and is released while close() runs
      const stuck: (() => void)[] = [];
      const write = k.audit.write.bind(k.audit);
      k.audit.write = (e) =>
        e.event === 'request-refused' && !(e.reason ?? '').startsWith('aggregated:') && stuck.length < 1000
          ? new Promise<void>((resolve, reject) => stuck.push(() => void write(e).then(resolve, reject)))
          : write(e);
      const evil = (ip: string) => request(k, { method: 'POST', path: '/_/api/logout', headers: { 'content-type': 'application/json', origin: 'https://evil.test', 'x-halugraph-client-ip': ip }, body: '{}' });
      for (let i = 0; i < 100; i += 20) await Promise.all(Array.from({ length: 20 }, (_, j) => evil(`2001:db8:${(0x500 + i + j).toString(16)}::1`)));
      expect(k.gw.refusalStats()).toMatchObject({ inFlight: 16, counted: 84 });
      const t0 = performance.now();
      const closing = k.gw.close();
      // released 150 ms into the close
      setTimeout(() => stuck.splice(0).forEach((f) => f()), 150);
      await closing;
      expect(performance.now() - t0).toBeLessThan(3000);
      const lines = k.audit.entries.filter((e) => e.event === 'request-refused');
      expect(lines.filter((e) => !(e.reason ?? '').startsWith('aggregated:'))).toHaveLength(16);
      expect(lines.filter((e) => (e.reason ?? '').startsWith('aggregated:'))).toEqual([
        expect.objectContaining({ actor: null, result: 'refused', reason: expect.stringMatching(/^aggregated: 84 more refused request\(s\) since /) }),
      ]);
      expect(k.logs.filter((l) => /could not be audited/.test(l))).toEqual([]);
    } finally {
      await k.sup.close();
      await fs.rm(k.dir, { recursive: true, force: true });
    }
  });

  /**
   * A gateway on its own factories (the real ACL source, audit log and revocation sweep) whose first revocation sweep
   * is held at its last step (the expired sessions) until `release()`.
   */
  async function heldSweepGateway(audit?: GatewayDeps['audit']) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg gw close ü-'));
    const config = harnessConfig({ port: await freePort(), dataDir: path.join(dir, 'data'), aclPath: path.join(dir, 'acl.yaml'), githubUrl: 'http://127.0.0.1:9' });
    const real = createSessionStore({ dataDir: config.dataDir, clock: { now: () => Date.now() }, config });
    const order: string[] = [];
    let open!: () => void;
    const held = new Promise<void>((r) => (open = r));
    const sessions = {
      ...real,
      sweepExpired: async () => {
        order.push('sweep held');
        await held;
        const n = await real.sweepExpired();
        order.push('sweep done');
        return n;
      },
    };
    const gw = await startGateway({ config, secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(32) }, deps: { sessions, ...(audit ? { audit } : {}) }, uiDir: null, dashboardDir: null, log: () => {} });
    await expect.poll(() => order).toEqual(['sweep held']);
    const release = () => {
      order.push('released');
      open();
    };
    return { dir, gw, order, release };
  }

  it('close() waits for the revocation sweep and the audit lines still in flight: the audit log is whole when it returns, and nothing is written after it', async () => {
    const { dir, gw, order, release } = await heldSweepGateway();
    try {
      const closing = gw.close().then(() => order.push('closed'));
      setTimeout(release, 150);
      await closing;
      expect(order).toEqual(['sweep held', 'released', 'sweep done', 'closed']);
      // the ACL's line at start (no acl.yaml: acl-invalid) and its head are written; nothing changes after close()
      const auditDir = path.join(dir, 'data', 'gateway', 'audit');
      const snapshot = async () => Object.fromEntries(await Promise.all((await fs.readdir(auditDir)).sort().map(async (f) => [f, await fs.readFile(path.join(auditDir, f), 'utf8')] as const)));
      const atClose = await snapshot();
      expect(Object.keys(atClose)).toEqual([expect.stringMatching(/^audit-\d{4}-\d{2}\.jsonl$/), 'audit-head.json']);
      const jsonl = Object.values(atClose)[0];
      expect(jsonl.trim().split('\n').map((l) => JSON.parse(l) as unknown)).toEqual([expect.objectContaining({ event: 'acl-invalid', reason: expect.stringMatching(/^at start: /) })]);
      expect(JSON.parse(atClose['audit-head.json'])).toMatchObject({ line: 1 });
      await new Promise((r) => setTimeout(r, 300));
      expect(await snapshot()).toEqual(atClose);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('close() waits, after its closers, for the audit log to be idle (lines written without waiting: terminal-closed, the last summaries)', async () => {
    const k = await startKit({ limits: { shutdownGraceMs: 100 } });
    try {
      const order: string[] = [];
      let open!: () => void;
      const held = new Promise<void>((r) => (open = r));
      Object.assign(k.audit, {
        idle: async () => {
          order.push('idle asked');
          await held;
          order.push('idle');
        },
      });
      const closing = k.gw.close().then(() => order.push('closed'));
      setTimeout(() => {
        order.push('released');
        open();
      }, 150);
      await closing;
      expect(order).toEqual(['idle asked', 'released', 'idle', 'closed']);
    } finally {
      await k.sup.close();
      await fs.rm(k.dir, { recursive: true, force: true });
    }
  });

  it('close() still takes at most 3 s when the revocation sweep and the audit log never finish', async () => {
    const audit = Object.assign(memoryAudit(), { idle: () => new Promise<void>(() => {}) });
    const { dir, gw, order, release } = await heldSweepGateway(audit);
    try {
      const t0 = performance.now();
      await gw.close();
      expect(performance.now() - t0).toBeLessThan(3000);
      expect(order).toEqual(['sweep held']);
    } finally {
      release();
      // the sweep ends before its folder goes
      await expect.poll(() => order.at(-1)).toBe('sweep done');
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a process-backend configuration built in code that §13.1 forbids, before listening', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg-gw-bad-'));
    try {
      const base = cloudConfig(path.join(dir, 'data'));
      for (const config of [
        { ...base, insecureDev: false },
        { ...base, listen: { kind: 'tcp' as const, host: '0.0.0.0', port: 0 } },
        { ...base, github: { ...base.github, apiUrl: 'https://api.github.com' } },
        { ...base, limits: { ...base.limits, maxAttachmentMb: 200 } },
      ]) {
        await expect(startGateway({ config, secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(32) }, modules: [], uiDir: null, log: () => {} })).rejects.toThrow(/process|max_attachment_mb/);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('a UI folder that was asked for but is missing is a startup error; the listener is closed again', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg-gw-noui-'));
    try {
      await expect(
        startGateway({
          config: cloudConfig(path.join(dir, 'data')),
          secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(32) },
          deps: { workspaces: { reconcile: async () => {} } as never, sessions: { onEnded: () => () => {} } as never, acl: {} as never },
          modules: [],
          uiDir: path.join(dir, 'missing'),
          log: () => {},
        }),
      ).rejects.toThrow(/not built/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
    expect(INDEX_HTML).toContain('<script>');
  });
});

describe.skipIf(process.platform === 'win32')('the gateway core\'s audit lines (spec §13.10) — cloud mode is Linux-only (spec §13)', () => {
  let k: Kit;
  const clock = manualClock();
  beforeAll(async () => {
    k = await startKit({ modules: [testModule], clock });
  });
  afterAll(async () => {
    await k.close();
  });
  beforeEach(() => {
    k.audit.entries.length = 0;
    k.audit.fail = false;
    k.sup.seen.length = 0;
  });
  const refused = () => k.audit.entries.filter((e) => e.event === 'request-refused');
  const json = { 'content-type': 'application/json' };

  it('request-refused: at most one a minute per session, or per IP when signed out', async () => {
    const post = (headers: Record<string, string>, cookie?: string) => request(k, { method: 'POST', path: '/_/api/things/1', cookie, headers: { ...json, ...headers }, body: '{}' });
    expect((await post({}, 'skmp-cookie')).status).toBe(403);
    expect((await post({ origin: 'https://evil.example' }, 'skmp-cookie')).status).toBe(403);
    expect((await post({ 'x-halugraph-client-ip': '198.51.100.7' })).status).toBe(403);
    expect((await post({ 'x-halugraph-client-ip': '198.51.100.7', origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ 'x-halugraph-client-ip': '198.51.100.8' })).status).toBe(403);
    expect(refused().map((e) => [e.actor?.login ?? null, e.ip, e.reason])).toEqual([
      ['skmp', expect.any(String), 'origin-missing'],
      [null, '198.51.100.7', 'origin-missing'],
      [null, '198.51.100.8', 'origin-missing'],
    ]);
    clock.advance(59_000);
    expect((await post({}, 'skmp-cookie')).status).toBe(403);
    expect(refused()).toHaveLength(3);
    clock.advance(1_000);
    expect((await request(k, { path: '/_/api/me', cookie: 'skmp-cookie', headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect(refused().at(-1)).toMatchObject({ actor: { id: 1, login: 'skmp' }, result: 'refused', reason: 'fetch-site-cross-site' });
  });

  it('thousands of refused requests from fresh interface ids of one /64 and from fresh /64s of one /48 write a bounded number of lines; memory stays bounded (round 5)', async () => {
    clock.advance(120_000);
    const rng = makeRng(5201);
    const hex = (n: number) => n.toString(16);
    const evil = (ip: string) => request(k, { method: 'POST', path: '/_/api/logout', headers: { ...json, origin: 'https://evil.test', 'x-halugraph-client-ip': ip }, body: '{}' });
    const flood = async (ips: string[]) => {
      const statuses: number[] = [];
      for (let i = 0; i < ips.length; i += 50) statuses.push(...(await Promise.all(ips.slice(i, i + 50).map(async (ip) => (await evil(ip)).status))));
      return statuses;
    };
    const one64 = Array.from({ length: 1500 }, () => `2001:db8:64:1:${hex(rng.int(0x10000))}:${hex(rng.int(0x10000))}:${hex(rng.int(0x10000))}:${hex(1 + rng.int(0xfffe))}`);
    const one48 = Array.from({ length: 1500 }, (_, i) => `2001:db8:48:${hex(i)}::${hex(1 + rng.int(0xfffe))}`);
    expect((await flood([...one64, ...one48])).every((s) => s === 403)).toBe(true);
    // a WebSocket upgrade refused the same way goes through the same bound
    for (let i = 0; i < 20; i++) {
      const err = (await openWs(k, { path: '/skmp/synth/ws', origin: 'https://evil.test', headers: { 'x-halugraph-client-ip': `2001:db8:65:1::${hex(i + 1)}` } }).catch((e: unknown) => e)) as { status: number };
      expect(err.status).toBe(403);
    }
    await vi.waitFor(() => expect(k.gw.refusalStats().inFlight).toBe(0));
    // one line for the /64, five for the /48 (at most 3 of them from its first /56); the rest are counted
    const lines = refused();
    expect(lines.filter((e) => (e.ip ?? '').startsWith('2001:db8:64:1:'))).toHaveLength(1);
    expect(lines.filter((e) => (e.ip ?? '').startsWith('2001:db8:48:'))).toHaveLength(5);
    expect(lines.filter((e) => (e.ip ?? '').startsWith('2001:db8:65:1:'))).toHaveLength(1);
    expect(lines).toHaveLength(7);
    const stats = k.gw.refusalStats();
    expect(stats).toMatchObject({ summaries: 1, counted: 1495, inFlight: 0 });
    expect(stats.keys).toBeLessThanOrEqual(10_000);
    // the minute ends in one summary line for the /48
    clock.advance(60_000);
    expect((await evil('203.0.113.77')).status).toBe(403);
    await vi.waitFor(() => expect(refused().filter((e) => e.ip === '2001:db8:48::/48')).toHaveLength(1));
    expect(refused().find((e) => e.ip === '2001:db8:48::/48')).toMatchObject({ actor: null, result: 'refused', reason: expect.stringMatching(/^aggregated: 1495 more refused request\(s\) from 2001:db8:48::\/48 in the minute from /) });
    expect(k.gw.refusalStats()).toMatchObject({ summaries: 0, counted: 0 });
  });

  it('an anonymous flood that uses up the minute\'s 60 lines never hides a signed-in user\'s refusal: written with its actor (round 6)', async () => {
    clock.advance(120_000);
    const hex = (n: number) => n.toString(16);
    const evil = (ip: string) => request(k, { method: 'POST', path: '/_/api/logout', headers: { ...json, origin: 'https://evil.test', 'x-halugraph-client-ip': ip }, body: '{}' });
    // 12 /48s × 6 /56s (5 lines each: the minute's 60), then 200 more /48s, counted
    const ips = [
      ...Array.from({ length: 72 }, (_, i) => `2001:db8:${hex(0x300 + Math.floor(i / 6))}:${hex((i % 6) * 0x100)}::1`),
      ...Array.from({ length: 200 }, (_, i) => `2001:db8:${hex(0x400 + i)}::1`),
    ];
    for (let i = 0; i < ips.length; i += 8) expect((await Promise.all(ips.slice(i, i + 8).map(evil))).every((r) => r.status === 403)).toBe(true);
    await vi.waitFor(() => expect(k.gw.refusalStats().inFlight).toBe(0));
    const strangers = () => refused().filter((e) => e.actor === null && !(e.reason ?? '').startsWith('aggregated:'));
    expect(strangers()).toHaveLength(60);
    clock.advance(30_000);
    expect((await request(k, { path: '/_/api/me', cookie: 'skmp-cookie', headers: { 'sec-fetch-site': 'cross-site', 'x-halugraph-client-ip': '2001:db8:aaaa::7' } })).status).toBe(403);
    await vi.waitFor(() =>
      expect(refused().at(-1)).toMatchObject({ actor: { id: 1, login: 'skmp' }, ip: '2001:db8:aaaa::7', target: '/_/api/me', result: 'refused', reason: 'fetch-site-cross-site' }),
    );
    // the strangers' count is theirs alone: 12 over their /48s' 5, 200 over the ceiling
    expect(k.gw.refusalStats().counted).toBe(212);
  });

  it('terminal-opened / terminal-closed with ids only, for terminal sockets (not the event socket)', async () => {
    const ws = await openWs(k, { path: '/skmp/synth/ws/terminal/t-42', cookie: 'skmp-cookie' });
    await vi.waitFor(() => expect(k.audit.entries.map((e) => e.event)).toEqual(['terminal-opened']));
    expect(k.audit.entries[0]).toMatchObject({ actor: { id: 1, login: 'skmp' }, target: 'synth/terminal/t-42', result: 'ok' });
    const c = closedWith(ws);
    ws.close(1000);
    await c;
    await vi.waitFor(() => expect(k.audit.entries.map((e) => e.event)).toEqual(['terminal-opened', 'terminal-closed']));
    expect(k.audit.entries[1]).toMatchObject({ target: 'synth/terminal/t-42', result: 'ok' });
    const events = await openWs(k, { path: '/skmp/synth/ws', cookie: 'skmp-cookie' });
    events.close(1000);
    await closedWith(events);
    expect(k.audit.entries.map((e) => e.event)).toEqual(['terminal-opened', 'terminal-closed']);
    expect(JSON.stringify(k.audit.entries)).not.toContain(TOKEN);
  });

  it('a terminal whose opening cannot be audited is refused (503) before the workspace is contacted', async () => {
    k.audit.fail = true;
    const err = (await openWs(k, { path: '/skmp/synth/ws/terminal/t-43', cookie: 'skmp-cookie' }).catch((e: unknown) => e)) as { status: number };
    expect(err.status).toBe(503);
    expect(k.sup.seen.filter((s) => s.method === 'UPGRADE')).toEqual([]);
    expect(k.logs.some((l) => /audit/.test(l))).toBe(true);
  });
});

/** The og pictures of the public-host tests: a real 1× / 2× pair in a folder with a space and a non-ASCII letter. */
async function ogFolder(files: Record<string, Buffer>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg og ü-'));
  for (const [name, bytes] of Object.entries(files)) await fs.writeFile(path.join(dir, name), bytes);
  return dir;
}

const without = (h: Answer['headers'], ...names: string[]) => Object.fromEntries(Object.entries(h).filter(([k]) => !['date', 'connection', 'keep-alive', ...names].includes(k)));

describe.skipIf(process.platform === 'win32')('the public host (spec §13.14): public files, the landing page, the default X-Robots-Tag — cloud mode is Linux-only (spec §13)', () => {
  const PNG1 = ogPng(1200, 630, 1);
  const PNG2 = ogPng(2400, 1260, 1);
  const H1 = ogHash(PNG1);
  const H2 = ogHash(PNG2);
  let k: Kit;
  let og: string;
  beforeAll(async () => {
    og = await ogFolder({ 'editor.png': PNG1, 'editor@2x.png': PNG2 });
    k = await startKit({ modules: [testModule], ogDir: og });
  });
  afterAll(async () => {
    await k.close();
    await fs.rm(og, { recursive: true, force: true });
  });
  beforeEach(() => {
    k.sup.seen.length = 0;
    k.rateRefuse.clear();
  });

  const P = 'https://halugraph.test';
  const FILES: { path: string; type: string; cache: string; corp: string; robots: boolean; body: Buffer }[] = [
    { path: '/robots.txt', type: 'text/plain; charset=utf-8', cache: 'public, max-age=3600', corp: 'same-origin', robots: true, body: Buffer.from(robotsTxt({ publicUrl: P })) },
    { path: '/sitemap.xml', type: 'application/xml; charset=utf-8', cache: 'public, max-age=3600', corp: 'same-origin', robots: true, body: Buffer.from(sitemapXml({ publicUrl: P, ogImageUrl: `${P}${ogImagePath(H1)}` })) },
    { path: '/favicon.svg', type: 'image/svg+xml', cache: 'public, max-age=86400', corp: 'cross-origin', robots: false, body: Buffer.from(SITE_ICON_SVG) },
    { path: '/favicon.ico', type: 'image/x-icon', cache: 'public, max-age=86400', corp: 'cross-origin', robots: false, body: Buffer.from(FAVICON_ICO_BASE64, 'base64') },
    { path: '/apple-touch-icon.png', type: 'image/png', cache: 'public, max-age=86400', corp: 'cross-origin', robots: false, body: Buffer.from(APPLE_TOUCH_ICON_PNG_BASE64, 'base64') },
    { path: '/apple-touch-icon-precomposed.png', type: 'image/png', cache: 'public, max-age=86400', corp: 'cross-origin', robots: false, body: Buffer.from(APPLE_TOUCH_ICON_PNG_BASE64, 'base64') },
    { path: ogImagePath(H1), type: 'image/png', cache: 'public, max-age=31536000, immutable', corp: 'cross-origin', robots: false, body: PNG1 },
    { path: ogImagePath(H2), type: 'image/png', cache: 'public, max-age=31536000, immutable', corp: 'cross-origin', robots: false, body: PNG2 },
  ];

  it('each public file: status, type, cache, CORP, nosniff, HSTS; x-robots-tag only on robots.txt and sitemap.xml; no cookie', async () => {
    for (const f of FILES) {
      const r = await request(k, { path: f.path });
      expect([f.path, r.status]).toEqual([f.path, 200]);
      expect(r.body.equals(f.body), f.path).toBe(true);
      expect(r.headers['content-type'], f.path).toBe(f.type);
      expect(r.headers['content-length'], f.path).toBe(String(f.body.length));
      expect(r.headers['cache-control'], f.path).toBe(f.cache);
      expect(r.headers['cross-origin-resource-policy'], f.path).toBe(f.corp);
      expect(r.headers['x-content-type-options'], f.path).toBe('nosniff');
      expect(r.headers['strict-transport-security'], f.path).toBe('max-age=31536000; includeSubDomains');
      expect(r.headers['x-robots-tag'], f.path).toBe(f.robots ? NOINDEX : undefined);
      expect(r.headers['set-cookie'], f.path).toBeUndefined();
    }
    expect((await request(k, { path: '/favicon.svg' })).headers['content-security-policy']).toBe("default-src 'none'");
  });

  it('HEAD: the same headers, no body; the query is ignored; another method → 405; a cross-site image fetch → 200; no session is read', async () => {
    const before = k.sessions.calls.get;
    const crossImage = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' };
    for (const f of FILES) {
      const get = await request(k, { path: f.path, cookie: 'skmp-cookie' });
      const head = await request(k, { method: 'HEAD', path: f.path, cookie: 'skmp-cookie' });
      expect(head.status, f.path).toBe(200);
      expect(head.body.length, f.path).toBe(0);
      expect(without(head.headers), f.path).toEqual(without(get.headers));
      const q = await request(k, { path: `${f.path}?x=1&utm_source=chat`, cookie: 'skmp-cookie' });
      expect([q.status, q.body.equals(f.body)], f.path).toEqual([200, true]);
      const post = await request(k, { method: 'POST', path: f.path, headers: { origin: k.origin, 'content-type': 'application/json' }, body: '{}' });
      expect([f.path, post.status, post.headers.allow]).toEqual([f.path, 405, 'GET, HEAD']);
      const cross = await request(k, { path: f.path, headers: crossImage });
      expect([f.path, cross.status, cross.body.equals(f.body)]).toEqual([f.path, 200, true]);
      // a POST from another site is still refused by the request checks
      expect((await request(k, { method: 'POST', path: f.path, headers: { ...crossImage, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' })).status, f.path).toBe(403);
    }
    expect(k.sessions.calls.get).toBe(before);
    expect(k.sup.seen).toEqual([]);
  });

  it('the og route: another 16-hex name → 302 to the 1× picture (no-store, no x-robots-tag); a garbage name → the 404 page (noindex)', async () => {
    for (const other of ['0000000000000000', 'abcdefabcdefabcd']) {
      const r = await request(k, { path: `${ogImagePath(other)}?v=2` });
      expect([r.status, r.headers.location, r.headers['cache-control']]).toEqual([302, ogImagePath(H1), 'no-store']);
      expect(r.headers['x-robots-tag']).toBeUndefined();
      expect(r.body.length).toBe(0);
    }
    for (const p of ['/_/og/', '/_/og/editor-.png', '/_/og/editor-../x.png', `/_/og/editor-${H1}.png.map`, `/_/og/editor-${H1.toUpperCase()}.png`, `/_/og/editor-${H1}.png/`, '/_/og/editor.png', '/og/editor.png']) {
      const r = await request(k, { path: p });
      expect([p, r.status]).toEqual([p, 404]);
      expect(r.headers['x-robots-tag'], p).toBe(NOINDEX);
    }
    for (const p of ['/ROBOTS.TXT', '/robots.txt/', '/Favicon.ico']) expect((await request(k, { path: p })).status, p).toBe(404);
  });

  it('the landing page: the hashed picture (absolute URLs), srcset with the 2× one, the public CSP, indexable, no-store', async () => {
    const r = await request(k, { path: '/' });
    expect(r.status).toBe(200);
    expect(r.headers['content-security-policy']).toBe(PUBLIC_PAGE_CSP);
    expect(r.headers['x-robots-tag']).toBeUndefined();
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.text).toContain(shareTags({ publicUrl: P, ogImageUrl: `${P}${ogImagePath(H1)}`, page: 'landing' }));
    expect(r.text).toContain(`<img class="shot" src="${P}${ogImagePath(H1)}" srcset="${P}${ogImagePath(H1)} 1200w, ${P}${ogImagePath(H2)} 2400w"`);
    expect(r.text).toContain('"softwareVersion":"0.7.0"');
    expect(r.text).toContain('<p class="muted">halugraph 0.7.0</p>');
    // what the page names is what the gateway serves
    const url = new URL(/<meta property="og:image" content="([^"]+)">/.exec(r.text)![1]);
    expect(url.origin).toBe(P);
    const img = await request(k, { path: url.pathname });
    expect([img.status, img.body.equals(PNG1)]).toEqual([200, true]);
    // HEAD: the same headers
    const head = await request(k, { method: 'HEAD', path: '/' });
    expect(without(head.headers)).toEqual(without(r.headers));
    expect(head.body.length).toBe(0);
    // signed in: the same answer, indexable too (it never depends on the session)
    const signedIn = await request(k, { path: '/', cookie: 'skmp-cookie' });
    expect(without(signedIn.headers)).toEqual(without(r.headers));
    expect(signedIn.text).toBe(r.text);
  });

  it('default deny: every other answer of the public host carries X-Robots-Tag: noindex, nofollow', async () => {
    const answers: [string, Answer][] = [
      ['health', await request(k, { path: '/_/health' })],
      ['api 401', await request(k, { path: '/_/api/me' })],
      ['api 200', await request(k, { path: '/_/api/me', cookie: 'anna-cookie' })],
      ['404 page', await request(k, { path: '/_/nothing' })],
      ['bad request', await request(k, { path: '/%2e%2e/etc' })],
      ['301 login case', await request(k, { path: '/SKMP/synth/' })],
      ['signed out 302', await request(k, { path: '/skmp/' })],
      ['auth route', await request(k, { path: '/_/auth/login?return=%2F' })],
      ['dash file', await request(k, { path: '/_/dash/assets/dash.js' })],
      ['ui file', await request(k, { path: '/_/ui/0.7.0/assets/index-abc.js' })],
      ['dashboard', await request(k, { path: '/anna/', cookie: 'anna-cookie' })],
      ['admin', await request(k, { path: '/_/admin/', cookie: 'skmp-cookie' })],
      ['project page', await request(k, { path: '/skmp/synth/', cookie: 'skmp-cookie' })],
      ['proxied api', await request(k, { path: '/skmp/synth/api/state', cookie: 'skmp-cookie' })],
      ['access removed', await request(k, { path: '/eve/', cookie: 'eve-cookie' })],
      ['405 on /', await request(k, { method: 'DELETE', path: '/', headers: { origin: k.origin, 'content-type': 'application/json' } })],
      ['OPTIONS', await request(k, { method: 'OPTIONS', path: '/' })],
      ['cross-site refusal', await request(k, { path: '/_/api/me', headers: { 'sec-fetch-site': 'cross-site' } })],
    ];
    for (const [what, r] of answers) expect([what, r.headers['x-robots-tag']]).toEqual([what, NOINDEX]);
    expect(answers.map(([w, r]) => `${w} ${r.status}`)).toEqual([
      'health 200',
      'api 401 401',
      'api 200 200',
      '404 page 404',
      'bad request 400',
      '301 login case 301',
      'signed out 302 302',
      'auth route 200',
      'dash file 200',
      'ui file 200',
      'dashboard 200',
      'admin 200',
      'project page 200',
      'proxied api 200',
      'access removed 403',
      '405 on / 405',
      'OPTIONS 405',
      'cross-site refusal 403',
    ]);
  });

  it('only the public host: the www. 301 and another host\'s 421 carry no X-Robots-Tag (published-site hosts will have none either)', async () => {
    const w = await request(k, { path: '/x', host: 'www.halugraph.test' });
    expect(w.status).toBe(301);
    expect(w.headers['x-robots-tag']).toBeUndefined();
    const other = await request(k, { path: '/', host: 'evil.example' });
    expect(other.status).toBe(421);
    expect(other.headers['x-robots-tag']).toBeUndefined();
  });

  it('the preview host\'s robots.txt is its own fixed answer, never the public host\'s (spec §13.14 Preview hosts)', async () => {
    const r = await request(k, { path: '/robots.txt', host: 'zzzzzzzzzzzzzzzz.preview.test' });
    expect([r.status, r.text]).toEqual([200, PREVIEW_ROBOTS_TXT]);
    expect(r.headers['x-robots-tag']).toBe(NOINDEX);
  });
});

describe.skipIf(process.platform === 'win32')('the og pictures at start (spec §13.14 Source) — cloud mode is Linux-only (spec §13)', () => {
  it('a -dev release serves its picture as immutable too (the URL names the content)', async () => {
    const png = ogPng(1200, 630, 3);
    const og = await ogFolder({ 'editor.png': png });
    const k = await startKit({ ogDir: og, config: { version: '0.7.0-dev' } });
    try {
      const r = await request(k, { path: ogImagePath(ogHash(png)) });
      expect([r.status, r.headers['cache-control']]).toEqual([200, 'public, max-age=31536000, immutable']);
      expect(k.logs).toContainEqual('gateway: no 2× picture (editor@2x.png is missing)');
      // 1× only: no srcset on the landing page
      const l = await request(k, { path: '/' });
      expect(l.text).toContain(`<img class="shot" src="https://halugraph.test${ogImagePath(ogHash(png))}" width="1200"`);
      expect(l.text).not.toContain('srcset');
    } finally {
      await k.close();
      await fs.rm(og, { recursive: true, force: true });
    }
  });

  it('a broken picture → the gateway still starts, says why, and has no picture: the og route 404s, the pages and the sitemap name none', async () => {
    const og = await ogFolder({ 'editor.png': Buffer.from('not a picture'), 'editor@2x.png': ogPng(2400, 1260) });
    const k = await startKit({ ogDir: og });
    try {
      expect(k.logs).toContainEqual(expect.stringMatching(/^gateway: no link-preview picture \(editor\.png is not a PNG/));
      expect((await request(k, { path: '/_/health' })).status).toBe(200);
      expect((await request(k, { path: ogImagePath(ogHash(ogPng(2400, 1260))) })).status).toBe(404);
      const l = await request(k, { path: '/' });
      expect(l.text).not.toMatch(/<img|og:image|\/_\/og\//);
      expect((await request(k, { path: '/sitemap.xml' })).text).not.toContain('image:image');
    } finally {
      await k.close();
      await fs.rm(og, { recursive: true, force: true });
    }
  });

  it('no og folder (the sources\' default): no picture and no log line; a missing folder that was named → the reason', async () => {
    const k = await startKit({});
    try {
      expect(k.logs.filter((l) => /picture/.test(l))).toEqual([]);
      expect((await request(k, { path: ogImagePath('0123456789abcdef') })).status).toBe(404);
      const l = await request(k, { path: '/' });
      expect(l.text).not.toMatch(/<img|og:image/);
      expect(l.text).toContain('<meta name="twitter:card" content="summary">');
    } finally {
      await k.close();
    }
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg no og ü-'));
    const missing = path.join(parent, 'no such ✨ folder');
    const k2 = await startKit({ ogDir: missing });
    try {
      expect(k2.logs).toContainEqual(`gateway: no link-preview picture (the folder ${missing} does not exist)`);
    } finally {
      await k2.close();
      await fs.rm(parent, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === 'win32')('the password-mode sign-in page\'s share tags (spec §13.14 The sign-in page) — cloud mode is Linux-only (spec §13)', () => {
  const REAL_DASH = fs.readFile(path.join(__dirname, '..', '..', 'dashboard', 'index.html'), 'utf8');
  const PNG1 = ogPng(1200, 630, 5);
  let k: Kit;
  let og: string;
  beforeAll(async () => {
    og = await ogFolder({ 'editor.png': PNG1 });
    // the real dashboard template: its <meta charset> and its theme script
    k = await startKit({ config: { auth: 'password', github: { ...INERT_GITHUB } }, defaultDeps: ['github'], dashHtml: await REAL_DASH, ogDir: og });
  });
  afterAll(async () => {
    await k.close();
    await fs.rm(og, { recursive: true, force: true });
  });
  const hashesOf = (r: Answer) => String(r.headers['content-security-policy']).match(/'sha256-[^']+'/g) ?? [];

  it('GET /_/signin: the tags right after <meta charset="UTF-8" /> (still in the first 1024 bytes), its own <title>, noindex', async () => {
    const r = await request(k, { path: '/_/signin?return=%2F' });
    expect(r.status).toBe(200);
    const charset = '<meta charset="UTF-8" />';
    const at = r.text.indexOf(charset);
    expect(at).toBeGreaterThan(0);
    expect(Buffer.byteLength(r.text.slice(0, at + charset.length))).toBeLessThanOrEqual(1024);
    const tags = shareTags({ publicUrl: 'https://halugraph.test', ogImageUrl: `https://halugraph.test${ogImagePath(ogHash(PNG1))}`, page: 'signin' });
    expect(r.text.slice(at + charset.length, at + charset.length + tags.length)).toBe(tags);
    expect(r.text.match(/<title>[^<]*<\/title>/g)).toEqual(['<title>Sign in — halugraph</title>']);
    expect(r.text).not.toMatch(/GitHub|rel="canonical"|application\/ld\+json/);
    expect(r.headers['x-robots-tag']).toBe(NOINDEX);
    expect(r.headers['cache-control']).toBe('no-store');
    const head = await request(k, { method: 'HEAD', path: '/_/signin' });
    expect(without(head.headers)).toEqual(without(r.headers));
    // the dashboard pages themselves keep the template as it is
    const dash = await request(k, { path: '/skmp/', cookie: 'skmp-cookie' });
    expect(dash.text).not.toContain('og:title');
    expect(dash.text).toContain('<title>halugraph</title>');
  });

  it('the CSP is unchanged: the same script hashes as the dashboard\'s, the theme script\'s among them', async () => {
    const signin = await request(k, { path: '/_/signin' });
    const dash = await request(k, { path: '/skmp/', cookie: 'skmp-cookie' });
    const theme = /<script>([\s\S]*?)<\/script>/.exec(await REAL_DASH)![1];
    expect(hashesOf(signin)).toEqual([sha(theme)]);
    expect(hashesOf(dash)).toEqual(hashesOf(signin));
    expect(signin.headers['content-security-policy']).toBe(dash.headers['content-security-policy']);
  });

  it('the page title is the one SignInPage sets (src/dashboard/SignInPage.tsx, read as text): the tab title never changes', async () => {
    const tsx = await fs.readFile(path.join(__dirname, '..', '..', 'dashboard', 'SignInPage.tsx'), 'utf8');
    expect(tsx).toContain("document.title = BRAND.text('signIn.title');");
    expect(BRAND.text('signIn.title')).toBe('Sign in — halugraph');
  });

  describe('(sign-up) with signup: in cloud.yaml', () => {
    const kits: Kit[] = [];
    const start = async (signup: ReturnType<typeof signupConfig> | null) => {
      const kit = await startKit({ config: { auth: 'password', github: { ...INERT_GITHUB }, signup }, defaultDeps: ['github'], dashHtml: await REAL_DASH, ogDir: og });
      kits.push(kit);
      return kit;
    };
    afterEach(async () => {
      for (const kit of kits.splice(0)) await kit.close();
    });
    const META = (state: string, gb = 5) => `<meta name="halugraph-signup" content="${state}" data-storage-gb="${gb}">`;

    it('without it: /_/signup is a 404, and the landing page, the sign-in page and robots.txt are byte for byte as before', async () => {
      const off = await start(null);
      for (const cookie of [undefined, 'anna-cookie']) expect((await request(off, { path: '/_/signup', ...(cookie ? { cookie } : {}) })).status).toBe(404);
      for (const p of ['/', '/_/signin', '/robots.txt']) {
        const [a, b] = [await request(off, { path: p }), await request(k, { path: p })];
        expect(a.text, p).toBe(b.text);
        expect(a.text, p).not.toMatch(/CD-Key|signup/);
      }
    });

    it('open: GET / HEAD /_/signup is the dashboard build with its own title and tags, and says open and the storage; so does the sign-in page', async () => {
      const on = await start(signupConfig({ limits: { quotaGb: 7 } }));
      const r = await request(on, { path: '/_/signup?return=%2F' });
      expect(r.status).toBe(200);
      const tags = shareTags({ publicUrl: 'https://halugraph.test', ogImageUrl: `https://halugraph.test${ogImagePath(ogHash(PNG1))}`, page: 'signup' });
      expect(r.text).toContain(`<meta charset="UTF-8" />${tags}\n${META('open', 7)}`);
      expect(r.text.match(/<title>[^<]*<\/title>/g)).toEqual([`<title>${SIGN_UP_PAGE_TITLE}</title>`]);
      expect(r.headers['x-robots-tag']).toBe(NOINDEX);
      expect(r.headers['cache-control']).toBe('no-store');
      const signin = await request(on, { path: '/_/signin' });
      expect(r.headers['content-security-policy']).toBe(signin.headers['content-security-policy']);
      expect(signin.text).toContain(META('open', 7));
      expect((await request(on, { method: 'HEAD', path: '/_/signup' })).status).toBe(200);
      const landing = await request(on, { path: '/' });
      expect(landing.text).toContain('Have a CD-Key? <a href="/_/signup" rel="nofollow">Sign up</a>');
      expect(landing.text).not.toContain('halugraph-signup');
      expect((await request(on, { path: '/robots.txt' })).text).toContain('\nAllow: /_/signup\n');
      expect((await request(on, { path: '/skmp/', cookie: 'skmp-cookie' })).text).not.toContain('halugraph-signup');
    });

    it('closed: the page is there and says so; the landing page does not link it', async () => {
      const closed = await start(signupConfig({ open: false }));
      expect((await request(closed, { path: '/_/signup' })).text).toContain(META('closed'));
      expect((await request(closed, { path: '/_/signin' })).text).toContain(META('closed'));
      expect((await request(closed, { path: '/' })).text).toBe((await request(k, { path: '/' })).text);
    });

    it('signed in → 302 to the account; nothing deeper; no form target', async () => {
      const on = await start(signupConfig());
      for (const [p, location] of [['/_/signup', '/anna/'], ['/_/signup?return=%2Fanna%2Fx%2F', '/anna/x/'], ['/_/signup?return=%2F_%2Fsignup', '/anna/']]) {
        const r = await request(on, { path: p, cookie: 'anna-cookie' });
        expect([r.status, r.headers.location, r.headers['cache-control'], r.headers['referrer-policy']]).toEqual([302, location, 'no-store', 'no-referrer']);
      }
      for (const p of ['/_/signup/', '/_/signup/x', '/_/signup.html']) expect((await request(on, { path: p })).status, p).toBe(404);
      const post = await request(on, { method: 'POST', path: '/_/signup', headers: { origin: 'https://halugraph.test', 'content-type': 'application/json' }, body: '{}' });
      expect(post.status).toBe(404);
    });

    it('POST /_/auth/signup from another site, without Origin or as a form is refused before the route', async () => {
      const on = await start(signupConfig());
      const body = '{"key":"x","login":"bob","password":"p"}';
      const send = (headers: Record<string, string>) => request(on, { method: 'POST', path: '/_/auth/signup', headers, body });
      expect((await send({ origin: 'https://evil.example', 'content-type': 'application/json' })).status).toBe(403);
      expect((await send({ 'content-type': 'application/json' })).status).toBe(403);
      expect((await send({ origin: 'https://halugraph.test', 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' })).status).toBe(403);
      expect((await send({ origin: 'https://halugraph.test', 'content-type': 'text/plain' })).status).toBe(415);
    });

    it('the title is the one SignUpPage sets', async () => {
      expect(await fs.readFile(path.join(__dirname, '..', '..', 'dashboard', 'SignUpPage.tsx'), 'utf8')).toContain("document.title = BRAND.text('signUp.title');");
      expect(BRAND.text('signUp.title')).toBe(SIGN_UP_PAGE_TITLE);
    });
  });

  it('robots.txt allows /_/signin in password mode', async () => {
    expect((await request(k, { path: '/robots.txt' })).text).toBe(robotsTxt({ publicUrl: 'https://halugraph.test', auth: 'password' }));
  });
});

describe.skipIf(process.platform === 'win32')('(installers) the downloads (spec §13.14 Downloads, What is public) — cloud mode is Linux-only (spec §13)', () => {
  const P = 'https://halugraph.test';
  let root: string;
  let t: TestDownloads;
  let k: Kit;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg gw downloads ü-'));
    t = await writeTestDownloads(path.join(root, 'downloads ✨'), { sizes: REALISTIC_PACKAGE_SIZES });
    k = await startKit({ modules: [testModule], downloadsDir: t.dir, downloadKeys: [t.key.key] });
  });
  afterAll(async () => {
    await k.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    k.sup.seen.length = 0;
    k.rateRefuse.clear();
  });

  const pkg = (kind: string) => t.files.find((f) => f.kind === kind)!;
  const dlPath = (f: { sha256: string; name: string }) => `/_/dl/${f.sha256.slice(0, 16)}/${f.name}`;
  const rows = () => [
    { path: '/install.sh', body: pkg('install-sh').bytes, headers: { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': 'inline', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' } },
    { path: '/_/dl/latest.json', body: t.manifestBytes, headers: { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' } },
    { path: '/_/dl/latest.json.sig', body: Buffer.from(t.signature!), headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } },
    ...['windows-setup', 'windows', 'macos', 'linux'].map((kind) => ({
      path: dlPath(pkg(kind)),
      body: pkg(kind).bytes,
      headers: {
        'content-type': kind === 'windows-setup' ? 'application/vnd.microsoft.portable-executable' : 'application/gzip',
        'content-disposition': `attachment; filename="${pkg(kind).name}"`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'public, max-age=31536000, immutable',
      },
    })),
  ];

  it('every row of the Answers table: its type and headers, content-length, noindex, HSTS, no cookie; no session is read', async () => {
    const before = k.sessions.calls.get;
    for (const row of rows()) {
      const r = await request(k, { path: row.path });
      expect([row.path, r.status, r.body.equals(row.body)]).toEqual([row.path, 200, true]);
      expect(without(r.headers), row.path).toEqual({
        ...row.headers,
        'content-length': String(row.body.length),
        'x-robots-tag': NOINDEX,
        'strict-transport-security': 'max-age=31536000; includeSubDomains',
      });
    }
    expect(k.sessions.calls.get).toBe(before);
    expect(k.sup.seen).toEqual([]);
  });

  it('/_/download: the page (no script, PUBLIC_PAGE_CSP, noindex, no-store), the same signed in or out; it lists every file with its SHA-256', async () => {
    const out = await request(k, { path: '/_/download' });
    const inn = await request(k, { path: '/_/download', cookie: 'anna-cookie' });
    expect([out.status, inn.status]).toEqual([200, 200]);
    expect(inn.text).toBe(out.text);
    expect(out.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(out.headers['content-security-policy']).toBe(PUBLIC_PAGE_CSP);
    expect(out.headers['x-robots-tag']).toBe(NOINDEX);
    expect(out.headers['cache-control']).toBe('no-store');
    expect(out.text).not.toMatch(/<script/i);
    for (const f of t.files) expect(out.text, f.name).toContain(f.sha256);
    expect(out.text).toContain(`<a href="${dlPath(pkg('windows-setup'))}" download>${pkg('windows-setup').name}</a>`);
    expect(out.text).toContain('Files of 0.7.0-abc1234');
  });

  it('HEAD: the same headers, no body; the query is ignored; another method → 405 Allow: GET, HEAD', async () => {
    for (const row of [...rows(), { path: '/_/download', body: null }]) {
      const get = await request(k, { path: row.path });
      const head = await request(k, { method: 'HEAD', path: row.path });
      expect([row.path, head.status, head.body.length]).toEqual([row.path, 200, 0]);
      expect(without(head.headers), row.path).toEqual(without(get.headers));
      const q = await request(k, { path: `${row.path}?utm_source=readme` });
      expect([row.path, q.status, q.body.equals(get.body)]).toEqual([row.path, 200, true]);
      const post = await request(k, { method: 'POST', path: row.path, headers: { origin: k.origin, 'content-type': 'application/json' }, body: '{}' });
      expect([row.path, post.status, post.headers.allow]).toEqual([row.path, 405, 'GET, HEAD']);
    }
  });

  it('a link from another site downloads (Fetch Metadata: a public file), a POST from there is still refused', async () => {
    const setup = dlPath(pkg('windows-setup'));
    for (const h of [
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'empty' },
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
    ]) {
      const r = await request(k, { path: setup, headers: h });
      expect([h['sec-fetch-mode'], r.status, r.body.equals(pkg('windows-setup').bytes)]).toEqual([h['sec-fetch-mode'], 200, true]);
      expect((await request(k, { path: '/install.sh', headers: h })).status).toBe(200);
    }
    const post = await request(k, { method: 'POST', path: setup, headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
    expect(post.status).toBe(403);
  });

  it('any other path under /_/dl/ → 302 /_/download, no-store (an older release\'s file, another hash, install.sh by hash)', async () => {
    for (const p of [`/_/dl/0000000000000000/${pkg('linux').name}`, '/_/dl/0123456789abcdef/halugraph-0.6.0-0ld0000-linux.tar.gz', dlPath(pkg('install-sh')), '/_/dl/nothing']) {
      const r = await request(k, { path: p });
      expect([p, r.status, r.headers.location, r.headers['cache-control']]).toEqual([p, 302, '/_/download', 'no-store']);
      expect(r.body.length).toBe(0);
    }
  });

  it('the landing page shows the downloads, and its Windows link serves the bytes the manifest names', async () => {
    const r = await request(k, { path: '/' });
    expect(r.status).toBe(200);
    expect(r.headers['content-security-policy']).toBe(PUBLIC_PAGE_CSP);
    expect(r.text).toContain('<section class="downloads" aria-labelledby="dl">');
    expect(r.text).toContain(`<code class="cmd">curl -fsSL ${P.replace('://', '://<wbr>')}<wbr>/install.sh | sh</code>`);
    expect(r.text).toContain('Windows 10 / 11 · 3.4 MB · installs for your user, no admin rights');
    const href = /<a class="button" href="([^"]+)" download>/.exec(r.text)![1];
    const manifest = JSON.parse(t.manifestBytes.toString('utf8')) as { files: { kind: string; sha256: string; size: number }[] };
    const setup = manifest.files.find((f) => f.kind === 'windows-setup')!;
    const got = await request(k, { path: href });
    expect([got.status, got.body.length, createHash('sha256').update(got.body).digest('hex')]).toEqual([200, setup.size, setup.sha256]);
    expect(r.text.indexOf('class="downloads"')).toBeLessThan(r.text.indexOf('<p class="or">'));
    expect(r.text.indexOf('<p class="or">')).toBeLessThan(r.text.indexOf('<p class="cta">'));
  });

  it('nothing to say on a good start; the default folder is named in no log line', () => {
    expect(k.logs.filter((l) => /download/i.test(l))).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('(installers) the downloads refused or absent (spec §13.14 Downloads) — cloud mode is Linux-only (spec §13)', () => {
  let root: string;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg gw no downloads ü-'));
  });
  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const PATHS = ['/_/download', '/install.sh', '/_/dl/latest.json', '/_/dl/latest.json.sig', '/_/dl/0123456789abcdef/halugraph-0.7.0-abc1234-windows-setup.exe', '/_/dl/x'];

  async function expectNone(k: Kit, t: TestDownloads | null) {
    for (const p of [...PATHS, ...(t ? t.files.map((f) => `/_/dl/${f.sha256.slice(0, 16)}/${f.name}`) : [])]) {
      const r = await request(k, { path: p });
      expect([p, r.status]).toEqual([p, 404]);
      expect(r.headers['x-robots-tag'], p).toBe(NOINDEX);
      expect(r.text, p).toContain('There is nothing here.');
    }
    const l = await request(k, { path: '/' });
    expect(l.text).not.toMatch(/class="downloads"|class="or"|install\.sh|\/_\/download/);
  }

  it('none from the sources (no --downloads-dir): exactly today\'s pages, no log line', async () => {
    const k = await startKit({});
    try {
      await expectNone(k, null);
      expect(k.logs.filter((l) => /download/i.test(l))).toEqual([]);
    } finally {
      await k.close();
    }
  });

  it('a refused folder (a key that is not trusted): the reason in the log, nothing served, the landing page as without', async () => {
    const t = await writeTestDownloads(path.join(root, 'untrusted'), { signWith: testReleaseKey('a key nobody trusts') });
    const k = await startKit({ downloadsDir: t.dir, downloadKeys: [t.key.key] });
    try {
      expect(k.logs).toContainEqual(`gateway: no downloads (signed with an unknown key ${testReleaseKey('a key nobody trusts').key.id})`);
      await expectNone(k, t);
    } finally {
      await k.close();
    }
  });

  it('a damaged file: the reason in the log; a missing folder that was named: the reason', async () => {
    const t = await writeTestDownloads(path.join(root, 'damaged'));
    await fs.writeFile(path.join(t.dir, t.files[3].name), 'short');
    const k = await startKit({ downloadsDir: t.dir, downloadKeys: [t.key.key] });
    try {
      expect(k.logs).toContainEqual(`gateway: no downloads (${t.files[3].name} has 5 bytes, the manifest says ${t.files[3].size})`);
      await expectNone(k, t);
    } finally {
      await k.close();
    }
    const missing = path.join(root, 'no such ✨ folder');
    const k2 = await startKit({ downloadsDir: missing, downloadKeys: [t.key.key] });
    try {
      expect(k2.logs).toContainEqual(`gateway: no downloads (the folder ${missing} does not exist)`);
    } finally {
      await k2.close();
    }
  });

  it('the keys by default: RELEASE_KEYS, plus HALUGRAPH_UPDATE_KEYS from the sources (the gateway runs from them here)', async () => {
    const t = await writeTestDownloads(path.join(root, 'by env'));
    const k = await startKit({ downloadsDir: t.dir, env: { HALUGRAPH_UPDATE_KEYS: t.key.key.publicKey } });
    try {
      expect(k.logs.filter((l) => /download/i.test(l))).toEqual([]);
      expect((await request(k, { path: '/install.sh' })).status).toBe(200);
    } finally {
      await k.close();
    }
    const k2 = await startKit({ downloadsDir: t.dir, env: {} });
    try {
      expect(k2.logs).toContainEqual(`gateway: no downloads (signed with an unknown key ${t.key.key.id})`);
    } finally {
      await k2.close();
    }
  });
});

describe.skipIf(process.platform === 'win32')('(installers) the downloads data block: the dashboard pages only, never the sign-in page (spec §13.14 The sign-in page) — cloud mode is Linux-only (spec §13)', () => {
  const REAL_DASH = fs.readFile(path.join(__dirname, '..', '..', 'dashboard', 'index.html'), 'utf8');
  let root: string;
  let t: TestDownloads;
  let k: Kit;
  let plain: Kit;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg gw signin dl ü-'));
    t = await writeTestDownloads(path.join(root, 'downloads'));
    const pw = { config: { auth: 'password' as const, github: { ...INERT_GITHUB } }, defaultDeps: ['github' as const], dashHtml: await REAL_DASH };
    k = await startKit({ ...pw, downloadsDir: t.dir, downloadKeys: [t.key.key] });
    plain = await startKit(pw);
  });
  afterAll(async () => {
    await k.close();
    await plain.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const hashesOf = (r: Answer) => String(r.headers['content-security-policy']).match(/'sha256-[^']+'/g) ?? [];
  const block = () => {
    const setup = t.files[0];
    return downloadsDataBlock({ windows: { href: `/_/dl/${setup.sha256.slice(0, 16)}/${setup.name}`, size: setup.size }, installSh: 'https://halugraph.test/install.sh', all: '/_/download', macosPreview: MACOS_PREVIEW });
  };

  it('the sign-in page shows only the sign-in: no data block with downloads installed — the same bytes and CSP as without them', async () => {
    const r = await request(k, { path: '/_/signin?return=%2F' });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain('hlg-downloads');
    expect(r.text).not.toContain(block());
    // the share tags still right after <meta charset>, the page's own hashes (the template's: nothing scripted added)
    const charset = '<meta charset="UTF-8" />';
    const tags = shareTags({ publicUrl: 'https://halugraph.test', ogImageUrl: null, page: 'signin' });
    expect(r.text).toContain(`${charset}${tags}`);
    expect(hashesOf(r)).toEqual(inlineScriptHashes(r.text));
    const without_ = await request(plain, { path: '/_/signin?return=%2F' });
    expect(r.text).toBe(without_.text);
    expect(r.headers['content-security-policy']).toBe(without_.headers['content-security-policy']);
    // HEAD: the same headers
    const head = await request(k, { method: 'HEAD', path: '/_/signin' });
    expect(without(head.headers)).toEqual(without(await request(k, { path: '/_/signin' }).then((g) => g.headers)));
  });

  it('the dashboard pages carry the block (the account card\'s link to /_/download shows only with downloads), hashed after the injection', async () => {
    for (const p of ['/skmp/', '/_/admin/']) {
      const dash = await request(k, { path: p, cookie: 'skmp-cookie' });
      expect(dash.status, p).toBe(200);
      expect(dash.text.split('id="hlg-downloads"'), p).toHaveLength(2);
      expect(dash.text, p).toContain(block());
      expect(dash.text, p).not.toContain('og:title');
      expect(hashesOf(dash), p).toEqual(inlineScriptHashes(dash.text));
      // what the page reads back is a DownloadsBlock
      const json = /<script type="application\/json" id="hlg-downloads">([^<]*)<\/script>/.exec(dash.text)![1];
      expect(parseDownloadsBlock(JSON.parse(json)), p).not.toBeNull();
      const plainDash = await request(plain, { path: p, cookie: 'skmp-cookie' });
      expect(plainDash.text, p).not.toContain('hlg-downloads');
      expect(hashesOf(dash), p).toHaveLength(hashesOf(plainDash).length + 1);
    }
  });
});
