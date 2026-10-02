import { connect, getEdges, graphInterface, type GraphDoc } from '../../../shared';
import { useStore } from '../../state/store';
import { COALESCE_WINDOW_MS } from '../../state/history';
import { useUi } from '../../state/ui';
import { flushPromises } from '../../test/fixtures';
import {
  addNodeOfType,
  applyPositions,
  askAgentAboutNode,
  autoWire,
  bulkMoveWires,
  connectPorts,
  copySelection,
  deleteEdges,
  deleteSelection,
  disconnectNode,
  disconnectPortWires,
  duplicateSelection,
  dropWireOnNode,
  extractSelectionToSubgraph,
  findEdge,
  graphNameProblem,
  newGesture,
  normalizeGraphName,
  nudgeSelection,
  pasteInto,
  peersOf,
  promptRenameNode,
  promptRenamePort,
  reconnectWire,
  removePortOf,
  renameNodeId,
  renamePortOf,
  select,
  selectAll,
  selectionOf,
  setNodeAction,
  setNodeSize,
  subgraphStatus,
  syncSubgraph,
  tidyGraph,
  uniqueGraphName,
  wireToNode,
} from './actions';
import { docNow, gnode, port, seedStore } from './test-utils';

function base(): GraphDoc {
  let g: GraphDoc = {
    description: '',
    nodes: [
      gnode('s1', 'ui/slider', { position: { x: 0, y: 0 } }),
      gnode('s2', 'ui/slider', { position: { x: 0, y: 200 } }),
      gnode('app', 'output', { inputs: [port('content'), port('title'), port('style')], outputs: [], position: { x: 500, y: 0 } }),
    ],
  };
  g = connect(g, { node: 's1', index: 1 }, { node: 'app', index: 0 });
  g = connect(g, { node: 's2', index: 1 }, { node: 'app', index: 0 });
  return g;
}

const past = (name = 'main') => useStore.getState().graphs[name].past.length;

/** Answer the currently open local dialog. */
async function answer(action: string, text?: string) {
  await flushPromises();
  const d = useUi.getState().localDialogs[0];
  expect(d, 'a dialog should be open').toBeDefined();
  useUi.getState().resolveLocalDialog(d.id, text === undefined ? { action } : { action, text });
  await flushPromises();
}

beforeEach(() => seedStore({ main: base(), other: { description: '', nodes: [] } }));

describe('selection helpers', () => {
  it('reads the selection only for its own graph', () => {
    select('main', ['s1'], ['e']);
    expect(selectionOf('main')).toEqual({ nodes: ['s1'], edges: ['e'] });
    expect(selectionOf('other')).toEqual({ nodes: [], edges: [] });
  });

  it('does not touch the store when the selection is unchanged', () => {
    select('main', ['s1']);
    const before = useStore.getState().selection;
    select('main', ['s1']);
    expect(useStore.getState().selection).toBe(before);
  });

  it('selectAll selects every node and wire', () => {
    selectAll('main');
    expect(useStore.getState().selection).toEqual({ graph: 'main', nodes: ['s1', 's2', 'app'], edges: getEdges(docNow()).map((e) => e.id) });
    selectAll('missing');
    expect(useStore.getState().selection.graph).toBe('main');
  });
});

