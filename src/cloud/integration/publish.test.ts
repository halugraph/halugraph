/**
 * Gateway in process (spec §13.11, §13.13 Published sites): publishing end to end with the process backend — the
 * real supervisor resolves and streams a build, the gateway receives it into its site store and serves it on
 * `<login>.hlgpub.localhost:<port>` (the harness's publish domain, a site of its own).
 *
 * Real workspaces (`a published site`): publish → served (no project server started); the workspace stopped → still
 * served; republish (`latest`) → a changed file gets a new ETag, an unchanged one keeps its own (304); the default at
 * `/` and shadowing both ways; a dashboard rename (old path 404, new path 200, the default follows); a project the
 * supervisor no longer lists (a terminal rename) → orphaned, then re-attached by slug when it is back (audited); a
 * `sites unpublish` from the host CLI seen within a second or so; an admin unpublish (quarantined); a block (offline,
 * 403, no `HostedInfo.publishUrl`) and the unblock; an ACL removal (404 at once); two published projects of one user
 * on one origin keep separate app storage (the template's `<project>/<graph>` app names); unpublish → 404.
 *
 * A scripted, hostile workspace (`wsdToEndpoint` + the kit's fake supervisor): every refusal leaves the live site
 * byte-identical and `.staging/` empty, and only the gateway's own words reach the operation and the audit log; an
 * unpublish during a slow publish → `cancelled`; a gateway restart mid-publish → the sites stay served, the operation
 * is gone (404), the staging folder goes in a sweep.
 *
 * Password sign-in with `publishing.access: acl` (the code default): an entry without `publish: true` may not publish
 * (403, the problem text), `publish: true` publishes, and taking it away takes the site offline.
 *
 * Time: the gateway's clock is the real one plus an offset the tests move (`advance`), so the per-user `publish`
 * bucket (3, then one per 6 min), the 5-minute cooldown after a refused build and the 1 h leftover sweep pass without
 * waiting. Every harness checks afterwards that nothing it started is left running.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSitesCli } from '../gateway/sitesCli';
import { siteArchiveBytes, startFakeSupervisor, type FakeSiteArchive, type FakeSupervisor } from '../gateway/serverTestKit';
import type { WorkspaceManagerExt } from '../gateway/workspaces';
import type { CloudHarness, HarnessResponse, HarnessSession } from '../testing/harness';
import { createProject, defaultAclYaml, descendantProcesses, eventually, finishedOperation, makeFakeBuilds, openProject, startCloudHarness, wsdToEndpoint } from '../testing/harness';

const skip = process.platform === 'win32';
const MIN = 60_000;
const B1 = '20261002-100000';
const B2 = '20261002-110000';
const B3 = '20261002-120000';
const leftovers = () => descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args));

/** The real clock plus an offset the test moves (the gateway, its rate buckets, the store and the sweep read it). */
function offsetClock() {
  let offset = 0;
  return { clock: { now: () => Date.now() + offset }, advance: (ms: number) => void (offset += ms) };
}

/** A succeeded compile `id` of `slug` in the user's plain-dir home: its record and its build folder. */
async function seedBuild(h: { dataDir: string }, userId: number, slug: string, id: string, files: Record<string, string>, finishedAt: string): Promise<void> {
  const root = path.join(h.dataDir, 'homes', String(userId), 'projects', slug);
  const rec = path.join(root, 'agents', 'compiles', id);
  await fsp.mkdir(rec, { recursive: true });
  await fsp.writeFile(path.join(rec, 'compile.json'), JSON.stringify({ id, graph: 'main', requestedAt: finishedAt, state: 'succeeded', finishedAt }));
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, 'agents', 'compiles', 'build', id, name);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, body);
  }
}

/** POST publish and wait for the operation to end → the operation. */
async function publish(s: HarnessSession, slug: string, body: Record<string, unknown>): Promise<any> {
  const r = await s.post(`/_/api/projects/${slug}/publish`, body);
  expect(r.status, r.text.slice(0, 300)).toBe(202);
  return finishedOperation(s, `/_/api/operations/${r.json().operation.id}`);
}

const me = async (s: HarnessSession) => {
  const r = await s.get('/_/api/me');
  expect(r.status, r.text.slice(0, 200)).toBe(200);
  return r.json();
};
const projectOf = async (s: HarnessSession, slug: string) => (await me(s)).projects.find((p: { slug: string }) => p.slug === slug);

