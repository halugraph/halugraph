/**
 * Preview access on the gateway in process (spec §13.7 Preview access): the preview host's answers without and with
 * the access cookie, the callback, the denied page, the main site's hand-off and the completion — a real gateway
 * (`startKit`: fakes with call counters, a fake supervisor) — and the handler's CPU budget with fakes and no network.
 */
import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { safeReturnPath } from '../auth/loginRecords';
import { manualClock } from '../testing/serviceFakes';
import { apiRoutes } from './apiRoutes';
import { previewPageCsp } from './csp';
import { createPreviewService, handlePreviewRequest, previewServiceFor, type PreviewService } from './previewHost';
import { PREVIEW_COOKIE_LIFETIME_MS, RETIRING_WORKER } from './previewAccess';
import { cloudConfig, request, startKit, type Answer, type Kit } from './serverTestKit';

const linuxOnly = process.platform === 'win32';
const SYNTH = 'abcdefghijklmnop'; // skmp's synth
const DRUMS = 'bbbbbbbbbbbbbbbb'; // skmp's drums
const ANNAS = 'cccccccccccccccc'; // anna's synth
const UNKNOWN = 'zzzzzzzzzzzzzzzz';
const ACCESS = '__Host-halugraph-preview';
const STATE = '__Host-halugraph-preview-state';
const HOUR = 3_600_000;

const host = (id: string) => `${id}.preview.test`;
const DOC = { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-user': '?1' };
/** The Preview frame's navigations (previews on another site than the UI page). */
const FRAME = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };
const SUB = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' };

function setCookies(a: Answer): string[] {
  const v = a.headers['set-cookie'];
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}
/** "name=value" of the cookie `a` sets (non-empty), or null. */
function cookieOf(a: Answer, name: string): string | null {
  for (const line of setCookies(a)) {
    const nv = line.split(';')[0];
    const eq = nv.indexOf('=');
    if (nv.slice(0, eq) === name && nv.slice(eq + 1) !== '') return nv;
  }
  return null;
}
const location = (a: Answer) => new URL(String(a.headers.location), 'https://halugraph.test');

async function start(k: Kit, id: string, path = '/preview/latest/', headers: Record<string, string> = DOC) {
  const a = await request(k, { path, host: host(id), headers });
  const state = cookieOf(a, STATE);
  expect(a.status, a.text).toBe(302);
  expect(state).not.toBeNull();
  return { answer: a, state: state!, handoff: location(a) };
}

/** The whole hand-off as `sessionCookie`'s browser walks it → the access cookie ("name=value") and the hops. */
async function walk(k: Kit, sessionCookie: string, id: string, path = '/preview/latest/', o: { frame?: boolean } = {}) {
  const nav = o.frame ? FRAME : DOC;
  const s = await start(k, id, path, nav);
  expect(s.handoff.origin + s.handoff.pathname).toBe('https://halugraph.test/_/preview-handoff');
  const h = await request(k, { path: s.handoff.pathname + s.handoff.search, cookie: sessionCookie, headers: nav });
  expect(h.status, h.text).toBe(302);
  const cb = location(h);
  const c = await request(k, { path: cb.pathname + cb.search, host: cb.host, headers: { ...nav, cookie: s.state } });
  expect(c.status, c.text).toBe(302);
  return { cookie: cookieOf(c, ACCESS)!, done: cookieOf(c, STATE), start: s, handoff: h, callback: c, callbackUrl: cb };
}

const counters = (k: Kit) => ({ ...k.users.calls, sessionGet: k.sessions.calls.get, sessionPeek: k.sessions.calls.peek });

