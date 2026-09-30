import {
  addNode,
  addPort,
  canConnect,
  connect,
  createNode,
  disconnect,
  disconnectPort,
  edgeId,
  findNode,
  getEdges,
  graphInterface,
  moveConnections,
  moveNodes,
  movePort,
  normalizeGraph,
  reconnectEdge,
  removeEdges,
  removeNodes,
  removePort,
  renameGraphReferences,
  renameNode,
  renamePort,
  renameTypeReferences,
  syncSubgraphPorts,
  updateNode,
} from './graph';
import type { GraphDoc, NodeTypeDef, Side } from './types';
import { clone, deepFreeze, invariantProblems, mkGraph, mkNode, rawWire } from './testHelpers';

/**
 * slider1.value   → osc1.frequency
 * slider1.element → out1.content
 * osc1.signal     → dac1.left, dac1.right
 */
function fixture(): GraphDoc {
  const g = mkGraph([
    mkNode('slider1', 'ui/slider', ['min', 'max'], ['value', 'element'], { position: { x: 0, y: 0 } }),
    mkNode('osc1', 'audio/oscillator', ['frequency', 'type'], ['signal'], { position: { x: 100, y: 0 } }),
    mkNode('dac1', 'audio/dac', ['left', 'right'], [], { position: { x: 200, y: 0 } }),
    mkNode('out1', 'output', ['content', 'title'], [], { position: { x: 200, y: 100 } }),
  ]);
  rawWire(g, ['slider1.value', 'osc1.frequency'], ['slider1.element', 'out1.content'], ['osc1.signal', 'dac1.left'], ['osc1.signal', 'dac1.right']);
  return deepFreeze(g);
}

/** Node with unnamed ports: in ["", "", "x"], out ["", ""]. */
function unnamedFixture(): GraphDoc {
  const g = mkGraph([
    mkNode('src', 't', [], ['a', '', 'c']),
    mkNode('u', 't', ['', '', 'x'], ['', '']),
    mkNode('dst', 't', ['p', 'q'], []),
  ]);
  rawWire(g, ['src.a', 'u.#0'], ['src.#1', 'u.#1'], ['src.c', 'u.x'], ['u.#0', 'dst.p'], ['u.#1', 'dst.q']);
  return deepFreeze(g);
}

function conn(g: GraphDoc, node: string, side: Side, index: number): string[] {
  const n = g.nodes.find((x) => x.id === node)!;
  return (side === 'input' ? n.inputs : n.outputs)[index].connection;
}

const ids = (g: GraphDoc) => getEdges(g).map((e) => e.id);

function expectValid(g: GraphDoc) {
  expect(invariantProblems(g, new Set())).toEqual([]);
}

describe('fixtures', () => {
  it('are valid', () => {
    expectValid(fixture());
    expectValid(unnamedFixture());
  });
});

// ---------------------------------------------------------------------------
// createNode / findNode / addNode
// ---------------------------------------------------------------------------

describe('createNode', () => {
  const sliderDef: NodeTypeDef = {
    function: 'f',
    approach: '',
    deliverables: '',
    preconditions: '',
    inputs: [{ name: 'min', description: 'lower bound' }, { name: 'max' }],
    outputs: [{ name: 'value' }],
  };

  it('seeds ports from the definition (names only, empty connections)', () => {
    const n = createNode('ui/slider', sliderDef);
    expect(n).toEqual({
      id: 'slider1',
      type: 'ui/slider',
      action: '',
      inputs: [
        { name: 'min', connection: [] },
        { name: 'max', connection: [] },
      ],
      outputs: [{ name: 'value', connection: [] }],
    });
  });

  it('does not share arrays with the definition', () => {
    const n = createNode('ui/slider', sliderDef);
    n.inputs[0].connection.push('x.y');
    n.inputs.push({ name: 'z', connection: [] });
    expect(sliderDef.inputs).toHaveLength(2);
    expect(createNode('ui/slider', sliderDef).inputs[0].connection).toEqual([]);
  });

  it('suggests an id from existingIds, or uses the given id', () => {
    expect(createNode('ui/slider', sliderDef, { existingIds: ['slider1'] }).id).toBe('slider2');
    expect(createNode('ui/slider', sliderDef, { id: 'mine' }).id).toBe('mine');
  });

  it('applies position and action', () => {
    const n = createNode('ui/slider', sliderDef, { position: { x: 5, y: 6 }, action: 'Volume' });
    expect(n.position).toEqual({ x: 5, y: 6 });
    expect(n.action).toBe('Volume');
  });

  it('copies the position object', () => {
    const position = { x: 1, y: 2 };
    const n = createNode('t', undefined, { position });
    position.x = 99;
    expect(n.position).toEqual({ x: 1, y: 2 });
  });

  it('creates no ports without a definition', () => {
    expect(createNode('mystery', undefined)).toEqual({ id: 'mystery1', type: 'mystery', action: '', inputs: [], outputs: [] });
  });

  it('graph-input: no inputs, one output "in"', () => {
    const n = createNode('graph-input', undefined);
    expect(n.inputs).toEqual([]);
    expect(n.outputs).toEqual([{ name: 'in', connection: [] }]);
    expect(n.id).toBe('graph-input1');
  });

  it('graph-input: definition outputs override the default', () => {
    const def = { ...sliderDef, inputs: [{ name: 'ignored' }], outputs: [{ name: 'value' }] };
    const n = createNode('graph-input', def);
    expect(n.inputs).toEqual([]);
    expect(n.outputs).toEqual([{ name: 'value', connection: [] }]);
    expect(createNode('graph-input', { ...sliderDef, outputs: [] }).outputs).toEqual([{ name: 'in', connection: [] }]);
  });

  it('graph-output: one input "out", no outputs', () => {
    const n = createNode('graph-output', undefined);
    expect(n.inputs).toEqual([{ name: 'out', connection: [] }]);
    expect(n.outputs).toEqual([]);
    const d = createNode('graph-output', { ...sliderDef, inputs: [{ name: 'signal' }], outputs: [{ name: 'x' }] });
    expect(d.inputs).toEqual([{ name: 'signal', connection: [] }]);
    expect(d.outputs).toEqual([]);
  });

  it('subgraph: ports from the interface, graph set, id from the graph name', () => {
    const n = createNode('subgraph', undefined, {
      graph: 'synth/voice',
      graphInterface: { inputs: [{ name: 'frequency' }, { name: 'gate' }], outputs: [{ name: 'signal' }] },
    });
    expect(n).toEqual({
      id: 'voice1',
      type: 'subgraph',
      action: '',
      graph: 'synth/voice',
      inputs: [
        { name: 'frequency', connection: [] },
        { name: 'gate', connection: [] },
      ],
      outputs: [{ name: 'signal', connection: [] }],
    });
  });

  it('subgraph: no interface → no ports; no graph → id from the type', () => {
    const n = createNode('subgraph', sliderDef);
    expect(n.inputs).toEqual([]);
    expect(n.outputs).toEqual([]);
    expect(n.id).toBe('subgraph1');
    expect(n.graph).toBeUndefined();
  });

  it('freeform: the four inline fields start empty', () => {
    const n = createNode('freeform', undefined);
    expect(n).toMatchObject({ function: '', approach: '', deliverables: '', preconditions: '', inputs: [], outputs: [] });
  });

  it('comment: never has ports', () => {
    const n = createNode('comment', sliderDef);
    expect(n.inputs).toEqual([]);
    expect(n.outputs).toEqual([]);
  });
});

