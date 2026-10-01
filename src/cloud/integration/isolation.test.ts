/**
 * Gateway in process (spec §13.11): two users isolated (404 on each other's pages, API and WebSockets, decided
 * before any workspace is contacted), the workspace key (403 without it), preview routing (a preview never starts
 * a workspace; unknown ids 404; GET / HEAD only), and requests from a preview page (API fetch and WebSocket
 * refused).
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
    // the project server is not running yet: asleep, and nothing is started
    const asleep = await h.request({ path: '/preview/', host: h.previewHost(previewId) });
    expect(asleep.status).toBe(503);
    expect(asleep.headers['retry-after']).toBe('60');
    expect(h.gateway.deps.workspaces.peekProject(ALICE.id, 'synth')).toBeNull();
    // an unknown id is the same 404 as an unknown build
    const unknown = await h.request({ path: '/preview/', host: h.previewHost('a'.repeat(16)) });
    expect(unknown.status).toBe(404);
    // wake it by opening the project; then the preview index answers with the preview policy
    await openProject(alice, 'synth');
    const index = await h.request({ path: '/preview/', host: h.previewHost(previewId) });
    expect([200, 404]).toContain(index.status);
    expect(index.headers['referrer-policy']).toBe('no-referrer');
    expect(index.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(index.headers['content-security-policy']).toContain(`frame-ancestors ${h.url}`);
    expect(index.headers['set-cookie']).toBeUndefined();
    const post = await h.request({ method: 'POST', path: '/preview/', host: h.previewHost(previewId), headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(post.status).toBe(405);
    // no API, cookie or login on preview hosts
    expect((await h.request({ path: '/_/api/me', host: h.previewHost(previewId), cookie: alice.cookie })).status).toBe(404);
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
