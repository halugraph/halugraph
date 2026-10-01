import { connect, moveNodes, updateNode, type GraphDoc, type GraphNode } from '../../../shared';
import {
  COMMENT_DEFAULT_SIZE,
  COMMENT_MIN_SIZE,
  connectedHandlesKey,
  createEdgeConverter,
  createNodeConverter,
  edgesOf,
  nodeIndex,
  nodeKind,
} from './convert';

const port = (name: string, connection: string[] = []) => ({ name, connection });

function node(id: string, type = 'ui/slider', patch: Partial<GraphNode> = {}): GraphNode {
  return { id, type, action: '', inputs: [port('in')], outputs: [port('out')], position: { x: 10, y: 20 }, ...patch };
}

function graph(...nodes: GraphNode[]): GraphDoc {
  return { description: '', nodes };
}

const none = new Set<string>();
const noSizes = new Map<string, { width: number; height: number }>();

describe('nodeKind', () => {
  it.each([
    ['output', 'hlgOutput'],
    ['subgraph', 'hlgSubgraph'],
    ['comment', 'hlgComment'],
    ['graph-input', 'hlgGraphInput'],
    ['graph-output', 'hlgGraphOutput'],
    ['freeform', 'hlgFreeform'],
    ['ui/slider', 'hlg'],
    ['unknown/type', 'hlg'],
    ['__proto__', 'hlg'],
    ['constructor', 'hlg'],
  ])('%s → %s', (type, kind) => expect(nodeKind(type)).toBe(kind));
});

