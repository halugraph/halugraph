/**
 * HTTP API (spec §5.4) against a real, freshly initialized temp project: real templates, real git, a real
 * HTTP server on port 0 (so the Host / Origin checks see real values). Every route incl. errors.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import type { AgentEvent, CompileEvent, MessageEvent, ProjectInfo } from '../shared/types';
import { VIBEGRAPH_VERSION } from '../shared/version';
import { AgentBridge } from './bridge';
import { CompileManager, compilePaths } from './compiles';
import { Git } from './git';
import { createApp, type AppContext } from './http';
import { initProject } from './init';
import { ProjectStore } from './store';
import { HeadTracker } from './state';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('vg-http-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});

interface Harness {
  root: string;
  store: ProjectStore;
  git: Git;
  compiles: CompileManager;
  bridge: AgentBridge;
  server: http.Server;
  port: number;
  url: string;
  onShutdown: ReturnType<typeof vi.fn>;
  api: ReturnType<typeof request>;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];
afterAll(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

async function setup(opts: { uiDir?: string | null } = {}): Promise<Harness> {
  const base = await tmp('vg http ü-');
  const root = path.join(base, 'my project ✨');
  await initProject(root, { name: 'Test Project ✨', git: { env } });
  const git = new Git(root, { env });
  const store = new ProjectStore(root);
  const compiles = new CompileManager(root, store, git);
  await compiles.load();
  const bridge = new AgentBridge({ root });
  const head = new HeadTracker(git);
  await head.refresh();
  let port = 0;
  const info = (): ProjectInfo => ({
    root,
    vg: { vibegraph: VIBEGRAPH_VERSION, name: 'Test Project ✨', description: '', main: 'main' },
    version: VIBEGRAPH_VERSION,
    url: `http://127.0.0.1:${port}/`,
    previewBaseUrl: `http://127.0.0.1:${port}/preview/`,
    socket: null,
    pid: process.pid,
  });
  const onShutdown = vi.fn();
  const ctx: AppContext = { root, store, git, compiles, bridge, info, uiDir: opts.uiDir ?? null, onShutdown, head, security: { host: '127.0.0.1', port: () => port } };
  const server = http.createServer(createApp(ctx));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  const h: Harness = {
    root,
    store,
    git,
    compiles,
    bridge,
    server,
    port,
    url: `http://127.0.0.1:${port}/`,
    onShutdown,
    api: request(server),
    async close() {
      bridge.dispose();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  harnesses.push(h);
  return h;
}

/** JSON request helpers (the UI's way of calling). */
function post(h: Harness, url: string, body: unknown = {}) {
  return h.api.post(url).set('content-type', 'application/json').send(JSON.stringify(body));
}
function put(h: Harness, url: string, body: unknown) {
  return h.api.put(url).set('content-type', 'application/json').send(JSON.stringify(body));
}
function del(h: Harness, url: string) {
  return h.api.delete(url).set('content-type', 'application/json');
}

/** Raw request whose connection we control (long-poll tests). */
function rawRequest(h: Harness, method: string, url: string, body?: unknown): { req: http.ClientRequest; response: Promise<{ status: number; json: any }> } {
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const req = http.request({ host: '127.0.0.1', port: h.port, method, path: url, headers: { 'content-type': 'application/json', ...(data ? { 'content-length': String(data.length) } : {}) } });
  const response = new Promise<{ status: number; json: any }>((resolve, reject) => {
    req.on('response', (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (text += c));
      res.on('end', () => {
        let json: any = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = text;
        }
        resolve({ status: res.statusCode!, json });
      });
    });
    req.on('error', reject);
  });
  req.end(data);
  return { req, response };
}

async function waitFor(pred: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function writeBuild(h: Harness, id: string, files: Record<string, string> = { 'index.html': `<!doctype html><title>build ${id}</title>` }): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(h.root, compilePaths(id).build, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content);
  }
}

// ---------------------------------------------------------------------------

describe('project, state, bulk reads', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });

  it('GET /api/project → ProjectInfo', async () => {
    const res = await h.api.get('/api/project');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ root: h.root, version: VIBEGRAPH_VERSION, url: h.url, pid: process.pid });
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('GET /api/state → full ServerState with the short HEAD sha', async () => {
    const res = await h.api.get('/api/state');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['agent', 'compiles', 'diagnostics', 'dialogs', 'head', 'log', 'notifications', 'pendingEvents', 'project', 'statuses']);
    expect(res.body.head).toBe((await h.git.head())!.slice(0, 7));
    expect(res.body.project.root).toBe(h.root);
  });

  it('GET /api/all → vg, graphs and node types with text', async () => {
    const res = await h.api.get('/api/all');
    expect(res.status).toBe(200);
    expect(res.body.vg.name).toBe('Test Project ✨');
    expect(res.body.graphs.main.file).toBe('graphs/main.yml');
    expect(typeof res.body.graphs.main.text).toBe('string');
    expect(res.body.graphs.main.graph.nodes.some((n: { id: string }) => n.id === 'app')).toBe(true);
    expect(res.body.nodes.output.nodeType.function).toBeTruthy();
  });

  it('GET /api/graphs and /api/nodes → sorted lists (nodes with category)', async () => {
    const graphs = (await h.api.get('/api/graphs')).body.graphs as { name: string }[];
    expect(graphs.map((g) => g.name)).toContain('main');
    expect(graphs.map((g) => g.name)).toEqual([...graphs.map((g) => g.name)].sort());
    const nodes = (await h.api.get('/api/nodes')).body.nodes as { name: string; category?: string }[];
    expect(nodes.find((n) => n.name === 'audio/dac')?.category).toBeTruthy();
  });
});

