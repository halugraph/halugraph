import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FileChange, GraphDoc, NodeTypeDef, SaveRequest, SaveResponse, HlgFile } from '../shared';
import { parseGraphYaml, parseNodeTypeYaml, serializeGraphYaml, serializeNodeTypeYaml, serializeHlgYaml } from '../shared/yaml';
import { Git, GitError } from './git';
import { DISK_FULL_HINT, isDiskFullError } from './paths';
import { initProject } from './init';
import { ProjectStore, StaleSaveError, StoreError, caseCollision, diagnosticsForGraph, fileAccessProblem, isStoreError, saveMessage } from './store';

const tmpDirs: string[] = [];
async function tmp(prefix = 'hlg-store-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('hlg-store-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});

function rawGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

async function put(root: string, rel: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await fsp.writeFile(path.join(root, rel), content);
}

const HLG: HlgFile = { halugraph: '0.1.0', name: 'test ü', description: 'd', main: 'main', created: '2026-09-28T18:00:00.000Z' };

/** true when the temp folder's file system ignores case (macOS / Windows defaults). */
function tmpIsCaseInsensitive(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-case-'));
  try {
    fs.writeFileSync(path.join(dir, 'Probe'), '');
    return fs.existsSync(path.join(dir, 'probe'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function graph(description: string, extra: Partial<GraphDoc> = {}): GraphDoc {
  return { description, nodes: [], ...extra };
}

const OUTPUT_GRAPH: GraphDoc = {
  description: 'app',
  nodes: [{ id: 'app', type: 'output', action: 'An app', inputs: [{ name: 'content', connection: [] }], outputs: [] }],
};

const NODE_TYPE: NodeTypeDef = { function: 'Makes noise', approach: 'WebAudio', deliverables: 'signal', preconditions: '', category: 'Sound' };

/** A small project on disk (not a git repo). */
async function project(): Promise<{ root: string; store: ProjectStore }> {
  // nested in a private temp folder, so tests can check that nothing escapes the project
  const root = path.join(await tmp('hlg-store-parent-'), 'store proj ü');
  await put(root, '.hlg', serializeHlgYaml(HLG));
  await put(root, 'graphs/main.yml', serializeGraphYaml(OUTPUT_GRAPH));
  await put(root, 'graphs/synth/voice.yml', serializeGraphYaml(graph('voice')));
  await put(root, 'graphs/legacy.yaml', serializeGraphYaml(graph('legacy')));
  await put(root, 'nodes/output.yaml', serializeNodeTypeYaml({ function: 'The app', approach: '', deliverables: '', preconditions: '' }));
  await put(root, 'nodes/audio/osc.yaml', serializeNodeTypeYaml(NODE_TYPE));
  await put(root, 'nodes/audio/dac.yml', serializeNodeTypeYaml({ function: 'out', approach: '', deliverables: '', preconditions: '' }));
  return { root, store: new ProjectStore(root) };
}

async function repoProject(): Promise<{ root: string; store: ProjectStore; git: Git }> {
  const { root, store } = await project();
  const git = new Git(root, { env });
  await git.init();
  await git.commitAll('initial');
  return { root, store, git };
}

function collect(store: ProjectStore): FileChange[][] {
  const events: FileChange[][] = [];
  store.on('files', (changes: FileChange[]) => events.push(changes));
  return events;
}

async function expectStoreError(p: Promise<unknown> | (() => unknown), status: number): Promise<StoreError> {
  let err: unknown;
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    err = e;
  }
  expect(isStoreError(err), `expected StoreError ${status}, got ${String(err)}`).toBe(true);
  expect((err as StoreError).status).toBe(status);
  return err as StoreError;
}

const BAD_NAMES = ['', '../x', '/abs', 'a/../../b', 'a//b', 'with space', 'ünicode', '__proto__', 'a/', '.hidden'];

describe('.hlg', () => {
  it('reads and writes the project marker', async () => {
    const { store, root } = await project();
    expect(await store.readHlg()).toEqual(HLG);
    const events = collect(store);
    const next = { ...HLG, name: 'renamed: "x" ü', main: 'synth/voice' };
    const res = await store.writeHlg(next);
    expect(res.changed).toBe(true);
    expect(await store.readHlg()).toEqual(next);
    expect((await store.readHlgFile()).text).toBe(await fsp.readFile(path.join(root, '.hlg'), 'utf8'));
    expect(events).toEqual([[{ kind: 'project', name: '', event: 'change' }]]);
    expect((await store.writeHlg(next)).changed).toBe(false);
    expect(events).toHaveLength(1);
  });

  it('readHlg → 404 when the project has no .hlg', async () => {
    const store = new ProjectStore(await tmp());
    await expectStoreError(store.readHlg(), 404);
  });

  it('reports yaml diagnostics of a broken .hlg', async () => {
    const { store, root } = await project();
    await fsp.writeFile(path.join(root, '.hlg'), 'name: [broken');
    const res = await store.readHlgFile();
    expect(res.diagnostics.some((d) => d.code === 'yaml-syntax' && d.file === '.hlg')).toBe(true);
  });
});

describe('listing', () => {
  it('lists graphs recursively with both extensions, sorted, ignoring noise', async () => {
    const { store, root } = await project();
    await put(root, 'graphs/.hidden.yml', 'x');
    await put(root, 'graphs/.git/config.yml', 'x');
    await put(root, 'graphs/.main.yml.123.abc.tmp', 'x');
    await put(root, 'graphs/main.yml~', 'x');
    await put(root, 'graphs/README.md', 'x');
    await put(root, 'graphs/bad name.yml', 'x');
    await put(root, 'graphs/ü.yml', 'x');
    await put(root, 'graphs/A.yml', serializeGraphYaml(graph('upper')));
    expect(await store.listGraphs()).toEqual([
      { name: 'A', file: 'graphs/A.yml' },
      { name: 'legacy', file: 'graphs/legacy.yaml' },
      { name: 'main', file: 'graphs/main.yml' },
      { name: 'synth/voice', file: 'graphs/synth/voice.yml' },
    ]);
  });

  it('prefers .yml for graphs and .yaml for node types when both exist', async () => {
    const { store, root } = await project();
    await put(root, 'graphs/main.yaml', serializeGraphYaml(graph('shadow')));
    await put(root, 'nodes/audio/osc.yml', serializeNodeTypeYaml({ ...NODE_TYPE, function: 'shadow' }));
    expect((await store.listGraphs()).filter((e) => e.name === 'main')).toEqual([{ name: 'main', file: 'graphs/main.yml' }]);
    expect((await store.listNodes()).filter((e) => e.name === 'audio/osc')).toEqual([{ name: 'audio/osc', file: 'nodes/audio/osc.yaml' }]);
    expect((await store.readGraph('main'))?.graph.description).toBe('app');
    expect((await store.readNode('audio/osc'))?.nodeType.function).toBe('Makes noise');
  });

  it('lists node types with categories on request', async () => {
    const { store } = await project();
    expect(await store.listNodes()).toEqual([
      { name: 'audio/dac', file: 'nodes/audio/dac.yml' },
      { name: 'audio/osc', file: 'nodes/audio/osc.yaml' },
      { name: 'output', file: 'nodes/output.yaml' },
    ]);
    expect(await store.listNodes({ category: true })).toEqual([
      { name: 'audio/dac', file: 'nodes/audio/dac.yml', category: 'Audio' },
      { name: 'audio/osc', file: 'nodes/audio/osc.yaml', category: 'Sound' },
      { name: 'output', file: 'nodes/output.yaml', category: 'Core' },
    ]);
  });

  it('returns [] when the folders are missing', async () => {
    const store = new ProjectStore(await tmp());
    expect(await store.listGraphs()).toEqual([]);
    expect(await store.listNodes()).toEqual([]);
  });
});

describe('reading', () => {
  it('reads a graph with text, parsed doc and yaml diagnostics', async () => {
    const { store, root } = await project();
    const res = await store.readGraph('main');
    expect(res).toEqual({
      name: 'main',
      file: 'graphs/main.yml',
      text: await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8'),
      graph: OUTPUT_GRAPH,
      diagnostics: [],
    });
    expect((await store.readGraph('legacy'))?.file).toBe('graphs/legacy.yaml');
  });

  it('reads a node type', async () => {
    const { store } = await project();
    const res = await store.readNode('audio/osc');
    expect(res?.nodeType).toEqual(NODE_TYPE);
    expect(res?.file).toBe('nodes/audio/osc.yaml');
    expect(res?.name).toBe('audio/osc');
  });

  it('returns best-effort data plus diagnostics for malformed YAML', async () => {
    const { store, root } = await project();
    await put(root, 'graphs/broken.yml', 'nodes: [');
    const res = await store.readGraph('broken');
    expect(res?.graph).toEqual({ description: '', nodes: [] });
    expect(res?.diagnostics[0]).toMatchObject({ code: 'yaml-syntax', graph: 'broken', file: 'graphs/broken.yml', source: 'yaml' });
  });

  it('returns null for missing entities', async () => {
    const { store } = await project();
    expect(await store.readGraph('nope')).toBeNull();
    expect(await store.readNode('nope/deeper')).toBeNull();
  });

  it.each(BAD_NAMES)('rejects invalid name %j with 400', async (name) => {
    const { store } = await project();
    await expectStoreError(store.readGraph(name), 400);
    await expectStoreError(store.readNode(name), 400);
  });
});

describe('writing', () => {
  it('writes a graph object as canonical YAML to a new .yml (nested folders created)', async () => {
    const { store, root } = await project();
    const events = collect(store);
    const res = await store.writeGraph('new/deep/g', OUTPUT_GRAPH);
    expect(res).toMatchObject({ name: 'new/deep/g', file: 'graphs/new/deep/g.yml', created: true, changed: true });
    const text = await fsp.readFile(path.join(root, 'graphs', 'new', 'deep', 'g.yml'), 'utf8');
    expect(text).toBe(serializeGraphYaml(OUTPUT_GRAPH));
    expect(res.text).toBe(text);
    expect(parseGraphYaml(text).value).toEqual(OUTPUT_GRAPH);
    expect(events).toEqual([[{ kind: 'graph', name: 'new/deep/g', event: 'add' }]]);
    const again = await store.writeGraph('new/deep/g', OUTPUT_GRAPH);
    expect(again).toMatchObject({ created: false, changed: false });
    expect(events).toHaveLength(1);
    await store.writeGraph('new/deep/g', graph('changed'));
    expect(events[1]).toEqual([{ kind: 'graph', name: 'new/deep/g', event: 'change' }]);
  });

  // Windows (spec §10): paths over MAX_PATH (260) — Node's fs uses \\?\ paths internally, git gets
  // core.longpaths=true. The whole cycle through the store: write, list, read, save + commit, delete.
  it('a graph whose file path is longer than 260 characters is written, listed, read, committed and deleted', async () => {
    const { store, git, root } = await repoProject();
    const name = [...Array.from({ length: 7 }, (_, i) => `folder_${i}_with_a_rather_long_name`), 'a_graph_with_a_long_name_too'].join('/');
    const abs = path.join(root, 'graphs', ...name.split('/')) + '.yml';
    expect(abs.length).toBeGreaterThan(260);
    const res = await store.save({ graphs: { [name]: graph('deep ü') } }, git);
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.readFileSync(abs, 'utf8')).toContain('deep ü');
    expect((await store.listGraphs()).map((g) => g.name)).toContain(name);
    expect((await store.readGraph(name))?.graph.description).toBe('deep ü');
    expect(execFileSync('git', ['-c', 'core.longpaths=true', 'ls-files', 'graphs'], { cwd: root, env, encoding: 'utf8' })).toContain(`graphs/${name}.yml`);
    const del = await store.save({ deleted: { graphs: [name] } }, git);
    expect(del.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.existsSync(abs)).toBe(false);
    expect(fs.existsSync(path.join(root, 'graphs', 'folder_0_with_a_rather_long_name'))).toBe(false); // empty folders pruned
    expect(execFileSync('git', ['-c', 'core.longpaths=true', 'status', '--porcelain'], { cwd: root, env, encoding: 'utf8' })).toBe('');
  });

  it('keeps the existing extension', async () => {
    const { store, root } = await project();
    await store.writeGraph('legacy', graph('updated'));
    expect(fs.existsSync(path.join(root, 'graphs', 'legacy.yml'))).toBe(false);
    expect(parseGraphYaml(await fsp.readFile(path.join(root, 'graphs', 'legacy.yaml'), 'utf8')).value.description).toBe('updated');
    await store.writeNode('audio/dac', NODE_TYPE);
    expect(fs.existsSync(path.join(root, 'nodes', 'audio', 'dac.yaml'))).toBe(false);
  });

  it('writes node types as .yaml', async () => {
    const { store, root } = await project();
    const res = await store.writeNode('fx/delay', NODE_TYPE);
    expect(res.file).toBe('nodes/fx/delay.yaml');
    expect(parseNodeTypeYaml(await fsp.readFile(path.join(root, 'nodes', 'fx', 'delay.yaml'), 'utf8')).value).toEqual(NODE_TYPE);
  });

  it('writes valid YAML text verbatim (comments kept)', async () => {
    const { store, root } = await project();
    const text = '# my comment ü\ndescription: hand written\nnodes: []\n';
    await store.writeGraph('hand', text);
    expect(await fsp.readFile(path.join(root, 'graphs', 'hand.yml'), 'utf8')).toBe(text);
    const nodeText = 'Function: capitalised key works\n';
    await store.writeNode('hand', nodeText);
    expect(await fsp.readFile(path.join(root, 'nodes', 'hand.yaml'), 'utf8')).toBe(nodeText);
  });

  it.each([
    ['nodes: [', 'yaml-syntax'],
    ['- a\n- b\n', 'yaml-not-a-mapping'],
    ['description: x\nnodes: 5\n', 'yaml-invalid-nodes'],
  ])('rejects graph text %j with 400 and leaves the file alone', async (text, code) => {
    const { store, root } = await project();
    const before = await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8');
    const err = await expectStoreError(store.writeGraph('main', text), 400);
    expect(err.message).toContain(code);
    expect(err.hint).toBeTruthy();
    expect(await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8')).toBe(before);
  });

  it('rejects broken node type text', async () => {
    const { store } = await project();
    await expectStoreError(store.writeNode('x', 'function: ['), 400);
  });

  it.each([null, 42, [], true])('rejects non-document input %j', async (input) => {
    const { store } = await project();
    await expectStoreError(store.writeGraph('x', input as unknown as GraphDoc), 400);
    await expectStoreError(store.writeNode('x', input as unknown as NodeTypeDef), 400);
  });

  it.each(BAD_NAMES)('rejects invalid name %j without writing anything', async (name) => {
    const { store, root } = await project();
    const parent = path.dirname(root);
    await expectStoreError(store.writeGraph(name, graph('x')), 400);
    await expectStoreError(store.writeNode(name, NODE_TYPE), 400);
    expect(await fsp.readdir(parent)).toEqual([path.basename(root)]);
    expect(fs.existsSync(path.join(root, 'x.yml'))).toBe(false);
  });

  it('coerces sloppy JSON graphs instead of crashing', async () => {
    const { store } = await project();
    await store.writeGraph('sloppy', { description: 5, nodes: [{ id: 'a', type: 'x', action: 1, inputs: [{ name: 'i', connection: 'b.o' }] }] } as unknown as GraphDoc);
    const res = await store.readGraph('sloppy');
    expect(res?.graph.description).toBe('5');
    expect(res?.graph.nodes[0].inputs[0].connection).toEqual(['b.o']);
  });

  it('a folder occupying the file path → 409 with a hint (not a raw EISDIR)', async () => {
    const { store, root } = await project();
    await fsp.mkdir(path.join(root, 'graphs', 'odd.yml', 'inner'), { recursive: true });
    const err = await expectStoreError(store.writeGraph('odd', graph('x')), 409);
    expect(err.message).toContain('graphs/odd.yml');
    expect(err.hint).toBeTruthy();
    await fsp.mkdir(path.join(root, 'nodes', 'odd.yaml'));
    await expectStoreError(store.writeNode('odd', NODE_TYPE), 409);
  });

  it('handles concurrent writes of different graphs into the same new folder', async () => {
    const { store } = await project();
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.writeGraph(`batch/g${i}`, graph(`g${i}`))));
    const names = (await store.listGraphs()).map((e) => e.name).filter((n) => n.startsWith('batch/'));
    expect(names).toHaveLength(20);
  });

  it('records its own writes for echo suppression', async () => {
    const { store, root } = await project();
    const res = await store.writeGraph('echo', graph('e'));
    expect(store.isOwnWrite(path.join(root, 'graphs', 'echo.yml'), res.text)).toBe(true);
    expect(store.isOwnWrite(path.join(root, 'graphs', 'echo.yml'), 'other content')).toBe(false);
  });
});

describe('case-insensitive name collisions (macOS / Windows portability)', () => {
  it('caseCollision: exact names and distinct names are fine; name and folder variants are reported', () => {
    const existing = ['main', 'synth/voice', 'fx/deep/echo'];
    expect(caseCollision('main', existing)).toBeNull();
    expect(caseCollision('mainly', existing)).toBeNull();
    expect(caseCollision('synth', existing)).toBeNull(); // a graph named like a folder is another file
    expect(caseCollision('synth/other', existing)).toBeNull();
    expect(caseCollision('Main', existing)).toEqual({ kind: 'name', existing: 'main', given: 'Main' });
    expect(caseCollision('Synth/other', existing)).toEqual({ kind: 'folder', existing: 'synth', given: 'Synth' });
    expect(caseCollision('fx/Deep/other', existing)).toEqual({ kind: 'folder', existing: 'fx/deep', given: 'fx/Deep' });
    expect(caseCollision('x', [])).toBeNull();
  });

  it.each([
    ['graph', 'Main', 'main'],
    ['graph', 'MAIN', 'main'],
    ['graph', 'synth/Voice', 'synth/voice'],
    ['graph', 'Synth/voice', 'synth/voice'],
    ['graph', 'SYNTH/new-one', 'synth'],
    ['graph', 'Legacy', 'legacy'],
    ['node', 'Output', 'output'],
    ['node', 'audio/OSC', 'audio/osc'],
    ['node', 'Audio/brand-new', 'audio'],
  ] as const)('%s %j → 409 naming %j, nothing written', async (kind, name, existing) => {
    const { store, root } = await project();
    const events = collect(store);
    const before = (await fsp.readdir(root, { recursive: true })).map(String).sort();
    const err = await expectStoreError(kind === 'graph' ? store.writeGraph(name, graph('x')) : store.writeNode(name, NODE_TYPE), 409);
    expect(err.message).toContain(JSON.stringify(existing));
    expect(err.message).toMatch(/only in (upper\/lower )?case/);
    expect(err.hint).toMatch(/macOS|Windows/);
    expect(err.hint).toContain(existing);
    expect((await fsp.readdir(root, { recursive: true })).map(String).sort()).toEqual(before);
    expect(events).toEqual([]);
  });

  it('the exact existing name, new distinct names and the other kind are fine', async () => {
    const { store } = await project();
    expect((await store.writeGraph('main', graph('same name'))).changed).toBe(true);
    expect((await store.writeGraph('synth/voice2', graph('same folder'))).created).toBe(true);
    expect((await store.writeGraph('Output', graph('graphs and node types live apart'))).created).toBe(true);
    expect((await store.writeNode('audio/filter', NODE_TYPE)).created).toBe(true);
    expect((await store.writeGraph('mainly', graph('prefix is not a collision'))).created).toBe(true);
  });

  it('text writes are checked too', async () => {
    const { store } = await project();
    await expectStoreError(store.writeGraph('Main', 'description: x\nnodes: []\n'), 409);
  });

  it('two concurrent creations differing only in case: exactly one wins', async () => {
    const { store } = await project();
    const results = await Promise.allSettled([store.writeGraph('dup', graph('a')), store.writeGraph('Dup', graph('b'))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(failed).toHaveLength(1);
    expect((failed[0].reason as StoreError).status).toBe(409);
    expect((await store.listGraphs()).filter((g) => g.name.toLowerCase() === 'dup')).toHaveLength(1);
  });

  it('save: a new name colliding with an existing one → 409 before anything is written', async () => {
    const { store, git, root } = await repoProject();
    const before = await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8');
    const err = await expectStoreError(store.save({ graphs: { main: graph('changed'), Legacy: graph('clash') }, deleted: { graphs: ['synth/voice'] } }, git), 409);
    expect(err.message).toContain('"legacy"');
    expect(await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(root, 'graphs', 'synth', 'voice.yml'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'graphs', 'Legacy.yml'))).toBe(false);
    expect(rawGit(root, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
  });

  it('save: two new names in one request that differ only in case → 409', async () => {
    const { store, git } = await repoProject();
    await expectStoreError(store.save({ graphs: { 'fx/Echo': graph('a'), 'fx/echo': graph('b') } }, git), 409);
    await expectStoreError(store.save({ nodes: { 'My/type': NODE_TYPE, 'my/other': NODE_TYPE } }, git), 409);
    expect(await store.readGraph('fx/echo')).toBeNull();
  });

  it('save: renaming by case (delete the old spelling + write the new one) works', async () => {
    const { store, git, root } = await repoProject();
    const res = await store.save({ graphs: { Legacy: graph('renamed') }, deleted: { graphs: ['legacy'] } }, git);
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(res.deleted).toEqual(['graphs/legacy.yaml']);
    expect(res.written).toEqual(['graphs/Legacy.yml']);
    expect((await store.listGraphs()).map((g) => g.name)).toContain('Legacy');
    expect(fs.existsSync(path.join(root, 'graphs', 'legacy.yaml'))).toBe(false);
    const folder = await store.save({ graphs: { 'Synth/voice': graph('moved') }, deleted: { graphs: ['synth/voice'] } }, git);
    expect(folder.written).toEqual(['graphs/Synth/voice.yml']);
  });

  // On a case-insensitive disk graphs/legacy.yaml and graphs/Legacy.yml are ONE file: writing the new
  // spelling first and deleting the old one second would delete what was just written.
  it('save: a case-only rename deletes the old spelling BEFORE writing the new one', async () => {
    const { store, git, root } = await repoProject();
    const ops: string[] = [];
    const realRm = fsp.rm;
    const realRename = fsp.rename;
    const rmSpy = vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
      ops.push(`rm ${path.relative(root, String(p)).split(path.sep).join('/')}`);
      return realRm(p, o);
    });
    const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      ops.push(`write ${path.relative(root, String(to)).split(path.sep).join('/')}`);
      return realRename(from, to);
    });
    try {
      await store.save({ graphs: { Legacy: graph('renamed') }, nodes: { 'audio/Osc': NODE_TYPE }, deleted: { graphs: ['legacy'], nodes: ['audio/osc'] } }, git);
    } finally {
      rmSpy.mockRestore();
      renameSpy.mockRestore();
    }
    const at = (op: string) => {
      const i = ops.indexOf(op);
      expect(i, `${op} in ${JSON.stringify(ops)}`).toBeGreaterThanOrEqual(0);
      return i;
    };
    expect(at('rm graphs/legacy.yaml')).toBeLessThan(at('write graphs/Legacy.yml'));
    expect(at('rm nodes/audio/osc.yaml')).toBeLessThan(at('write nodes/audio/Osc.yaml'));
  });

  // git sets core.ignorecase on macOS / Windows; there `git add -A` would stage the deletion of
  // legacy.yaml but skip Legacy.yml — the renamed graph would silently drop out of the history.
  it('save: a case-only rename is committed with core.ignorecase (the new spelling is tracked)', async () => {
    const { store, git, root } = await repoProject();
    execFileSync('git', ['config', 'core.ignorecase', 'true'], { cwd: root, env });
    const res = await store.save({ graphs: { Legacy: graph('renamed'), 'Synth/voice': graph('moved') }, deleted: { graphs: ['legacy', 'synth/voice'] } }, git);
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    const tracked = execFileSync('git', ['ls-files', 'graphs'], { cwd: root, env, encoding: 'utf8' }).trim().split('\n');
    expect(tracked).toContain('graphs/Legacy.yml');
    expect(tracked).toContain('graphs/Synth/voice.yml');
    expect(tracked).not.toContain('graphs/legacy.yaml');
    expect(tracked).not.toContain('graphs/synth/voice.yml');
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: root, env, encoding: 'utf8' })).toBe('');
  });

  it('a direct delete (agent DELETE) followed by a save with the new spelling is committed as a rename too', async () => {
    const { store, git, root } = await repoProject();
    execFileSync('git', ['config', 'core.ignorecase', 'true'], { cwd: root, env });
    await store.deleteGraph('synth/voice');
    await store.writeGraph('synth/Voice', graph('renamed'));
    await store.save({ graphs: { main: OUTPUT_GRAPH } }, git);
    const tracked = execFileSync('git', ['ls-files', 'graphs'], { cwd: root, env, encoding: 'utf8' }).trim().split('\n');
    expect(tracked).toContain('graphs/synth/Voice.yml');
    expect(tracked).not.toContain('graphs/synth/voice.yml');
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: root, env, encoding: 'utf8' })).toBe('');
  });

  // Runs for real where the temp folder is case-insensitive (macOS, Windows); skipped on Linux.
  it.runIf(tmpIsCaseInsensitive())('save: a case-only rename on a real case-insensitive disk keeps the file', async () => {
    const { store, git, root } = await repoProject();
    const res = await store.save({ graphs: { Legacy: graph('renamed') }, deleted: { graphs: ['legacy'] } }, git);
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.readdirSync(path.join(root, 'graphs'))).toContain('Legacy.yml');
    expect((await store.readGraph('Legacy'))?.graph.description).toBe('renamed');
    expect(execFileSync('git', ['ls-files', 'graphs'], { cwd: root, env, encoding: 'utf8' })).toContain('graphs/Legacy.yml');
  });

  // The same for a FOLDER whose case changes (synth/voice → Synth/voice): the old folder must really go
  // (pruned once empty), or the new file would land in `synth/` on a case-insensitive disk.
  it.runIf(tmpIsCaseInsensitive())('save: a case-only rename of a folder on a real case-insensitive disk renames the folder, in git too', async () => {
    const { store, git, root } = await repoProject();
    const res = await store.save({ graphs: { 'Synth/Voice': graph('moved') }, deleted: { graphs: ['synth/voice'] } }, git);
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.readdirSync(path.join(root, 'graphs'))).toContain('Synth');
    expect(fs.readdirSync(path.join(root, 'graphs'))).not.toContain('synth');
    expect(fs.readdirSync(path.join(root, 'graphs', 'Synth'))).toEqual(['Voice.yml']);
    expect((await store.readGraph('Synth/Voice'))?.graph.description).toBe('moved');
    expect((await store.listGraphs()).map((g) => g.name)).toContain('Synth/Voice');
    expect((await store.listGraphs()).map((g) => g.name)).not.toContain('synth/voice');
    const tracked = execFileSync('git', ['ls-files', 'graphs'], { cwd: root, env, encoding: 'utf8' }).trim().split('\n');
    expect(tracked).toContain('graphs/Synth/Voice.yml');
    expect(tracked).not.toContain('graphs/synth/voice.yml');
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: root, env, encoding: 'utf8' })).toBe('');
  });

  it.runIf(!tmpIsCaseInsensitive())('(counterpart on a case-sensitive disk) the temp folder really is case-sensitive here, so the real-disk rename tests above are covered by the simulated ones', () => {
    expect(tmpIsCaseInsensitive()).toBe(false);
  });
});

