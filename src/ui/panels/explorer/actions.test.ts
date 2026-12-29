import { act } from '@testing-library/react';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetWorkbenchForTests, workbench } from '../../state/workbench';
import { flushPromises, makeGraph, makeNode, makeNodeType } from '../../test/fixtures';
import {
  applyRenames,
  createEntity,
  deleteWithConfirm,
  duplicateEntity,
  entityNames,
  isBuiltinType,
  lockedReason,
  newAppGraphDoc,
  newNodeTypeDoc,
  renameEntity,
  setMainGraph,
  usagesOfGraph,
  usagesOfType,
} from './actions';
import { seedStore } from './testing';

const initial = useStore.getState();

function seedMaps() {
  seedStore({ graphs: { main: makeGraph([makeNode('x', 'idea')]), m: { ...makeGraph([makeNode('a', 'idea')]), kind: 'map' } } });
  return useStore.getState().graphs;
}

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  useStore.setState(initial, true);
  seedStore({
    graphs: {
      main: makeGraph([makeNode('app', 'output'), makeNode('osc1', 'audio/oscillator')]),
      'examples/synth': makeGraph([makeNode('osc1', 'audio/oscillator'), makeNode('osc2', 'audio/oscillator'), makeNode('v', 'subgraph', { graph: 'lib/voice' })]),
      'lib/voice': makeGraph([makeNode('in1', 'graph-input')]),
    },
    nodes: {
      output: makeNodeType({ inputs: [{ name: 'content' }, { name: 'title' }, { name: 'style' }] }),
      'audio/oscillator': makeNodeType(),
      'ui/button': makeNodeType(),
    },
  });
});
afterEach(() => vi.restoreAllMocks());

const S = () => useStore.getState();

/** Answer the first local dialog. */
async function answer(action: string) {
  await flushPromises();
  const d = useUi.getState().localDialogs[0];
  if (!d) throw new Error('no dialog open');
  useUi.getState().resolveLocalDialog(d.id, { action });
  return d;
}

describe('entityNames', () => {
  it('lists live docs and hides pending deletes', () => {
    expect(entityNames(S(), 'graph').sort()).toEqual(['examples/synth', 'lib/voice', 'main']);
    S().deleteGraph('lib/voice');
    expect(entityNames(S(), 'graph')).not.toContain('lib/voice');
    expect(entityNames(S(), 'node').sort()).toEqual(['audio/oscillator', 'output', 'ui/button']);
  });
});

describe('templates', () => {
  it('newAppGraphDoc has an App output node with the ports of the output type', () => {
    const doc = newAppGraphDoc(makeNodeType({ inputs: [{ name: 'content' }, { name: 'title' }] }));
    expect(doc.nodes).toHaveLength(1);
    expect(doc.nodes[0]).toMatchObject({ id: 'app', type: 'output', action: '' });
    expect(doc.nodes[0].inputs.map((p) => p.name)).toEqual(['content', 'title']);
    expect(doc.nodes[0].position).toBeDefined();
  });

  it('newNodeTypeDoc guides the four fields and has one input and one output', () => {
    const def = newNodeTypeDoc();
    for (const f of ['function', 'approach', 'deliverables', 'preconditions'] as const) expect(def[f].trim().length).toBeGreaterThan(20);
    expect(def.inputs).toEqual([{ name: 'in' }]);
    expect(def.outputs).toEqual([{ name: 'out' }]);
  });
});