describe('graph and node type CRUD', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });

  it('GET /api/graph?name=main', async () => {
    const res = await h.api.get('/api/graph').query({ name: 'main' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'main', file: 'graphs/main.yml' });
    expect(res.body.graph.nodes.length).toBeGreaterThan(0);
    expect(Array.isArray(res.body.diagnostics)).toBe(true);
  });

  it('missing / invalid / repeated names → 400 with a hint; unknown → 404 listing graphs', async () => {
    for (const q of ['', '?name=', '?name=../x', '?name=/abs', '?name=a%20b', '?name=main&name=other']) {
      const res = await h.api.get(`/api/graph${q}`);
      expect(res.status, q).toBe(400);
      expect(res.body.error).toBeTruthy();
      expect(res.body.hint).toBeTruthy();
    }
    const res = await h.api.get('/api/graph?name=does/not/exist');
    expect(res.status).toBe(404);
    expect(res.body.hint).toContain('main');
  });

  it('PUT a graph object creates the file (no commit) and emits files', async () => {
    const onFiles = vi.fn();
    h.store.on('files', onFiles);
    const headBefore = await h.git.head();
    const res = await put(h, '/api/graph?name=synth/voice', { graph: { description: 'Stimme ✨', nodes: [] } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'synth/voice', file: 'graphs/synth/voice.yml', created: true, changed: true });
    expect(res.body.graph.description).toBe('Stimme ✨');
    expect(fs.existsSync(path.join(h.root, 'graphs/synth/voice.yml'))).toBe(true);
    expect(await h.git.head()).toBe(headBefore);
    expect(onFiles).toHaveBeenCalledWith([{ kind: 'graph', name: 'synth/voice', event: 'add' }]);
    h.store.off('files', onFiles);
  });

  it('PUT YAML text verbatim; invalid YAML → 400; neither graph nor text → 400', async () => {
    const text = 'description: from text\nnodes: []\n';
    const res = await put(h, '/api/graph?name=texty', { text });
    expect(res.status).toBe(200);
    expect(fs.readFileSync(path.join(h.root, 'graphs/texty.yml'), 'utf8')).toBe(text);
    const bad = await put(h, '/api/graph?name=texty', { text: 'nodes: [unclosed' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/YAML/);
    const none = await put(h, '/api/graph?name=texty', {});
    expect(none.status).toBe(400);
    expect(none.body.hint).toMatch(/graph|text/);
    const wrong = await put(h, '/api/graph?name=texty', { graph: 'nope' });
    expect(wrong.status).toBe(400);
  });

  it('DELETE a graph, then 404', async () => {
    await put(h, '/api/graph?name=gone', { graph: { description: '', nodes: [] } });
    const res = await del(h, '/api/graph?name=gone');
    expect(res.status).toBe(200);
    expect(res.body.deleted).toEqual(['graphs/gone.yml']);
    expect((await del(h, '/api/graph?name=gone')).status).toBe(404);
  });

  it('node types: GET / PUT / DELETE', async () => {
    const got = await h.api.get('/api/node?name=audio/dac');
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ name: 'audio/dac', file: 'nodes/audio/dac.yaml' });
    expect(got.body.nodeType.function).toBeTruthy();
    const created = await put(h, '/api/node?name=my/thing', { nodeType: { function: 'Does ✨', approach: '', deliverables: '', preconditions: '' } });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ file: 'nodes/my/thing.yaml', created: true });
    expect(created.body.nodeType.function).toBe('Does ✨');
    const text = await put(h, '/api/node?name=my/thing', { text: 'function: from text\n' });
    expect(text.status).toBe(200);
    expect(text.body.nodeType.function).toBe('from text');
    expect((await put(h, '/api/node?name=my/thing', {})).status).toBe(400);
    expect((await h.api.get('/api/node?name=nope/nope')).status).toBe(404);
    expect((await h.api.get('/api/node?name=..')).status).toBe(400);
    expect((await del(h, '/api/node?name=my/thing')).status).toBe(200);
    expect((await del(h, '/api/node?name=my/thing')).status).toBe(404);
  });
});