describe('entities are found by their exact spelling (also on a case-insensitive disk: Windows, macOS)', () => {
  it('a case variant of an existing name reads as missing, and deleting it deletes nothing', async () => {
    const { store, root } = await project();
    const before = fs.readFileSync(path.join(root, 'graphs', 'main.yml'), 'utf8');
    expect(await store.readGraph('Main')).toBeNull();
    expect(await store.readGraph('MAIN')).toBeNull();
    expect(await store.deleteGraph('Main')).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'graphs', 'main.yml'), 'utf8')).toBe(before);
    expect((await store.readGraph('main'))?.graph).toBeDefined();
  });
});

describe('names Windows cannot store (reserved device names, folders ending in a dot) — refused at create time on every platform', () => {
  it.each([
    ['graph', 'con'],
    ['graph', 'Aux'],
    ['graph', 'synth/nul'],
    ['graph', 'com1.v2'],
    ['graph', 'fx./echo'],
    ['node', 'lpt1'],
    ['node', 'audio/prn'],
  ] as const)('%s %j → 400 with a hint, nothing written', async (kind, name) => {
    const { store, root } = await project();
    const before = fs.readdirSync(path.join(root, kind === 'graph' ? 'graphs' : 'nodes')).sort();
    const err = await expectStoreError(kind === 'graph' ? store.writeGraph(name, graph('x')) : store.writeNode(name, NODE_TYPE), 400);
    expect(err.message).toMatch(/Windows/);
    expect(err.hint).toMatch(/Windows/);
    expect(fs.readdirSync(path.join(root, kind === 'graph' ? 'graphs' : 'nodes')).sort()).toEqual(before);
  });

  it('save: a non-portable new name → 400 before anything is written or committed', async () => {
    const { store, git, root } = await repoProject();
    const head = await git.head();
    const mainBefore = fs.readFileSync(path.join(root, 'graphs', 'main.yml'), 'utf8');
    await expectStoreError(store.save({ graphs: { main: graph('changed'), 'fx/aux': graph('x') } }, git), 400);
    await expectStoreError(store.save({ nodes: { con: NODE_TYPE } }, git), 400);
    expect(fs.readFileSync(path.join(root, 'graphs', 'main.yml'), 'utf8')).toBe(mainBefore);
    expect(await git.head()).toBe(head);
  });

  it('look-alikes stay valid: console, auxiliary, com10, x.con, _con', async () => {
    const { store } = await project();
    for (const name of ['console', 'auxiliary', 'com10', 'x.con', '_con', 'nul-bus']) {
      await store.writeGraph(name, graph(name));
      expect((await store.readGraph(name))?.graph.description, name).toBe(name);
    }
  });

  it('an existing file with such a name (made elsewhere) can still be read, updated and deleted', async () => {
    const { store, root } = await project();
    // (Node can create it even on Windows — its fs uses \\?\ paths — but Explorer, git and editors cannot)
    await put(root, 'graphs/aux.yml', 'description: legacy\nnodes: []\n');
    expect((await store.readGraph('aux'))?.graph.description).toBe('legacy');
    await store.writeGraph('aux', graph('updated'));
    expect((await store.readGraph('aux'))?.graph.description).toBe('updated');
    expect(await store.deleteGraph('aux')).toEqual(['graphs/aux.yml']);
  });
});