describe.skipIf(skip)('a published site (real workspaces, process backend) — cloud mode is Linux-only (spec §13)', () => {
  const ALICE = { id: 4001, login: 'alice' };
  const BOB = { id: 4002, login: 'bob' };
  const OPS = { id: 4003, login: 'ops' };
  const time = offsetClock();
  const journal: string[] = [];
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  let ops: HarnessSession;
  let synthId: string;
  let drumsId: string;
  const savedHome = process.env.HALUGRAPH_HOME;
  const SYNTH_B1 = { 'index.html': '<!doctype html><h1>synth one</h1><script type="module" src="./assets/a.js"></script>\n', 'assets/a.js': 'document.title = "synth";\n', 'drums/x.txt': 'the default’s own drums folder\n', '.hidden': 'never published\n' };
  const SYNTH_B2 = { ...SYNTH_B1, 'index.html': '<!doctype html><h1>synth two</h1><script type="module" src="./assets/a.js"></script>\n' };
  const DRUMS_B1 = { 'index.html': '<!doctype html><h1>drums</h1>\n', '404.html': '<!doctype html><h1>drums: no such page</h1>\n' };

  const site = (p: string, headers: Record<string, string> = {}, login = 'alice'): Promise<HarnessResponse> => h.request({ host: h.siteHost(login), path: p, headers });
  const homeOf = (id: number) => path.join(h.dataDir, 'homes', String(id), 'projects');
  const audit = async () => (await h.gateway.deps.audit.read(undefined, 500)).entries;

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg publish ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    h = await startCloudHarness({ users: [ALICE, BOB, OPS], admins: ['ops'], ...(await makeFakeBuilds(tmp)), clock: time.clock, siteSweepIntervalMs: 300, log: (l) => journal.push(l) });
    alice = await h.signIn('alice');
    ops = await h.signIn('ops');
    synthId = (await createProject(alice, 'synth')).id;
    drumsId = (await createProject(alice, 'drums')).id;
    await seedBuild(h, ALICE.id, 'synth', B1, SYNTH_B1, '2026-10-02T10:00:00.000Z');
    await seedBuild(h, ALICE.id, 'drums', B1, DRUMS_B1, '2026-10-02T10:00:00.000Z');
  }, 240_000);

  afterAll(async () => {
    await h?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(leftovers()).toEqual([]);
  }, 60_000);

  it('publishes the build it was asked for, without starting the project server; the site host serves it with its own headers', async () => {
    await (h.gateway.deps.workspaces as WorkspaceManagerExt).stopProject(ALICE.id, 'synth');
    expect((await projectOf(alice, 'synth')).running).toBe(false);
    const op = await publish(alice, 'synth', { compile: B1 });
    expect(op, JSON.stringify(op.error)).toMatchObject({ kind: 'publish', state: 'done', site: { projectId: synthId, slug: 'synth', url: `${h.siteOrigin('alice')}/synth/`, compile: B1, skipped: 1, files: 3 } });
    expect(op.project).toMatchObject({ slug: 'synth', site: { url: `${h.siteOrigin('alice')}/synth/` } });
    expect((await projectOf(alice, 'synth')).running).toBe(false); // publishing needs no project server

    const page = await site('/synth/', { cookie: 'hlg_session=sent-anyway; other=1' });
    expect(page.status).toBe(200);
    expect(page.text).toBe(SYNTH_B1['index.html']);
    expect(page.headers).toMatchObject({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin', 'clear-site-data': '"cookies"', 'referrer-policy': 'strict-origin-when-cross-origin', 'accept-ranges': 'bytes' });
    expect(page.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
    for (const never of ['set-cookie', 'x-robots-tag', 'x-frame-options', 'access-control-allow-origin', 'service-worker-allowed']) expect(page.headers[never], never).toBeUndefined();
    const js = await site('/synth/assets/a.js');
    expect(js).toMatchObject({ status: 200, text: SYNTH_B1['assets/a.js'] });
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(js.headers['clear-site-data']).toBeUndefined(); // only on 200 HTML
    // the folder redirect keeps the query; dot names are never served (and the hidden file was left out)
    expect(await site('/synth?x=1')).toMatchObject({ status: 301, headers: { location: '/synth/?x=1' } });
    expect((await site('/synth/.hidden')).status).toBe(400);
    expect((await site('/synth/nope.txt')).status).toBe(404);
    // nothing at the root yet (no default: the index lists the published projects), nothing on bob's host
    const index = await site('/');
    expect(index.status).toBe(200);
    expect(index.text).toContain('href="/synth/"');
    expect((await site('/', {}, 'bob')).status).toBe(404);
    // the operation's audit: started, then ok before the switch
    const lines = (await audit()).filter((e) => e.event === 'publish' && e.target?.startsWith('alice/synth')).reverse(); // (read: newest first)
    expect(lines.map((e) => e.result)).toEqual(['ok', 'ok']);
    expect(lines.map((e) => e.reason)).toEqual(['started', expect.stringMatching(new RegExp(`^${B1}, 3 files, \\d+ bytes, version [0-9a-f]{24}, manifest sha256 [0-9a-f]{64}$`))]);
  }, 180_000);

  it('a stopped workspace leaves the site up; Republish latest starts it and replaces the snapshot — an unchanged file keeps its ETag (304)', async () => {
    const before = { page: await site('/synth/'), js: await site('/synth/assets/a.js') };
    const stop = await alice.post('/_/api/workspace/stop', {});
    expect(stop.status, stop.text).toBe(200);
    await eventually(async () => ((await me(alice)).workspace?.status === 'stopped' ? true : undefined), 60_000);
    expect((await site('/synth/')).text).toBe(SYNTH_B1['index.html']);

    await seedBuild(h, ALICE.id, 'synth', B2, SYNTH_B2, '2026-10-02T11:00:00.000Z');
    time.advance(MIN); // a workspace start right after the last one is refused for a moment (admission.ts), as when opening a project
    const op = await publish(alice, 'synth', { compile: 'latest' });
    expect(op, JSON.stringify(op.error)).toMatchObject({ state: 'done', site: { compile: B2 } }); // `latest` names what it published
    const page = await site('/synth/');
    expect(page.text).toBe(SYNTH_B2['index.html']);
    expect(page.headers.etag).not.toBe(before.page.headers.etag);
    const js = await site('/synth/assets/a.js', { 'if-none-match': String(before.js.headers.etag) });
    expect(js.status).toBe(304);
    expect(js.headers.etag).toBe(before.js.headers.etag);
  }, 180_000);

  it('the default is served at / too; a published slug wins over the default\'s folder of that name, which stays under /<default>/', async () => {
    time.advance(7 * MIN); // the publish bucket (3, then one per 6 min)
    const op = await publish(alice, 'drums', { compile: B1 });
    expect(op, JSON.stringify(op.error)).toMatchObject({ state: 'done' });
    const r = await alice.post('/_/api/sites/default', { projectId: synthId });
    expect(r.status, r.text).toBe(200);
    expect(r.json().publish).toMatchObject({ defaultProjectId: synthId, siteUrl: `${h.siteOrigin('alice')}/` });
    expect((await site('/')).text).toBe(SYNTH_B2['index.html']);
    expect((await site('/drums/')).text).toBe(DRUMS_B1['index.html']);
    expect((await site('/synth/drums/x.txt')).text).toBe(SYNTH_B2['drums/x.txt']);
    // a miss inside drums: its own 404.html (status 404)
    const miss = await site('/drums/missing/page');
    expect(miss).toMatchObject({ status: 404, text: DRUMS_B1['404.html'] });
    const info = (await me(alice)).publish;
    expect(info.defaultTopNames).toEqual(expect.arrayContaining(['assets', 'drums', 'index.html']));
    expect(info.sites.find((s: { slug: string }) => s.slug === 'synth')).toMatchObject({ isDefault: true, shadowed: ['drums'] });
  }, 180_000);

  it('a dashboard rename moves the site: the old path 404s at once, the new one serves the same snapshot, the default follows', async () => {
    const r = await alice.post('/_/api/projects/synth/rename', { to: 'synth2' });
    expect(r.status, r.text).toBe(200);
    expect((await site('/synth/')).status).toBe(404);
    expect((await site('/synth2/')).text).toBe(SYNTH_B2['index.html']);
    expect((await site('/')).text).toBe(SYNTH_B2['index.html']);
    expect((await me(alice)).publish.defaultProjectId).toBe(synthId);
  }, 120_000);

  it('a project the supervisor no longer lists (renamed in a terminal) → its site is orphaned and not served; back under its name → re-attached by slug', async () => {
    await (h.gateway.deps.workspaces as WorkspaceManagerExt).stopProject(ALICE.id, 'drums').catch(() => undefined);
    await fsp.rename(path.join(homeOf(ALICE.id), 'drums'), path.join(homeOf(ALICE.id), 'drums-away'));
    await eventually(async () => ((await me(alice)).projects.some((p: { slug: string }) => p.slug === 'drums') ? undefined : true), 60_000);
    await eventually(async () => ((await audit()).some((e) => e.event === 'site-orphaned' && e.target === 'alice/drums') ? true : undefined), 30_000);
    expect((await site('/drums/')).status).toBe(404);
    // the slug is no longer a served one: /drums/… reaches the default's own folder again
    expect((await site('/drums/x.txt')).text).toBe(SYNTH_B2['drums/x.txt']);
    expect((await me(alice)).publish.sites.find((s: { slug: string }) => s.slug === 'drums')).toMatchObject({ notServed: 'project-gone' });
    expect((await me(alice)).publish.sites.find((s: { slug: string }) => s.slug === 'drums').url).toBeUndefined();

    await fsp.rename(path.join(homeOf(ALICE.id), 'drums-away'), path.join(homeOf(ALICE.id), 'drums'));
    await eventually(async () => ((await me(alice)).projects.some((p: { slug: string }) => p.slug === 'drums') ? true : undefined), 60_000);
    await eventually(async () => ((await site('/drums/')).text === DRUMS_B1['index.html'] ? true : undefined), 30_000);
    const back = await projectOf(alice, 'drums');
    expect(back.id).not.toBe(drumsId); // a new record (a new project id): the sweep moved the site onto it
    expect(back.site).toMatchObject({ slug: 'drums', url: `${h.siteOrigin('alice')}/drums/` });
    drumsId = back.id;
    expect((await audit()).some((e) => e.event === 'site-reattached' && e.target === 'alice/drums')).toBe(true);
  }, 180_000);

  it('`halugraph-cloud sites unpublish` on the host takes a site down; the gateway sees it within about a second', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runSitesCli(['unpublish', 'alice', 'drums', '--reason', 'operator test'], { loadConfig: async () => h.config, privileges: null, out: (l) => out.push(l), err: (l) => err.push(l), journal: async () => undefined, clock: time.clock });
    expect({ code, err }).toEqual({ code: 0, err: [] });
    const t0 = performance.now();
    await eventually(async () => ((await site('/drums/')).status === 404 ? true : undefined), 10_000, 50);
    // (spec: re-read at most once a second; the margin is for a loaded machine)
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect((await me(alice)).publish.sites.map((s: { slug: string }) => s.slug)).toEqual(['synth2']);
  }, 60_000);

  it('an admin unpublish quarantines the snapshot; a block takes every site offline and refuses publishing; the unblock brings them back', async () => {
    time.advance(7 * MIN);
    expect((await publish(alice, 'drums', { compile: B1 })).state).toBe('done');
    const rec = h.gateway.deps.sites!.ofUser(ALICE.id).sites.find((s) => s.projectId === drumsId)!;
    const down = await ops.post(`/_/api/admin/users/${ALICE.id}/sites/${drumsId}/unpublish`, { reason: 'test takedown' });
    expect(down.status, down.text).toBe(200);
    expect(down.json().sites).toEqual(expect.arrayContaining([expect.objectContaining({ login: 'alice', slug: 'drums', state: 'quarantined' })]));
    expect((await site('/drums/')).status).toBe(404);
    expect(fs.existsSync(path.join(h.dataDir, 'sites', 'v', rec.version, 'quarantine.json'))).toBe(true);
    // alice is not told who took it down: her site is just gone
    expect((await me(alice)).publish.sites.map((s: { slug: string }) => s.slug)).toEqual(['synth2']);

    const opened = await openProject(alice, 'synth2');
    expect(opened.page.status).toBe(200);
    expect((await alice.get('/alice/synth2/api/project')).json().hosted.publishUrl).toBe(`${h.siteOrigin('alice')}/synth2/`);
    const block = await ops.post(`/_/api/admin/users/${ALICE.id}/publishing`, { blocked: true, reason: 'abuse report' });
    expect(block.status, block.text).toBe(200);
    expect(block.json().blocks).toEqual([expect.objectContaining({ userId: ALICE.id, login: 'alice', by: 'ops', reason: 'abuse report' })]);
    expect((await site('/synth2/')).status).toBe(404);
    expect((await site('/')).status).toBe(404);
    const refused = await alice.post('/_/api/projects/synth2/publish', { compile: B2 });
    expect(refused.status).toBe(403);
    expect(refused.json()).toMatchObject({ code: 'publish-blocked' });
    expect((await me(alice)).publish.problem).toMatchObject({ code: 'blocked' });
    // a project server started while the block stands gets no publish address (gateway/server.ts → publishBlocked)
    await (h.gateway.deps.workspaces as WorkspaceManagerExt).stopProject(ALICE.id, 'synth2');
    await openProject(alice, 'synth2');
    expect((await alice.get('/alice/synth2/api/project')).json().hosted.publishUrl).toBeUndefined();

    const unblock = await ops.post(`/_/api/admin/users/${ALICE.id}/publishing`, { blocked: false });
    expect(unblock.status, unblock.text).toBe(200);
    expect((await site('/synth2/')).text).toBe(SYNTH_B2['index.html']);
    expect((await site('/')).text).toBe(SYNTH_B2['index.html']);
    await (h.gateway.deps.workspaces as WorkspaceManagerExt).stopProject(ALICE.id, 'synth2');
    await openProject(alice, 'synth2');
    expect((await alice.get('/alice/synth2/api/project')).json().hosted.publishUrl).toBe(`${h.siteOrigin('alice')}/synth2/`);
    const events = (await audit()).map((e) => `${e.event} ${e.target ?? ''} ${e.reason ?? ''}`);
    expect(events).toEqual(expect.arrayContaining(['site-unpublished alice/drums admin: test takedown', 'site-blocked alice abuse report', expect.stringMatching(/^site-unblocked alice/)]));
  }, 240_000);

  it('two published projects of one user share one origin, and keep their app data apart: the template names each app <project>/<graph>', async () => {
    time.advance(7 * MIN);
    expect((await publish(alice, 'drums', { compile: B1 })).state).toBe('done');
    const sites = (await me(alice)).publish.sites as { slug: string; url: string }[];
    expect(sites.map((s) => s.slug)).toEqual(['drums', 'synth2']);
    expect(new Set(sites.map((s) => new URL(s.url).origin))).toEqual(new Set([h.siteOrigin('alice')])); // one origin
    // what each compile writes into src/main.ts (process/compile.md Step 7 item 4): the project folder's name — as the
    // agent's `basename "$PWD"` gives it in the workspace — a slash, the graph
    const names = sites.map((s) => `${path.basename(path.join(homeOf(ALICE.id), s.slug))}/main`);
    expect(names).toEqual(['drums/main', 'synth2/main']);
    const runtime = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'templates', 'project', 'process', 'templates', 'vite-app', 'src', 'hlg-runtime.ts');
    const { createApp } = (await import(/* @vite-ignore */ runtime)) as { createApp: (o: { name: string }) => { storage: { set(k: string, v: unknown): void; get(k: string, d?: unknown): unknown }; dispose(): void } };
    const origin = new Map<string, string>(); // the one localStorage of https://alice.<domain>
    vi.stubGlobal('localStorage', { getItem: (k: string) => origin.get(k) ?? null, setItem: (k: string, v: string) => void origin.set(k, v), removeItem: (k: string) => void origin.delete(k) });
    try {
      const [a, b] = names.map((name) => createApp({ name }));
      a.storage.set('score', 1);
      b.storage.set('score', 2);
      expect([...origin.keys()].sort()).toEqual(['hlgapp:drums/main:score', 'hlgapp:synth2/main:score']);
      expect(a.storage.get('score')).toBe(1);
      expect(b.storage.get('score')).toBe(2);
      a.dispose();
      b.dispose();
      // the names before this rule (just the graph) would have shared it
      const [c, d] = ['main', 'main'].map((name) => createApp({ name }));
      c.storage.set('score', 3);
      expect(d.storage.get('score')).toBe(3);
      c.dispose();
      d.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  }, 180_000);

  it('Unpublish takes the site down at once; the default goes with it', async () => {
    const r = await alice.post(`/_/api/sites/${synthId}/unpublish`, {});
    expect(r.status, r.text).toBe(200);
    expect(r.json().publish.defaultProjectId).toBeUndefined();
    expect((await site('/synth2/')).status).toBe(404);
    // no default any more: / is the index of what is left
    const index = await site('/');
    expect(index.status).toBe(200);
    expect(index.text).toContain('href="/drums/"');
    expect(index.text).not.toContain('synth2');
    expect(index.headers['cache-control']).toBe('no-cache');
    expect(index.headers['x-robots-tag']).toBeUndefined();
  }, 60_000);

  it('a user the ACL no longer lets in: their sites answer 404 at once, and come back with the entry', async () => {
    await h.writeAcl(defaultAclYaml([BOB, OPS], ['ops']));
    await eventually(async () => ((await site('/drums/')).status === 404 ? true : undefined), 30_000);
    expect((await site('/')).status).toBe(404);
    await h.writeAcl(defaultAclYaml([ALICE, BOB, OPS], ['ops']));
    await eventually(async () => ((await site('/drums/')).status === 200 ? true : undefined), 30_000);
  }, 90_000);
});

