/**
 * The agent's graph edits on disk (spec §3.5, §5.4, §5.5): all or nothing, under the save lock, one `files` event, and one
 * line for the user. What the operations do is tested in src/shared/graphEdit.test.ts.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FileChange, GraphEditOp } from '../shared/types';
import { AgentBridge } from './bridge';
import type { CompileManager } from './compiles';
import type { ConversationStore } from './conversation';
import * as fsutil from './fsutil';
import { Git } from './git';
import { createAgentOps } from './http';
import { initProject } from './init';
import { ProjectStore, StoreError } from './store';

vi.mock('./fsutil', async (original) => {
  const real = await original<typeof fsutil>();
  return { ...real, atomicWrite: vi.fn(real.atomicWrite) };
});
const realWrite = vi.mocked(fsutil.atomicWrite).getMockImplementation()!;

let dir: string;
let root: string;
let store: ProjectStore;
let events: FileChange[][];
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-graph-edit-')));
  root = path.join(dir, 'proj ü');
  await fsp.writeFile(path.join(dir, 'gitconfig'), '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', HOME: dir, GIT_CEILING_DIRECTORIES: dir };
  await initProject(root, { name: 'Edit', git: { env } });
  store = new ProjectStore(root);
  events = [];
  store.on('files', (changes: FileChange[]) => events.push(changes));
});
afterEach(async () => {
  vi.mocked(fsutil.atomicWrite).mockImplementation(realWrite);
  await fsp.rm(dir, { recursive: true, force: true });
});

const abs = (rel: string) => path.join(root, rel);
const read = (rel: string) => fs.readFileSync(abs(rel), 'utf8');
/** Every file below graphs/ and the `.hlg`, with its text. */
function snapshot(): Record<string, string> {
  const files = fs.readdirSync(abs('graphs'), { recursive: true, encoding: 'utf8' }).filter((f) => fs.statSync(abs(path.join('graphs', f))).isFile());
  return Object.fromEntries([['.hlg', read('.hlg')], ...files.sort().map((f) => [f, read(path.join('graphs', f))])]);
}
async function refused(p: Promise<unknown>): Promise<StoreError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(StoreError);
  return err as StoreError;
}

const ECHO: GraphEditOp[] = [
  { op: 'create_graph', graph: 'fx/echo', description: 'An echo' },
  { op: 'add_node', graph: 'fx/echo', node: { id: 'out', type: 'graph-output', action: 'The panel', inputs: [{ name: 'element' }] } },
  { op: 'add_node', graph: 'main', node: { id: 'echo', type: 'subgraph', graph: 'fx/echo' } },
  { op: 'set_graph', graph: 'examples/synth', description: 'A synth' },
];