// A graph / node type / .hlg file the server cannot replace or delete (spec §10): on Windows another program
// holding it open (an editor, OneDrive, a virus scan — past the ~2.8 s of retries), on POSIX missing write
// permission. That is the user's environment, not a halugraph bug: a StoreError naming the file and what
// to do — never "internal error … This is a halugraph bug".
describe('files another program holds or protects → a StoreError naming the file (never "internal error")', () => {
  it.each([
    ['EBUSY', 'win32', 409, /another program/],
    ['EPERM', 'win32', 409, /another program/],
    ['EACCES', 'win32', 409, /another program/],
    ['EBUSY', 'linux', 409, /another program/],
    ['EACCES', 'linux', 500, /permission/],
    ['EPERM', 'darwin', 500, /permission/],
    ['EROFS', 'linux', 500, /read-only/],
    // *(M7)* a full disk / quota (spec §5.3, §13.5)
    ['ENOSPC', 'linux', 507, /the disk is full/],
    ['EDQUOT', 'linux', 507, /the disk is full/],
    ['ENOSPC', 'win32', 507, /the disk is full/],
  ] as const)('fileAccessProblem(%s, %s) → %i', (code, platform, status, text) => {
    const p = fileAccessProblem(code, 'graphs/a b/main.yml', 'write', platform);
    expect(p?.status).toBe(status);
    expect(p?.message).toMatch(/graphs\/a b\/main\.yml/);
    expect(p?.message).toMatch(text);
    expect(p?.hint).toBeTruthy();
    expect(fileAccessProblem(code, 'graphs/x.yml', 'delete', platform)?.message).toMatch(/^cannot delete graphs\/x\.yml/);
  });

  it.each(['ENOENT', 'EISDIR', 'EFBIG', undefined])('fileAccessProblem(%s) → null (other errors keep their own handling)', (code) => {
    expect(fileAccessProblem(code, 'graphs/x.yml', 'write', 'win32')).toBeNull();
  });

  it('a write whose rename keeps failing with EBUSY → 409 naming the file, the file untouched, no temp file left', async () => {
    const { store, root } = await project();
    const target = path.join(root, 'graphs', 'main.yml');
    const before = await fsp.readFile(target, 'utf8');
    const realRename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === target) throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
      return realRename(from, to);
    });
    try {
      const err = await expectStoreError(store.writeGraph('main', graph('new')), 409);
      expect(err.message).toBe('cannot write graphs/main.yml: another program is holding the file (EBUSY)');
      expect(err.hint).toMatch(/[Cc]lose/);
      const saved = await store.save({ graphs: { main: graph('newer') } }, new Git(root, { env })).catch((e: unknown) => e);
      expect(isStoreError(saved) && saved.status).toBe(409);
    } finally {
      spy.mockRestore();
    }
    expect(await fsp.readFile(target, 'utf8')).toBe(before);
    expect((await fsp.readdir(path.join(root, 'graphs'))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('(M7) a write that fails with ENOSPC → 507 "the disk is full" naming the file; a save too; nothing half-written', async () => {
    const { store, root } = await project();
    const target = path.join(root, 'graphs', 'main.yml');
    const before = await fsp.readFile(target, 'utf8');
    const realRename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === target) throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' });
      return realRename(from, to);
    });
    try {
      const err = await expectStoreError(store.writeGraph('main', graph('new')), 507);
      expect(err.message).toBe('cannot write graphs/main.yml: the disk is full (ENOSPC)');
      expect(err.hint).toBe(DISK_FULL_HINT);
      expect(err.hint).toMatch(/^the disk is full/);
      await expectStoreError(store.save({ graphs: { main: graph('newer') } }, new Git(root, { env })), 507);
    } finally {
      spy.mockRestore();
    }
    expect(await fsp.readFile(target, 'utf8')).toBe(before);
  });

  it('(M7) a save whose git commit runs out of space (EDQUOT / "No space left on device") → 507 with the disk-full hint', async () => {
    const { store, root } = await project();
    for (const failure of [
      new GitError('git commit failed (exit 128): fatal: unable to write new index file', 128, 'error: unable to write file .git/objects/ab/cd: No space left on device\nfatal: unable to write new index file', ['commit']),
      Object.assign(new Error('EDQUOT: disk quota exceeded, write'), { code: 'EDQUOT' }),
    ]) {
      const git = new Git(root, { env });
      vi.spyOn(git, 'commitAll').mockRejectedValue(failure);
      const err = await expectStoreError(store.save({ graphs: { [`g${Math.random().toString(16).slice(2, 6)}`]: graph('x') } }, git), 507);
      expect(err.message).toMatch(/the disk is full/);
      expect(err.hint).toBe(DISK_FULL_HINT);
    }
    // any other commit failure stays a 500
    const git = new Git(root, { env });
    vi.spyOn(git, 'commitAll').mockRejectedValue(new GitError('git commit failed (exit 1): hook declined', 1, 'hook declined', ['commit']));
    await expectStoreError(store.save({ graphs: { other: graph('x') } }, git), 500);
  });

  it('(M7) isDiskFullError: codes and git texts; nothing else', () => {
    expect(isDiskFullError(Object.assign(new Error('x'), { code: 'ENOSPC' }))).toBe(true);
    expect(isDiskFullError(Object.assign(new Error('x'), { code: 'EDQUOT' }))).toBe(true);
    expect(isDiskFullError(new GitError('failed', 128, 'fatal: write error: No space left on device', []))).toBe(true);
    expect(isDiskFullError(new Error('Disk quota exceeded'))).toBe(true);
    expect(isDiskFullError(new Error('ENOSPC: no space left on device, copyfile'))).toBe(true);
    for (const v of [new Error('EBUSY'), Object.assign(new Error('x'), { code: 'EACCES' }), null, undefined, 'ENOSPC', 42, {}]) expect(isDiskFullError(v)).toBe(false);
  });

  it('a delete that keeps failing with EBUSY → 409 "cannot delete …"', async () => {
    const { store, root } = await project();
    const target = path.join(root, 'graphs', 'legacy.yaml');
    const realRm = fsp.rm.bind(fsp);
    const spy = vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
      if (String(p) === target) throw Object.assign(new Error('EBUSY: resource busy or locked, unlink'), { code: 'EBUSY' });
      return realRm(p, o);
    });
    try {
      const err = await expectStoreError(store.deleteGraph('legacy'), 409);
      expect(err.message).toBe('cannot delete graphs/legacy.yaml: another program is holding the file (EBUSY)');
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(target)).toBe(true);
  });

  // POSIX: a folder without write permission (root ignores permissions: skipped there, named). Windows
  // counterpart: the EPERM / EACCES rows above (there those codes mean "held by another program").
  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('POSIX: a graphs folder without write permission → 500 naming the file and the permission problem', async () => {
    const { store, root } = await project();
    await fsp.chmod(path.join(root, 'graphs'), 0o555);
    try {
      const err = await expectStoreError(store.writeGraph('main', graph('new')), 500);
      expect(err.message).toMatch(/^cannot write graphs\/main\.yml: permission denied \(EACCES\)/);
      expect(err.hint).toMatch(/permission/);
    } finally {
      await fsp.chmod(path.join(root, 'graphs'), 0o755);
    }
  });
});