describe.skipIf(linuxOnly)('preview access on the gateway (spec §13.7 Preview access) — cloud mode is Linux-only (spec §13)', () => {
  let k: Kit;
  beforeAll(async () => {
    k = await startKit({ modules: [apiRoutes] });
  });
  afterAll(async () => {
    await k.close();
  });
  beforeEach(() => {
    k.sup.seen.length = 0;
    k.sup.handlers.clear();
    k.rateRefuse.clear();
    k.ws.peek = { ...k.ws.target! };
    k.audit.entries.length = 0;
    k.logs.length = 0;
    k.sessions.add('skmp-cookie', 1);
    k.sessions.add('anna-cookie', 2);
  });

  describe('a preview host without a cookie', () => {
    it('is not an oracle: a known and an unknown id get the same status and header names, Location / body differing only in id and h; no store is asked', async () => {
      const before = counters(k);
      const norm = (s: string, id: string) => s.replaceAll(id, 'ID').replace(/([?&;]h=)[A-Za-z0-9_-]{43}/g, '$1H').replace(/h%3D[A-Za-z0-9_-]{43}/g, 'h%3DH');
      for (const headers of [DOC, FRAME, {}, SUB, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' }]) {
        const known = await request(k, { path: '/preview/latest/?a=1', host: host(SYNTH), headers });
        const unknown = await request(k, { path: '/preview/latest/?a=1', host: host(UNKNOWN), headers });
        expect(known.status, JSON.stringify(headers)).toBe(unknown.status);
        expect(Object.keys(known.headers).filter((x) => x !== 'date').sort()).toEqual(Object.keys(unknown.headers).filter((x) => x !== 'date').sort());
        expect(norm(String(known.headers.location ?? ''), SYNTH)).toBe(norm(String(unknown.headers.location ?? ''), UNKNOWN));
        expect(norm(known.text, SYNTH)).toBe(norm(unknown.text, UNKNOWN));
        expect(setCookies(known).map((c) => c.split('=')[0])).toEqual(setCookies(unknown).map((c) => c.split('=')[0]));
      }
      expect(counters(k)).toEqual(before);
      expect(k.sup.seen).toEqual([]);
    });

    it('a navigation → 302 to the hand-off with a signed state cookie; a GET without Fetch Metadata → 401 linking to the hand-off (with a state cookie); anything else → 401 without one', async () => {
      const nav = await request(k, { path: '/preview/x/?a=b', host: host(SYNTH), headers: FRAME });
      expect(nav.status).toBe(302);
      const to = location(nav);
      expect([to.origin, to.pathname, [...to.searchParams.keys()].join()]).toEqual(['https://halugraph.test', '/_/preview-handoff', 'id,h,r']);
      expect(to.searchParams.get('id')).toBe(SYNTH);
      expect(to.searchParams.get('r')).toBe('/preview/x/?a=b');
      const state = cookieOf(nav, STATE)!;
      expect(to.searchParams.get('h')).toBe(createHash('sha256').update(state.slice(state.indexOf('=') + 1)).digest('base64url'));
      expect(setCookies(nav)).toEqual([`${state}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=None; Partitioned`]);
      for (const [name, v] of Object.entries({ 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-origin', 'x-content-type-options': 'nosniff' })) expect(nav.headers[name], name).toBe(v);
      // curl, an agent, an old browser
      const plain = await request(k, { path: '/preview/x/', host: host(SYNTH) });
      expect(plain.status).toBe(401);
      expect(plain.text).toContain('Open this preview from halugraph');
      expect(plain.text).toContain('hosted.localPreviewBaseUrl');
      const link = /href="([^"]+)">Open this preview</.exec(plain.text)![1].replaceAll('&amp;', '&');
      const hstate = cookieOf(plain, STATE)!;
      expect(new URL(link).searchParams.get('h')).toBe(createHash('sha256').update(hstate.slice(hstate.indexOf('=') + 1)).digest('base64url'));
      expect(plain.headers['content-security-policy']).toBe(previewPageCsp('https://halugraph.test'));
      expect(plain.headers['x-frame-options']).toBeUndefined();
      // HEAD without Fetch Metadata, HEAD as a fetch: 401, no body, no cookie
      for (const headers of [{}, { 'sec-fetch-mode': 'cors' }] as Record<string, string>[]) {
        const head = await request(k, { method: 'HEAD', path: '/preview/x/', host: host(SYNTH), headers });
        expect([head.status, head.body.length, setCookies(head)]).toEqual([401, 0, []]);
      }
      // a speculative load never starts a hand-off
      for (const purpose of ['prefetch', 'prefetch;prerender']) {
        const pre = await request(k, { path: '/preview/x/', host: host(SYNTH), headers: { ...DOC, 'sec-purpose': purpose } });
        expect([pre.status, setCookies(pre)]).toEqual([401, []]);
      }
    });

    it('a cached build never answers without the cookie: Range, If-None-Match and If-Modified-Since → 302 / 401, never 206, 304 or 416', async () => {
      for (const extra of [{ range: 'bytes=0-10' }, { range: 'bytes=99999-' }, { 'if-none-match': '"x"' }, { 'if-modified-since': 'Tue, 01 Oct 2030 00:00:00 GMT' }] as Record<string, string>[]) {
        for (const headers of [DOC, SUB, {}] as Record<string, string>[]) {
          const a = await request(k, { path: '/preview/latest/app.js', host: host(SYNTH), headers: { ...headers, ...extra } });
          expect([302, 401], JSON.stringify(extra)).toContain(a.status);
        }
      }
      expect(k.sup.seen).toEqual([]);
    });

    it('POST → 405 before anything else; /_, /_/x and /%5F/x → 404, never proxied (also with a valid cookie)', async () => {
      const before = counters(k);
      const post = await request(k, { method: 'POST', path: '/preview/x/', host: host(SYNTH), headers: { 'content-type': 'application/json' }, body: '{}' });
      expect([post.status, post.headers.allow]).toEqual([405, 'GET, HEAD']);
      expect(post.headers['cache-control']).toBe('private, no-store');
      expect(counters(k)).toEqual(before);
      const { cookie } = await walk(k, 'skmp-cookie', SYNTH);
      for (const p of ['/_', '/_/', '/_/x', '/%5F/x', '/%5f/preview-auth', '/_/preview-handoff', '/_/api/me', '/_/preview-auth/', '/_/Preview-Auth']) {
        const a = await request(k, { path: p, host: host(SYNTH), headers: { ...DOC, cookie } });
        expect(a.status, p).toBe(404);
        expect(a.text).toContain('There is no such preview.');
      }
      expect(k.sup.seen).toEqual([]);
    });

    it('a trailing-dot or upper-case Host → 301 to the canonical preview origin, path and query kept', async () => {
      for (const h of [`${host(SYNTH)}.`, host(SYNTH).toUpperCase(), `AbCdefghijklmnop.Preview.test`]) {
        const a = await request(k, { path: '/preview/x/?a=b', host: h, headers: DOC });
        expect([a.status, a.headers.location], h).toEqual([301, `https://${host(SYNTH)}/preview/x/?a=b`]);
        expect(a.headers['cache-control']).toBe('private, no-store');
        expect(setCookies(a)).toEqual([]);
      }
      expect(k.sup.seen).toEqual([]);
    });

    it('a service-worker script request → 200, the retiring worker, at any path (/_ and path problems included: a worker registered there before /_ was reserved), the same for every id, with no store call — also with a valid cookie', async () => {
      const { cookie } = await walk(k, 'skmp-cookie', SYNTH);
      const before = counters(k);
      for (const [id, headers] of [
        [SYNTH, { 'service-worker': 'script', 'sec-fetch-dest': 'serviceworker', 'sec-fetch-mode': 'same-origin', 'sec-fetch-site': 'same-origin' }],
        [UNKNOWN, { 'service-worker': 'script' }],
        [SYNTH, { 'sec-fetch-dest': 'serviceworker', cookie }],
      ] as const) {
        for (const p of ['/sw.js', '/preview/latest/sw.js', '/preview/latest/assets/x.js?v=1', '/_/sw.js', '/%5F/sw.js', '/%5f/sw.js', '/_', '/_/', '/_/preview-denied?r=%2F', '/preview//sw.js', '/preview/%2e%2e/sw.js']) {
          const a = await request(k, { path: p, host: host(id), headers: headers as Record<string, string> });
          expect([a.status, a.text], p).toEqual([200, RETIRING_WORKER]);
          expect(a.headers['content-type']).toBe('text/javascript; charset=utf-8');
          expect(a.headers['cache-control']).toBe('private, no-store');
          expect(a.headers['service-worker-allowed']).toBeUndefined();
        }
      }
      expect(counters(k)).toEqual(before);
      expect(k.sup.seen).toEqual([]);
    });

    it('a foreign subresource with a valid cookie → 401 (checked before the cookie)', async () => {
      const { cookie } = await walk(k, 'skmp-cookie', SYNTH);
      const before = counters(k);
      for (const site of ['same-site', 'cross-site', 'none']) {
        for (const dest of ['image', 'script', 'empty', 'object', 'embed']) {
          const a = await request(k, { path: '/preview/latest/app.js', host: host(SYNTH), headers: { cookie, 'sec-fetch-site': site, 'sec-fetch-mode': dest === 'object' || dest === 'embed' ? 'navigate' : 'no-cors', 'sec-fetch-dest': dest } });
          expect(a.status, `${site} ${dest}`).toBe(401);
          expect(setCookies(a)).toEqual([]);
        }
      }
      expect(counters(k)).toEqual(before);
      expect(k.sup.seen).toEqual([]);
    });
  });

  describe('the callback', () => {
    it('success: the access cookie and the done marker (exact lines), 302 to r, no-referrer, private no-store', async () => {
      const w = await walk(k, 'skmp-cookie', SYNTH, '/preview/x/?q=1');
      expect(w.callback.headers.location).toBe('/preview/x/?q=1');
      const lines = setCookies(w.callback);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^__Host-halugraph-preview=1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}; Path=\/; Max-Age=43200; Secure; HttpOnly; SameSite=None; Partitioned$/);
      expect(lines[1]).toMatch(/^__Host-halugraph-preview-state=1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}; Path=\/; Max-Age=30; Secure; HttpOnly; SameSite=None; Partitioned$/);
      for (const hop of [w.start.answer, w.handoff, w.callback]) {
        expect(hop.headers['referrer-policy']).toBe('no-referrer');
        expect(hop.headers['cache-control']).toBe('private, no-store');
      }
      // the done marker is no state: it never matches a token
      expect(previewServiceFor(k.gw.deps).access.freshDoneMarker([w.done!.split('=')[1]], SYNTH)).toBe(true);
    });

    it('HEAD → 405 and burns nothing; a fetch with a valid token → an empty 403, and the navigation after it fails (burned)', async () => {
      const s = await start(k, SYNTH);
      const h = await request(k, { path: s.handoff.pathname + s.handoff.search, cookie: 'skmp-cookie', headers: DOC });
      const cb = location(h);
      const head = await request(k, { method: 'HEAD', path: cb.pathname + cb.search, host: host(SYNTH), headers: { ...DOC, cookie: s.state } });
      expect([head.status, head.headers.allow]).toEqual([405, 'GET']);
      const ok = await request(k, { path: cb.pathname + cb.search, host: host(SYNTH), headers: { ...DOC, cookie: s.state } });
      expect(cookieOf(ok, ACCESS)).not.toBeNull();
      // another hand-off each; its token goes to a fetch (or a service-worker script request: the callback comes
      // before the retiring worker) first
      for (const headers of [
        { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
        { 'service-worker': 'script', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'same-origin', 'sec-fetch-dest': 'serviceworker' },
      ] as Record<string, string>[]) {
        const s2 = await start(k, SYNTH);
        const cb2 = location(await request(k, { path: s2.handoff.pathname + s2.handoff.search, cookie: 'skmp-cookie', headers: DOC }));
        const f = await request(k, { path: cb2.pathname + cb2.search, host: host(SYNTH), headers: { ...headers, cookie: s2.state } });
        expect([f.status, f.body.length, setCookies(f)], JSON.stringify(headers)).toEqual([403, 0, []]);
        const late = await request(k, { path: cb2.pathname + cb2.search, host: host(SYNTH), headers: { ...DOC, cookie: s2.state } });
        expect(late.status).toBe(302);
        expect(late.headers.location).toBe('/_/preview-denied?r=%2Fpreview%2Flatest%2F');
        expect(cookieOf(late, ACCESS)).toBeNull();
      }
    });

    it('a wrong state → 302 to the denied page (no token in Location), the state cookie kept, one journal line cloud-preview-token a minute per network', async () => {
      const ip = (a: string) => ({ 'x-halugraph-client-ip': a });
      const mint = async () => {
        const s = await start(k, SYNTH);
        return { s, cb: location(await request(k, { path: s.handoff.pathname + s.handoff.search, cookie: 'skmp-cookie', headers: DOC })) };
      };
      const other = await start(k, SYNTH);
      const { cb } = await mint();
      const a = await request(k, { path: cb.pathname + cb.search, host: host(SYNTH), headers: { ...DOC, ...ip('2001:db8:1:2::5'), cookie: other.state } });
      expect(a.status).toBe(302);
      expect(a.headers.location).toBe('/_/preview-denied?r=%2Fpreview%2Flatest%2F');
      expect(String(a.headers.location)).not.toMatch(/t=/);
      expect(setCookies(a)).toEqual([]);
      const lines = () => k.logs.filter((l) => l.includes('cloud-preview-token'));
      expect(lines()).toEqual(['gateway: cloud-preview-token: state (client 2001:db8:1:2::/64)']);
      // the same /64 again within the minute: no new line; another address: one
      const again = await mint();
      await request(k, { path: again.cb.pathname + again.cb.search, host: host(SYNTH), headers: { ...DOC, ...ip('2001:db8:1:2::99'), cookie: other.state } });
      expect(lines()).toHaveLength(1);
      const third = await mint();
      await request(k, { path: third.cb.pathname + third.cb.search, host: host(SYNTH), headers: { ...DOC, ...ip('198.51.100.7'), cookie: other.state } });
      expect(lines()).toHaveLength(2);
      // nothing secret in the journal
      const t = third.cb.searchParams.get('t')!;
      expect(k.logs.join('\n')).not.toContain(t.split('.')[1]);
      expect(k.logs.join('\n')).not.toContain(SYNTH);
    });

    it('a token whose session ended, or whose preview is no longer the user\'s, between the hand-off and the callback sets no cookie', async () => {
      const mint = async (session: string, id: string) => {
        const s = await start(k, id);
        const cb = location(await request(k, { path: s.handoff.pathname + s.handoff.search, cookie: session, headers: DOC }));
        return { s, cb };
      };
      k.sessions.add('skmp-late', 1);
      const a = await mint('skmp-late', SYNTH);
      await k.sessions.end('pub-skmp-late', 'logout');
      const ended = await request(k, { path: a.cb.pathname + a.cb.search, host: host(SYNTH), headers: { ...DOC, cookie: a.s.state, 'x-halugraph-client-ip': '192.0.2.98' } });
      expect([ended.status, ended.headers.location, cookieOf(ended, ACCESS)]).toEqual([302, '/_/preview-denied?r=%2Fpreview%2Flatest%2F', null]);
      expect(k.logs.filter((l) => l.includes('cloud-preview-token: session ended'))).toHaveLength(1);
      // rotated meanwhile
      const b = await mint('skmp-cookie', DRUMS);
      const skmp = k.users.profiles.get(1)!;
      const keep = structuredClone(skmp.projects);
      skmp.projects.bbbbbbbbbbbb.previewId = 'dddddddddddddddz';
      try {
        const rotated = await request(k, { path: b.cb.pathname + b.cb.search, host: host(DRUMS), headers: { ...DOC, cookie: b.s.state, 'x-halugraph-client-ip': '192.0.2.99' } });
        expect([rotated.status, cookieOf(rotated, ACCESS)]).toEqual([302, null]);
        expect(k.logs.filter((l) => l.includes('cloud-preview-token: not the owner'))).toHaveLength(1);
      } finally {
        skmp.projects = keep;
      }
    });

    it('a reload of a used callback with the cookie → 302 to r; without → the denied page; a repeated t or r fails like a bad token', async () => {
      const w = await walk(k, 'skmp-cookie', SYNTH, '/preview/y/');
      const again = await request(k, { path: w.callbackUrl.pathname + w.callbackUrl.search, host: host(SYNTH), headers: { ...DOC, cookie: `${w.cookie}; ${w.done}` } });
      expect([again.status, again.headers.location]).toEqual([302, '/preview/y/']);
      const bare = await request(k, { path: w.callbackUrl.pathname + w.callbackUrl.search, host: host(SYNTH), headers: DOC });
      expect(bare.headers.location).toBe('/_/preview-denied?r=%2Fpreview%2Fy%2F');
      const s = await start(k, SYNTH);
      const cb = location(await request(k, { path: s.handoff.pathname + s.handoff.search, cookie: 'skmp-cookie', headers: DOC }));
      const twice = `${cb.pathname}${cb.search}&t=${cb.searchParams.get('t')}`;
      const dup = await request(k, { path: twice, host: host(SYNTH), headers: { ...DOC, cookie: s.state } });
      expect(dup.headers.location).toBe('/_/preview-denied?r=%2Fpreview%2Flatest%2F');
      // that token was never redeemed (a repeated t is malformed): a clean callback still works
      const clean = await request(k, { path: cb.pathname + cb.search, host: host(SYNTH), headers: { ...DOC, cookie: s.state } });
      expect(cookieOf(clean, ACCESS)).not.toBeNull();
    });
  });

  describe('the denied page', () => {
    it('with a valid cookie → 302 to r; without → 403, the same page for every id, framed by the public origin only', async () => {
      const { cookie } = await walk(k, 'skmp-cookie', SYNTH);
      const ok = await request(k, { path: '/_/preview-denied?r=%2Fpreview%2Fz%2F', host: host(SYNTH), headers: { ...DOC, cookie } });
      expect([ok.status, ok.headers.location]).toEqual([302, '/preview/z/']);
      const a = await request(k, { path: '/_/preview-denied?r=%2Fpreview%2Fz%2F', host: host(SYNTH), headers: DOC });
      const b = await request(k, { path: '/_/preview-denied?r=%2Fpreview%2Fz%2F', host: host(UNKNOWN), headers: DOC });
      expect([a.status, b.status]).toEqual([403, 403]);
      expect(a.text).toBe(b.text);
      expect(a.text).toContain('This preview could not be opened');
      expect(a.text).toContain('href="/preview/z/" target="_blank" rel="noopener">Open in a new tab</a>');
      expect(a.headers['content-security-policy']).toBe(previewPageCsp('https://halugraph.test'));
      expect(a.headers['x-frame-options']).toBeUndefined();
      for (const r of ['%2F%2Fevil.example', 'https%3A%2F%2Fevil.example', '%2F_%2Fpreview-auth%3Ft%3Dx']) {
        expect((await request(k, { path: `/_/preview-denied?r=${r}`, host: host(SYNTH), headers: { ...DOC, cookie } })).headers.location, r).toBe('/');
      }
      const head = await request(k, { method: 'HEAD', path: '/_/preview-denied?r=%2F', host: host(SYNTH) });
      expect([head.status, head.body.length]).toEqual([403, 0]);
    });
  });

  describe('a preview host with the cookie', () => {
    it('is proxied: ownPreview once, byPreviewId never, no Cookie and no token upstream, the preview response policy', async () => {
      const w = await walk(k, 'skmp-cookie', SYNTH, '/preview/abc/index.html?x=1');
      k.sup.seen.length = 0;
      const before = counters(k);
      const a = await request(k, { path: '/preview/abc/index.html?x=1', host: host(SYNTH), headers: { ...DOC, cookie: `${w.cookie}; ${w.done}; other=1` } });
      expect(a.status).toBe(200);
      expect(a.text).toBe('<p>preview /pv/synth/preview/abc/index.html?x=1</p>');
      const after = counters(k);
      expect(after.ownPreview - before.ownPreview).toBe(1);
      expect(after.byPreviewId - before.byPreviewId).toBe(0);
      expect(after.get - before.get).toBe(0);
      expect(after.sessionGet - before.sessionGet).toBe(0);
      expect(after.sessionPeek - before.sessionPeek).toBeLessThanOrEqual(1); // at most one read a minute per session
      expect(k.sup.seen).toHaveLength(1);
      expect(k.sup.seen[0].headers.cookie).toBeUndefined();
      expect(k.sup.seen[0].url).not.toMatch(/[?&]t=/);
      expect(a.headers['set-cookie']).toBeUndefined(); // the build's own is dropped; 12 h left: no renewal
      expect(a.headers['service-worker-allowed']).toBeUndefined();
      expect(a.headers['cache-control']).toBe('private, no-store');
      expect(a.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(a.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
      expect(a.headers['content-security-policy']).toBe('frame-ancestors https://halugraph.test');
      // a HEAD with the cookie is proxied as before; the page's own subresources (same-origin) too
      expect((await request(k, { method: 'HEAD', path: '/preview/abc/', host: host(SYNTH), headers: { cookie: w.cookie } })).status).toBe(200);
      expect((await request(k, { path: '/preview/abc/app.js', host: host(SYNTH), headers: { ...SUB, 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'cors', cookie: w.cookie } })).status).toBe(200);
      // the cookie opens only its own host
      expect((await request(k, { path: '/preview/abc/', host: host(DRUMS), headers: { ...DOC, cookie: w.cookie } })).status).toBe(302);
    });

    it('asleep → 503 Retry-After 60, framed by the public origin; nothing is started', async () => {
      const { cookie } = await walk(k, 'skmp-cookie', SYNTH);
      k.ws.peek = null;
      const a = await request(k, { path: '/preview/latest/', host: host(SYNTH), headers: { ...FRAME, cookie } });
      expect([a.status, a.headers['retry-after']]).toEqual([503, '60']);
      expect(a.text).toContain('This preview is asleep');
      expect(a.headers['content-security-policy']).toBe(previewPageCsp('https://halugraph.test'));
      expect(a.headers['x-frame-options']).toBeUndefined();
      expect(k.ws.calls.filter((c) => c.startsWith('ensure'))).toEqual([]);
    });

    it('rotation: the old cookie counts as none and is cleared; the old id\'s hand-off answers 404', async () => {
      const { cookie } = await walk(k, 'skmp-cookie', DRUMS);
      expect((await request(k, { path: '/preview/latest/', host: host(DRUMS), headers: { ...DOC, cookie } })).status).toBe(200);
      const skmp = k.users.profiles.get(1)!;
      const keep = structuredClone(skmp.projects);
      skmp.projects.bbbbbbbbbbbb.previewId = 'dddddddddddddddz';
      try {
        const a = await request(k, { path: '/preview/latest/', host: host(DRUMS), headers: { ...DOC, cookie } });
        expect(a.status).toBe(302);
        expect(setCookies(a)).toContain(`${ACCESS}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=None; Partitioned`);
        const sub = await request(k, { path: '/preview/latest/x.png', host: host(DRUMS), headers: { ...SUB, cookie } });
        expect(sub.status).toBe(401);
        const handoff = location(a);
        const h = await request(k, { path: handoff.pathname + handoff.search, cookie: 'skmp-cookie', headers: DOC });
        expect(h.status).toBe(404);
      } finally {
        skmp.projects = keep;
      }
    });

    it('ending the session ends access: a navigation starts a hand-off again, a subresource gets 401', async () => {
      k.sessions.add('skmp-2', 1);
      const { cookie } = await walk(k, 'skmp-2', SYNTH);
      expect((await request(k, { path: '/preview/latest/', host: host(SYNTH), headers: { ...DOC, cookie } })).status).toBe(200);
      await k.sessions.end('pub-skmp-2', 'logout');
      expect((await request(k, { path: '/preview/latest/', host: host(SYNTH), headers: { ...DOC, cookie } })).status).toBe(302);
      expect((await request(k, { path: '/preview/latest/a.png', host: host(SYNTH), headers: { ...SUB, cookie } })).status).toBe(401);
    });

    it('an ACL that no longer allows the owner ends access at once', async () => {
      const { cookie } = await walk(k, 'skmp-cookie', SYNTH);
      k.acl.denied.add(1);
      try {
        expect((await request(k, { path: '/preview/latest/a.png', host: host(SYNTH), headers: { ...SUB, cookie } })).status).toBe(401);
      } finally {
        k.acl.denied.delete(1);
      }
    });

    it('more than 4 access cookies → 403 for a navigation (never a 302)', async () => {
      const { cookie } = await walk(k, 'skmp-cookie', SYNTH);
      const five = Array.from({ length: 5 }, () => cookie).join('; ');
      const a = await request(k, { path: '/preview/latest/', host: host(SYNTH), headers: { ...DOC, cookie: five } });
      expect(a.status).toBe(403);
      expect(a.text).toContain('This preview could not be opened');
      const four = Array.from({ length: 3 }, () => `${ACCESS}=junk`).concat(cookie).join('; ');
      expect((await request(k, { path: '/preview/latest/', host: host(SYNTH), headers: { ...DOC, cookie: four } })).status).toBe(200);
    });
  });

  describe('the hand-off, GET /_/preview-handoff', () => {
    const q = (o: { id?: string; h?: string; r?: string }) => `/_/preview-handoff?${new URLSearchParams({ id: o.id ?? SYNTH, h: o.h ?? 'H'.repeat(43), r: o.r ?? '/preview/latest/' })}`;

    it('signed out, top level → 302 to sign-in with the hand-off as return (kept whole by safeReturnPath); in a frame → the 401 frame page', async () => {
      const r = '/preview/' + '%'.repeat(0) + 'x'.repeat(40) + '/?' + 'q=%C3%BC'.repeat(30);
      const top = await request(k, { path: q({ r }), headers: DOC });
      expect(top.status).toBe(302);
      const loc = location(top);
      expect(loc.pathname).toBe('/_/auth/login');
      const back = loc.searchParams.get('return')!;
      expect(back).toBe(q({ r }));
      expect(safeReturnPath(back)).toBe(back);
      expect([top.headers['referrer-policy'], top.headers['cache-control']]).toEqual(['no-referrer', 'private, no-store']);
      // no Fetch Metadata at all: top level too
      expect((await request(k, { path: q({}) })).status).toBe(302);
      const frame = await request(k, { path: q({}), headers: FRAME });
      expect(frame.status).toBe(401);
      expect(frame.text).toContain('Opening the preview…');
      expect(frame.text).toContain(`href="https://${host(SYNTH)}/preview/latest/" target="_blank" rel="noopener"`);
      expect(frame.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(frame.headers['content-security-policy']).toMatch(/frame-ancestors 'self'/);
      expect(frame.headers['content-security-policy']).not.toMatch(/script-src/);
      expect(frame.headers['cache-control']).toBe('private, no-store');
    });

    it('the longest r: the encoded hand-off stays within safeReturnPath\'s 2048', () => {
      const r = '/' + '%'.repeat(599);
      expect(r).toHaveLength(600);
      const self = `/_/preview-handoff?${new URLSearchParams({ id: SYNTH, h: 'H'.repeat(43), r })}`;
      expect(self.length).toBeLessThanOrEqual(1887);
      expect(safeReturnPath(self)).toBe(self);
    });

    it('another user, an admin too → the same 404 as an unknown id, one request-refused line preview-not-owner each (the path only)', async () => {
      const bodies: string[] = [];
      // sessions of their own: request-refused lines are one a minute per session
      k.sessions.add('anna-nb', 2);
      k.sessions.add('skmp-nb', 1);
      for (const [cookie, id] of [['anna-nb', SYNTH], ['skmp-nb', ANNAS], ['skmp-nb', UNKNOWN]] as const) {
        const a = await request(k, { path: q({ id }), cookie, headers: DOC });
        expect(a.status, `${cookie} ${id}`).toBe(404);
        expect(a.headers['x-frame-options']).toBe('SAMEORIGIN');
        bodies.push(a.text);
      }
      expect(new Set(bodies).size).toBe(1);
      expect(bodies[0]).toContain('There is no such preview.');
      await vi.waitFor(() => expect(k.audit.entries.filter((e) => e.event === 'request-refused')).toHaveLength(2));
      const lines = k.audit.entries.filter((e) => e.event === 'request-refused');
      expect(lines.map((e) => [e.actor?.login, e.reason, e.target])).toEqual([
        ['anna', 'preview-not-owner', '/_/preview-handoff'],
        ['skmp', 'preview-not-owner', '/_/preview-handoff'],
      ]);
      expect(JSON.stringify(lines)).not.toMatch(/HHHH|abcdefghijklmnop|cccccccccccccccc|preview%2F/);
    });

    it('the owner → 302 to the record\'s preview origin /_/preview-auth?t&r; the token is bound to that session, user and state', async () => {
      const s = await start(k, SYNTH, '/preview/q/?a=1');
      const a = await request(k, { path: s.handoff.pathname + s.handoff.search, cookie: 'skmp-cookie', headers: FRAME });
      expect(a.status).toBe(302);
      const cb = location(a);
      expect([cb.origin, cb.pathname, [...cb.searchParams.keys()].join()]).toEqual([`https://${host(SYNTH)}`, '/_/preview-auth', 't,r']);
      expect(cb.searchParams.get('r')).toBe('/preview/q/?a=1');
      expect([a.headers['referrer-policy'], a.headers['cache-control'], a.headers['x-content-type-options']]).toEqual(['no-referrer', 'private, no-store', 'nosniff']);
      const svc = previewServiceFor(k.gw.deps);
      const redeemed = svc.access.redeemToken(cb.searchParams.get('t'), SYNTH);
      expect(redeemed).toMatchObject({ ok: true, token: { p: SYNTH, u: 1, s: 'pub-skmp-cookie', h: s.handoff.searchParams.get('h') } });
      expect(svc.access.stateMatches([s.state.split('=')[1]], SYNTH, redeemed.ok ? redeemed.token.h : '')).toBe(true);
    });

    it('HEAD → 405; a bad or repeated id, h or r → 400; a fetch → 403 (another site\'s: audited); access removed → 403; the bucket → 429', async () => {
      const head = await request(k, { method: 'HEAD', path: q({}), cookie: 'skmp-cookie', headers: DOC });
      expect([head.status, head.headers.allow]).toEqual([405, 'GET']);
      for (const p of [
        q({ id: 'ABCDEFGHIJKLMNOP' }),
        q({ h: 'short' }),
        `/_/preview-handoff?id=${SYNTH}&h=${'H'.repeat(43)}`,
        `${q({})}&id=${SYNTH}`,
        `${q({})}&h=${'H'.repeat(43)}`,
        `${q({})}&r=%2F`,
        '/_/preview-handoff',
      ]) {
        const a = await request(k, { path: p, cookie: 'skmp-cookie', headers: DOC });
        expect(a.status, p).toBe(400);
        expect(a.headers['x-frame-options']).toBe('SAMEORIGIN');
      }
      // an r the gateway will not land on → the hand-off goes on with /
      const unsafe = await request(k, { path: q({ r: '//evil.example/' }), cookie: 'skmp-cookie', headers: DOC });
      expect(location(unsafe).searchParams.get('r')).toBe('/');
      // a fetch: another site's is refused by the request checks (audited), the main site's own by the hand-off
      const cross = await request(k, { path: q({}), headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', 'x-halugraph-client-ip': '192.0.2.44' } });
      expect(cross.status).toBe(403);
      await vi.waitFor(() => expect(k.audit.entries.some((e) => e.event === 'request-refused' && e.reason === 'fetch-site-cross-site' && e.target === '/_/preview-handoff')).toBe(true));
      const same = await request(k, { path: q({}), cookie: 'skmp-cookie', headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } });
      expect(same.status).toBe(403);
      expect(same.headers.location).toBeUndefined();
      // a frame navigation to another main-site page is still refused (only the hand-off is open to frames)
      for (const p of ['/_/signin', '/skmp/', '/skmp/synth/', '/_/auth/login']) expect((await request(k, { path: p, cookie: 'skmp-cookie', headers: FRAME })).status, p).toBe(403);
      // access removed (eve is denied by the ACL)
      const eve = await request(k, { path: q({ id: 'dddddddddddddddd' }), cookie: 'eve-cookie', headers: DOC });
      expect(eve.status).toBe(403);
      expect(eve.text).toContain('Your access was removed');
      k.rateRefuse.add('preview-handoff');
      const limited = await request(k, { path: q({}), cookie: 'skmp-cookie', headers: DOC });
      expect([limited.status, limited.headers['retry-after']]).toEqual([429, '7']);
      expect(k.rateCalls).toContainEqual(['preview-handoff', 'pub-skmp-cookie']);
    });
  });

  describe('the completion, POST /_/api/preview-handoff', () => {
    const json = (body: unknown, headers: Record<string, string> = {}) => ({
      method: 'POST',
      path: '/_/api/preview-handoff',
      headers: { origin: 'https://halugraph.test', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', ...headers },
      body: JSON.stringify(body),
    });

    it('the UI page finishes its frame\'s hand-off: {url} on the record\'s preview origin, whose token needs the state that was posted', async () => {
      const s = await start(k, SYNTH, '/preview/latest/', FRAME);
      const params = Object.fromEntries(s.handoff.searchParams);
      const a = await request(k, { ...json(params), cookie: 'skmp-cookie' });
      expect(a.status, a.text).toBe(200);
      const url = new URL((a.json() as { url: string }).url);
      expect([url.origin, url.pathname]).toEqual([`https://${host(SYNTH)}`, '/_/preview-auth']);
      // with another state the token fails (and is burned); with its own state a fresh one succeeds
      const wrong = await start(k, SYNTH, '/preview/latest/', FRAME);
      const bad = await request(k, { path: url.pathname + url.search, host: host(SYNTH), headers: { ...FRAME, cookie: wrong.state } });
      expect(bad.headers.location).toBe('/_/preview-denied?r=%2Fpreview%2Flatest%2F');
      const again = new URL(((await request(k, { ...json(params), cookie: 'skmp-cookie' })).json() as { url: string }).url);
      const good = await request(k, { path: again.pathname + again.search, host: host(SYNTH), headers: { ...FRAME, cookie: s.state } });
      expect(cookieOf(good, ACCESS)).not.toBeNull();
    });

    it('the request checks of §13.3 apply (Origin, JSON, Fetch Metadata); signed out → 401; another user\'s id → 404; bad h or r → 400; the shared bucket → 429', async () => {
      const body = { id: SYNTH, h: 'H'.repeat(43), r: '/' };
      expect((await request(k, { ...json(body, { origin: 'https://evil.example' }), cookie: 'skmp-cookie' })).status).toBe(403);
      expect((await request(k, { ...json(body, { origin: `https://${host(SYNTH)}` }), cookie: 'skmp-cookie' })).status).toBe(403);
      expect((await request(k, { ...json(body, { 'content-type': 'text/plain' }), cookie: 'skmp-cookie' })).status).toBe(415);
      expect((await request(k, { ...json(body, { 'sec-fetch-site': 'same-site' }), cookie: 'skmp-cookie' })).status).toBe(403);
      expect((await request(k, json(body))).status).toBe(401);
      const other = await request(k, { ...json({ ...body, id: ANNAS }), cookie: 'skmp-cookie' });
      expect([other.status, (other.json() as { code: string }).code]).toEqual([404, 'not-found']);
      expect((await request(k, { ...json({ ...body, h: 'x' }), cookie: 'skmp-cookie' })).status).toBe(400);
      expect((await request(k, { ...json({ ...body, r: '/_/preview-auth' }), cookie: 'skmp-cookie' })).status).toBe(400);
      expect((await request(k, { ...json(body), cookie: 'eve-cookie' })).status).toBe(403);
      k.rateRefuse.add('preview-handoff');
      const limited = await request(k, { ...json(body), cookie: 'skmp-cookie' });
      expect([limited.status, (limited.json() as { code: string }).code]).toEqual([429, 'cloud-rate-limited']);
    });
  });
});

describe.skipIf(linuxOnly)('preview access with a clock (spec §13.7 Sliding renewal, Loop guard) — cloud mode is Linux-only (spec §13)', () => {
  let k: Kit;
  const clock = manualClock(Date.UTC(2026, 9, 2, 12));
  beforeAll(async () => {
    k = await startKit({ clock });
  });
  afterAll(async () => {
    await k.close();
  });

  it('a cookie with 5 h 59 min left gets a new one (e = min(now + 12 h, the session\'s expiresAt)); with 6 h 1 min left none', async () => {
    const svc = previewServiceFor(k.gw.deps);
    const now = clock.now();
    const soon = svc.access.issueCookie({ p: SYNTH, u: 1, s: 'pub-skmp-cookie' }, now + 5 * HOUR + 59 * 60_000);
    const a = await request(k, { path: '/preview/latest/', host: host(SYNTH), headers: { ...DOC, cookie: `${ACCESS}=${soon.value}` } });
    expect(a.status).toBe(200);
    const renewed = setCookies(a).find((c) => c.startsWith(`${ACCESS}=`))!;
    expect(renewed).toMatch(/; Max-Age=43200; Secure; HttpOnly; SameSite=None; Partitioned$/);
    expect(svc.access.openCookie(renewed.split(';')[0].split('=')[1], SYNTH)?.e).toBe(now + PREVIEW_COOKIE_LIFETIME_MS);
    const later = svc.access.issueCookie({ p: SYNTH, u: 1, s: 'pub-skmp-cookie' }, now + 6 * HOUR + 60_000);
    const b = await request(k, { path: '/preview/latest/', host: host(SYNTH), headers: { ...DOC, cookie: `${ACCESS}=${later.value}` } });
    expect([b.status, b.headers['set-cookie']]).toEqual([200, undefined]);
  });

  it('a session with 5 h left: proxied (200), never a 302, with a cookie that never outlives the session (idle_hours: 1 likewise)', async () => {
    const svc = previewServiceFor(k.gw.deps);
    for (const left of [5 * HOUR, HOUR - 1]) {
      const cookieName = `short-${left}`;
      const rec = k.sessions.add(cookieName, 1, clock.now() + left);
      const c = svc.access.issueCookie({ p: SYNTH, u: 1, s: rec.publicId }, rec.expiresAt);
      for (const headers of [DOC, FRAME, SUB]) {
        const a = await request(k, { path: '/preview/latest/', host: host(SYNTH), headers: { ...headers, cookie: `${ACCESS}=${c.value}` } });
        expect(a.status, `${left} ${JSON.stringify(headers)}`).toBe(200);
        const renewed = setCookies(a).find((x) => x.startsWith(`${ACCESS}=`))!;
        expect(svc.access.openCookie(renewed.split(';')[0].split('=')[1], SYNTH)!.e).toBeLessThanOrEqual(rec.expiresAt);
      }
    }
  });

  it('the loop guard: no valid cookie and a done marker 29 s old → 403; 31 s old → 302 (a new hand-off)', async () => {
    const svc = previewServiceFor(k.gw.deps);
    const done = svc.access.doneMarker(SYNTH);
    clock.advance(29_000);
    const a = await request(k, { path: '/preview/latest/', host: host(SYNTH), headers: { ...FRAME, cookie: `${STATE}=${done}` } });
    expect(a.status).toBe(403);
    expect(a.text).toContain('This preview could not be opened');
    expect(setCookies(a).filter((c) => c.startsWith(STATE))).toEqual([]);
    clock.advance(2_000);
    expect((await request(k, { path: '/preview/latest/', host: host(SYNTH), headers: { ...FRAME, cookie: `${STATE}=${done}` } })).status).toBe(302);
    // another preview's done marker never stops this one
    expect((await request(k, { path: '/preview/latest/', host: host(DRUMS), headers: { ...FRAME, cookie: `${STATE}=${svc.access.doneMarker(SYNTH)}` } })).status).toBe(302);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// the whole handler on a warm path, with fakes and no network

interface FakeRes {
  status: number;
  headers: Record<string, unknown>;
  body: string;
}

function fakeExchange(headers: IncomingHttpHeaders, url: string): { req: IncomingMessage; res: ServerResponse; out: FakeRes } {
  const out: FakeRes = { status: 0, headers: {}, body: '' };
  const req = { method: 'GET', url, headers } as unknown as IncomingMessage;
  const res = {
    headersSent: false,
    writeHead(status: number, h: Record<string, unknown>) {
      out.status = status;
      out.headers = h;
      (res as { headersSent: boolean }).headersSent = true;
      return res;
    },
    end(b?: string) {
      out.body = b ?? '';
    },
    destroy() {},
  } as unknown as ServerResponse;
  return { req, res, out };
}

describe('the preview handler\'s budget (spec §13.7 Cost per request)', () => {
  it('1000 warm authenticated requests — the whole handler, ownPreview and the ACL included, a no-op proxy — take ≤ 40 ms of CPU', async () => {
    const wall = Date.UTC(2026, 9, 2, 12);
    const record = { publicId: 'pub-1', userId: 1, createdAt: 0, lastUsedAt: 0, expiresAt: wall + 72 * HOUR };
    let peeks = 0;
    let owns = 0;
    const config = cloudConfig('/nonexistent');
    const svc: PreviewService = createPreviewService({
      config,
      sessionKey: new Uint8Array(32).fill(1),
      clock: { now: () => wall },
      users: { get: async () => null, ownPreview: async (u, p) => (owns++, u === 1 && p === SYNTH ? { slug: 'synth', login: 'skmp' } : null) },
      sessions: { peek: async () => (peeks++, record), list: async () => [record], onEnded: () => () => {} },
      acl: { decide: () => ({ allowed: true, role: 'user', limits: {} as never }) },
      rate: { take: () => ({ ok: true }) },
      refusals: { refused: () => {} },
      log: () => {},
    });
    const cookie = `${ACCESS}=${svc.access.issueCookie({ p: SYNTH, u: 1, s: 'pub-1' }, record.expiresAt).value}`;
    const target = { host: '127.0.0.1', port: 1, key: 'k', pathPrefix: '/p/synth', previewPathPrefix: '/pv/synth', terminalToken: 't', version: '0.7.0' };
    let proxied = 0;
    const opts = {
      service: svc,
      workspaces: { peekProject: () => target },
      rate: { take: () => ({ ok: true as const }) },
      pool: { agentFor: () => undefined as never },
      upstreamHost: 'halugraph.test',
      proxy: (async (p: { res: ServerResponse; judge: (up: { statusCode: number; headers: IncomingHttpHeaders }) => unknown }) => {
        proxied++;
        p.judge({ statusCode: 200, headers: { 'content-type': 'text/html' } });
        p.res.writeHead(200, {});
        p.res.end();
      }) as never,
    };
    const headers: IncomingHttpHeaders = { host: host(SYNTH), cookie, ...DOC };
    const batch = async () => {
      for (let i = 0; i < 1000; i++) {
        const x = fakeExchange(headers, '/preview/latest/assets/index-a1.js');
        await handlePreviewRequest(x.req, x.res, SYNTH, '203.0.113.1', opts);
      }
    };
    await batch(); // warm: the liveness entry, the JIT
    expect([peeks, owns, proxied]).toEqual([1, 1000, 1000]);
    const measured = await asyncCpuMs(batch, 5);
    expect(peeks).toBe(1);
    expect(measured, `${measured.toFixed(1)} ms of CPU for 1000 requests`).toBeLessThanOrEqual(40);
  });
});

/**
 * The best of `runs` measurements of an async `fn` on this thread's CPU clock (Node's `process.threadCpuUsage`; the wall
 * clock where there is none) — `cpuMs` (src/shared/testHelpers.ts) for a batch of requests whose fakes resolve at once,
 * so the batch never waits for I/O and its CPU time is the handler's. As `cpuMs` does, a measurement repeats `fn` until
 * the clock moved at least 10 of its coarse steps (Linux accounts thread CPU in ticks of up to 4 ms) and reports the time
 * per call.
 */
async function asyncCpuMs(fn: () => Promise<void>, runs: number): Promise<number> {
  const proc = process as unknown as { threadCpuUsage?: () => { user: number; system: number } };
  const now =
    typeof proc.threadCpuUsage === 'function'
      ? () => {
          const u = proc.threadCpuUsage!();
          return (u.user + u.system) / 1000;
        }
      : () => performance.now();
  const minMs = 40;
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const t0 = now();
    const w0 = performance.now();
    let calls = 0;
    let spent: number;
    do {
      await fn();
      calls++;
      spent = now() - t0;
    } while (spent < minMs && performance.now() - w0 < 5 * minMs);
    best = Math.min(best, spent / calls);
  }
  return best;
}
