/**
 * Gateway in process (spec §13.11): two users isolated (404 on each other's pages, API and WebSockets, decided
 * before any workspace is contacted), the workspace key (403 without it), preview routing (a preview never starts
 * a workspace; without the owner's preview cookie the same 302 / 401 for every id, spec §13.7 Preview access; GET /
 * HEAD only), and requests from a preview page (API fetch and WebSocket refused).
 */
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import type { CloudHarness, HarnessSession } from '../testing/harness';
import { createProject, descendantProcesses, loopbackLookup, makeFakeBuilds, openProject, startCloudHarness } from '../testing/harness';

const skip = process.platform === 'win32';
const ALICE = { id: 2001, login: 'alice' };
const BOB = { id: 2002, login: 'bob' };
const NAV = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };

/** A WebSocket upgrade through the gateway → the HTTP status of a refusal, or 101. */
function upgrade(h: CloudHarness, p: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${h.host}${p}`, {
      headers,
      lookup: loopbackLookup,
    });
    ws.on('open', () => {
      ws.close();
      resolve(101);
    });
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.on('error', (e) => reject(e));
  });
}

describe.skipIf(skip)('isolation between users and from previews — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  let bob: HarnessSession;
  const savedHome = process.env.HALUGRAPH_HOME;

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg iso ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    h = await startCloudHarness({ users: [ALICE, BOB], admins: ['bob'], ...(await makeFakeBuilds(tmp)) });
    alice = await h.signIn('alice');
    bob = await h.signIn('bob');
  }, 60_000);

  afterAll(async () => {
    await h?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args))).toEqual([]);
  }, 60_000);

  it('answers another user (an admin included) with the same 404 everywhere, without starting a workspace', async () => {
    const statuses = [
      (await bob.request({ path: '/alice/', headers: NAV })).status,
      (await bob.request({ path: '/alice/synth/', headers: NAV })).status,
      (await bob.get('/alice/synth/api/project')).status,
      (await bob.post('/alice/synth/api/save', {})).status,
      (await bob.get('/alice/synth/api/git/remote')).status,
    ];
    expect(statuses).toEqual([404, 404, 404, 404, 404]);
    const ws = await upgrade(h, '/alice/synth/ws', { origin: h.url, cookie: bob.cookie });
    expect(ws).toBe(404);
    expect(h.gateway.deps.workspaces.status(ALICE.id).status).toBe('stopped');
    expect((await h.gateway.deps.wsd.status()).map((r) => r.user)).toEqual([]);
    // the 404 page does not say whether alice or her project exists
    const a = await bob.request({ path: '/alice/synth/', headers: NAV });
    const b = await bob.request({ path: '/nobody-here/x/', headers: NAV });
    expect(a.text).toBe(b.text);
  });

  it('keeps the workspace behind its key (403 without or with a wrong key)', async () => {
    await createProject(alice, 'synth');
    const row = (await h.gateway.deps.wsd.status()).find((r) => r.user === ALICE.id)!;
    expect(row).toBeTruthy();
    const ask = (key?: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({ host: row.endpoint.host, port: row.endpoint.port, path: '/control/projects', headers: key === undefined ? {} : { 'x-halugraph-workspace-key': key }, agent: false }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', (e) => ((e as NodeJS.ErrnoException).code === 'ECONNRESET' ? resolve(-1) : reject(e)));
        req.end();
      });
    expect([403, -1]).toContain(await ask());
    expect([403, -1]).toContain(await ask('x'.repeat(43)));
    expect(await ask(row.endpoint.key)).toBe(200);
  }, 180_000);

  it('routes previews by preview id, never starts a workspace for them, and refuses other methods', async () => {
    const me = (await alice.get('/_/api/me')).json();
    const project = me.projects.find((p: { slug: string }) => p.slug === 'synth');
    const previewId = new URL(project.previewBaseUrl).hostname.split('.')[0];
    expect(project.previewBaseUrl).toBe(`http://${previewId}.hlgpv.localhost:${h.port}/preview/`);
    // without the owner's preview cookie (spec §13.7 Preview access): a navigation starts a hand-off, anything else
    // gets 401 — the same for a known and an unknown id, and nothing is looked up or started
    const anon = await h.request({ path: '/preview/', host: h.previewHost(previewId), headers: NAV });
    const unknownNav = await h.request({ path: '/preview/', host: h.previewHost('a'.repeat(16)), headers: NAV });
    expect([anon.status, unknownNav.status]).toEqual([302, 302]);
    expect(new URL(String(anon.headers.location)).pathname).toBe('/_/preview-handoff');
    const plain = await h.request({ path: '/preview/', host: h.previewHost(previewId) });
    const unknown = await h.request({ path: '/preview/', host: h.previewHost('a'.repeat(16)) });
    expect([plain.status, unknown.status]).toEqual([401, 401]);
    // the owner's cookie: the project server is not running yet — asleep, and nothing is started
    const { cookie } = await h.previewAccess(alice, previewId, '/preview/');
    const asleep = await h.request({ path: '/preview/', host: h.previewHost(previewId), cookie, headers: NAV });
    expect(asleep.status).toBe(503);
    expect(asleep.headers['retry-after']).toBe('60');
    expect(h.gateway.deps.workspaces.peekProject(ALICE.id, 'synth')).toBeNull();
    // wake it by opening the project; then the preview index answers with the preview policy
    await openProject(alice, 'synth');
    const index = await h.request({ path: '/preview/', host: h.previewHost(previewId), cookie, headers: NAV });
    expect([200, 404]).toContain(index.status);
    expect(index.headers['referrer-policy']).toBe('no-referrer');
    expect(index.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(index.headers['cache-control']).toBe('private, no-store');
    expect(index.headers['content-security-policy']).toContain(`frame-ancestors ${h.url}`);
    expect(index.headers['set-cookie']).toBeUndefined();
    const post = await h.request({ method: 'POST', path: '/preview/', host: h.previewHost(previewId), cookie, headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(post.status).toBe(405);
    // no API on preview hosts: /_/api/me there → 404, with the session cookie or the preview cookie
    expect((await h.request({ path: '/_/api/me', host: h.previewHost(previewId), cookie: alice.cookie })).status).toBe(404);
    expect((await h.request({ path: '/_/api/me', host: h.previewHost(previewId), cookie })).status).toBe(404);
    // bob, an admin, gets the hand-off's 404 for alice's preview
    await expect(h.previewAccess(bob, previewId)).rejects.toThrow(/hand-off .* answered 404/);
  }, 180_000);

  it('atto programs (spec §15.1): read by their owner, a 404 for anybody else and on a preview host', async () => {
    if (!(await alice.get('/_/api/me')).json().projects.some((p: { slug: string }) => p.slug === 'synth')) await createProject(alice, 'synth');
    await openProject(alice, 'synth');
    const { root } = (await alice.get('/alice/synth/api/project')).json();
    await fsp.mkdir(path.join(root, 'atto'));
    await fsp.writeFile(path.join(root, 'atto/env.atto'), 'atto core 1\nunit env\n');
    await expect.poll(async () => (await alice.get('/alice/synth/api/atto')).json().files.map((f: { name: string }) => f.name), { timeout: 15_000 }).toEqual(['env']);
    expect((await alice.get('/alice/synth/api/atto/file?name=env')).json()).toMatchObject({ name: 'env', text: 'atto core 1\nunit env\n' });
    for (const p of ['/alice/synth/api/atto', '/alice/synth/api/atto/file?name=env']) {
      expect((await bob.get(p)).status, p).toBe(404);
      expect((await h.request({ path: p })).status, p).toBe(401);
    }
    const me = (await alice.get('/_/api/me')).json();
    const id = new URL(me.projects.find((p: { slug: string }) => p.slug === 'synth').previewBaseUrl).hostname.split('.')[0];
    const { cookie } = await h.previewAccess(alice, id, '/preview/');
    expect((await h.request({ path: '/api/atto', host: h.previewHost(id), cookie })).status).toBe(404);
  }, 180_000);

  // a Vite build's page loads <script type="module" crossorigin> and <link rel="stylesheet" crossorigin>: the browser
  // sends Origin (the preview origin) with both — they were 403 JSON on ornio, so every built app was a blank page
  it("serves a build's module script and crossorigin stylesheet to its own page (Origin: the preview origin)", async () => {
    if (!(await alice.get('/_/api/me')).json().projects.some((p: { slug: string }) => p.slug === 'synth')) await createProject(alice, 'synth');
    const me = (await alice.get('/_/api/me')).json();
    const project = me.projects.find((p: { slug: string }) => p.slug === 'synth');
    const previewId = new URL(project.previewBaseUrl).hostname.split('.')[0];
    await openProject(alice, 'synth');
    // a build of its own (a compile id folder), not build/latest: no other test's compile changes what it serves
    const id = '20261002-120000';
    const build = path.join(h.dataDir, 'homes', String(ALICE.id), 'projects', 'synth', 'agents', 'compiles', 'build', id);
    await fsp.mkdir(path.join(build, 'assets'), { recursive: true });
    await fsp.writeFile(path.join(build, 'index.html'), '<!doctype html><script type="module" crossorigin src="./assets/index-a1.js"></script><link rel="stylesheet" crossorigin href="./assets/index-a1.css">\n');
    await fsp.writeFile(path.join(build, 'assets', 'index-a1.js'), 'document.title = "ok";\n');
    await fsp.writeFile(path.join(build, 'assets', 'index-a1.css'), 'body { margin: 0; }\n');
    // the owner's preview cookie (spec §13.7 Preview access)
    const { cookie } = await h.previewAccess(alice, previewId, `/preview/${id}/`);
    // what a browser sends: the scheme of the public URL + the Host it requested
    const scheme = new URL(h.url).protocol;
    const sub = (dest: string, o: { origin?: string; host?: string } = {}) => {
      const host = o.host ?? h.previewHost(previewId);
      return h.request({ path: `/preview/${id}/assets/index-a1.${dest === 'script' ? 'js' : 'css'}`, host, cookie, headers: { origin: o.origin ?? `${scheme}//${host}`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': dest } });
    };
    const js = await sub('script');
    expect(js.status, js.text).toBe(200);
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect(js.text).toBe('document.title = "ok";\n');
    const css = await sub('style');
    expect(css.status, css.text).toBe(200);
    expect(css.headers['content-type']).toMatch(/^text\/css/);
    // the page itself (a navigation: no Origin)
    const page = await h.request({ path: `/preview/${id}/`, host: h.previewHost(previewId), cookie, headers: NAV });
    expect(page.status).toBe(200);
    // its host with a trailing dot is sent to the canonical host first (cookies and the callback live on one host);
    // there the page's own Origin goes through, whatever preview URL the project server was started with
    const dotted = h.previewHost(previewId).replace(/:(\d+)$/, '.:$1');
    const moved = await sub('script', { host: dotted });
    expect([moved.status, moved.headers.location]).toEqual([301, `${scheme}//${h.previewHost(previewId)}/preview/${id}/assets/index-a1.js`]);
    expect((await sub('script')).status).toBe(200);
    // without the cookie the build's files answer 401
    expect((await h.request({ path: `/preview/${id}/assets/index-a1.js`, host: h.previewHost(previewId), headers: { origin: `${scheme}//${h.previewHost(previewId)}`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'script' } })).status).toBe(401);
    // the editor's origin and another project's preview origin are not this preview's page (passed on: refused)
    const otherPreview = `${scheme}//${h.previewHost('c'.repeat(16))}`;
    for (const origin of [h.url.replace(/\/$/, ''), otherPreview, `${scheme === 'http:' ? 'https:' : 'http:'}//${h.previewHost(previewId)}`]) {
      expect((await sub('script', { origin })).status, origin).toBe(403);
    }
  }, 180_000);

  it('refuses a fetch and a WebSocket from a preview page to the main site', async () => {
    const previewOrigin = `http://${'b'.repeat(16)}.hlgpv.localhost:${h.port}`;
    const cross = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' };
    // even if a browser sent the cookie, Fetch Metadata and Origin refuse it
    const get = await alice.request({ path: '/_/api/me', headers: { ...cross, origin: previewOrigin } });
    expect(get.status).toBe(403);
    const post = await alice.request({ method: 'POST', path: '/_/api/projects', headers: { ...cross, origin: previewOrigin, 'content-type': 'application/json' }, body: JSON.stringify({ slug: 'evil' }) });
    expect(post.status).toBe(403);
    const ws = await upgrade(h, '/alice/synth/ws', { origin: previewOrigin, cookie: alice.cookie });
    expect(ws).toBe(403);
    expect(Object.values((await h.gateway.deps.users.get(ALICE.id))!.projects).map((p) => p.slug)).toEqual(['synth']);
  });
});