describe('findNode', () => {
  it('finds by id (first match)', () => {
    const g = mkGraph([mkNode('a', 't1'), mkNode('b', 't2'), mkNode('a', 't3')]);
    expect(findNode(g, 'a')?.type).toBe('t1');
    expect(findNode(g, 'b')?.type).toBe('t2');
    expect(findNode(g, 'zzz')).toBeUndefined();
    expect(findNode(mkGraph([]), 'a')).toBeUndefined();
  });
});

describe('addNode', () => {
  it('appends a node without mutating the input', () => {
    const g = fixture();
    const next = addNode(g, mkNode('lbl1', 'ui/label', ['text'], ['element']));
    expect(next).not.toBe(g);
    expect(next.nodes.map((n) => n.id)).toEqual(['slider1', 'osc1', 'dac1', 'out1', 'lbl1']);
    expect(g.nodes).toHaveLength(4);
    expect(next.nodes[0]).toBe(g.nodes[0]); // structural sharing
  });

  it('is a no-op (same reference) for duplicate or invalid ids', () => {
    const g = fixture();
    expect(addNode(g, mkNode('osc1', 'x'))).toBe(g);
    expect(addNode(g, mkNode('1bad', 'x'))).toBe(g);
    expect(addNode(g, mkNode('', 'x'))).toBe(g);
    expect(addNode(g, mkNode('a.b', 'x'))).toBe(g);
  });

  it('adds back-links for links the new node carries', () => {
    const g = fixture();
    const n = mkNode('lbl1', 'ui/label', ['text'], ['element']);
    n.outputs[0].connection.push('out1.content');
    n.inputs[0].connection.push('slider1.value');
    const next = addNode(g, n);
    expectValid(next);
    expect(conn(next, 'out1', 'input', 0)).toEqual(['slider1.element', 'lbl1.element']);
    expect(conn(next, 'slider1', 'output', 0)).toEqual(['osc1.frequency', 'lbl1.text']);
  });

  it('completes previously dangling links that name the new node', () => {
    const g = clone(fixture());
    g.nodes[3].inputs[1].connection.push('late.title');
    const next = addNode(g, mkNode('late', 't', [], ['title']));
    expect(conn(next, 'late', 'output', 0)).toEqual(['out1.title']);
    expectValid(next);
  });
});

// ---------------------------------------------------------------------------
// removeNodes / updateNode / moveNodes / renameNode
// ---------------------------------------------------------------------------

describe('removeNodes', () => {
  it('removes nodes and every link pointing at them', () => {
    const g = fixture();
    const next = removeNodes(g, ['osc1']);
    expect(next.nodes.map((n) => n.id)).toEqual(['slider1', 'dac1', 'out1']);
    expect(conn(next, 'slider1', 'output', 0)).toEqual([]);
    expect(conn(next, 'dac1', 'input', 0)).toEqual([]);
    expect(conn(next, 'dac1', 'input', 1)).toEqual([]);
    expect(conn(next, 'slider1', 'output', 1)).toEqual(['out1.content']);
    expectValid(next);
  });

  it('removes dangling links that name removed nodes', () => {
    const g = clone(fixture());
    g.nodes[0].inputs[0].connection.push('osc1.nonexistent');
    const next = removeNodes(g, ['osc1']);
    expect(conn(next, 'slider1', 'input', 0)).toEqual([]);
  });

  it('keeps unrelated dangling links', () => {
    const g = clone(fixture());
    g.nodes[0].inputs[0].connection.push('ghost.x');
    expect(conn(removeNodes(g, ['osc1']), 'slider1', 'input', 0)).toEqual(['ghost.x']);
  });

  it('removes several nodes, including all of them', () => {
    const g = fixture();
    expect(removeNodes(g, ['osc1', 'out1']).nodes.map((n) => n.id)).toEqual(['slider1', 'dac1']);
    const empty = removeNodes(g, g.nodes.map((n) => n.id));
    expect(empty.nodes).toEqual([]);
    expect(empty.description).toBe(g.description);
  });

  it('is a no-op for unknown ids or an empty list', () => {
    const g = fixture();
    expect(removeNodes(g, [])).toBe(g);
    expect(removeNodes(g, ['nope'])).toBe(g);
  });

  it('removes every node sharing a duplicated id', () => {
    const g = mkGraph([mkNode('a', 't'), mkNode('b', 't'), mkNode('a', 't')]);
    expect(removeNodes(g, ['a']).nodes.map((n) => n.id)).toEqual(['b']);
  });
});

describe('updateNode', () => {
  it('shallow-merges fields', () => {
    const g = fixture();
    const next = updateNode(g, 'osc1', { action: 'A sine', label: 'Osc' });
    expect(findNode(next, 'osc1')).toMatchObject({ action: 'A sine', label: 'Osc', type: 'audio/oscillator' });
    expect(next.nodes[0]).toBe(g.nodes[0]);
  });

  it('ignores id / inputs / outputs in the patch', () => {
    const g = fixture();
    const next = updateNode(g, 'osc1', { id: 'evil', inputs: [], outputs: [], action: 'x' } as never);
    const n = findNode(next, 'osc1')!;
    expect(n.inputs).toHaveLength(2);
    expect(n.outputs).toHaveLength(1);
    expect(findNode(next, 'evil')).toBeUndefined();
  });

  it('removes keys patched with undefined', () => {
    const g = updateNode(fixture(), 'osc1', { label: 'L' });
    const next = updateNode(g, 'osc1', { label: undefined });
    expect('label' in findNode(next, 'osc1')!).toBe(false);
  });

  it('is a no-op when nothing changes or the node is unknown', () => {
    const g = fixture();
    expect(updateNode(g, 'osc1', {})).toBe(g);
    expect(updateNode(g, 'osc1', { type: 'audio/oscillator' })).toBe(g);
    expect(updateNode(g, 'osc1', { position: { x: 100, y: 0 } })).toBe(g);
    expect(updateNode(g, 'nope', { action: 'x' })).toBe(g);
    expect(updateNode(g, 'osc1', { label: undefined })).toBe(g);
  });
});

describe('moveNodes', () => {
  it('sets positions of several nodes', () => {
    const g = fixture();
    const next = moveNodes(g, { osc1: { x: 1, y: 2 }, dac1: { x: 3, y: 4 }, ghost: { x: 0, y: 0 } });
    expect(findNode(next, 'osc1')!.position).toEqual({ x: 1, y: 2 });
    expect(findNode(next, 'dac1')!.position).toEqual({ x: 3, y: 4 });
    expect(next.nodes[0]).toBe(g.nodes[0]);
  });

  it('is a no-op for unchanged positions, unknown ids and empty input', () => {
    const g = fixture();
    expect(moveNodes(g, {})).toBe(g);
    expect(moveNodes(g, { ghost: { x: 1, y: 1 } })).toBe(g);
    expect(moveNodes(g, { osc1: { x: 100, y: 0 } })).toBe(g);
  });

  it('adds a position to a node without one', () => {
    const g = mkGraph([mkNode('a', 't')]);
    expect(moveNodes(g, { a: { x: 7, y: 8 } }).nodes[0].position).toEqual({ x: 7, y: 8 });
  });
});

