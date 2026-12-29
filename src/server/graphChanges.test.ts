/**
 * The agent's graph changes and their undo (spec §5.5): what comes back, what of the user's later work stays, and when an
 * undo is refused. On real files, with git.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyGraphEdit } from '../shared/graphEdit';
import { makeRng } from '../shared/testHelpers';
import type { FileChange, GraphDoc, GraphEditOp, ProjectContext } from '../shared/types';
import { deepEqual } from '../shared/util';
import { validateProject } from '../shared/validate';
import { parseGraphYaml, serializeGraphYaml } from '../shared/yaml';
import { Git } from './git';
import { GraphChanges, MAX_FORMER_BYTES, MAX_GRAPH_CHANGES, MAX_UNDOABLE, undoFiles, type GraphFiles } from './graphChanges';
import { initProject } from './init';
import { ProjectStore, StoreError } from './store';

let dir: string;
let root: string;
let store: ProjectStore;
let git: Git;
let events: FileChange[][];
beforeEach(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-graph-changes-')));
  root = path.join(dir, 'proj ü');
  await fsp.writeFile(path.join(dir, 'gitconfig'), '');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', HOME: dir, GIT_CEILING_DIRECTORIES: dir };
  await initProject(root, { name: 'Undo', git: { env } });
  git = new Git(root, { env });
  store = new ProjectStore(root);
  events = [];
  store.on('files', (changes: FileChange[]) => events.push(changes));
});
afterEach(() => fsp.rm(dir, { recursive: true, force: true }));

const abs = (rel: string) => path.join(root, rel);
const read = (rel: string) => fs.readFileSync(abs(rel), 'utf8');
function snapshot(): Record<string, string> {
  const files = fs.readdirSync(abs('graphs'), { recursive: true, encoding: 'utf8' }).filter((f) => fs.statSync(abs(path.join('graphs', f))).isFile());
  return Object.fromEntries([['.hlg', read('.hlg')], ...files.sort().map((f) => [f, read(path.join('graphs', f))])]);
}
async function refused(p: Promise<unknown>): Promise<StoreError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(StoreError);
  return err as StoreError;
}
const edit = async (ops: GraphEditOp[], summary = 'x') => (await store.editGraphs(ops, { summary })).change!;
const note = (id: string, action = id): GraphEditOp => ({ op: 'add_node', graph: 'main', node: { id, type: 'comment', action } });
const main = async () => (await store.readGraph('main'))!.graph;
/** A save of the user: `main` as `fn` makes it. */
const userSaves = async (fn: (g: GraphDoc) => GraphDoc) => store.save({ graphs: { main: fn(await main()) } }, git);
const changeNode = (id: string, patch: object) => (g: GraphDoc): GraphDoc => ({ ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) });
const byId = (id: string) => store.graphChanges.list().find((c) => c.id === id)!;

const ECHO: GraphEditOp[] = [
  { op: 'create_graph', graph: 'fx/echo', description: 'An echo' },
  { op: 'add_node', graph: 'fx/echo', node: { id: 'out', type: 'graph-output', inputs: [{ name: 'element' }] } },
  { op: 'add_node', graph: 'main', node: { id: 'echo', type: 'subgraph', graph: 'fx/echo' } },
];