describe('save, history, validate, resolved', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });

  it('POST /api/save writes, commits with the default message and updates head', async () => {
    const graph = { description: 'saved ✨', nodes: [] };
    const res = await post(h, '/api/save', { graphs: { 'lib/saved': graph } });
    expect(res.status).toBe(200);
    expect(res.body.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(res.body.message).toBe('Save: graphs lib/saved');
    expect(res.body.written).toEqual(['graphs/lib/saved.yml']);
    expect(await h.git.head()).toBe(res.body.commit);
    const log = await h.git.log(1);
    expect(log[0].message).toBe('Save: graphs lib/saved');
    expect((await h.api.get('/api/state')).body.head).toBe(res.body.commit.slice(0, 7));
  });

  it('save with nothing changed → commit null; custom message; deletes', async () => {
    const same = await post(h, '/api/save', { graphs: { 'lib/saved': { description: 'saved ✨', nodes: [] } } });
    expect(same.body.commit).toBeNull();
    const del = await post(h, '/api/save', { message: 'Remove the saved graph', deleted: { graphs: ['lib/saved'] } });
    expect(del.body.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(del.body.deleted).toEqual(['graphs/lib/saved.yml']);
    expect((await h.git.log(1))[0].message).toBe('Remove the saved graph');
  });

  it('save validation errors → 400 and nothing written', async () => {
    const res = await post(h, '/api/save', { graphs: { '../evil': { description: '', nodes: [] } } });
    expect(res.status).toBe(400);
    expect((await post(h, '/api/save', [1, 2])).status).toBe(400);
    expect((await post(h, '/api/save', { graphs: 'nope' })).status).toBe(400);
  });

  it('GET /api/history (default, limit, invalid limit)', async () => {
    const all = await h.api.get('/api/history');
    expect(all.status).toBe(200);
    expect(all.body.commits.length).toBeGreaterThanOrEqual(2);
    expect(all.body.commits[all.body.commits.length - 1].message).toBe('vibegraph: initialize project');
    const one = await h.api.get('/api/history?limit=1');
    expect(one.body.commits).toHaveLength(1);
    for (const bad of ['abc', '0', '-1', '1.5']) expect((await h.api.get(`/api/history?limit=${bad}`)).status, bad).toBe(400);
  });

  it('GET /api/validate (all, one graph, unknown, invalid)', async () => {
    const all = await h.api.get('/api/validate');
    expect(all.status).toBe(200);
    expect(Array.isArray(all.body.diagnostics)).toBe(true);
    expect((await h.api.get('/api/validate?graph=main')).status).toBe(200);
    expect((await h.api.get('/api/validate?graph=nope')).status).toBe(404);
    expect((await h.api.get('/api/validate?graph=../x')).status).toBe(400);
  });

  it('GET /api/resolved from disk and from a compile snapshot', async () => {
    const live = await h.api.get('/api/resolved?name=main');
    expect(live.status).toBe(200);
    expect(live.body.name).toBe('main');
    expect(live.body.nodes.find((n: { id: string }) => n.id === 'app').definition).toBeTruthy();
    const compile = (await post(h, '/api/compile', {})).body.compile;
    // change the live graph after the snapshot
    await put(h, '/api/graph?name=main', { graph: { description: 'changed later', nodes: [] } });
    const snap = await h.api.get(`/api/resolved?name=main&compile=${compile.id}`);
    expect(snap.status).toBe(200);
    expect(snap.body.description).not.toBe('changed later');
    expect((await h.api.get('/api/resolved?name=main')).body.description).toBe('changed later');
    expect((await h.api.get('/api/resolved')).status).toBe(400);
    expect((await h.api.get('/api/resolved?name=nope')).status).toBe(404);
    expect((await h.api.get('/api/resolved?name=main&compile=20000101-000000')).status).toBe(404);
    expect((await h.api.get('/api/resolved?name=main&compile=../../x')).status).toBe(404);
    expect((await h.api.get(`/api/resolved?name=not/there&compile=${compile.id}`)).status).toBe(404);
  });
});