describe('renameNode', () => {
  it('renames and rewrites every peer link', () => {
    const g = fixture();
    const next = renameNode(g, 'osc1', 'lfo1');
    expect(next.nodes.map((n) => n.id)).toEqual(['slider1', 'lfo1', 'dac1', 'out1']);
    expect(conn(next, 'slider1', 'output', 0)).toEqual(['lfo1.frequency']);
    expect(conn(next, 'dac1', 'input', 0)).toEqual(['lfo1.signal']);
    expect(conn(next, 'dac1', 'input', 1)).toEqual(['lfo1.signal']);
    expect(conn(next, 'lfo1', 'output', 0)).toEqual(['dac1.left', 'dac1.right']);
    expect(ids(next)).toEqual(ids(g).map((id) => id.replace(/osc1/g, 'lfo1')));
    expectValid(next);
  });

  it('rewrites #index links and self-loops', () => {
    const g = clone(unnamedFixture());
    rawWire(g, ['u.#1', 'u.x']);
    const next = renameNode(g, 'u', 'v');
    expect(conn(next, 'src', 'output', 1)).toEqual(['v.#1']);
    expect(conn(next, 'v', 'input', 2)).toEqual(['src.c', 'v.#1']);
    expect(conn(next, 'v', 'output', 1)).toEqual(['dst.q', 'v.x']);
    expectValid(next);
  });

  it('rewrites dangling links that name the node', () => {
    const g = clone(fixture());
    g.nodes[0].inputs[0].connection.push('osc1.gone');
    expect(conn(renameNode(g, 'osc1', 'o2'), 'slider1', 'input', 0)).toEqual(['o2.gone']);
  });

  it('de-duplicates when a dangling link already named the new id', () => {
    const g = clone(fixture());
    g.nodes[0].outputs[0].connection.push('lfo1.frequency');
    const next = renameNode(g, 'osc1', 'lfo1');
    expect(conn(next, 'slider1', 'output', 0)).toEqual(['lfo1.frequency']);
    expectValid(next);
  });

  it('is a no-op for invalid, taken, identical or unknown ids', () => {
    const g = fixture();
    expect(renameNode(g, 'osc1', 'dac1')).toBe(g);
    expect(renameNode(g, 'osc1', '1bad')).toBe(g);
    expect(renameNode(g, 'osc1', 'has.dot')).toBe(g);
    expect(renameNode(g, 'osc1', '')).toBe(g);
    expect(renameNode(g, 'osc1', 'osc1')).toBe(g);
    expect(renameNode(g, 'nope', 'x')).toBe(g);
  });
});

// ---------------------------------------------------------------------------
// edges & wiring
// ---------------------------------------------------------------------------

describe('getEdges / edgeId', () => {
  it('formats edge ids', () => {
    expect(edgeId('a', 0, 'b', 2)).toBe('a.0->b.2');
  });

  it('lists every wire once', () => {
    expect(getEdges(fixture())).toEqual([
      { id: 'slider1.0->osc1.0', source: { node: 'slider1', index: 0 }, target: { node: 'osc1', index: 0 } },
      { id: 'slider1.1->out1.0', source: { node: 'slider1', index: 1 }, target: { node: 'out1', index: 0 } },
      { id: 'osc1.0->dac1.0', source: { node: 'osc1', index: 0 }, target: { node: 'dac1', index: 0 } },
      { id: 'osc1.0->dac1.1', source: { node: 'osc1', index: 0 }, target: { node: 'dac1', index: 1 } },
    ]);
  });

  it('resolves #index links', () => {
    expect(ids(unnamedFixture())).toEqual(['src.0->u.0', 'src.1->u.1', 'src.2->u.2', 'u.0->dst.0', 'u.1->dst.1']);
  });

  it('includes wires present on only one side (union)', () => {
    const g = clone(fixture());
    g.nodes[3].inputs[1].connection.push('osc1.signal'); // input side only
    g.nodes[0].outputs[0].connection.push('dac1.left'); // output side only
    expect(ids(g)).toEqual([...ids(fixture()).slice(0, 1), 'slider1.0->dac1.0', ...ids(fixture()).slice(1), 'osc1.0->out1.1']);
  });

  it('skips dangling, malformed and wrong-direction links', () => {
    const g = clone(fixture());
    g.nodes[0].outputs[0].connection.push('ghost.x', 'osc1.nope', 'garbage', 'osc1.signal', 'osc1.#9');
    g.nodes[1].inputs[1].connection.push('dac1.left');
    expect(ids(g)).toEqual(ids(fixture()));
  });

  it('handles an empty graph and self-loops', () => {
    expect(getEdges(mkGraph([]))).toEqual([]);
    const g = rawWire(mkGraph([mkNode('fb', 't', ['in'], ['out'])]), ['fb.out', 'fb.in']);
    expect(ids(g)).toEqual(['fb.0->fb.0']);
  });
});

describe('canConnect', () => {
  const g = fixture();
  it('allows new output → input wires, including self-loops', () => {
    expect(canConnect(g, { node: 'osc1', index: 0 }, { node: 'out1', index: 1 })).toBe(true);
    expect(canConnect(g, { node: 'osc1', index: 0 }, { node: 'osc1', index: 1 })).toBe(true);
  });
  it('rejects existing wires, unknown nodes and bad indices', () => {
    expect(canConnect(g, { node: 'osc1', index: 0 }, { node: 'dac1', index: 0 })).toBe(false);
    expect(canConnect(g, { node: 'nope', index: 0 }, { node: 'dac1', index: 0 })).toBe(false);
    expect(canConnect(g, { node: 'osc1', index: 0 }, { node: 'nope', index: 0 })).toBe(false);
    expect(canConnect(g, { node: 'osc1', index: 1 }, { node: 'dac1', index: 0 })).toBe(false);
    expect(canConnect(g, { node: 'osc1', index: 0 }, { node: 'dac1', index: 2 })).toBe(false);
    expect(canConnect(g, { node: 'osc1', index: -1 }, { node: 'dac1', index: 0 })).toBe(false);
    expect(canConnect(g, { node: 'dac1', index: 0 }, { node: 'osc1', index: 0 })).toBe(false); // dac has no outputs
  });
});

describe('connect', () => {
  it('adds the link on both sides using port names', () => {
    const g = fixture();
    const next = connect(g, { node: 'osc1', index: 0 }, { node: 'out1', index: 1 });
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.right', 'out1.title']);
    expect(conn(next, 'out1', 'input', 1)).toEqual(['osc1.signal']);
    expectValid(next);
  });

  it('uses #index for unnamed ports', () => {
    const g = unnamedFixture();
    const next = connect(g, { node: 'src', index: 1 }, { node: 'u', index: 0 });
    expect(conn(next, 'src', 'output', 1)).toEqual(['u.#1', 'u.#0']);
    expect(conn(next, 'u', 'input', 0)).toEqual(['src.a', 'src.#1']);
    expectValid(next);
  });

  it('is idempotent (second call returns the same reference)', () => {
    const g = fixture();
    const once = connect(g, { node: 'osc1', index: 0 }, { node: 'out1', index: 1 });
    expect(connect(once, { node: 'osc1', index: 0 }, { node: 'out1', index: 1 })).toBe(once);
    expect(connect(g, { node: 'osc1', index: 0 }, { node: 'dac1', index: 0 })).toBe(g);
  });

  it('repairs a one-sided wire', () => {
    const g = clone(fixture());
    g.nodes[3].inputs[1].connection.push('osc1.signal');
    const next = connect(g, { node: 'osc1', index: 0 }, { node: 'out1', index: 1 });
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.right', 'out1.title']);
    expect(conn(next, 'out1', 'input', 1)).toEqual(['osc1.signal']);
  });

  it('accepts self-loops (feedback)', () => {
    const next = connect(fixture(), { node: 'osc1', index: 0 }, { node: 'osc1', index: 1 });
    expect(conn(next, 'osc1', 'output', 0)).toContain('osc1.type');
    expect(conn(next, 'osc1', 'input', 1)).toEqual(['osc1.signal']);
    expectValid(next);
  });

  it('supports fan-in in order', () => {
    let g = fixture();
    g = connect(g, { node: 'osc1', index: 0 }, { node: 'out1', index: 0 });
    expect(conn(g, 'out1', 'input', 0)).toEqual(['slider1.element', 'osc1.signal']);
  });

  it('is a no-op for invalid endpoints', () => {
    const g = fixture();
    expect(connect(g, { node: 'nope', index: 0 }, { node: 'out1', index: 0 })).toBe(g);
    expect(connect(g, { node: 'osc1', index: 5 }, { node: 'out1', index: 0 })).toBe(g);
    expect(connect(g, { node: 'osc1', index: 0 }, { node: 'out1', index: 5 })).toBe(g);
  });
});