describe('addNodeOfType', () => {
  it('creates a node with default ports at a position, selects it, one undo step', () => {
    const id = addNodeOfType('main', 'ui/slider', { position: { x: 10.6, y: 20.2 } });
    expect(id).toBe('slider1');
    const n = docNow().nodes.find((x) => x.id === 'slider1')!;
    expect(n).toMatchObject({ type: 'ui/slider', position: { x: 11, y: 20 } });
    expect(n.inputs.map((p) => p.name)).toEqual(['min', 'max']);
    expect(useStore.getState().selection).toEqual({ graph: 'main', nodes: ['slider1'], edges: [] });
    expect(past()).toBe(1);
  });

  it('picks unique ids', () => {
    addNodeOfType('main', 'ui/slider');
    addNodeOfType('main', 'ui/slider');
    expect(docNow().nodes.map((n) => n.id)).toContain('slider2');
  });

  it('creates nodes of unknown types (no ports) and special types', () => {
    expect(addNodeOfType('main', 'nope/thing')).toBe('thing1');
    expect(addNodeOfType('main', 'comment')).toBe('comment1');
    const gi = addNodeOfType('main', 'graph-input')!;
    expect(docNow().nodes.find((n) => n.id === gi)!.outputs.map((p) => p.name)).toEqual(['in']);
  });

  it('creates subgraph nodes with the target interface as ports', () => {
    const child: GraphDoc = {
      description: '',
      nodes: [gnode('f', 'graph-input', { inputs: [], outputs: [port('freq')] }), gnode('o', 'graph-output', { inputs: [port('signal')], outputs: [] })],
    };
    seedStore({ main: base(), 'synth/voice': child });
    const id = addNodeOfType('main', 'subgraph', { subgraph: 'synth/voice' })!;
    expect(id).toBe('voice1');
    const n = docNow().nodes.find((x) => x.id === id)!;
    expect(n.graph).toBe('synth/voice');
    expect(n.inputs.map((p) => p.name)).toEqual(['freq']);
    expect(n.outputs.map((p) => p.name)).toEqual(['signal']);
  });

  it('auto-wires to the first compatible port', () => {
    const id = addNodeOfType('main', 'audio/dac', { wire: { node: 's1', side: 'output', index: 0 } })!;
    expect(getEdges(docNow()).some((e) => e.source.node === 's1' && e.source.index === 0 && e.target.node === id && e.target.index === 0)).toBe(true);
    const m = addNodeOfType('main', 'input/mouse', { wire: { node: 's1', side: 'input', index: 1 } })!;
    expect(getEdges(docNow()).some((e) => e.source.node === m && e.target.node === 's1' && e.target.index === 1)).toBe(true);
    expect(past()).toBe(2); // add + wire = one step each
  });

  it('adds the node even when nothing fits the wire', () => {
    const id = addNodeOfType('main', 'comment', { wire: { node: 's1', side: 'output', index: 0 } })!;
    expect(docNow().nodes.some((n) => n.id === id)).toBe(true);
  });

  it('returns null for a missing graph and can skip selecting', () => {
    expect(addNodeOfType('nope', 'ui/slider')).toBeNull();
    addNodeOfType('main', 'ui/slider', { select: false });
    expect(useStore.getState().selection.nodes).toEqual([]);
  });
});

describe('autoWire / wireToNode', () => {
  it('skips ports that are already wired to the same peer', () => {
    let g = base();
    g = autoWire(g, 'app', { node: 's1', side: 'output', index: 1 }); // s1.element → app.content already exists
    expect(getEdges(g).filter((e) => e.source.node === 's1' && e.source.index === 1).map((e) => e.target.index)).toEqual([0, 1]);
  });

  it('wires a dangling wire into an existing node body', () => {
    expect(wireToNode('main', { node: 's1', side: 'output', index: 0 }, 's2')).toBe(true);
    expect(getEdges(docNow()).some((e) => e.source.node === 's1' && e.target.node === 's2')).toBe(true);
    expect(wireToNode('main', { node: 's1', side: 'output', index: 0 }, 's1')).toBe(false);
    expect(wireToNode('main', { node: 's1', side: 'output', index: 0 }, 'ghost')).toBe(false);
  });

  it('dropWireOnNode: wires, or says why not — but stays silent on the wire’s own node (a drag that went nowhere)', () => {
    expect(dropWireOnNode('main', { node: 's1', side: 'output', index: 0 }, 's1')).toBeNull();
    expect(past()).toBe(0);
    expect(dropWireOnNode('main', { node: 's1', side: 'output', index: 0 }, 's2')).toBeNull();
    expect(getEdges(docNow()).some((e) => e.source.node === 's1' && e.target.node === 's2')).toBe(true);
    // app has no free output for an output-side wire's far end
    expect(dropWireOnNode('main', { node: 's1', side: 'input', index: 0 }, 'app')).toBe('No free output on app for this wire.');
  });
});

