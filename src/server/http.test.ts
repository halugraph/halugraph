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
import { AGENT_CLIENT_HEADER, AGENT_CLIENT_VALUE, type ActivityResponse, type DependencyReport } from '../shared/api';
import { dependencyRow } from '../shared/desktop';
import type { AgentEvent, CompileEvent, HostedInfo, MessageEvent, ProjectInfo } from '../shared/types';
import { AgentActivity } from './activity';
import { HALUGRAPH_VERSION } from '../shared/version';
import { AgentBridge } from './bridge';
import { CompileManager, SEED_COPY_FAILED, compilePaths } from './compiles';
import { Git } from './git';
import { createApp, createInstallInfoSource, installInfoSource, type AppContext } from './http';
import { initProject } from './init';
import { userShell } from './platform';
import { createPreviewApp } from './preview';
import { ProjectStore } from './store';
import type { SeedCopyOptions } from './seedCopy';
import { HeadTracker } from './state';
import { shortNameOf } from './testWindows';
import { startAgentCommand } from '../shared/shellCommands';

const WIN = process.platform === 'win32';

type SeedCopyHooks = Omit<SeedCopyOptions, 'signal'>;

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('hlg-http-home-');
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
  /** The preview listener (its own origin), as server.ts runs it. */
  previewServer: http.Server;
  previewPort: number;
  /** ProjectInfo.previewBaseUrl, e.g. http://127.0.0.1:<previewPort>/preview/ */
  previewBaseUrl: string;
  preview: ReturnType<typeof request>;
  onShutdown: ReturnType<typeof vi.fn>;
  api: ReturnType<typeof request>;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];
afterAll(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

/**
 * `hosted`: a hosted project server's ProjectInfo (spec §13.1) — the public `previewBaseUrl` and `hosted.info`, plus
 * *(M7, Preview access)* `hosted.localPreviewBaseUrl` = this harness's preview listener as server.ts publishes it
 * (`local: false`: without it, as an older hosted server).
 */
async function setup(opts: { uiDir?: string | null; samePreviewOrigin?: boolean; host?: string; seedCopy?: SeedCopyHooks; extra?: Partial<AppContext>; hosted?: { info: HostedInfo; previewBaseUrl: string; local?: boolean } } = {}): Promise<Harness> {
  const base = await tmp('hlg http ü-');
  const root = path.join(base, 'my project ✨');
  await initProject(root, { name: 'Test Project ✨', git: { env } });
  const git = new Git(root, { env });
  const store = new ProjectStore(root);
  const compiles = new CompileManager(root, store, git, { seedCopy: opts.seedCopy });
  await compiles.load();
  const bridge = new AgentBridge({ root, undone: () => store.graphChanges.takeUndone('message') });
  const head = new HeadTracker(git);
  await head.refresh();
  let port = 0;
  let previewPort = 0;
  const info = (): ProjectInfo => ({
    root,
    hlg: { halugraph: HALUGRAPH_VERSION, name: 'Test Project ✨', description: '', main: 'main' },
    version: HALUGRAPH_VERSION,
    url: `http://127.0.0.1:${port}/`,
    previewBaseUrl: opts.hosted ? opts.hosted.previewBaseUrl : `http://127.0.0.1:${opts.samePreviewOrigin ? port : previewPort}/preview/`,
    socket: null,
    pid: process.pid,
    ...(opts.hosted ? { hosted: { ...opts.hosted.info, ...(opts.hosted.local === false ? {} : { localPreviewBaseUrl: `http://127.0.0.1:${previewPort}/preview/` }) } } : {}),
  });
  const onShutdown = vi.fn();
  const ctx: AppContext = { root, store, git, compiles, bridge, info, uiDir: opts.uiDir ?? null, onShutdown, head, security: { host: opts.host ?? '127.0.0.1', port: () => port }, ...opts.extra };
  const server = http.createServer(createApp(ctx));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  const previewServer = http.createServer(createPreviewApp({ root, compiles, security: { host: opts.host ?? '127.0.0.1', port: () => previewPort } }));
  await new Promise<void>((r) => previewServer.listen(0, '127.0.0.1', r));
  previewPort = (previewServer.address() as { port: number }).port;
  const h: Harness = {
    root,
    store,
    git,
    compiles,
    bridge,
    server,
    port,
    url: `http://127.0.0.1:${port}/`,
    previewServer,
    previewPort,
    previewBaseUrl: info().previewBaseUrl,
    preview: request(previewServer),
    onShutdown,
    api: request(server),
    async close() {
      await compiles.close();
      bridge.dispose();
      for (const s of [server, previewServer]) s.closeAllConnections();
      await Promise.all([server, previewServer].map((s) => new Promise<void>((r) => s.close(() => r()))));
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
    expect(res.body).toMatchObject({ root: h.root, version: HALUGRAPH_VERSION, url: h.url, pid: process.pid });
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('GET /api/state → full ServerState with the short HEAD sha', async () => {
    const res = await h.api.get('/api/state');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['agent', 'assets', 'compiles', 'diagnostics', 'dialogs', 'graphChanges', 'head', 'log', 'notifications', 'pendingEvents', 'project', 'statuses', 'tasks', 'uncommitted']);
    expect(res.body.head).toBe((await h.git.head())!.slice(0, 7));
    // (M3) the asset listing: the seeded example assets, sorted, with facts
    expect(res.body.assets).toEqual(await h.store.assets.list());
    expect(res.body.assets.map((a: { file: string }) => a.file)).toEqual([...res.body.assets.map((a: { file: string }) => a.file)].sort());
    expect(res.body.project.root).toBe(h.root);
  });

  it('GET /api/all → hlg, graphs and node types with text', async () => {
    const res = await h.api.get('/api/all');
    expect(res.status).toBe(200);
    expect(res.body.hlg.name).toBe('Test Project ✨');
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

describe('POST /api/graphs/edit (spec §3.5)', () => {
  it('applies the batch, answers the changes and new problems; a refusal is a 400 with a hint', async () => {
    const h = await setup();
    const files = vi.fn();
    h.store.on('files', files);
    const res = await h.api.post('/api/graphs/edit').send({ summary: 'Added a button', ops: [{ op: 'add_node', graph: 'main', node: { id: 'more', type: 'ui/button' } }] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ changes: [{ graph: 'main', event: 'change', added: ['more'], changed: [], removed: [] }], diagnostics: [expect.objectContaining({ code: 'empty-action', graph: 'main', node: 'more' })] });
    expect(files).toHaveBeenCalledTimes(1);
    const bad = await h.api.post('/api/graphs/edit').send({ ops: [{ op: 'remove_node', graph: 'main', id: 'nope' }] });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: 'op 1 (remove_node): "main" has no node "nope"', hint: expect.stringContaining('Its nodes: ') });
    expect((await h.api.post('/api/graphs/edit').send()).body.error).toBeTruthy();
  });

  it('beside a save and a compile request: the snapshot holds the project before the batch or after it, never half of it', async () => {
    const h = await setup();
    const graph = (await h.store.readGraph('main'))!.graph;
    const ops = [
      { op: 'create_graph', graph: 'part' },
      { op: 'add_node', graph: 'main', node: { id: 'part', type: 'subgraph', graph: 'part' } },
    ];
    const [saved, compiled, edited] = await Promise.all([
      h.api.post('/api/save').send({ graphs: { main: { ...graph, description: 'saved' } } }),
      h.api.post('/api/compile').send({}),
      h.api.post('/api/graphs/edit').send({ ops }),
    ]);
    expect([saved.status, compiled.status, edited.status]).toEqual([200, 200, 200]);
    const main = (await h.store.readGraph('main'))!.graph;
    // whichever came first: the save replaces main as a whole, an edit after it keeps what it wrote
    expect(main.description).toBe('saved');
    const { graphs } = await h.compiles.snapshotContext(compiled.body.compile.id);
    expect(graphs.main.nodes.some((n) => n.id === 'part')).toBe('part' in graphs);
  });
});

describe('graph changes (spec §5.5)', () => {
  const edit = (h: Harness, id: string, summary: string) => post(h, '/api/graphs/edit', { summary, ops: [{ op: 'add_node', graph: 'main', node: { id, type: 'comment', action: id } }] });

  it('the state lists the change and its log line names it; undo puts the file back and is a change too', async () => {
    const h = await setup();
    const file = path.join(h.root, 'graphs/main.yml');
    const before = fs.readFileSync(file, 'utf8');
    await post(h, '/api/save');
    expect((await h.api.get('/api/state')).body).toMatchObject({ graphChanges: [], uncommitted: false });
    expect((await edit(h, 'a', 'Added a note')).body).not.toHaveProperty('change');
    const { body: state } = await h.api.get('/api/state');
    expect(state).toMatchObject({ uncommitted: true, graphChanges: [{ summary: 'Added a note', changes: [{ graph: 'main', added: ['a'] }] }] });
    const [{ id }] = state.graphChanges;
    expect(state.log.at(-1)).toMatchObject({ source: 'server', changeId: id });

    const res = await post(h, '/api/graph-changes/undo', { ids: [id] });
    expect(res.status).toBe(200);
    expect(res.body.change).toMatchObject({ summary: 'Undid: Added a note', undoes: [id] });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    const { body: after } = await h.api.get('/api/state');
    expect(after).toMatchObject({ uncommitted: false, graphChanges: [{ id, undoneBy: res.body.change.id }, { id: res.body.change.id }] });
    expect(after.log.at(-1)).toMatchObject({ changeId: res.body.change.id, text: 'Undid: Added a note: main (-a)' });
    const again = await post(h, '/api/graph-changes/undo', { ids: [id] });
    expect(again.status).toBe(409);
    expect((await post(h, '/api/graph-changes/undo')).status).toBe(400);
  });

  it('the agent cannot undo', async () => {
    const h = await setup();
    await edit(h, 'a', 'x');
    const ids = h.store.graphChanges.list().map((c) => c.id);
    const res = await h.api.post('/api/graph-changes/undo').set(AGENT_CLIENT_HEADER, AGENT_CLIENT_VALUE).send({ ids });
    expect(res.status).toBe(403);
    expect(h.store.graphChanges.list()).toHaveLength(1);
  });

  it('exactly one message tells the agent of an undo, in both vocabularies: the next one it gets, also when that was sent before', async () => {
    const h = await setup();
    const send = (text: string) => post(h, '/api/agent/message', { text, view: 'chat' });
    const next = async () => (await h.bridge.wait(60_000).promise) as MessageEvent;
    await edit(h, 'a', 'Added a note');
    await send('one');
    expect((await next()).instructions).not.toContain('undid');
    await send('two');
    await send('three');
    await post(h, '/api/graph-changes/undo', { ids: [h.store.graphChanges.list()[0].id] });
    const note = 'The user undid your change "Added a note" (main) since their last message: do not make it again unless they ask.';
    const two = await next();
    expect(two.instructions).toContain(`${note}\nDo what it asks`);
    expect((h.bridge.inDialect(two, 'mcp') as MessageEvent).instructions).toContain(`${note}\nDo what it asks`);
    // never reached the agent: it still says so
    h.bridge.requeue(two);
    expect((await next()).instructions).toBe(two.instructions);
    expect((await next()).instructions).not.toContain('undid');
  });

  it('an agent that goes on editing is told in the answer, or in the hint of the refusal, once', async () => {
    const h = await setup();
    const note = 'The user undid your change "Added a note" (main) since their last message: do not make it again unless they ask.';
    const undoLast = () => post(h, '/api/graph-changes/undo', { ids: [h.store.graphChanges.list().at(-1)!.id] });
    await edit(h, 'a', 'Added a note');
    await undoLast();
    const refused = await post(h, '/api/graphs/edit', { ops: [{ op: 'set_node', graph: 'main', id: 'a', set: { action: 'x' } }] });
    expect(refused.status).toBe(400);
    expect(refused.body.hint).toMatch(/^The user undid your change "Added a note" \(main\).* Its nodes: /);
    expect((await edit(h, 'b', 'Another')).body).not.toHaveProperty('note');
    await undoLast();
    expect((await edit(h, 'c', 'A third')).body).toMatchObject({ note: note.replace('Added a note', 'Another'), changes: [{ graph: 'main' }] });
    expect((await edit(h, 'd', 'A fourth')).body).not.toHaveProperty('note');
  });

  it('a change belongs to the message the agent last got, not to one that only waits', async () => {
    const h = await setup();
    await edit(h, 'a', 'before any message');
    const sent = (await post(h, '/api/agent/message', { text: 'hi' })).body.event;
    await edit(h, 'b', 'not read yet');
    await h.bridge.wait(60_000).promise;
    await edit(h, 'c', 'for it');
    expect(h.store.graphChanges.list().map((c) => c.messageId)).toEqual([undefined, undefined, sent.id]);
  });
});

describe('names differing only in case (409, portable to macOS / Windows)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setup();
  });

  it('PUT /api/graph and /api/node with a case variant of an existing name → 409 with a hint; nothing written', async () => {
    for (const [url, body] of [
      ['/api/graph?name=Main', { graph: { description: '', nodes: [] } }],
      ['/api/graph?name=Examples/new-thing', { graph: { description: '', nodes: [] } }],
      ['/api/node?name=Audio/dac', { nodeType: { function: 'x' } }],
    ] as const) {
      const res = await put(h, url, body);
      expect(res.status, url).toBe(409);
      expect(res.body.error, url).toMatch(/only in upper\/lower case/);
      expect(res.body.hint, url).toMatch(/macOS and Windows/);
    }
    // (exact spellings: on a case-insensitive disk — Windows, macOS — existsSync('Main.yml') finds main.yml)
    expect(fs.readdirSync(path.join(h.root, 'graphs'))).not.toContain('Main.yml');
    expect(fs.readdirSync(path.join(h.root, 'graphs'))).not.toContain('Examples');
    expect(fs.readdirSync(path.join(h.root, 'nodes'))).not.toContain('Audio');
  });

  it('POST /api/save with a case variant → 409, nothing committed; a rename by case in one save works', async () => {
    const head = await h.git.head();
    const clash = await post(h, '/api/save', { graphs: { MAIN: { description: '', nodes: [] } } });
    expect(clash.status).toBe(409);
    expect(clash.body.hint).toBeTruthy();
    expect(await h.git.head()).toBe(head);
    await post(h, '/api/save', { graphs: { 'case/demo': { description: 'lower', nodes: [] } } });
    const rename = await post(h, '/api/save', { graphs: { 'case/Demo': { description: 'upper', nodes: [] } }, deleted: { graphs: ['case/demo'] } });
    expect(rename.status, JSON.stringify(rename.body)).toBe(200);
    expect((await h.api.get('/api/graphs')).body.graphs.map((g: { name: string }) => g.name)).toContain('case/Demo');
  });
});