describe('disconnect', () => {
  it('removes the wire from both sides', () => {
    const g = fixture();
    const next = disconnect(g, { node: 'osc1', index: 0 }, { node: 'dac1', index: 1 });
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left']);
    expect(conn(next, 'dac1', 'input', 1)).toEqual([]);
    expectValid(next);
  });

  it('handles #index links', () => {
    const next = disconnect(unnamedFixture(), { node: 'src', index: 1 }, { node: 'u', index: 1 });
    expect(conn(next, 'src', 'output', 1)).toEqual([]);
    expect(conn(next, 'u', 'input', 1)).toEqual([]);
  });

  it('removes one-sided wires and non-canonical spellings of the same wire', () => {
    const g = clone(fixture());
    g.nodes[3].inputs[1].connection.push('osc1.signal', 'osc1.#0');
    const next = disconnect(g, { node: 'osc1', index: 0 }, { node: 'out1', index: 1 });
    expect(conn(next, 'out1', 'input', 1)).toEqual([]);
  });

  it('is a no-op when not connected', () => {
    const g = fixture();
    expect(disconnect(g, { node: 'osc1', index: 0 }, { node: 'out1', index: 0 })).toBe(g);
    expect(disconnect(g, { node: 'nope', index: 0 }, { node: 'out1', index: 0 })).toBe(g);
  });
});

describe('removeEdges', () => {
  it('removes edges by id', () => {
    const g = fixture();
    const next = removeEdges(g, ['osc1.0->dac1.0', 'slider1.1->out1.0']);
    expect(ids(next)).toEqual(['slider1.0->osc1.0', 'osc1.0->dac1.1']);
    expectValid(next);
  });

  it('ignores unknown ids; no-op returns the same reference', () => {
    const g = fixture();
    expect(removeEdges(g, [])).toBe(g);
    expect(removeEdges(g, ['a.0->b.0', 'garbage'])).toBe(g);
  });
});

describe('disconnectPort', () => {
  it('removes every wire of an output port', () => {
    const next = disconnectPort(fixture(), { node: 'osc1', side: 'output', index: 0 });
    expect(conn(next, 'osc1', 'output', 0)).toEqual([]);
    expect(conn(next, 'dac1', 'input', 0)).toEqual([]);
    expect(conn(next, 'dac1', 'input', 1)).toEqual([]);
    expect(ids(next)).toEqual(['slider1.0->osc1.0', 'slider1.1->out1.0']);
    expectValid(next);
  });

  it('removes every wire of an input port (fan-in)', () => {
    let g = connect(fixture(), { node: 'osc1', index: 0 }, { node: 'out1', index: 0 });
    g = disconnectPort(g, { node: 'out1', side: 'input', index: 0 });
    expect(conn(g, 'out1', 'input', 0)).toEqual([]);
    expect(conn(g, 'slider1', 'output', 1)).toEqual([]);
    expect(conn(g, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.right']);
  });

  it('also clears dangling links and one-sided back-links', () => {
    const g = clone(fixture());
    g.nodes[1].outputs[0].connection.push('ghost.x');
    g.nodes[3].inputs[1].connection.push('osc1.signal');
    const next = disconnectPort(g, { node: 'osc1', side: 'output', index: 0 });
    expect(conn(next, 'osc1', 'output', 0)).toEqual([]);
    expect(conn(next, 'out1', 'input', 1)).toEqual([]);
  });

  it('is a no-op for unwired or invalid ports', () => {
    const g = fixture();
    expect(disconnectPort(g, { node: 'out1', side: 'input', index: 1 })).toBe(g);
    expect(disconnectPort(g, { node: 'out1', side: 'output', index: 0 })).toBe(g);
    expect(disconnectPort(g, { node: 'nope', side: 'input', index: 0 })).toBe(g);
  });
});

describe('moveConnections', () => {
  it('moves all wires of an output to another node’s output', () => {
    const g = connect(fixture(), { node: 'slider1', index: 0 }, { node: 'out1', index: 1 });
    const next = moveConnections(g, { node: 'slider1', side: 'output', index: 0 }, { node: 'osc1', side: 'output', index: 0 });
    expect(conn(next, 'slider1', 'output', 0)).toEqual([]);
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.right', 'osc1.frequency', 'out1.title']);
    expect(conn(next, 'osc1', 'input', 0)).toEqual(['osc1.signal']);
    expect(conn(next, 'out1', 'input', 1)).toEqual(['osc1.signal']);
    expectValid(next);
  });

  it('keeps the peer’s link position (fan-in order is preserved)', () => {
    let g = fixture();
    g = connect(g, { node: 'osc1', index: 0 }, { node: 'out1', index: 0 }); // content: [slider1.element, osc1.signal]
    const next = moveConnections(g, { node: 'slider1', side: 'output', index: 1 }, { node: 'slider1', side: 'output', index: 0 });
    expect(conn(next, 'out1', 'input', 0)).toEqual(['slider1.value', 'osc1.signal']);
    expectValid(next);
  });

  it('moves input wires between inputs of different nodes', () => {
    const next = moveConnections(fixture(), { node: 'dac1', side: 'input', index: 0 }, { node: 'out1', side: 'input', index: 1 });
    expect(conn(next, 'dac1', 'input', 0)).toEqual([]);
    expect(conn(next, 'out1', 'input', 1)).toEqual(['osc1.signal']);
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['out1.title', 'dac1.right']);
    expectValid(next);
  });

  it('merges wires that already exist on the target', () => {
    // dac1.left and dac1.right both come from osc1.signal: moving left's wires onto right merges them
    const next = moveConnections(fixture(), { node: 'dac1', side: 'input', index: 0 }, { node: 'dac1', side: 'input', index: 1 });
    expect(conn(next, 'dac1', 'input', 0)).toEqual([]);
    expect(conn(next, 'dac1', 'input', 1)).toEqual(['osc1.signal']);
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.right']);
    expectValid(next);
  });

  it('merges partially overlapping wire sets', () => {
    let g = fixture();
    g = connect(g, { node: 'slider1', index: 0 }, { node: 'dac1', index: 0 }); // slider1.value → osc1.frequency, dac1.left
    const next = moveConnections(g, { node: 'slider1', side: 'output', index: 0 }, { node: 'osc1', side: 'output', index: 0 });
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.right', 'osc1.frequency']);
    expect(conn(next, 'dac1', 'input', 0)).toEqual(['osc1.signal']);
    expectValid(next);
  });

  it('handles self-loops', () => {
    let g = connect(fixture(), { node: 'osc1', index: 0 }, { node: 'osc1', index: 1 });
    g = moveConnections(g, { node: 'osc1', side: 'input', index: 1 }, { node: 'osc1', side: 'input', index: 0 });
    expect(conn(g, 'osc1', 'input', 0)).toEqual(['slider1.value', 'osc1.signal']);
    expect(conn(g, 'osc1', 'input', 1)).toEqual([]);
    expectValid(g);
  });

  it('is a no-op for the same port, different sides, invalid ports or no wires', () => {
    const g = fixture();
    const p = { node: 'osc1', side: 'output' as const, index: 0 };
    expect(moveConnections(g, p, { ...p })).toBe(g);
    expect(moveConnections(g, p, { node: 'out1', side: 'input', index: 1 })).toBe(g);
    expect(moveConnections(g, p, { node: 'osc1', side: 'output', index: 3 })).toBe(g);
    expect(moveConnections(g, { node: 'nope', side: 'output', index: 0 }, p)).toBe(g);
    expect(moveConnections(g, { node: 'out1', side: 'input', index: 1 }, { node: 'out1', side: 'input', index: 0 })).toBe(g);
  });

  it('leaves dangling links on the source port', () => {
    const g = clone(fixture());
    g.nodes[1].outputs[0].connection.push('ghost.x');
    const next = moveConnections(g, { node: 'osc1', side: 'output', index: 0 }, { node: 'slider1', side: 'output', index: 0 });
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['ghost.x']);
    expect(conn(next, 'slider1', 'output', 0)).toEqual(['osc1.frequency', 'dac1.left', 'dac1.right']);
  });
});