describe('deleting', () => {
  it('deletes both extensions, prunes empty folders up to graphs/, emits unlink', async () => {
    const { store, root } = await project();
    await put(root, 'graphs/a/b/c.yml', 'description: x\n');
    await put(root, 'graphs/a/b/c.yaml', 'description: y\n');
    await put(root, 'graphs/a/keep.yml', 'description: k\n');
    const events = collect(store);
    expect(await store.deleteGraph('a/b/c')).toEqual(['graphs/a/b/c.yml', 'graphs/a/b/c.yaml']);
    expect(fs.existsSync(path.join(root, 'graphs', 'a', 'b'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'graphs', 'a', 'keep.yml'))).toBe(true);
    expect(events).toEqual([[{ kind: 'graph', name: 'a/b/c', event: 'unlink' }]]);
    expect(store.isOwnWrite(path.join(root, 'graphs', 'a', 'b', 'c.yml'), null)).toBe(true);
  });

  it('never removes graphs/ or nodes/ themselves', async () => {
    const { store, root } = await project();
    for (const g of await store.listGraphs()) await store.deleteGraph(g.name);
    for (const n of await store.listNodes()) await store.deleteNode(n.name);
    expect(fs.existsSync(path.join(root, 'graphs'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'nodes'))).toBe(true);
    expect(await store.listGraphs()).toEqual([]);
  });

  it('returns [] for missing entities and 400 for invalid names', async () => {
    const { store } = await project();
    const events = collect(store);
    expect(await store.deleteGraph('nope')).toEqual([]);
    expect(await store.deleteNode('nope')).toEqual([]);
    expect(events).toEqual([]);
    for (const name of BAD_NAMES) await expectStoreError(store.deleteGraph(name), 400);
  });
});

describe('echo suppression bookkeeping', () => {
  it('ownWriteVersion moves with every own write / delete of a path (and only of that path)', async () => {
    const { root, store } = await project();
    const file = path.join(root, 'graphs', 'ver.yml');
    const other = path.join(root, 'graphs', 'other.yml');
    expect(store.ownWriteVersion(file)).toBe(0);
    await store.writeGraph('ver', graph('a'));
    const v1 = store.ownWriteVersion(file);
    expect(v1).toBeGreaterThan(0);
    await store.writeGraph('ver', graph('a')); // unchanged content: not written, not recorded
    expect(store.ownWriteVersion(file)).toBe(v1);
    await store.writeGraph('ver', graph('b'));
    const v2 = store.ownWriteVersion(file);
    expect(v2).not.toBe(v1);
    expect(store.ownWriteVersion(path.join(root, 'graphs', '.', 'ver.yml'))).toBe(v2);
    await store.writeGraph('other', graph('x'));
    expect(store.ownWriteVersion(file)).toBe(v2);
    expect(store.ownWriteVersion(other)).toBeGreaterThan(0);
    await store.deleteGraph('ver');
    expect(store.ownWriteVersion(file)).not.toBe(v2);
  });

  it('isWriting: true while an own write / delete is recorded but not done, false once it settled (also on failure)', async () => {
    const { root, store } = await project();
    const file = path.join(root, 'graphs', 'flight.yml');
    await store.writeGraph('flight', graph('x'));
    expect(store.isWriting(file)).toBe(false);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const realRm = fsp.rm.bind(fsp);
    const spy = vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
      if (String(p) === file) {
        await held;
        throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' });
      }
      return realRm(p, o);
    });
    try {
      const deleting = store.deleteGraph('flight');
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      expect(store.isWriting(file)).toBe(true);
      expect(store.isWriting(path.join(root, 'graphs', '..', 'graphs', 'flight.yml'))).toBe(true);
      expect(store.isWriting(path.join(root, 'graphs', 'other.yml'))).toBe(false);
      release();
      await expect(deleting).rejects.toThrow(/EACCES/);
      expect(store.isWriting(file)).toBe(false);
    } finally {
      release();
      spy.mockRestore();
    }
    // concurrent own writes of one path: in flight until the last one settled
    const a = store.writeGraph('flight', graph('a'));
    const b = store.writeGraph('flight', graph('b'));
    await Promise.all([a, b]);
    expect(store.isWriting(file)).toBe(false);
  });

  it('matches the same content within the window only', () => {
    let now = 1000;
    const store = new ProjectStore('/tmp/x', { clock: () => now, echoWindowMs: 2000 });
    store.recordOwnWrite('/tmp/x/graphs/a.yml', 'abc');
    expect(store.isOwnWrite('/tmp/x/graphs/a.yml', 'abc')).toBe(true);
    expect(store.isOwnWrite('/tmp/x/graphs/../graphs/a.yml', Buffer.from('abc'))).toBe(true);
    expect(store.isOwnWrite('/tmp/x/graphs/a.yml', 'abcd')).toBe(false);
    expect(store.isOwnWrite('/tmp/x/graphs/a.yml', null)).toBe(false);
    expect(store.isOwnWrite('/tmp/x/graphs/b.yml', 'abc')).toBe(false);
    now += 2000;
    expect(store.isOwnWrite('/tmp/x/graphs/a.yml', 'abc')).toBe(true);
    now += 1;
    expect(store.isOwnWrite('/tmp/x/graphs/a.yml', 'abc')).toBe(false);
  });

  it('remembers every own write of a path within the window (a watcher may read between two quick writes)', () => {
    let now = 0;
    const store = new ProjectStore('/tmp/x', { clock: () => now });
    store.recordOwnWrite('/tmp/x/a', 'one');
    now = 500;
    store.recordOwnWrite('/tmp/x/a', 'two');
    expect(store.isOwnWrite('/tmp/x/a', 'two')).toBe(true);
    expect(store.isOwnWrite('/tmp/x/a', 'one')).toBe(true); // stale read of the first write
    expect(store.isOwnWrite('/tmp/x/a', null)).toBe(false);
    now = 1000;
    store.recordOwnWrite('/tmp/x/a', null);
    store.recordOwnWrite('/tmp/x/a', 'three'); // delete + re-create: the late unlink event is still ours
    expect(store.isOwnWrite('/tmp/x/a', null)).toBe(true);
    expect(store.isOwnWrite('/tmp/x/a', 'three')).toBe(true);
    expect(store.isOwnWrite('/tmp/x/a', 'someone else')).toBe(false);
    now = 2001; // 'one' is out of the window, 'two' (at 500) is not
    expect(store.isOwnWrite('/tmp/x/a', 'one')).toBe(false);
    expect(store.isOwnWrite('/tmp/x/a', 'two')).toBe(true);
    now = 2501;
    expect(store.isOwnWrite('/tmp/x/a', 'two')).toBe(false);
    expect(store.isOwnWrite('/tmp/x/a', 'three')).toBe(true);
  });

  it('isLatestOwnWrite: only the last own write of a path is the state the server left there', () => {
    let now = 0;
    const store = new ProjectStore('/tmp/x', { clock: () => now });
    expect(store.isLatestOwnWrite('/tmp/x/a', 'one')).toBe(false);
    expect(store.isLatestOwnWrite('/tmp/x/a', null)).toBe(false);
    store.recordOwnWrite('/tmp/x/a', 'one');
    expect(store.isLatestOwnWrite('/tmp/x/a', 'one')).toBe(true);
    now = 100;
    store.recordOwnWrite('/tmp/x/a', 'two');
    expect(store.isLatestOwnWrite('/tmp/x/a', 'one')).toBe(false); // an older write: an echo, but no longer the state
    expect(store.isLatestOwnWrite('/tmp/x/./a', Buffer.from('two'))).toBe(true);
    store.recordOwnWrite('/tmp/x/a', null);
    expect(store.isLatestOwnWrite('/tmp/x/a', null)).toBe(true);
    expect(store.isLatestOwnWrite('/tmp/x/a', 'two')).toBe(false);
    // a re-check shortly after the window closed still knows the latest write (writes of other paths prune)
    now = 2150;
    store.recordOwnWrite('/tmp/x/b', 'other');
    expect(store.isOwnWrite('/tmp/x/a', null)).toBe(false);
    expect(store.isLatestOwnWrite('/tmp/x/a', null)).toBe(true);
    now = 10_000;
    store.recordOwnWrite('/tmp/x/b', 'later');
    expect(store.isLatestOwnWrite('/tmp/x/a', null)).toBe(false);
  });

  it('keeps the bookkeeping bounded under many writes of one path', () => {
    const store = new ProjectStore('/tmp/x', { clock: () => 0 });
    for (let i = 0; i < 10_000; i++) store.recordOwnWrite('/tmp/x/a', `v${i}`);
    expect(store.isOwnWrite('/tmp/x/a', 'v9999')).toBe(true);
    expect(store.isOwnWrite('/tmp/x/a', 'v9990')).toBe(true);
    expect(store.isOwnWrite('/tmp/x/a', 'v0')).toBe(false); // dropped: only the most recent ones are kept
  });
});