describe('createEntity', () => {
  it('creates an empty graph and opens it', () => {
    const open = vi.spyOn(workbench, 'openGraph');
    expect(createEntity('graph', 'sketches/idea')).toBeNull();
    expect(S().graphs['sketches/idea']).toMatchObject({ dirty: true, onDisk: false });
    expect(S().graphs['sketches/idea'].doc.nodes).toEqual([]);
    expect(open).toHaveBeenCalledWith('sketches/idea');
  });

  it('creates an app graph with an output node', () => {
    expect(createEntity('graph', 'my-app', 'app')).toBeNull();
    const nodes = S().graphs['my-app'].doc.nodes;
    expect(nodes.map((n) => [n.id, n.type])).toEqual([['app', 'output']]);
    expect(nodes[0].inputs.map((p) => p.name)).toEqual(['content', 'title', 'style']);
  });

  it('creates a node type from the template and opens its editor', () => {
    const open = vi.spyOn(workbench, 'openNodeType');
    expect(createEntity('node', 'fx/glow')).toBeNull();
    expect(S().nodeTypes['fx/glow'].doc.function).toMatch(/what is this node for/i);
    expect(open).toHaveBeenCalledWith('fx/glow');
  });

  it.each([
    ['graph', 'Main', /already exists/],
    ['graph', 'bad name', /spaces/],
    ['graph', '', /enter a name/i],
    ['node', 'UI/Button', /already exists/],
  ] as const)('refuses %s %j', (kind, name, re) => {
    const open = vi.spyOn(workbench, 'openGraph');
    const before = S();
    expect(createEntity(kind, name)).toMatch(re);
    expect(S().graphs).toBe(before.graphs);
    expect(S().nodeTypes).toBe(before.nodeTypes);
    expect(open).not.toHaveBeenCalled();
  });

  it('can re-create a name that is pending deletion', () => {
    S().deleteGraph('lib/voice');
    expect(createEntity('graph', 'lib/voice')).toBeNull();
    expect(S().pendingDeletes.graphs).not.toContain('lib/voice');
  });
});

describe('renameEntity', () => {
  it('renames a graph, rewrites subgraph references and follows the main graph', () => {
    expect(renameEntity('graph', 'lib/voice', 'lib/voice2')).toBeNull();
    expect(S().graphs['lib/voice2']).toBeDefined();
    expect(S().graphs['examples/synth'].doc.nodes.find((n) => n.id === 'v')?.graph).toBe('lib/voice2');
    expect(renameEntity('graph', 'main', 'start')).toBeNull();
    expect(S().hlg?.main).toBe('start');
    expect(S().pendingDeletes.graphs.sort()).toEqual(['lib/voice', 'main']);
  });

  it('renames a node type and rewrites the type of its nodes', () => {
    expect(renameEntity('node', 'audio/oscillator', 'audio/osc')).toBeNull();
    expect(S().graphs.main.doc.nodes.find((n) => n.id === 'osc1')?.type).toBe('audio/osc');
  });

  it('is a no-op for the same name', () => {
    const before = S().graphs;
    expect(renameEntity('graph', 'main', 'main')).toBeNull();
    expect(S().graphs).toBe(before);
  });

  it('refuses collisions and case-only renames', () => {
    expect(renameEntity('graph', 'main', 'LIB/VOICE')).toMatch(/already exists/);
    expect(renameEntity('graph', 'main', 'Main')).toMatch(/letter case/);
    expect(S().graphs.main).toBeDefined();
  });
});

describe('applyRenames', () => {
  it('applies every pair in order', () => {
    expect(
      applyRenames('graph', [
        ['examples/synth', 'x/synth'],
        ['lib/voice', 'x/voice'],
      ]),
    ).toBeNull();
    expect(Object.keys(S().graphs).sort()).toEqual(['main', 'x/synth', 'x/voice']);
  });

  it('stops at the first failure', () => {
    expect(
      applyRenames('graph', [
        ['lib/voice', 'main'],
        ['examples/synth', 'x/synth'],
      ]),
    ).toMatch(/could not move “lib\/voice”/i);
    expect(S().graphs['examples/synth']).toBeDefined();
  });
});

describe('duplicateEntity', () => {
  it('duplicates next to the original with a free name', () => {
    expect(duplicateEntity('graph', 'examples/synth')).toBe('examples/synth-copy');
    expect(duplicateEntity('graph', 'examples/synth')).toBe('examples/synth-copy2');
    expect(S().graphs['examples/synth-copy'].doc).toEqual(S().graphs['examples/synth'].doc);
    expect(S().graphs['examples/synth-copy'].doc).not.toBe(S().graphs['examples/synth'].doc);
    expect(S().graphs['examples/synth-copy'].doc.nodes[0]).not.toBe(S().graphs['examples/synth'].doc.nodes[0]);
    expect(S().graphs['examples/synth-copy']).toMatchObject({ dirty: true, onDisk: false });
  });

  it('duplicates node types', () => {
    expect(duplicateEntity('node', 'ui/button')).toBe('ui/button-copy');
    expect(S().nodeTypes['ui/button-copy'].doc).toEqual(S().nodeTypes['ui/button'].doc);
  });

  it('returns null for unknown docs', () => {
    expect(duplicateEntity('graph', 'nope')).toBeNull();
    expect(duplicateEntity('node', 'nope')).toBeNull();
  });
});

