import { connect, type GraphDoc, type GraphNode } from '../../../shared';
import { makeRng } from '../../../shared/testHelpers';
import { DEFAULT_NODE_SIZE, MINIMAP_RESERVE_PX, READABLE_ZOOM, boundsOf, firstViewport, findFreePosition, findFreePositionInView, fitViewPadding, layerDepths, shiftIntoView, viewportShowing, nearestInDirection, nodeRects, snapPosition, tidyLayout } from './layout';

const port = (name: string) => ({ name, connection: [] as string[] });

function node(id: string, x: number, y: number, patch: Partial<GraphNode> = {}): GraphNode {
  return { id, type: 'ui/x', action: '', inputs: [port('i0'), port('i1')], outputs: [port('o0'), port('o1')], position: { x, y }, ...patch };
}

function wire(g: GraphDoc, s: string, t: string, si = 0, ti = 0): GraphDoc {
  return connect(g, { node: s, index: si }, { node: t, index: ti });
}

const sizes = new Map<string, { width: number; height: number }>();

describe('layerDepths', () => {
  it('uses the longest path from a source', () => {
    let g: GraphDoc = { description: '', nodes: [node('a', 0, 0), node('b', 0, 0), node('c', 0, 0), node('d', 0, 0)] };
    g = wire(g, 'a', 'b');
    g = wire(g, 'b', 'c');
    g = wire(g, 'a', 'c', 1, 1);
    g = wire(g, 'c', 'd');
    const d = layerDepths(g, ['a', 'b', 'c', 'd']);
    expect(Object.fromEntries(d)).toEqual({ a: 0, b: 1, c: 2, d: 3 });
  });

  it('breaks cycles (feedback wires) instead of looping forever', () => {
    let g: GraphDoc = { description: '', nodes: [node('a', 0, 0), node('b', 100, 0), node('c', 200, 0)] };
    g = wire(g, 'a', 'b');
    g = wire(g, 'b', 'c');
    g = wire(g, 'c', 'a', 1, 1); // feedback
    const d = layerDepths(g, ['a', 'b', 'c']);
    expect(Object.fromEntries(d)).toEqual({ a: 0, b: 1, c: 2 });
  });

  it('ignores self loops and wires to nodes outside the set', () => {
    let g: GraphDoc = { description: '', nodes: [node('a', 0, 0), node('b', 0, 0), node('x', 0, 0)] };
    g = wire(g, 'a', 'a', 1, 1);
    g = wire(g, 'x', 'a');
    g = wire(g, 'a', 'b');
    expect(Object.fromEntries(layerDepths(g, ['a', 'b']))).toEqual({ a: 0, b: 1 });
  });

  it('handles a long chain without recursion limits', () => {
    const n = 3000;
    let g: GraphDoc = { description: '', nodes: Array.from({ length: n }, (_, i) => node(`n${i}`, i, 0)) };
    const nodes = g.nodes.map((x) => ({ ...x }));
    // wire n_i → n_{i+1} directly (fast path, symmetric links)
    for (let i = 0; i < n - 1; i++) {
      nodes[i] = { ...nodes[i], outputs: [{ name: 'o0', connection: [`n${i + 1}.i0`] }, port('o1')] };
      nodes[i + 1] = { ...nodes[i + 1], inputs: [{ name: 'i0', connection: [`n${i}.o0`] }, port('i1')] };
    }
    g = { ...g, nodes };
    const d = layerDepths(g, g.nodes.map((x) => x.id));
    expect(d.get(`n${n - 1}`)).toBe(n - 1);
  });
});

