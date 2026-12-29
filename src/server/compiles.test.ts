import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CompileRecord, GraphDoc } from '../shared/types';
import { serializeGraphYaml, serializeNodeTypeYaml, serializeHlgYaml } from '../shared/yaml';
import { cpuMs, makeRng } from '../shared/testHelpers';
import { AgentBridge } from './bridge';
import { CompileManager, EXTERNAL_LOAD, INTERRUPTED_SUMMARY, SCAN_LIMITS, compilePaths, externalLoadWarnings, externalLoadsInCss, externalLoadsInHtml, scanBuildForExternalLoads } from './compiles';
import { createAgentOps } from './http';
import { Git } from './git';
import { isStoreError, type StoreError } from './paths';
import { ProjectStore } from './store';
import { formatTimestamp } from './timestamp';
import { rmrf } from './fsutil';

const WIN = process.platform === 'win32';

/**
 * Make `dir`'s entries impossible to remove until `release()`: POSIX — a read-only folder (chmod 500);
 * Windows (where chmod does nothing) — a process whose current folder it is (what an open terminal or dev
 * server does), which also keeps every folder above it from being renamed.
 */
async function lockFolder(dir: string): Promise<{ release: () => Promise<void> }> {
  if (!WIN) {
    await fsp.chmod(dir, 0o500);
    return { release: () => fsp.chmod(dir, 0o700).catch(() => undefined) };
  }
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1e6)'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('error', reject);
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  return {
    release: async () => {
      child.kill();
      await exited;
    },
  };
}

const tmpDirs: string[] = [];
async function tmp(prefix = 'hlg-comp-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => rmrf(d)));
});

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('hlg-comp-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});

async function put(root: string, rel: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await fsp.writeFile(path.join(root, rel), content);
}

const MAIN: GraphDoc = {
  description: 'main',
  nodes: [
    { id: 'app', type: 'output', action: 'An app', inputs: [{ name: 'content', connection: [] }], outputs: [] },
    { id: 'v', type: 'subgraph', graph: 'lib/voice', action: 'voice', inputs: [], outputs: [] },
  ],
};
const VOICE: GraphDoc = { description: 'voice', nodes: [{ id: 'q', type: 'unknown/in-voice', action: 'x', inputs: [], outputs: [] }] };
const OTHER: GraphDoc = { description: 'other', nodes: [{ id: 'z', type: 'unknown/in-other', action: 'x', inputs: [], outputs: [] }] };

const T0 = new Date(2026, 8, 28, 18, 30, 5);
const ID0 = formatTimestamp(T0);

interface Setup {
  root: string;
  store: ProjectStore;
  git: Git;
  mgr: CompileManager;
  events: CompileRecord[];
  head: string | null;
}

async function setup(opts: { repo?: boolean } = {}): Promise<Setup> {
  const root = await tmp('hlg comp proj ü-');
  await put(root, '.hlg', serializeHlgYaml({ halugraph: '0.1.0', name: 'p', description: '', main: 'main' }));
  await put(root, 'graphs/main.yml', serializeGraphYaml(MAIN));
  await put(root, 'graphs/lib/voice.yml', serializeGraphYaml(VOICE));
  await put(root, 'graphs/other.yml', serializeGraphYaml(OTHER));
  await put(root, 'graphs/.hidden.yml', 'x');
  await put(root, 'graphs/.main.yml.1.a.tmp', 'x');
  await put(root, 'nodes/output.yaml', serializeNodeTypeYaml({ function: 'The app', approach: '', deliverables: '', preconditions: '' }));
  await put(root, 'nodes/subgraph.yaml', serializeNodeTypeYaml({ function: 'Calls a graph', approach: '', deliverables: '', preconditions: '' }));
  await put(root, 'README.md', 'not part of the snapshot');
  const store = new ProjectStore(root);
  const git = new Git(root, { env });
  let head: string | null = null;
  if (opts.repo !== false) {
    await git.init();
    head = await git.commitAll('initial');
  }
  const mgr = new CompileManager(root, store, git, { clock: () => new Date(2026, 8, 28, 19, 0, 0) });
  await mgr.load();
  const events: CompileRecord[] = [];
  mgr.on('change', (r: CompileRecord) => events.push(r));
  return { root, store, git, mgr, events, head };
}

async function expectStoreError(p: Promise<unknown>, status: number): Promise<StoreError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(isStoreError(err), `expected StoreError ${status}, got ${String(err)}`).toBe(true);
  expect((err as StoreError).status).toBe(status);
  return err as StoreError;
}

async function readRecord(root: string, id: string): Promise<CompileRecord> {
  return JSON.parse(await fsp.readFile(path.join(root, 'agents', 'compiles', id, 'compile.json'), 'utf8')) as CompileRecord;
}

async function writeBuild(root: string, id: string, files: Record<string, string> = { 'index.html': `<h1>${id}</h1>`, 'assets/app.js': `console.log(${JSON.stringify(id)})` }): Promise<void> {
  for (const [rel, content] of Object.entries(files)) await put(root, `agents/compiles/build/${id}/${rel}`, content);
}

describe('compilePaths', () => {
  it('lays out the compile folders (project-relative, spec §8)', () => {
    expect(compilePaths('20260928-183005')).toEqual({
      root: 'agents/compiles/20260928-183005',
      input: 'agents/compiles/20260928-183005/input',
      app: 'agents/compiles/20260928-183005/app',
      build: 'agents/compiles/build/20260928-183005',
      latest: 'agents/compiles/build/latest',
      plan: 'agents/compiles/20260928-183005/plan.md',
      log: 'agents/compiles/20260928-183005/build.log',
    });
  });
});

