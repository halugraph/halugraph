import { canConnect, edgeId, findNode, getEdges, graphInterface } from './graphQuery';
import { mkGraph, mkNode, rawWire } from './testHelpers';

// Detailed behaviour is covered in graph.test.ts (the public entry point); these pin the module itself.
describe('graphQuery', () => {
  const g = rawWire(mkGraph([mkNode('a', 't', [], ['o']), mkNode('b', 't', ['i'], []), mkNode('gi', 'graph-input', [], ['x'])]), ['a.o', 'b.i']);

  it('findNode', () => {
    expect(findNode(g, 'b')?.id).toBe('b');
    expect(findNode(g, 'zz')).toBeUndefined();
  });

  it('edgeId and getEdges', () => {
    expect(edgeId('a', 0, 'b', 0)).toBe('a.0->b.0');
    expect(getEdges(g).map((e) => e.id)).toEqual(['a.0->b.0']);
  });

  it('getEdges ignores nodes that repeat an earlier id', () => {
    const dup = rawWire(mkGraph([mkNode('a', 't', [], ['o']), mkNode('b', 't', ['i'], [])]), ['a.o', 'b.i']);
    dup.nodes.push({ ...mkNode('a', 't', [], ['o']), outputs: [{ name: 'o', connection: ['b.i'] }] });
    expect(getEdges(dup).map((e) => e.id)).toEqual(['a.0->b.0']);
  });

  it('canConnect', () => {
    expect(canConnect(g, { node: 'gi', index: 0 }, { node: 'b', index: 0 })).toBe(true);
    expect(canConnect(g, { node: 'a', index: 0 }, { node: 'b', index: 0 })).toBe(false);
  });

  it('graphInterface', () => {
    expect(graphInterface(g)).toEqual({ inputs: [{ name: 'x' }], outputs: [] });
  });
});
