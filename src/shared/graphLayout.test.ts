import { connect, moveNodes } from './graph';
import { layerDepths, modelSize, modelSizes, placeNodes, tidyLayout } from './graphLayout';
import { cpuMs, mkGraph, mkNode } from './testHelpers';
import type { GraphDoc, Position } from './types';

const at = (x: number, y: number) => ({ position: { x, y } });
const n = (id: string, position?: Position) => mkNode(id, 'ui/x', ['i'], ['o'], position ? { position } : {});
const wire = (g: GraphDoc, from: string, to: string) => connect(g, { node: from, index: 0 }, { node: to, index: 0 });
/** One row of ports. */
const HEIGHT = 144;

describe('modelSize', () => {
  it('is the size of the node itself, else 320 wide with a row per port', () => {
    expect(modelSize(mkNode('a', 't', ['1', '2', '3'], ['x']))).toEqual({ width: 320, height: 192 });
    expect(modelSize(mkNode('a', 't'))).toEqual({ width: 320, height: 120 });
    expect(modelSize(mkNode('a', 'comment', [], [], { size: { width: 500, height: 80 } }))).toEqual({ width: 500, height: 80 });
    expect(modelSize(mkNode('a', 'comment', [], [], { size: { width: 0, height: 80 } }))).toEqual({ width: 320, height: 120 });
  });
});

describe('placeNodes', () => {
  it('right of the rightmost placed source, level with what it is wired to', () => {
    let g = mkGraph([n('a', { x: 0, y: 0 }), n('b', { x: 100, y: 400 }), n('new')]);
    g = wire(wire(g, 'a', 'new'), 'b', 'new');
    expect(placeNodes(g, ['new'])).toEqual({ new: { x: 100 + 320 + 60, y: 200 } });
  });

  it('left of the leftmost placed target when no source is placed', () => {
    const g = wire(mkGraph([n('t', { x: 500, y: 90 }), n('new')]), 'new', 't');
    expect(placeNodes(g, ['new'])).toEqual({ new: { x: 500 - 60 - 320, y: 90 } });
  });

  it('down to the first free spot, 36 apart', () => {
    let g = mkGraph([n('a', { x: 0, y: 0 }), n('x', { x: 380, y: 100 }), n('y', { x: 380, y: 100 + HEIGHT + 36 }), n('new')]);
    g = wire(g, 'a', 'new');
    expect(placeNodes(g, ['new']).new).toEqual({ x: 380, y: 100 + 2 * (HEIGHT + 36) });
  });

  it('without wires: at the left edge, below everything', () => {
    const g = mkGraph([n('a', { x: 70, y: 10 }), n('b', { x: 900, y: 300 }), n('new'), n('more')]);
    expect(placeNodes(g, ['new', 'more'])).toEqual({ new: { x: 70, y: 300 + HEIGHT + 36 }, more: { x: 70, y: 300 + 2 * (HEIGHT + 36) } });
  });

  it('a chain grows from what is placed, whatever the order of the nodes', () => {
    let g = mkGraph([n('third'), n('second'), n('first', { x: 0, y: 0 }), n('loose')]);
    g = wire(wire(g, 'first', 'second'), 'second', 'third');
    const p = placeNodes(g, ['third', 'second', 'loose']);
    expect([p.second, p.third]).toEqual([{ x: 380, y: 0 }, { x: 760, y: 0 }]);
    expect(p.loose).toEqual({ x: 0, y: HEIGHT + 36 });
  });

  it('a graph without any placed node is laid out as a whole, in columns and in node order', () => {
    let g = mkGraph([n('b'), n('a'), n('out'), mkNode('note', 'comment')]);
    g = wire(wire(g, 'b', 'out'), 'a', 'out');
    const p = placeNodes(g, ['b', 'a', 'out', 'note']);
    expect(p.b).toEqual({ x: 40, y: 40 });
    expect(p.a).toEqual({ x: 40, y: 40 + HEIGHT + 36 });
    expect(p.out.x).toBe(40 + 320 + 90);
    expect(p.note.y).toBeGreaterThan(p.a.y + HEIGHT);
  });

  it('a wire to itself and a loop of new nodes end', () => {
    let g = mkGraph([n('a'), n('b'), n('c', { x: 0, y: 0 })]);
    g = wire(wire(wire(g, 'a', 'b'), 'b', 'a'), 'a', 'a');
    expect(Object.keys(placeNodes(g, ['a', 'b', 'gone'])).sort()).toEqual(['a', 'b']);
  });

  it('is fast enough for a large batch into a large graph', () => {
    let g = mkGraph(Array.from({ length: 1200 }, (_, i) => mkNode(`n${i}`, 't', ['i'], ['o'], i < 1000 ? at((i % 40) * 400, Math.floor(i / 40) * 200) : {})));
    g = wire(g, 'n3', 'n1001');
    expect(cpuMs(() => placeNodes(g, g.nodes.slice(1000).map((x) => x.id)), { runs: 3 }).ms).toBeLessThan(1500);
  });
});

describe('tidyLayout with the model sizes', () => {
  it('is stable: a second run moves nothing', () => {
    let g = mkGraph([n('a', { x: 5, y: 5 }), n('b', { x: 5, y: 9 }), n('c', { x: 5, y: 12 })]);
    g = wire(wire(g, 'a', 'c'), 'b', 'c');
    const once = moveNodes(g, tidyLayout(g, modelSizes(g)));
    expect(moveNodes(once, tidyLayout(once, modelSizes(once)))).toBe(once);
    expect(Object.fromEntries(layerDepths(g, ['a', 'b', 'c']))).toEqual({ a: 0, b: 0, c: 1 });
  });
});