describe('ProjectStore.undoGraphChanges', () => {
  it('gives every graph of the change its bytes back, a new one goes; one files event', async () => {
    await fsp.writeFile(abs('graphs/main.yml'), `# by hand\r\n${read('graphs/main.yml').replace(/\n/g, '\r\n')}`);
    const before = snapshot();
    const change = await edit(ECHO, 'Added an echo');
    expect(change).toMatchObject({ summary: 'Added an echo', at: expect.any(String), changes: [{ graph: 'main', added: ['echo'] }, { graph: 'fx/echo', event: 'add' }] });
    events = [];
    const undo = await store.undoGraphChanges([change.id]);
    expect(snapshot()).toEqual(before);
    expect(fs.existsSync(abs('graphs/fx'))).toBe(false);
    expect(events).toEqual([[{ kind: 'graph', name: 'main', event: 'change' }, { kind: 'graph', name: 'fx/echo', event: 'unlink' }]]);
    expect(undo).toMatchObject({ summary: 'Undid: Added an echo', undoes: [change.id], changes: [{ graph: 'main', removed: ['echo'] }, { graph: 'fx/echo', event: 'unlink' }] });
    expect(byId(change.id).undoneBy).toBe(undo.id);
  });

  it('undo of an undo brings the change back, and it can be undone again', async () => {
    const before = snapshot();
    const change = await edit(ECHO, 'Added an echo');
    const after = snapshot();
    const undo = await store.undoGraphChanges([change.id]);
    const redo = await store.undoGraphChanges([undo.id]);
    expect(snapshot()).toEqual(after);
    expect(redo.summary).toBe('Brought back: Added an echo');
    expect(byId(change.id).undoneBy).toBeUndefined();
    expect(byId(undo.id).undoneBy).toBe(redo.id);
    expect((await store.undoGraphChanges([change.id])).summary).toBe('Undid: Added an echo');
    expect(snapshot()).toEqual(before);
  });

  it('a deleted and a renamed main graph come back, with the .hlg as it was', async () => {
    await edit([{ op: 'create_graph', graph: 'old', description: 'o' }]);
    await fsp.rename(abs('graphs/old.yml'), abs('graphs/old.yaml'));
    await fsp.writeFile(abs('.hlg'), `${read('.hlg')}# mine\n`);
    const before = snapshot();
    const change = await edit([{ op: 'rename_graph', graph: 'main', to: 'app' }, { op: 'delete_graph', graph: 'old' }]);
    expect((await store.readHlg()).main).toBe('app');
    await store.undoGraphChanges([change.id]);
    expect(snapshot()).toEqual(before);
    expect(events.at(-1)).toContainEqual({ kind: 'project', name: '', event: 'change' });
  });

  it('three changes of one graph: undo of the first keeps the other two; undo of all brings the start back', async () => {
    const before = snapshot();
    const [a, b, c] = [await edit([note('a')]), await edit([note('b')]), await edit([note('c')])];
    const ids = async () => (await main()).nodes.map((n) => n.id).filter((id) => ['a', 'b', 'c'].includes(id));
    const one = await store.undoGraphChanges([a.id]);
    expect(await ids()).toEqual(['b', 'c']);
    await store.undoGraphChanges([one.id]);
    expect((await ids()).sort()).toEqual(['a', 'b', 'c']);
    const all = await store.undoGraphChanges([a.id, c.id, b.id]);
    expect(all).toMatchObject({ summary: 'Undid 3 changes', undoes: [a.id, b.id, c.id] });
    expect(await ids()).toEqual([]);
    expect(parseGraphYaml(read('graphs/main.yml'), 'main').value).toEqual(parseGraphYaml(before['main.yml'], 'main').value);
  });

  it('what the user did since stays: a moved node, a new one, another field', async () => {
    const first = (await main()).nodes[0].id;
    const change = await edit([note('a'), { op: 'set_node', graph: 'main', id: first, set: { action: 'by the agent' } }]);
    const was = (await main()).nodes.find((n) => n.id === first)!;
    await userSaves((g) => {
      const moved = changeNode(first, { position: { x: 1234, y: 5 }, label: 'Mine' })(g);
      return { ...moved, nodes: [...moved.nodes, { id: 'mine', type: 'comment', action: 'hello', inputs: [], outputs: [] }] };
    });
    await store.undoGraphChanges([change.id]);
    const now = await main();
    expect(now.nodes.find((n) => n.id === first)).toMatchObject({ position: { x: 1234, y: 5 }, label: 'Mine' });
    expect(now.nodes.find((n) => n.id === first)!.action).not.toBe(was.action);
    expect(now.nodes.map((n) => n.id)).toContain('mine');
    expect(now.nodes.map((n) => n.id)).not.toContain('a');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['the user wrote into the node the change added', () => userSaves(changeNode('echo', { action: 'My words' }))],
    ['the user moved that node', () => userSaves(changeNode('echo', { position: { x: 7, y: 7 } }))],
    ['the new graph was changed', async () => store.save({ graphs: { 'fx/echo': { ...(await store.readGraph('fx/echo'))!.graph, description: 'Mine' } } }, git)],
    ['another graph calls the new one', () => edit([{ op: 'create_graph', graph: 'two' }, { op: 'add_node', graph: 'two', node: { type: 'subgraph', graph: 'fx/echo' } }])],
    ['someone wrote comments into the file by hand', () => fsp.writeFile(abs('graphs/main.yml'), `${read('graphs/main.yml')}# do not lose me\n`)],
    ['the file has YAML errors', () => fsp.writeFile(abs('graphs/main.yml'), 'nodes: [{id: a\n')],
    ['the user deleted a graph of the change', () => fsp.rm(abs('graphs/main.yml'))],
  ])('refused, and no graph is touched: %s', async (_what, later) => {
    const change = await edit(ECHO);
    await later();
    const before = snapshot();
    events = [];
    const err = await refused(store.undoGraphChanges([change.id]));
    expect(err).toMatchObject({ status: 409, code: 'undo-conflict' });
    expect(snapshot()).toEqual(before);
    expect(events).toEqual([]);
    expect(byId(change.id).undoneBy).toBeUndefined();
  });

  describe('a graph gets its former ports back', () => {
    const wired = async () => (await main()).nodes.find((n) => n.id === 'e')!.inputs;
    beforeEach(async () => {
      await edit([
        { op: 'create_graph', graph: 'echo' },
        { op: 'add_node', graph: 'echo', node: { id: 'in', type: 'graph-input', outputs: [{ name: 'signal' }] } },
        { op: 'add_node', graph: 'main', node: { id: 'src', type: 'audio/oscillator', action: 'a saw' } },
      ]);
    });
    const call = (port: string): GraphEditOp[] => [
      { op: 'add_node', graph: 'main', node: { id: 'e', type: 'subgraph', graph: 'echo' } },
      { op: 'connect', graph: 'main', from: 'src.signal', to: `e.${port}` },
    ];

    it('a renamed port: who calls it since follows with its wires, and the undo of the undo too', async () => {
      const rename = await edit([{ op: 'set_port', graph: 'echo', id: 'in', side: 'output', port: 'signal', name: 'audio' }]);
      await edit(call('audio'));
      const before = snapshot();
      const undo = await store.undoGraphChanges([rename.id]);
      expect(await wired()).toEqual([{ name: 'signal', connection: ['src.signal'] }]);
      expect(undo.changes).toMatchObject([{ graph: 'echo' }, { graph: 'main', changed: expect.arrayContaining(['e', 'src']) }]);
      expect(validateProject((await store.loadContext()).ctx).filter((d) => d.code === 'subgraph-port-mismatch')).toEqual([]);
      await store.undoGraphChanges([undo.id]);
      expect(snapshot()).toEqual(before);
    });

    it('a port that is wired since would go: refused; one that is not wired goes', async () => {
      const added = await edit([{ op: 'add_node', graph: 'echo', node: { id: 'more', type: 'graph-input', outputs: [{ name: 'amount' }] } }]);
      await edit([{ op: 'add_node', graph: 'main', node: { id: 'e', type: 'subgraph', graph: 'echo' } }]);
      const wire = await edit([{ op: 'connect', graph: 'main', from: 'src.signal', to: 'e.amount' }]);
      const before = snapshot();
      expect(await refused(store.undoGraphChanges([added.id]))).toMatchObject({ status: 409, code: 'undo-conflict', message: 'main was changed after this' });
      expect(snapshot()).toEqual(before);
      await store.undoGraphChanges([wire.id]);
      await store.undoGraphChanges([added.id]);
      expect((await wired()).map((p) => p.name)).toEqual(['signal']);
    });

    it('a caller whose file has comments, or cannot be read, is not written again', async () => {
      const rename = await edit([{ op: 'set_port', graph: 'echo', id: 'in', side: 'output', port: 'signal', name: 'audio' }]);
      await edit(call('audio'));
      const text = read('graphs/main.yml');
      for (const now of [`# mine\n${text}`, `${text}\nnodes: [`]) {
        await fsp.writeFile(abs('graphs/main.yml'), now);
        expect(await refused(store.undoGraphChanges([rename.id]))).toMatchObject({ code: 'undo-conflict', message: 'main was changed after this' });
        expect(read('graphs/main.yml')).toBe(now);
      }
    });
  });

  it('names the graphs that were changed after it', async () => {
    const change = await edit(ECHO);
    await userSaves(changeNode('echo', { action: 'My words' }));
    expect((await refused(store.undoGraphChanges([change.id]))).message).toBe('main was changed after this');
  });

  it('a problem the change had solved may come back', async () => {
    await fsp.writeFile(abs('graphs/main.yml'), read('graphs/main.yml').replace(/\n*$/, '\n') + '  - id: ghost\n    type: no/such\n    action: ""\n');
    const before = snapshot();
    const change = await edit([{ op: 'remove_node', graph: 'main', id: 'ghost' }]);
    await store.undoGraphChanges([change.id]);
    expect(snapshot()).toEqual(before);
  });

  it('what is already as it was before: nothing to undo', async () => {
    const before = read('graphs/main.yml');
    const change = await edit([note('a')]);
    await fsp.writeFile(abs('graphs/main.yml'), before);
    expect(await refused(store.undoGraphChanges([change.id]))).toMatchObject({ status: 409, code: 'undo-nothing' });
  });

  it('unknown, malformed and already undone ids', async () => {
    const change = await edit([note('a')]);
    for (const ids of [undefined, [], [1], 'x', Array(200).fill(change.id)]) expect(await refused(store.undoGraphChanges(ids))).toMatchObject({ status: 400 });
    expect(await refused(store.undoGraphChanges([change.id, 'nope']))).toMatchObject({ status: 404 });
    await store.undoGraphChanges([change.id]);
    expect(await refused(store.undoGraphChanges([change.id]))).toMatchObject({ status: 409, message: 'this change is already undone' });
  });

  it('runs after a save that is on its way, on what that save wrote', async () => {
    const change = await edit([note('a')]);
    const { nodes, ...rest } = await main();
    const save = store.save({ graphs: { main: { ...rest, nodes: [...nodes, { id: 'mine', type: 'comment', action: 'm', inputs: [], outputs: [] }] } } }, git);
    await Promise.all([save, store.undoGraphChanges([change.id])]);
    const ids = (await main()).nodes.map((n) => n.id);
    expect(ids).toContain('mine');
    expect(ids).not.toContain('a');
  });
});