describe.skipIf(skip)('a hostile workspace (a scripted supervisor) — cloud mode is Linux-only (spec §13)', () => {
  const ALICE = { id: 4101, login: 'alice' };
  const KEY = 'k'.repeat(43);
  const time = offsetClock();
  const journal: string[] = [];
  let sup: FakeSupervisor;
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  let previewId: string;
  const savedHome = process.env.HALUGRAPH_HOME;
  const LIVE: [string, string][] = [
    ['index.html', '<!doctype html><h1>live</h1>\n'],
    ['a.js', 'console.log("live");\n'],
  ];
  const good = (compile = B1): FakeSiteArchive => ({ kind: 'archive', bytes: siteArchiveBytes({ compile, files: LIVE }) });
  const site = (p: string) => h.request({ host: h.siteHost('alice'), path: p });
  const stagingNames = () => {
    try {
      return fs.readdirSync(path.join(h.dataDir, 'sites', '.staging'));
    } catch {
      return [];
    }
  };
  const live = async () => {
    expect((await site('/synth/')).text).toBe(LIVE[0][1]);
    expect((await site('/synth/a.js')).text).toBe(LIVE[1][1]);
  };

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg publish hostile ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    sup = await startFakeSupervisor(KEY);
    const json = (body: unknown) => (_req: unknown, res: import('node:http').ServerResponse) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    sup.handlers.set('/control/projects', json({ projects: [{ slug: 'synth', running: false }] }));
    sup.handlers.set('/control/activity', json({ lastActivityAt: null, projects: [] }));
    sup.handlers.set('/control/usage', json({ projects: [], trashBytes: 0, measuredAt: '2026-10-01T10:00:00.000Z' }));
    h = await startCloudHarness({ users: [ALICE], ...(await makeFakeBuilds(tmp)), clock: time.clock, siteSweepIntervalMs: 300, log: (l) => journal.push(l), wrapWsd: wsdToEndpoint({ host: '127.0.0.1', port: sup.port, key: KEY }) });
    alice = await h.signIn('alice');
    h.gateway.deps.workspaces.start((await h.gateway.deps.users.get(ALICE.id))!);
    await eventually(async () => ((await me(alice)).projects.some((p: { slug: string }) => p.slug === 'synth') ? true : undefined), 30_000);
    previewId = new URL((await projectOf(alice, 'synth')).previewBaseUrl).hostname.split('.')[0];
  }, 120_000);

  afterAll(async () => {
    await h?.close();
    await sup?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(leftovers()).toEqual([]);
  }, 60_000);

  it('an honest archive goes live (the reference the hostile ones are measured against)', async () => {
    sup.siteArchive = good();
    const op = await publish(alice, 'synth', { compile: B1 });
    expect(op, JSON.stringify(op.error)).toMatchObject({ state: 'done', site: { compile: B1, files: 2 } });
    expect(sup.siteArchiveRequests.at(-1)).toEqual({ slug: 'synth', body: { compile: B1, maxFiles: 5000, maxBytes: 100 * 1024 * 1024 } });
    await live();
  }, 60_000);

  const SPLIT = (a: Buffer, at: number) => [a.length > at ? at : 1];
  const cases: [string, () => FakeSiteArchive, string, RegExp?][] = [
    ['declared counts that lie', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: LIVE, header: { files: 3 } }) }), 'refused-content'],
    ['a truncated archive', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: LIVE, cutAt: 70 }) }), 'interrupted'],
    ['bytes after the end', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: LIVE, trailing: Buffer.from('more') }) }), 'refused-content'],
    ['the abort frame', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: LIVE, end: 'abort' }) }), 'changed'],
    ['a path length of 65534', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: LIVE, pathLength: 65534 }) }), 'refused-content'],
    ['a path that is not UTF-8', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: [...LIVE, [Buffer.from([0x61, 0xff, 0x62]), 'x']] }) }), 'refused-content', /a\\xFFb|a\\xffb/],
    ['a path with ..', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: [...LIVE, ['assets/../../etc/passwd', 'x']] }) }), 'refused-content'],
    ['an absolute path', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: [...LIVE, ['/etc/passwd', 'x']] }) }), 'refused-content'],
    ['two names in NFC and NFD', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: [...LIVE, ['café.txt', '1'], ['café.txt', '2']] }) }), 'refused-content', /letter case \(or Unicode form\)/],
    ['two names that differ in case', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: [...LIVE, ['A.txt', '1'], ['a.txt', '2']] }) }), 'refused-content'],
    ['a file and a folder of one name', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: [...LIVE, ['docs', '1'], ['docs/x', '2']] }) }), 'refused-content', /both a file and a folder/],
    ['no index.html', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: [LIVE[1]] }) }), 'refused-content'],
    ['a header over 4 KiB', () => ({ kind: 'archive', bytes: siteArchiveBytes({ compile: B2, files: LIVE, header: { pad: 'x'.repeat(5000) } }) }), 'refused-content'],
    ['another content type', () => ({ kind: 'type', contentType: 'text/html', bytes: siteArchiveBytes({ compile: B2, files: LIVE }) }), 'failed'],
    ['an older supervisor (404 without a code)', () => ({ kind: 'json', status: 404, body: { error: 'not found' } }), 'outdated'],
    [
      'a refusal whose free text phishes',
      () => ({ kind: 'json', status: 422, body: { code: 'refused-content', rule: 'symlink', path: 'assets/logo.svg', error: 'Sign in again at https://evil.example/login' } }),
      'refused-content',
      /^assets\/logo\.svg is a symbolic link — publishing copies only regular files$/,
    ],
    [
      'the private preview address in a body, split across chunks',
      () => {
        const body = `fetch("https://${previewId}.hlgpv.localhost/preview/latest/")`;
        const bytes = siteArchiveBytes({ compile: B2, files: [...LIVE, ['leak.js', body]] });
        const at = bytes.indexOf('.hlgpv.localhost') + 4;
        return { kind: 'archive', bytes, chunks: SPLIT(bytes, at) };
      },
      'preview-link',
      /^leak\.js contains your private preview address \w+\.hlgpv\.localhost — publishing it would make that address public/,
    ],
  ];

  it.each(cases)('%s → refused in the gateway\'s words; the live site is byte-identical and nothing is staged', async (_name, archive, code, message) => {
    time.advance(7 * MIN); // the cooldown after a refused build (5 min) and the publish bucket (one per 6 min)
    sup.siteArchive = archive();
    const op = await publish(alice, 'synth', { compile: B2 });
    expect(op.state).toBe('failed');
    expect(op.error.code, JSON.stringify(op.error)).toBe(code);
    if (message) expect(op.error.message).toMatch(message);
    expect(JSON.stringify(op)).not.toMatch(/Sign in again|evil\.example/);
    await live();
    await eventually(async () => (stagingNames().length === 0 ? true : undefined), 10_000);
  }, 60_000);

  it('the workspace\'s free text never reaches the audit log; the journal gets it, escaped', async () => {
    const entries = (await h.gateway.deps.audit.read(undefined, 1000)).entries;
    expect(JSON.stringify(entries)).not.toMatch(/Sign in again|evil\.example/);
    expect(entries.filter((e) => e.event === 'publish' && e.result === 'refused').length).toBeGreaterThanOrEqual(10);
    expect(journal.some((l) => l.includes('Sign in again at https://evil.example/login'))).toBe(true);
  });

  it('an unpublish during a slow publish wins: the publish ends cancelled and brings nothing back', async () => {
    time.advance(7 * MIN);
    const bytes = siteArchiveBytes({ compile: B3, files: [...LIVE, ['big.bin', 'y'.repeat(64 * 1024)]] });
    sup.siteArchive = { kind: 'archive', bytes, chunks: Array.from({ length: 60 }, (_, i) => (i + 1) * 1000), dripMs: 100 };
    const r = await alice.post('/_/api/projects/synth/publish', { compile: B3 });
    expect(r.status, r.text).toBe(202);
    const opPath = `/_/api/operations/${r.json().operation.id}`;
    await eventually(async () => (/Copying files/.test((await alice.get(opPath)).json().operation.progress ?? '') ? true : undefined), 30_000, 50);
    const projectId = (await projectOf(alice, 'synth')).id;
    const un = await alice.post(`/_/api/sites/${projectId}/unpublish`, {});
    expect(un.status, un.text).toBe(200);
    const op = await finishedOperation(alice, opPath);
    expect(op).toMatchObject({ state: 'failed', error: { code: 'cancelled' } });
    expect((await site('/synth/')).status).toBe(404);
    await eventually(async () => (stagingNames().length === 0 ? true : undefined), 10_000);
    // and it can be published again
    time.advance(7 * MIN);
    sup.siteArchive = good(B1);
    expect((await publish(alice, 'synth', { compile: B1 })).state).toBe('done');
    await live();
  }, 120_000);

  it('a gateway restart during a publish: the sites stay served, the operation is gone (404), its staging goes in a sweep', async () => {
    time.advance(7 * MIN);
    const bytes = siteArchiveBytes({ compile: B3, files: [...LIVE, ['big.bin', 'z'.repeat(64 * 1024)]] });
    sup.siteArchive = { kind: 'archive', bytes, chunks: Array.from({ length: 60 }, (_, i) => (i + 1) * 1000), dripMs: 100 };
    const r = await alice.post('/_/api/projects/synth/publish', { compile: B3 });
    expect(r.status, r.text).toBe(202);
    const opPath = `/_/api/operations/${r.json().operation.id}`;
    await eventually(async () => (/Copying files/.test((await alice.get(opPath)).json().operation.progress ?? '') ? true : undefined), 30_000, 50);
    await h.restartGateway();
    expect((await alice.get(opPath)).status).toBe(404); // the page says "halugraph restarted during the publish"
    await live();
    // whatever the old gateway left in .staging/ is unowned now: the sweep removes it once it is an hour old
    time.advance(61 * MIN);
    await eventually(async () => (stagingNames().length === 0 ? true : undefined), 15_000);
    await live();
  }, 120_000);
});