describe('ProjectStore.editGraphs', () => {
  it('writes the changed graphs only and tells it in one event', async () => {
    const before = snapshot();
    const res = await store.editGraphs(ECHO);
    expect(res.changes.map((c) => `${c.event} ${c.graph}`)).toEqual(['change examples/synth', 'change main', 'add fx/echo']);
    expect(events).toEqual([[{ kind: 'graph', name: 'examples/synth', event: 'change' }, { kind: 'graph', name: 'main', event: 'change' }, { kind: 'graph', name: 'fx/echo', event: 'add' }]]);
    const after = snapshot();
    expect(Object.keys(after).filter((f) => after[f] !== before[f]).sort()).toEqual([path.join('examples', 'synth.yml'), path.join('fx', 'echo.yml'), 'main.yml']);
    expect(read('graphs/fx/echo.yml')).toContain('description: An echo');
    expect((await store.readGraph('main'))!.graph.nodes.find((n) => n.id === 'echo')).toMatchObject({ outputs: [{ name: 'element' }], position: { x: expect.any(Number) } });
    expect(store.isOwnWrite(abs('graphs/main.yml'), read('graphs/main.yml'))).toBe(true);
  });

  it('says when the YAML comments of a file went, also of one that only calls the changed graph', async () => {
    await store.editGraphs(ECHO);
    for (const f of ['graphs/main.yml', 'graphs/examples/synth.yml']) await fsp.writeFile(abs(f), `# mine\n${read(f)}`);
    const { diagnostics } = await store.editGraphs([{ op: 'add_node', graph: 'fx/echo', node: { id: 'in', type: 'graph-input', outputs: [{ name: 'signal' }], action: 'dry' } }]);
    expect(diagnostics.filter((d) => d.code === 'comments-removed')).toEqual([
      expect.objectContaining({ severity: 'info', graph: 'main', file: 'graphs/main.yml', message: 'the YAML comments in graphs/main.yml were removed: graphs are written without them' }),
    ]);
    expect(read('graphs/main.yml')).not.toContain('# mine');
    expect(read('graphs/examples/synth.yml')).toContain('# mine');
  });

  it('a batch that changes nothing writes nothing and tells nothing', async () => {
    const { description } = (await store.readGraph('main'))!.graph;
    expect(await store.editGraphs([{ op: 'set_graph', graph: 'main', description }])).toEqual({ changes: [], diagnostics: [] });
    expect(events).toEqual([]);
  });

  it('operation 5 of 5 cannot be applied: 400, and no byte is different', async () => {
    const before = snapshot();
    const err = await refused(store.editGraphs([...ECHO, { op: 'connect', graph: 'main', from: 'echo.sound', to: 'nope.x' }]));
    expect(err).toMatchObject({ status: 400, message: expect.stringContaining('op 5 (connect): ') });
    expect(snapshot()).toEqual(before);
    expect(events).toEqual([]);
  });

  it.each([2, 3])('file %i of 3 cannot be written: those before it get their bytes back, the new ones are gone', async (nth) => {
    await fsp.writeFile(abs('graphs/examples/synth.yml'), `# by hand\r\n${read('graphs/examples/synth.yml')}`);
    const before = snapshot();
    let writes = 0;
    vi.mocked(fsutil.atomicWrite).mockImplementation(async (...args) => {
      if (++writes === nth) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      return realWrite(...args);
    });
    await expect(store.editGraphs(ECHO)).rejects.toThrow(/no space left|disk is full/i);
    expect(writes).toBeGreaterThan(nth);
    expect(snapshot()).toEqual(before);
    expect(fs.existsSync(abs('graphs/fx'))).toBe(false);
    expect(events).toEqual([]);
  });

  it('a file that cannot be put back is named', async () => {
    let writes = 0;
    vi.mocked(fsutil.atomicWrite).mockImplementation(async (...args) => {
      if (++writes >= 2) throw new Error('the disk is gone');
      return realWrite(...args);
    });
    expect(await refused(store.editGraphs(ECHO))).toMatchObject({ status: 500, message: 'the disk is gone; graphs/examples/synth.yml could not be put back' });
  });

  it('a renamed main graph takes the .hlg with it, in the same event; undone when the .hlg cannot be written', async () => {
    const ops: GraphEditOp[] = [{ op: 'rename_graph', graph: 'main', to: 'app' }];
    const before = snapshot();
    vi.mocked(fsutil.atomicWrite).mockImplementation(async (file, ...rest) => {
      if (path.basename(file) === '.hlg') throw new Error('locked');
      return realWrite(file, ...rest);
    });
    await expect(store.editGraphs(ops)).rejects.toThrow('locked');
    expect(snapshot()).toEqual(before);
    vi.mocked(fsutil.atomicWrite).mockImplementation(realWrite);
    await store.editGraphs(ops);
    expect((await store.readHlg()).main).toBe('app');
    expect(fs.existsSync(abs('graphs/main.yml'))).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toContainEqual({ kind: 'project', name: '', event: 'change' });
    expect(events[0]).toContainEqual({ kind: 'graph', name: 'main', event: 'unlink' });
  });

  it('a renamed main graph and an .hlg with errors: refused, for the .hlg would be written from a guess', async () => {
    await fsp.writeFile(abs('.hlg'), 'main: [main\n');
    expect(await refused(store.editGraphs([{ op: 'rename_graph', graph: 'main', to: 'app' }]))).toMatchObject({ status: 400 });
    expect(read('.hlg')).toBe('main: [main\n');
  });

  it('a graph with YAML errors is not written over; the others can be edited', async () => {
    await fsp.writeFile(abs('graphs/main.yml'), 'nodes: [{id: a\n');
    const err = await refused(store.editGraphs([{ op: 'set_graph', graph: 'main', description: 'x' }]));
    expect(err).toMatchObject({ status: 400, message: expect.stringContaining('fix graphs/main.yml first') });
    expect(read('graphs/main.yml')).toBe('nodes: [{id: a\n');
    expect((await store.editGraphs([{ op: 'set_graph', graph: 'examples/synth', description: 'x' }])).changes).toHaveLength(1);
  });

  it('a name that differs from another in letter case only → 409; to change the case of a name is a rename', async () => {
    const before = snapshot();
    expect(await refused(store.editGraphs([{ op: 'create_graph', graph: 'Main' }]))).toMatchObject({ status: 409 });
    expect(snapshot()).toEqual(before);
    await store.editGraphs([{ op: 'rename_graph', graph: 'main', to: 'Main' }]);
    expect((await store.listGraphs()).map((g) => g.name)).toContain('Main');
    expect((await store.readHlg()).main).toBe('Main');
  });

  it('edits and a save at the same time run one after the other: nothing is lost', async () => {
    const { graph } = (await store.readGraph('main'))!;
    const add = (id: string): GraphEditOp[] => [{ op: 'add_node', graph: 'main', node: { id, type: 'comment', action: id } }];
    await Promise.all([
      store.save({ graphs: { main: { ...graph, description: 'saved' } } }, new Git(root, { env })),
      store.editGraphs(add('one')),
      store.editGraphs(add('two')),
      store.editGraphs(add('three')),
      store.editGraphs([{ op: 'set_graph', graph: 'examples/synth', description: 'x' }]),
    ]);
    const main = (await store.readGraph('main'))!.graph;
    expect(main.description).toBe('saved'); // the save came first; edits after it read what it wrote
    expect(main.nodes.map((n) => n.id)).toEqual(expect.arrayContaining(['one', 'two', 'three', ...graph.nodes.map((n) => n.id)]));
  });
});