describe('request', () => {
  it('snapshots .hlg, graphs/ and nodes/, records the compile and validates the snapshot', async () => {
    const { root, mgr, events, head } = await setup();
    const res = await mgr.request('main', T0);
    expect(res.record).toEqual({ id: ID0, graph: 'main', state: 'queued', requestedAt: T0.toISOString(), commit: head });
    expect(res.paths).toEqual(compilePaths(ID0));
    expect(res.previous).toBeUndefined();
    expect(events).toEqual([res.record]);
    expect(await readRecord(root, ID0)).toEqual(res.record);
    const input = path.join(root, 'agents', 'compiles', ID0, 'input');
    const listing = (await fsp.readdir(input, { recursive: true })).map((p) => String(p).split(path.sep).join('/')).sort();
    expect(listing).toEqual(['.hlg', 'graphs', 'graphs/lib', 'graphs/lib/voice.yml', 'graphs/main.yml', 'graphs/other.yml', 'nodes', 'nodes/output.yaml', 'nodes/subgraph.yaml']);
    expect(await fsp.readFile(path.join(input, 'graphs', 'main.yml'), 'utf8')).toBe(serializeGraphYaml(MAIN));
    // diagnostics: the compiled graph and its dependencies only
    expect(res.diagnostics.some((d) => d.code === 'unknown-type' && d.graph === 'lib/voice')).toBe(true);
    expect(res.diagnostics.some((d) => d.graph === 'other')).toBe(false);
  });

  it('(maps) maps are not in the snapshot: it equals the one of a project without them, and no diagnostic names one', async () => {
    const list = async (root: string) => {
      const input = path.join(root, 'agents', 'compiles', ID0, 'input');
      const names = (await fsp.readdir(input, { recursive: true })).map((p) => String(p).split(path.sep).join('/')).sort();
      return Promise.all(names.map(async (n) => [n, (await fsp.stat(path.join(input, n))).isFile() ? await fsp.readFile(path.join(input, n), 'utf8') : null]));
    };
    const plain = await setup();
    await plain.mgr.request('main', T0);
    const { root, mgr } = await setup();
    const map = 'kind: map\ndescription: ""\nnodes:\n  - {id: a, type: idea, action: Tape echo, became: [gone]}\n  - {id: s, type: ui/slider}\n';
    await put(root, 'graphs/maps/main.yml', map);
    await put(root, 'graphs/maps/deep/sound.yaml', map.replace('kind: map', '"Kind": "map"'));
    await put(root, 'graphs/lib/notes.yml', map);
    const res = await mgr.request('main', T0);
    expect(await list(root)).toEqual(await list(plain.root));
    expect(res.diagnostics.some((d) => d.code.startsWith('map-') || d.graph?.includes('maps/'))).toBe(false);
    // the project keeps them
    expect(await fsp.readFile(path.join(root, 'graphs/maps/main.yml'), 'utf8')).toBe(map);
  });

  it('(maps) a graph that only says "kind" somewhere, and folders without maps, stay in the snapshot', async () => {
    const { root, mgr } = await setup();
    await put(root, 'graphs/x/kinds.yml', 'description: "kind: map"\nkind: patch\nnodes: []\n');
    await put(root, 'graphs/x/map.yml', 'kind: map\nnodes: []\n');
    await fsp.mkdir(path.join(root, 'graphs/empty'));
    await mgr.request('main', T0);
    const graphs = path.join(root, 'agents', 'compiles', ID0, 'input', 'graphs');
    expect((await fsp.readdir(graphs)).sort()).toEqual(['empty', 'lib', 'main.yml', 'other.yml', 'x']);
    expect(await fsp.readdir(path.join(graphs, 'x'))).toEqual(['kinds.yml']);
  });

  it('(maps) a damaged file that says it is a map stays out; the compiled graph and what it calls never do', async () => {
    const { root, mgr } = await setup();
    const marked = '<<<<<<< HEAD\nkind: map\ndescription: mine\n=======\nkind: map\ndescription: theirs\n>>>>>>> agent\nnodes: []\n';
    await put(root, 'graphs/maps/marker.yml', marked);
    await put(root, 'graphs/maps/indent.yml', 'kind: map\n description: x\nnodes: []\n');
    await put(root, 'graphs/maps/quoted.yml', '\uFEFF"Kind" : "map"\n description: x\n');
    await put(root, 'graphs/notes.yml', 'description: |\n  kind: map\nnodes: [\n');
    await put(root, 'graphs/lib/voice.yml', marked);
    await mgr.request('main', T0);
    const graphs = path.join(root, 'agents', 'compiles', ID0, 'input', 'graphs');
    expect((await fsp.readdir(graphs)).sort()).toEqual(['lib', 'main.yml', 'notes.yml', 'other.yml']);
    expect(await fsp.readdir(path.join(graphs, 'lib'))).toEqual(['voice.yml']);
  });

  it.each([{}, { requireApp: true, by: 'agent' as const }])('(maps) compiling a map is a 400 and leaves nothing behind (%j)', async (opts) => {
    const { root, mgr, events } = await setup();
    await put(root, 'graphs/maps/main.yml', 'kind: map\nnodes:\n  - {id: app, type: output}\n');
    const err = await expectStoreError(mgr.request('maps/main', T0, opts), 400);
    expect(err.message).toBe('"maps/main" is a map; maps are never compiled');
    expect(events).toEqual([]);
    expect(fs.existsSync(path.join(root, 'agents', 'compiles', ID0))).toBe(false);
  });

  it('defaults to the main graph from .hlg and to the manager clock', async () => {
    const { mgr } = await setup();
    const { record } = await mgr.request();
    expect(record.graph).toBe('main');
    expect(record.id).toBe(formatTimestamp(new Date(2026, 8, 28, 19, 0, 0)));
    expect(record.requestedAt).toBe(new Date(2026, 8, 28, 19, 0, 0).toISOString());
  });

  it('400 when no graph is given and .hlg is missing', async () => {
    const { mgr, root } = await setup();
    await fsp.rm(path.join(root, '.hlg'));
    await expectStoreError(mgr.request(undefined, T0), 400);
  });

  it.each(['', '   ', '\t'])('graph %j (blank) means the main graph, like no graph at all', async (graph) => {
    const { mgr } = await setup();
    const { record } = await mgr.request(graph, T0);
    expect(record.graph).toBe('main');
  });

  it('blank graph with no .hlg → 400 (nothing to fall back to)', async () => {
    const { mgr, root } = await setup();
    await fsp.rm(path.join(root, '.hlg'));
    await expectStoreError(mgr.request('', T0), 400);
    expect(mgr.list()).toEqual([]);
  });

  it.each(['nope', 'lib/nope', '../x', '/abs', 'a/../../b', 'with space', ' main'])('rejects graph %j with 400 and creates nothing', async (graph) => {
    const { root, mgr, events } = await setup();
    await expectStoreError(mgr.request(graph, T0), 400);
    expect(fs.existsSync(path.join(root, 'agents', 'compiles', ID0))).toBe(false);
    expect(mgr.list()).toEqual([]);
    expect(events).toEqual([]);
  });

  it('gives colliding requests -2, -3 … suffixes, also under concurrency', async () => {
    const { mgr } = await setup();
    const first = await mgr.request('main', T0);
    const second = await mgr.request('main', T0);
    expect([first.record.id, second.record.id]).toEqual([ID0, `${ID0}-2`]);
    const burst = await Promise.all(Array.from({ length: 5 }, () => mgr.request('main', T0)));
    expect(burst.map((r) => r.record.id).sort()).toEqual([`${ID0}-3`, `${ID0}-4`, `${ID0}-5`, `${ID0}-6`, `${ID0}-7`]);
  });

  it('skips ids whose folder already exists on disk', async () => {
    const { root, mgr } = await setup();
    await fsp.mkdir(path.join(root, 'agents', 'compiles', ID0), { recursive: true });
    expect((await mgr.request('main', T0)).record.id).toBe(`${ID0}-2`);
  });

  it('the snapshot is isolated from later edits', async () => {
    const { root, mgr, store } = await setup();
    const { record } = await mgr.request('main', T0);
    await store.writeGraph('main', { description: 'edited later', nodes: [] });
    const ctx = await mgr.snapshotContext(record.id);
    expect(ctx.graphs.main.description).toBe('main');
    expect(ctx.main).toBe('main');
    expect((await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8')).includes('edited later')).toBe(true);
  });

  it('records commit null outside a git repository', async () => {
    const { mgr } = await setup({ repo: false });
    expect((await mgr.request('main', T0)).record.commit).toBeNull();
  });

  it('reports the previous successful compile', async () => {
    const { root, mgr } = await setup();
    const a = await mgr.request('main', T0);
    await writeBuild(root, a.record.id);
    await mgr.done(a.record.id, 'succeeded');
    const b = await mgr.request('main', new Date(T0.getTime() + 60_000));
    expect(b.previous).toBe(a.record.id);
  });
});

describe('lifecycle', () => {
  it('start → progress → done(succeeded) copies the build to latest', async () => {
    const { root, mgr, events } = await setup();
    const { record } = await mgr.request('main', T0);
    const started = await mgr.start(record.id);
    expect(started).toMatchObject({ state: 'running', startedAt: new Date(2026, 8, 28, 19, 0, 0).toISOString() });
    expect(await mgr.start(record.id)).toEqual(started); // idempotent
    const p = await mgr.progress(record.id, '  generating nodes  ', 0.5);
    expect(p.progress).toEqual({ text: 'generating nodes', value: 0.5 });
    expect((await mgr.progress(record.id, 'x', 7)).progress).toEqual({ text: 'x', value: 1 });
    expect((await mgr.progress(record.id, 'y', -2)).progress).toEqual({ text: 'y', value: 0 });
    expect((await mgr.progress(record.id, 'text only')).progress).toEqual({ text: 'text only' });
    await writeBuild(root, record.id);
    const done = await mgr.done(record.id, 'succeeded', 'Built 3 nodes');
    expect(done).toMatchObject({ state: 'succeeded', summary: 'Built 3 nodes', previewUrl: `/preview/${record.id}/` });
    expect(done.finishedAt).toBeDefined();
    const latest = path.join(root, 'agents', 'compiles', 'build', 'latest');
    expect(await fsp.readFile(path.join(latest, 'index.html'), 'utf8')).toBe(`<h1>${record.id}</h1>`);
    expect(await fsp.readFile(path.join(latest, 'assets', 'app.js'), 'utf8')).toContain(record.id);
    expect(await readRecord(root, record.id)).toEqual(done);
    expect(events.map((e) => e.state)).toEqual(['queued', 'running', 'running', 'running', 'running', 'running', 'succeeded']);
    expect(mgr.latestSucceeded()).toEqual(done);
  });

  it('done(succeeded) without build/<id>/index.html → 400 with a hint; state unchanged', async () => {
    const { root, mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    await mgr.start(record.id);
    const err = await expectStoreError(mgr.done(record.id, 'succeeded'), 400);
    expect(err.hint).toContain(`agents/compiles/build/${record.id}/index.html`);
    expect(mgr.get(record.id)?.state).toBe('running');
    await put(root, `agents/compiles/build/${record.id}/index.html/nested`, 'a folder named index.html');
    await expectStoreError(mgr.done(record.id, 'succeeded'), 400);
  });

  it('a later success fully replaces latest (no stale files, no temp folders)', async () => {
    const { root, mgr } = await setup();
    const a = await mgr.request('main', T0);
    await writeBuild(root, a.record.id, { 'index.html': 'A', 'old-only.js': 'old' });
    await mgr.done(a.record.id, 'succeeded');
    const b = await mgr.request('main', new Date(T0.getTime() + 1000));
    await writeBuild(root, b.record.id, { 'index.html': 'B' });
    await mgr.done(b.record.id, 'succeeded');
    const buildDir = path.join(root, 'agents', 'compiles', 'build');
    expect(await fsp.readdir(path.join(buildDir, 'latest'))).toEqual(['index.html']);
    expect(await fsp.readFile(path.join(buildDir, 'latest', 'index.html'), 'utf8')).toBe('B');
    expect((await fsp.readdir(buildDir)).sort()).toEqual([a.record.id, b.record.id, 'latest'].sort());
    expect(await fsp.readFile(path.join(buildDir, a.record.id, 'index.html'), 'utf8')).toBe('A');
  });

  it('(M7, D7) the copy to latest never copies what a symlink leads to outside the build (a link inside it is copied)', async () => {
    const { root, mgr } = await setup();
    const outside = await tmp('hlg-comp-outside-');
    await fsp.writeFile(path.join(outside, 'credentials.json'), 'sk-SECRET');
    const { record } = await mgr.request('main', T0);
    await writeBuild(root, record.id, { 'index.html': 'page', 'inner.js': 'inner' });
    const build = path.join(root, 'agents', 'compiles', 'build', record.id);
    let fileLinks = true;
    try {
      await fsp.symlink(path.join(outside, 'credentials.json'), path.join(build, 'k'), 'file');
      await fsp.symlink('inner.js', path.join(build, 'alias.js'), 'file');
    } catch (err) {
      if (!(WIN && (err as NodeJS.ErrnoException).code === 'EPERM')) throw err;
      fileLinks = false; // (Windows without Developer Mode: the junction below covers the rule)
      console.warn('compiles.test: no file symlinks on this Windows — only the junction case runs');
    }
    await fsp.symlink(outside, path.join(build, 'out'), 'junction');
    await mgr.done(record.id, 'succeeded');
    const latest = path.join(root, 'agents', 'compiles', 'build', 'latest');
    const names = (await fsp.readdir(latest)).sort();
    expect(names).not.toContain('k');
    expect(names).not.toContain('out');
    if (fileLinks) expect(await fsp.readFile(path.join(latest, 'alias.js'), 'utf8')).toBe('inner');
    expect(await fsp.readFile(path.join(latest, 'index.html'), 'utf8')).toBe('page');
  });

  it('concurrent successes leave latest equal to one complete build', async () => {
    const { root, mgr } = await setup();
    const reqs = await Promise.all([0, 1, 2, 3].map((i) => mgr.request('main', new Date(T0.getTime() + i * 1000))));
    for (const r of reqs) await writeBuild(root, r.record.id, { 'index.html': r.record.id, [`only-${r.record.id}.js`]: 'x' });
    await Promise.all(reqs.map((r) => mgr.done(r.record.id, 'succeeded')));
    const latest = path.join(root, 'agents', 'compiles', 'build', 'latest');
    const files = (await fsp.readdir(latest)).sort();
    const id = await fsp.readFile(path.join(latest, 'index.html'), 'utf8');
    expect(files).toEqual(['index.html', `only-${id}.js`]);
  });

  it('a cancel arriving while done(succeeded) copies the build is too late: the compile succeeds consistently', async () => {
    const { root, mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    await mgr.start(record.id);
    const files: Record<string, string> = { 'index.html': 'big build' };
    for (let i = 0; i < 300; i++) files[`assets/chunk-${i}.js`] = 'x'.repeat(2000);
    await writeBuild(root, record.id, files);
    const finishing = mgr.done(record.id, 'succeeded', 'ok');
    const cancelled = await mgr.cancel(record.id);
    const done = await finishing;
    expect(cancelled).toBe(false);
    expect(done).toMatchObject({ state: 'succeeded', previewUrl: `/preview/${record.id}/` });
    expect(mgr.get(record.id)?.state).toBe('succeeded');
    expect((await readRecord(root, record.id)).state).toBe('succeeded');
    expect(await fsp.readFile(path.join(root, 'agents', 'compiles', 'build', 'latest', 'index.html'), 'utf8')).toBe('big build');
  });

  it('a second done while the first one copies waits for it (same status → same record, other status → 409)', async () => {
    const { root, mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    const files: Record<string, string> = { 'index.html': 'b' };
    for (let i = 0; i < 200; i++) files[`assets/c${i}.js`] = 'y'.repeat(1000);
    await writeBuild(root, record.id, files);
    const first = mgr.done(record.id, 'succeeded', 'first');
    const again = mgr.done(record.id, 'succeeded', 'retry');
    const other = mgr.done(record.id, 'failed', 'too late').then(
      () => null,
      (e: unknown) => e,
    );
    const [a, b] = await Promise.all([first, again]);
    expect(a).toMatchObject({ state: 'succeeded', summary: 'first' });
    expect(b).toEqual(a);
    const err = await other;
    expect(isStoreError(err) && (err as StoreError).status).toBe(409);
    expect(mgr.get(record.id)?.summary).toBe('first');
  });

  it('a failed copy to latest leaves the compile running and cancellable', async () => {
    const { root, mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    await mgr.start(record.id);
    await writeBuild(root, record.id);
    // the temp copy next to the builds cannot be written (a full disk; the same on every platform)
    const realCopy = fsp.copyFile.bind(fsp);
    const spy = vi.spyOn(fsp, 'copyFile').mockImplementation(async (...args: Parameters<typeof fsp.copyFile>) => {
      if (String(args[1]).includes('.latest-new-')) throw Object.assign(new Error(`ENOSPC: no space left on device, copyfile '${String(args[0])}'`), { code: 'ENOSPC' });
      return realCopy(...args);
    });
    try {
      await expect(mgr.done(record.id, 'succeeded')).rejects.toThrow(/ENOSPC/);
    } finally {
      spy.mockRestore();
    }
    expect(mgr.get(record.id)?.state).toBe('running');
    expect((await fsp.readdir(path.join(root, 'agents', 'compiles', 'build'))).filter((n) => n.startsWith('.latest'))).toEqual([]);
    expect(await mgr.cancel(record.id)).toBe(true);
  });

  it('done(failed) records the summary; repeating the same outcome is idempotent, a different one is 409', async () => {
    const { mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    const failed = await mgr.done(record.id, 'failed', 'vite exploded');
    expect(failed).toMatchObject({ state: 'failed', summary: 'vite exploded' });
    expect(await mgr.done(record.id, 'failed', 'again')).toEqual(failed);
    await expectStoreError(mgr.done(record.id, 'succeeded'), 409);
    await expectStoreError(mgr.start(record.id), 409);
    await expectStoreError(mgr.progress(record.id, 'x'), 409);
  });

  it('progress on a queued compile starts it', async () => {
    const { mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    const p = await mgr.progress(record.id, 'reading');
    expect(p.state).toBe('running');
    expect(p.startedAt).toBeDefined();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, '0.5' as unknown as number])('rejects progress value %j', async (value) => {
    const { mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    await expectStoreError(mgr.progress(record.id, 'x', value), 400);
  });

  it('rejects non-text progress and unknown done status', async () => {
    const { mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    await expectStoreError(mgr.progress(record.id, 42 as unknown as string), 400);
    await expectStoreError(mgr.done(record.id, 'cancelled' as unknown as 'failed'), 400);
  });

  it('cancel: only queued / running; done after cancel is a no-op; start/progress after cancel are 409', async () => {
    const { mgr, root } = await setup();
    const { record } = await mgr.request('main', T0);
    expect(await mgr.cancel(record.id)).toBe(true);
    expect(mgr.get(record.id)).toMatchObject({ state: 'cancelled' });
    expect(mgr.get(record.id)?.finishedAt).toBeDefined();
    expect(await mgr.cancel(record.id)).toBe(false);
    await writeBuild(root, record.id);
    expect(await mgr.done(record.id, 'succeeded')).toMatchObject({ state: 'cancelled' });
    expect(fs.existsSync(path.join(root, 'agents', 'compiles', 'build', 'latest'))).toBe(false);
    const err = await expectStoreError(mgr.start(record.id), 409);
    expect(err.hint).toBeTruthy();
    await expectStoreError(mgr.progress(record.id, 'x'), 409);
    expect((await readRecord(root, record.id)).state).toBe('cancelled');

    const running = await mgr.request('main', T0);
    await mgr.start(running.record.id);
    expect(await mgr.cancel(running.record.id)).toBe(true);
    const finished = await mgr.request('main', T0);
    await mgr.done(finished.record.id, 'failed');
    expect(await mgr.cancel(finished.record.id)).toBe(false);
  });

  it.each(['20990101-000000', '../x', 'latest', 'build', ''])('unknown id %j → 404 everywhere', async (id) => {
    const { mgr } = await setup();
    expect(mgr.get(id)).toBeUndefined();
    await expectStoreError(mgr.start(id), 404);
    await expectStoreError(mgr.progress(id, 'x'), 404);
    await expectStoreError(mgr.done(id, 'failed'), 404);
    await expectStoreError(mgr.cancel(id), 404);
    await expectStoreError(mgr.snapshotContext(id), 404);
  });

  it('returns copies: mutating a returned record does not change the manager', async () => {
    const { mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    record.state = 'succeeded';
    mgr.list()[0].graph = 'hacked';
    expect(mgr.get(record.id)).toMatchObject({ state: 'queued', graph: 'main' });
  });

  it('persists the latest state under rapid concurrent updates', async () => {
    const { root, mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    await Promise.all(Array.from({ length: 30 }, (_, i) => mgr.progress(record.id, `step ${i}`, i / 29)));
    expect(await readRecord(root, record.id)).toEqual(mgr.get(record.id));
  });
});

describe('latestBuild (what /preview/latest/ serves)', () => {
  it('undefined while nothing succeeded (failed / cancelled / running compiles do not count)', async () => {
    const { root, mgr } = await setup();
    expect(mgr.latestBuild()).toBeUndefined();
    const failed = await mgr.request('main', T0);
    await mgr.done(failed.record.id, 'failed');
    const cancelled = await mgr.request('main', T0);
    await mgr.cancel(cancelled.record.id);
    const running = await mgr.request('main', T0);
    await mgr.start(running.record.id);
    await writeBuild(root, running.record.id);
    expect(mgr.latestBuild()).toBeUndefined();
  });

  it('is the compile whose build was copied into build/latest last — also when an older request finishes later', async () => {
    const { root, mgr } = await setup();
    const older = await mgr.request('main', T0);
    const newer = await mgr.request('main', new Date(T0.getTime() + 60_000));
    await writeBuild(root, newer.record.id);
    await mgr.done(newer.record.id, 'succeeded');
    expect(mgr.latestBuild()?.id).toBe(newer.record.id);
    await writeBuild(root, older.record.id);
    await mgr.done(older.record.id, 'succeeded'); // finishes last → it is in build/latest
    expect(mgr.latestBuild()?.id).toBe(older.record.id);
    expect(await fsp.readFile(path.join(root, 'agents', 'compiles', 'build', 'latest', 'index.html'), 'utf8')).toBe(`<h1>${older.record.id}</h1>`);
    // "latest" means "finished last" everywhere: the next compile builds on the build the user sees in latest
    expect(mgr.latestSucceeded()?.id).toBe(older.record.id);
    expect(mgr.previousFor('main')?.id).toBe(older.record.id);
  });

  it('agrees with build/latest after concurrent successes', async () => {
    const { root, mgr } = await setup();
    const reqs = await Promise.all([0, 1, 2, 3].map((i) => mgr.request('main', new Date(T0.getTime() + i * 1000))));
    for (const r of reqs) await writeBuild(root, r.record.id, { 'index.html': r.record.id });
    await Promise.all(reqs.map((r) => mgr.done(r.record.id, 'succeeded')));
    const inLatest = await fsp.readFile(path.join(root, 'agents', 'compiles', 'build', 'latest', 'index.html'), 'utf8');
    expect(mgr.latestBuild()?.id).toBe(inLatest);
  });

  it('while a done(succeeded) is still copying, the previous build stays the latest one', async () => {
    const { root, mgr } = await setup();
    const a = await mgr.request('main', T0);
    await writeBuild(root, a.record.id);
    await mgr.done(a.record.id, 'succeeded');
    const b = await mgr.request('main', new Date(T0.getTime() + 1000));
    const files: Record<string, string> = { 'index.html': 'B' };
    for (let i = 0; i < 300; i++) files[`assets/chunk-${i}.js`] = `// ${i}`;
    await writeBuild(root, b.record.id, files);
    const finishing = mgr.done(b.record.id, 'succeeded');
    expect(mgr.latestBuild()?.id).toBe(a.record.id);
    await finishing;
    expect(mgr.latestBuild()?.id).toBe(b.record.id);
  });

  it('after a restart: the succeeded compile that finished last (ties → the newer id)', async () => {
    const { root, store, git } = await setup();
    let now = new Date(2026, 8, 28, 19, 0, 0);
    const first = new CompileManager(root, store, git, { clock: () => now });
    await first.load();
    const older = await first.request('main', T0);
    const newer = await first.request('main', new Date(T0.getTime() + 60_000));
    await writeBuild(root, newer.record.id);
    await first.done(newer.record.id, 'succeeded');
    now = new Date(2026, 8, 28, 19, 5, 0);
    await writeBuild(root, older.record.id);
    await first.done(older.record.id, 'succeeded');
    const second = new CompileManager(root, store, git, { clock: () => now });
    await second.load();
    expect(second.latestBuild()?.id).toBe(older.record.id);

    const tie = new CompileManager(root, store, git, { clock: () => now });
    await tie.load();
    const c = await tie.request('main', new Date(T0.getTime() + 120_000));
    await writeBuild(root, c.record.id);
    await tie.done(c.record.id, 'succeeded'); // same finishedAt as `older`
    const reloaded = new CompileManager(root, store, git, { clock: () => now });
    await reloaded.load();
    expect(reloaded.latestBuild()?.id).toBe(c.record.id);
  });

  it('returns a copy', async () => {
    const { root, mgr } = await setup();
    const a = await mgr.request('main', T0);
    await writeBuild(root, a.record.id);
    await mgr.done(a.record.id, 'succeeded');
    mgr.latestBuild()!.state = 'failed';
    expect(mgr.latestBuild()?.state).toBe('succeeded');
  });
});

describe('list / load (restart recovery)', () => {
  it('lists newest first, numeric suffix order', async () => {
    const { mgr } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push((await mgr.request('main', T0)).record.id);
    const later = (await mgr.request('main', new Date(T0.getTime() + 1000))).record.id;
    expect(mgr.list().map((r) => r.id)).toEqual([later, ...ids.reverse()]);
  });

  it('reloads records from disk and marks interrupted ones failed', async () => {
    const { root, store, git, mgr } = await setup();
    const queued = await mgr.request('main', T0);
    const running = await mgr.request('main', new Date(T0.getTime() + 1000));
    await mgr.start(running.record.id);
    const ok = await mgr.request('main', new Date(T0.getTime() + 2000));
    await writeBuild(root, ok.record.id);
    await mgr.done(ok.record.id, 'succeeded');
    const cancelled = await mgr.request('main', new Date(T0.getTime() + 3000));
    await mgr.cancel(cancelled.record.id);
    // noise the loader must ignore
    await put(root, 'agents/compiles/20260101-000000/compile.json', '{broken');
    await put(root, 'agents/compiles/20260101-000001/compile.json', JSON.stringify({ id: 'other-id', graph: 'main', state: 'queued', requestedAt: 'x' }));
    await put(root, 'agents/compiles/node_modules/x/compile.json', '{}');
    await put(root, 'agents/compiles/README.md', 'x');

    const restarted = new CompileManager(root, store, git, { clock: () => new Date(2026, 8, 28, 20, 0, 0) });
    const changes: CompileRecord[] = [];
    restarted.on('change', (r: CompileRecord) => changes.push(r));
    await restarted.load();
    const byId = Object.fromEntries(restarted.list().map((r) => [r.id, r]));
    expect(Object.keys(byId).sort()).toEqual([queued.record.id, running.record.id, ok.record.id, cancelled.record.id].sort());
    for (const id of [queued.record.id, running.record.id]) {
      expect(byId[id]).toMatchObject({ state: 'failed', summary: INTERRUPTED_SUMMARY, finishedAt: new Date(2026, 8, 28, 20, 0, 0).toISOString() });
      expect(await readRecord(root, id)).toEqual(byId[id]);
    }
    expect(INTERRUPTED_SUMMARY).toBe('interrupted (server restarted)');
    expect(byId[ok.record.id].state).toBe('succeeded');
    expect(byId[cancelled.record.id].state).toBe('cancelled');
    expect(restarted.latestSucceeded()?.id).toBe(ok.record.id);
    expect(changes.map((c) => c.id).sort()).toEqual([queued.record.id, running.record.id].sort());
  });

  it('an agent may still finish a compile interrupted by a restart', async () => {
    const { root, store, git, mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    await mgr.start(record.id);
    const restarted = new CompileManager(root, store, git);
    await restarted.load();
    expect(restarted.get(record.id)?.state).toBe('failed');
    expect((await restarted.progress(record.id, 'resumed')).state).toBe('running');
    await writeBuild(root, record.id);
    const done = await restarted.done(record.id, 'succeeded', 'finished after restart');
    expect(done).toMatchObject({ state: 'succeeded', summary: 'finished after restart' });
  });

  it('load on a project without agents/compiles is empty', async () => {
    const root = await tmp();
    const mgr = new CompileManager(root, new ProjectStore(root), new Git(root, { env }));
    await mgr.load();
    expect(mgr.list()).toEqual([]);
    expect(mgr.latestSucceeded()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Seeded compile folders (spec §5.6)
// ---------------------------------------------------------------------------

/** A gate the seed copy's `beforeEntry` hook waits on (hold a copy mid-way, then release it). */
function gate(match: (rel: string) => boolean = () => true) {
  let release!: () => void;
  const opened = new Promise<void>((r) => (release = r));
  const state = { entered: 0, open: false };
  return {
    state,
    hook: async (rel: string) => {
      if (!match(rel) || state.open) return;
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

/** Settled yet? (without awaiting it) */
function tracked<T>(p: Promise<T>): { done: boolean; value?: T } {
  const t: { done: boolean; value?: T } = { done: false };
  void p.then((v) => {
    t.done = true;
    t.value = v;
  });
  return t;
}

interface SeedSetup extends Setup {
  /** Advances by one minute per call (finishedAt order = call order). */
  tick: () => Date;
  succeed(graph: string, app?: Record<string, string>): Promise<string>;
}

async function seedSetup(seedCopy?: ConstructorParameters<typeof CompileManager>[3] extends infer O ? (O extends { seedCopy?: infer S } ? S : never) : never): Promise<SeedSetup> {
  const base = await setup();
  let minute = 0;
  const tick = () => new Date(2026, 8, 28, 19, minute++, 0);
  const mgr = new CompileManager(base.root, base.store, base.git, { clock: tick, seedCopy });
  await mgr.load();
  const events: CompileRecord[] = [];
  mgr.on('change', (r: CompileRecord) => events.push(r));
  const s: SeedSetup = {
    ...base,
    mgr,
    events,
    tick,
    async succeed(graph, app) {
      const r = await mgr.request(graph, tick());
      await r.ready;
      for (const [rel, content] of Object.entries(app ?? {})) await put(base.root, `${r.paths.app}/${rel}`, content);
      await writeBuild(base.root, r.record.id);
      await mgr.done(r.record.id, 'succeeded');
      return r.record.id;
    },
  };
  return s;
}

const APP = {
  'index.html': '<title>prev</title>',
  'package.json': '{"name":"app"}',
  'src/main.ts': 'import entry from "./graphs/main.ts";',
  'src/nodes/main/osc 1.ts': 'export default 1;',
  'src/nodes/ünï/ノード.ts': 'export default 2;',
  'node_modules/x/index.js': 'module.exports = 1;',
  'node_modules/.vite/deps/_metadata.json': '{}',
  'tsconfig.tsbuildinfo': '{}',
  'dist/index.html': 'stale',
  'npm-debug.log': 'log',
};

async function appFiles(root: string, app: string): Promise<string[]> {
  const abs = path.join(root, app);
  if (!fs.existsSync(abs)) return [];
  return (await fsp.readdir(abs, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((e) => path.relative(abs, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();
}

describe('seeded compile folders — seed choice (previous)', () => {
  it('prefers the latest succeeded compile of the same graph, else the latest succeeded of any graph', async () => {
    const s = await seedSetup();
    const main1 = await s.succeed('main', APP);
    const other1 = await s.succeed('other', { 'src/x.ts': 'other' });
    expect(s.mgr.previousFor('main')?.id).toBe(main1); // same graph beats the newer build of `other`
    expect(s.mgr.previousFor('other')?.id).toBe(other1);
    expect(s.mgr.previousFor('lib/voice')?.id).toBe(other1); // none of its own → the latest build of any graph
    const c = await s.mgr.request('main', s.tick());
    expect(c).toMatchObject({ previous: main1, seed: main1, preparing: true });
    const d = await s.mgr.request('lib/voice', s.tick());
    expect(d).toMatchObject({ previous: other1, seed: other1 });
    await Promise.all([c.ready, d.ready]);
  });

  it('"latest" is the compile that finished last (like /preview/latest/), not the newest request', async () => {
    const s = await seedSetup();
    const older = await s.mgr.request('main', s.tick());
    const newer = await s.mgr.request('main', s.tick());
    await Promise.all([older.ready, newer.ready]);
    await writeBuild(s.root, newer.record.id);
    await s.mgr.done(newer.record.id, 'succeeded');
    await put(s.root, `${older.paths.app}/src/marker.ts`, 'older');
    await writeBuild(s.root, older.record.id);
    await s.mgr.done(older.record.id, 'succeeded');
    const next = await s.mgr.request('main', s.tick());
    expect(next.previous).toBe(older.record.id);
    expect(next.previous).toBe(s.mgr.latestBuild()?.id);
    await next.ready;
    expect(await appFiles(s.root, next.paths.app)).toEqual(['src/marker.ts']);
  });

  it('failed, cancelled and running compiles are never the previous one', async () => {
    const s = await seedSetup();
    const ok = await s.succeed('main', APP);
    const failed = await s.mgr.request('main', s.tick());
    await failed.ready;
    await put(s.root, `${failed.paths.app}/broken.ts`, 'x');
    await s.mgr.done(failed.record.id, 'failed');
    const cancelled = await s.mgr.request('main', s.tick());
    await s.mgr.cancel(cancelled.record.id);
    const running = await s.mgr.request('main', s.tick());
    await running.ready;
    await s.mgr.start(running.record.id);
    const next = await s.mgr.request('main', s.tick());
    expect(next.previous).toBe(ok);
    await next.ready;
    expect(await appFiles(s.root, next.paths.app)).not.toContain('broken.ts');
  });

  it('no previous app folder (deleted by hand, or never written) → previous is still named, but nothing is seeded', async () => {
    const s = await seedSetup();
    const prev = await s.succeed('main'); // the agent wrote no app/
    const r = await s.mgr.request('main', s.tick());
    expect(r.previous).toBe(prev);
    expect(r.seed).toBeUndefined();
    expect(r.preparing).toBe(false);
    expect(r.record.preparingFrom).toBeUndefined();
    const prep = await r.ready;
    expect(prep).toMatchObject({ outcome: 'ready' });
    expect(prep.seededFrom).toBeUndefined();
    expect(fs.existsSync(path.join(s.root, r.paths.app))).toBe(false);
  });

  it('an app/ that is a symlink is not used as a seed (never followed)', async () => {
    const s = await seedSetup();
    const prev = await s.succeed('main');
    const elsewhere = await tmp('hlg-elsewhere-');
    await put(elsewhere, 'secret.ts', 'x');
    await fsp.symlink(elsewhere, path.join(s.root, compilePaths(prev).app), 'dir');
    const r = await s.mgr.request('main', s.tick());
    expect(r.seed).toBeUndefined();
    await r.ready;
    expect(fs.existsSync(path.join(s.root, r.paths.app))).toBe(false);
  });

  it('with no succeeded compile at all nothing is seeded', async () => {
    const s = await seedSetup();
    const r = await s.mgr.request('main', s.tick());
    expect(r).toMatchObject({ preparing: false });
    expect(r.previous).toBeUndefined();
    expect(await r.ready).toMatchObject({ outcome: 'ready' });
  });
});

describe('seeded compile folders — the copy', () => {
  it('copies the previous app (node_modules and caches, not dist/ or logs) and records seededFrom', async () => {
    const s = await seedSetup();
    const prev = await s.succeed('main', APP);
    const r = await s.mgr.request('main', s.tick());
    expect(r.record.preparingFrom).toBe(prev);
    const prep = await r.ready;
    expect(prep).toMatchObject({ outcome: 'ready', seededFrom: prev });
    expect(prep.record.seededFrom).toBe(prev);
    expect(prep.record.preparingFrom).toBeUndefined();
    expect(await appFiles(s.root, r.paths.app)).toEqual(
      ['index.html', 'node_modules/.vite/deps/_metadata.json', 'node_modules/x/index.js', 'package.json', 'src/main.ts', 'src/nodes/main/osc 1.ts', 'src/nodes/ünï/ノード.ts', 'tsconfig.tsbuildinfo'].sort(),
    );
    expect(s.mgr.get(r.record.id)).toMatchObject({ state: 'queued', seededFrom: prev });
    expect(s.mgr.get(r.record.id)?.preparingFrom).toBeUndefined();
    const onDisk = await readRecord(s.root, r.record.id);
    expect(onDisk.seededFrom).toBe(prev);
    expect(onDisk.preparingFrom).toBeUndefined();
    // the old compile is untouched and independent
    await fsp.writeFile(path.join(s.root, r.paths.app, 'src/main.ts'), 'changed');
    expect(await fsp.readFile(path.join(s.root, compilePaths(prev).app, 'src/main.ts'), 'utf8')).toBe(APP['src/main.ts']);
  });

  it('the compile is "preparing" until the copy ended: ready waits, start / progress / done are refused with a hint', async () => {
    const g = gate();
    const s = await seedSetup({ beforeEntry: g.hook });
    const prev = await s.succeed('main', APP); // (no seed: nothing succeeded before it)
    const r = await s.mgr.request('main', s.tick());
    const ready = tracked(r.ready);
    await until(() => g.state.entered > 0, 'the copy to start');
    expect(ready.done).toBe(false);
    expect(s.mgr.isPreparing(r.record.id)).toBe(true);
    expect(s.mgr.get(r.record.id)).toMatchObject({ state: 'queued', preparingFrom: prev });
    const err = await expectStoreError(s.mgr.start(r.record.id), 409);
    expect(err.message).toMatch(/still being prepared/);
    expect(err.hint).toContain(prev);
    expect(err.hint).toContain('wait');
    await expectStoreError(s.mgr.progress(r.record.id, 'x'), 409);
    await expectStoreError(s.mgr.done(r.record.id, 'failed'), 409);
    await expectStoreError(s.mgr.remove(r.record.id), 409);
    g.release();
    expect(await r.ready).toMatchObject({ outcome: 'ready', seededFrom: prev });
    expect(s.mgr.isPreparing(r.record.id)).toBe(false);
    expect((await s.mgr.start(r.record.id)).state).toBe('running');
  });

  it('cancel while preparing aborts the copy, removes the partial app/ and withdraws the compile', async () => {
    const g = gate((rel) => rel.startsWith('node_modules/many/'));
    const s = await seedSetup({ beforeEntry: g.hook, concurrency: 2 });
    const many: Record<string, string> = { ...APP };
    for (let i = 0; i < 100; i++) many[`node_modules/many/f${i}.js`] = `// ${i}`;
    await s.succeed('main', many);
    const r = await s.mgr.request('main', s.tick());
    await until(() => g.state.entered > 0, 'the copy to reach node_modules/many');
    const cancelling = s.mgr.cancel(r.record.id);
    g.release();
    expect(await cancelling).toBe(true);
    expect(fs.existsSync(path.join(s.root, r.paths.app))).toBe(false); // gone when cancel returns
    expect(await r.ready).toMatchObject({ outcome: 'withdrawn', reason: 'cancelled' });
    const rec = s.mgr.get(r.record.id)!;
    expect(rec.state).toBe('cancelled');
    expect(rec.preparingFrom).toBeUndefined();
    expect(rec.seededFrom).toBeUndefined();
    expect((await readRecord(s.root, r.record.id)).preparingFrom).toBeUndefined();
    expect(s.mgr.isPreparing(r.record.id)).toBe(false);
    // no late write re-creates it
    await new Promise((res) => setTimeout(res, 50));
    expect(fs.existsSync(path.join(s.root, r.paths.app))).toBe(false);
  });

  it('(M7) a copy that runs out of disk space (ENOSPC / EDQUOT) says the disk is full', async () => {
    for (const code of ['ENOSPC', 'EDQUOT']) {
      let n = 0;
      const s = await seedSetup({
        concurrency: 1,
        beforeEntry: () => {
          if (++n === 3) throw Object.assign(new Error(`${code}: no space left on device, copyfile`), { code });
        },
      });
      await s.succeed('main', APP);
      n = 0;
      const r = await s.mgr.request('main', s.tick());
      const prep = await r.ready;
      expect(prep.outcome).toBe('ready');
      expect(prep.seedError, code).toMatch(/^the disk is full/);
      expect(prep.seedError, code).toContain(code);
      expect(fs.existsSync(path.join(s.root, r.paths.app))).toBe(false);
    }
  });

  it('a failed copy removes the partial app/ and the compile goes on unseeded (seedError)', async () => {
    let n = 0;
    const s = await seedSetup({
      concurrency: 1,
      beforeEntry: () => {
        if (++n === 4) throw Object.assign(new Error('EIO: i/o error, copyfile'), { code: 'EIO' });
      },
    });
    const prev = await s.succeed('main', APP);
    n = 0;
    const r = await s.mgr.request('main', s.tick());
    const prep = await r.ready;
    expect(prep).toMatchObject({ outcome: 'ready', seedError: 'EIO: i/o error, copyfile' });
    expect(prep.seededFrom).toBeUndefined();
    expect(fs.existsSync(path.join(s.root, r.paths.app))).toBe(false);
    const rec = s.mgr.get(r.record.id)!;
    expect(rec).toMatchObject({ state: 'queued' });
    expect(rec.preparingFrom).toBeUndefined();
    expect(rec.seededFrom).toBeUndefined();
    expect(r.previous).toBe(prev);
  });

  it('events stay in request order: a compile behind a preparing one is ready only after it', async () => {
    let armed = false;
    const g = gate((rel) => armed && rel.startsWith('big/'));
    const s = await seedSetup({ beforeEntry: g.hook });
    await s.succeed('main', { ...APP, 'big/a.ts': 'a' });
    const other = await s.succeed('other', { 'src/o.ts': 'o' });
    await fsp.rm(path.join(s.root, compilePaths(other).app, 'big'), { recursive: true }); // (it was seeded from main)
    armed = true;
    const a = await s.mgr.request('main', s.tick()); // seeds from the main build (held at big/)
    await until(() => g.state.entered > 0, 'compile A to hold');
    const b = await s.mgr.request('other', s.tick()); // seeds from the other build (not held)
    expect(b.preparing).toBe(true);
    await until(() => !s.mgr.isPreparing(b.record.id), 'compile B to be copied');
    const order: string[] = [];
    void a.ready.then(() => order.push('a'));
    const bReady = tracked(b.ready.then((p) => (order.push('b'), p)));
    await new Promise((res) => setTimeout(res, 30));
    expect(bReady.done).toBe(false);
    g.release();
    await Promise.all([a.ready, b.ready]);
    await until(() => order.length === 2, 'both');
    expect(order).toEqual(['a', 'b']);
  });

  it('close() (server shutdown) stops a running copy; the next start marks it interrupted and removes the partial app/', async () => {
    const g = gate((rel) => rel.startsWith('node_modules/'));
    const s = await seedSetup({ beforeEntry: g.hook });
    const prev = await s.succeed('main', APP);
    const r = await s.mgr.request('main', s.tick());
    await until(() => g.state.entered > 0, 'the copy to hold');
    const closing = s.mgr.close();
    g.release();
    const started = Date.now();
    await closing;
    expect(Date.now() - started).toBeLessThan(3000);
    expect(await r.ready).toMatchObject({ outcome: 'withdrawn', reason: 'shutdown' });
    // left as it was for the next start: queued + preparingFrom, partial app on disk
    expect(await readRecord(s.root, r.record.id)).toMatchObject({ state: 'queued', preparingFrom: prev });
    expect(fs.existsSync(path.join(s.root, r.paths.app))).toBe(true);
    // a request after close() is not seeded
    const late = await s.mgr.request('main', s.tick());
    expect(late.seed).toBeUndefined();

    const restarted = new CompileManager(s.root, s.store, s.git, { clock: () => new Date(2026, 8, 28, 21, 0, 0) });
    await restarted.load();
    const rec = restarted.get(r.record.id)!;
    expect(rec).toMatchObject({ state: 'failed', summary: INTERRUPTED_SUMMARY });
    expect(rec.preparingFrom).toBeUndefined();
    expect(fs.existsSync(path.join(s.root, r.paths.app))).toBe(false);
    expect((await readRecord(s.root, r.record.id)).preparingFrom).toBeUndefined();
    // the seed itself is untouched
    expect(await appFiles(s.root, compilePaths(prev).app)).toContain('node_modules/x/index.js');
  });
});

describe('remove (delete a compile)', () => {
  it('deletes a finished compile: its folder, its build and its record; emits removed; stays gone after a restart', async () => {
    const s = await seedSetup();
    const old = await s.succeed('main', APP);
    const latest = await s.succeed('main');
    const removedIds: string[] = [];
    s.mgr.on('removed', (id: string) => removedIds.push(id));
    const res = await s.mgr.remove(old);
    expect(res.removed).toEqual([compilePaths(old).root, compilePaths(old).build]);
    expect(removedIds).toEqual([old]);
    expect(s.mgr.get(old)).toBeUndefined();
    expect(s.mgr.list().map((r) => r.id)).toEqual([latest]);
    expect(fs.existsSync(path.join(s.root, compilePaths(old).root))).toBe(false);
    expect(fs.existsSync(path.join(s.root, compilePaths(old).build))).toBe(false);
    // no trash left behind
    const leftovers = [...(await fsp.readdir(path.join(s.root, 'agents/compiles'))), ...(await fsp.readdir(path.join(s.root, 'agents/compiles/build')))];
    expect(leftovers.filter((n) => n.startsWith('.deleted-'))).toEqual([]);
    const restarted = new CompileManager(s.root, s.store, s.git);
    await restarted.load();
    expect(restarted.get(old)).toBeUndefined();
    await expectStoreError(s.mgr.remove(old), 404);
  });

  it('failed, cancelled and interrupted compiles can be deleted (a compile without a build too)', async () => {
    const s = await seedSetup();
    await s.succeed('main');
    const failed = await s.mgr.request('main', s.tick());
    await failed.ready;
    await s.mgr.done(failed.record.id, 'failed');
    const cancelled = await s.mgr.request('main', s.tick());
    await s.mgr.cancel(cancelled.record.id);
    const interrupted = await s.mgr.request('main', s.tick());
    await interrupted.ready;
    await s.mgr.start(interrupted.record.id);
    const restarted = new CompileManager(s.root, s.store, s.git);
    await restarted.load();
    for (const id of [failed.record.id, cancelled.record.id, interrupted.record.id]) {
      expect((await restarted.remove(id)).removed).toEqual([compilePaths(id).root]);
      expect(fs.existsSync(path.join(s.root, compilePaths(id).root))).toBe(false);
    }
  });

  it('refuses (409) queued, running, preparing and finishing compiles, the latest build and a seed being copied', async () => {
    const g = gate();
    const s = await seedSetup({ beforeEntry: g.hook });
    g.release();
    const seedId = await s.succeed('main', APP);
    const latestErr = await expectStoreError(s.mgr.remove(seedId), 409);
    expect(latestErr.message).toMatch(/latest build/);
    expect(latestErr.hint).toMatch(/Compile again/);
    const newer = await s.succeed('other');
    // seedId is no longer the latest build, but a new compile of main copies it:
    const g2 = gate();
    const s2mgr = new CompileManager(s.root, s.store, s.git, { clock: s.tick, seedCopy: { beforeEntry: g2.hook } });
    await s2mgr.load();
    const seeding = await s2mgr.request('main', s.tick());
    await until(() => g2.state.entered > 0, 'the copy to hold');
    const inUse = await expectStoreError(s2mgr.remove(seedId), 409);
    expect(inUse.message).toContain(`copied into compile ${seeding.record.id}`);
    const prepErr = await expectStoreError(s2mgr.remove(seeding.record.id), 409);
    expect(prepErr.message).toMatch(/being prepared/);
    expect(prepErr.hint).toMatch(/Cancel it first/);
    g2.release();
    await seeding.ready;
    await expectStoreError(s2mgr.remove(seeding.record.id), 409); // queued
    await s2mgr.start(seeding.record.id);
    expect((await expectStoreError(s2mgr.remove(seeding.record.id), 409)).message).toMatch(/still running/);
    // copied, but its agent still compares against it (the previous compile of an active compile)
    expect((await expectStoreError(s2mgr.remove(seedId), 409)).message).toContain(`previous compile of compile ${seeding.record.id}`);
    await s2mgr.done(seeding.record.id, 'failed');
    expect((await s2mgr.remove(seedId)).removed.length).toBe(2); // now fine
    expect(s2mgr.latestBuild()?.id).toBe(newer);
    await expectStoreError(s2mgr.remove('not-an-id'), 404);
    await expectStoreError(s2mgr.remove('../x'), 404);
  });

  it('two concurrent deletes of one compile: exactly one wins, the other gets 409 or 404', async () => {
    const s = await seedSetup();
    const old = await s.succeed('main', APP);
    await s.succeed('main');
    const results = await Promise.allSettled([s.mgr.remove(old), s.mgr.remove(old)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect([404, 409]).toContain((rejected.reason as StoreError).status);
  });

  it('load() cleans up the folders of a deletion interrupted by a crash', async () => {
    const s = await seedSetup();
    await put(s.root, 'agents/compiles/.deleted-20260101-000000-1-ab/app/x.ts', 'x');
    await put(s.root, 'agents/compiles/build/.deleted-20260101-000000-1-ab/index.html', 'x');
    const restarted = new CompileManager(s.root, s.store, s.git);
    await restarted.load();
    expect(fs.existsSync(path.join(s.root, 'agents/compiles/.deleted-20260101-000000-1-ab'))).toBe(false);
    expect(fs.existsSync(path.join(s.root, 'agents/compiles/build/.deleted-20260101-000000-1-ab'))).toBe(false);
  });
});

describe('seeded compile folders — races and guards (review)', () => {
  /** Hold `git.head()` (awaited by request() between choosing the seed and starting the copy). */
  function holdHead(s: Setup) {
    const g = gate();
    const real = s.git.head.bind(s.git);
    const spy = vi.spyOn(s.git, 'head').mockImplementation(async () => {
      await g.hook('head');
      return real();
    });
    return { ...g, restore: () => spy.mockRestore() };
  }

  it('a seed chosen by a request cannot be deleted before its copy started (the window between choice and copy)', async () => {
    const s = await seedSetup();
    const main1 = await s.succeed('main', APP);
    await s.succeed('other'); // main1 is no longer the latest build
    const held = holdHead(s);
    let r: Awaited<ReturnType<typeof s.mgr.request>>;
    try {
      const pending = s.mgr.request('main', s.tick());
      await until(() => held.state.entered > 0, 'the request to hold between seed choice and copy');
      const removing = s.mgr.remove(main1);
      held.release();
      const err = await expectStoreError(removing, 409);
      expect(err.message).toContain('copied into');
      r = await pending;
    } finally {
      held.release();
      held.restore();
    }
    expect(r.seed).toBe(main1);
    const prep = await r.ready;
    expect(prep.seedError).toBeUndefined();
    expect(prep.seededFrom).toBe(main1);
    expect(await appFiles(s.root, r.paths.app)).toContain('node_modules/x/index.js');
  });

  it('a compile that is being deleted is never chosen as previous / seed', async () => {
    const s = await seedSetup();
    const main1 = await s.succeed('main', APP);
    const other1 = await s.succeed('other', { 'src/o.ts': 'o' });
    const removing = s.mgr.remove(main1); // (its record is still listed until the folders were moved aside)
    const r = await s.mgr.request('main', s.tick());
    await removing;
    expect(r.previous).toBe(other1);
    const prep = await r.ready;
    expect(prep.seedError).toBeUndefined();
    expect(prep.seededFrom).toBe(other1);
  });

  it('a request that reaches the copy after close() (server shutdown) copies nothing and is withdrawn', async () => {
    const s = await seedSetup();
    const main1 = await s.succeed('main', APP);
    const held = holdHead(s);
    let r: Awaited<ReturnType<typeof s.mgr.request>>;
    try {
      const pending = s.mgr.request('main', s.tick());
      await until(() => held.state.entered > 0, 'the request to hold before the copy');
      await s.mgr.close();
      held.release();
      r = await pending;
    } finally {
      held.release();
      held.restore();
    }
    expect(r.seed).toBe(main1);
    expect(await r.ready).toMatchObject({ outcome: 'withdrawn', reason: 'shutdown' });
    expect(fs.existsSync(path.join(s.root, r.paths.app))).toBe(false); // no copy ran after close()
    expect(s.mgr.isPreparing(r.record.id)).toBe(false);
  });

  it('while a compile is being deleted the agent cannot start, progress or finish it (an interrupted compile)', async () => {
    const s = await seedSetup();
    await s.succeed('main');
    const x = await s.mgr.request('main', s.tick());
    await x.ready;
    await s.mgr.start(x.record.id);
    const restarted = new CompileManager(s.root, s.store, s.git, { clock: s.tick });
    await restarted.load();
    expect(restarted.get(x.record.id)).toMatchObject({ state: 'failed', summary: INTERRUPTED_SUMMARY });
    const g = gate((p) => p === path.join(s.root, compilePaths(x.record.id).build));
    const realRename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
      await g.hook(String(args[0]));
      return realRename(...args);
    });
    try {
      const removing = restarted.remove(x.record.id);
      await until(() => g.state.entered > 0, 'the delete to hold at its first rename');
      expect((await expectStoreError(restarted.start(x.record.id), 409)).message).toMatch(/being deleted/);
      await expectStoreError(restarted.progress(x.record.id, 'x'), 409);
      await expectStoreError(restarted.done(x.record.id, 'failed'), 409);
      expect(await restarted.cancel(x.record.id)).toBe(false);
      g.release();
      await removing;
    } finally {
      g.release();
      spy.mockRestore();
    }
    expect(restarted.get(x.record.id)).toBeUndefined();
    expect(fs.existsSync(path.join(s.root, compilePaths(x.record.id).root))).toBe(false);
  });

  it('the previous compile of an active compile cannot be deleted (its agent diffs against it)', async () => {
    const s = await seedSetup();
    const main1 = await s.succeed('main', APP);
    const bare = await s.succeed('lib/voice');
    await fsp.rm(path.join(s.root, compilePaths(bare).app), { recursive: true }); // no app/: a later compile of lib/voice is not seeded
    await s.succeed('other');
    const seeded = await s.mgr.request('main', s.tick());
    await seeded.ready;
    const unseeded = await s.mgr.request('lib/voice', s.tick());
    await unseeded.ready;
    expect(unseeded).toMatchObject({ previous: bare });
    expect(unseeded.seed).toBeUndefined();
    const e1 = await expectStoreError(s.mgr.remove(main1), 409);
    expect(e1.message).toContain(seeded.record.id);
    expect(e1.hint).toBeTruthy();
    const e2 = await expectStoreError(s.mgr.remove(bare), 409);
    expect(e2.message).toContain(unseeded.record.id);
    await s.mgr.start(seeded.record.id);
    await expectStoreError(s.mgr.remove(main1), 409);
    await s.mgr.done(seeded.record.id, 'failed');
    await s.mgr.cancel(unseeded.record.id);
    expect((await s.mgr.remove(main1)).removed).toContain(compilePaths(main1).root);
    expect((await s.mgr.remove(bare)).removed).toContain(compilePaths(bare).root);
  });

  it('deleting a compile never follows symlinks out of its folders (Windows: junctions, which need no privilege)', async () => {
    const s = await seedSetup();
    const outside = await tmp('hlg-outside-');
    await put(outside, 'precious.txt', 'keep me');
    const old = await s.succeed('main', APP);
    await s.succeed('main');
    const type = WIN ? 'junction' : 'dir';
    await fsp.symlink(outside, path.join(s.root, compilePaths(old).app, 'escape'), type);
    await fsp.symlink(s.root, path.join(s.root, compilePaths(old).app, 'project'), type);
    await fsp.symlink(outside, path.join(s.root, compilePaths(old).build, 'escape'), type);
    await s.mgr.remove(old);
    expect(await fsp.readFile(path.join(outside, 'precious.txt'), 'utf8')).toBe('keep me');
    expect(fs.existsSync(path.join(s.root, 'graphs/main.yml'))).toBe(true);
    expect(fs.existsSync(path.join(s.root, compilePaths(old).root))).toBe(false);
  });

  // (root removes read-only folders anyway: nothing to lock with chmod there)
  it.skipIf(!WIN && process.getuid?.() === 0)('a leftover that cannot be removed (trash, partial app) never stops load() — the server still starts', async () => {
    const s = await seedSetup();
    const ok = await s.succeed('main', APP);
    const g = gate((rel) => rel.startsWith('node_modules/'));
    const mgr = new CompileManager(s.root, s.store, s.git, { clock: s.tick, seedCopy: { beforeEntry: g.hook } });
    await mgr.load();
    const r = await mgr.request('main', s.tick());
    await until(() => g.state.entered > 0, 'the copy to hold');
    const closing = mgr.close();
    g.release();
    await closing;
    // both leftovers hold a folder whose entries cannot be removed (see lockFolder)
    const locked = [path.join(s.root, r.paths.app, 'src', 'locked'), path.join(s.root, 'agents/compiles/.deleted-20260101-000000-1-ab/locked')];
    const locks: Array<{ release: () => Promise<void> }> = [];
    for (const dir of locked) {
      await put(dir, 'f.txt', 'x');
      locks.push(await lockFolder(dir));
    }
    try {
      const restarted = new CompileManager(s.root, s.store, s.git, { clock: s.tick });
      await restarted.load();
      expect(restarted.get(ok)?.state).toBe('succeeded');
      expect(restarted.get(r.record.id)).toMatchObject({ state: 'failed', summary: INTERRUPTED_SUMMARY });
      expect(restarted.get(r.record.id)?.preparingFrom).toBeUndefined();
    } finally {
      for (const l of locks) await l.release();
    }
  }, 30_000);

  it.runIf(WIN)('Windows: a compile folder a program works in (its current folder) cannot be moved aside: 409 with a hint, nothing removed; deleting works once the program is gone', async () => {
    const s = await seedSetup();
    const old = await s.succeed('main', APP);
    await s.succeed('main');
    const locked = path.join(s.root, compilePaths(old).app, 'locked');
    await put(locked, 'f.txt', 'x');
    const lock = await lockFolder(locked);
    try {
      const err = await expectStoreError(s.mgr.remove(old), 409);
      expect(err.message).toMatch(/could not be deleted/);
      expect(err.hint).toMatch(/close it and try again/);
      expect(s.mgr.get(old)?.state).toBe('succeeded');
      expect(fs.existsSync(path.join(s.root, compilePaths(old).build, 'index.html'))).toBe(true); // moved back
      expect(fs.existsSync(path.join(locked, 'f.txt'))).toBe(true);
    } finally {
      await lock.release();
    }
    expect((await s.mgr.remove(old)).removed).toContain(compilePaths(old).root);
    expect(fs.existsSync(path.join(s.root, compilePaths(old).root))).toBe(false);
  }, 30_000);

  // (POSIX: a folder can be renamed while its entries cannot be removed; on Windows see the test above)
  it.runIf(!WIN && process.getuid?.() !== 0)('POSIX: a compile whose folder cannot be fully removed is still deleted (the rest goes at the next start)', async () => {
    const s = await seedSetup();
    const old = await s.succeed('main', APP);
    await s.succeed('main');
    const locked = path.join(s.root, compilePaths(old).app, 'locked');
    await put(locked, 'f.txt', 'x');
    await fsp.chmod(locked, 0o500);
    let trash: string | undefined;
    try {
      const res = await s.mgr.remove(old);
      expect(res.removed).toContain(compilePaths(old).root);
      expect(s.mgr.get(old)).toBeUndefined();
      expect(fs.existsSync(path.join(s.root, compilePaths(old).root))).toBe(false);
      trash = (await fsp.readdir(path.join(s.root, 'agents/compiles'))).find((n) => n.startsWith('.deleted-'));
      expect(trash).toBeDefined(); // (what could not be removed yet)
    } finally {
      const dirs = trash ? [path.join(s.root, 'agents/compiles', trash, 'app', 'locked')] : [locked];
      for (const d of dirs) await fsp.chmod(d, 0o700).catch(() => undefined);
    }
    const restarted = new CompileManager(s.root, s.store, s.git);
    await restarted.load();
    expect((await fsp.readdir(path.join(s.root, 'agents/compiles'))).filter((n) => n.startsWith('.deleted-'))).toEqual([]);
  });

  it('a full disk (ENOSPC from copyFile) mid-copy: seedError, partial app/ removed, the seed untouched', async () => {
    const s = await seedSetup();
    const prev = await s.succeed('main', APP);
    const before = await appFiles(s.root, compilePaths(prev).app);
    const real = fsp.copyFile.bind(fsp);
    let n = 0;
    const spy = vi.spyOn(fsp, 'copyFile').mockImplementation(async (...args: Parameters<typeof fsp.copyFile>) => {
      if (String(args[1]).includes(`${path.sep}app${path.sep}`) && ++n === 3) throw Object.assign(new Error(`ENOSPC: no space left on device, copyfile '${String(args[0])}'`), { code: 'ENOSPC' });
      return real(...args);
    });
    try {
      const r = await s.mgr.request('main', s.tick());
      const prep = await r.ready;
      expect(prep.seedError).toMatch(/ENOSPC/);
      expect(prep.seededFrom).toBeUndefined();
      expect(fs.existsSync(path.join(s.root, r.paths.app))).toBe(false);
      expect(s.mgr.get(r.record.id)).toMatchObject({ state: 'queued' });
    } finally {
      spy.mockRestore();
    }
    expect(await appFiles(s.root, compilePaths(prev).app)).toEqual(before);
  });
});

describe('snapshot of attachments (M3, spec §12 / §5.6)', () => {
  const sha256 = async (b: Buffer) => (await import('node:crypto')).createHash('sha256').update(b).digest('hex');
  async function asset(root: string, name: string, data: Buffer, mtime?: Date): Promise<string> {
    const file = `assets/${(await sha256(data)).slice(0, 16)}-${name}`;
    await fsp.mkdir(path.join(root, 'assets'), { recursive: true });
    await fsp.writeFile(path.join(root, file), data);
    if (mtime) await fsp.utimes(path.join(root, file), mtime, mtime);
    return file;
  }
  const png = (w: number, h: number) => {
    const b = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
    b.writeUInt32BE(13, 8);
    b.write('IHDR', 12, 'latin1');
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return b;
  };
  function attach(g: GraphDoc, nodeId: string, file: string, name: string, role: 'reference' | 'embed' = 'reference'): GraphDoc {
    return { ...g, nodes: g.nodes.map((n) => (n.id === nodeId ? { ...n, attachments: [...(n.attachments ?? []), { file, name, role }] } : n)) };
  }

  it("copies exactly the assets referenced by the compiled graph's closure into input/assets/ (mtime kept)", async () => {
    const s = await setup();
    const past = new Date(2026, 0, 2, 3, 4, 5);
    const a = await asset(s.root, 'layout.png', png(10, 20), past);
    const b = await asset(s.root, 'voice.wav', Buffer.from('RIFF....WAVE'));
    const c = await asset(s.root, 'other.csv', Buffer.from('x,y\n'));
    const unused = await asset(s.root, 'unused.txt', Buffer.from('nobody'));
    await put(s.root, 'graphs/main.yml', serializeGraphYaml(attach(MAIN, 'app', a, 'layout')));
    await put(s.root, 'graphs/lib/voice.yml', serializeGraphYaml(attach(VOICE, 'q', b, 'sample', 'embed')));
    await put(s.root, 'graphs/other.yml', serializeGraphYaml(attach(OTHER, 'z', c, 'data')));
    const { record, paths, diagnostics } = await s.mgr.request('main', T0);
    const inputAssets = path.join(s.root, paths.input, 'assets');
    expect(fs.readdirSync(inputAssets).sort()).toEqual([path.basename(a), path.basename(b)].sort());
    expect(fs.readFileSync(path.join(s.root, paths.input, a))).toEqual(png(10, 20));
    expect(Math.round(fs.statSync(path.join(s.root, paths.input, a)).mtimeMs)).toBe(past.getTime());
    expect(fs.existsSync(path.join(s.root, paths.input, unused))).toBe(false);
    expect(diagnostics.filter((d) => d.code === 'missing-attachment')).toEqual([]);
    expect((await s.mgr.request('main', T0)).attachments).toEqual({ reference: 1, embed: 1 }); // main + lib/voice, not other
    // the snapshot context knows the facts (GET /api/resolved?compile=)
    const ctx = await s.mgr.snapshotContext(record.id);
    expect(Object.keys(ctx.assets ?? {}).sort()).toEqual([a, b].sort());
    expect(ctx.assets?.[a]).toMatchObject({ mime: 'image/png', width: 10, height: 20 });
  });

  it('a referenced file missing from assets/ → missing-attachment in the compile diagnostics (the compile still starts)', async () => {
    const s = await setup();
    const ghost = 'assets/0123456789abcdef-ghost.png';
    await put(s.root, 'graphs/main.yml', serializeGraphYaml(attach(MAIN, 'app', ghost, 'ghost')));
    const { record, diagnostics, paths } = await s.mgr.request('main', T0);
    expect(record.state).toBe('queued');
    const missing = diagnostics.filter((d) => d.code === 'missing-attachment');
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ severity: 'error', graph: 'main', node: 'app', file: ghost });
    expect(fs.existsSync(path.join(s.root, paths.input, ghost))).toBe(false);
  });

  it('a symlink (or folder) posing as an asset is never followed into the snapshot', async () => {
    const s = await setup();
    const secret = path.join(await tmp('hlg-secret-'), 'secret.txt');
    fs.writeFileSync(secret, 'top secret');
    fs.mkdirSync(path.join(s.root, 'assets'), { recursive: true });
    const link = 'assets/0123456789abcdef-link.txt';
    fs.symlinkSync(secret, path.join(s.root, link));
    const dir = 'assets/0123456789abcdee-dir.png';
    fs.mkdirSync(path.join(s.root, dir));
    await put(s.root, 'graphs/main.yml', serializeGraphYaml(attach(attach(MAIN, 'app', link, 'link'), 'app', dir, 'dir')));
    const { paths, diagnostics } = await s.mgr.request('main', T0);
    expect(fs.existsSync(path.join(s.root, paths.input, 'assets')) ? fs.readdirSync(path.join(s.root, paths.input, 'assets')) : []).toEqual([]);
    expect(diagnostics.filter((d) => d.code === 'missing-attachment').map((d) => d.file).sort()).toEqual([dir, link].sort());
  });

  it('invalid attachment paths (traversal) are never copied', async () => {
    const s = await setup();
    await put(s.root, 'graphs/main.yml', serializeGraphYaml(attach(attach(MAIN, 'app', '../.hlg', 'x'), 'app', 'assets/../graphs/main.yml', 'y')));
    const { paths, diagnostics } = await s.mgr.request('main', T0);
    expect(fs.existsSync(path.join(s.root, paths.input, 'assets'))).toBe(false);
    expect(diagnostics.filter((d) => d.code === 'invalid-attachment-path')).toHaveLength(2);
  });

  it('a project without attachments gets no input/assets folder', async () => {
    const s = await setup();
    const { paths, attachments } = await s.mgr.request('main', T0);
    expect(fs.existsSync(path.join(s.root, paths.input, 'assets'))).toBe(false);
    expect(attachments).toEqual({ reference: 0, embed: 0 });
  });

  it('the same file referenced many times is copied once; subgraph cycles terminate', async () => {
    const s = await setup();
    const a = await asset(s.root, 'a.png', png(1, 1));
    const loopA: GraphDoc = { description: 'a', nodes: [{ id: 's', type: 'subgraph', graph: 'loop/b', action: '', inputs: [], outputs: [], attachments: [{ file: a, name: 'one', role: 'reference' }] }] };
    const loopB: GraphDoc = { description: 'b', nodes: [{ id: 's', type: 'subgraph', graph: 'loop/a', action: '', inputs: [], outputs: [], attachments: [{ file: a, name: 'two', role: 'reference' }] }] };
    await put(s.root, 'graphs/loop/a.yml', serializeGraphYaml(loopA));
    await put(s.root, 'graphs/loop/b.yml', serializeGraphYaml(loopB));
    const { paths } = await s.mgr.request('loop/a', T0);
    expect(fs.readdirSync(path.join(s.root, paths.input, 'assets'))).toEqual([path.basename(a)]);
  });
});

describe('snapshot of attachments: facts cache', () => {
  it('the snapshot copy hits the facts cache of the original (no second read of big files)', async () => {
    const s = await setup();
    const data = Buffer.alloc(200_000, 3);
    const hash = (await import('node:crypto')).createHash('sha256').update(data).digest('hex');
    const file = `assets/${hash.slice(0, 16)}-big.bin`;
    await put(s.root, file, '');
    await fsp.writeFile(path.join(s.root, file), data);
    await put(s.root, 'graphs/main.yml', serializeGraphYaml({ ...MAIN, nodes: MAIN.nodes.map((n) => (n.id === 'app' ? { ...n, attachments: [{ file, name: 'big', role: 'embed' as const }] } : n)) }));
    await s.store.assets.list(); // facts of the original are cached
    const { factsReadCount } = await import('./assets');
    const before = factsReadCount();
    const { record } = await s.mgr.request('main', T0);
    const ctx = await s.mgr.snapshotContext(record.id);
    expect(ctx.assets?.[file]?.sha256).toBe(hash);
    expect(factsReadCount() - before).toBe(0);
  });
});

describe('(plugins) the build scan: loads from another site (spec §5 compile/done, Appendix A.3 external-load)', () => {
  const addresses = (found: { address: string }[]) => found.map((f) => f.address);

  describe('externalLoadsInHtml', () => {
    it('finds a script src, a stylesheet / font / other <link href> with an http:, https: or // address — one each, with its line', () => {
      const html = [
        '<!doctype html>',
        '<html><head>',
        '<script src="https://cdn.jsdelivr.net/npm/three@0.186.1/build/three.module.js" type="module"></script>',
        '<script src="//unpkg.com/p5"></script>',
        '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter&amp;display=swap">',
        '<link rel="preload" as="font" href="https://fonts.gstatic.com/s/inter.woff2" crossorigin>',
        '<link rel="icon" href="http://example.com/favicon.ico">',
        '<LINK REL=STYLESHEET HREF=HTTPS://cdn.example.com/x.css>',
        '<script src=\'  https://cdn.example.com/spaced.js  \'></script>',
        '</head><body></body></html>',
      ].join('\n');
      const found = externalLoadsInHtml(html);
      expect(found).toEqual([
        { address: 'https://cdn.jsdelivr.net/npm/three@0.186.1/build/three.module.js', kind: 'script', line: 3 },
        { address: '//unpkg.com/p5', kind: 'script', line: 4 },
        { address: 'https://fonts.googleapis.com/css2?family=Inter&display=swap', kind: 'stylesheet', line: 5 },
        { address: 'https://fonts.gstatic.com/s/inter.woff2', kind: 'font', line: 6 },
        { address: 'http://example.com/favicon.ico', kind: 'link', line: 7 },
        { address: 'HTTPS://cdn.example.com/x.css', kind: 'stylesheet', line: 8 },
        { address: 'https://cdn.example.com/spaced.js', kind: 'script', line: 9 },
      ]);
    });

    it('CSS inside index.html: a <style> element\'s @import / url(), a style attribute\'s url()', () => {
      const html = '<style>\n@import url("https://fonts.googleapis.com/css2?family=Inter");\nbody { background: url(./bg.png) }\n</style>\n<div style="background-image: url(\'https://x.example/bg.png\')"></div>';
      expect(externalLoadsInHtml(html)).toEqual([
        { address: 'https://fonts.googleapis.com/css2?family=Inter', kind: 'import', line: 2 },
        { address: 'https://x.example/bg.png', kind: 'url', line: 5 },
      ]);
    });

    it('none for: rel="canonical", og: / twitter: meta tags, <a href>, images and media, relative and data: addresses, comments, text inside an inline script', () => {
      const html = [
        '<link rel="canonical" href="https://my.site/app">',
        '<meta property="og:image" content="https://my.site/og.png">',
        '<meta name="twitter:image" content="https://my.site/tw.png">',
        '<a href="https://example.com">a link</a>',
        '<img src="https://images.example.com/a.png"><video src="https://v.example/a.mp4"></video><audio src="//a.example/a.mp3"></audio>',
        '<script type="module" crossorigin src="/assets/index-abc.js"></script>',
        '<link rel="stylesheet" crossorigin href="./assets/index-abc.css">',
        '<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27/%3E">',
        '<!-- <script src="https://cdn.example.com/commented.js"></script> -->',
        '<script>const tag = \'<script src="https://cdn.example.com/in-a-string.js"></scr\' + \'ipt>\'; const l = "<link href=\'https://x\'>";</script>',
        '<textarea><script src="https://cdn.example.com/text.js"></script></textarea>',
        '<p>https://example.com in the text</p>',
      ].join('\n');
      expect(externalLoadsInHtml(html)).toEqual([]);
    });

    it('backslashes count as slashes (a browser loads \\\\cdn.example.com/x.js from another site); entities are decoded', () => {
      expect(addresses(externalLoadsInHtml('<script src="\\\\cdn.example.com/x.js"></script><script src="/\\evil.example/y.js"></script><script src="https&#58;//e.example/z.js"></script><script src="&#104;ttps://e.example/w.js"></script><script src="&#46;/local.js"></script>'))).toEqual([
        '\\\\cdn.example.com/x.js',
        '/\\evil.example/y.js',
        'https://e.example/z.js',
        'https://e.example/w.js',
      ]);
    });

    it('malformed or cut-off markup: no throw, what is complete is found', () => {
      for (const html of ['', '<', '<script', '<script src="https://a.example/x.js"', '<!--', '<style>@import "https://b.example/c.css"', '<link href=', '<<<>>>', '<script src="https://c.example/x.js">never closed']) {
        expect(() => externalLoadsInHtml(html), html).not.toThrow();
      }
      expect(addresses(externalLoadsInHtml('<style>@import "https://b.example/c.css"'))).toEqual(['https://b.example/c.css']);
      expect(addresses(externalLoadsInHtml('<script src="https://c.example/x.js">never closed'))).toEqual(['https://c.example/x.js']);
    });
  });

  describe('externalLoadsInCss', () => {
    it('@import url(…), @import "…", url(…) quoted or not, any letter case — with lines', () => {
      const css = [
        '@import url("https://fonts.googleapis.com/css2?family=Inter");',
        "@import 'https://cdn.example.com/reset.css' screen;",
        '@font-face { font-family: X; src: url(https://fonts.gstatic.com/x.woff2) format("woff2"); }',
        ".a { background: URL( '//img.example.com/a.png' ) }",
        '@IMPORT "http://cdn.example.com/b.css";',
      ].join('\n');
      expect(externalLoadsInCss(css)).toEqual([
        { address: 'https://fonts.googleapis.com/css2?family=Inter', kind: 'import', line: 1 },
        { address: 'https://cdn.example.com/reset.css', kind: 'import', line: 2 },
        { address: 'https://fonts.gstatic.com/x.woff2', kind: 'url', line: 3 },
        { address: '//img.example.com/a.png', kind: 'url', line: 4 },
        { address: 'http://cdn.example.com/b.css', kind: 'import', line: 5 },
      ]);
    });

    it('none for: relative and data: addresses (an SVG namespace inside one), strings, comments, other functions', () => {
      const css = [
        '.a { background: url(./a.png) } .b { background: url("/assets/b.png") }',
        '.c { background: url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\'%3E%3C/svg%3E") }',
        '.d { background: url(data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"></svg>) }',
        '.e::after { content: "url(https://cdn.example.com/in-a-string.png)" }',
        '/* @import url("https://cdn.example.com/commented.css"); */',
        '.f { mask: myurl(https://x.example/a.svg) }',
      ].join('\n');
      expect(externalLoadsInCss(css)).toEqual([]);
    });

    it('cut-off CSS: no throw', () => {
      for (const css of ['url(', '@import', '@import "https://a.example/x.css', '/*', '"', "url('https://b.example/y.png"]) expect(() => externalLoadsInCss(css), css).not.toThrow();
    });
  });

  describe('more loads, and what loads nothing (review)', () => {
    it('an import map: every address of "imports" and "scopes" (not the scope keys)', () => {
      const html = '<script type="importmap">\n{ "imports": { "three": "https://unpkg.com/three@0.186.1/build/three.module.js", "local": "/assets/x.js" },\n  "scopes": { "https://other.example/": { "p5": "https://cdn.jsdelivr.net/npm/p5" } } }\n</script>';
      expect(externalLoadsInHtml(html)).toEqual([
        { address: 'https://unpkg.com/three@0.186.1/build/three.module.js', kind: 'importmap', line: 2 },
        { address: 'https://cdn.jsdelivr.net/npm/p5', kind: 'importmap', line: 3 },
      ]);
      // not JSON: the quoted addresses still count
      expect(externalLoadsInHtml('<script type="importmap">{ imports: { "x": "https://unpkg.com/x" }</script>').map((l) => l.address)).toEqual(['https://unpkg.com/x']);
    });

    it('an inline script: import "…", import x from "…", export … from "…", import("…") — not in a comment, not a relative one', () => {
      const html = [
        '<script type="module">',
        'import "https://cdn.example.com/side-effect.js";',
        "import * as THREE from 'https://unpkg.com/three';",
        'import { a, b } from "//cdn.example.com/ab.js"; export { c } from "https://cdn.example.com/c.js";',
        'const m = await import( `https://cdn.example.com/lazy.js` );',
        'import local from "./local.js"; // import x from "https://cdn.example.com/commented.js"',
        '/* import y from "https://cdn.example.com/block-comment.js" */ const url = "https://api.example.com/data";',
        '</script>',
        '<script>import("https://cdn.example.com/classic-dynamic.js")</script>',
        '<script type="application/json">{"u": "import(\'https://json.example/x\')"}</script>',
      ].join('\n');
      expect(externalLoadsInHtml(html)).toEqual([
        { address: 'https://cdn.example.com/side-effect.js', kind: 'module', line: 2 },
        { address: 'https://unpkg.com/three', kind: 'module', line: 3 },
        { address: '//cdn.example.com/ab.js', kind: 'module', line: 4 },
        { address: 'https://cdn.example.com/c.js', kind: 'module', line: 4 },
        { address: 'https://cdn.example.com/lazy.js', kind: 'module', line: 5 },
        { address: 'https://cdn.example.com/classic-dynamic.js', kind: 'module', line: 9 },
      ]);
    });

    it('an inline script is read as JavaScript: addresses in strings, template texts, regular expressions and comments, `obj.import(…)` and `import.meta` are no imports', () => {
      const html = [
        '<script type="module">',
        'const s = "import \'https://cdn.example.com/in-a-string.js\'"; const t = \'import("https://cdn.example.com/in-a-string-2.js")\';',
        'const u = `import x from "https://cdn.example.com/in-a-template.js"`; const r = /import "https:\\/\\/cdn.example.com\\/in-a-regex.js"/;',
        'loader.import("https://cdn.example.com/a-method.js"); const here = import.meta.url; const q = a / b / "c";',
        'const lazy = `${await import("https://cdn.example.com/in-a-substitution.js")}`;',
        'const tail = `${a} import "https://cdn.example.com/template-text-after-a-substitution.js"`; import "https://cdn.example.com/after-the-template.js";',
        '</script>',
      ].join('\n');
      expect(externalLoadsInHtml(html)).toEqual([
        { address: 'https://cdn.example.com/in-a-substitution.js', kind: 'module', line: 5 },
        { address: 'https://cdn.example.com/after-the-template.js', kind: 'module', line: 6 },
      ]);
    });

    it('regular expression or division: by the token before the "/" — a value (name, number, string, ")", "]", "++", "--") divides, an operator, a keyword or the ")" of an if / while / for / with head starts a regular expression', () => {
      const html = [
        '<script type="module">',
        'const d1 = (a) / 2; import("https://div.example/after-paren.js");',
        'const d2 = a / 2; import("https://div.example/after-name.js");',
        'const d3 = a[0] / 2; import("https://div.example/after-bracket.js");',
        'let d4 = a++ / 2; import("https://div.example/after-increment.js");',
        'let d5 = x-- / y',
        'import("https://div.example/after-decrement.js");',
        'if (x) /import "https:\\/\\/re.example\\/after-if.js"/.test(s);',
        'while (go()) /import "https:\\/\\/re.example\\/after-while.js"/.exec(t);',
        'return /import "https:\\/\\/re.example\\/after-return.js"/;',
        'f(/"/); import "https://div.example/after-a-regex-holding-a-quote.js";',
        '</script>',
      ].join('\n');
      expect(externalLoadsInHtml(html).map((l) => `${l.line} ${l.address}`)).toEqual([
        '2 https://div.example/after-paren.js',
        '3 https://div.example/after-name.js',
        '4 https://div.example/after-bracket.js',
        '5 https://div.example/after-increment.js',
        '7 https://div.example/after-decrement.js',
        '11 https://div.example/after-a-regex-holding-a-quote.js',
      ]);
    });

    it('template substitutions: nested templates, braces of objects and blocks, a "}" in a string inside one — the text after the template is code again', () => {
      const html = [
        '<script type="module">',
        'const t1 = `${`${import("https://tpl.example/nested.js")}`}`;',
        'const t2 = `${ {a: 1}.a } import "https://tpl.example/text-1.js"`; import "https://tpl.example/after-object.js";',
        'const t3 = `${ "}" } import "https://tpl.example/text-2.js"`; import "https://tpl.example/after-string.js";',
        'const t4 = `${ (() => { return 1 })() }`; import "https://tpl.example/after-block.js";',
        'function f() { return `${a} import "https://tpl.example/text-in-a-block.js"`; }',
        'const t5 = `${/import "https:\\/\\/tpl.example\\/regex-in-a-substitution.js"/.source}`;',
        'import "https://tpl.example/after-all.js";',
        '</script>',
      ].join('\n');
      expect(externalLoadsInHtml(html).map((l) => l.address)).toEqual([
        'https://tpl.example/nested.js',
        'https://tpl.example/after-object.js',
        'https://tpl.example/after-string.js',
        'https://tpl.example/after-block.js',
        'https://tpl.example/after-all.js',
      ]);
    });

    it('linear in the size of an inline script: the cases that made a pattern backtrack (a licence comment after `export`, spaces after `import`, runs of "import a, b, c ") take a few ms at 512 KiB', () => {
      const kib = 512 * 1024;
      const licence = `/*\n${' * Licensed under the Apache License, Version 2.0 (the License);\n'.repeat(Math.floor(kib / 66))} */`;
      const cases: Record<string, string> = {
        'export + a 512 KiB licence comment': `export ${licence} function main() { return 1 }`,
        'import + 512 KiB of spaces': `import${' '.repeat(kib)}x`,
        '"import a, b, c " × 35,000': 'import a, b, c '.repeat(Math.floor(kib / 15)),
        '"export " × 74,000': 'export '.repeat(Math.floor(kib / 7)),
        'unclosed strings and templates': '"\'`'.repeat(Math.floor(kib / 3)),
      };
      for (const [what, code] of Object.entries(cases)) {
        const html = `<script type="module">${code}</script>`;
        const { ms, result } = cpuMs(() => externalLoadsInHtml(html), { runs: 3 });
        expect(result, what).toEqual([]);
        expect(ms, what).toBeLessThan(60); // linear: ≤ ~20 ms here (Linux), ≤ ~25 ms under a CPU burner
      }
    }, 120_000);

    it('<base href> on another site (every relative address then loads from there); an SVG <script href> / xlink:href', () => {
      const html = '<base href="https://cdn.example.com/app/">\n<svg><script href="https://cdn.example.com/s.js"></script><script xlink:href="//cdn.example.com/x.js"></script></svg>\n<base href="/">';
      expect(externalLoadsInHtml(html)).toEqual([
        { address: 'https://cdn.example.com/app/', kind: 'base', line: 1 },
        { address: 'https://cdn.example.com/s.js', kind: 'script', line: 2 },
        { address: '//cdn.example.com/x.js', kind: 'script', line: 2 },
      ]);
    });

    it('<link rel>: a loading type anywhere in the list counts ("canonical stylesheet"); alternate, preconnect, dns-prefetch and friends load nothing', () => {
      const html = [
        '<link rel="canonical stylesheet" href="https://cdn.example.com/a.css">',
        '<link rel="alternate stylesheet" href="https://cdn.example.com/b.css">',
        '<link rel="alternate" type="application/rss+xml" href="https://my.site/feed.xml">',
        '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>',
        '<link rel="dns-prefetch" href="//fonts.googleapis.com">',
        '<link rel="me author license" href="https://my.site/about">',
        '<link href="https://no-rel.example/x">',
        '<link rel="modulepreload" href="https://cdn.example.com/m.js">',
        '<link rel="icon manifest" href="https://cdn.example.com/i.png">',
      ].join('\n');
      expect(externalLoadsInHtml(html)).toEqual([
        { address: 'https://cdn.example.com/a.css', kind: 'stylesheet', line: 1 },
        { address: 'https://cdn.example.com/b.css', kind: 'stylesheet', line: 2 },
        { address: 'https://cdn.example.com/m.js', kind: 'script', line: 8 },
        { address: 'https://cdn.example.com/i.png', kind: 'link', line: 9 },
      ]);
    });

    it('CSS image-set() (and -webkit-image-set()) strings count; @namespace url() loads nothing', () => {
      const css = [
        '@namespace svg url(http://www.w3.org/2000/svg);',
        '@namespace url("http://www.w3.org/1999/xhtml");',
        '.a { background-image: image-set("https://img.example.com/a.png" 1x, url(https://img.example.com/a2.png) 2x, "./local.png" 3x); }',
        '.b { background-image: -webkit-image-set("//img.example.com/b.png" 1x); content: "https://not-a-load.example"; }',
      ].join('\n');
      expect(externalLoadsInCss(css)).toEqual([
        { address: 'https://img.example.com/a.png', kind: 'url', line: 3 },
        { address: 'https://img.example.com/a2.png', kind: 'url', line: 3 },
        { address: '//img.example.com/b.png', kind: 'url', line: 4 },
      ]);
    });

    it('the warning cites process/compile.md §7 "Self-contained" (also in projects made before §8 existed)', () => {
      const [w] = externalLoadWarnings('20260928-183005', { loads: [{ file: 'index.html', address: 'https://unpkg.com/three', kind: 'importmap', line: 3 }], unread: [], walkStopped: false });
      expect(w.message).toContain('process/compile.md §7 (Self-contained)');
      expect(w.message).not.toContain('§8');
      expect(w.message).toContain('https://unpkg.com/three');
    });
  });

  describe('scanBuildForExternalLoads', () => {
    it('reads the build\'s index.html and its .css files (any folder, any letter case) — never JavaScript or other files', async () => {
      const dir = await tmp('hlg build ü-');
      await put(dir, 'index.html', '<link rel="stylesheet" href="https://cdn.example.com/a.css">');
      await put(dir, 'assets/index-abc.css', 'body { background: url(https://img.example.com/x.png) }');
      await put(dir, 'assets/deep/Theme.CSS', '@import "//cdn.example.com/t.css";');
      await put(dir, 'assets/index-abc.js', 'fetch("https://api.example.com"); import("https://cdn.example.com/m.js")');
      await put(dir, 'other.html', '<script src="https://cdn.example.com/other.js"></script>');
      await put(dir, 'data.json', '{"u": "https://x.example"}');
      const read: string[] = [];
      const found = scanBuildForExternalLoads(dir, { readFile: (f) => (read.push(path.relative(dir, f).split(path.sep).join('/')), fs.readFileSync(f, 'utf8')) });
      expect(read.sort()).toEqual(['assets/deep/Theme.CSS', 'assets/index-abc.css', 'index.html']);
      expect(found).toEqual({
        loads: [
          { file: 'assets/deep/Theme.CSS', address: '//cdn.example.com/t.css', kind: 'import', line: 1 },
          { file: 'assets/index-abc.css', address: 'https://img.example.com/x.png', kind: 'url', line: 1 },
          { file: 'index.html', address: 'https://cdn.example.com/a.css', kind: 'stylesheet', line: 1 },
        ],
        unread: [],
        walkStopped: false,
      });
    });

    it('never follows a link out of the build; a missing build or an unreadable file is no error', async () => {
      const dir = await tmp('hlg-build-');
      const outside = await tmp('hlg-build-outside-');
      await put(outside, 'evil.css', '@import "https://cdn.example.com/evil.css";');
      await put(dir, 'index.html', '<p>');
      try {
        await fsp.symlink(outside, path.join(dir, 'linked'), WIN ? 'junction' : 'dir');
      } catch {
        // no links here: the rest of the case still runs
      }
      const none = { loads: [], unread: [], walkStopped: false };
      expect(scanBuildForExternalLoads(dir)).toEqual(none);
      expect(scanBuildForExternalLoads(path.join(dir, 'missing'))).toEqual({ ...none });
      expect(scanBuildForExternalLoads(dir, { readFile: () => { throw new Error('EACCES'); } })).toEqual(none);
    });

    it(`a file over the per-file limit (${SCAN_LIMITS.fileBytes / 1024 / 1024} MiB) is not read, and named: the warning says the scan stopped there`, async () => {
      const dir = await tmp('hlg-build-large-');
      await put(dir, 'index.html', '<script src="https://cdn.example.com/a.js"></script>');
      await put(dir, 'assets/huge.css', `@import "https://cdn.example.com/hidden.css";\n${'.x{color:red}\n'.repeat(Math.ceil(SCAN_LIMITS.fileBytes / 14) + 10)}`);
      await put(dir, 'assets/small.css', '@import "https://cdn.example.com/small.css";');
      const read: string[] = [];
      const scan = scanBuildForExternalLoads(dir, { readFile: (f) => (read.push(path.basename(f)), fs.readFileSync(f, 'utf8')) });
      expect(read.sort()).toEqual(['index.html', 'small.css']);
      expect(scan.loads.map((l) => l.address)).toEqual(['https://cdn.example.com/small.css', 'https://cdn.example.com/a.js']);
      expect(scan.unread).toEqual([{ file: 'assets/huge.css', why: 'large' }]);
      const notes = externalLoadWarnings('20260928-183005', scan).filter((w) => w.severity === 'info');
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ code: EXTERNAL_LOAD, compileId: '20260928-183005' });
      expect(notes[0].message).toMatch(/stopped/);
      expect(notes[0].message).toContain('assets/huge.css');
    });

    it('the total budget: files read until it is spent (index.html first, then the CSS by path); the rest is named, not read', async () => {
      const dir = await tmp('hlg-build-budget-');
      await put(dir, 'index.html', '<p>');
      const cssOf = (i: number) => `@import "https://cdn.example.com/${i}.css";\n${'.x{color:red}\n'.repeat(80)}`;
      for (let i = 0; i < 6; i++) await put(dir, `assets/c${i}.css`, cssOf(i));
      const scan = scanBuildForExternalLoads(dir, { limits: { totalBytes: '<p>'.length + 2 * cssOf(0).length + 10 } });
      expect(scan.loads.map((l) => l.file)).toEqual(['assets/c0.css', 'assets/c1.css']);
      expect(scan.unread).toEqual([2, 3, 4, 5].map((i) => ({ file: `assets/c${i}.css`, why: 'budget' })));
      // the number of files has its own budget, and so has the walk
      expect(scanBuildForExternalLoads(dir, { limits: { files: 3 } }).unread.map((u) => u.file)).toEqual(['assets/c2.css', 'assets/c3.css', 'assets/c4.css', 'assets/c5.css']);
      expect(scanBuildForExternalLoads(dir, { limits: { entries: 3 } }).walkStopped).toBe(true);
      const note = externalLoadWarnings('20260928-183005', { loads: [], unread: [], walkStopped: true });
      expect(note.map((w) => w.severity)).toEqual(['info']);
    });

    it('bounded: a pathological build (an 8 MiB index.html, 20,000 CSS files) stays well under 50 ms of CPU (it runs on the event loop)', async () => {
      const big = await tmp('hlg-build-patho-');
      await put(big, 'index.html', `<!doctype html><body>${'<div class="x" data-a="1" style="color:red"><span>hello</span></div>'.repeat(Math.ceil((8 * 1024 * 1024) / 70))}</body>`);
      for (let i = 0; i < 20_000; i++) await put(big, `assets/d${i % 50}/c${i}.css`, '.a{background:url(./a.png)}');
      const { ms, result } = cpuMs(() => scanBuildForExternalLoads(big), { runs: 3 });
      expect(result.loads).toEqual([]);
      expect(result.walkStopped).toBe(true);
      expect(ms).toBeLessThan(45); // ~13 ms here (Linux), ~19 ms under a CPU burner
    }, 120_000);

    it('the budget holds for every scanner path: the worst file of each kind at the limits stays well under 50 ms of CPU', async () => {
      const fill = (unit: string, bytes: number) => unit.repeat(Math.floor(bytes / Buffer.byteLength(unit)));
      const page = (unit: string) => fill(unit, SCAN_LIMITS.fileBytes - 64);
      const html: Record<string, string> = {
        'an inline module: "import a, b, c " runs': `<script type="module">${page('import a, b, c ')}</script>`,
        'an inline module: punctuation': `<script type="module">${page('(),;')}</script>`,
        'an import map': `<script type="importmap">{${page('"a":"b",')}}</script>`,
        'many tiny module scripts': page('<script type=module>import</script>'),
        'many tiny classic scripts': page('<script>a</script>'),
        'many tiny scripts, each with an external import': page('<script type=module>import "./a.js"</script>'),
        'style attributes with url()': page('<b style="background:url(./a.png)">'),
        'style attributes': page('<b style="color:red">'),
        'bare tags': page('<b>'),
        'link tags': page('<link rel="stylesheet" href="./a.css">'),
        'script tags': page('<script src="./a.js"></script>'),
        'entities in addresses': page('<link rel="icon" href="&#46;&#47;a&amp;b">'),
        'comments': page('<!---->'),
        'runs of "<"': page('<'),
      };
      const css: Record<string, string> = {
        'CSS parentheses': page('a('),
        'CSS url()': page('url(x)'),
        'CSS strings': page('"x"'),
        'CSS @import': page('@import "x";'),
        'CSS image-set()': page('image-set("a" 1x)'),
        'CSS @namespace': page('@namespace url(x);'),
        'CSS comments': page('/**/'),
      };
      const builds: [string, Record<string, string>][] = [
        ...Object.entries(html).map(([what, text]): [string, Record<string, string>] => [`index.html: ${what}`, { 'index.html': text }]),
        // the CSS budget spent by one kind: index.html plus CSS files up to `totalBytes`
        ...Object.entries(css).map(([what, text]): [string, Record<string, string>] => [what, { 'index.html': '<p>', 'a.css': text, 'b.css': text }]),
        ['an inline module and CSS parentheses', { 'index.html': html['an inline module: "import a, b, c " runs'], 'a.css': css['CSS parentheses'] }],
      ];
      for (const [what, files] of builds) {
        const dir = await tmp('hlg-build-limit-');
        for (const [rel, text] of Object.entries(files)) await put(dir, rel, text);
        const { ms, result } = cpuMs(() => scanBuildForExternalLoads(dir), { runs: 3 });
        expect(result.unread, what).toEqual([]); // all of it was read: the limits, not a skip, bound it
        expect(ms, what).toBeLessThan(60); // ≤ ~17 ms here (Linux), ≤ ~25 ms under a CPU burner
      }
    }, 300_000);

    it('a build of 2,000 files is scanned within the budget (only HTML and CSS are read)', async () => {
      const dir = await tmp('hlg-build-big-');
      await put(dir, 'index.html', `<!doctype html><head><link rel="stylesheet" href="/assets/a0.css"></head><body>${'<div class="x"><span>hello</span></div>'.repeat(500)}</body>`);
      for (let i = 0; i < 2000; i++) {
        const ext = i % 100 === 0 ? 'css' : i % 3 === 0 ? 'js' : 'png';
        await put(dir, `assets/sub${i % 20}/a${i}.${ext}`, ext === 'css' ? `.c${i} { background: url(./a${i}.png) }\n`.repeat(50) : 'x');
      }
      let reads = 0;
      const opts = { readFile: (f: string) => (reads++, fs.readFileSync(f, 'utf8')) };
      const { ms, result } = cpuMs(() => scanBuildForExternalLoads(dir, opts), { runs: 3 });
      expect(result).toEqual({ loads: [], unread: [], walkStopped: false });
      expect(reads % 21).toBe(0); // index.html + 20 CSS files per scan, never the 1,980 others
      expect(ms).toBeLessThan(30); // ~6 ms here (Linux)
    });
  });

  describe('compile done (succeeded) → one external-load warning per address in Problems (via the agent operations both adapters call)', () => {
    async function withOps() {
      const s = await setup();
      const bridge = new AgentBridge({ root: s.root });
      const ops = createAgentOps({ root: s.root, store: s.store, compiles: s.mgr, bridge, info: () => { throw new Error('not used'); } });
      return { ...s, bridge, ops };
    }

    it('the warnings: code, severity, compileId, the build file and line, the address in the message; the compile still succeeds', async () => {
      const { root, mgr, bridge, ops } = await withOps();
      const logged: { level: string; text: string; compileId?: string }[] = [];
      bridge.on('log', (l: { level: string; text: string; compileId?: string }) => logged.push(l));
      const { record } = await mgr.request('main', T0);
      await writeBuild(root, record.id, {
        'index.html': '<!doctype html>\n<script src="https://cdn.jsdelivr.net/npm/p5"></script>\n<link rel="canonical" href="https://my.site/">\n<script type="module" src="/assets/index.js"></script>',
        'assets/index.js': 'import("https://cdn.example.com/never-scanned.js")',
        'assets/index.css': '@import url("https://fonts.googleapis.com/css2?family=Inter");',
      });
      const done = await ops.compileDone(record.id, 'succeeded', 'built');
      expect(done.state).toBe('succeeded');
      const warnings = bridge.diagnostics().filter((d) => d.code === EXTERNAL_LOAD);
      expect(EXTERNAL_LOAD).toBe('external-load');
      expect(warnings.map((d) => ({ severity: d.severity, source: d.source, compileId: d.compileId, file: d.file, line: d.line }))).toEqual([
        { severity: 'warning', source: 'server', compileId: record.id, file: `agents/compiles/build/${record.id}/assets/index.css`, line: 1 },
        { severity: 'warning', source: 'server', compileId: record.id, file: `agents/compiles/build/${record.id}/index.html`, line: 2 },
      ]);
      expect(warnings[0].id).toMatch(/^server:[0-9a-f]{12}$/);
      expect(warnings[0].message).toContain('https://fonts.googleapis.com/css2?family=Inter');
      expect(warnings[1].message).toContain('https://cdn.jsdelivr.net/npm/p5');
      for (const w of warnings) expect(w.message).toMatch(/another site/);
      // and one line in the activity log, tied to the compile
      expect(logged.filter((l) => l.level === 'warning' && l.compileId === record.id).map((l) => l.text)).toEqual([expect.stringMatching(/2 .*another site/)]);
    });

    it('once: a repeated done adds nothing; a failed compile and a clean build add nothing', async () => {
      const { root, mgr, bridge, ops } = await withOps();
      const a = await mgr.request('main', T0);
      await writeBuild(root, a.record.id, { 'index.html': '<script src="https://cdn.example.com/a.js"></script>' });
      await ops.compileDone(a.record.id, 'succeeded');
      await ops.compileDone(a.record.id, 'succeeded');
      expect(bridge.diagnostics().filter((d) => d.code === EXTERNAL_LOAD)).toHaveLength(1);
      const b = await mgr.request('main', new Date(T0.getTime() + 1000));
      await writeBuild(root, b.record.id, { 'index.html': '<script src="https://cdn.example.com/b.js"></script>' });
      await ops.compileDone(b.record.id, 'failed', 'gave up');
      const c = await mgr.request('main', new Date(T0.getTime() + 2000));
      await writeBuild(root, c.record.id, { 'index.html': '<script type="module" src="/assets/x.js"></script>' });
      await ops.compileDone(c.record.id, 'succeeded');
      expect(bridge.diagnostics().filter((d) => d.code === EXTERNAL_LOAD).map((d) => d.compileId)).toEqual([a.record.id]);
    });

    it('they clear with the compile\'s other diagnostics, and when it is deleted', async () => {
      const { root, mgr, bridge, ops } = await withOps();
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const { record } = await mgr.request('main', new Date(T0.getTime() + i * 1000));
        await writeBuild(root, record.id, { 'index.html': `<script src="https://cdn.example.com/${i}.js"></script>` });
        await ops.compileDone(record.id, 'succeeded');
        ids.push(record.id);
      }
      bridge.addDiagnostics([{ message: 'agent problem', compileId: ids[0] }], 'agent');
      expect(bridge.clearDiagnostics(ids[0]).map((d) => d.code).sort()).toEqual(['agent-report', EXTERNAL_LOAD]);
      // a delete (http.ts DELETE /api/compiles/<id>) clears its diagnostics; the manager forgets what it found
      await mgr.remove(ids[1]);
      expect(bridge.clearDiagnostics(ids[1]).map((d) => d.code)).toEqual([EXTERNAL_LOAD]);
      expect(mgr.takeBuildWarnings(ids[1])).toEqual([]);
      expect(bridge.diagnostics().map((d) => d.compileId)).toEqual([ids[2]]);
    });

    it('many addresses: at most 20 warnings and one that counts the rest', async () => {
      const { root, mgr, bridge, ops } = await withOps();
      const { record } = await mgr.request('main', T0);
      await writeBuild(root, record.id, { 'index.html': Array.from({ length: 30 }, (_, i) => `<script src="https://cdn.example.com/${i}.js"></script>`).join('\n') });
      await ops.compileDone(record.id, 'succeeded');
      const warnings = bridge.diagnostics().filter((d) => d.code === EXTERNAL_LOAD);
      expect(warnings).toHaveLength(21);
      expect(warnings[20].message).toMatch(/10 more/);
    });
  });
});

describe('(agent compiles) the request under the save lock, provenance, held attachments, cancel with a summary (spec §5.6)', () => {
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  async function asset(root: string, name: string, data: Buffer): Promise<string> {
    const file = `assets/${sha(data).slice(0, 16)}-${name}`;
    await fsp.mkdir(path.join(root, 'assets'), { recursive: true });
    await fsp.writeFile(path.join(root, file), data);
    return file;
  }
  const withAttachment = (g: GraphDoc, nodeId: string, file: string): GraphDoc => ({ ...g, nodes: g.nodes.map((n) => (n.id === nodeId ? { ...n, attachments: [{ file, name: 'ref', role: 'reference' as const }] } : n)) });
  /** A promise and its resolver (a gate a test opens). */
  function gate(): { promise: Promise<void>; open: () => void } {
    let open!: () => void;
    const promise = new Promise<void>((r) => (open = r));
    return { promise, open };
  }
  /** Hold the store's save lock until the returned gate opens; resolves once the lock is held. */
  async function holdLock(store: ProjectStore): Promise<{ release: () => void; done: Promise<void> }> {
    const held = gate();
    const release = gate();
    const done = store.withSaveLock(async () => {
      held.open();
      await release.promise;
    });
    await held.promise;
    return { release: release.open, done };
  }

  it('by agent: the record gets requestedBy, requestReason and requestMessage — in compile.json, the change event, and after a reload; a user compile has none', async () => {
    const s = await setup();
    const { record } = await s.mgr.request(undefined, T0, { by: 'agent', reason: 'Made the title pink', message: 'make the title pink and compile' });
    expect(record).toMatchObject({ graph: 'main', state: 'queued', requestedBy: 'agent', requestReason: 'Made the title pink', requestMessage: 'make the title pink and compile' });
    expect(await readRecord(s.root, record.id)).toMatchObject({ requestedBy: 'agent', requestReason: 'Made the title pink', requestMessage: 'make the title pink and compile' });
    expect(s.events.find((e) => e.id === record.id)).toMatchObject({ requestedBy: 'agent' });
    const noReason = await s.mgr.request('main', T0, { by: 'agent', message: 'build it' });
    expect(noReason.record).not.toHaveProperty('requestReason');
    expect(noReason.record.requestMessage).toBe('build it');
    const user = await s.mgr.request('main', T0);
    for (const field of ['requestedBy', 'requestReason', 'requestMessage']) expect(user.record).not.toHaveProperty(field);
    const restarted = new CompileManager(s.root, s.store, s.git);
    await restarted.load();
    expect(restarted.get(record.id)).toMatchObject({ state: 'failed', requestedBy: 'agent', requestReason: 'Made the title pink', requestMessage: 'make the title pink and compile' });
    expect(restarted.get(user.record.id)).not.toHaveProperty('requestedBy');
  });

  it('load() drops a malformed requestedBy / requestReason / requestMessage and keeps the record', async () => {
    const s = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await s.mgr.request('main', T0)).record.id);
    await s.mgr.close();
    const bad: Record<string, unknown>[] = [
      { requestedBy: 'user', requestReason: 7, requestMessage: ['x'] },
      { requestedBy: 'agent', requestReason: 'r'.repeat(201), requestMessage: 'm'.repeat(121) },
      { requestedBy: 1, requestReason: '', requestMessage: '' },
      { requestedBy: 'agent', requestReason: 'line\nbreak', requestMessage: null },
      { requestedBy: 'agent', requestReason: `${'é'.repeat(200)}`, requestMessage: `${'🎛'.repeat(120)}` }, // characters, not UTF-16 units: kept
      { requestedBy: 'Agent' },
    ];
    for (const [i, extra] of bad.entries()) {
      const file = path.join(s.root, 'agents', 'compiles', ids[i], 'compile.json');
      const rec = JSON.parse(await fsp.readFile(file, 'utf8')) as Record<string, unknown>;
      await fsp.writeFile(file, JSON.stringify({ ...rec, ...extra }));
    }
    const restarted = new CompileManager(s.root, s.store, s.git);
    await restarted.load();
    const got = ids.map((id) => restarted.get(id)!);
    expect(got.every((r) => r && r.state === 'failed')).toBe(true);
    for (const i of [0, 1, 2, 3, 5]) {
      expect(got[i], String(i)).not.toHaveProperty('requestReason');
      expect(got[i], String(i)).not.toHaveProperty('requestMessage');
    }
    for (const i of [0, 2, 5]) expect(got[i], String(i)).not.toHaveProperty('requestedBy');
    for (const i of [1, 3, 4]) expect(got[i].requestedBy, String(i)).toBe('agent');
    expect(got[4]).toMatchObject({ requestReason: 'é'.repeat(200), requestMessage: '🎛'.repeat(120) });
  });

  it('load(): without a valid requestedBy, a well-formed requestReason / requestMessage is dropped too (they come only with requestedBy)', async () => {
    const s = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await s.mgr.request('main', T0)).record.id);
    await s.mgr.close();
    const extras: Record<string, unknown>[] = [
      { requestedBy: 'user', requestReason: 'Made it pink', requestMessage: 'make it pink and compile' },
      { requestReason: 'Made it pink', requestMessage: 'make it pink and compile' },
      { requestedBy: 'agent', requestReason: 'Made it pink', requestMessage: 'make it pink and compile' },
    ];
    for (const [i, extra] of extras.entries()) {
      const file = path.join(s.root, 'agents', 'compiles', ids[i], 'compile.json');
      const rec = JSON.parse(await fsp.readFile(file, 'utf8')) as Record<string, unknown>;
      await fsp.writeFile(file, JSON.stringify({ ...rec, ...extra }));
    }
    const restarted = new CompileManager(s.root, s.store, s.git);
    await restarted.load();
    for (const i of [0, 1]) {
      for (const field of ['requestedBy', 'requestReason', 'requestMessage']) expect(restarted.get(ids[i]), `${i} ${field}`).not.toHaveProperty(field);
    }
    expect(restarted.get(ids[2])).toMatchObject({ requestedBy: 'agent', requestReason: 'Made it pink', requestMessage: 'make it pink and compile' });
  });

  it('the App check (requireApp): a graph that parses without an output node → 400 naming the app graphs; one that does not parse is allowed; without requireApp nothing is checked', async () => {
    const s = await setup();
    const err = await expectStoreError(s.mgr.request('other', T0, { by: 'agent', requireApp: true }), 400);
    expect(err.message).toBe('graph "other" has no App node, so it cannot be compiled');
    expect(err.hint).toBe('Graphs with an App node: main. Leave out the graph to compile the main graph.');
    expect(fs.existsSync(path.join(s.root, 'agents', 'compiles'))).toBe(false); // nothing allocated
    await put(s.root, 'graphs/zeta.yml', serializeGraphYaml({ description: 'second app', nodes: [{ id: 'out', type: 'output', action: '', inputs: [], outputs: [] }] }));
    expect((await expectStoreError(s.mgr.request('lib/voice', T0, { by: 'agent', requireApp: true }), 400)).hint).toBe('Graphs with an App node: main, zeta. Leave out the graph to compile the main graph.');
    await put(s.root, 'graphs/broken.yml', 'description: x\nnodes:\n  - id: a\n    type: comment\n    action: "unterminated\n');
    expect((await s.mgr.request('broken', T0, { by: 'agent', requireApp: true })).record.graph).toBe('broken');
    expect((await s.mgr.request('other', T0)).record.graph).toBe('other'); // the artist's compile: unchanged
    for (const g of ['main', 'zeta', 'broken']) await put(s.root, `graphs/${g}.yml`, serializeGraphYaml(OTHER));
    expect((await expectStoreError(s.mgr.request('other', T0, { by: 'agent', requireApp: true }), 400)).hint).toBe('No graph has an App node — tell the artist.');
    expect((await expectStoreError(s.mgr.request(undefined, T0, { by: 'agent', requireApp: true }), 400)).message).toBe('graph "main" has no App node, so it cannot be compiled');
  });

  it('a request waits for a held save lock BEFORE it resolves the graph: a delete / a new main landing during the wait decides (no torn snapshot)', async () => {
    const s = await setup();
    let lock = await holdLock(s.store);
    const deleted = s.mgr.request('other', T0);
    await fsp.rm(path.join(s.root, 'graphs', 'other.yml')); // the save deleting it, under the lock
    lock.release();
    await lock.done;
    const err = await expectStoreError(deleted, 400);
    expect(err.message).toBe('unknown graph "other"');
    lock = await holdLock(s.store);
    const main = s.mgr.request(undefined, T0, { by: 'agent' });
    await put(s.root, '.hlg', serializeHlgYaml({ halugraph: '0.1.0', name: 'p', description: '', main: 'lib/voice' }));
    lock.release();
    await lock.done;
    expect((await main).record.graph).toBe('lib/voice');
  });

  it('the text copy runs under the lock: a save queued behind the request lands after the snapshot, whole', async () => {
    const s = await setup();
    const lock = await holdLock(s.store);
    const req = s.mgr.request('main', T0);
    const save = s.store.withSaveLock(async () => {
      await put(s.root, 'graphs/main.yml', serializeGraphYaml({ ...MAIN, description: 'after' }));
      await put(s.root, 'graphs/lib/voice.yml', serializeGraphYaml({ ...VOICE, description: 'after' }));
    });
    lock.release();
    const { paths } = await req;
    await save;
    const read = (rel: string) => fs.readFileSync(path.join(s.root, paths.input, rel), 'utf8');
    expect(read('graphs/main.yml')).toContain('description: main');
    expect(read('graphs/lib/voice.yml')).toContain('description: voice');
  });

  it('random save / request interleavings never give a snapshot that is half old, half new (seeded)', async () => {
    const s = await setup();
    const version = (n: number): [GraphDoc, GraphDoc] => [{ ...MAIN, description: `v${n}` }, { ...VOICE, description: `v${n}` }];
    for (const seed of [7, 99, 2026]) {
      const rng = makeRng(seed);
      const tasks: Promise<unknown>[] = [];
      const snapshots: Promise<string>[] = [];
      for (let i = 0; i < 16; i++) {
        if (rng.chance(0.5)) {
          const n = seed * 100 + i;
          const pause = 1 + rng.int(6); // ms between the two files of one save
          tasks.push(
            s.store.withSaveLock(async () => {
              const [m, v] = version(n);
              await put(s.root, 'graphs/main.yml', serializeGraphYaml(m));
              await new Promise((r) => setTimeout(r, pause));
              await put(s.root, 'graphs/lib/voice.yml', serializeGraphYaml(v));
            }),
          );
        } else {
          snapshots.push(s.mgr.request('main', T0).then((r) => r.paths.input));
        }
      }
      await Promise.all(tasks);
      for (const input of await Promise.all(snapshots)) {
        const desc = (rel: string) => /description: (\S+)/.exec(fs.readFileSync(path.join(s.root, input, rel), 'utf8'))![1];
        expect(desc('graphs/lib/voice.yml'), `seed ${seed}: ${input}`).toBe(desc('graphs/main.yml'));
      }
    }
  });

  it('the closure’s attachment names are held from inside the lock until they are copied, then released', async () => {
    const s = await setup();
    const file = await asset(s.root, 'ref.png', Buffer.from('a reference'));
    await put(s.root, 'graphs/main.yml', serializeGraphYaml(withAttachment(MAIN, 'app', file)));
    const order: string[] = [];
    const real = s.store.holdAssets.bind(s.store);
    vi.spyOn(s.store, 'holdAssets').mockImplementation((files, id) => {
      order.push(`hold ${files.join(',')} ${id}`);
      // a save asked for now waits for the request's lock
      void s.store.withSaveLock(async () => void order.push('save ran'));
      const release = real(files, id);
      return () => {
        order.push(`release (copied: ${fs.existsSync(path.join(s.root, compilePaths(id).input, file))})`);
        release();
      };
    });
    const { record } = await s.mgr.request('main', T0);
    await s.store.withSaveLock(async () => undefined);
    expect(order[0]).toBe(`hold ${file} ${record.id}`);
    expect(order).toContain('release (copied: true)');
    expect(order.indexOf('save ran')).toBeGreaterThan(0);
    // released: once no graph references it, the clean-up may delete it again
    await put(s.root, 'graphs/main.yml', serializeGraphYaml(MAIN));
    expect(await s.store.cleanupAssets([file], s.git)).toMatchObject({ removed: [file] });
  });

  it('a failing attachment copy releases the hold too, and the request fails without leaving its folder', async () => {
    const s = await setup();
    const file = await asset(s.root, 'ref.png', Buffer.from('a reference'));
    await put(s.root, 'graphs/main.yml', serializeGraphYaml(withAttachment(MAIN, 'app', file)));
    const real = fsp.copyFile;
    const spy = vi.spyOn(fsp, 'copyFile').mockImplementation(async (src, dst, mode) => {
      if (String(src).includes(`${path.sep}assets${path.sep}`)) throw Object.assign(new Error('EIO: i/o error, copyfile'), { code: 'EIO' });
      return real(src, dst, mode);
    });
    try {
      await expect(s.mgr.request('main', T0)).rejects.toThrow(/EIO/);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readdirSync(path.join(s.root, 'agents', 'compiles')).filter((n) => /^\d{8}-/.test(n))).toEqual([]);
    expect(s.mgr.list()).toEqual([]);
    await put(s.root, 'graphs/main.yml', serializeGraphYaml(MAIN));
    expect(await s.store.cleanupAssets([file], s.git)).toMatchObject({ removed: [file] }); // not held any more
  });

  it('cancel(id, {summary, onCancelled}): onCancelled runs synchronously with the state change, before the first await; the summary is stored', async () => {
    const s = await setup();
    const { record } = await s.mgr.request('main', T0);
    let seen: string | undefined;
    const p = s.mgr.cancel(record.id, { summary: 'replaced by compile 20990101-000000', onCancelled: () => (seen = s.mgr.get(record.id)?.state) });
    expect(seen).toBe('cancelled'); // called before cancel() returned its promise
    expect(await p).toBe(true);
    expect(s.mgr.get(record.id)).toMatchObject({ state: 'cancelled', summary: 'replaced by compile 20990101-000000' });
    expect((await readRecord(s.root, record.id)).summary).toBe('replaced by compile 20990101-000000');
    const calls = vi.fn();
    expect(await s.mgr.cancel(record.id, { onCancelled: calls })).toBe(false);
    expect(calls).not.toHaveBeenCalled(); // no state change: nothing to withdraw
    const plain = await s.mgr.request('main', T0);
    expect(await s.mgr.cancel(plain.record.id)).toBe(true);
    expect(s.mgr.get(plain.record.id)).not.toHaveProperty('summary');
  });
});

describe('(tracked prompts, spec §6.7) forgetRequestMessage', () => {
  const ask = (s: Setup, message: string) => s.mgr.request('main', T0, { by: 'agent', reason: 'why', message });
  const fileOf = (id: string): string => `agents/compiles/${id}/compile.json`;

  it('a line: only the records with it, in compile.json, the change event and after a restart; null: all', async () => {
    const s = await setup();
    const a = (await ask(s, 'make it pink')).record.id;
    const b = (await ask(s, 'make it blue')).record.id;
    const c = (await ask(s, 'make it pink')).record.id;
    const user = (await s.mgr.request('main', T0)).record.id;
    expect(await s.mgr.forgetRequestMessage('nothing like it')).toEqual([]);
    expect(await s.mgr.forgetRequestMessage('')).toEqual([]);
    s.events.length = 0;
    expect((await s.mgr.forgetRequestMessage('make it pink')).sort()).toEqual([fileOf(a), fileOf(c)].sort());
    expect(s.events.map((e) => e.id).sort()).toEqual([a, c].sort());
    for (const id of [a, c]) {
      expect(await readRecord(s.root, id)).toMatchObject({ requestedBy: 'agent', requestReason: 'why' });
      expect(await readRecord(s.root, id)).not.toHaveProperty('requestMessage');
      expect(s.mgr.get(id)).not.toHaveProperty('requestMessage');
    }
    expect((await readRecord(s.root, b)).requestMessage).toBe('make it blue');
    expect(await s.mgr.forgetRequestMessage(null)).toEqual([fileOf(b)]);
    expect(await s.mgr.forgetRequestMessage(null)).toEqual([]);
    expect(await readRecord(s.root, user)).not.toHaveProperty('requestMessage');
  });

  it('a line whose invisible characters the stored text lost, also when both are cut at 120', async () => {
    const s = await setup();
    const long = `${'\u2067a\u2069'.repeat(39)}aa…`;
    const a = (await ask(s, '\u202bmake\u202c it pink')).record.id;
    const b = (await ask(s, long)).record.id;
    expect(await s.mgr.forgetRequestMessage('make it pink')).toEqual([fileOf(a)]);
    expect(await s.mgr.forgetRequestMessage(`${'a'.repeat(119)}…`)).toEqual([fileOf(b)]);
  });

  it('a request still in flight gets no message either', async () => {
    const s = await setup();
    let open!: () => void;
    const held = s.store.withSaveLock(() => new Promise<void>((r) => (open = r)));
    const asked = ask(s, 'secret');
    expect(await s.mgr.forgetRequestMessage('secret')).toEqual([]);
    open();
    await held;
    const { record } = await asked;
    expect(record.requestedBy).toBe('agent');
    expect(record).not.toHaveProperty('requestMessage');
    expect(await readRecord(s.root, record.id)).not.toHaveProperty('requestMessage');
  });

  it('a compile being deleted is not brought back', async () => {
    const s = await setup();
    const { record } = await ask(s, 'secret');
    await s.mgr.cancel(record.id);
    const removing = s.mgr.remove(record.id);
    expect(await s.mgr.forgetRequestMessage('secret')).toEqual([fileOf(record.id)]);
    await removing;
    expect(fs.existsSync(path.join(s.root, 'agents', 'compiles', record.id))).toBe(false);
  });

  it('a compile whose deletion fails afterwards is written without the message', async () => {
    const s = await setup();
    const { record } = await ask(s, 'secret');
    await s.mgr.cancel(record.id);
    // Windows: a program in the compile's folder; POSIX: a read-only parent
    const lock = await lockFolder(path.join(s.root, 'agents', 'compiles', ...(WIN ? [record.id] : [])));
    try {
      const removing = s.mgr.remove(record.id).catch((e: unknown) => e);
      expect(await s.mgr.forgetRequestMessage('secret')).toEqual([fileOf(record.id)]);
      expect(isStoreError(await removing)).toBe(true);
      expect(await readRecord(s.root, record.id)).not.toHaveProperty('requestMessage');
    } finally {
      await lock.release();
    }
  });

  it('a record that cannot be written keeps its message and the call rejects; a repeat works', async () => {
    const s = await setup();
    const { record } = await ask(s, 'secret');
    const file = path.join(s.root, 'agents', 'compiles', record.id, 'compile.json');
    await fsp.rename(file, `${file}.bak`);
    await fsp.mkdir(path.join(file, 'in the way'), { recursive: true }); // a rename onto a folder fails on every OS
    await expect(s.mgr.forgetRequestMessage('secret')).rejects.toThrow();
    expect(s.mgr.get(record.id)?.requestMessage).toBe('secret');
    await rmrf(file);
    await fsp.rename(`${file}.bak`, file);
    expect(await s.mgr.forgetRequestMessage('secret')).toEqual([fileOf(record.id)]);
    expect(await readRecord(s.root, record.id)).not.toHaveProperty('requestMessage');
  });
});