describe('a save with a base (spec §5.4)', () => {
  it('a graph changed on disk since → 409, code "stale" and the names; with the new text as the base it saves', async () => {
    const h = await setup();
    const old = (await h.api.get('/api/all')).body.graphs.main.text as string;
    fs.writeFileSync(path.join(h.root, 'graphs/main.yml'), 'description: the agent\nnodes: []\n');
    const head = await h.git.head();
    const graphs = { main: { description: 'mine', nodes: [] } };
    const res = await post(h, '/api/save', { graphs, base: { graphs: { main: old } } });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'changed on disk since you loaded it: graph main', hint: expect.any(String), code: 'stale', stale: { graphs: ['main'] } });
    expect(await h.git.head()).toBe(head);
    const now = (await h.api.get('/api/graph?name=main')).body.text as string;
    expect(now).toContain('the agent');
    expect((await post(h, '/api/save', { graphs, base: { graphs: { main: now } } })).status).toBe(200);
  });
});

describe('save merges a partial .hlg', () => {
  it('only the given fields change', async () => {
    const h = await setup();
    const before = (await h.store.readHlgFile()).hlg;
    const res = await post(h, '/api/save', { hlg: { main: 'examples/synth' } });
    expect(res.status).toBe(200);
    expect(res.body.written).toEqual(['.hlg']);
    expect(await h.store.readHlg()).toEqual({ ...before, main: 'examples/synth' });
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
    expect(all.body.commits[all.body.commits.length - 1].message).toBe('halugraph: initialize project');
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
    expect(event.instructions).toContain(`${h.previewBaseUrl}${record.id}/`); // the preview origin
    expect(event.instructions).not.toContain(`${h.url}preview/`);
    expect(fs.existsSync(path.join(h.root, compilePaths(record.id).input, 'graphs', 'main.yml'))).toBe(true);
    const state = (await h.api.get('/api/state')).body;
    expect(state.statuses.find((s: { key: string }) => s.key === 'compile')).toMatchObject({ state: 'busy', text: 'Waiting for agent…' });
    expect(state.pendingEvents).toBe(1);
    expect(state.compiles[0].id).toBe(record.id);
    // nobody is connected → the user is told how to start the agent
    expect(state.notifications.some((n: { level: string; message: string }) => n.level === 'warning' && /claude/.test(n.message))).toBe(true);
    // (M4) in the words of the shell halugraph was started from, like the fourth startup line (spec §5.1):
    // on Windows `cd /d "…" && claude` / `Set-Location -LiteralPath '…'; claude` / `cd '/c/…' && claude`
    const root = (await h.api.get('/api/project')).body.root as string;
    const warning = state.notifications.find((n: { level: string }) => n.level === 'warning') as { message: string };
    expect(warning.message).toContain(`Start one in a terminal: ${startAgentCommand(userShell(), root)} — then say`);
  });

  it('no "no agent" warning when an agent is connected; unknown / invalid graphs → 400', async () => {
    await h.api.post('/api/agent/hello').set('content-type', 'application/json').set('x-halugraph-client', 'agent').send('{}');
    await post(h, '/api/compile', { graph: 'examples/synth' });
    expect(h.bridge.getState().notifications.filter((n) => n.level === 'warning')).toEqual([]);
    const unknown = await post(h, '/api/compile', { graph: 'nope' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.hint).toContain('main');
    expect((await post(h, '/api/compile', { graph: 5 })).status).toBe(400);
    expect((await post(h, '/api/compile', { graph: '../x' })).status).toBe(400);
  });

  it.each([{ graph: '' }, { graph: null }, { graph: '   ' }, {}])('POST /api/compile %j compiles the main graph', async (body) => {
    const res = await post(h, '/api/compile', body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.compile.graph).toBe('main');
    expect((h.bridge.peek()[0] as CompileEvent).graph).toBe('main');
  });

  it('cancelled before the agent saw it: the agent gets only the cancel event; start / progress → 409 "was cancelled"', async () => {
    const id = (await post(h, '/api/compile', {})).body.compile.id as string;
    expect((await post(h, '/api/compile/cancel', { id })).body.cancelled).toBe(true);
    const agent = (url: string, body: unknown) => h.api.post(url).set('content-type', 'application/json').set('x-halugraph-client', 'agent').send(JSON.stringify(body));
    const first = await agent('/api/agent/wait', { timeout: 1 });
    expect(first.body).toMatchObject({ type: 'cancel', compileId: id });
    expect((await agent('/api/agent/wait', { timeout: 0 })).body.type).toBe('timeout');
    for (const route of ['/api/compile/start', '/api/compile/progress']) {
      const res = await agent(route, { id, text: 'working' });
      expect(res.status, route).toBe(409);
      expect(res.body.error, route).toBe(`compile ${id} was cancelled`);
      expect(res.body.hint, route).toContain('tools/cmd/halugraph-client wait'); // the exact next command
    }
    expect(h.compiles.get(id)?.state).toBe('cancelled');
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

    // served by the preview origin (resolve the record's path against previewBaseUrl)
    expect(new URL(done.body.compile.previewUrl, h.previewBaseUrl).href).toBe(`${h.previewBaseUrl}${id}/`);
    const latest = await h.preview.get('/preview/latest/');
    expect(latest.status).toBe(200);
    expect(latest.text).toContain('ok ✨');
    expect(latest.headers['cache-control']).toMatch(/no-cache/);
    expect((await h.preview.get(`/preview/${id}/`)).text).toContain('ok ✨');
    const js = await h.preview.get(`/preview/${id}/assets/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect((await h.preview.get(`/preview/${id}/sub/`)).text).toBe('sub page');
    // the API origin only redirects there
    const redirect = await h.api.get('/preview/latest/').redirects(0);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.location).toBe(`${h.previewBaseUrl}latest/`);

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

describe('seeded compile folders (§5.6)', () => {
  /** Hold the seed copy at its first entry until released. */
  function gate() {
    let release!: () => void;
    const opened = new Promise<void>((r) => (release = r));
    const state = { entered: 0, armed: false, open: false };
    return {
      state,
      hook: async () => {
        if (!state.armed || state.open) return;
        state.entered++;
        await opened;
      },
      release: () => {
        state.open = true;
        release();
      },
    };
  }
  async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  /** A succeeded compile whose app/ holds `files`. */
  async function succeeded(h: Harness, files: Record<string, string>): Promise<string> {
    const id = (await post(h, '/api/compile', {})).body.compile.id as string;
    await until(() => !h.compiles.isPreparing(id), 'the compile to be prepared');
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(h.root, compilePaths(id).app, rel);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, content);
    }
    await writeBuild(h, id);
    expect((await post(h, '/api/compile/done', { id, status: 'succeeded' })).status).toBe(200);
    h.bridge.removeEvents(() => true);
    return id;
  }
  const compileEvents = (h: Harness) => h.bridge.peek().filter((e): e is CompileEvent => e.type === 'compile');

  it('answers at once with a preparing record; the event is queued only after the copy, with seededFrom; other requests are served meanwhile', async () => {
    const g = gate();
    const h = await setup({ seedCopy: { beforeEntry: g.hook } });
    const prev = await succeeded(h, { 'src/main.ts': 'x', 'node_modules/x/index.js': 'module.exports = 1;', 'dist/index.html': 'old' });
    g.state.armed = true;
    const res = await post(h, '/api/compile', {});
    expect(res.status).toBe(200);
    const id = res.body.compile.id as string;
    expect(res.body.compile).toMatchObject({ state: 'queued', preparingFrom: prev });
    await until(() => g.state.entered > 0, 'the copy to hold');
    expect(compileEvents(h)).toEqual([]);
    expect(h.bridge.status('compile')).toMatchObject({ state: 'busy', text: `Preparing ${id} from ${prev}…` });
    // the server stays responsive while the copy runs
    expect((await h.api.get('/api/project')).status).toBe(200);
    expect((await h.api.get('/api/graph?name=main')).status).toBe(200);
    expect((await h.api.get('/api/compiles')).body.compiles[0]).toMatchObject({ id, preparingFrom: prev });
    // the agent may not start it yet
    const early = await post(h, '/api/compile/start', { id });
    expect(early.status).toBe(409);
    expect(early.body.hint).toContain('wait');
    g.release();
    await until(() => compileEvents(h).length === 1, 'the compile event');
    const [event] = compileEvents(h);
    expect(event).toMatchObject({ compileId: id, previous: prev, seededFrom: prev });
    expect(event.instructions).toMatch(/pre-seeded/);
    expect(event.instructions).toContain(`copied the app of compile ${prev}`);
    // the app was complete before the event existed
    expect(fs.readFileSync(path.join(h.root, compilePaths(id).app, 'node_modules/x/index.js'), 'utf8')).toBe('module.exports = 1;');
    expect(fs.existsSync(path.join(h.root, compilePaths(id).app, 'dist'))).toBe(false);
    expect(h.compiles.get(id)).toMatchObject({ seededFrom: prev });
    expect(h.compiles.get(id)?.preparingFrom).toBeUndefined();
    expect(h.bridge.status('compile')).toMatchObject({ text: 'Waiting for agent…' });
  });

  it('a large app is copied in the background while API calls keep being answered', async () => {
    const h = await setup();
    const files: Record<string, string> = { 'src/main.ts': 'x' };
    for (let d = 0; d < 30; d++) for (let f = 0; f < 50; f++) files[`node_modules/pkg-${d}/f${f}.js`] = `// ${d}/${f}`.padEnd(1024, ' ');
    const prev = await succeeded(h, files);
    const id = (await post(h, '/api/compile', {})).body.compile.id as string;
    let servedWhilePreparing = 0;
    let slowest = 0;
    while (h.compiles.isPreparing(id)) {
      const t = performance.now();
      const r = await h.api.get('/api/compiles');
      slowest = Math.max(slowest, performance.now() - t);
      expect(r.status).toBe(200);
      if (h.compiles.isPreparing(id)) servedWhilePreparing++;
    }
    expect(servedWhilePreparing).toBeGreaterThan(0);
    expect(slowest).toBeLessThan(1000);
    await until(() => compileEvents(h).length === 1, 'the compile event');
    expect(compileEvents(h)[0].seededFrom).toBe(prev);
    expect(fs.readdirSync(path.join(h.root, compilePaths(id).app, 'node_modules'))).toHaveLength(30);
  });

  it('cancel while preparing: the copy stops, the partial app/ is removed, no compile event is ever queued', async () => {
    const g = gate();
    const h = await setup({ seedCopy: { beforeEntry: g.hook } });
    await succeeded(h, { 'src/main.ts': 'x', 'src/b.ts': 'y' });
    g.state.armed = true;
    const id = (await post(h, '/api/compile', {})).body.compile.id as string;
    await until(() => g.state.entered > 0, 'the copy to hold');
    const cancelling = post(h, '/api/compile/cancel', { id });
    setTimeout(() => g.release(), 20);
    const res = await cancelling;
    expect(res.body).toMatchObject({ cancelled: true, compile: { id, state: 'cancelled' } });
    expect(fs.existsSync(path.join(h.root, compilePaths(id).app))).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(compileEvents(h)).toEqual([]);
    expect(h.bridge.peek().map((e) => e.type)).toEqual(['cancel']);
    expect(h.bridge.status('compile')).toBeUndefined();
  });

  it('a failed copy: partial app/ removed, a seed-copy-failed warning (Problems + event), the event is queued unseeded', async () => {
    let fail = false;
    const h = await setup({
      seedCopy: {
        beforeEntry: (rel) => {
          if (fail && rel === 'src/b.ts') throw new Error('ENOSPC: no space left on device, copyfile');
        },
      },
    });
    const prev = await succeeded(h, { 'src/a.ts': 'x', 'src/b.ts': 'y' });
    fail = true;
    const id = (await post(h, '/api/compile', {})).body.compile.id as string;
    await until(() => compileEvents(h).length === 1, 'the compile event');
    const [event] = compileEvents(h);
    expect(event.previous).toBe(prev);
    expect(event.seededFrom).toBeUndefined();
    expect(event.instructions).not.toMatch(/pre-seeded/);
    expect(event.instructions).toMatch(/Generate the Vite app/);
    expect(fs.existsSync(path.join(h.root, compilePaths(id).app))).toBe(false);
    const warning = event.diagnostics.find((d) => d.code === SEED_COPY_FAILED);
    expect(warning).toMatchObject({ severity: 'warning', source: 'server', compileId: id, file: compilePaths(id).app });
    expect(warning?.message).toContain('ENOSPC');
    expect(event.instructions).toContain(`[${SEED_COPY_FAILED}]`);
    const listed = (await h.api.get('/api/diagnostics')).body.diagnostics;
    expect(listed.some((d: { code: string; compileId?: string }) => d.code === SEED_COPY_FAILED && d.compileId === id)).toBe(true);
    expect(h.compiles.get(id)?.seededFrom).toBeUndefined();
  });

  it('DELETE /api/compiles/<id>: removes a finished compile (folders, record, its problems); 404 / 409 / 415 otherwise', async () => {
    const h = await setup();
    const old = await succeeded(h, { 'src/main.ts': 'x' });
    const latest = await succeeded(h, { 'src/main.ts': 'y' });
    h.bridge.addDiagnostics([{ message: 'from the old compile', compileId: old }, { message: 'from the latest', compileId: latest }]);
    const res = await del(h, `/api/compiles/${old}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: old, removed: [compilePaths(old).root, compilePaths(old).build] });
    expect(fs.existsSync(path.join(h.root, compilePaths(old).root))).toBe(false);
    expect(fs.existsSync(path.join(h.root, compilePaths(old).build))).toBe(false);
    expect((await h.api.get('/api/compiles')).body.compiles.map((c: { id: string }) => c.id)).toEqual([latest]);
    expect(h.bridge.diagnostics().map((d) => d.compileId)).toEqual([latest]);
    expect((await h.preview.get(`/preview/${old}/`)).status).toBe(404);

    const again = await del(h, `/api/compiles/${old}`);
    expect(again.status).toBe(404);
    expect((await del(h, '/api/compiles/..%2Fx')).status).toBe(404);
    // path traversal in every spelling never reaches the file system (and never deletes the latest build)
    for (const bad of ['%2e%2e', '..%2F..%2Fgraphs', `${latest}%2F..%2F..%2F..%2Fgraphs`, `${latest}%00`, `${latest}%2F`, `%2F${latest}`, 'latest', 'build', `${latest}%20`, '.deleted-x']) {
      const r = await del(h, `/api/compiles/${bad}`);
      expect([404, 400], bad).toContain(r.status);
    }
    expect(fs.existsSync(path.join(h.root, 'graphs/main.yml'))).toBe(true);
    expect(fs.existsSync(path.join(h.root, compilePaths(latest).root))).toBe(true);
    expect(fs.existsSync(path.join(h.root, compilePaths(latest).build))).toBe(true);
    const isLatest = await del(h, `/api/compiles/${latest}`);
    expect(isLatest.status).toBe(409);
    expect(isLatest.body.error).toMatch(/latest build/);
    expect(isLatest.body.hint).toMatch(/Compile again/);
    const queued = (await post(h, '/api/compile', {})).body.compile.id as string;
    await until(() => !h.compiles.isPreparing(queued), 'prepared');
    const refused = await del(h, `/api/compiles/${queued}`);
    expect(refused.status).toBe(409);
    expect(refused.body.hint).toMatch(/Cancel it first/);
    // JSON mutation rules apply to DELETE too
    const noJson = await h.api.delete(`/api/compiles/${queued}`);
    expect(noJson.status).toBe(415);
  });
});

describe('previews live on their own origin (the API origin only redirects)', () => {
  let h: Harness;
  let id: string;
  beforeAll(async () => {
    h = await setup();
    id = (await post(h, '/api/compile', {})).body.compile.id;
    await writeBuild(h, id, { 'index.html': 'root page ✨', 'assets/app.js': 'console.log(1)' });
    await post(h, '/api/compile/done', { id, status: 'succeeded' });
  });

  it('ProjectInfo.previewBaseUrl is another origin than the UI / API', async () => {
    const info = (await h.api.get('/api/project')).body as ProjectInfo;
    expect(new URL(info.previewBaseUrl).origin).not.toBe(new URL(info.url).origin);
    expect(info.previewBaseUrl).toBe(`http://127.0.0.1:${h.previewPort}/preview/`);
  });

  it.each([
    ['/preview/latest/', 'latest/'],
    ['/preview/latest', 'latest'],
    ['/preview/', ''],
    ['/preview', ''],
  ])('GET %s → 302 to the same path on the preview origin', async (from, rest) => {
    const res = await h.api.get(from).redirects(0);
    expect(res.status).toBe(302);
    const expected = from === '/preview' ? `http://127.0.0.1:${h.previewPort}/preview` : `${h.previewBaseUrl}${rest}`;
    expect(res.headers.location).toBe(expected);
    expect(res.headers['cache-control']).toMatch(/no-cache/);
  });

  it('keeps nested paths, encoded characters and the query string; HEAD redirects too', async () => {
    const res = await h.api.get(`/preview/${id}/assets/app.js?v=1&x=%20y`).redirects(0);
    expect(res.headers.location).toBe(`${h.previewBaseUrl}${id}/assets/app.js?v=1&x=%20y`);
    const head = await h.api.head(`/preview/${id}/`).redirects(0);
    expect(head.status).toBe(302);
    expect(head.headers.location).toBe(`${h.previewBaseUrl}${id}/`);
  });

  it.each([
    ['localhost', 'localhost'],
    ['LOCALHOST', 'localhost'],
    ['[::1]', '[::1]'],
    ['127.0.0.1', '127.0.0.1'],
  ])('the redirect keeps the host name the browser used (Host %s → preview on %s)', async (host, expected) => {
    // e.g. the UI opened as http://localhost:4747/ (or a LAN address with --host 0.0.0.0) must not be sent
    // to 127.0.0.1, where that browser may not reach the server; the preview listener accepts the same names
    for (const withPort of [true, false]) {
      const res = await h.api.get('/preview/latest/?x=1').set('host', withPort ? `${host}:${h.port}` : host).redirects(0);
      expect(res.status, `${host} ${withPort}`).toBe(302);
      expect(res.headers.location).toBe(`http://${expected}:${h.previewPort}/preview/latest/?x=1`);
    }
  });

  it('with --host 0.0.0.0 a LAN address in the Host header is kept', async () => {
    const lan = await setup({ host: '0.0.0.0' });
    const res = await lan.api.get('/preview/latest/').set('host', `192.168.1.23:${lan.port}`).redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`http://192.168.1.23:${lan.previewPort}/preview/latest/`);
    // a DNS name never passes the Host check, so it can never be reflected
    expect((await lan.api.get('/preview/latest/').set('host', `evil.example:${lan.port}`).redirects(0)).status).toBe(403);
  });

  it('following the redirect serves the build from the preview origin', async () => {
    const res = await fetch(`${h.url}preview/latest/`);
    expect(res.status).toBe(200);
    expect(res.url).toBe(`${h.previewBaseUrl}latest/`);
    expect(await res.text()).toBe('root page ✨');
  });

  it('mutations under /preview are not redirected (404 JSON)', async () => {
    const res = await post(h, '/preview/latest/', {});
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
  });

  it('a misconfigured preview origin equal to the API origin → 404 page instead of a redirect loop', async () => {
    const same = await setup({ samePreviewOrigin: true });
    const res = await same.api.get('/preview/latest/').redirects(0);
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/html/);
  });

  it('the API refuses requests coming from the preview origin (403), reads and writes alike', async () => {
    const previewOrigin = new URL(h.previewBaseUrl).origin;
    for (const origin of [previewOrigin, previewOrigin.replace('127.0.0.1', 'localhost')]) {
      const read = await h.api.get('/api/project').set('origin', origin);
      expect(read.status, origin).toBe(403);
      expect(read.headers['access-control-allow-origin']).toBeUndefined();
      const write = await h.api.post('/api/agent/notify').set('content-type', 'application/json').set('origin', origin).send(JSON.stringify({ message: 'pwned' }));
      expect(write.status, origin).toBe(403);
      const preflight = await h.api.options('/api/agent/notify').set('origin', origin).set('access-control-request-method', 'POST');
      expect(preflight.status, origin).toBe(403);
    }
    expect(h.bridge.getState().notifications.some((n) => n.message === 'pwned')).toBe(false);
  });
});

describe('agent bridge routes', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setup();
  });

  const agent = (hh: Harness, url: string, body: unknown = {}) =>
    hh.api.post(url).set('content-type', 'application/json').set('x-halugraph-client', 'agent').send(JSON.stringify(body));

  it('hello → project + instructions + pendingEvents; presence connected with the name; logged', async () => {
    const res = await agent(h, '/api/agent/hello', { name: 'Claude ✨' });
    expect(res.status).toBe(200);
    expect(res.body.project.root).toBe(h.root);
    expect(res.body.instructions).toContain('tools/cmd/halugraph-client wait');
    expect(res.body.pendingEvents).toBe(0);
    expect(h.bridge.presence()).toMatchObject({ connected: true, name: 'Claude ✨' });
    expect(h.bridge.getState().log.some((l) => l.text.includes('Claude ✨'))).toBe(true);
    expect((await agent(h, '/api/agent/hello', { name: 5 })).status).toBe(400);
  });

  it('requests with the agent header mark presence only after a hello or a wait (§6.4)', async () => {
    expect(h.bridge.presence().connected).toBe(false);
    await h.api.get('/api/project');
    expect(h.bridge.presence().connected).toBe(false);
    // a stray `ping` / `list` from a terminal is not an agent
    await h.api.get('/api/project').set('x-halugraph-client', 'agent');
    await h.api.get('/api/graphs').set('x-halugraph-client', 'agent');
    expect(h.bridge.presence()).toEqual({ connected: false, waiting: false });
    await agent(h, '/api/agent/wait', { timeout: 0 });
    expect(h.bridge.presence().connected).toBe(true);
  });

  it('a stray agent-header request before hello broadcasts nothing; hello does', async () => {
    const onChange = vi.fn();
    h.bridge.on('change', onChange);
    await h.api.get('/api/project').set('x-halugraph-client', 'agent');
    expect(onChange).not.toHaveBeenCalled();
    await agent(h, '/api/agent/hello', { name: 'n' });
    expect(onChange).toHaveBeenCalled();
    expect(h.bridge.presence()).toMatchObject({ connected: true, name: 'n' });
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
    const cleared = await h.api.delete('/api/agent/status/build').set('content-type', 'application/json').set('x-halugraph-client', 'agent');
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

  it('(Agent says) kind: sent → kept; absent → "say" for a lone button without a text field, else "ask"; invalid → 400 before anything opens', async () => {
    const said = (await post(h, '/api/dialogs', { title: 'Heads up', markdown: 'Webcam needed', kind: 'say', actions: ['OK', 'Open settings'] })).body.dialog;
    expect(said).toMatchObject({ kind: 'say', actions: ['OK', 'Open settings'] });
    // what an older client sends for `dialog --title T --markdown M` (and for `ask Q --no-input`)
    const old = (await post(h, '/api/dialogs', { title: 'What I changed', markdown: 'x', actions: ['OK'], input: null, wait: 0 })).body.dialog;
    expect(old.kind).toBe('say');
    const question = (await post(h, '/api/dialogs', { title: 'Question from the agent', markdown: 'Colour?', actions: ['Submit'], input: {}, wait: 0 })).body.dialog;
    expect(question.kind).toBe('ask');
    expect((await post(h, '/api/dialogs', { title: 'Q', markdown: '', kind: 'ask' })).body.dialog.kind).toBe('ask');
    expect((await h.api.get('/api/dialogs')).body.dialogs.map((d: { kind: string }) => d.kind)).toEqual(['say', 'say', 'ask', 'ask']);
    const refused = await post(h, '/api/dialogs', { title: 'Q', markdown: '', kind: 'tell', wait: 5 });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: expect.stringContaining('kind'), hint: expect.any(String) });
    expect(h.bridge.openDialogs()).toHaveLength(4);
    // the answer event of a message that was read says so
    await post(h, `/api/dialogs/${old.id}/answer`, { action: 'OK' });
    expect(h.bridge.peek()).toMatchObject([{ type: 'answer', dialogId: old.id, kind: 'say', instructions: expect.stringContaining('read your message') }]);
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
    const ui = await tmp('hlg-ui-');
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><div id="root">halugraph ui</div>');
    await fsp.mkdir(path.join(ui, 'assets'));
    await fsp.writeFile(path.join(ui, 'assets', 'app.js'), 'console.log("ui")');
    const h = await setup({ uiDir: ui });
    const index = await h.api.get('/');
    expect(index.status).toBe(200);
    expect(index.text).toContain('halugraph ui');
    expect(index.headers['cache-control']).toMatch(/no-cache/);
    expect((await h.api.get('/route')).text).toContain('halugraph ui'); // one segment: index.html (relative assets resolve)
    const js = await h.api.get('/assets/app.js');
    expect(js.status).toBe(200);
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect((await h.api.get('/assets/missing.js')).status).toBe(404);
    expect((await h.api.get('/api/nope')).status).toBe(404);
    expect((await h.api.get('/ws')).status).toBe(404);
  });

  it('the UI cannot be framed by other origins (clickjacking by a generated app or any web page)', async () => {
    const ui = await tmp('hlg-ui-frame-');
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><div id="root">halugraph ui</div>');
    const built = await setup({ uiDir: ui });
    const notBuilt = await setup();
    for (const [h, p] of [
      [built, '/'],
      [built, '/index.html'],
      [built, '/route'],
      [notBuilt, '/'],
    ] as const) {
      const res = await h.api.get(p);
      expect(res.status, p).toBe(200);
      expect(res.headers['content-security-policy'], p).toBe("frame-ancestors 'self'");
      expect(res.headers['x-frame-options'], p).toBe('SAMEORIGIN');
    }
    // the redirect to the preview origin must stay frameable (the Preview panel may use old links)
    expect((await built.api.get('/preview/latest/').redirects(0)).headers['x-frame-options']).toBeUndefined();
  });

  it('deep paths that are not files → 302 to "/" (the UI has no routes and uses relative asset URLs)', async () => {
    const ui = await tmp('hlg-ui-deep-');
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><script src="./assets/app.js"></script>');
    await fsp.mkdir(path.join(ui, 'assets'));
    await fsp.writeFile(path.join(ui, 'assets', 'app.js'), 'console.log("ui")');
    const h = await setup({ uiDir: ui });
    for (const [from, to] of [
      ['/a/b', '/'],
      ['/some/app/route', '/'],
      ['/a/', '/'],
      ['/graph/main?x=1&y=%20', '/?x=1&y=%20'],
      ['/assets/', '/'],
      ['/%C3%BC/x', '/'],
    ]) {
      const res = await h.api.get(from).redirects(0);
      expect(res.status, from).toBe(302);
      expect(res.headers.location, from).toBe(to);
    }
    const head = await h.api.head('/a/b').redirects(0);
    expect(head.status).toBe(302);
    // files and API / preview paths are never redirected to the UI
    expect((await h.api.get('/assets/app.js')).status).toBe(200);
    expect((await h.api.get('/assets/missing.js')).status).toBe(404);
    expect((await h.api.get('/a/b.js')).status).toBe(404);
    expect((await h.api.get('/api/a/b')).status).toBe(404);
    expect((await h.api.get('/api/a/b')).headers['content-type']).toMatch(/json/);
    expect((await h.api.get('/ws/x')).status).toBe(404);
    expect((await h.api.get('/preview/a/b').redirects(0)).headers.location).toBe(`${h.previewBaseUrl}a/b`);
    expect((await post(h, '/a/b', {})).status).toBe(404);
  });

  it('(M4) hidden files of the UI build have no second name (Windows 8.3 short names, streams, trailing dots)', async () => {
    const ui = await tmp('hlg-ui-alias-');
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><div id="root">halugraph ui</div>');
    await fsp.writeFile(path.join(ui, '.env'), 'SECRET-env');
    await fsp.mkdir(path.join(ui, '.git'));
    await fsp.writeFile(path.join(ui, '.git', 'config'), 'SECRET-config');
    await fsp.writeFile(path.join(ui, 'a rather long name.js'), 'console.log("long")');
    if (WIN) await fsp.writeFile(path.join(ui, 'index.html:hidden'), 'SECRET-stream');
    const [env, git, long] = ['.env', '.git', 'a rather long name.js'].map((n) => shortNameOf(path.join(ui, n)));
    if (WIN && (!env || !git || !long)) console.warn(`http.test: ${ui} has no 8.3 names — only streams / trailing dots were exercised`);
    const h = await setup({ uiDir: ui });
    // any response body as text (supertest leaves res.text undefined for binary types such as octet-stream)
    const get = async (p: string) => {
      const res = await h.api.get(p).redirects(0).buffer(true).parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
      });
      return { status: res.status, text: String(res.body) };
    };
    expect((await get('/.env')).text).not.toContain('SECRET'); // express.static's own dot-file rule
    const attempts = [
      ...(env ? [`/${env}`, `/${env.toLowerCase()}`, `/${env}::$DATA`] : []),
      ...(git ? [`/${git}/config`, `/${git}/`] : []),
      '/index.html:hidden',
      '/index.html%3Ahidden',
      '/.env::$DATA',
      '/.env.',
      '/ENV~1',
      '/GIT~1/config',
    ];
    for (const p of attempts) {
      const res = await get(p);
      expect(res.text, p).not.toContain('SECRET');
      expect([302, 404, 200], p).toContain(res.status);
      if (res.status === 200) expect(res.text, `${p}: only the UI page itself may answer an alias`).toContain('halugraph ui');
    }
    // a long name's alias is not a second URL of that file
    if (long) expect((await get(`/${long}`)).text).not.toContain('console.log("long")');
    expect((await get('/a%20rather%20long%20name.js')).text).toContain('console.log("long")');
    expect((await get('/')).text).toContain('halugraph ui');
  });

  it('(M4) /api/assets serves an attachment under its content-address name only (no 8.3 alias, stream, trailing dot or case variant of the hash)', async () => {
    const h = await setup();
    const up = await h.api.put('/api/assets?name=a%20rather%20long%20layout%20name.png').set('content-type', 'application/octet-stream').send(Buffer.from('not really a png, just bytes ✨'));
    expect(up.status).toBe(200);
    const name = String(up.body.file).replace(/^assets\//, '');
    const abs = path.join(h.root, 'assets', name);
    if (WIN) await fsp.writeFile(`${abs}:hidden`, 'SECRET-stream');
    expect((await h.api.get(`/api/assets/${encodeURIComponent(name)}`)).status).toBe(200);
    const short = shortNameOf(abs);
    const attempts = [
      ...(short ? [short, short.toLowerCase()] : []),
      `${name}::$DATA`,
      `${name}:hidden`,
      `${name}.`,
      `${name} `,
      name.toUpperCase(),
      `.${name}`,
    ];
    for (const a of attempts) {
      const res = await h.api.get(`/api/assets/${encodeURIComponent(a)}`);
      expect(res.status, a).toBe(404);
      expect(JSON.stringify(res.body ?? '') + (res.text ?? ''), a).not.toContain('SECRET');
    }
  });

  it('(M4) Windows device names, drive paths and streams never serve another file and never hang', async () => {
    const ui = await tmp('hlg-ui-win-');
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><div id="root">halugraph ui</div>');
    const marker = 'UI-SECRET-4c2e';
    const secret = path.join(await tmp('hlg-ui-secret-'), 'secret.txt');
    await fsp.writeFile(secret, marker);
    const h = await setup({ uiDir: ui });
    const attempts = [
      ...['CON', 'NUL', 'AUX', 'COM1', 'LPT1', 'CONIN$', 'nul.js', 'con.css'].map((d) => `/${d}`),
      `/${encodeURIComponent(secret)}`,
      `/..%5c..%5c${encodeURIComponent(path.basename(secret))}`,
      '/index.html::$DATA',
    ];
    for (const p of attempts) {
      const res = await Promise.race([h.api.get(p).redirects(0).then((r) => r, () => null), new Promise<'hang'>((r) => setTimeout(() => r('hang'), 5000))]);
      expect(res, `${p} hung`).not.toBe('hang');
      if (res && res !== 'hang') expect(res.text ?? '', p).not.toContain(marker);
    }
    expect((await h.api.get('/')).status).toBe(200);
  }, 60_000);
});