describe('compile pipeline', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setup();
  });

  it('POST /api/compile queues a compile event with instructions and a "Waiting for agent…" status', async () => {
    const res = await post(h, '/api/compile', {});
    expect(res.status).toBe(200);
    const record = res.body.compile;
    expect(record).toMatchObject({ graph: 'main', state: 'queued' });
    expect(record.commit).toBe(await h.git.head());
    const [event] = h.bridge.peek() as CompileEvent[];
    expect(event).toMatchObject({ type: 'compile', compileId: record.id, graph: 'main', previewUrl: `/preview/${record.id}/` });
    expect(event.paths).toEqual(compilePaths(record.id));
    expect(event.previous).toBeUndefined();
    expect(event.instructions).toContain(`compile start ${record.id}`);
    expect(event.instructions).toContain(`${h.url}preview/${record.id}/`);
    expect(fs.existsSync(path.join(h.root, compilePaths(record.id).input, 'graphs', 'main.yml'))).toBe(true);
    const state = (await h.api.get('/api/state')).body;
    expect(state.statuses.find((s: { key: string }) => s.key === 'compile')).toMatchObject({ state: 'busy', text: 'Waiting for agent…' });
    expect(state.pendingEvents).toBe(1);
    expect(state.compiles[0].id).toBe(record.id);
    // nobody is connected → the user is told how to start the agent
    expect(state.notifications.some((n: { level: string; message: string }) => n.level === 'warning' && /claude/.test(n.message))).toBe(true);
  });

  it('no "no agent" warning when an agent is connected; unknown / invalid graphs → 400', async () => {
    await h.api.post('/api/agent/hello').set('content-type', 'application/json').set('x-vibegraph-client', 'agent').send('{}');
    await post(h, '/api/compile', { graph: 'examples/synth' });
    expect(h.bridge.getState().notifications.filter((n) => n.level === 'warning')).toEqual([]);
    const unknown = await post(h, '/api/compile', { graph: 'nope' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.hint).toContain('main');
    expect((await post(h, '/api/compile', { graph: 5 })).status).toBe(400);
    expect((await post(h, '/api/compile', { graph: '../x' })).status).toBe(400);
  });

  it('full lifecycle: start → progress → done without build (400) → done → latest + preview + notification', async () => {
    const id = (await post(h, '/api/compile', { graph: 'main' })).body.compile.id as string;
    const started = await post(h, '/api/compile/start', { id });
    expect(started.status).toBe(200);
    expect(started.body.compile.state).toBe('running');
    expect(h.bridge.status('compile')).toMatchObject({ state: 'busy', text: 'Compiling main…' });

    const progress = await post(h, '/api/compile/progress', { id, text: 'Generating modules', progress: 0.5 });
    expect(progress.body.compile.progress).toEqual({ text: 'Generating modules', value: 0.5 });
    expect(h.bridge.status('compile')).toMatchObject({ text: 'Generating modules', progress: 0.5 });

    const early = await post(h, '/api/compile/done', { id, status: 'succeeded' });
    expect(early.status).toBe(400);
    expect(early.body.hint).toContain(`agents/compiles/build/${id}`);

    await writeBuild(h, id, { 'index.html': '<!doctype html><title>ok ✨</title>', 'assets/app.js': 'console.log(1)', 'sub/index.html': 'sub page' });
    const done = await post(h, '/api/compile/done', { id, status: 'succeeded', summary: 'test build' });
    expect(done.status).toBe(200);
    expect(done.body.compile).toMatchObject({ state: 'succeeded', previewUrl: `/preview/${id}/`, summary: 'test build' });
    expect(h.bridge.status('compile')).toBeUndefined();
    const notes = h.bridge.getState().notifications.filter((n) => n.level === 'success');
    expect(notes).toHaveLength(1);
    expect(notes[0].message).toContain(`Build ${id} ready`);
    expect(fs.readFileSync(path.join(h.root, 'agents/compiles/build/latest/index.html'), 'utf8')).toContain('ok ✨');

    const latest = await h.api.get('/preview/latest/');
    expect(latest.status).toBe(200);
    expect(latest.text).toContain('ok ✨');
    expect(latest.headers['cache-control']).toMatch(/no-cache/);
    expect((await h.api.get(`/preview/${id}/`)).text).toContain('ok ✨');
    const js = await h.api.get(`/preview/${id}/assets/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect((await h.api.get(`/preview/${id}/sub/`)).text).toBe('sub page');

    // idempotent retry: no second notification
    expect((await post(h, '/api/compile/done', { id, status: 'succeeded' })).status).toBe(200);
    expect(h.bridge.getState().notifications.filter((n) => n.level === 'success')).toHaveLength(1);
    expect((await h.api.get('/api/compiles')).body.compiles[0]).toMatchObject({ id, state: 'succeeded' });
  });

  it('done --failed → error notification with the summary, status removed', async () => {
    const id = (await post(h, '/api/compile', {})).body.compile.id as string;
    await post(h, '/api/compile/start', { id });
    const res = await post(h, '/api/compile/done', { id, status: 'failed', summary: 'three.js missing' });
    expect(res.body.compile.state).toBe('failed');
    const err = h.bridge.getState().notifications.find((n) => n.level === 'error');
    expect(err?.message).toContain('three.js missing');
    expect(h.bridge.status('compile')).toBeUndefined();
  });

  it('a second compile event carries `previous` and a reuse hint', async () => {
    const first = (await post(h, '/api/compile', {})).body.compile.id as string;
    await writeBuild(h, first);
    await post(h, '/api/compile/done', { id: first, status: 'succeeded' });
    h.bridge.removeEvents(() => true);
    const second = (await post(h, '/api/compile', {})).body.compile.id as string;
    const [event] = h.bridge.peek() as CompileEvent[];
    expect(event.compileId).toBe(second);
    expect(event.previous).toBe(first);
    expect(event.instructions).toContain(first);
  });

  it('cancel: queued compile → cancelled, its undelivered compile event withdrawn, a cancel event queued', async () => {
    const id = (await post(h, '/api/compile', {})).body.compile.id as string;
    const res = await post(h, '/api/compile/cancel', { id });
    expect(res.status).toBe(200);
    expect(res.body.compile.state).toBe('cancelled');
    expect(res.body.cancelled).toBe(true);
    expect(h.bridge.peek().map((e) => e.type)).toEqual(['cancel']);
    expect(h.bridge.peek()[0]).toMatchObject({ compileId: id });
    expect(h.bridge.status('compile')).toBeUndefined();
    // again: nothing changes, nothing queued
    const again = await post(h, '/api/compile/cancel', { id });
    expect(again.body.cancelled).toBe(false);
    expect(h.bridge.pendingEvents).toBe(1);
    // done on a cancelled compile → 200, stays cancelled
    const done = await post(h, '/api/compile/done', { id, status: 'succeeded' });
    expect(done.status).toBe(200);
    expect(done.body.compile.state).toBe('cancelled');
    // start on a cancelled compile → 409 with a hint
    const start = await post(h, '/api/compile/start', { id });
    expect(start.status).toBe(409);
    expect(start.body.hint).toBeTruthy();
  });

  it('cancel of a running compile queues a cancel event for the agent', async () => {
    const id = (await post(h, '/api/compile', {})).body.compile.id as string;
    await h.api.post('/api/agent/wait').set('content-type', 'application/json').send('{"timeout":0}');
    await post(h, '/api/compile/start', { id });
    await post(h, '/api/compile/cancel', { id });
    const [event] = h.bridge.peek();
    expect(event).toMatchObject({ type: 'cancel', compileId: id });
    expect(event.instructions).toMatch(/do not call .*compile done/i);
  });

  it('concurrent compile requests get distinct ids and one event each, in request order', async () => {
    const results = await Promise.all([1, 2, 3].map(() => post(h, '/api/compile', {})));
    const ids = results.map((r) => r.body.compile.id as string);
    expect(new Set(ids).size).toBe(3);
    const events = h.bridge.peek() as CompileEvent[];
    expect(events.map((e) => e.compileId).sort()).toEqual([...ids].sort());
    expect(h.bridge.status('compile')?.text).toBe('Waiting for agent…');
  });

  it('concurrent saves are serialized into separate commits', async () => {
    const saves = await Promise.all(
      ['a', 'b', 'c'].map((n) => post(h, '/api/save', { graphs: { [`par/${n}`]: { description: n, nodes: [] } } })),
    );
    const commits = saves.map((r) => r.body.commit as string);
    expect(new Set(commits).size).toBe(3);
    const log = await h.git.log(3);
    expect(log.map((c) => c.message).sort()).toEqual(['Save: graphs par/a', 'Save: graphs par/b', 'Save: graphs par/c']);
  });

  it('lifecycle request validation: missing / unknown ids, bad status, bad progress', async () => {
    expect((await post(h, '/api/compile/start', {})).status).toBe(400);
    expect((await post(h, '/api/compile/start', { id: '20000101-000000' })).status).toBe(404);
    expect((await post(h, '/api/compile/start', { id: '../../etc' })).status).toBe(404);
    expect((await post(h, '/api/compile/cancel', { id: '20000101-000000' })).status).toBe(404);
    const id = (await post(h, '/api/compile', {})).body.compile.id as string;
    expect((await post(h, '/api/compile/done', { id, status: 'great' })).status).toBe(400);
    expect((await post(h, '/api/compile/done', { id })).status).toBe(400);
    expect((await post(h, '/api/compile/done', { id, status: 'failed', summary: 7 })).status).toBe(400);
    expect((await post(h, '/api/compile/progress', { id })).status).toBe(400);
    expect((await post(h, '/api/compile/progress', { id, text: 'x', progress: 'half' })).status).toBe(400);
  });
});

describe('previews', () => {
  let h: Harness;
  let id: string;
  beforeAll(async () => {
    h = await setup();
  });

  it('nothing built yet → 404 page that says how to compile', async () => {
    const res = await h.api.get('/preview/latest/');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/html/);
    expect(res.text).toMatch(/Compile/);
  });

  it('serves a build; directory → index.html; missing file → 404; dotfiles hidden', async () => {
    id = (await post(h, '/api/compile', {})).body.compile.id;
    await writeBuild(h, id, { 'index.html': 'root page', 'nested/deep/index.html': 'deep page', '.secret': 'hidden', 'data.json': '{"a":1}' });
    expect((await h.api.get(`/preview/${id}/`)).text).toBe('root page');
    expect((await h.api.get(`/preview/${id}/nested/deep/`)).text).toBe('deep page');
    expect((await h.api.get(`/preview/${id}/missing.js`)).status).toBe(404);
    expect((await h.api.get(`/preview/${id}/.secret`)).status).toBe(404);
    expect((await h.api.get(`/preview/${id}/data.json`)).body).toEqual({ a: 1 });
  });

  it('redirects /preview/<id> to /preview/<id>/ (relative asset URLs need the slash)', async () => {
    const res = await h.api.get(`/preview/${id}`).redirects(0);
    expect([301, 302, 307, 308]).toContain(res.status);
    expect(res.headers.location).toBe(`/preview/${id}/`);
    const q = await h.api.get(`/preview/${id}?x=1`).redirects(0);
    expect(q.headers.location).toBe(`/preview/${id}/?x=1`);
  });

  it('invalid ids → 404 page', async () => {
    for (const bad of ['foo', '2026', '20260101-000000-1', 'LATEST']) {
      expect((await h.api.get(`/preview/${bad}/`)).status, bad).toBe(404);
    }
  });

  it('path traversal attempts never leave the build folder', async () => {
    const marker = 'TOP-SECRET-7f3a9c';
    await fsp.writeFile(path.join(h.root, 'secret.txt'), marker);
    await fsp.writeFile(path.join(h.root, 'agents', 'compiles', 'secret.txt'), marker);
    const attempts = [
      `/preview/${id}/../../../../secret.txt`,
      `/preview/${id}/..%2f..%2f..%2f..%2fsecret.txt`,
      `/preview/${id}/%2e%2e/%2e%2e/%2e%2e/%2e%2e/secret.txt`,
      `/preview/latest/..%5c..%5c..%5c..%5csecret.txt`,
      `/preview/..%2f..%2f..%2fsecret.txt/`,
      `/preview/%2e%2e/%2e%2e/secret.txt`,
      `/preview/../secret.txt`,
      `/preview/${id}/%00`,
      `/preview/${id}/....//....//secret.txt`,
      `/preview/${id}/%252e%252e/%252e%252e/secret.txt`,
    ];
    for (const attempt of attempts) {
      const raw = await new Promise<{ status: number; text: string }>((resolve) => {
        http
          .get({ host: '127.0.0.1', port: h.port, path: attempt }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (c: string) => (text += c));
            res.on('end', () => resolve({ status: res.statusCode!, text }));
          })
          .on('error', () => resolve({ status: 0, text: '' }));
      });
      expect(raw.status, attempt).not.toBe(200);
      expect(raw.text, attempt).not.toContain(marker);
    }
  });
});