describe('tidyLayout', () => {
  it('lays out columns left → right, keeping the top-left of the bounding box', () => {
    let g: GraphDoc = { description: '', nodes: [node('src', 500, 300), node('mid', 50, 900), node('out', 10, 100)] };
    g = wire(g, 'src', 'mid');
    g = wire(g, 'mid', 'out');
    const pos = tidyLayout(g, sizes);
    expect(pos.src.x).toBe(10);
    expect(pos.mid.x).toBe(10 + DEFAULT_NODE_SIZE.width + 90);
    expect(pos.out.x).toBe(10 + 2 * (DEFAULT_NODE_SIZE.width + 90));
    expect(Math.min(pos.src.y, pos.mid.y, pos.out.y)).toBe(100);
  });

  it('orders a column by current y and stacks with the row gap', () => {
    let g: GraphDoc = { description: '', nodes: [node('a', 0, 0), node('low', 0, 500), node('high', 0, 100)] };
    g = wire(g, 'a', 'low');
    g = wire(g, 'a', 'high', 1, 0);
    const s = new Map([
      ['high', { width: 200, height: 50 }],
      ['low', { width: 300, height: 70 }],
    ]);
    const pos = tidyLayout(g, s, undefined, { rowGap: 10, columnGap: 20 });
    expect(pos.high.y).toBeLessThan(pos.low.y);
    expect(pos.low.y - pos.high.y).toBe(50 + 10);
    expect(pos.high.x).toBe(pos.low.x);
  });

  it('centers shorter columns vertically against the tallest one', () => {
    let g: GraphDoc = { description: '', nodes: [node('a', 0, 0), node('b', 0, 0), node('c', 0, 200)] };
    g = wire(g, 'a', 'b');
    g = wire(g, 'a', 'c', 1, 0);
    const pos = tidyLayout(g, sizes, undefined, { rowGap: 20 });
    const tallest = 2 * DEFAULT_NODE_SIZE.height + 20;
    expect(pos.a.y).toBe(Math.round((tallest - DEFAULT_NODE_SIZE.height) / 2));
  });

  it('leaves comments alone and can lay out a subset', () => {
    let g: GraphDoc = {
      description: '',
      nodes: [node('note', 5, 5, { type: 'comment', inputs: [], outputs: [] }), node('a', 100, 100), node('b', 400, 400), node('c', 900, 900)],
    };
    g = wire(g, 'a', 'b');
    const all = tidyLayout(g, sizes);
    expect(all.note).toBeUndefined();
    expect(Object.keys(all).sort()).toEqual(['a', 'b', 'c']);
    const subset = tidyLayout(g, sizes, ['b', 'a', 'a', 'missing']);
    expect(Object.keys(subset).sort()).toEqual(['a', 'b']);
    expect(subset.a).toEqual({ x: 100, y: 100 });
  });

  it('puts the app / graph outputs in the last column and graph inputs in the first', () => {
    let g: GraphDoc = {
      description: '',
      nodes: [
        node('in', 500, 0, { type: 'graph-input', inputs: [], outputs: [port('x')] }),
        node('a', 0, 0),
        node('b', 0, 0),
        node('c', 0, 0),
        node('app', 0, 0, { type: 'output' }),
        node('out', 0, 0, { type: 'graph-output', outputs: [] }),
      ],
    };
    g = wire(g, 'a', 'b');
    g = wire(g, 'b', 'c');
    g = wire(g, 'a', 'app'); // depth 1 by wiring, but it is the app
    g = wire(g, 'a', 'out', 1, 0);
    const pos = tidyLayout(g, sizes);
    expect(pos.app.x).toBe(pos.c.x);
    expect(pos.out.x).toBe(pos.c.x);
    expect(pos.in.x).toBe(pos.a.x);
    expect(pos.b.x).toBeGreaterThan(pos.a.x);
  });

  it('returns nothing for an empty graph and integers always', () => {
    expect(tidyLayout({ description: '', nodes: [] }, sizes)).toEqual({});
    const g: GraphDoc = { description: '', nodes: [node('a', 0.4, 0.6), node('b', 10.5, 3.3)] };
    for (const p of Object.values(tidyLayout(g, sizes))) {
      expect(Number.isInteger(p.x)).toBe(true);
      expect(Number.isInteger(p.y)).toBe(true);
    }
  });

  it('tolerates nodes without positions', () => {
    const g: GraphDoc = { description: '', nodes: [node('a', 0, 0, { position: undefined }), node('b', 50, 50)] };
    const pos = tidyLayout(g, sizes);
    expect(pos.a).toBeDefined();
    expect(pos.b).toBeDefined();
  });
});