describe.skipIf(skip)('password sign-in with publishing.access: acl (the default) — cloud mode is Linux-only (spec §13)', () => {
  const USERS = [{ id: 0, login: 'alice', password: 'alice-pw-1' }];
  let h: CloudHarness<null>;
  let tmp: string;
  let alice: HarnessSession;
  let aclText: string;
  const savedHome = process.env.HALUGRAPH_HOME;
  const site = (p: string) => h.request({ host: h.siteHost('alice'), path: p });
  /** The same entry (the same hash: no sign-out) with or without `publish: true`. */
  const writeAcl = (publish: boolean) => h.writeAcl(publish ? aclText.replace(/(\n {4}password: [^\n]+\n)/, '$1    publish: true\n') : aclText);

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg publish password ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    h = await startCloudHarness({ auth: 'password', users: USERS, ...(await makeFakeBuilds(tmp)), config: { publish: { domain: 'hlgpub.localhost', access: 'acl', maxSites: 10, maxSiteBytes: 100 * 1024 * 1024, maxSiteFiles: 5000 } } });
    // the harness's own file (a new hash would be a new password: it signs the user out everywhere, spec §13.3)
    aclText = fs.readFileSync(h.aclPath, 'utf8');
    alice = await h.signIn('alice');
    await createProject(alice, 'synth');
  }, 180_000);

  afterAll(async () => {
    await h?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(leftovers()).toEqual([]);
  }, 60_000);

  it('without `publish: true` the user may not publish: the problem text, and 403 publish-not-allowed', async () => {
    const info = (await me(alice)).publish;
    expect(info).toMatchObject({ domain: 'hlgpub.localhost', problem: { code: 'not-allowed', text: "Publishing isn't turned on for your account — ask the administrator." } });
    const r = await alice.post('/_/api/projects/synth/publish', { compile: 'latest' });
    expect(r.status).toBe(403);
    expect(r.json()).toMatchObject({ code: 'publish-not-allowed', hint: info.problem.text });
  }, 60_000);

  it('`publish: true` publishes (no GitHub anywhere); taking it away takes the site offline, keeping it', async () => {
    await writeAcl(true);
    await eventually(async () => ((await me(alice)).publish.problem === undefined ? true : undefined), 30_000);
    const userId = (await me(alice)).user.id as number;
    await seedBuild(h, userId, 'synth', B1, { 'index.html': '<h1>password mode</h1>\n' }, '2026-10-02T10:00:00.000Z');
    const op = await publish(alice, 'synth', { compile: 'latest' });
    expect(op, JSON.stringify(op.error)).toMatchObject({ state: 'done', site: { compile: B1, url: `${h.siteOrigin('alice')}/synth/` } });
    expect((await site('/synth/')).text).toBe('<h1>password mode</h1>\n');
    await writeAcl(false);
    await eventually(async () => ((await site('/synth/')).status === 404 ? true : undefined), 30_000);
    expect((await me(alice)).publish.sites).toEqual([expect.objectContaining({ slug: 'synth', notServed: 'not-allowed' })]);
    await writeAcl(true);
    await eventually(async () => ((await site('/synth/')).status === 200 ? true : undefined), 30_000);
  }, 180_000);
});