describe('agent bridge routes', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setup();
  });

  const agent = (hh: Harness, url: string, body: unknown = {}) =>
    hh.api.post(url).set('content-type', 'application/json').set('x-vibegraph-client', 'agent').send(JSON.stringify(body));

  it('hello → project + instructions + pendingEvents; presence connected with the name; logged', async () => {
    const res = await agent(h, '/api/agent/hello', { name: 'Claude ✨' });
    expect(res.status).toBe(200);
    expect(res.body.project.root).toBe(h.root);
    expect(res.body.instructions).toContain('tools/cmd/vibegraph-client wait');
    expect(res.body.pendingEvents).toBe(0);
    expect(h.bridge.presence()).toMatchObject({ connected: true, name: 'Claude ✨' });
    expect(h.bridge.getState().log.some((l) => l.text.includes('Claude ✨'))).toBe(true);
    expect((await agent(h, '/api/agent/hello', { name: 5 })).status).toBe(400);
  });

  it('any request with the agent header marks presence', async () => {
    expect(h.bridge.presence().connected).toBe(false);
    await h.api.get('/api/project');
    expect(h.bridge.presence().connected).toBe(false);
    await h.api.get('/api/project').set('x-vibegraph-client', 'agent');
    expect(h.bridge.presence().connected).toBe(true);
  });

  it('wait with timeout 0 → timeout event; bad timeouts → 400; huge ones are clamped to 3600 s', async () => {
    const res = await agent(h, '/api/agent/wait', { timeout: 0 });
    expect(res.status).toBe(200);
    expect(res.body.type).toBe('timeout');
    expect(res.body.instructions).toContain('wait');
    for (const bad of ['abc', true, { a: 1 }]) expect((await agent(h, '/api/agent/wait', { timeout: bad })).status).toBe(400);
    expect((await agent(h, '/api/agent/wait', { timeout: -5 })).body.type).toBe('timeout');
    const spy = vi.spyOn(h.bridge, 'wait');
    const pending = agent(h, '/api/agent/wait', { timeout: 1e9 }).then((r) => r);
    await waitFor(() => h.bridge.waiting === 1);
    expect(spy.mock.calls[0][0]).toBe(3_600_000);
    h.bridge.enqueue({ type: 'message', text: 'release', instructions: 'x' });
    expect((await pending).body.text).toBe('release');
  });

  it('a long-poll wait receives an event queued later (UI message)', async () => {
    const pending = agent(h, '/api/agent/wait', { timeout: 30 }).then((r) => r);
    await waitFor(() => h.bridge.waiting === 1);
    expect(h.bridge.presence().waiting).toBe(true);
    const sent = await post(h, '/api/agent/message', { text: 'make it pink ✨', context: { graph: 'main', nodes: ['app'] } });
    expect(sent.status).toBe(200);
    const event = (await pending).body as MessageEvent;
    expect(event).toMatchObject({ type: 'message', text: 'make it pink ✨', context: { graph: 'main', nodes: ['app'] } });
    expect(event.instructions).toContain('make it pink ✨');
    expect(event.instructions).toContain('graphs/main.yml');
    expect(h.bridge.pendingEvents).toBe(0);
    expect(h.bridge.getState().log.some((l) => l.source === 'user' && l.text === 'make it pink ✨')).toBe(true);
  });

  it('a wait whose client disconnects is dropped and the event stays queued', async () => {
    const { req, response } = rawRequest(h, 'POST', '/api/agent/wait', { timeout: 30 });
    response.catch(() => undefined);
    await waitFor(() => h.bridge.waiting === 1);
    req.destroy();
    await waitFor(() => h.bridge.waiting === 0);
    await post(h, '/api/agent/message', { text: 'after the client died' });
    expect(h.bridge.pendingEvents).toBe(1);
    const next = await agent(h, '/api/agent/wait', { timeout: 1 });
    expect(next.body).toMatchObject({ type: 'message', text: 'after the client died' });
  });

  it('events peeks without consuming', async () => {
    await post(h, '/api/agent/message', { text: 'one' });
    const res = await h.api.get('/api/agent/events');
    expect(res.body.events).toHaveLength(1);
    expect(h.bridge.pendingEvents).toBe(1);
  });

  it('message validation', async () => {
    expect((await post(h, '/api/agent/message', {})).status).toBe(400);
    expect((await post(h, '/api/agent/message', { text: '  ' })).status).toBe(400);
    expect((await post(h, '/api/agent/message', { text: 'x', context: 'main' })).status).toBe(400);
    expect((await post(h, '/api/agent/message', { text: 'x', context: { nodes: 'a' } })).status).toBe(400);
    expect((await post(h, '/api/agent/message', { text: 'x', context: { graph: 5 } })).status).toBe(400);
  });

  it('notify / status / log', async () => {
    const n = await agent(h, '/api/agent/notify', { message: 'Build ready 🎉', level: 'success', title: 'Compile', source: 'server' });
    expect(n.status).toBe(200);
    expect(n.body.notification).toMatchObject({ message: 'Build ready 🎉', level: 'success', title: 'Compile', source: 'agent' });
    expect((await agent(h, '/api/agent/notify', { message: '' })).status).toBe(400);

    const s = await agent(h, '/api/agent/status', { key: 'build', text: 'Bundling…', progress: 0.5 });
    expect(s.body.status).toMatchObject({ key: 'build', text: 'Bundling…', state: 'busy', progress: 0.5 });
    const cleared = await h.api.delete('/api/agent/status/build').set('content-type', 'application/json').set('x-vibegraph-client', 'agent');
    expect(cleared.status).toBe(200);
    expect(cleared.body.removed).toBe(true);
    const missing = await h.api.delete(`/api/agent/status/${encodeURIComponent('my key/x ✨')}`).set('content-type', 'application/json');
    expect(missing.status).toBe(200);
    expect(missing.body.removed).toBe(false);

    const l = await agent(h, '/api/agent/log', { text: 'reading the graph', level: 'debug' });
    expect(l.status).toBe(200);
    expect(l.body.entry).toMatchObject({ text: 'reading the graph', level: 'debug', source: 'agent' });
    expect((await agent(h, '/api/agent/log', { text: 'x', source: 'user' })).body.entry.source).toBe('agent');
  });

  it('non-object JSON bodies → 400', async () => {
    const res = await agent(h, '/api/agent/notify', [1, 2]);
    expect(res.status).toBe(400);
    expect(res.body.hint).toBeTruthy();
  });
});