describe('reconnectEdge', () => {
  const edge = (g: GraphDoc, id: string) => getEdges(g).find((e) => e.id === id)!;

  it('moves the target end', () => {
    const g = fixture();
    const next = reconnectEdge(g, edge(g, 'osc1.0->dac1.1'), { node: 'out1', side: 'input', index: 1 });
    expect(ids(next)).toEqual(['slider1.0->osc1.0', 'slider1.1->out1.0', 'osc1.0->dac1.0', 'osc1.0->out1.1']);
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'out1.title']); // replaced in place
    expect(conn(next, 'dac1', 'input', 1)).toEqual([]);
    expectValid(next);
  });

  it('moves the source end', () => {
    const g = fixture();
    const next = reconnectEdge(g, edge(g, 'slider1.1->out1.0'), { node: 'osc1', side: 'output', index: 0 });
    expect(conn(next, 'out1', 'input', 0)).toEqual(['osc1.signal']);
    expect(conn(next, 'slider1', 'output', 1)).toEqual([]);
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.right', 'out1.content']);
    expectValid(next);
  });

  it('merges onto an existing wire', () => {
    const g = fixture();
    const next = reconnectEdge(g, edge(g, 'osc1.0->dac1.1'), { node: 'dac1', side: 'input', index: 0 });
    expect(ids(next)).toEqual(['slider1.0->osc1.0', 'slider1.1->out1.0', 'osc1.0->dac1.0']);
    expectValid(next);
  });

  it('is a no-op for the same end, unknown edges or invalid ports', () => {
    const g = fixture();
    const e = edge(g, 'osc1.0->dac1.1');
    expect(reconnectEdge(g, e, { node: 'dac1', side: 'input', index: 1 })).toBe(g);
    expect(reconnectEdge(g, e, { node: 'osc1', side: 'output', index: 0 })).toBe(g);
    expect(reconnectEdge(g, { ...e, id: 'x', target: { node: 'dac1', index: 7 } }, { node: 'out1', side: 'input', index: 0 })).toBe(g);
    expect(reconnectEdge(g, e, { node: 'out1', side: 'input', index: 9 })).toBe(g);
    expect(reconnectEdge(g, e, { node: 'nope', side: 'output', index: 0 })).toBe(g);
  });
});

// ---------------------------------------------------------------------------
// ports
// ---------------------------------------------------------------------------

describe('addPort', () => {
  it('appends by default', () => {
    const next = addPort(fixture(), 'dac1', 'input', 'volume');
    expect(findNode(next, 'dac1')!.inputs.map((p) => p.name)).toEqual(['left', 'right', 'volume']);
    expect(findNode(next, 'dac1')!.inputs[2].connection).toEqual([]);
  });

  it('inserts at an index; named links keep working', () => {
    const next = addPort(fixture(), 'dac1', 'input', 'volume', 0);
    expect(findNode(next, 'dac1')!.inputs.map((p) => p.name)).toEqual(['volume', 'left', 'right']);
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.right']);
    expect(ids(next)).toContain('osc1.0->dac1.1');
    expectValid(next);
  });

  it('re-indexes #index links to later unnamed ports', () => {
    const next = addPort(unnamedFixture(), 'u', 'input', 'new', 1);
    expect(findNode(next, 'u')!.inputs.map((p) => p.name)).toEqual(['', 'new', '', 'x']);
    expect(conn(next, 'src', 'output', 0)).toEqual(['u.#0']);
    expect(conn(next, 'src', 'output', 1)).toEqual(['u.#2']);
    expect(ids(next)).toContain('src.1->u.2');
    expectValid(next);
  });

  it('re-indexes on the output side too', () => {
    const next = addPort(unnamedFixture(), 'u', 'output', '', 0);
    expect(conn(next, 'dst', 'input', 0)).toEqual(['u.#1']);
    expect(conn(next, 'dst', 'input', 1)).toEqual(['u.#2']);
    expectValid(next);
  });

  it('keeps links unambiguous when a duplicate name is inserted before a named port', () => {
    const next = addPort(fixture(), 'dac1', 'input', 'right', 0);
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.#2']);
    expect(ids(next)).toContain('osc1.0->dac1.2');
    expectValid(next);
  });

  it('trims the name; accepts unnamed ports', () => {
    expect(findNode(addPort(fixture(), 'dac1', 'input', '  vol  '), 'dac1')!.inputs[2].name).toBe('vol');
    expect(findNode(addPort(fixture(), 'dac1', 'input', ''), 'dac1')!.inputs[2].name).toBe('');
  });

  it('is a no-op for unknown nodes and bad indices', () => {
    const g = fixture();
    expect(addPort(g, 'nope', 'input', 'x')).toBe(g);
    expect(addPort(g, 'dac1', 'input', 'x', -1)).toBe(g);
    expect(addPort(g, 'dac1', 'input', 'x', 3)).toBe(g);
    expect(addPort(g, 'dac1', 'input', 'x', 1.5)).toBe(g);
  });

  it('accepts atIndex equal to the length (append)', () => {
    expect(findNode(addPort(fixture(), 'dac1', 'input', 'x', 2), 'dac1')!.inputs[2].name).toBe('x');
  });
});

describe('removePort', () => {
  it('removes the port and its wires', () => {
    const next = removePort(fixture(), 'dac1', 'input', 0);
    expect(findNode(next, 'dac1')!.inputs.map((p) => p.name)).toEqual(['right']);
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.right']);
    expect(ids(next)).toContain('osc1.0->dac1.0');
    expectValid(next);
  });

  it('re-indexes #index links to later unnamed ports', () => {
    const next = removePort(unnamedFixture(), 'u', 'input', 0);
    expect(findNode(next, 'u')!.inputs.map((p) => p.name)).toEqual(['', 'x']);
    expect(conn(next, 'src', 'output', 0)).toEqual([]);
    expect(conn(next, 'src', 'output', 1)).toEqual(['u.#0']);
    expect(conn(next, 'src', 'output', 2)).toEqual(['u.x']);
    expectValid(next);
  });

  it('removes self-loop wires', () => {
    const g = connect(fixture(), { node: 'osc1', index: 0 }, { node: 'osc1', index: 1 });
    const next = removePort(g, 'osc1', 'input', 1);
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.right']);
    expectValid(next);
  });

  it('is a no-op for bad indices or unknown nodes', () => {
    const g = fixture();
    expect(removePort(g, 'dac1', 'input', 2)).toBe(g);
    expect(removePort(g, 'dac1', 'output', 0)).toBe(g);
    expect(removePort(g, 'nope', 'input', 0)).toBe(g);
  });
});