describe('(M6) the MCP side of the routes', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setup();
  });
  const agent = (hh: Harness, url: string, body: unknown = {}) =>
    hh.api.post(url).set('content-type', 'application/json').set('x-halugraph-client', 'agent').send(JSON.stringify(body));
  const mcpText = (e: AgentEvent): string => h.bridge.inDialect(e, 'mcp').instructions;

  it('hello and wait over HTTP set the transport "cli"', async () => {
    await agent(h, '/api/agent/hello', { name: 'Claude Code' });
    expect(h.bridge.presence().transport).toBe('cli');
    h.bridge.hello('Claude Code', 'mcp');
    await agent(h, '/api/agent/wait', { timeout: 0 });
    expect(h.bridge.presence().transport).toBe('cli');
  });

  it('events queued by the routes carry their MCP text (message, compile, cancel); the CLI text is unchanged', async () => {
    await post(h, '/api/agent/message', { text: 'make it pink', context: { graph: 'main' } });
    const [message] = h.bridge.peek();
    expect(message.instructions).toContain('tools/cmd/halugraph-client status agent');
    expect(mcpText(message)).toContain('set_status {"key":"agent"');
    expect(mcpText(message)).toContain('(graphs/main.yml)');
    expect(mcpText(message)).not.toContain('tools/cmd/halugraph-client');
    const compile = (await post(h, '/api/compile', { graph: 'main' })).body.compile;
    await waitFor(() => h.bridge.peek().some((e) => e.type === 'compile'));
    const event = h.bridge.peek().find((e) => e.type === 'compile')!;
    expect(event.instructions).toContain(`tools/cmd/halugraph-client compile start ${compile.id}`);
    expect(mcpText(event)).toContain(`compile_start {"id":"${compile.id}"}`);
    await post(h, '/api/compile/cancel', { id: compile.id });
    const cancel = h.bridge.peek().find((e) => e.type === 'cancel')!;
    expect(mcpText(cancel)).toContain('Do not call compile_done');
  });

  it('a plain request to /mcp (no upgrade) → 426 with the Upgrade header and a hint; /mcp/x is no UI page', async () => {
    const res = await h.api.get('/mcp');
    expect(res.status).toBe(426);
    expect(res.headers.upgrade).toBe('halugraph-mcp');
    expect(res.body).toMatchObject({ error: expect.stringContaining('Upgrade'), hint: expect.stringContaining('tools/cmd/halugraph-mcp.mjs') });
    expect((await h.api.post('/mcp').set('content-type', 'application/json').send('{}')).status).toBe(426);
    const sub = await h.api.get('/mcp/x');
    expect(sub.status).toBe(404);
    expect(sub.type).toBe('application/json');
  });
});

