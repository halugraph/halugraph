import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CompileRecord, GraphDoc } from '../shared/types';
import { serializeGraphYaml, serializeNodeTypeYaml, serializeVgYaml } from '../shared/yaml';
import { CompileManager, INTERRUPTED_SUMMARY, compilePaths } from './compiles';
import { Git } from './git';
import { isStoreError, type StoreError } from './paths';
import { ProjectStore } from './store';
import { formatTimestamp } from './timestamp';

const tmpDirs: string[] = [];
async function tmp(prefix = 'vg-comp-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('vg-comp-home-');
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
  const root = await tmp('vg comp proj ü-');
  await put(root, '.vg', serializeVgYaml({ vibegraph: '0.1.0', name: 'p', description: '', main: 'main' }));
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
  it('snapshots .vg, graphs/ and nodes/, records the compile and validates the snapshot', async () => {
    const { root, mgr, events, head } = await setup();
    const res = await mgr.request('main', T0);
    expect(res.record).toEqual({ id: ID0, graph: 'main', state: 'queued', requestedAt: T0.toISOString(), commit: head });
    expect(res.paths).toEqual(compilePaths(ID0));
    expect(res.previous).toBeUndefined();
    expect(events).toEqual([res.record]);
    expect(await readRecord(root, ID0)).toEqual(res.record);
    const input = path.join(root, 'agents', 'compiles', ID0, 'input');
    const listing = (await fsp.readdir(input, { recursive: true })).map((p) => String(p).split(path.sep).join('/')).sort();
    expect(listing).toEqual(['.vg', 'graphs', 'graphs/lib', 'graphs/lib/voice.yml', 'graphs/main.yml', 'graphs/other.yml', 'nodes', 'nodes/output.yaml', 'nodes/subgraph.yaml']);
    expect(await fsp.readFile(path.join(input, 'graphs', 'main.yml'), 'utf8')).toBe(serializeGraphYaml(MAIN));
    // diagnostics: the compiled graph and its dependencies only
    expect(res.diagnostics.some((d) => d.code === 'unknown-type' && d.graph === 'lib/voice')).toBe(true);
    expect(res.diagnostics.some((d) => d.graph === 'other')).toBe(false);
  });

  it('defaults to the main graph from .vg and to the manager clock', async () => {
    const { mgr } = await setup();
    const { record } = await mgr.request();
    expect(record.graph).toBe('main');
    expect(record.id).toBe(formatTimestamp(new Date(2026, 8, 28, 19, 0, 0)));
    expect(record.requestedAt).toBe(new Date(2026, 8, 28, 19, 0, 0).toISOString());
  });

  it('400 when no graph is given and .vg is missing', async () => {
    const { mgr, root } = await setup();
    await fsp.rm(path.join(root, '.vg'));
    await expectStoreError(mgr.request(undefined, T0), 400);
  });

  it.each(['nope', 'lib/nope', '../x', '/abs', 'a/../../b', 'with space', ''])('rejects graph %j with 400 and creates nothing', async (graph) => {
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

  it.skipIf(process.getuid?.() === 0)('a failed copy to latest leaves the compile running and cancellable', async () => {
    const { root, mgr } = await setup();
    const { record } = await mgr.request('main', T0);
    await mgr.start(record.id);
    await writeBuild(root, record.id);
    const builds = path.join(root, 'agents', 'compiles', 'build');
    await fsp.chmod(builds, 0o555); // no temp copy can be created next to the builds
    try {
      await expect(mgr.done(record.id, 'succeeded')).rejects.toThrow();
    } finally {
      await fsp.chmod(builds, 0o755);
    }
    expect(mgr.get(record.id)?.state).toBe('running');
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