describe('AgentOps.editGraphs', () => {
  const setup = () => {
    const bridge = new AgentBridge({ root });
    const log = vi.spyOn(bridge, 'log');
    const ops = createAgentOps({ store, bridge, root, compiles: {} as CompileManager, conversation: {} as ConversationStore } as unknown as Parameters<typeof createAgentOps>[0]);
    return { ops, log };
  };

  it('one line for the user, with the summary on one line; none when nothing changed or it was refused', async () => {
    const { ops, log } = setup();
    await ops.editGraphs({ ops: ECHO, summary: ' Added\nan echo ' });
    expect(log.mock.calls).toEqual([[{ source: 'server', text: 'Added an echo: examples/synth (description), main (+echo), fx/echo (new)', changeId: store.graphChanges.list()[0].id }]]);
    await ops.editGraphs({ ops: [{ op: 'set_graph', graph: 'fx/echo', description: 'An echo' }], summary: null });
    await refused(ops.editGraphs({ ops: [] }));
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('refuses what is not {ops, summary?}', async () => {
    const { ops } = setup();
    for (const [body, message] of [[[], 'expected an object'], [{}, '"ops" must be a list'], [{ ops: [], graph: 'main' }, 'unknown field "graph"'], [{ ops: ECHO, summary: 1 }, '"summary" must be a string']] as const) {
      expect(await refused(ops.editGraphs(body))).toMatchObject({ status: 400, message: expect.stringContaining(message) });
    }
  });
});