// ---------------------------------------------------------------------------
// *(M7)* activity, error codes, disk full, hosted previews
// ---------------------------------------------------------------------------

describe('(M7) GET /api/activity and agent activity', () => {
  it('reports agent activity (not hello / wait / events / project), the compile and the UI clients; cheap, no-store', async () => {
    let now = Date.UTC(2026, 9, 1, 11, 0, 0);
    const agent = new AgentActivity(() => now);
    let clients = 0;
    const h = await setup({ extra: { activity: { agent, uiClients: () => clients } } });
    const read = async () => {
      const res = await h.api.get('/api/activity');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return res.body as ActivityResponse;
    };
    expect(await read()).toEqual({ lastIoAt: null, lastAgentActivityAt: null, compileActive: false, uiClients: 0 });
    const A = { 'x-halugraph-client': 'agent' };
    await post(h, '/api/agent/hello', { name: 'Claude Code' }).set(A);
    await h.api.get('/api/project').set(A);
    await h.api.get('/api/agent/events').set(A);
    await post(h, '/api/agent/wait', { timeout: 0 }).set(A);
    expect((await read()).lastAgentActivityAt).toBeNull();
    // the UI's requests are never agent activity
    now += 1000;
    await h.api.get('/api/graphs');
    expect((await read()).lastAgentActivityAt).toBeNull();
    now += 1000;
    await h.api.get('/api/graphs').set(A);
    expect((await read()).lastAgentActivityAt).toBe('2026-10-01T11:00:02.000Z');
    clients = 2;
    await post(h, '/api/compile', {});
    expect(await read()).toMatchObject({ compileActive: true, uiClients: 2 });
  });

  it('without a context of its own: still answers (no activity, no clients)', async () => {
    const h = await setup();
    expect((await h.api.get('/api/activity')).body).toEqual({ lastIoAt: null, lastAgentActivityAt: null, compileActive: false, uiClients: 0 });
  });
});