describe('createNodeConverter', () => {
  it('converts nodes with tiny data, positions and selection', () => {
    const conv = createNodeConverter();
    const g = graph(node('a'), node('b', 'output', { position: { x: 5, y: 6 } }));
    const out = conv(g, { graph: 'main', selected: new Set(['b']), measured: noSizes });
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ id: 'a', type: 'hlg', position: { x: 10, y: 20 }, data: { graph: 'main', nodeId: 'a' }, selected: false });
    expect(out[1]).toMatchObject({ id: 'b', type: 'hlgOutput', position: { x: 5, y: 6 }, selected: true });
    expect(Object.keys(out[0].data).sort()).toEqual(['graph', 'nodeId']);
  });

  it('defaults a missing / non-finite position to the origin', () => {
    const conv = createNodeConverter();
    const g = graph(node('a', 'ui/x', { position: undefined }), node('b', 'ui/x', { position: { x: NaN, y: 1 } }));
    const out = conv(g, { graph: 'g', selected: none, measured: noSizes });
    expect(out.map((n) => n.position)).toEqual([
      { x: 0, y: 0 },
      { x: 0, y: 0 },
    ]);
  });

  it('skips duplicate ids (xyflow needs unique ids)', () => {
    const conv = createNodeConverter();
    const out = conv(graph(node('a'), node('a', 'output')), { graph: 'g', selected: none, measured: noSizes });
    expect(out.map((n) => n.type)).toEqual(['hlg']);
  });

  it('reuses node objects whose inputs did not change (drag perf)', () => {
    const conv = createNodeConverter();
    const g1 = graph(node('a'), node('b'), node('c'));
    const out1 = conv(g1, { graph: 'g', selected: none, measured: noSizes });
    const g2 = moveNodes(g1, { b: { x: 99, y: 99 } });
    const out2 = conv(g2, { graph: 'g', selected: none, measured: noSizes });
    expect(out2[0]).toBe(out1[0]);
    expect(out2[1]).not.toBe(out1[1]);
    expect(out2[1].position).toEqual({ x: 99, y: 99 });
    expect(out2[2]).toBe(out1[2]);
  });

  it('keeps the data object of a rebuilt node, so node components skip re-rendering on drag / selection', () => {
    const conv = createNodeConverter();
    const g1 = graph(node('a'), node('b'));
    const out1 = conv(g1, { graph: 'g', selected: none, measured: noSizes });
    const out2 = conv(moveNodes(g1, { a: { x: 1, y: 2 } }), { graph: 'g', selected: new Set(['b']), measured: noSizes });
    expect(out2[0]).not.toBe(out1[0]);
    expect(out2[0].data).toBe(out1[0].data);
    expect(out2[1].data).toBe(out1[1].data);
    // another graph name → new data (the component must look in the other graph)
    const out3 = conv(g1, { graph: 'h', selected: none, measured: noSizes });
    expect(out3[0].data).not.toBe(out1[0].data);
    expect(out3[0].data).toEqual({ graph: 'h', nodeId: 'a' });
  });

  it('rebuilds a node when its selection or measured size changes', () => {
    const conv = createNodeConverter();
    const g = graph(node('a'), node('b'));
    const out1 = conv(g, { graph: 'g', selected: none, measured: noSizes });
    const out2 = conv(g, { graph: 'g', selected: new Set(['a']), measured: noSizes });
    expect(out2[0]).not.toBe(out1[0]);
    expect(out2[0].selected).toBe(true);
    expect(out2[1]).toBe(out1[1]);
    const sizes = new Map([['b', { width: 200, height: 80 }]]);
    const out3 = conv(g, { graph: 'g', selected: new Set(['a']), measured: sizes });
    expect(out3[0]).toBe(out2[0]);
    expect(out3[1].measured).toEqual({ width: 200, height: 80 });
    // same size again (new map, equal values) → same object
    const out4 = conv(g, { graph: 'g', selected: new Set(['a']), measured: new Map([['b', { width: 200, height: 80 }]]) });
    expect(out4[1]).toBe(out3[1]);
  });

  it('rebuilds everything when the graph name changes (renamed graph)', () => {
    const conv = createNodeConverter();
    const g = graph(node('a'));
    const out1 = conv(g, { graph: 'g', selected: none, measured: noSizes });
    const out2 = conv(g, { graph: 'h', selected: none, measured: noSizes });
    expect(out2[0]).not.toBe(out1[0]);
    expect(out2[0].data.graph).toBe('h');
  });

  it('drops cache entries of removed nodes', () => {
    const conv = createNodeConverter();
    const a = node('a');
    const out1 = conv(graph(a), { graph: 'g', selected: none, measured: noSizes });
    conv(graph(), { graph: 'g', selected: none, measured: noSizes });
    const out3 = conv(graph(a), { graph: 'g', selected: none, measured: noSizes });
    expect(out3[0]).not.toBe(out1[0]);
    expect(out3[0]).toEqual(out1[0]);
  });

  it('sizes comments from `size` (with defaults and minimums) and puts them behind', () => {
    const conv = createNodeConverter();
    const g = graph(
      node('c1', 'comment', { size: { width: 400, height: 300 } }),
      node('c2', 'comment'),
      node('c3', 'comment', { size: { width: 10, height: 5 } }),
      node('c4', 'comment', { size: { width: NaN, height: -3 } }),
    );
    const out = conv(g, { graph: 'g', selected: none, measured: noSizes });
    expect(out[0]).toMatchObject({ width: 400, height: 300, zIndex: -1 });
    expect(out[1]).toMatchObject(COMMENT_DEFAULT_SIZE);
    expect(out[2]).toMatchObject(COMMENT_MIN_SIZE);
    expect(out[3]).toMatchObject(COMMENT_DEFAULT_SIZE);
  });

  it('labels nodes for screen readers', () => {
    const conv = createNodeConverter();
    const out = conv(graph(node('osc1', 'audio/oscillator', { label: 'Bass' }), node('n2')), { graph: 'g', selected: none, measured: noSizes });
    expect(out[0].ariaLabel).toBe('Bass (audio/oscillator)');
    expect(out[1].ariaLabel).toBe('n2 (ui/slider)');
  });
});