describe('renamePort', () => {
  it('rewrites peer links to the new name', () => {
    const next = renamePort(fixture(), 'osc1', 'output', 0, 'out');
    expect(conn(next, 'dac1', 'input', 0)).toEqual(['osc1.out']);
    expect(conn(next, 'dac1', 'input', 1)).toEqual(['osc1.out']);
    expectValid(next);
  });

  it('renaming to "" switches peers to #index', () => {
    const next = renamePort(fixture(), 'dac1', 'input', 1, '');
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.#1']);
    expectValid(next);
  });

  it('renaming from "" switches peers to the name', () => {
    const next = renamePort(unnamedFixture(), 'u', 'input', 1, 'gate');
    expect(conn(next, 'src', 'output', 1)).toEqual(['u.gate']);
    expectValid(next);
  });

  it('handles names that collide with another port', () => {
    const next = renamePort(fixture(), 'dac1', 'input', 1, 'left');
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.#1']);
    expectValid(next);
    const back = renamePort(next, 'dac1', 'input', 0, 'L');
    expect(conn(back, 'osc1', 'output', 0)).toEqual(['dac1.L', 'dac1.left']);
    expectValid(back);
  });

  it('trims names; same name → same reference; invalid → same reference', () => {
    const g = fixture();
    expect(renamePort(g, 'dac1', 'input', 0, 'left')).toBe(g);
    expect(renamePort(g, 'dac1', 'input', 0, ' left ')).toBe(g);
    expect(renamePort(g, 'dac1', 'input', 5, 'x')).toBe(g);
    expect(renamePort(g, 'nope', 'input', 0, 'x')).toBe(g);
  });

  it('accepts dotted and unicode names', () => {
    const next = renamePort(fixture(), 'dac1', 'input', 0, 'links.kanal');
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.links.kanal', 'dac1.right']);
    expectValid(renamePort(next, 'dac1', 'input', 1, '右'));
  });
});

describe('movePort', () => {
  it('reorders ports; wires follow', () => {
    const next = movePort(fixture(), 'dac1', 'input', 0, 1);
    expect(findNode(next, 'dac1')!.inputs.map((p) => p.name)).toEqual(['right', 'left']);
    expect(ids(next)).toEqual(['slider1.0->osc1.0', 'slider1.1->out1.0', 'osc1.0->dac1.1', 'osc1.0->dac1.0']);
    expectValid(next);
  });

  it('re-indexes #index links', () => {
    const next = movePort(unnamedFixture(), 'u', 'input', 0, 2);
    expect(findNode(next, 'u')!.inputs.map((p) => p.name)).toEqual(['', 'x', '']);
    expect(conn(next, 'src', 'output', 0)).toEqual(['u.#2']);
    expect(conn(next, 'src', 'output', 1)).toEqual(['u.#0']);
    expect(conn(next, 'src', 'output', 2)).toEqual(['u.x']);
    expectValid(next);
  });

  it('is a no-op for equal or invalid indices', () => {
    const g = fixture();
    expect(movePort(g, 'dac1', 'input', 1, 1)).toBe(g);
    expect(movePort(g, 'dac1', 'input', 0, 2)).toBe(g);
    expect(movePort(g, 'dac1', 'input', -1, 0)).toBe(g);
    expect(movePort(g, 'nope', 'input', 0, 1)).toBe(g);
  });
});

// ---------------------------------------------------------------------------
// normalize / interface / subgraph sync
// ---------------------------------------------------------------------------