describe('diagnostics routes', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });

  it('POST resolves a port name to its index from the graph on disk', async () => {
    const res = await post(h, '/api/diagnostics', {
      diagnostics: [
        { message: 'Title missing', severity: 'warning', graph: 'main', node: 'app', port: { side: 'input', name: 'title' }, compileId: 'c-test' },
        { message: 'Unknown port', graph: 'main', node: 'app', port: { side: 'input', name: 'nope' } },
        { message: 'By index', graph: 'main', node: 'app', port: { side: 'input', index: 2 } },
      ],
    });
    expect(res.status).toBe(200);
    const [a, b, c] = res.body.diagnostics;
    expect(a).toMatchObject({ source: 'agent', severity: 'warning', port: { side: 'input', index: 1, name: 'title' }, compileId: 'c-test' });
    expect(b.port).toEqual({ side: 'input', index: -1, name: 'nope' });
    expect(c.port).toEqual({ side: 'input', index: 2 });
  });

  it('GET lists, DELETE ?compileId clears one compile, DELETE clears all, DELETE /:id dismisses', async () => {
    expect((await h.api.get('/api/diagnostics')).body.diagnostics).toHaveLength(3);
    const cleared = await del(h, '/api/diagnostics?compileId=c-test');
    expect(cleared.status).toBe(200);
    expect(cleared.body.removed).toBe(1);
    expect(cleared.body.diagnostics).toHaveLength(2);
    const id = cleared.body.diagnostics[0].id as string;
    const dismissed = await del(h, `/api/diagnostics/${encodeURIComponent(id)}`);
    expect(dismissed.body.removed).toBe(true);
    expect((await del(h, `/api/diagnostics/${encodeURIComponent(id)}`)).body.removed).toBe(false);
    expect((await del(h, '/api/diagnostics')).body.diagnostics).toEqual([]);
  });

  it('invalid bodies → 400', async () => {
    expect((await post(h, '/api/diagnostics', {})).status).toBe(400);
    expect((await post(h, '/api/diagnostics', { diagnostics: [{}] })).status).toBe(400);
    expect((await post(h, '/api/diagnostics', { diagnostics: [{ message: 'x', severity: 'fatal' }] })).status).toBe(400);
    expect((await del(h, '/api/diagnostics?compileId=a&compileId=b')).status).toBe(400);
  });
});