describe('usages', () => {
  it('usagesOfType lists graphs and node ids, sorted by graph', () => {
    expect(usagesOfType(S().graphs, 'audio/oscillator')).toEqual([
      { graph: 'examples/synth', nodes: ['osc1', 'osc2'] },
      { graph: 'main', nodes: ['osc1'] },
    ]);
    expect(usagesOfType(S().graphs, 'ui/button')).toEqual([]);
  });

  it('(maps) the ideas of a map are no usages of the project\'s own type of that name', () => {
    const graphs = seedMaps();
    expect(usagesOfType(graphs, 'idea')).toEqual([{ graph: 'main', nodes: ['x'] }]);
  });

  it('usagesOfGraph lists subgraph callers', () => {
    expect(usagesOfGraph(S().graphs, 'lib/voice')).toEqual([{ graph: 'examples/synth', nodes: ['v'] }]);
    expect(usagesOfGraph(S().graphs, 'main')).toEqual([]);
  });
});

describe('setMainGraph', () => {
  it('updates .hlg (pending until save)', () => {
    setMainGraph('examples/synth');
    expect(S().hlg?.main).toBe('examples/synth');
    expect(S().hlgDirty).toBe(true);
  });
});

describe('deleteWithConfirm', () => {
  it('does nothing when cancelled', async () => {
    const p = deleteWithConfirm('graph', { kind: 'leaf', path: 'lib/voice' });
    await answer('Cancel');
    await expect(p).resolves.toBe(false);
    expect(S().graphs['lib/voice']).toBeDefined();
  });

  it('does nothing when dismissed', async () => {
    const p = deleteWithConfirm('graph', { kind: 'leaf', path: 'lib/voice' });
    await answer('');
    await expect(p).resolves.toBe(false);
    expect(S().pendingDeletes.graphs).toEqual([]);
  });

  it('deletes after confirmation (pending until save) and warns about subgraph callers', async () => {
    const p = deleteWithConfirm('graph', { kind: 'leaf', path: 'lib/voice' });
    const d = await answer('Delete');
    await expect(p).resolves.toBe(true);
    expect(d.title).toBe('Delete graph?');
    expect(d.markdown).toContain('`lib/voice`');
    expect(d.markdown).toMatch(/subgraph in `examples\/synth`/);
    expect(d.actions).toEqual(['Cancel', 'Delete']);
    expect(S().graphs['lib/voice']).toBeUndefined();
    expect(S().pendingDeletes.graphs).toEqual(['lib/voice']);
  });

  it('warns when deleting the main graph', async () => {
    const p = deleteWithConfirm('graph', { kind: 'leaf', path: 'main' });
    const d = await answer('Cancel');
    await p;
    expect(d.markdown).toMatch(/main graph/);
  });

  it('warns about nodes using a node type', async () => {
    const p = deleteWithConfirm('node', { kind: 'leaf', path: 'audio/oscillator' });
    const d = await answer('Delete');
    await p;
    expect(d.title).toBe('Delete node type?');
    expect(d.markdown).toMatch(/3 nodes in `examples\/synth`, `main` use it/);
    expect(S().pendingDeletes.nodes).toEqual(['audio/oscillator']);
  });

  it('deletes a whole folder', async () => {
    seedStore({ graphs: { main: makeGraph(), 'a/x': makeGraph(), 'a/sub/y': makeGraph(), ab: makeGraph() } });
    const p = deleteWithConfirm('graph', { kind: 'folder', path: 'a' });
    const d = await answer('Delete');
    await p;
    expect(d.title).toBe('Delete folder?');
    expect(d.markdown).toMatch(/2 graphs/);
    expect(Object.keys(S().graphs).sort()).toEqual(['ab', 'main']);
  });

  it('offers Undo in the toast', async () => {
    const before = S().graphs['lib/voice'].doc;
    const p = deleteWithConfirm('graph', { kind: 'leaf', path: 'lib/voice' });
    await answer('Delete');
    await p;
    const toast = useUi.getState().toasts.at(-1);
    expect(toast?.message).toMatch(/Deleted graph “lib\/voice”/);
    toast?.actions?.[0].run();
    expect(S().graphs['lib/voice'].doc).toEqual(before);
    expect(S().pendingDeletes.graphs).toEqual([]);
  });

  it('Undo puts the doc back exactly as it was (clean, on disk, undo history), so deleting it again still removes the file', async () => {
    act(() => S().updateGraph('lib/voice', (g) => ({ ...g, description: 'edited' })));
    act(() => S().undo('lib/voice'));
    const before = S().graphs['lib/voice'];
    expect(before.future).toHaveLength(1);
    const p = deleteWithConfirm('graph', { kind: 'leaf', path: 'lib/voice' });
    await answer('Delete');
    await p;
    useUi.getState().toasts.at(-1)?.actions?.[0].run();
    expect(S().graphs['lib/voice']).toEqual(before);
    expect(S().graphs['lib/voice'].dirty).toBe(false);
    expect(S().isDirty()).toBe(false);
    const again = deleteWithConfirm('graph', { kind: 'leaf', path: 'lib/voice' });
    await answer('Delete');
    await again;
    expect(S().pendingDeletes.graphs).toEqual(['lib/voice']);
  });

  it('Undo of a node type delete restores it clean too', async () => {
    const before = S().nodeTypes['ui/button'];
    const p = deleteWithConfirm('node', { kind: 'leaf', path: 'ui/button' });
    await answer('Delete');
    await p;
    useUi.getState().toasts.at(-1)?.actions?.[0].run();
    expect(S().nodeTypes['ui/button']).toEqual(before);
    expect(S().pendingDeletes.nodes).toEqual([]);
    expect(S().isDirty()).toBe(false);
  });

  it('Undo of a folder delete restores every doc in it', async () => {
    seedStore({ graphs: { main: makeGraph(), 'a/x': makeGraph(), 'a/sub/y': makeGraph() } });
    const p = deleteWithConfirm('graph', { kind: 'folder', path: 'a' });
    await answer('Delete');
    await p;
    useUi.getState().toasts.at(-1)?.actions?.[0].run();
    expect(Object.keys(S().graphs).sort()).toEqual(['a/sub/y', 'a/x', 'main']);
    expect(S().pendingDeletes.graphs).toEqual([]);
    expect(S().isDirty()).toBe(false);
  });

  it('Undo after the delete was saved brings the doc back as unsaved, so the next save writes the file again', async () => {
    const p = deleteWithConfirm('graph', { kind: 'leaf', path: 'lib/voice' });
    await answer('Delete');
    await p;
    // the save committed the delete: the file is gone
    useStore.setState({ pendingDeletes: { graphs: [], nodes: [] } });
    useUi.getState().toasts.at(-1)?.actions?.[0].run();
    const g = S().graphs['lib/voice'];
    expect(g.onDisk).toBe(false);
    expect(g.dirty).toBe(true);
    expect(g.doc.nodes.map((n) => n.id)).toEqual(['in1']);
  });

  it('Undo of a never-saved doc restores it unsaved', async () => {
    act(() => void S().createGraph('draft'));
    const before = S().graphs.draft;
    const p = deleteWithConfirm('graph', { kind: 'leaf', path: 'draft' });
    await answer('Delete');
    await p;
    expect(S().pendingDeletes.graphs).toEqual([]);
    useUi.getState().toasts.at(-1)?.actions?.[0].run();
    expect(S().graphs.draft).toEqual(before);
  });

  it('Undo never overwrites a doc created with the same name in the meantime', async () => {
    const p = deleteWithConfirm('graph', { kind: 'leaf', path: 'lib/voice' });
    await answer('Delete');
    await p;
    const undo = useUi.getState().toasts.at(-1)?.actions?.[0];
    act(() => void S().createGraph('lib/voice', makeGraph([makeNode('fresh', 'ui/button')])));
    undo?.run();
    expect(S().graphs['lib/voice'].doc.nodes.map((n) => n.id)).toEqual(['fresh']);
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/already exists/);
  });

  it('returns false for unknown targets without asking', async () => {
    await expect(deleteWithConfirm('graph', { kind: 'leaf', path: 'nope' })).resolves.toBe(false);
    expect(useUi.getState().localDialogs).toEqual([]);
  });
});

describe('built-in node types', () => {
  it('knows the special core types', () => {
    for (const t of ['output', 'freeform', 'graph-input', 'graph-output', 'subgraph', 'comment']) expect(isBuiltinType(t)).toBe(true);
    expect(isBuiltinType('ui/button')).toBe(false);
    expect(isBuiltinType('custom/output')).toBe(false);
  });

  it('locks them (node types only)', () => {
    expect(lockedReason('node', 'output')).toMatch(/built into halugraph/);
    expect(lockedReason('graph', 'output')).toBeNull();
    expect(lockedReason('node', 'ui/button')).toBeNull();
  });
});
