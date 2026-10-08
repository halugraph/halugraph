import { canConnect, edgeId, findNode, getEdges, graphInterface, hasAppNode } from './graphQuery';
import { deepFreeze, mkGraph, mkNode, rawWire } from './testHelpers';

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

  // *(agent compiles, spec §5.6)* an agent may request a compile only of a graph with an App node
  describe('hasAppNode', () => {
    it('an empty graph has none', () => {
      expect(hasAppNode(mkGraph([]))).toBe(false);
    });

    it('a graph without an `output` node has none — a subgraph\'s `graph-output` is not an App node', () => {
      expect(hasAppNode(g)).toBe(false);
      expect(hasAppNode(mkGraph([mkNode('go', 'graph-output', ['x'], []), mkNode('ui', 'ui/slider', [], ['value'])]))).toBe(false);
    });

    it('one `output` node', () => {
      expect(hasAppNode(mkGraph([mkNode('a', 't', [], ['o']), mkNode('app', 'output', ['i'], [])]))).toBe(true);
    });

    it('several `output` nodes (the validator reports that; the graph still has an App node)', () => {
      expect(hasAppNode(mkGraph([mkNode('app', 'output'), mkNode('app2', 'output'), mkNode('b', 't')]))).toBe(true);
    });

    it('matches the type exactly: case, spacing and similar names do not count', () => {
      for (const type of ['Output', ' output', 'output ', 'outputs', 'ui/output', 'graph-output']) {
        expect(hasAppNode(mkGraph([mkNode('n', type)])), type).toBe(false);
      }
    });

    it('never mutates its input', () => {
      const frozen = deepFreeze(mkGraph([mkNode('app', 'output')]));
      expect(hasAppNode(frozen)).toBe(true);
    });
  });
});