describe('dialogs routes', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setup();
  });

  it('create without waiting, read, list, cancel', async () => {
    const created = await post(h, '/api/dialogs', { title: 'Hi', markdown: '**x**', actions: ['A', 'B'] });
    expect(created.status).toBe(200);
    const d = created.body.dialog;
    expect(d).toMatchObject({ title: 'Hi', state: 'open', actions: ['A', 'B'], source: 'agent' });
    expect((await h.api.get(`/api/dialogs/${d.id}`)).body.dialog.state).toBe('open');
    expect((await h.api.get(`/api/dialogs/${d.id}?wait=0`)).body.dialog.state).toBe('open');
    expect((await h.api.get('/api/dialogs')).body.dialogs.map((x: { id: string }) => x.id)).toEqual([d.id]);
    expect((await del(h, `/api/dialogs/${d.id}`)).body.dialog.state).toBe('cancelled');
    expect((await h.api.get('/api/dialogs/nope')).status).toBe(404);
    expect((await del(h, '/api/dialogs/nope')).status).toBe(404);
  });

  it('POST with wait blocks until the user answers', async () => {
    const pending = post(h, '/api/dialogs', { title: 'Name?', markdown: 'Name your synth', actions: ['Submit'], input: {}, wait: 20 }).then((r) => r);
    await waitFor(() => h.bridge.openDialogs().length === 1);
    const id = h.bridge.openDialogs()[0].id;
    const answered = await post(h, `/api/dialogs/${id}/answer`, { action: 'Submit', text: 'Wobble' });
    expect(answered.status).toBe(200);
    const res = await pending;
    expect(res.body.dialog).toMatchObject({ state: 'answered', answer: { action: 'Submit', text: 'Wobble' } });
    expect(h.bridge.pendingEvents).toBe(0);
  });

  it('GET ?wait blocks until answered', async () => {
    const d = (await post(h, '/api/dialogs', { title: 'Q', markdown: '', actions: ['Yes', 'No'] })).body.dialog;
    const pending = h.api.get(`/api/dialogs/${d.id}?wait=20`).then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    await post(h, `/api/dialogs/${d.id}/answer`, { action: 'No' });
    expect((await pending).body.dialog.answer.action).toBe('No');
  });

  it('when the blocked client disconnected, the answer arrives as an answer event', async () => {
    const { req, response } = rawRequest(h, 'POST', '/api/dialogs', { title: 'Pick', markdown: 'm', actions: ['Red', 'Blue'], wait: 30 });
    response.catch(() => undefined);
    await waitFor(() => h.bridge.openDialogs().length === 1);
    const id = h.bridge.openDialogs()[0].id;
    req.destroy();
    await new Promise((r) => setTimeout(r, 100));
    await post(h, `/api/dialogs/${id}/answer`, { action: 'Blue' });
    const [event] = h.bridge.peek() as AgentEvent[];
    expect(event).toMatchObject({ type: 'answer', dialogId: id, action: 'Blue' });
  });

  it('a GET ?wait whose client disconnected does not swallow the answer (it becomes an event)', async () => {
    const d = (await post(h, '/api/dialogs', { title: 'Q', markdown: '', actions: ['Yes'] })).body.dialog;
    const { req, response } = rawRequest(h, 'GET', `/api/dialogs/${d.id}?wait=30`);
    response.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    req.destroy();
    await new Promise((r) => setTimeout(r, 100));
    await post(h, `/api/dialogs/${d.id}/answer`, { action: 'Yes' });
    expect(h.bridge.peek()).toMatchObject([{ type: 'answer', dialogId: d.id, action: 'Yes' }]);
  });

  it('answer validation: bad action 400, closed 409, unknown 404, missing action 400; bad wait 400', async () => {
    const d = (await post(h, '/api/dialogs', { title: 'Q', markdown: '', actions: ['Yes'] })).body.dialog;
    expect((await post(h, `/api/dialogs/${d.id}/answer`, { action: 'Maybe' })).status).toBe(400);
    expect((await post(h, `/api/dialogs/${d.id}/answer`, {})).status).toBe(400);
    expect((await post(h, `/api/dialogs/${d.id}/answer`, { action: 'Yes' })).status).toBe(200);
    expect((await post(h, `/api/dialogs/${d.id}/answer`, { action: 'Yes' })).status).toBe(409);
    expect((await post(h, '/api/dialogs/nope/answer', { action: 'Yes' })).status).toBe(404);
    expect((await post(h, '/api/dialogs', { title: '', markdown: '' })).status).toBe(400);
    expect((await post(h, '/api/dialogs', { title: 'x', markdown: '', wait: 'soon' })).status).toBe(400);
    expect((await h.api.get(`/api/dialogs/${d.id}?wait=abc`)).status).toBe(400);
  });
});