describe('createEdgeConverter', () => {
  const base = () => {
    let g = graph(node('a', 'ui/x', { outputs: [port('o0'), port('o1')] }), node('b', 'ui/x', { inputs: [port('i0'), port('i1')] }));
    g = connect(g, { node: 'a', index: 1 }, { node: 'b', index: 0 });
    g = connect(g, { node: 'a', index: 0 }, { node: 'b', index: 1 });
    return g;
  };

  it('derives edges with in:/out: handles, colors and selection', () => {
    const conv = createEdgeConverter();
    const g = base();
    const out = conv(g, { selected: new Set(['a.1->b.0']), colorOf: (id) => (id === 'a' ? '#123456' : '#000') });
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      id: 'a.0->b.1',
      type: 'hlg',
      source: 'a',
      target: 'b',
      sourceHandle: 'out:0',
      targetHandle: 'in:1',
      selected: false,
      data: { color: '#123456', sourceNode: 'a', targetNode: 'b' },
    });
    expect(out[1]).toMatchObject({ id: 'a.1->b.0', sourceHandle: 'out:1', targetHandle: 'in:0', selected: true });
  });

  it('reuses unchanged edge objects', () => {
    const conv = createEdgeConverter();
    const g = base();
    const colorOf = () => '#fff';
    const out1 = conv(g, { selected: none, colorOf });
    const g2 = moveNodes(g, { a: { x: 1, y: 1 } });
    const out2 = conv(g2, { selected: none, colorOf });
    expect(out2[0]).toBe(out1[0]);
    expect(out2[1]).toBe(out1[1]);
    const out3 = conv(g2, { selected: new Set(['a.0->b.1']), colorOf });
    expect(out3[0]).not.toBe(out1[0]);
    expect(out3[1]).toBe(out1[1]);
    const out4 = conv(g2, { selected: new Set(['a.0->b.1']), colorOf: () => '#000' });
    expect(out4[0]).not.toBe(out3[0]);
  });

  it('marks the wires of a picked-up port', () => {
    const conv = createEdgeConverter();
    const g = base();
    const out = conv(g, { selected: none, colorOf: () => '#fff', pickedUp: { node: 'b', side: 'input', index: 1 } });
    expect(out.find((e) => e.id === 'a.0->b.1')?.className).toBe('hlg-picked');
    expect(out.find((e) => e.id === 'a.1->b.0')?.className).toBeUndefined();
    const out2 = conv(g, { selected: none, colorOf: () => '#fff', pickedUp: { node: 'a', side: 'output', index: 1 } });
    expect(out2.find((e) => e.id === 'a.1->b.0')?.className).toBe('hlg-picked');
    expect(out2.find((e) => e.id === 'a.0->b.1')?.className).toBeUndefined();
  });

  it('skips dangling links', () => {
    const g = graph(node('a', 'ui/x', { outputs: [port('o', ['ghost.in'])] }));
    expect(createEdgeConverter()(g, { selected: none, colorOf: () => '#fff' })).toEqual([]);
  });
});

describe('memoized queries', () => {
  it('edgesOf / nodeIndex are memoized per doc', () => {
    const g = graph(node('a'), node('a', 'output'), node('b'));
    expect(edgesOf(g)).toBe(edgesOf(g));
    const idx = nodeIndex(g);
    expect(nodeIndex(g)).toBe(idx);
    expect(idx.get('a')?.type).toBe('ui/slider');
    expect(idx.get('b')?.id).toBe('b');
    expect(idx.get('zzz')).toBeUndefined();
  });

  it('connectedHandlesKey lists wired handles per node, sorted', () => {
    let g = graph(node('a', 'ui/x', { outputs: [port('o0'), port('o1')] }), node('b', 'ui/x', { inputs: [port('i0'), port('i1')] }), node('c'));
    g = connect(g, { node: 'a', index: 1 }, { node: 'b', index: 0 });
    g = connect(g, { node: 'a', index: 0 }, { node: 'b', index: 0 });
    expect(connectedHandlesKey(g, 'a')).toBe('out:0,out:1');
    expect(connectedHandlesKey(g, 'b')).toBe('in:0');
    expect(connectedHandlesKey(g, 'c')).toBe('');
    // a dangling link does not count as connected
    const d = updateNode(g, 'c', {});
    expect(connectedHandlesKey(d, 'c')).toBe('');
  });
});