describe('normalizeGraph', () => {
  it('returns the same reference for a normalized graph', () => {
    const g = fixture();
    expect(normalizeGraph(g)).toBe(g);
    expect(normalizeGraph(mkGraph([]))).toEqual(mkGraph([]));
  });

  it('adds missing back-links', () => {
    const g = clone(fixture());
    g.nodes[3].inputs[1].connection.push('osc1.signal');
    g.nodes[0].outputs[0].connection.push('dac1.left');
    const next = normalizeGraph(g);
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.right', 'out1.title']);
    expect(conn(next, 'dac1', 'input', 0)).toEqual(['osc1.signal', 'slider1.value']);
    expectValid(next);
  });

  it('rewrites stale spellings to canonical ones', () => {
    const g = clone(fixture());
    g.nodes[2].inputs[0].connection = ['osc1.#0']; // port 0 is named "signal"
    g.nodes[1].outputs[0].connection = ['dac1.#0', 'dac1.right'];
    const next = normalizeGraph(g);
    expect(conn(next, 'dac1', 'input', 0)).toEqual(['osc1.signal']);
    expect(conn(next, 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.right']);
  });

  it('drops duplicates (exact and equivalent)', () => {
    const g = clone(fixture());
    g.nodes[1].outputs[0].connection = ['dac1.left', 'dac1.left', 'dac1.#0', 'dac1.right'];
    expect(conn(normalizeGraph(g), 'osc1', 'output', 0)).toEqual(['dac1.left', 'dac1.right']);
  });

  it('keeps dangling and malformed links (for the validator)', () => {
    const g = clone(fixture());
    g.nodes[0].inputs[0].connection = ['ghost.x', 'garbage', 'ghost.x'];
    expect(conn(normalizeGraph(g), 'slider1', 'input', 0)).toEqual(['ghost.x', 'garbage']);
  });

  it('is idempotent', () => {
    const g = clone(fixture());
    g.nodes[3].inputs[1].connection.push('osc1.#0', 'nope.x');
    const once = normalizeGraph(g);
    expect(normalizeGraph(once)).toBe(once);
  });
});

describe('graphInterface', () => {
  it('derives inputs/outputs from graph-input/graph-output nodes in node order', () => {
    const g = mkGraph([
      mkNode('gi2', 'graph-input', [], ['gate']),
      mkNode('osc', 'audio/oscillator', ['frequency'], ['signal']),
      mkNode('gi1', 'graph-input', [], ['frequency']),
      mkNode('go1', 'graph-output', ['signal'], []),
    ]);
    expect(graphInterface(g)).toEqual({ inputs: [{ name: 'gate' }, { name: 'frequency' }], outputs: [{ name: 'signal' }] });
  });

  it('falls back to the label, then the id, when the port name is empty or missing', () => {
    const g = mkGraph([
      mkNode('gi1', 'graph-input', [], [''], { label: 'Pitch' }),
      mkNode('gi2', 'graph-input', [], [''], { label: '' }),
      mkNode('gi3', 'graph-input', [], []),
      mkNode('go1', 'graph-output', [], [], { label: 'Out' }),
      mkNode('go2', 'graph-output', ['  '], []),
    ]);
    expect(graphInterface(g)).toEqual({
      inputs: [{ name: 'Pitch' }, { name: 'gi2' }, { name: 'gi3' }],
      outputs: [{ name: 'Out' }, { name: 'go2' }],
    });
  });

  it('uses the port description, else the node action, as description', () => {
    const g = mkGraph([
      mkNode('gi1', 'graph-input', [], ['f'], { action: 'Pitch in Hz' }),
      { ...mkNode('go1', 'graph-output', ['o'], []), inputs: [{ name: 'o', connection: [], description: 'mono' }] },
    ]);
    expect(graphInterface(g)).toEqual({ inputs: [{ name: 'f', description: 'Pitch in Hz' }], outputs: [{ name: 'o', description: 'mono' }] });
  });

  it('is empty for graphs without interface nodes', () => {
    expect(graphInterface(fixture())).toEqual({ inputs: [], outputs: [] });
  });
});

describe('syncSubgraphPorts', () => {
  function withSub(): GraphDoc {
    const g = mkGraph([
      mkNode('kbd', 'ui/keyboard', [], ['note', 'gate']),
      mkNode('voice1', 'subgraph', ['frequency', 'gate'], ['signal'], { graph: 'voice' }),
      mkNode('dac1', 'audio/dac', ['left'], []),
    ]);
    rawWire(g, ['kbd.note', 'voice1.frequency'], ['kbd.gate', 'voice1.gate'], ['voice1.signal', 'dac1.left']);
    return deepFreeze(g);
  }

  it('keeps wires by name even when the index changes', () => {
    const next = syncSubgraphPorts(withSub(), 'voice1', {
      inputs: [{ name: 'velocity' }, { name: 'gate' }, { name: 'frequency' }],
      outputs: [{ name: 'signal' }],
    });
    expect(findNode(next, 'voice1')!.inputs.map((p) => p.name)).toEqual(['velocity', 'gate', 'frequency']);
    expect(conn(next, 'voice1', 'input', 2)).toEqual(['kbd.note']);
    expect(conn(next, 'voice1', 'input', 1)).toEqual(['kbd.gate']);
    expect(conn(next, 'voice1', 'input', 0)).toEqual([]);
    expect(conn(next, 'kbd', 'output', 0)).toEqual(['voice1.frequency']);
    expect(ids(next)).toEqual(['kbd.0->voice1.2', 'kbd.1->voice1.1', 'voice1.0->dac1.0']);
    expectValid(next);
  });

  it('removes wires of vanished ports on both sides', () => {
    const next = syncSubgraphPorts(withSub(), 'voice1', { inputs: [{ name: 'gate' }], outputs: [] });
    expect(findNode(next, 'voice1')!.outputs).toEqual([]);
    expect(conn(next, 'dac1', 'input', 0)).toEqual([]);
    expect(conn(next, 'kbd', 'output', 0)).toEqual([]);
    expect(conn(next, 'kbd', 'output', 1)).toEqual(['voice1.gate']);
    expectValid(next);
  });

  it('matches duplicate names in order', () => {
    const next = syncSubgraphPorts(withSub(), 'voice1', { inputs: [{ name: 'gate' }, { name: 'gate' }], outputs: [{ name: 'signal' }] });
    expect(conn(next, 'voice1', 'input', 0)).toEqual(['kbd.gate']);
    expect(conn(next, 'voice1', 'input', 1)).toEqual([]);
    expectValid(next);
  });

  it('is a no-op when ports already match or the node is unknown', () => {
    const g = withSub();
    expect(syncSubgraphPorts(g, 'voice1', { inputs: [{ name: 'frequency' }, { name: 'gate' }], outputs: [{ name: 'signal' }] })).toBe(g);
    expect(syncSubgraphPorts(g, 'nope', { inputs: [], outputs: [] })).toBe(g);
  });

  it('keeps existing port descriptions', () => {
    const g = clone(withSub());
    g.nodes[1].inputs[1].description = 'note on/off';
    const next = syncSubgraphPorts(g, 'voice1', { inputs: [{ name: 'gate' }], outputs: [{ name: 'signal' }] });
    expect(findNode(next, 'voice1')!.inputs[0]).toEqual({ name: 'gate', connection: ['kbd.gate'], description: 'note on/off' });
  });
});

// ---------------------------------------------------------------------------
// reference renames
// ---------------------------------------------------------------------------

describe('renameTypeReferences', () => {
  it('rewrites matching types only', () => {
    const g = fixture();
    const next = renameTypeReferences(g, 'audio/dac', 'audio/speaker');
    expect(findNode(next, 'dac1')!.type).toBe('audio/speaker');
    expect(findNode(next, 'osc1')).toBe(findNode(g, 'osc1'));
  });

  it('is a no-op without matches or when from === to', () => {
    const g = fixture();
    expect(renameTypeReferences(g, 'nope', 'x')).toBe(g);
    expect(renameTypeReferences(g, 'audio/dac', 'audio/dac')).toBe(g);
  });
});

describe('renameGraphReferences', () => {
  const g = deepFreeze(
    mkGraph([
      mkNode('a', 'subgraph', [], [], { graph: 'synth/voice' }),
      mkNode('b', 'subgraph', [], [], { graph: 'other' }),
      mkNode('c', 'freeform', [], [], { graph: 'synth/voice' }),
    ]),
  );

  it('rewrites subgraph nodes that call the renamed graph', () => {
    const next = renameGraphReferences(g, 'synth/voice', 'synth/lead');
    expect(next.nodes.map((n) => n.graph)).toEqual(['synth/lead', 'other', 'synth/voice']);
  });

  it('is a no-op without matches', () => {
    expect(renameGraphReferences(g, 'nope', 'x')).toBe(g);
    expect(renameGraphReferences(g, 'synth/voice', 'synth/voice')).toBe(g);
  });
});

describe('immutability', () => {
  it('never mutates the (deep-frozen) input graph', () => {
    const g = fixture();
    const before = JSON.stringify(g);
    const e = getEdges(g)[0];
    const ops = [
      () => addNode(g, mkNode('x', 't')),
      () => removeNodes(g, ['osc1']),
      () => updateNode(g, 'osc1', { action: 'x' }),
      () => moveNodes(g, { osc1: { x: 9, y: 9 } }),
      () => renameNode(g, 'osc1', 'o'),
      () => connect(g, { node: 'osc1', index: 0 }, { node: 'out1', index: 1 }),
      () => disconnect(g, { node: 'osc1', index: 0 }, { node: 'dac1', index: 0 }),
      () => removeEdges(g, [e.id]),
      () => disconnectPort(g, { node: 'osc1', side: 'output', index: 0 }),
      () => moveConnections(g, { node: 'osc1', side: 'output', index: 0 }, { node: 'slider1', side: 'output', index: 0 }),
      () => reconnectEdge(g, e, { node: 'out1', side: 'input', index: 1 }),
      () => addPort(g, 'osc1', 'input', 'x', 0),
      () => removePort(g, 'osc1', 'input', 0),
      () => renamePort(g, 'osc1', 'input', 0, 'f'),
      () => movePort(g, 'osc1', 'input', 0, 1),
      () => normalizeGraph(g),
      () => syncSubgraphPorts(g, 'osc1', { inputs: [], outputs: [] }),
      () => renameTypeReferences(g, 'output', 'app'),
      () => renameGraphReferences(g, 'a', 'b'),
    ];
    for (const op of ops) expect(op).not.toThrow();
    expect(JSON.stringify(g)).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// dangling links that start to resolve (review findings)
// ---------------------------------------------------------------------------

describe('dangling links that start to resolve become real, symmetric, canonical wires', () => {
  /** a.in holds `link` (dangling at first); b has outputs `outs`. */
  function withDangling(link: string, outs: string[] = ['out']): GraphDoc {
    const g = mkGraph([mkNode('a', 't', ['in'], []), mkNode('b', 't', [], outs)]);
    g.nodes[0].inputs[0].connection.push(link);
    return deepFreeze(g);
  }

  function expectCanonical(g: GraphDoc) {
    expectValid(g);
    expect(normalizeGraph(g)).toBe(g);
  }

  it('renameNode: links that named the new id are completed', () => {
    const next = renameNode(withDangling('ghost.out'), 'b', 'ghost');
    expect(conn(next, 'ghost', 'output', 0)).toEqual(['a.in']);
    expect(ids(next)).toEqual(['ghost.0->a.0']);
    expectCanonical(next);
  });

  it('renameNode: a revived #index link is respelled canonically', () => {
    const next = renameNode(withDangling('ghost.#0'), 'b', 'ghost');
    expect(conn(next, 'a', 'input', 0)).toEqual(['ghost.out']);
    expectCanonical(next);
  });

  it('renameNode: links that still do not resolve stay dangling and untouched', () => {
    const next = renameNode(withDangling('ghost.nope'), 'b', 'ghost');
    expect(conn(next, 'a', 'input', 0)).toEqual(['ghost.nope']);
    expect(conn(next, 'ghost', 'output', 0)).toEqual([]);
  });

  it('addPort: a link naming the new port is completed', () => {
    const next = addPort(withDangling('b.later'), 'b', 'output', 'later');
    expect(conn(next, 'b', 'output', 1)).toEqual(['a.in']);
    expectCanonical(next);
  });

  it('addPort: a dangling #index link that now fits is completed and respelled', () => {
    const next = addPort(withDangling('b.#1'), 'b', 'output', 'named');
    expect(conn(next, 'a', 'input', 0)).toEqual(['b.named']);
    expect(conn(next, 'b', 'output', 1)).toEqual(['a.in']);
    expectCanonical(next);
  });

  it('renamePort: a link naming the new name is completed', () => {
    const next = renamePort(withDangling('b.renamed'), 'b', 'output', 0, 'renamed');
    expect(conn(next, 'b', 'output', 0)).toEqual(['a.in']);
    expectCanonical(next);
  });

  it('renamePort: a revived link that duplicates an existing wire is merged', () => {
    const g = clone(withDangling('b.renamed'));
    rawWire(g, ['b.out', 'a.in']);
    const next = renamePort(g, 'b', 'output', 0, 'renamed');
    expect(conn(next, 'a', 'input', 0)).toEqual(['b.renamed']);
    expect(conn(next, 'b', 'output', 0)).toEqual(['a.in']);
    expectCanonical(next);
  });

  it('syncSubgraphPorts: a link naming a new interface port is completed', () => {
    const next = syncSubgraphPorts(withDangling('b.signal'), 'b', { inputs: [], outputs: [{ name: 'out' }, { name: 'signal' }] });
    expect(conn(next, 'b', 'output', 1)).toEqual(['a.in']);
    expectCanonical(next);
  });

  it('removePort / movePort cannot revive anything: links that still dangle are left alone', () => {
    const g = withDangling('b.#5', ['', 'x']);
    expect(conn(removePort(g, 'b', 'output', 0), 'a', 'input', 0)).toEqual(['b.#5']);
    expect(conn(movePort(g, 'b', 'output', 0, 1), 'a', 'input', 0)).toEqual(['b.#5']);
  });

  it('addNode: a revived #index link is respelled canonically', () => {
    const next = addNode(withDangling('c.#0'), mkNode('c', 't', [], ['out']));
    expect(conn(next, 'a', 'input', 0)).toEqual(['c.out']);
    expect(conn(next, 'c', 'output', 0)).toEqual(['a.in']);
    expectCanonical(next);
  });

  it('addNode: links the new node carries are respelled canonically', () => {
    const c = mkNode('c', 't', ['i'], []);
    c.inputs[0].connection.push('b.#0', 'b.out');
    const next = addNode(deepFreeze(mkGraph([mkNode('b', 't', [], ['out'])])), c);
    expect(conn(next, 'c', 'input', 0)).toEqual(['b.out']);
    expect(conn(next, 'b', 'output', 0)).toEqual(['c.i']);
    expectCanonical(next);
  });
});

describe('non-finite positions are never stored', () => {
  it('moveNodes ignores NaN / Infinity entries', () => {
    const g = fixture();
    expect(moveNodes(g, { osc1: { x: Number.NaN, y: 1 } })).toBe(g);
    expect(moveNodes(g, { osc1: { x: 1, y: Infinity } })).toBe(g);
    const next = moveNodes(g, { osc1: { x: Number.NaN, y: 1 }, dac1: { x: 5, y: 6 } });
    expect(findNode(next, 'osc1')!.position).toEqual({ x: 100, y: 0 });
    expect(findNode(next, 'dac1')!.position).toEqual({ x: 5, y: 6 });
  });

  it('createNode omits a non-finite position', () => {
    expect(createNode('t', undefined, { position: { x: Number.NaN, y: 0 } }).position).toBeUndefined();
    expect(createNode('t', undefined, { position: { x: 1, y: -Infinity } }).position).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// attachments (M3, spec §12) are carried by every op
// ---------------------------------------------------------------------------

describe('attachments survive every graph op', () => {
  const ATT = [
    { file: 'assets/3f9a2c1be07d44aa-layout.sketch.png', name: 'layout', role: 'reference' as const, mime: 'image/png', description: 'two knobs' },
    { file: 'assets/0000000000000000-beat.wav', name: 'beat', role: 'embed' as const, extra: { bpm: 120 } },
  ];

  function withAttachments(): GraphDoc {
    const g = clone(fixture());
    for (const n of g.nodes) n.attachments = clone(ATT).map((a) => ({ ...a, name: `${a.name} of ${n.id}` }));
    return deepFreeze(g);
  }

  it('keeps each surviving node\'s attachments (the same array, shared) through structural ops', () => {
    const g = withAttachments();
    const e = getEdges(g)[0];
    const ops: [string, () => GraphDoc][] = [
      ['addNode', () => addNode(g, mkNode('x', 't'))],
      ['removeNodes', () => removeNodes(g, ['osc1'])],
      ['updateNode', () => updateNode(g, 'osc1', { action: 'x' })],
      ['moveNodes', () => moveNodes(g, { osc1: { x: 9, y: 9 } })],
      ['connect', () => connect(g, { node: 'osc1', index: 0 }, { node: 'out1', index: 1 })],
      ['disconnect', () => disconnect(g, { node: 'osc1', index: 0 }, { node: 'dac1', index: 0 })],
      ['removeEdges', () => removeEdges(g, [e.id])],
      ['disconnectPort', () => disconnectPort(g, { node: 'osc1', side: 'output', index: 0 })],
      ['moveConnections', () => moveConnections(g, { node: 'osc1', side: 'output', index: 0 }, { node: 'slider1', side: 'output', index: 0 })],
      ['reconnectEdge', () => reconnectEdge(g, e, { node: 'out1', side: 'input', index: 1 })],
      ['addPort', () => addPort(g, 'osc1', 'input', 'x', 0)],
      ['removePort', () => removePort(g, 'osc1', 'input', 0)],
      ['renamePort', () => renamePort(g, 'osc1', 'input', 0, 'f')],
      ['movePort', () => movePort(g, 'osc1', 'input', 0, 1)],
      ['syncSubgraphPorts', () => syncSubgraphPorts(g, 'osc1', { inputs: [], outputs: [] })],
      ['renameTypeReferences', () => renameTypeReferences(g, 'output', 'app')],
    ];
    for (const [name, op] of ops) {
      const next = op();
      expect(next, name).not.toBe(g);
      for (const n of next.nodes) {
        const before = g.nodes.find((m) => m.id === n.id);
        if (before) expect(n.attachments, `${name}: ${n.id}`).toBe(before.attachments);
      }
    }
  });

  it('renameNode keeps the attachments on the renamed node', () => {
    const g = withAttachments();
    const next = renameNode(g, 'osc1', 'osc9');
    expect(findNode(next, 'osc9')!.attachments).toBe(findNode(g, 'osc1')!.attachments);
  });

  it('updateNode can replace or remove the list (undefined removes the field)', () => {
    const g = withAttachments();
    expect('attachments' in findNode(updateNode(g, 'osc1', { attachments: undefined }), 'osc1')!).toBe(false);
    expect(findNode(updateNode(g, 'osc1', { attachments: [ATT[0]] }), 'osc1')!.attachments).toEqual([ATT[0]]);
  });
});
