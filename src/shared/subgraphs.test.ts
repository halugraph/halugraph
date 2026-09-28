import { CallGraph, subgraphTargets } from './subgraphs';
import type { GraphDoc, ProjectContext } from './types';
import { mkGraph, mkNode } from './testHelpers';

const call = (...targets: string[]): GraphDoc => mkGraph(targets.map((t, i) => mkNode(`s${i}`, 'subgraph', [], [], { graph: t })));
const ctx = (graphs: Record<string, GraphDoc>): ProjectContext => ({ graphs, nodeTypes: {} });

describe('subgraphTargets', () => {
  it('lists subgraph targets in node order, unique, trimmed, skipping empty and non-subgraph nodes', () => {
    const g = call('b', 'a', 'b', '', '  ', ' c ');
    g.nodes.push(mkNode('f', 'freeform', [], [], { graph: 'zzz' }), mkNode('n', 'subgraph'));
    expect(subgraphTargets(g)).toEqual(['b', 'a', 'c']);
  });
});

describe('CallGraph', () => {
  it('only keeps calls to existing graphs', () => {
    const cg = new CallGraph(ctx({ a: call('b', 'nope'), b: mkGraph([]) }));
    expect(cg.calls.get('a')).toEqual(['b']);
    expect(cg.names()).toEqual(['a', 'b']);
  });

  it('applies an override graph (in-memory edit), even for a new name', () => {
    const cg = new CallGraph(ctx({ a: mkGraph([]), b: mkGraph([]) }), { name: 'a', graph: call('b') });
    expect(cg.calls.get('a')).toEqual(['b']);
    const fresh = new CallGraph(ctx({ b: mkGraph([]) }), { name: 'new', graph: call('b') });
    expect(fresh.names()).toEqual(['b', 'new']);
  });

  it('reachable / users / usedAsSubgraph / dependencies', () => {
    const cg = new CallGraph(ctx({ root: call('a', 'd'), a: call('b', 'c'), b: call('c'), c: mkGraph([]), d: call('a') }));
    expect([...cg.reachable('root')].sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(cg.users('c')).toEqual(['a', 'b', 'd', 'root']);
    expect([...cg.usedAsSubgraph()].sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(cg.dependencies('root')).toEqual(['a', 'b', 'c', 'd']);
    expect(cg.dependencies('nope')).toEqual([]);
  });

  it('cycles are canonical and bounded', () => {
    expect(new CallGraph(ctx({ b: call('a'), a: call('b') })).cycles()).toEqual([['a', 'b', 'a']]);
    const names = Array.from({ length: 10 }, (_, i) => `g${i}`);
    const dense = new CallGraph(ctx(Object.fromEntries(names.map((n) => [n, call(...names)]))));
    const start = Date.now();
    const cycles = dense.cycles();
    expect(Date.now() - start).toBeLessThan(2000);
    expect(cycles.length).toBeGreaterThan(10);
    expect(cycles.length).toBeLessThanOrEqual(1000);
    for (const c of cycles) expect(c[0]).toBe(c[c.length - 1]);
  });
});