describe('loadContext / loadAll / validate', () => {
  it('loads every graph and node type plus the main graph name', async () => {
    const { store } = await project();
    const { ctx, diagnostics } = await store.loadContext();
    expect(Object.keys(ctx.graphs).sort()).toEqual(['legacy', 'main', 'synth/voice']);
    expect(Object.keys(ctx.nodeTypes).sort()).toEqual(['audio/dac', 'audio/osc', 'output']);
    expect(ctx.main).toBe('main');
    expect(ctx.graphs.main).toEqual(OUTPUT_GRAPH);
    expect(diagnostics).toEqual([]);
  });

  it('reports yaml problems and ignored files as diagnostics', async () => {
    const { store, root } = await project();
    await put(root, 'graphs/broken.yml', 'nodes: [');
    await put(root, 'graphs/bad name.yml', 'description: x\n');
    await put(root, 'graphs/main.yaml', 'description: shadow\n');
    await put(root, 'nodes/broken.yaml', 'function: [');
    const { ctx, diagnostics } = await store.loadContext();
    expect(ctx.graphs.broken).toEqual({ description: '', nodes: [] });
    const codes = diagnostics.map((d) => `${d.source}:${d.code}:${d.file}`);
    expect(codes).toContain('yaml:yaml-syntax:graphs/broken.yml');
    expect(codes).toContain('yaml:yaml-syntax:nodes/broken.yaml');
    expect(codes).toContain('server:invalid-file-name:graphs/bad name.yml');
    expect(codes).toContain('server:duplicate-file:graphs/main.yaml');
    for (const d of diagnostics.filter((x) => x.source === 'server')) {
      expect(d.id).toBe(`server:${d.code}:${d.file}`);
      expect(d.severity).toBe('warning');
      expect(d.message.length).toBeGreaterThan(10);
    }
  });

  it('works without .hlg (error diagnostic, no main)', async () => {
    const { store, root } = await project();
    await fsp.rm(path.join(root, '.hlg'));
    const { ctx, diagnostics } = await store.loadContext();
    expect(ctx.main).toBeUndefined();
    expect(diagnostics.map((d) => d.code)).toContain('missing-hlg');
    const all = await store.loadAll();
    expect(all.hlg.main).toBe('main');
    expect(all.hlg.name).toBe(path.basename(root));
  });

  it('loadAll returns hlg + text/parsed/diagnostics for every file', async () => {
    const { store, root } = await project();
    const all = await store.loadAll();
    expect(all.hlg).toEqual(HLG);
    expect(Object.keys(all.graphs).sort()).toEqual(['legacy', 'main', 'synth/voice']);
    expect(all.graphs.main).toEqual({ file: 'graphs/main.yml', text: await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8'), graph: OUTPUT_GRAPH, diagnostics: [] });
    expect(all.nodes['audio/osc'].nodeType).toEqual(NODE_TYPE);
    expect(all.nodes['audio/dac'].file).toBe('nodes/audio/dac.yml');
  });

  it('validate() combines yaml, server and validator diagnostics; validate(graph) narrows them', async () => {
    const { store, root } = await project();
    await store.writeGraph('main', {
      description: 'uses voice',
      nodes: [
        ...OUTPUT_GRAPH.nodes,
        { id: 'v', type: 'subgraph', graph: 'synth/voice', action: 'x', inputs: [], outputs: [] },
        { id: 'o', type: 'audio/osc', action: '', inputs: [], outputs: [] },
      ],
    });
    await store.writeGraph('synth/voice', { description: 'v', nodes: [{ id: 'u', type: 'unknown/type', action: 'x', inputs: [], outputs: [] }] });
    await store.writeGraph('legacy', { description: 'l', nodes: [{ id: 'z', type: 'also/unknown', action: 'x', inputs: [], outputs: [] }] });
    await put(root, 'nodes/audio/osc.yaml', 'function: [');
    const all = await store.validate();
    expect(all.some((d) => d.code === 'unknown-type' && d.graph === 'legacy')).toBe(true);
    const main = await store.validate('main');
    expect(main.some((d) => d.code === 'unknown-type' && d.graph === 'synth/voice')).toBe(true); // dependency
    expect(main.some((d) => d.code === 'yaml-syntax' && d.nodeType === 'audio/osc')).toBe(true); // used type
    expect(main.some((d) => d.graph === 'legacy')).toBe(false);
  });

  it('validate(graph): invalid name → 400, unknown graph → 404 (with the existing graphs as hint)', async () => {
    const { store } = await project();
    for (const name of BAD_NAMES) await expectStoreError(store.validate(name), 400);
    const err = await expectStoreError(store.validate('nope'), 404);
    expect(err.hint).toContain('main');
  });

  it('server diagnostics name their graph / node type, so validate(graph) drops unrelated ones', async () => {
    const { store, root } = await project();
    await put(root, 'graphs/legacy.yml', serializeGraphYaml(graph('legacy twin'))); // legacy.yaml is now the duplicate
    await put(root, 'nodes/output.yml', 'function: twin\n');
    const { diagnostics } = await store.loadContext();
    expect(diagnostics.find((d) => d.code === 'duplicate-file' && d.file === 'graphs/legacy.yaml')).toMatchObject({ graph: 'legacy' });
    expect(diagnostics.find((d) => d.code === 'duplicate-file' && d.file === 'nodes/output.yml')).toMatchObject({ nodeType: 'output' });
    const main = await store.validate('main');
    expect(main.some((d) => d.code === 'duplicate-file' && d.graph === 'legacy')).toBe(false); // unrelated graph
    expect(main.some((d) => d.code === 'duplicate-file' && d.nodeType === 'output')).toBe(true); // used by main
  });

  it('diagnosticsForGraph keeps project-level diagnostics and survives subgraph cycles', () => {
    const ctx = {
      graphs: {
        a: { description: '', nodes: [{ id: 's', type: 'subgraph', graph: 'b', action: '', inputs: [], outputs: [] }] },
        b: { description: '', nodes: [{ id: 's', type: 'subgraph', graph: 'a', action: '', inputs: [], outputs: [] }] },
        c: { description: '', nodes: [] },
      },
      nodeTypes: {},
    };
    const diags = [
      { id: '1', severity: 'error' as const, code: 'x', message: 'm', source: 'validator' as const, graph: 'b' },
      { id: '2', severity: 'error' as const, code: 'x', message: 'm', source: 'validator' as const, graph: 'c' },
      { id: '3', severity: 'error' as const, code: 'x', message: 'm', source: 'server' as const, file: '.hlg' },
    ];
    expect(diagnosticsForGraph(diags, ctx, 'a').map((d) => d.id)).toEqual(['1', '3']);
  });

  it('reads the seeded real template without yaml problems', async () => {
    const root = path.join(await tmp(), 'seeded');
    await initProject(root, { git: { env } });
    const store = new ProjectStore(root);
    const { ctx, diagnostics } = await store.loadContext();
    expect(diagnostics).toEqual([]);
    expect(ctx.main).toBe('main');
    expect(ctx.graphs.main).toBeDefined();
    expect(Object.keys(ctx.nodeTypes)).toContain('output');
    const errors = (await store.validate()).filter((d) => d.severity === 'error');
    expect(errors).toEqual([]);
  });
});

describe('saveMessage', () => {
  it('summarizes the request per spec §5.4', () => {
    expect(saveMessage({ graphs: { 'synth/voice': graph(''), main: graph('') }, nodes: { 'ui/slider': NODE_TYPE } })).toBe('Save: graphs main, synth/voice; nodes ui/slider');
    expect(saveMessage({ deleted: { graphs: ['old'], nodes: ['x/y'] }, hlg: HLG })).toBe('Save: deleted graphs old; deleted nodes x/y; project settings');
    expect(saveMessage({})).toBe('Save');
    expect(saveMessage({ message: '  custom ü  ' })).toBe('custom ü');
    expect(saveMessage({ message: '   ', graphs: { a: graph('') } })).toBe('Save: graphs a');
  });

  it('does not claim deletions that save skips (a name that is also written)', () => {
    expect(saveMessage({ graphs: { a: graph('') }, deleted: { graphs: ['a', 'b'] } })).toBe('Save: graphs a; deleted graphs b');
    expect(saveMessage({ nodes: { x: NODE_TYPE }, deleted: { nodes: ['x'] } })).toBe('Save: nodes x');
  });

  it('truncates long lists', () => {
    const graphs = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`g${String(i).padStart(2, '0')}`, graph('')]));
    expect(saveMessage({ graphs })).toBe('Save: graphs g00, g01, g02, g03, g04, g05, g06, g07 (+4 more)');
  });
});