describe('the changes and saves', () => {
  it('a save without a message names the unsaved changes that count, and they get its commit', async () => {
    const a = await edit([note('a')], 'Added a');
    const b = await edit([note('b')], 'Added b');
    const c = await edit([note('c')], 'Added c');
    await store.undoGraphChanges([b.id]);
    const saved = await store.save({}, git);
    expect(saved.message).toBe('Save: Added a (+1 more)');
    const commit = saved.commit!.slice(0, 7);
    expect([byId(a.id).commit, byId(b.id).commit, byId(c.id).commit]).toEqual([commit, undefined, commit]);
    const undo = await store.undoGraphChanges([a.id]);
    expect((await userSaves((g) => ({ ...g, description: 'new' }))).message).toBe('Save: graphs main; Undid: Added a');
    expect(byId(undo.id).commit).toMatch(/^[0-9a-f]{7}$/);
  });

  it('a message of the user stays as it is; nothing left to commit is no commit', async () => {
    const a = await edit([note('a')], 'Added a');
    await git.commitAll('in a terminal');
    const nothing = await store.save({}, git);
    expect(nothing).toMatchObject({ commit: null, message: 'Save' });
    expect(byId(a.id).commit).toBeNull();
    await edit([note('b')], 'Added b');
    expect((await store.save({ message: 'Mine' }, git)).message).toBe('Mine');
  });

  it('a change made while a message is left out of the conversation: only its graphs are named', async () => {
    await store.editGraphs(ECHO, { summary: 'What the user said in private', about: () => ({ leftOut: true }) });
    expect((await store.save({}, git)).message).toBe('Save: main, fx/echo');
  });
});