describe('(M7) errors: code and 507 for a full disk', () => {
  it('a StoreError code reaches the JSON answer (the git routes’ GitErrorCode)', async () => {
    const h = await setup();
    const res = await post(h, '/api/git/push', {});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('no-remote');
    expect(res.body.hint).toBeTruthy();
  });

  it('ENOSPC / EDQUOT that no module mapped (a compile snapshot) → 507 with the disk-full hint', async () => {
    const h = await setup();
    for (const code of ['ENOSPC', 'EDQUOT']) {
      const spy = vi.spyOn(h.compiles, 'request').mockRejectedValueOnce(Object.assign(new Error(`${code}: no space left on device, copyfile 'graphs/main.yml'`), { code }));
      const res = await post(h, '/api/compile', {});
      spy.mockRestore();
      expect(res.status, code).toBe(507);
      expect(res.body.error).toMatch(/the disk is full/);
      expect(res.body.hint).toMatch(/^the disk is full/);
    }
    // other environment errors stay 500
    const spy = vi.spyOn(h.compiles, 'request').mockRejectedValueOnce(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }));
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    expect((await post(h, '/api/compile', {})).status).toBe(500);
    spy.mockRestore();
  });

  it('a graph write that hits a full disk → 507 naming the file', async () => {
    const h = await setup();
    const target = path.join(h.root, 'graphs', 'main.yml');
    const realRename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === target) throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' });
      return realRename(from, to);
    });
    try {
      const res = await put(h, '/api/graph?name=main', { text: 'description: full\nnodes: []\n' });
      expect(res.status).toBe(507);
      expect(res.body).toMatchObject({ error: 'cannot write graphs/main.yml: the disk is full (ENOSPC)' });
      expect(res.body.hint).toMatch(/^the disk is full/);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('(M7) hosted mode: /preview on the API origin goes to the preview listener inside the workspace (spec §13.7 Preview access)', () => {
  const hosted: HostedInfo = {
    publicUrl: 'https://halugraph.example/ada/my-synth/',
    basePath: '/ada/my-synth',
    storageScope: '7.p3',
    login: 'ada',
    project: 'my-synth',
    dashboardUrl: 'https://halugraph.example/ada/',
    signInUrl: 'https://halugraph.example/_/auth/login?return=%2Fada%2Fmy-synth%2F',
    version: HALUGRAPH_VERSION,
  };
  const PUBLIC = 'https://abcdefghijklmnop.hlgpv.example/preview/';

  it.each([
    ['0.0.0.0', 'localhost:<port>'],
    ['0.0.0.0', '127.0.0.1:<port>'],
    ['0.0.0.0', '[::1]:<port>'],
    ['0.0.0.0', '192.168.1.23:<port>'],
    ['example.test', 'example.test'],
    ['example.test', 'example.test:<port>'],
  ])('--host %s, Host %s: GET and HEAD → 302 to http://127.0.0.1:<previewPort> with the same path and query', async (host, header) => {
    const h = await setup({ host, hosted: { info: hosted, previewBaseUrl: PUBLIC } });
    const hostHeader = (port: number): string => header.replace('<port>', String(port));
    const expected = `http://127.0.0.1:${h.previewPort}/preview/latest/?x=1`;
    const get = await h.api.get('/preview/latest/?x=1').set('host', hostHeader(h.port)).redirects(0);
    expect(get.status, hostHeader(h.port)).toBe(302);
    expect(get.headers.location).toBe(expected);
    const head = await h.api.head('/preview/latest/?x=1').set('host', hostHeader(h.port)).redirects(0);
    expect(head.status).toBe(302);
    expect(head.headers.location).toBe(expected);
    // every /preview path, as locally
    expect((await h.api.get(`/preview/${'20260101-000000'}/assets/app.js?v=1&x=%20y`).set('host', hostHeader(h.port)).redirects(0)).headers.location).toBe(`http://127.0.0.1:${h.previewPort}/preview/20260101-000000/assets/app.js?v=1&x=%20y`);
    expect((await h.api.get('/preview').set('host', hostHeader(h.port)).redirects(0)).headers.location).toBe(`http://127.0.0.1:${h.previewPort}/preview`);
    // never the public preview origin: only the artist's signed-in browser opens that
    expect(get.headers.location).not.toContain('hlgpv.example');
  });

  it('following the redirect serves the build from the local preview listener', async () => {
    const h = await setup({ hosted: { info: hosted, previewBaseUrl: PUBLIC } });
    await writeBuild(h, 'latest', { 'index.html': '<h1>hosted build ✨</h1>' });
    const res = await fetch(`${h.url}preview/latest/`);
    expect(res.status).toBe(200);
    expect(res.url).toBe(`http://127.0.0.1:${h.previewPort}/preview/latest/`);
    expect(await res.text()).toBe('<h1>hosted build ✨</h1>');
  });

  it('a hosted ProjectInfo without the local address (no preview listener known) → the 404 page, never the public origin', async () => {
    const h = await setup({ hosted: { info: hosted, previewBaseUrl: PUBLIC, local: false } });
    const res = await h.api.get('/preview/latest/').redirects(0);
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
    expect(res.text).toContain('No preview server');
  });

  it('compile events: previewUrl stays the path; the cli and mcp texts name the local address for testing and the public one as the artist’s', async () => {
    const h = await setup({ hosted: { info: hosted, previewBaseUrl: PUBLIC } });
    const { compile } = (await post(h, '/api/compile', {})).body as { compile: { id: string } };
    const events = (await h.api.get('/api/agent/events')).body.events as CompileEvent[];
    const event = events.find((e) => e.type === 'compile' && e.compileId === compile.id)!;
    expect(event.previewUrl).toBe(`/preview/${compile.id}/`);
    const local = `http://127.0.0.1:${h.previewPort}/preview/`;
    const step9 = `9. The build will be served inside this workspace at ${local}${compile.id}/ (and as the latest build at ${local}latest/) — test it there with curl or Playwright, where your sandbox allows local connections; halugraph copies it to agents/compiles/build/latest/ itself. The artist sees it in the Preview panel at ${PUBLIC}${compile.id}/; that address opens only in their signed-in browser, never from this workspace.`;
    const mcp = h.bridge.inDialect(event, 'mcp') as CompileEvent;
    for (const text of [event.instructions, mcp.instructions]) {
      expect(text.split('\n').filter((l) => l.startsWith('9. '))).toEqual([step9]);
    }
    expect(mcp.instructions).not.toBe(event.instructions); // the dialects differ elsewhere
    expect(mcp.previewUrl).toBe(`/preview/${compile.id}/`);
  });

  it('the hello answer: project.hosted.localPreviewBaseUrl and the hosted line, over HTTP', async () => {
    const h = await setup({ hosted: { info: hosted, previewBaseUrl: PUBLIC } });
    const res = await post(h, '/api/agent/hello', { name: 'Claude Code' }).set('x-halugraph-client', 'agent');
    expect(res.body.project.hosted.localPreviewBaseUrl).toBe(`http://127.0.0.1:${h.previewPort}/preview/`);
    expect(res.body.project.previewBaseUrl).toBe(PUBLIC);
    expect((res.body.instructions as string).split('\n')[1]).toBe(
      `Builds are served inside this workspace at http://127.0.0.1:${h.previewPort}/preview/ (hosted.localPreviewBaseUrl) — test them there. The artist's preview address (previewBaseUrl, ${PUBLIC}) opens only in their signed-in browser, never from this workspace.`,
    );
  });
});

// ---------------------------------------------------------------------------
// *(compile updates, spec §6.4, §5.6)* log lines tied to the compile the agent works on
// ---------------------------------------------------------------------------

describe('compile updates (spec §6.4): log lines carry the compile', () => {
  const agent = (hh: Harness, url: string, body: unknown = {}) =>
    hh.api.post(url).set('content-type', 'application/json').set('x-halugraph-client', 'agent').send(JSON.stringify(body));
  /** The agent writes a line; the compile it is tied to (undefined: none). */
  const update = async (hh: Harness, text = 'Planned 9 nodes — 7 reused, 2 new; writing the 2 new ones next'): Promise<string | undefined> => {
    const res = await agent(hh, '/api/agent/log', { text });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.entry).toMatchObject({ source: 'agent', text });
    return res.body.entry.compileId as string | undefined;
  };
  const serverLine = (hh: Harness, match: RegExp) => {
    const lines = hh.bridge.getState().log.filter((l) => l.source === 'server' && match.test(l.text));
    expect(lines, String(match)).toHaveLength(1);
    return lines[0];
  };
  async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  /** Request a compile and wait until its event is queued. */
  async function requested(hh: Harness, graph = 'main'): Promise<string> {
    const id = (await post(hh, '/api/compile', { graph })).body.compile.id as string;
    await until(() => hh.bridge.peek().some((e) => e.type === 'compile' && e.compileId === id), 'the compile event');
    return id;
  }
  /** A succeeded compile whose app/ has a file (the next compile is seeded from it); its events taken. */
  async function succeeded(hh: Harness): Promise<string> {
    const id = await requested(hh);
    const app = path.join(hh.root, compilePaths(id).app, 'src');
    await fsp.mkdir(app, { recursive: true });
    await fsp.writeFile(path.join(app, 'main.ts'), 'x');
    await fsp.writeFile(path.join(app, 'b.ts'), 'y');
    await writeBuild(hh, id);
    expect((await post(hh, '/api/compile/done', { id, status: 'succeeded' })).status).toBe(200);
    hh.bridge.removeEvents(() => true);
    return id;
  }

  it('the server’s lines about a compile carry it: requested, cancelled; the "No agent connected" notification is unchanged; deleted is an ordinary line', async () => {
    const h = await setup();
    const id = (await post(h, '/api/compile', {})).body.compile.id as string;
    expect(serverLine(h, new RegExp(`^Compile ${id} of main requested$`))).toMatchObject({ compileId: id, level: 'info' });
    const warning = h.bridge.getState().notifications.find((n) => n.title === 'No agent connected')!;
    expect(warning).toMatchObject({ level: 'warning', source: 'server' });
    expect(warning).not.toHaveProperty('compileId');
    expect(warning.message).toContain(`Compile ${id} is waiting for an agent.`);
    await post(h, '/api/compile/cancel', { id });
    expect(serverLine(h, new RegExp(`^Compile ${id} cancelled by the user$`))).toMatchObject({ compileId: id });
    expect((await del(h, `/api/compiles/${id}`)).status).toBe(200);
    expect(serverLine(h, new RegExp(`^Compile ${id} deleted$`))).not.toHaveProperty('compileId');
    // nothing about updates is written to compile.json
    expect(JSON.stringify(h.compiles.list())).not.toContain('Agent');
  });

  it('a seeded compile: the requested and "prepared" lines carry it; a failed seed copy’s warning line too', async () => {
    let fail = false;
    const h = await setup({ seedCopy: { beforeEntry: (rel) => (fail && rel === 'src/b.ts' ? Promise.reject(new Error('ENOSPC: no space left on device, copyfile')) : undefined) } });
    const prev = await succeeded(h);
    const id = await requested(h);
    expect(serverLine(h, new RegExp(`^Compile ${id} of main requested \\(preparing it from ${prev}\\)$`))).toMatchObject({ compileId: id });
    expect(serverLine(h, new RegExp(`^Compile ${id} prepared: app copied from ${prev}$`))).toMatchObject({ compileId: id });
    h.bridge.removeEvents(() => true);
    fail = true;
    const failed = await requested(h);
    expect(serverLine(h, new RegExp(`^The app of compile ${prev} could not be copied into compile ${failed}`))).toMatchObject({ compileId: failed, level: 'warning' });
  });

  it('a wait that hands over the compile ties the agent’s lines to it — also before compile start; start and the state show it too', async () => {
    const h = await setup();
    expect(await update(h, 'before anything')).toBeUndefined(); // no wait, no start yet
    await agent(h, '/api/agent/hello', { name: 'Claude Code' });
    const id = await requested(h);
    const event = await agent(h, '/api/agent/wait', { timeout: 1 });
    expect(event.body).toMatchObject({ type: 'compile', compileId: id });
    expect(await update(h, 'Read main: 4 nodes; reviewing it next')).toBe(id); // before compile start
    expect((await agent(h, '/api/compile/start', { id })).status).toBe(200);
    expect(await update(h)).toBe(id);
    const state = (await h.api.get('/api/state')).body as { log: { text: string; compileId?: string }[] };
    expect(state.log.find((l) => l.text === 'Read main: 4 nodes; reviewing it next')?.compileId).toBe(id);
    // the next wait (a poll too) ends it
    expect((await agent(h, '/api/agent/wait', { timeout: 0 })).body.type).toBe('timeout');
    expect(await update(h)).toBeUndefined();
  });

  it('hello clears it; a body with its own compileId is ignored', async () => {
    const h = await setup();
    const id = await requested(h);
    await agent(h, '/api/agent/wait', { timeout: 1 });
    const own = await agent(h, '/api/agent/log', { text: 'mine', compileId: 'other' });
    expect(own.body.entry.compileId).toBe(id);
    await agent(h, '/api/agent/hello', { name: 'Claude Code' });
    expect(await update(h)).toBeUndefined();
    const forged = await agent(h, '/api/agent/log', { text: 'mine', compileId: id });
    expect(forged.body.entry).not.toHaveProperty('compileId');
  });

  it('compile start / progress set it (an agent resuming without the event); progress on a queued compile starts and ties it; the latest call wins', async () => {
    const h = await setup();
    const a = await requested(h);
    const b = await requested(h);
    h.bridge.removeEvents(() => true); // the agent resumes after a restart: no delivery
    expect(await update(h)).toBeUndefined();
    expect((await agent(h, '/api/compile/progress', { id: a, text: 'Planning', progress: 0.25 })).body.compile.state).toBe('running');
    expect(await update(h)).toBe(a);
    expect((await agent(h, '/api/compile/progress', { id: b, text: 'Planning', progress: 0.25 })).status).toBe(200);
    expect(await update(h)).toBe(b);
    await agent(h, '/api/compile/start', { id: a });
    expect(await update(h)).toBe(a);
  });

  it('a refused call does not tie it: start of a cancelled compile (409), start of a compile still being prepared (409)', async () => {
    let release!: () => void;
    const opened = new Promise<void>((r) => (release = r));
    let armed = false;
    let entered = 0;
    const h = await setup({ seedCopy: { beforeEntry: async () => (armed ? (entered++, opened) : undefined) } });
    await succeeded(h); // its compile done ended its tie
    await agent(h, '/api/agent/wait', { timeout: 0 });
    const cancelled = await requested(h);
    h.bridge.removeEvents(() => true);
    await post(h, '/api/compile/cancel', { id: cancelled });
    h.bridge.removeEvents(() => true);
    expect(await update(h)).toBeUndefined();
    expect((await agent(h, '/api/compile/start', { id: cancelled })).status).toBe(409);
    expect(await update(h)).toBeUndefined();
    armed = true;
    const preparing = (await post(h, '/api/compile', {})).body.compile.id as string;
    await until(() => entered > 0, 'the copy to hold');
    expect((await agent(h, '/api/compile/start', { id: preparing })).status).toBe(409);
    expect((await agent(h, '/api/compile/progress', { id: preparing, text: 'x' })).status).toBe(409);
    expect(await update(h)).toBeUndefined();
    release();
    await until(() => !h.compiles.isPreparing(preparing), 'prepared');
  });

  it('compile done (succeeded or failed): the server’s "Build … ready" / "failed" lines carry it; the agent’s lines after it are ordinary lines (an ended card shows only its outcome)', async () => {
    const h = await setup();
    const ok = await requested(h);
    await agent(h, '/api/agent/wait', { timeout: 1 });
    await agent(h, '/api/compile/start', { id: ok });
    expect(await update(h, 'The types check out; building the app now')).toBe(ok);
    await writeBuild(h, ok);
    expect((await agent(h, '/api/compile/done', { id: ok, status: 'succeeded', summary: 'A synth ✨' })).status).toBe(200);
    expect(serverLine(h, new RegExp(`^Build ${ok} ready — A synth ✨$`))).toMatchObject({ compileId: ok, level: 'info' });
    expect(await update(h, 'Two assumptions to review in the plan')).toBeUndefined();
    const bad = await requested(h);
    expect((await agent(h, '/api/agent/wait', { timeout: 1 })).body.compileId).toBe(bad);
    await agent(h, '/api/compile/start', { id: bad });
    expect((await agent(h, '/api/compile/done', { id: bad, status: 'failed', summary: 'three.js missing' })).status).toBe(200);
    expect(serverLine(h, new RegExp(`^Build ${bad} failed: three.js missing$`))).toMatchObject({ compileId: bad, level: 'error' });
    expect(await update(h, 'Could not install three.js; are you offline?')).toBeUndefined();
    // a refused done (an unknown compile) unties nothing
    const next = await requested(h);
    await agent(h, '/api/agent/wait', { timeout: 1 });
    expect((await agent(h, '/api/compile/done', { id: '20200101-000000', status: 'failed' })).status).toBe(404);
    expect(await update(h)).toBe(next);
  });

  it('a cancel ends the tie: the agent’s lines right after it, and its acknowledgement of the cancel event, are ordinary lines', async () => {
    const h = await setup();
    const id = await requested(h);
    await agent(h, '/api/agent/wait', { timeout: 1 });
    await agent(h, '/api/compile/start', { id });
    expect(await update(h, 'Wrote 5 of 9 modules; the mixer next')).toBe(id);
    await post(h, '/api/compile/cancel', { id });
    expect(serverLine(h, new RegExp(`^Compile ${id} cancelled by the user$`))).toMatchObject({ compileId: id });
    expect(await update(h, 'Wrote 6 of 9 modules; the sequencer next')).toBeUndefined(); // before it noticed
    expect((await agent(h, '/api/agent/wait', { timeout: 1 })).body).toMatchObject({ type: 'cancel', compileId: id });
    expect(await update(h, 'Stopped as asked; nothing was built')).toBeUndefined();
  });

  it('a cancel of another compile leaves the tie to the running one', async () => {
    const h = await setup();
    const a = await requested(h);
    const b = await requested(h);
    expect((await agent(h, '/api/agent/wait', { timeout: 1 })).body.compileId).toBe(a);
    await agent(h, '/api/compile/start', { id: a });
    await post(h, '/api/compile/cancel', { id: b });
    expect(await update(h)).toBe(a);
  });

  it('a wait whose connection died as the compile event arrived puts it back and ties nothing; the next wait ties it again', async () => {
    const h = await setup();
    const id = await requested(h);
    // hold the route between the delivery and its alive() check until the client is gone
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const realWait = h.bridge.wait.bind(h.bridge);
    let alive: (() => boolean) | undefined;
    const spy = vi.spyOn(h.bridge, 'wait').mockImplementationOnce((ms, opts) => {
      alive = opts?.alive;
      const w = realWait(ms, opts);
      return { promise: w.promise.then(async (e) => (await held, e)), cancel: w.cancel };
    });
    const { req, response } = rawRequest(h, 'POST', '/api/agent/wait', { timeout: 30 });
    response.catch(() => undefined);
    await waitFor(() => spy.mock.calls.length === 1);
    expect(h.bridge.pendingEvents).toBe(0); // handed over …
    expect(await update(h)).toBe(id);
    req.destroy();
    await waitFor(() => alive !== undefined && !alive()); // the route sees its connection gone
    release();
    await waitFor(() => h.bridge.pendingEvents === 1); // … and put back: the agent never got it
    expect(await update(h)).toBeUndefined();
    spy.mockRestore();
    expect((await agent(h, '/api/agent/wait', { timeout: 1 })).body).toMatchObject({ type: 'compile', compileId: id });
    expect(await update(h)).toBe(id);
  });
});