describe('delete / copy / paste / duplicate', () => {
  it('deletes selected nodes and wires in one step', () => {
    const e = getEdges(docNow()).find((x) => x.source.node === 's2')!;
    select('main', ['s1'], [e.id, 'ghost-edge']);
    expect(deleteSelection('main')).toBe(true);
    expect(docNow().nodes.map((n) => n.id)).toEqual(['s2', 'app']);
    expect(getEdges(docNow())).toEqual([]);
    expect(past()).toBe(1);
    expect(useStore.getState().selection.nodes).toEqual([]);
    expect(deleteSelection('main')).toBe(false);
  });

  it('copy returns clipboard data of the selection', () => {
    expect(copySelection('main')).toBeNull();
    select('main', ['s1', 'app', 'gone']);
    const data = copySelection('main')!;
    expect(data.nodes.map((n) => n.id)).toEqual(['s1', 'app']);
  });

  it('pastes at a point (top-left there) or offset, with fresh ids, selected', () => {
    select('main', ['s1', 's2']);
    const data = copySelection('main')!;
    const ids = pasteInto('main', data, { x: 1000, y: 1000 });
    expect(ids).toEqual(['s3', 's4']);
    const pasted = docNow().nodes.filter((n) => ids.includes(n.id));
    expect(pasted.map((n) => n.position)).toEqual([
      { x: 1000, y: 1000 },
      { x: 1000, y: 1200 },
    ]);
    expect(useStore.getState().selection.nodes).toEqual(ids);
    const ids2 = pasteInto('main', data, null);
    expect(docNow().nodes.find((n) => n.id === ids2[0])!.position).toEqual({ x: 40, y: 40 });
    expect(pasteInto('main', { halugraphClipboard: 1, nodes: [] }, null)).toEqual([]);
    expect(pasteInto('missing', data, null)).toEqual([]);
  });

  it('duplicates the selection keeping internal wires', () => {
    let g = base();
    g = connect(g, { node: 's1', index: 0 }, { node: 's2', index: 0 });
    seedStore({ main: g });
    select('main', ['s1', 's2']);
    const ids = duplicateSelection('main');
    expect(ids).toEqual(['s3', 's4']);
    const edges = getEdges(docNow());
    expect(edges.some((e) => e.source.node === 's3' && e.target.node === 's4')).toBe(true);
    expect(edges.some((e) => e.source.node === 's3' && e.target.node === 'app')).toBe(false);
    expect(past()).toBe(1);
    select('main', []);
    expect(duplicateSelection('main')).toEqual([]);
  });
});