describe('GraphChanges', () => {
  const files = (text: string): GraphFiles => [{ file: 'graphs/main.yml', text }];
  const add = (changes: GraphChanges, size = 1) =>
    changes.add({ summary: 's', changes: [], former: { graphs: new Map([['main', { before: files('a'.repeat(size)), after: files('b') }]]), errors: [] } });

  it('keeps the newest changes, the files of the last 50 and at most 20 MB of them', () => {
    const changes = new GraphChanges();
    for (let i = 0; i < MAX_GRAPH_CHANGES + 5; i++) add(changes);
    expect(changes.list()).toHaveLength(MAX_GRAPH_CHANGES);
    expect(changes.list().filter((c) => !c.final)).toHaveLength(MAX_UNDOABLE);
    expect(changes.list().slice(0, -MAX_UNDOABLE).every((c) => c.final)).toBe(true);
    const first = changes.list()[0].id;
    expect(() => changes.toUndo([first])).toThrow('too old');
    add(changes, MAX_FORMER_BYTES - 1);
    expect(changes.list().filter((c) => !c.final)).toHaveLength(1);
    add(changes, MAX_FORMER_BYTES + 1);
    expect(changes.list().filter((c) => !c.final)).toHaveLength(0);
  });

  it('tells the agent once what the user undid, again only after it was brought back and undone once more', () => {
    const changes = new GraphChanges();
    const former = { graphs: new Map(), errors: [] };
    const undo = (id: string) => changes.add({ summary: 'u', changes: [], former, undoes: [id] }).id;
    const a = add(changes).id;
    expect(changes.takeUndone('message')).toEqual([]);
    const u = undo(a);
    expect(changes.takeUndone('message').map((c) => c.change.id)).toEqual([a]);
    expect(changes.takeUndone('message')).toEqual([]);
    const back = undo(u);
    expect(changes.takeUndone('message')).toEqual([]);
    undo(back);
    expect(changes.takeUndone('message').map((c) => c.change.id)).toEqual([a]);
    // whoever edits is told as well: a background worker reads no message
    expect(changes.takeUndone('edit').map((c) => c.change.id)).toEqual([a]);
    expect(changes.takeUndone('edit')).toEqual([]);
  });
});