describe('save', () => {
  it('writes, deletes, commits with the default message and reports files', async () => {
    const { store, root, git } = await repoProject();
    const saved: SaveResponse[] = [];
    store.on('saved', (res: SaveResponse) => saved.push(res));
    const filesEvents = collect(store);
    const res = await store.save(
      {
        graphs: { main: graph('new main'), 'fresh/one': graph('fresh') },
        nodes: { 'audio/osc': { ...NODE_TYPE, function: 'changed' } },
        deleted: { graphs: ['legacy'], nodes: ['audio/dac'] },
        hlg: { ...HLG, description: 'changed' },
      },
      git,
    );
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(res.message).toBe('Save: graphs fresh/one, main; nodes audio/osc; deleted graphs legacy; deleted nodes audio/dac; project settings');
    expect(res.written.sort()).toEqual(['.hlg', 'graphs/fresh/one.yml', 'graphs/main.yml', 'nodes/audio/osc.yaml']);
    expect(res.deleted.sort()).toEqual(['graphs/legacy.yaml', 'nodes/audio/dac.yml']);
    expect(rawGit(root, 'log', '-1', '--format=%s').trim()).toBe(res.message);
    expect(rawGit(root, 'status', '--porcelain')).toBe('');
    expect((await store.readGraph('main'))?.graph.description).toBe('new main');
    expect(await store.readGraph('legacy')).toBeNull();
    expect((await store.readHlg()).description).toBe('changed');
    expect(saved).toEqual([res]);
    expect(filesEvents).toEqual([]); // saves are announced via 'saved', not 'files'
  });

  it('a partial hlg is merged into the existing .hlg: only the given fields change', async () => {
    const { store, git, root } = await repoProject();
    const res = await store.save({ hlg: { main: 'synth/voice' } }, git);
    expect(res.written).toEqual(['.hlg']);
    expect(res.message).toBe('Save: project settings');
    expect(await store.readHlg()).toEqual({ ...HLG, main: 'synth/voice' });
    await store.save({ hlg: { description: '' } }, git);
    expect(await store.readHlg()).toEqual({ ...HLG, main: 'synth/voice', description: '' });
    const nothing = await store.save({ hlg: {} }, git);
    expect(nothing).toMatchObject({ commit: null, written: [] });
    expect(await store.readHlg()).toEqual({ ...HLG, main: 'synth/voice', description: '' });
    expect(rawGit(root, 'status', '--porcelain')).toBe('');
  });

  it('a partial hlg keeps unknown keys of the file; undefined fields count as not given', async () => {
    const { store, git, root } = await repoProject();
    await fsp.appendFile(path.join(root, '.hlg'), 'theme: dark\n');
    await store.save({ hlg: { name: 'Renamed ✨', description: undefined } as Partial<HlgFile> }, git);
    const hlg = await store.readHlg();
    expect(hlg).toMatchObject({ name: 'Renamed ✨', description: 'd', main: 'main', created: HLG.created });
    expect(hlg.extra).toEqual({ theme: 'dark' });
    expect(await fsp.readFile(path.join(root, '.hlg'), 'utf8')).toMatch(/^theme: dark$/m);
  });

  it('a partial hlg without an existing .hlg starts from the defaults', async () => {
    const { store, git, root } = await repoProject();
    await fsp.rm(path.join(root, '.hlg'));
    await store.save({ hlg: { main: 'synth/voice' } }, git);
    const hlg = await store.readHlg();
    expect(hlg).toMatchObject({ name: path.basename(root), main: 'synth/voice', description: '' });
    expect(hlg.halugraph).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('returns commit null and writes nothing when nothing changed', async () => {
    const { store, git, root } = await repoProject();
    const before = fs.statSync(path.join(root, 'graphs', 'main.yml')).mtimeMs;
    const res = await store.save({ graphs: { main: OUTPUT_GRAPH } }, git);
    expect(res).toEqual({ commit: null, message: 'Save: graphs main', written: [], deleted: [] });
    expect(fs.statSync(path.join(root, 'graphs', 'main.yml')).mtimeMs).toBe(before);
  });

  it('commits external changes too (git add -A) and uses a custom message', async () => {
    const { store, git, root } = await repoProject();
    await put(root, 'agents/notes/idea.md', 'agent wrote this');
    const res = await store.save({ message: 'my message ü\n\nbody' }, git);
    expect(res.commit).not.toBeNull();
    expect((await git.log(1))[0].message).toBe('my message ü\n\nbody');
    expect(rawGit(root, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe('agents/notes/idea.md');
  });

  it('validates everything before writing anything', async () => {
    const { store, git, root } = await repoProject();
    const before = await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8');
    for (const req of [
      { graphs: { main: graph('x'), '../evil': graph('y') } },
      { graphs: { main: graph('x') }, nodes: { 'bad name': NODE_TYPE } },
      { graphs: { main: graph('x') }, deleted: { graphs: ['/abs'] } },
      { graphs: { main: graph('x') }, deleted: { nodes: [42 as unknown as string] } },
      { graphs: [] as unknown as Record<string, GraphDoc> },
      { graphs: { main: null as unknown as GraphDoc } },
      { deleted: { graphs: 'main' as unknown as string[] } },
      { hlg: 'x' as unknown as HlgFile },
    ]) {
      await expectStoreError(store.save(req, git), 400);
    }
    expect(await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(path.dirname(root), 'evil.yml')) || fs.existsSync(path.join(root, 'evil.yml'))).toBe(false);
    expect(rawGit(root, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
  });

  describe('with a base: what the sender last saw on disk (spec §5.5)', () => {
    /** The project's state a refused save must leave alone: every file's text, git's status and the commit. */
    const snapshot = (root: string) => ({
      files: Object.fromEntries(['.hlg', 'graphs/main.yml', 'graphs/legacy.yaml', 'nodes/audio/osc.yaml'].map((f) => [f, fs.existsSync(path.join(root, f)) ? fs.readFileSync(path.join(root, f), 'utf8') : null])),
      status: rawGit(root, 'status', '--porcelain'),
      head: rawGit(root, 'rev-parse', 'HEAD'),
    });
    const stale = async (p: Promise<unknown>) => {
      const err = await expectStoreError(p, 409);
      expect(err).toBeInstanceOf(StaleSaveError);
      expect(err.code).toBe('stale');
      expect(err.hint).toBeTruthy();
      return err as StaleSaveError;
    };

    it('a file that changed since: 409 with the names, and nothing is written, deleted or committed', async () => {
      const { store, git, root } = await repoProject();
      const all = await store.loadAll();
      const base = { graphs: { main: all.graphs.main.text, legacy: all.graphs.legacy.text, fresh: null }, nodes: { 'audio/osc': all.nodes['audio/osc'].text } };
      await put(root, 'graphs/main.yml', serializeGraphYaml(graph('the agent')));
      await put(root, 'graphs/legacy.yaml', serializeGraphYaml(graph('the agent too')));
      await put(root, 'graphs/fresh.yml', serializeGraphYaml(graph('made by the agent')));
      await put(root, 'nodes/audio/osc.yaml', serializeNodeTypeYaml({ ...NODE_TYPE, function: 'the agent' }));
      const before = snapshot(root);
      const events = collect(store);
      const err = await stale(
        store.save({ graphs: { main: graph('mine'), fresh: graph('mine'), other: graph('untouched') }, nodes: { 'audio/osc': NODE_TYPE }, deleted: { graphs: ['legacy'] }, base: { ...base, graphs: { ...base.graphs, other: null } } }, git),
      );
      // (the node type's save equals the base, not the disk: it would undo the agent's change)
      expect(err.stale).toEqual({ graphs: ['fresh', 'legacy', 'main'], nodes: ['audio/osc'] });
      expect(err.message).toBe('changed on disk since you loaded it: graph fresh, graph legacy, graph main, node type audio/osc');
      expect(snapshot(root)).toEqual(before);
      expect(fs.existsSync(path.join(root, 'graphs/other.yml'))).toBe(false);
      expect(events).toEqual([]);
    });

    it('the base on disk, or already what this save writes: saved', async () => {
      const { store, git, root } = await repoProject();
      const all = await store.loadAll();
      const base = { graphs: { main: all.graphs.main.text, legacy: all.graphs.legacy.text, fresh: null } };
      await put(root, 'graphs/fresh.yml', serializeGraphYaml(graph('same')));
      await fsp.rm(path.join(root, 'graphs/legacy.yaml'));
      const res = await store.save({ graphs: { main: graph('mine'), fresh: graph('same') }, deleted: { graphs: ['legacy'] }, base }, git);
      expect(res.written).toEqual(['graphs/main.yml']);
      expect(rawGit(root, 'status', '--porcelain')).toBe('');
    });

    it('a file deleted since is stale for a write; one with YAML errors compares by its text', async () => {
      const { store, git, root } = await repoProject();
      await put(root, 'graphs/main.yml', 'nodes: [\n');
      const text = (await store.readGraph('main'))!.text;
      expect((await store.save({ graphs: { main: graph('repaired') }, base: { graphs: { main: text } } }, git)).written).toEqual(['graphs/main.yml']);
      const saved = (await store.readGraph('main'))!.text;
      await fsp.rm(path.join(root, 'graphs/main.yml'));
      expect((await stale(store.save({ graphs: { main: graph('mine') }, base: { graphs: { main: saved } } }, git))).stale).toEqual({ graphs: ['main'] });
      expect(fs.existsSync(path.join(root, 'graphs/main.yml'))).toBe(false);
    });

    it('a rename: a change of the old file stops both halves', async () => {
      const { store, git, root } = await repoProject();
      const text = (await store.readGraph('legacy'))!.text;
      await put(root, 'graphs/legacy.yaml', serializeGraphYaml(graph('the agent')));
      await stale(store.save({ graphs: { renamed: graph('legacy') }, deleted: { graphs: ['legacy'] }, base: { graphs: { renamed: null, legacy: text } } }, git));
      expect(fs.existsSync(path.join(root, 'graphs/renamed.yml'))).toBe(false);
      expect((await store.readGraph('legacy'))?.graph.description).toBe('the agent');
    });

    it('.hlg goes by field: another field changed is fine, the same one is stale', async () => {
      const { store, git, root } = await repoProject();
      await put(root, '.hlg', serializeHlgYaml({ ...HLG, description: 'the agent' }));
      await store.save({ hlg: { name: 'mine' }, base: { hlg: { name: HLG.name } } }, git);
      expect(await store.readHlg()).toMatchObject({ name: 'mine', description: 'the agent' });
      const before = snapshot(root);
      const err = await stale(store.save({ hlg: { name: 'again', description: 'mine' }, base: { hlg: { name: 'mine', description: HLG.description } } }, git));
      expect(err.stale).toEqual({ hlg: ['description'] });
      expect(err.message).toBe('changed on disk since you loaded it: project settings (description)');
      expect(snapshot(root)).toEqual(before);
      // already that value on disk
      expect((await store.save({ hlg: { description: 'the agent' }, base: { hlg: { description: 'old' } } }, git)).written).toEqual([]);
      // sent without a former value: it had none
      await store.save({ hlg: { extra: { a: 1 } }, base: { hlg: {} } }, git);
      expect((await stale(store.save({ hlg: { extra: { a: 2 } }, base: { hlg: {} } }, git))).stale).toEqual({ hlg: ['extra'] });
    });

    it('names without an entry in the base, and a save without a base, are written as they come', async () => {
      const { store, git, root } = await repoProject();
      for (const base of [undefined, null as never, {}, { graphs: {} }, { graphs: { legacy: 'something else' } }, { graphs: null as never }] as (SaveRequest['base'] | undefined)[]) {
        await put(root, 'graphs/main.yml', serializeGraphYaml(graph('the agent')));
        const res = await store.save({ graphs: { main: graph('mine') }, ...(base === undefined ? {} : { base }) }, git);
        expect(res.written).toEqual(['graphs/main.yml']);
      }
    });

    it('a malformed base → 400, nothing written', async () => {
      const { store, git, root } = await repoProject();
      const before = snapshot(root);
      for (const base of ['x', [], { graphs: [] }, { nodes: 'x' }, { graphs: { main: 42 } }, { hlg: 'x' }]) {
        const err = await expectStoreError(store.save({ graphs: { main: graph('mine') }, base: base as never }, git), 400);
        expect(err.message).toContain('base');
      }
      expect(snapshot(root)).toEqual(before);
    });

    it('compares under the save lock: a write that was already waiting counts', async () => {
      const { store, git } = await repoProject();
      const text = (await store.readGraph('main'))!.text;
      const write = store.writeGraph('main', graph('the agent'));
      await stale(store.save({ graphs: { main: graph('mine') }, base: { graphs: { main: text } } }, git));
      await write;
      expect((await store.readGraph('main'))?.graph.description).toBe('the agent');
    });
  });

  it('a folder in the way of a written file → 409 before anything is written or deleted', async () => {
    const { store, git, root } = await repoProject();
    await fsp.mkdir(path.join(root, 'graphs', 'blocked.yml', 'x'), { recursive: true });
    const before = await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8');
    await expectStoreError(store.save({ graphs: { main: graph('changed'), blocked: graph('b') }, deleted: { graphs: ['legacy'] } }, git), 409);
    expect(await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(root, 'graphs', 'legacy.yaml'))).toBe(true);
  });

  it('a name both written and deleted is written (keeps its extension)', async () => {
    const { store, git, root } = await repoProject();
    const res = await store.save({ graphs: { legacy: graph('recreated') }, deleted: { graphs: ['legacy'] } }, git);
    expect(res.deleted).toEqual([]);
    expect(res.written).toEqual(['graphs/legacy.yaml']);
    expect(parseGraphYaml(await fsp.readFile(path.join(root, 'graphs', 'legacy.yaml'), 'utf8')).value.description).toBe('recreated');
  });

  it('deleting a missing entity is not an error', async () => {
    const { store, git } = await repoProject();
    const res = await store.save({ deleted: { graphs: ['never-existed'] } }, git);
    expect(res).toMatchObject({ commit: null, deleted: [] });
  });

  // (Windows: a git process starts ~10× slower — 8 serialized saves of ~6 git calls each take 10–30 s
  // while the rest of the suite runs in parallel)
  it('serializes concurrent saves so each commit holds exactly its own files', { timeout: process.platform === 'win32' ? 120_000 : 30_000 }, async () => {
    const { store, git, root } = await repoProject();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => store.save({ graphs: { [`c/g${i}`]: graph(`g${i}`) } }, git)));
    for (const [i, res] of results.entries()) {
      expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(res.message).toBe(`Save: graphs c/g${i}`);
      expect(rawGit(root, 'show', '--name-only', '--format=', res.commit!).trim()).toBe(`graphs/c/g${i}.yml`);
    }
    expect(new Set(results.map((r) => r.commit)).size).toBe(8);
  });

  it('explains a project folder that the enclosing repository ignores', async () => {
    const parent = await tmp('hlg-store-ign-');
    rawGit(parent, 'init', '-q');
    await put(parent, '.gitignore', '*\n!.gitignore\n');
    const root = path.join(parent, 'proj');
    await put(root, 'graphs/main.yml', serializeGraphYaml(graph('m')));
    const store = new ProjectStore(root);
    const err = await expectStoreError(store.save({ graphs: { main: graph('x') } }, new Git(root, { env })), 500);
    expect(err.hint).toMatch(/ignored/);
    expect(err.hint).toMatch(/git init/);
  });

  it('surfaces git failures as StoreError 500 after writing the files', async () => {
    const { store, root } = await project(); // not a repository
    const err = await expectStoreError(store.save({ graphs: { main: graph('x') } }, new Git(root, { env })), 500);
    expect(err.hint).toBeTruthy();
    expect((await store.readGraph('main'))?.graph.description).toBe('x');
  });
});

// ---------------------------------------------------------------------------
// attachments (M3, spec §12): assets in the context, saving, cleanup
// ---------------------------------------------------------------------------

// A user's global git settings on Windows (spec §10): Git for Windows installs with core.autocrlf=true;
// some users add core.safecrlf=true (plain `git add` of an LF file is then fatal: "LF would be replaced by
// CRLF"), others use autocrlf=input (a CRLF file: "CRLF would be replaced by LF"). A save must commit LF
// and leave a clean status in all of them — in a project seeded now (with the template's .gitattributes)
// and in one made before M4 (without it). Simulated with GIT_CONFIG_GLOBAL, so it runs everywhere.
describe("a user's global git line-ending settings never break a save (spec §10)", () => {
  const SETTINGS = [
    ['autocrlf=true + safecrlf=true', '[core]\n\tautocrlf = true\n\tsafecrlf = true\n'],
    ['autocrlf=input + safecrlf=true', '[core]\n\tautocrlf = input\n\tsafecrlf = true\n'],
    ['autocrlf=true + safecrlf=warn', '[core]\n\tautocrlf = true\n\tsafecrlf = warn\n'],
  ] as const;

  async function userEnv(config: string): Promise<NodeJS.ProcessEnv> {
    const cfg = path.join(await tmp('hlg-store-crlf-home-'), 'gitconfig');
    await fsp.writeFile(cfg, config);
    return { ...env, GIT_CONFIG_GLOBAL: cfg };
  }
  const git = (root: string, e: NodeJS.ProcessEnv, ...args: string[]): string => execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: root, env: e, encoding: 'utf8' });

  async function expectLfSave(root: string, e: NodeJS.ProcessEnv): Promise<void> {
    const store = new ProjectStore(root);
    // an external CRLF edit too (a Windows editor saved it with CRLF)
    await put(root, 'graphs/from-notepad.yml', 'description: crlf\r\nnodes: []\r\n');
    const res = await store.save({ graphs: { main: OUTPUT_GRAPH, 'synth/voice': graph('saved ü') } }, new Git(root, { env: e }));
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    for (const f of ['graphs/main.yml', 'graphs/synth/voice.yml', 'graphs/from-notepad.yml']) {
      expect(git(root, e, 'show', `HEAD:${f}`), f).not.toContain('\r');
    }
    expect(git(root, e, 'show', 'HEAD:graphs/synth/voice.yml')).toContain('saved ü');
    // the files the server wrote stay LF on disk, and nothing is left "modified" by a conversion
    expect(await fsp.readFile(path.join(root, 'graphs', 'main.yml'), 'utf8')).not.toContain('\r');
    expect(git(root, e, 'status', '--porcelain', '--', 'graphs', '.hlg')).toBe('');
  }

  it.each(SETTINGS)('%s: a project seeded now (.gitattributes: * text=auto eol=lf) initializes and saves LF', async (_what, config) => {
    const e = await userEnv(config);
    const root = path.join(await tmp(), 'crlf proj ü');
    const init = await initProject(root, { git: { env: e } });
    expect(init.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(root, e, 'ls-files', '.gitattributes').trim()).toBe('.gitattributes');
    expect(git(root, e, 'show', 'HEAD:graphs/main.yml')).not.toContain('\r');
    await expectLfSave(root, e);
  });

  it.each(SETTINGS)('%s: a project made before M4 (no .gitattributes) saves LF too', async (_what, config) => {
    const e = await userEnv(config);
    const { root } = await project();
    const g = new Git(root, { env: e });
    await g.init();
    expect(await g.commitAll('initial')).toMatch(/^[0-9a-f]{40}$/);
    await expectLfSave(root, e);
  });
});