// ---------------------------------------------------------------------------
// *(installers)* GET /api/dependencies (spec §14.2) and ProjectInfo.install (spec §14.7)
// ---------------------------------------------------------------------------

describe('(installers) GET /api/dependencies', () => {
  const report = (n: number): DependencyReport => ({
    rows: [dependencyRow('node', 'linux', { status: 'ok', found: `22.${n}.0` }), dependencyRow('python', 'linux', { status: 'missing' })],
    ok: false,
    os: 'linux',
    checkedAt: new Date(Date.UTC(2026, 9, 3, 12, n)).toISOString(),
  });

  it('computed once per server, again with ?refresh=1 (later requests get the new one); no-store', async () => {
    let n = 0;
    const dependencies = vi.fn(async () => report(++n));
    const h = await setup({ extra: { dependencies } });
    expect(dependencies).not.toHaveBeenCalled(); // not before the first request
    const first = await h.api.get('/api/dependencies');
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body).toEqual(report(1));
    expect((await h.api.get('/api/dependencies')).body).toEqual(report(1));
    expect(dependencies).toHaveBeenCalledTimes(1);
    expect((await h.api.get('/api/dependencies?refresh=1')).body).toEqual(report(2));
    expect((await h.api.get('/api/dependencies')).body).toEqual(report(2));
    expect(dependencies).toHaveBeenCalledTimes(2);
    for (const q of ['refresh=0', 'refresh=', 'other=1']) expect((await h.api.get(`/api/dependencies?${q}`)).body, q).toEqual(report(2));
    expect(dependencies).toHaveBeenCalledTimes(2);
  });

  it('concurrent first requests share one computation', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const dependencies = vi.fn(async () => (await gate, report(7)));
    const h = await setup({ extra: { dependencies } });
    const a = h.api.get('/api/dependencies').then((r) => r);
    const b = h.api.get('/api/dependencies').then((r) => r);
    await waitFor(() => dependencies.mock.calls.length === 1);
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.body).toEqual(report(7));
    expect(rb.body).toEqual(report(7));
    expect(dependencies).toHaveBeenCalledTimes(1);
  });

  it('a failed computation answers 500 and is not kept: the next request computes again', async () => {
    let calls = 0;
    const dependencies = vi.fn(async () => {
      if (++calls === 1) throw new Error('probe exploded');
      return report(calls);
    });
    const h = await setup({ extra: { dependencies } });
    const bad = await h.api.get('/api/dependencies');
    expect(bad.status).toBe(500);
    expect(bad.body.error).toBeTruthy();
    expect((await h.api.get('/api/dependencies')).body).toEqual(report(2));
  });

  it('cloud mode (ProjectInfo.hosted): 404 like an unknown route, nothing computed', async () => {
    const dependencies = vi.fn(async () => report(1));
    const hosted = { publicUrl: 'https://halugraph.com/skmp/x/', basePath: '/skmp/x', storageScope: '1.p1', login: 'skmp', project: 'x', dashboardUrl: 'https://halugraph.com/skmp/', signInUrl: 'https://halugraph.com/_/auth/login', version: '0.7.0' };
    const h = await setup({ hosted: { info: hosted, previewBaseUrl: 'https://p1.halugraph.cc/preview/' }, extra: { dependencies } });
    for (const url of ['/api/dependencies', '/api/dependencies?refresh=1']) {
      const res = await h.api.get(url);
      expect(res.status, url).toBe(404);
      expect(res.body.error).toBe('unknown API route: GET /api/dependencies');
      expect(res.body.hint).toBeTruthy();
    }
    expect(dependencies).not.toHaveBeenCalled();
  });

  it('behind the security guard: a foreign Origin or Host → 403, nothing computed', async () => {
    const dependencies = vi.fn(async () => report(1));
    const h = await setup({ extra: { dependencies } });
    expect((await h.api.get('/api/dependencies').set('origin', 'https://evil.example')).status).toBe(403);
    expect((await h.api.get('/api/dependencies').set('host', 'evil.example')).status).toBe(403);
    expect(dependencies).not.toHaveBeenCalled();
    expect((await h.api.post('/api/dependencies').set('content-type', 'application/json').send('{}')).status).toBe(404);
  });
});