/** Every node, port list and field in which `now` differs from `after` is the user's work: `result` must still have it. */
function lostWork(after: GraphDoc, now: GraphDoc, result: GraphDoc): string[] {
  const lost: string[] = [];
  const at = (g: GraphDoc, id: string) => g.nodes.find((n) => n.id === id) as Record<string, unknown> | undefined;
  const wires = (g: GraphDoc) => new Set(g.nodes.flatMap((n) => n.inputs.flatMap((p) => p.connection.map((c) => `${c} > ${n.id}.${p.name}`))));
  for (const node of now.nodes) {
    const [was, is] = [at(after, node.id), at(result, node.id)];
    for (const [key, value] of Object.entries(node)) {
      if (key === 'inputs' || key === 'outputs' || deepEqual(was?.[key], value)) continue;
      if (!deepEqual(is?.[key], value)) lost.push(`${node.id}.${key}`);
    }
  }
  for (const node of after.nodes) if (!at(now, node.id) && at(result, node.id)) lost.push(`${node.id} came back`);
  const [a, n, r] = [after, now, result].map(wires);
  for (const w of n) if (!a.has(w) && !r.has(w)) lost.push(`wire ${w}`);
  for (const w of a) if (!n.has(w) && r.has(w)) lost.push(`wire ${w} came back`);
  if (now.description !== after.description && result.description !== now.description) lost.push('description');
  return lost;
}

describe('undoFiles', () => {
  it('random changes of the agent and of the user after them: an undo is refused or keeps all of the user’s work', () => {
    const type = (inputs: string[], outputs: string[]) => ({ function: 'x', inputs: inputs.map((name) => ({ name })), outputs: outputs.map((name) => ({ name })) });
    const nodeTypes = { t: type(['in', 'mod'], ['out']) } as unknown as ProjectContext['nodeTypes'];
    let undone = 0;
    let conflicts = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const rng = makeRng(seed);
      const op = (g: GraphDoc, who: string, i: number): GraphEditOp => {
        const ids = g.nodes.map((n) => n.id);
        const id = rng.pick(ids);
        return rng.pick<GraphEditOp>([
          { op: 'add_node', graph: 'main', node: { id: `${who}${i}`, type: 't', action: who } },
          { op: 'set_node', graph: 'main', id, set: { action: `${who} ${i}` } },
          { op: 'set_node', graph: 'main', id, set: { label: `${who} ${i}` } },
          { op: 'set_node', graph: 'main', id, set: { position: { x: rng.int(900), y: rng.int(900) } } },
          { op: 'connect', graph: 'main', from: `${rng.pick(ids)}.out`, to: `${id}.${rng.pick(['in', 'mod'])}` },
          { op: 'remove_node', graph: 'main', id },
          { op: 'rename_node', graph: 'main', id, to: `${who}r${i}` },
          { op: 'set_graph', graph: 'main', description: `${who} ${i}` },
        ]);
      };
      const run = (g: GraphDoc, who: string, n: number): GraphDoc => {
        for (let i = 0; i < n; i++) {
          try {
            g = applyGraphEdit({ graphs: { main: g }, nodeTypes, main: 'main' }, [op(g, who, i)]).graphs.main;
          } catch {
            // an operation that does not fit: the next one
          }
          if (g.nodes.length < 2) break;
        }
        return g;
      };
      const start = run({ description: '', nodes: ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ id, type: 't', action: '', position: { x: i * 400, y: 0 }, inputs: [{ name: 'in', connection: [] }, { name: 'mod', connection: [] }], outputs: [{ name: 'out', connection: [] }] })) }, 's', 6);
      const after = run(start, 'agent', 1 + rng.int(4));
      const now = run(after, 'user', 1 + rng.int(4));
      const text = (g: GraphDoc): GraphFiles => [{ file: 'graphs/main.yml', text: serializeGraphYaml(g) }];
      const parsed = (f: GraphFiles) => parseGraphYaml(f[0].text, 'main').value;
      const out = undoFiles('main', text(now), { before: text(start), after: text(after) });
      if (out === null) {
        conflicts++;
        continue;
      }
      undone++;
      expect(lostWork(parsed(text(after)), parsed(text(now)), parsed(out)), `seed ${seed}`).toEqual([]);
    }
    expect(undone).toBeGreaterThan(100);
    expect(conflicts).toBeGreaterThan(20);
  });
});