describe('shutdown, errors, security, UI', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });

  it('POST /api/shutdown answers and then calls onShutdown', async () => {
    const res = await post(h, '/api/shutdown', {});
    expect(res.status).toBe(200);
    await waitFor(() => h.onShutdown.mock.calls.length === 1);
  });

  it('unknown API routes and methods → 404 JSON with a hint', async () => {
    for (const [method, url] of [
      ['get', '/api/nope'],
      ['post', '/api/project'],
      ['get', '/api/agent/wait'],
      ['get', '/api/'],
    ] as const) {
      const res = method === 'get' ? await h.api.get(url) : await post(h, url, {});
      expect(res.status, `${method} ${url}`).toBe(404);
      expect(res.body.error).toBeTruthy();
      expect(res.body.hint).toBeTruthy();
    }
  });

  it('malformed JSON → 400 with a hint; wrong content type → 415; foreign origin → 403', async () => {
    const bad = await h.api.post('/api/agent/notify').set('content-type', 'application/json').send('{oops');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/JSON/);
    expect(bad.body.hint).toBeTruthy();
    expect((await h.api.post('/api/agent/notify').set('content-type', 'text/plain').send('{}')).status).toBe(415);
    expect((await h.api.get('/api/state').set('origin', 'https://evil.example')).status).toBe(403);
    expect((await h.api.get('/api/state').set('origin', h.url.slice(0, -1))).status).toBe(200);
    expect((await h.api.get('/api/state').set('host', 'evil.example')).status).toBe(403);
  });

  it('bodies over 10 MB → 413 JSON', async () => {
    const res = await h.api.post('/api/agent/log').set('content-type', 'application/json').send(JSON.stringify({ text: 'x'.repeat(10 * 1024 * 1024 + 1) }));
    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/10 MB/);
  });

  it('without a UI build: a "UI not built" page for UI paths, JSON 404 for the API', async () => {
    const root = await h.api.get('/');
    expect(root.headers['content-type']).toMatch(/html/);
    expect(root.text).toContain('UI not built');
    expect(root.text).toContain('npm run build');
    expect((await h.api.get('/graph/main')).text).toContain('UI not built');
    expect((await h.api.get('/api/missing')).headers['content-type']).toMatch(/json/);
  });
});

describe('UI static serving', () => {
  it('serves the build, falls back to index.html for app routes, 404 for missing assets', async () => {
    const ui = await tmp('vg-ui-');
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><div id="root">vibegraph ui</div>');
    await fsp.mkdir(path.join(ui, 'assets'));
    await fsp.writeFile(path.join(ui, 'assets', 'app.js'), 'console.log("ui")');
    const h = await setup({ uiDir: ui });
    const index = await h.api.get('/');
    expect(index.status).toBe(200);
    expect(index.text).toContain('vibegraph ui');
    expect(index.headers['cache-control']).toMatch(/no-cache/);
    expect((await h.api.get('/some/app/route')).text).toContain('vibegraph ui');
    const js = await h.api.get('/assets/app.js');
    expect(js.status).toBe(200);
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect((await h.api.get('/assets/missing.js')).status).toBe(404);
    expect((await h.api.get('/api/nope')).status).toBe(404);
    expect((await h.api.get('/ws')).status).toBe(404);
  });
});