describe('moving', () => {
  it('nudges the selection; repeated nudges coalesce', () => {
    select('main', ['s1', 's2']);
    expect(nudgeSelection('main', 10, 0)).toBe(true);
    nudgeSelection('main', 0, 50);
    expect(docNow().nodes.slice(0, 2).map((n) => n.position)).toEqual([
      { x: 10, y: 50 },
      { x: 10, y: 250 },
    ]);
    expect(past()).toBe(1);
    select('main', []);
    expect(nudgeSelection('main', 10, 0)).toBe(false);
  });

  it('a drag is ONE undo step, even when the pointer rests longer than the coalesce window mid-drag', () => {
    vi.useFakeTimers();
    try {
      const drag = newGesture();
      for (let i = 1; i <= 5; i++) {
        applyPositions('main', { s1: { x: i, y: i } }, drag);
        vi.advanceTimersByTime(COALESCE_WINDOW_MS * 3); // the artist holds the node and thinks
      }
      expect(docNow().nodes[0].position).toEqual({ x: 5, y: 5 });
      expect(past()).toBe(1);
      // the next drag of the same node right away is its own step
      const again = newGesture();
      applyPositions('main', { s1: { x: 9, y: 9 } }, again);
      applyPositions('main', { s1: { x: 10, y: 10 } }, again);
      expect(past()).toBe(2);
      useStore.getState().undo('main');
      expect(docNow().nodes[0].position).toEqual({ x: 5, y: 5 });
      useStore.getState().undo('main');
      expect(docNow().nodes[0].position).toEqual({ x: 0, y: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('drag frames that change nothing (a snapped start) do not open the step; empty frames are ignored', () => {
    const drag = newGesture();
    applyPositions('main', { s1: { x: 0, y: 0 } }, drag); // where it already is
    applyPositions('main', {}, drag);
    expect(past()).toBe(0);
    applyPositions('main', { s1: { x: 20, y: 0 } }, drag);
    applyPositions('main', { s1: { x: 40, y: 0 } }, drag);
    expect(past()).toBe(1);
    useStore.getState().undo('main');
    expect(docNow().nodes[0].position).toEqual({ x: 0, y: 0 });
  });

  it('a layout without a gesture is one step per call', () => {
    applyPositions('main', { s1: { x: 1, y: 1 } });
    applyPositions('main', { s1: { x: 2, y: 2 } });
    expect(past()).toBe(2);
  });

  it('tidies the whole graph or the selection in one step', () => {
    expect(tidyGraph('main', new Map())).toBe(true);
    expect(past()).toBe(1);
    const app = docNow().nodes.find((n) => n.id === 'app')!;
    const s1 = docNow().nodes.find((n) => n.id === 's1')!;
    expect(app.position!.x).toBeGreaterThan(s1.position!.x);
    expect(tidyGraph('main', new Map())).toBe(false); // already tidy
    expect(tidyGraph('missing', new Map())).toBe(false);
  });
});

describe('wires', () => {
  it('connects with canConnect validation', () => {
    expect(connectPorts('main', { node: 's1', index: 0 }, { node: 's2', index: 0 })).toBe(true);
    expect(connectPorts('main', { node: 's1', index: 0 }, { node: 's2', index: 0 })).toBe(false); // duplicate
    expect(connectPorts('main', { node: 's1', index: 9 }, { node: 's2', index: 0 })).toBe(false);
    expect(connectPorts('nope', { node: 's1', index: 0 }, { node: 's2', index: 0 })).toBe(false);
  });

  it('reconnects one end of a wire', () => {
    const e = findEdge('main', 's1.1->app.0')!;
    expect(reconnectWire('main', e, { node: 'app', side: 'input', index: 1 })).toBe(true);
    expect(findEdge('main', 's1.1->app.1')).toBeDefined();
    expect(findEdge('main', 's1.1->app.0')).toBeUndefined();
    expect(reconnectWire('main', e, { node: 'app', side: 'input', index: 1 })).toBe(false); // edge is gone
  });

  it('deletes wires by id and drops them from the selection', () => {
    select('main', ['s1'], ['s1.1->app.0']);
    expect(deleteEdges('main', ['s1.1->app.0'])).toBe(true);
    expect(useStore.getState().selection).toMatchObject({ nodes: ['s1'], edges: [] });
    expect(deleteEdges('main', ['s1.1->app.0'])).toBe(false);
    expect(deleteEdges('main', [])).toBe(false);
  });

  it('moves all wires of a port (bulk rewire) and lists peers', () => {
    const from = { node: 'app', side: 'input' as const, index: 0 };
    expect(peersOf(docNow(), from)).toEqual([
      { node: 's1', side: 'output', index: 1 },
      { node: 's2', side: 'output', index: 1 },
    ]);
    expect(peersOf(docNow(), { node: 's1', side: 'output', index: 1 })).toEqual([{ node: 'app', side: 'input', index: 0 }]);
    expect(bulkMoveWires('main', from, { node: 'app', side: 'input', index: 1 })).toBe(true);
    expect(getEdges(docNow()).map((e) => e.id).sort()).toEqual(['s1.1->app.1', 's2.1->app.1']);
    expect(past()).toBe(1);
    expect(bulkMoveWires('main', from, { node: 'app', side: 'input', index: 2 })).toBe(false); // nothing left
    expect(bulkMoveWires('main', { node: 'app', side: 'input', index: 1 }, { node: 's1', side: 'output', index: 0 })).toBe(false); // other side
  });

  it('disconnects a port or a whole node', () => {
    expect(disconnectPortWires('main', { node: 'app', side: 'input', index: 0 })).toBe(true);
    expect(getEdges(docNow())).toEqual([]);
    expect(disconnectPortWires('main', { node: 'app', side: 'input', index: 0 })).toBe(false);
    seedStore({ main: base() });
    expect(disconnectNode('main', 'app')).toBe(true);
    expect(getEdges(docNow())).toEqual([]);
    expect(past()).toBe(1);
    expect(disconnectNode('main', 'app')).toBe(false);
    expect(disconnectNode('main', 'ghost')).toBe(false);
  });

  it('removes and renames ports', () => {
    expect(renamePortOf('main', { node: 'app', side: 'input', index: 0 }, 'kids')).toBe(true);
    expect(docNow().nodes.find((n) => n.id === 's1')!.outputs[1].connection).toEqual(['app.kids']);
    expect(renamePortOf('main', { node: 'app', side: 'input', index: 0 }, 'kids')).toBe(false);
    expect(removePortOf('main', { node: 'app', side: 'input', index: 0 })).toBe(true);
    expect(getEdges(docNow())).toEqual([]);
    expect(removePortOf('main', { node: 'app', side: 'input', index: 9 })).toBe(false);
  });
});

describe('node fields', () => {
  it('sets the action; a session with history:false after the first edit is one undo step', () => {
    setNodeAction('main', 's1', 'H');
    setNodeAction('main', 's1', 'He', { history: false });
    setNodeAction('main', 's1', 'Hello', { history: false });
    expect(docNow().nodes[0].action).toBe('Hello');
    expect(past()).toBe(1);
    useStore.getState().undo('main');
    expect(docNow().nodes[0].action).toBe('');
  });

  it('sets a (rounded) size and position of a comment; one resize gesture is one step, pauses included', () => {
    vi.useFakeTimers();
    try {
      const resize = newGesture();
      setNodeSize('main', 's1', { width: 300.4, height: 200.6 }, { x: 5.2, y: 6.7 }, resize);
      expect(docNow().nodes[0]).toMatchObject({ size: { width: 300, height: 201 }, position: { x: 5, y: 7 } });
      vi.advanceTimersByTime(COALESCE_WINDOW_MS * 3);
      setNodeSize('main', 's1', { width: 310, height: 210 }, undefined, resize);
      expect(past()).toBe(1);
      setNodeSize('main', 's1', { width: 320, height: 210 }, undefined, newGesture());
      expect(past()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renames node ids with validation and keeps the selection', () => {
    select('main', ['s1']);
    expect(renameNodeId('main', 's1', ' slider_a ')).toBeNull();
    expect(docNow().nodes[0].id).toBe('slider_a');
    expect(useStore.getState().selection.nodes).toEqual(['slider_a']);
    expect(renameNodeId('main', 'slider_a', 's2')).toMatch(/already exists/);
    expect(renameNodeId('main', 'slider_a', '1bad')).toMatch(/not a valid/);
    expect(renameNodeId('main', 'slider_a', 'a.b')).toMatch(/not a valid/);
    expect(renameNodeId('main', 'slider_a', 'slider_a')).toBeNull();
    expect(renameNodeId('missing', 'x', 'y')).toMatch(/does not exist/);
  });
});

describe('subgraphs', () => {
  const child = (): GraphDoc => ({
    description: '',
    nodes: [gnode('f', 'graph-input', { inputs: [], outputs: [port('freq')] }), gnode('o', 'graph-output', { inputs: [port('signal')], outputs: [] })],
  });

  it('reports the status of a subgraph node', () => {
    const graphs = { main: { doc: base() }, voice: { doc: child() } };
    const n = gnode('v', 'subgraph', { graph: 'voice', inputs: [port('freq')], outputs: [port('signal')] });
    expect(subgraphStatus(graphs, 'main', n)).toBe('ok');
    expect(subgraphStatus(graphs, 'main', { ...n, inputs: [] })).toBe('mismatch');
    expect(subgraphStatus(graphs, 'main', { ...n, graph: 'gone' })).toBe('missing');
    expect(subgraphStatus(graphs, 'main', { ...n, graph: 'main' })).toBe('self');
    expect(subgraphStatus(graphs, 'main', { ...n, graph: undefined })).toBe('none');
    expect(subgraphStatus(graphs, 'main', { ...n, graph: '  ' })).toBe('none');
  });

  it('syncs ports with the target interface', () => {
    const g: GraphDoc = { description: '', nodes: [gnode('v', 'subgraph', { graph: 'voice', inputs: [], outputs: [] })] };
    seedStore({ main: g, voice: child() });
    expect(syncSubgraph('main', 'v')).toBe(true);
    expect(docNow().nodes[0].inputs.map((p) => p.name)).toEqual(graphInterface(child()).inputs.map((p) => p.name));
    expect(syncSubgraph('main', 'v')).toBe(false);
    expect(syncSubgraph('main', 'ghost')).toBe(false);
  });
});

describe('names', () => {
  it('normalizes and validates new graph names', () => {
    expect(normalizeGraphName('  /synth\\voice.yml/ ')).toBe('synth/voice');
    expect(uniqueGraphName('a', ['a', 'a2'])).toBe('a3');
    expect(uniqueGraphName('b', ['a'])).toBe('b');
    expect(graphNameProblem('', 'main')).toMatch(/enter a name/);
    expect(graphNameProblem('main', 'main')).toMatch(/this graph/);
    expect(graphNameProblem('other', 'main')).toMatch(/already exists/);
    expect(graphNameProblem('a/../b', 'main')).toMatch(/not a valid/);
    expect(graphNameProblem('new/one', 'main')).toBeNull();
    // Ctrl+G: names Windows cannot store are refused with the shared rule (spec §10)
    expect(graphNameProblem('parts/con', 'main')).toMatch(/“con” is a reserved device name on Windows — pick another name/);
    expect(graphNameProblem('parts.', 'main')).toMatch(/ends with a dot, which Windows drops/);
  });

  it('refuses names that differ only in letter case from a graph or folder (they collide on macOS / Windows)', () => {
    const empty: GraphDoc = { description: '', nodes: [] };
    seedStore({ main: empty, 'Synth/voice': empty, 'fx/Reverb': empty });
    expect(graphNameProblem('MAIN', 'fx/Reverb')).toMatch(/“main” already exists \(names are not case-sensitive\)/);
    expect(graphNameProblem('fx/reverb', 'main')).toMatch(/already exists/);
    expect(graphNameProblem('synth/pad', 'main')).toMatch(/folder “synth” differs only in letter case from “Synth”/);
    expect(graphNameProblem('Synth/pad', 'main')).toBeNull();
    expect(graphNameProblem('FX/delay', 'main')).toMatch(/folder “FX” differs only in letter case from “fx”/);
    expect(graphNameProblem('synthy/pad', 'main')).toBeNull();
    expect(graphNameProblem('Main-part', 'main')).toBeNull();
    // unique names are free case-insensitively too
    expect(uniqueGraphName('Main', ['main', 'main2'])).toBe('Main3');
    expect(uniqueGraphName('x', ['X'])).toBe('x2');
  });
});

describe('dialogs', () => {
  it('extracts the selection into a new graph (re-asking on a bad name)', async () => {
    select('main', ['s1', 's2', 'app']);
    const p = extractSelectionToSubgraph('main');
    await answer('Extract', 'other'); // exists → asked again
    expect(useUi.getState().localDialogs[0].markdown).toMatch(/already exists/);
    await answer('Extract', 'parts/aux'); // a Windows device name → asked again, saying why
    expect(useUi.getState().localDialogs[0].markdown).toMatch(/“aux” is a reserved device name on Windows/);
    await answer('Extract', 'parts/sliders.yml');
    const name = await p;
    expect(name).toBe('parts/sliders');
    const child = docNow('parts/sliders');
    expect(child.nodes.map((n) => n.type).sort()).toEqual(['graph-output', 'graph-output', 'ui/slider', 'ui/slider']);
    const parent = docNow('main');
    const sub = parent.nodes.find((n) => n.type === 'subgraph')!;
    expect(sub.graph).toBe('parts/sliders');
    expect(parent.nodes.some((n) => n.id === 'app')).toBe(true); // output stays
    expect(useStore.getState().selection.nodes).toEqual([sub.id]);
    expect(useStore.getState().graphs['parts/sliders'].dirty).toBe(true);
    expect(past()).toBe(1);
    // Ctrl+Z undoes the whole extract as one step — the new graph goes too; Ctrl+Shift+Z brings both back
    const before = parent;
    useStore.getState().undo('main');
    expect(useStore.getState().graphs['parts/sliders']).toBeUndefined();
    expect(docNow('main').nodes.some((n) => n.type === 'subgraph')).toBe(false);
    useStore.getState().redo('main');
    expect(docNow('main')).toEqual(before);
    expect(docNow('parts/sliders')).toEqual(child);
  });

  it('extract: cancel, nothing selected, only graph-level nodes', async () => {
    select('main', ['s1']);
    const p = extractSelectionToSubgraph('main');
    await answer('Cancel');
    expect(await p).toBeNull();
    expect(Object.keys(useStore.getState().graphs).sort()).toEqual(['main', 'other']);

    select('main', []);
    expect(await extractSelectionToSubgraph('main')).toBeNull();
    select('main', ['app']);
    expect(await extractSelectionToSubgraph('main')).toBeNull();
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/stay in their graph/);
  });

  it('renames a node through a dialog, re-asking on errors', async () => {
    const p = promptRenameNode('main', 's1');
    await answer('Rename', 's2');
    expect(useUi.getState().localDialogs[0].markdown).toMatch(/already exists/);
    await answer('Rename', 'bass');
    expect(await p).toBe(true);
    expect(docNow().nodes[0].id).toBe('bass');
    const q = promptRenameNode('main', 'bass');
    await answer('Cancel');
    expect(await q).toBe(false);
  });

  it('renames a port through a dialog', async () => {
    const p = promptRenamePort('main', { node: 'app', side: 'input', index: 1 });
    await answer('Rename', 'heading');
    expect(await p).toBe(true);
    expect(docNow().nodes.find((n) => n.id === 'app')!.inputs[1].name).toBe('heading');
    expect(await promptRenamePort('main', { node: 'app', side: 'input', index: 7 })).toBe(false);
  });

  it('asking the agent about a node saves unsaved edits first (the agent reads the files)', async () => {
    const order: string[] = [];
    useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'unsaved' }));
    useStore.setState({
      save: vi.fn(async () => (order.push('save'), { commit: 'c', message: 'Save', written: [], deleted: [] })),
      sendAgentMessage: vi.fn(async () => void order.push('send')),
    });
    const p = askAgentAboutNode('main', 's1');
    await answer('Send', 'What does it do?');
    expect(await p).toBe(true);
    expect(order).toEqual(['save', 'send']);
  });

  it('asks the agent about a node with context', async () => {
    const send = vi.fn(async () => {});
    useStore.setState({ sendAgentMessage: send });
    const p = askAgentAboutNode('main', 's1');
    await answer('Send', '  What does it do?  ');
    expect(await p).toBe(true);
    expect(send).toHaveBeenCalledWith('What does it do?', { graph: 'main', nodes: ['s1'] });
    const q = askAgentAboutNode('main', 's1');
    await answer('Send', '   ');
    expect(await q).toBe(false);
    send.mockRejectedValueOnce(new Error('offline'));
    const r = askAgentAboutNode('main', 's1');
    await answer('Send', 'hi');
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', message: 'offline' });
    // the question is not lost: it opens again with the text (Cancel there discards it)
    expect(useUi.getState().localDialogs[0]).toMatchObject({ title: 'Ask the agent about s1', input: { default: 'hi' } });
    expect(useUi.getState().localDialogs[0].markdown).toContain('offline');
    await answer('Cancel');
    expect(await r).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('asking the agent about a node: Cancel on "Overwrite changes on disk?" keeps the typed question', async () => {
    const save = vi.fn(async () => ({ commit: 'c', message: 'Save', written: [], deleted: [] }));
    const send = vi.fn(async () => {});
    useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'unsaved' }));
    useStore.setState((s) => ({ save, sendAgentMessage: send, graphs: { ...s.graphs, main: { ...s.graphs.main, onDisk: true, conflict: true } } }));
    const p = askAgentAboutNode('main', 's1');
    await answer('Send', 'What does it do?');
    expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?');
    await answer('Cancel');
    const again = useUi.getState().localDialogs[0];
    expect(again).toMatchObject({ title: 'Ask the agent about s1', input: { multiline: true, default: 'What does it do?' } });
    expect(again.markdown).toMatch(/Not sent/);
    expect(save).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await answer('Send', 'What does it do, really?');
    expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?');
    await answer('Overwrite');
    expect(await p).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('What does it do, really?', { graph: 'main', nodes: ['s1'] });
  });
});
