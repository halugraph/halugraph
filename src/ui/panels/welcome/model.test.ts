import { makeGraph, makeNode, makeNodeType } from '../../test/fixtures';
import { humanizeName, listExamples, nodeCount, thumbnail } from './model';

describe('humanizeName', () => {
  it.each([
    ['examples/hello-button', 'Hello button'],
    ['examples/poly-synth', 'Poly synth'],
    ['examples/lib/voice', 'Voice'],
    ['main', 'Main'],
    ['a_b__c', 'A b c'],
    ['x', 'X'],
    ['', ''],
  ])('%s → %s', (name, title) => {
    expect(humanizeName(name)).toBe(title);
  });
});

describe('nodeCount', () => {
  it('counts nodes except comments', () => {
    expect(nodeCount(makeGraph([makeNode('a'), makeNode('c', 'comment'), makeNode('b', 'output')]))).toBe(2);
    expect(nodeCount(makeGraph([]))).toBe(0);
  });
});

describe('listExamples', () => {
  const graphs = {
    main: makeGraph([makeNode('app', 'output')]),
    'examples/synth': makeGraph([makeNode('app', 'output'), makeNode('osc')], 'A synth'),
    'examples/hello-button': makeGraph([makeNode('app', 'output'), makeNode('b'), makeNode('n', 'comment')], 'Click me'),
    'examples/lib/voice': makeGraph([makeNode('in', 'graph-input')], 'One voice'),
    'examplesque/x': makeGraph([]),
  };

  it('lists graphs under examples/, apps first, then by name', () => {
    const list = listExamples(graphs);
    expect(list.map((e) => e.name)).toEqual(['examples/hello-button', 'examples/synth', 'examples/lib/voice']);
    expect(list[0]).toEqual({ name: 'examples/hello-button', title: 'Hello button', description: 'Click me', nodeCount: 2, isApp: true });
    expect(list[2]).toMatchObject({ isApp: false, title: 'Voice' });
  });

  it('empty when there are no examples', () => {
    expect(listExamples({ main: makeGraph([]) })).toEqual([]);
  });
});

describe('thumbnail', () => {
  const graph = makeGraph([
    makeNode('a', 'ui/button', { position: { x: 0, y: 0 }, outputs: [{ name: 'clicked', connection: ['b.in'] }] }),
    makeNode('b', 'output', { position: { x: 400, y: 200 }, inputs: [{ name: 'in', connection: ['a.clicked'] }] }),
    makeNode('note', 'comment', { position: { x: 0, y: 400 } }),
  ]);
  const types = { 'ui/button': makeNodeType({ color: '#ff0000' }) };

  it('fits nodes into the box and keeps relative positions', () => {
    const t = thumbnail(graph, types, { width: 200, height: 100 });
    expect(t.nodes).toHaveLength(2); // comments are left out
    const [a, b] = t.nodes;
    expect(a.x).toBeLessThan(b.x);
    expect(a.y).toBeLessThan(b.y);
    for (const n of t.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.y).toBeGreaterThanOrEqual(0);
      expect(n.x + n.w).toBeLessThanOrEqual(200 + 1e-6);
      expect(n.y + n.h).toBeLessThanOrEqual(100 + 1e-6);
    }
    expect(a.color).toBe('#ff0000');
    expect(b.kind).toBe('output');
  });

  it('draws one wire per edge, from the source right side to the target left side', () => {
    const t = thumbnail(graph, types, { width: 200, height: 100 });
    expect(t.wires).toHaveLength(1);
    const [w] = t.wires;
    const [a, b] = t.nodes;
    expect(w.x1).toBeCloseTo(a.x + a.w);
    expect(w.x2).toBeCloseTo(b.x);
  });

  it('lays out nodes without positions on a grid', () => {
    const g = makeGraph([makeNode('a', 'x', { position: undefined }), makeNode('b', 'x', { position: undefined })]);
    const t = thumbnail(g, {}, { width: 200, height: 100 });
    expect(t.nodes).toHaveLength(2);
    expect(t.nodes[0].x).not.toBe(t.nodes[1].x);
  });

  it('empty graph → nothing to draw', () => {
    expect(thumbnail(makeGraph([]), {}, { width: 200, height: 100 })).toEqual({ nodes: [], wires: [] });
  });

  it('ignores broken links', () => {
    const g = makeGraph([makeNode('a', 'x', { outputs: [{ name: 'o', connection: ['ghost.in', 'garbage'] }] })]);
    expect(thumbnail(g, {}, { width: 200, height: 100 }).wires).toEqual([]);
  });
});
