import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CompileRecord, GraphDoc } from '../shared/types';
import { serializeGraphYaml, serializeNodeTypeYaml, serializeHlgYaml } from '../shared/yaml';
import { CompileManager, INTERRUPTED_SUMMARY, compilePaths } from './compiles';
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