describe('findFreePosition', () => {
  it('returns the desired spot when it is free', () => {
    expect(findFreePosition([], { x: 10.4, y: 20.6 })).toEqual({ x: 10, y: 21 });
    expect(findFreePosition([{ x: 1000, y: 1000, width: 10, height: 10 }], { x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
  });

  it('steps away from occupied spots', () => {
    const occupied = [{ x: 0, y: 0, width: 220, height: 120 }];
    const p = findFreePosition(occupied, { x: 0, y: 0 }, { width: 100, height: 50 }, 40);
    expect(p.x).toBeGreaterThan(0);
    expect(p.y).toBeGreaterThan(0);
    // the result does not overlap
    expect(p.x >= 220 || p.y >= 120).toBe(true);
  });

  it('gives up gracefully when everything is occupied', () => {
    const occupied = [{ x: -1e6, y: -1e6, width: 2e6, height: 2e6 }];
    expect(findFreePosition(occupied, { x: 3, y: 4 })).toEqual({ x: 3, y: 4 });
  });
});

describe('findFreePositionInView', () => {
  const view = { x: 0, y: 0, width: 700, height: 420 };
  const size = { width: 220, height: 120 };
  const inside = (p: { x: number; y: number }, b: typeof view) => p.x >= b.x && p.y >= b.y && p.x + size.width <= b.x + b.width && p.y + size.height <= b.y + b.height;
  const free = (p: { x: number; y: number }, occ: Array<typeof view>, m = 0) =>
    occ.every((o) => p.x + size.width + m <= o.x || o.x + o.width + m <= p.x || p.y + size.height + m <= o.y || o.y + o.height + m <= p.y);

  it('returns the desired spot when it is free and in view', () => {
    expect(findFreePositionInView([], { x: 240, y: 150 }, view, size)).toEqual({ x: 240, y: 150 });
  });

  it('a node in the middle of a small view: the new one goes next to it, still fully in view (not diagonally off-screen)', () => {
    // the App node sits in the middle, like a fresh app graph on a laptop canvas
    const small = { x: 0, y: 0, width: 900, height: 440 };
    const occupied = [{ x: 290, y: 120, width: 320, height: 200 }];
    const desired = { x: 340, y: 160 };
    const p = findFreePositionInView(occupied, desired, small, size);
    expect(inside(p, small)).toBe(true);
    expect(free(p, occupied, 8)).toBe(true);
    // the old diagonal walk leaves the view
    expect(inside(findFreePosition(occupied, desired, size), small)).toBe(false);
  });

  it('keeps clear of overlay rects passed as occupied (the minimap corner)', () => {
    const small = { x: 0, y: 0, width: 900, height: 440 };
    const minimap = { x: 700, y: 320, width: 200, height: 120 };
    const occupied = [{ x: 290, y: 120, width: 320, height: 200 }, minimap];
    const p = findFreePositionInView(occupied, { x: 560, y: 300 }, small, size);
    expect(inside(p, small)).toBe(true);
    expect(free(p, occupied, 8)).toBe(true);
  });

  it('prefers the nearest free spot', () => {
    const occupied = [{ x: 200, y: 140, width: 240, height: 140 }];
    const p = findFreePositionInView(occupied, { x: 210, y: 150 }, { x: -2000, y: -2000, width: 4000, height: 4000 }, size);
    expect(free(p, occupied)).toBe(true);
    // nearer than stepping diagonally past the whole node
    expect(Math.hypot(p.x - 210, p.y - 150)).toBeLessThan(Math.hypot(240, 140));
  });

  it('falls back to the diagonal walk when nothing in view is free, or the view is smaller than a node', () => {
    const everything = [{ x: -1e4, y: -1e4, width: 2e4, height: 2e4 }];
    expect(findFreePositionInView(everything, { x: 3, y: 4 }, view, size)).toEqual(findFreePosition(everything, { x: 3, y: 4 }, size));
    const tiny = { x: 0, y: 0, width: 100, height: 60 };
    expect(findFreePositionInView([], { x: 7, y: 9 }, tiny, size)).toEqual({ x: 7, y: 9 });
    expect(findFreePositionInView([], { x: 7, y: 9 }, null, size)).toEqual({ x: 7, y: 9 });
  });

  it('rounds the result', () => {
    expect(findFreePositionInView([], { x: 10.4, y: 20.6 }, view, size)).toEqual({ x: 10, y: 21 });
  });

  it('random layouts (seeded): the result is free and in view whenever a free in-view spot exists on the grid', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const rng = makeRng(seed);
      const occupied = Array.from({ length: rng.int(6) }, () => ({ x: rng.int(700) - 100, y: rng.int(420) - 60, width: 120 + rng.int(200), height: 60 + rng.int(160) }));
      const desired = { x: rng.int(480), y: rng.int(300) };
      const p = findFreePositionInView(occupied, desired, view, size);
      const ok = inside(p, view) && free(p, occupied);
      if (!ok) {
        // allowed only when no grid spot around `desired` inside the view is free
        let exists = false;
        for (let dy = -20; dy <= 20 && !exists; dy++)
          for (let dx = -30; dx <= 30 && !exists; dx++) {
            const q = { x: desired.x + dx * 32, y: desired.y + dy * 32 };
            exists = inside(q, view) && free(q, occupied, 8); // the gap the placement keeps
          }
        expect(exists, `seed ${seed}`).toBe(false);
      }
    }
  });
});

describe('shiftIntoView', () => {
  const view = { x: 100, y: 50, width: 600, height: 400 };
  it('is zero when the rect is already inside', () => {
    expect(shiftIntoView({ x: 120, y: 60, width: 200, height: 100 }, view)).toEqual({ dx: 0, dy: 0 });
  });
  it('the smallest shift that brings it in, from every side', () => {
    expect(shiftIntoView({ x: 600, y: 400, width: 200, height: 120 }, view)).toEqual({ dx: -100, dy: -70 });
    expect(shiftIntoView({ x: 40, y: 10, width: 200, height: 120 }, view)).toEqual({ dx: 60, dy: 40 });
  });
  it('a rect larger than the view keeps its top-left corner in view', () => {
    expect(shiftIntoView({ x: 300, y: 300, width: 900, height: 800 }, view)).toEqual({ dx: -200, dy: -250 });
  });
});

describe('fitViewPadding', () => {
  it('without the minimap: the plain fraction (xyflow numeric padding)', () => {
    expect(fitViewPadding(false, 0.15)).toBe(0.15);
    expect(fitViewPadding(false, 0.2)).toBe(0.2);
  });
  it('with the minimap: the same margin on top / left / right, the bottom keeps clear of the minimap and zoom controls', () => {
    const p = fitViewPadding(true, 0.15);
    expect(p).toEqual({ top: '6.52%', right: '6.52%', left: '6.52%', bottom: `${MINIMAP_RESERVE_PX}px` });
    // the minimap is 120 px high with a 15 px margin
    expect(MINIMAP_RESERVE_PX).toBeGreaterThanOrEqual(135 + 8);
  });
  it('every value is a padding xyflow understands (a number, or px / %)', () => {
    for (const minimap of [true, false])
      for (const f of [0, 0.1, 0.15, 0.2]) {
        const p = fitViewPadding(minimap, f);
        const values = typeof p === 'number' ? [p] : Object.values(p);
        for (const v of values) expect(typeof v === 'number' || /^\d+(\.\d+)?(px|%)$/.test(v)).toBe(true);
      }
  });
});

describe('helpers', () => {
  it('nodeRects uses measured sizes when known', () => {
    const g: GraphDoc = { description: '', nodes: [node('a', 1, 2), node('b', 3, 4, { position: undefined })] };
    const rects = nodeRects(g, new Map([['a', { width: 10, height: 20 }]]));
    expect(rects).toEqual([
      { x: 1, y: 2, width: 10, height: 20 },
      { x: 0, y: 0, ...DEFAULT_NODE_SIZE },
    ]);
  });

  it('snapPosition rounds to the grid', () => {
    expect(snapPosition({ x: 23, y: -7 }, 20)).toEqual({ x: 20, y: 0 });
    expect(Object.is(snapPosition({ x: 0, y: -7 }, 20).y, 0)).toBe(true);
    expect(snapPosition({ x: 31, y: 49 }, 20)).toEqual({ x: 40, y: 40 });
  });
});

describe('nearestInDirection', () => {
  const r = (x: number, y: number) => ({ x, y, width: 100, height: 50 });
  const rects = new Map([
    ['center', r(0, 0)],
    ['right', r(300, 0)],
    ['farRight', r(600, 0)],
    ['rightDown', r(250, 400)],
    ['left', r(-300, 10)],
    ['down', r(0, 200)],
    ['up', r(20, -200)],
  ]);
  const c = { x: 50, y: 25 };
  it('finds the closest node along the axis', () => {
    expect(nearestInDirection(rects, c, 1, 0, 'center')).toBe('right');
    expect(nearestInDirection(rects, c, -1, 0, 'center')).toBe('left');
    expect(nearestInDirection(rects, c, 0, 1, 'center')).toBe('down');
    expect(nearestInDirection(rects, c, 0, -1, 'center')).toBe('up');
  });
  it('returns null when nothing lies that way', () => {
    expect(nearestInDirection(new Map([['a', r(0, 0)]]), c, 1, 0, 'a')).toBeNull();
    expect(nearestInDirection(new Map(), c, 1, 0)).toBeNull();
  });
});

describe('firstViewport: the view of a graph opened for the first time', () => {
  const view = { width: 1200, height: 800 };
  const pad = { top: 40, right: 40, bottom: 40, left: 40 };

  it('fits a small graph, at most 1:1, centered', () => {
    const vp = firstViewport({ x: 100, y: 100, width: 400, height: 200 }, view, pad);
    expect(vp.zoom).toBe(1);
    expect(vp.x).toBe(40 + (1120 - 400) / 2 - 100);
    expect(vp.y).toBe(40 + (720 - 200) / 2 - 100);
  });

  it('zooms out to fit when that stays readable', () => {
    const vp = firstViewport({ x: 0, y: 0, width: 1600, height: 400 }, view, pad);
    expect(vp.zoom).toBeCloseTo(0.7);
    expect(vp.x).toBeCloseTo(40);
  });

  it('never goes below READABLE_ZOOM: a wide graph shows its beginning (left edge), vertically centered', () => {
    const vp = firstViewport({ x: -200, y: 0, width: 4000, height: 600 }, view, pad);
    expect(vp.zoom).toBe(READABLE_ZOOM);
    expect(vp.x).toBe(40 + 200 * READABLE_ZOOM); // the left edge of the graph at the left padding
    expect(vp.y).toBeCloseTo(40 + (720 - 600 * READABLE_ZOOM) / 2);
  });

  it('a tall graph shows its top', () => {
    const vp = firstViewport({ x: 0, y: 50, width: 400, height: 4000 }, view, pad);
    expect(vp.zoom).toBe(READABLE_ZOOM);
    expect(vp.y).toBe(40 - 50 * READABLE_ZOOM);
    expect(vp.x).toBeCloseTo(40 + (1120 - 400 * READABLE_ZOOM) / 2);
  });

  it('degenerate input (empty bounds, zero-size view) gives a finite 1:1 view', () => {
    for (const [b, v] of [
      [{ x: 0, y: 0, width: 0, height: 0 }, view],
      [{ x: 10, y: 10, width: 100, height: 100 }, { width: 0, height: 0 }],
      [{ x: NaN, y: 0, width: 100, height: 100 }, view],
    ] as const) {
      const vp = firstViewport(b, v, pad);
      expect(Number.isFinite(vp.x) && Number.isFinite(vp.y) && Number.isFinite(vp.zoom), JSON.stringify(b)).toBe(true);
    }
  });

  it('boundsOf is the union of rects', () => {
    expect(boundsOf([{ x: 0, y: 10, width: 100, height: 20 }, { x: -50, y: 100, width: 10, height: 10 }])).toEqual({ x: -50, y: 10, width: 150, height: 100 });
    expect(boundsOf([])).toBeNull();
  });
});

describe('viewportShowing: changed nodes come into view', () => {
  const view = { width: 1000, height: 600 };
  const vp = { x: 0, y: 0, zoom: 1 };
  const at = (x: number, y = 0) => ({ x, y, width: 200, height: 100 });

  it('leaves the view alone while one of them is visible, or there is none', () => {
    expect(viewportShowing([at(5000), at(900)], view, vp)).toBeNull();
    expect(viewportShowing([], view, vp)).toBeNull();
  });

  it('whole: also when a part of them is cut off', () => {
    expect(viewportShowing([at(0), at(800)], view, vp, { whole: true })).toBeNull();
    expect(viewportShowing([at(400), at(900)], view, vp, { whole: true })).toEqual({ x: 500 - 750, y: 300 - 50, zoom: 1 });
  });

  it('centres them at the same zoom; where they do not fit, the first', () => {
    expect(viewportShowing([at(2000), at(2300)], view, vp)).toEqual({ x: 500 - 2250, y: 300 - 50, zoom: 1 });
    expect(viewportShowing([at(2000), at(9000)], view, { ...vp, zoom: 0.5 })).toEqual({ x: 500 - 1050, y: 300 - 25, zoom: 0.5 });
  });
});