describe('assets', () => {
  async function* bytesOf(data: string | Buffer): AsyncGenerator<Uint8Array> {
    yield Buffer.from(data);
  }
  async function upload(store: ProjectStore, name: string, data: string | Buffer) {
    return store.assets.upload(name, bytesOf(data), { maxBytes: 1e6 });
  }
  function withAttachment(g: GraphDoc, file: string, name = 'ref', nodeId = 'app'): GraphDoc {
    return { ...g, nodes: g.nodes.map((n) => (n.id === nodeId ? { ...n, attachments: [...(n.attachments ?? []), { file, name, role: 'reference' as const }] } : n)) };
  }

  it('loadContext and loadAll carry the assets (sorted, with facts)', async () => {
    const { store } = await project();
    const b = await upload(store, 'b.csv', 'x,y\n');
    const a = await upload(store, 'a.txt', 'hello');
    const { ctx } = await store.loadContext();
    expect(Object.keys(ctx.assets ?? {}).sort()).toEqual([a.file, b.file].sort());
    expect(ctx.assets?.[b.file]).toMatchObject({ mime: 'text/csv', size: 4 });
    const all = await store.loadAll();
    expect(all.assets?.map((x) => x.file)).toEqual([a.file, b.file].sort());
  });

  it('a project without assets/ has an empty asset record (so the validator checks attachments)', async () => {
    const { store } = await project();
    expect((await store.loadContext()).ctx.assets).toEqual({});
    expect((await store.loadAll()).assets).toEqual([]);
  });

  it('assetList names where saved graphs reference each file', async () => {
    const { store } = await project();
    const used = await upload(store, 'used.png', 'u');
    const unused = await upload(store, 'unused.png', 'n');
    await store.writeGraph('main', withAttachment(withAttachment(OUTPUT_GRAPH, used.file, 'one'), used.file, 'two'));
    await store.writeGraph('synth/voice', { description: 'v', nodes: [{ id: 'n1', type: 'comment', action: '', inputs: [], outputs: [], attachments: [{ file: used.file, name: 'x', role: 'reference' }] }] });
    const list = await store.assetList();
    expect(list.assets.find((x) => x.file === unused.file)?.referencedBy).toEqual([]);
    expect(list.assets.find((x) => x.file === used.file)?.referencedBy).toEqual([
      { graph: 'main', node: 'app', name: 'one' },
      { graph: 'main', node: 'app', name: 'two' },
      { graph: 'synth/voice', node: 'n1', name: 'x' },
    ]);
  });

  describe('save', () => {
    it('commits the referenced assets together with the graph; unreferenced uploads stay untracked', async () => {
      const { root, store, git } = await repoProject();
      const used = await upload(store, 'layout sketch.png', 'used bytes');
      const unused = await upload(store, 'discarded.png', 'unused bytes');
      const res = await store.save({ graphs: { main: withAttachment(OUTPUT_GRAPH, used.file) } }, git);
      expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
      const committed = rawGit(root, '-c', 'core.quotepath=false', 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort();
      expect(committed).toEqual(['graphs/main.yml', used.file].sort());
      expect(rawGit(root, 'status', '--porcelain', '--untracked-files=all').trim()).toBe(`?? ${unused.file}`);
      // referencing it later commits it with that save
      const res2 = await store.save({ graphs: { main: withAttachment(withAttachment(OUTPUT_GRAPH, used.file), unused.file, 'second') } }, git);
      expect(rawGit(root, 'show', '--name-only', '--format=', res2.commit!).trim().split('\n').sort()).toEqual(['graphs/main.yml', unused.file].sort());
      expect(rawGit(root, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    });

    it('an empty save (commit pending changes) still leaves unreferenced uploads out', async () => {
      const { root, store, git } = await repoProject();
      const unused = await upload(store, 'x.png', 'x');
      await put(root, 'graphs/agent.yml', serializeGraphYaml(graph('written by the agent')));
      const res = await store.save({}, git);
      expect(rawGit(root, 'show', '--name-only', '--format=', res.commit!).trim()).toBe('graphs/agent.yml');
      expect(rawGit(root, 'status', '--porcelain', '--untracked-files=all').trim()).toBe(`?? ${unused.file}`);
    });

    it('a graph that no longer references a committed asset keeps it tracked (cleanup removes it)', async () => {
      const { root, store, git } = await repoProject();
      const a = await upload(store, 'a.png', 'a');
      await store.save({ graphs: { main: withAttachment(OUTPUT_GRAPH, a.file) } }, git);
      await store.save({ graphs: { main: OUTPUT_GRAPH } }, git);
      expect(rawGit(root, 'ls-files', 'assets').trim()).toBe(a.file);
      expect(rawGit(root, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    });

    it('a referenced asset deleted from disk: the save still works (the validator reports the missing file)', async () => {
      const { root, store, git } = await repoProject();
      const a = await upload(store, 'a.png', 'a');
      await store.save({ graphs: { main: withAttachment(OUTPUT_GRAPH, a.file) } }, git);
      fs.rmSync(path.join(root, a.file));
      const res = await store.save({ graphs: { main: withAttachment({ ...OUTPUT_GRAPH, description: 'changed' }, a.file) } }, git);
      expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
      // the deletion of the tracked file is committed too (git add -A), the graph keeps the reference
      expect(rawGit(root, 'ls-files', 'assets').trim()).toBe('');
      expect((await store.readGraph('main'))!.graph.nodes[0].attachments?.[0].file).toBe(a.file);
      const diags = await store.validate('main');
      expect(diags.some((d) => d.code === 'missing-attachment' && d.graph === 'main')).toBe(true);
    });

    it('a graph referencing a never-uploaded asset saves (missing-attachment error)', async () => {
      const { store, git } = await repoProject();
      const ghost = 'assets/0123456789abcdef-ghost.png';
      const res = await store.save({ graphs: { main: withAttachment(OUTPUT_GRAPH, ghost) } }, git);
      expect(res.written).toEqual(['graphs/main.yml']);
      expect((await store.validate()).filter((d) => d.code === 'missing-attachment').map((d) => d.graph)).toEqual(['main']);
    });

    it('an upload that lands while a save is committing is never committed with it (unreferenced)', async () => {
      // review M3: the unreferenced list was taken before `git add -A`; a file renamed into assets/ in
      // between was staged and committed although no graph references it
      const { root, store, git } = await repoProject();
      await put(root, '.gitignore', 'agents/tmp/*\n'); // as in every project (upload temp files)
      await git.commitAll('ignore rules');
      const commitAll = git.commitAll.bind(git);
      let late: Promise<{ file: string }> | undefined;
      const spy = vi.spyOn(git, 'commitAll').mockImplementation(async (...args: Parameters<Git['commitAll']>) => {
        let settled = false;
        late = upload(store, 'late.png', 'arrived during the save');
        late.then(() => (settled = true), () => (settled = true));
        // barrier (no wall-clock window): the upload is fully streamed and queued for placement behind the
        // save's pause — or, without the pause, it has already landed in assets/ — before git stages
        while (store.assets.waitingPlacements === 0 && !settled) await new Promise((r) => setImmediate(r));
        return commitAll(...args);
      });
      try {
        const res = await store.save({ graphs: { fresh: OUTPUT_GRAPH } }, git);
        const up = await late!;
        expect(rawGit(root, 'show', '--name-only', '--format=', res.commit!).trim().split('\n')).toEqual(['graphs/fresh.yml']);
        expect(rawGit(root, 'status', '--porcelain', '--untracked-files=all').trim()).toBe(`?? ${up.file}`);
      } finally {
        spy.mockRestore();
      }
    });

    it('an upload mentioned only by a graph file with YAML errors is committed (never held back as unused)', async () => {
      const { root, store, git } = await repoProject();
      const a = await upload(store, 'a.png', 'a');
      await put(root, 'graphs/broken.yml', `description: x\nnodes:\n  - id: a\n    action: "unterminated\n    attachments:\n      - file: ${a.file}\n`);
      const res = await store.save({}, git);
      expect(rawGit(root, 'show', '--name-only', '--format=', res.commit!).trim().split('\n').sort()).toEqual(['graphs/broken.yml', a.file].sort());
    });

    it('an upload referenced in another Unicode form or case is committed (never held back as unused)', async () => {
      const { root, store, git } = await repoProject();
      const a = await upload(store, 'Été.png', 'e');
      const variant = a.file.normalize('NFD').replace('-Été.png', '-été.png');
      expect(variant).not.toBe(a.file);
      const res = await store.save({ graphs: { main: withAttachment(OUTPUT_GRAPH, variant) } }, git);
      const committed = rawGit(root, '-c', 'core.quotepath=false', 'show', '--name-only', '--format=', res.commit!).trim().split('\n');
      expect(committed.map((f) => f.normalize('NFC')).sort()).toEqual(['graphs/main.yml', a.file].sort());
    });

    it('assets referenced by graphs deleted in the same save are left untracked', async () => {
      const { root, store, git } = await repoProject();
      const a = await upload(store, 'a.png', 'a');
      await store.writeGraph('scratch', withAttachment(OUTPUT_GRAPH, a.file));
      await store.save({ deleted: { graphs: ['scratch'] } }, git);
      expect(rawGit(root, 'ls-files', 'assets').trim()).toBe('');
    });
  });

  describe('cleanupAssets', () => {
    it('removes every unreferenced file; untracked ones need no commit', async () => {
      const { root, store, git } = await repoProject();
      const used = await upload(store, 'used.png', 'u');
      const unused = await upload(store, 'unused.png', 'n');
      await store.writeGraph('main', withAttachment(OUTPUT_GRAPH, used.file));
      const saved = vi.fn();
      store.on('saved', saved);
      const res = await store.cleanupAssets(undefined, git);
      expect(res).toEqual({ removed: [unused.file], commit: null });
      expect(fs.existsSync(path.join(root, unused.file))).toBe(false);
      expect(fs.existsSync(path.join(root, used.file))).toBe(true);
      expect(store.assets.current().map((a) => a.file)).toEqual([used.file]);
      expect(saved).not.toHaveBeenCalled();
    });

    it('tracked removals are committed in one commit of exactly those files; the rest stays pending', async () => {
      const { root, store, git } = await repoProject();
      const a = await upload(store, 'a.png', 'a');
      const b = await upload(store, 'b.png', 'b');
      await store.save({ graphs: { main: withAttachment(withAttachment(OUTPUT_GRAPH, a.file, 'a'), b.file, 'b') } }, git);
      await store.writeGraph('main', OUTPUT_GRAPH); // unsaved on disk… but saved graphs = graphs on disk
      await put(root, 'graphs/pending.yml', serializeGraphYaml(graph('pending edit')));
      const saved = vi.fn();
      store.on('saved', saved);
      const res = await store.cleanupAssets(undefined, git);
      expect(res.removed.sort()).toEqual([a.file, b.file].sort());
      expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(rawGit(root, 'log', '-1', '--format=%s', res.commit!).trim()).toBe('Clean up unused attachments: a.png, b.png');
      expect(rawGit(root, 'show', '--name-status', '--format=', res.commit!).trim().split('\n').sort()).toEqual([`D\t${a.file}`, `D\t${b.file}`].sort());
      const status = rawGit(root, 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean).sort();
      expect(status).toEqual([' M graphs/main.yml', '?? graphs/pending.yml']);
      expect(saved).toHaveBeenCalledTimes(1);
      expect(saved.mock.calls[0][0]).toMatchObject({ commit: res.commit, deleted: res.removed });
    });

    it('(M7) the clean-up commit runs out of space (ENOSPC / "No space left on device") → 507 with the disk-full hint; other failures stay 500', async () => {
      const { store, git } = await repoProject();
      const failures = [
        new GitError('git commit failed (exit 128): fatal: unable to write new index file', 128, 'error: unable to write file .git/objects/ab/cd: No space left on device\nfatal: unable to write new index file', ['commit']),
        Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }),
      ];
      for (const [i, failure] of failures.entries()) {
        const a = await upload(store, `a${i}.png`, `a${i}`);
        await store.save({ graphs: { main: withAttachment(OUTPUT_GRAPH, a.file) } }, git);
        await store.writeGraph('main', OUTPUT_GRAPH);
        const spy = vi.spyOn(git, 'commitPaths').mockRejectedValueOnce(failure);
        const err = await expectStoreError(store.cleanupAssets([a.file], git), 507);
        expect(err.message).toBe('the files were removed, but the git commit failed: the disk is full');
        expect(err.hint).toBe(DISK_FULL_HINT);
        spy.mockRestore();
      }
      const b = await upload(store, 'b.png', 'b');
      await store.save({ graphs: { main: withAttachment(OUTPUT_GRAPH, b.file) } }, git);
      await store.writeGraph('main', OUTPUT_GRAPH);
      const spy = vi.spyOn(git, 'commitPaths').mockRejectedValueOnce(new GitError('git commit failed (exit 1): hook declined', 1, 'hook declined', ['commit']));
      await expectStoreError(store.cleanupAssets([b.file], git), 500);
      spy.mockRestore();
    });

    it('only the listed files; a referenced one → 409 naming where it is used, nothing deleted', async () => {
      const { root, store, git } = await repoProject();
      const used = await upload(store, 'used.png', 'u');
      const unused = await upload(store, 'unused.png', 'n');
      const other = await upload(store, 'other.png', 'o');
      await store.writeGraph('main', withAttachment(OUTPUT_GRAPH, used.file, 'my sketch'));
      const err = await expectStoreError(store.cleanupAssets([unused.file, used.file], git), 409);
      expect(err.message).toContain(used.file);
      expect(err.hint).toMatch(/main/);
      expect(err.hint).toMatch(/my sketch/);
      for (const f of [used, unused, other]) expect(fs.existsSync(path.join(root, f.file))).toBe(true);
      expect(await store.cleanupAssets([unused.file], git)).toEqual({ removed: [unused.file], commit: null });
      expect(fs.existsSync(path.join(root, other.file))).toBe(true);
    });

    it('unknown files → 404, malformed ones → 400, a non-list → 400', async () => {
      const { store, git } = await repoProject();
      await expectStoreError(store.cleanupAssets(['assets/0123456789abcdef-nope.png'], git), 404);
      for (const bad of ['../x', 'assets/../.hlg', 'graphs/main.yml', '', 'assets/sub/0123456789abcdef-x.png']) await expectStoreError(store.cleanupAssets([bad], git), 400);
      await expectStoreError(store.cleanupAssets('assets/x' as unknown as string[], git), 400);
      await expectStoreError(store.cleanupAssets([42] as unknown as string[], git), 400);
    });

    it('a file mentioned by a graph file that cannot be read (YAML errors, ignored file name) is never deleted', async () => {
      // review M3: such a graph's attachments are invisible to the parser — deleting an untracked upload it
      // references would lose it for good once the user fixes the YAML
      const { root, store, git } = await repoProject();
      const broken = await upload(store, 'broken ref.png', 'b');
      const ignored = await upload(store, 'ignored ref.png', 'i');
      const unused = await upload(store, 'unused.png', 'n');
      await put(root, 'graphs/broken.yml', `description: x\nnodes:\n  - id: a\n    type: comment\n    action: "unterminated\n    attachments:\n      - file: ${broken.file}\n        name: x\n`);
      await put(root, 'graphs/My Synth.yml', `description: x\nnodes:\n  - id: a\n    type: comment\n    attachments:\n      - {file: "${ignored.file}", name: y}\n`);
      for (const f of [broken, ignored]) {
        const err = await expectStoreError(store.cleanupAssets([f.file], git), 409);
        expect(err.message).toContain(f.file);
        expect(err.hint).toMatch(f === broken ? /graphs\/broken\.yml/ : /graphs\/My Synth\.yml/);
        expect(err.hint).toMatch(/cannot be read|errors|ignored/);
      }
      expect(await store.cleanupAssets(undefined, git)).toEqual({ removed: [unused.file], commit: null });
      for (const f of [broken, ignored]) expect(fs.existsSync(path.join(root, f.file))).toBe(true);
    });

    it('a file referenced in another Unicode form (NFD) or case counts as used (unusedAssets: conservative) — 409, {} skips it, listed as referenced', async () => {
      // a normalization- / case-insensitive file system (macOS, Windows) opens the file through such a
      // reference: deleting it would break that graph after a clone there
      const { root, store, git } = await repoProject();
      const cafe = await upload(store, 'café.png', 'c'); // stored NFC
      const photo = await upload(store, 'Photo.png', 'p');
      const unused = await upload(store, 'unused.png', 'n');
      const nfd = cafe.file.normalize('NFD');
      const lower = photo.file.replace('-Photo.png', '-photo.png');
      expect(nfd).not.toBe(cafe.file);
      await store.writeGraph('main', withAttachment(withAttachment(OUTPUT_GRAPH, nfd, 'nfd ref'), lower, 'lower ref'));
      for (const [f, name] of [[cafe.file, 'nfd ref'], [photo.file, 'lower ref']] as const) {
        const err = await expectStoreError(store.cleanupAssets([f], git), 409);
        expect(err.message).toContain(f);
        expect(err.hint).toContain(name);
      }
      const list = await store.assetList();
      expect(list.assets.find((a) => a.file === cafe.file)?.referencedBy).toEqual([{ graph: 'main', node: 'app', name: 'nfd ref' }]);
      expect(list.assets.find((a) => a.file === photo.file)?.referencedBy).toEqual([{ graph: 'main', node: 'app', name: 'lower ref' }]);
      expect(await store.cleanupAssets(undefined, git)).toEqual({ removed: [unused.file], commit: null });
      for (const f of [cafe, photo]) expect(fs.existsSync(path.join(root, f.file))).toBe(true);
    });

    it('(agent compiles) a file held for a compile snapshot: listed → 409 naming the compile, nothing deleted; {} skips it; released → removable again', async () => {
      const { root, store, git } = await repoProject();
      const held = await upload(store, 'held.png', 'h');
      const unused = await upload(store, 'unused.png', 'n');
      const release = store.holdAssets([held.file], '20261003-142501');
      const err = await expectStoreError(store.cleanupAssets([unused.file, held.file], git), 409);
      expect(err.message).toBe(`${held.file} is being copied into compile 20261003-142501`);
      expect(err.hint).toBe('Try again in a moment.');
      for (const f of [held, unused]) expect(fs.existsSync(path.join(root, f.file))).toBe(true);
      expect(await store.cleanupAssets(undefined, git)).toEqual({ removed: [unused.file], commit: null });
      expect(fs.existsSync(path.join(root, held.file))).toBe(true);
      release();
      release(); // idempotent
      expect(await store.cleanupAssets([held.file], git)).toEqual({ removed: [held.file], commit: null });
    });

    it('(agent compiles) holds match another Unicode form or case (conservative), stack per compile, and end one by one', async () => {
      const { store, git } = await repoProject();
      const cafe = await upload(store, 'café.png', 'c');
      const releaseA = store.holdAssets([cafe.file.normalize('NFD').toUpperCase().replace('ASSETS/', 'assets/')], '20261003-100000');
      const releaseB = store.holdAssets([cafe.file], '20261003-100100');
      const first = await expectStoreError(store.cleanupAssets([cafe.file], git), 409);
      expect(first.message).toMatch(/^assets\/.* is being copied into compile 20261003-100(000|100)$/);
      releaseA();
      const second = await expectStoreError(store.cleanupAssets([cafe.file], git), 409);
      expect(second.message).toBe(`${cafe.file} is being copied into compile 20261003-100100`);
      releaseB();
      expect(store.holdAssets([], '20261003-100200')).toBeTypeOf('function');
      expect(await store.cleanupAssets([cafe.file], git)).toEqual({ removed: [cafe.file], commit: null });
    });

    it('nothing to clean up → { removed: [], commit: null }', async () => {
      const { store, git } = await repoProject();
      expect(await store.cleanupAssets(undefined, git)).toEqual({ removed: [], commit: null });
      expect(await store.cleanupAssets([], git)).toEqual({ removed: [], commit: null });
    });

    it('a save and a cleanup at the same time never delete a file the save references', async () => {
      const { root, store, git } = await repoProject();
      const a = await upload(store, 'a.png', 'a');
      const [saved, cleaned] = await Promise.all([store.save({ graphs: { main: withAttachment(OUTPUT_GRAPH, a.file) } }, git), store.cleanupAssets(undefined, git).catch((e: unknown) => e)]);
      expect(saved.commit).toBeTruthy();
      // serialized: either the cleanup ran first (and removed the then-unreferenced file) or after (nothing to do)
      if (Array.isArray((cleaned as { removed?: string[] }).removed) && (cleaned as { removed: string[] }).removed.length) {
        expect(fs.existsSync(path.join(root, a.file))).toBe(false);
      } else {
        expect(fs.existsSync(path.join(root, a.file))).toBe(true);
        expect(rawGit(root, 'ls-files', 'assets').trim()).toBe(a.file);
      }
    });
  });
});