describe('(installers) ProjectInfo.install', () => {
  /** A fake install folder `<B>` with release `R` installed and `current` naming `current`. */
  async function installFolder(R: string, current: string, state?: object): Promise<{ base: string; app: string }> {
    const base = path.join(await tmp('hlg install ✨-'), 'halugraph');
    const app = path.join(base, 'versions', R);
    await fsp.mkdir(path.join(app, 'desktop'), { recursive: true });
    await fsp.mkdir(path.join(app, 'templates', 'project'), { recursive: true });
    await fsp.writeFile(path.join(app, 'desktop', 'release.json'), JSON.stringify({ release: R, seq: 5, channel: 'release' }));
    await fsp.writeFile(path.join(base, 'current'), `${current}\n`);
    await fsp.writeFile(path.join(base, 'install.json'), JSON.stringify({ schema: 1, source: 'https://halugraph.com', autoUpdate: true, installer: 'install.sh', home: path.join(base, 'home'), desktopIcon: true }));
    if (state) await fsp.writeFile(path.join(base, 'update-state.json'), JSON.stringify(state));
    return { base, app };
  }

  it('an installed copy: /api/project and /api/state carry install, read again per request (an update that finished meanwhile shows)', async () => {
    const { base, app } = await installFolder('0.1.0-aaaaaaa', '0.1.0-aaaaaaa');
    const install = installInfoSource(app);
    const h = await setup({ extra: { install } });
    const p1 = (await h.api.get('/api/project')).body as ProjectInfo;
    expect(p1.install).toEqual({ release: '0.1.0-aaaaaaa', current: '0.1.0-aaaaaaa', autoUpdate: true });
    // the background updater installed B and wrote its state
    await fsp.writeFile(path.join(base, 'current'), '0.2.0-bbbbbbb\n');
    await fsp.writeFile(path.join(base, 'update-state.json'), JSON.stringify({ lastCheck: '2026-10-03T10:00:00.000Z', result: 'installed', seq: 9, failures: 0, release: '0.2.0-bbbbbbb' }));
    const s = (await h.api.get('/api/state')).body as { project: ProjectInfo };
    expect(s.project.install).toEqual({ release: '0.1.0-aaaaaaa', current: '0.2.0-bbbbbbb', autoUpdate: true, lastCheck: '2026-10-03T10:00:00.000Z', lastResult: 'installed', failures: 0 });
    expect(install.get()).toEqual(s.project.install); // kept for info() (the WebSocket states)
    expect(((await h.api.get('/api/project')).body as ProjectInfo).install?.current).toBe('0.2.0-bbbbbbb');
  });

  it('three failures in a row: lastError and failures pass through', async () => {
    const { app } = await installFolder('0.1.0-aaaaaaa', '0.1.0-aaaaaaa', { lastCheck: '2026-10-03T10:00:00.000Z', result: 'failed', seq: 5, failures: 3, error: 'the download is damaged' });
    const h = await setup({ extra: { install: installInfoSource(app) } });
    expect(((await h.api.get('/api/project')).body as ProjectInfo).install).toMatchObject({ lastResult: 'failed', failures: 3, lastError: 'the download is damaged' });
  });

  it('a checkout (not an installed copy), or no source: no install key at all', async () => {
    const checkout = path.join(await tmp('hlg checkout-'), 'halugraph');
    await fsp.mkdir(path.join(checkout, 'templates', 'project'), { recursive: true });
    const h = await setup({ extra: { install: installInfoSource(checkout) } });
    for (const res of [await h.api.get('/api/project'), await h.api.get('/api/state')]) {
      const project = (res.body.project ?? res.body) as ProjectInfo;
      expect('install' in project).toBe(false);
    }
    const plain = await setup();
    expect('install' in (await plain.api.get('/api/project')).body).toBe(false);
  });

  it('a failing read keeps the last answer (never a 500 for the project)', async () => {
    let fail = false;
    const install = createInstallInfoSource(async () => {
      if (fail) throw new Error('EIO');
      return { release: 'R-1', current: 'R-2', autoUpdate: false };
    });
    const h = await setup({ extra: { install } });
    expect(((await h.api.get('/api/project')).body as ProjectInfo).install?.current).toBe('R-2');
    fail = true;
    const res = await h.api.get('/api/project');
    expect(res.status).toBe(200);
    expect((res.body as ProjectInfo).install?.current).toBe('R-2');
  });
});
