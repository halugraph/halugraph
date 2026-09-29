/**
 * Canvas layout helpers:
 * - `tidyLayout`: a simple layered left → right auto-layout (columns by topological depth, longest
 *   path; feedback wires are ignored; order inside a column by current y), keeping the graph where it
 *   was on the canvas. `output` / `graph-output` nodes go to the last column, `graph-input` nodes to
 *   the first. Comments stay where they are.
 * - `findFreePosition`: a spot near a desired position that does not overlap existing nodes.
 * - `findFreePositionInView`: the nearest such spot that is also fully inside the visible canvas.
 * - `shiftIntoView`: how far to pan so a rect is fully visible.
 * - `fitViewPadding`: fit-view padding that keeps the nodes clear of the minimap.
 */
import { COMMENT_TYPE, GRAPH_INPUT_TYPE, GRAPH_OUTPUT_TYPE, OUTPUT_TYPE, type GraphDoc, type Position } from '../../../shared';
import { edgesOf, type Size } from './convert';

/** Size assumed for nodes that were never measured. */
export const DEFAULT_NODE_SIZE: Size = { width: 220, height: 120 };

export interface TidyOptions {
  /** Horizontal gap between columns. */
  columnGap?: number;
  /** Vertical gap between nodes of a column. */
  rowGap?: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function sizeOf(sizes: ReadonlyMap<string, Size>, id: string): Size {
  const s = sizes.get(id);
  return s && s.width > 0 && s.height > 0 ? s : DEFAULT_NODE_SIZE;
}

function posOf(p: Position | undefined): Position {
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : { x: 0, y: 0 };
}

/**
 * Depth (column) of every node: longest path from a source over the wires between `ids`, after
 * removing the wires that close a cycle (found by a DFS in reading order, so results are stable).
 */
export function layerDepths(doc: GraphDoc, ids: readonly string[]): Map<string, number> {
  const set = new Set(ids);
  const pos = new Map(doc.nodes.map((n) => [n.id, posOf(n.position)] as const));
  const order = [...set].sort((a, b) => {
    const pa = pos.get(a)!;
    const pb = pos.get(b)!;
    return pa.x - pb.x || pa.y - pb.y || (a < b ? -1 : a > b ? 1 : 0);
  });
  const rank = new Map(order.map((id, i) => [id, i]));
  const out = new Map<string, string[]>();
  for (const id of order) out.set(id, []);
  for (const e of edgesOf(doc)) {
    const s = e.source.node;
    const t = e.target.node;
    if (s === t || !set.has(s) || !set.has(t)) continue;
    const list = out.get(s)!;
    if (!list.includes(t)) list.push(t);
  }
  for (const list of out.values()) list.sort((a, b) => rank.get(a)! - rank.get(b)!);

  // DFS (iterative) to find back edges → acyclic adjacency.
  const state = new Map<string, 0 | 1 | 2>(); // 0 new, 1 on stack, 2 done
  const dag = new Map<string, string[]>(order.map((id) => [id, []]));
  const topo: string[] = [];
  for (const root of order) {
    if (state.get(root)) continue;
    const stack: Array<{ id: string; i: number }> = [{ id: root, i: 0 }];
    state.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const next = out.get(top.id)!;
      if (top.i < next.length) {
        const t = next[top.i++];
        const st = state.get(t) ?? 0;
        if (st === 1) continue; // back edge: feedback wire, ignored for layering
        dag.get(top.id)!.push(t);
        if (st === 0) {
          state.set(t, 1);
          stack.push({ id: t, i: 0 });
        }
      } else {
        state.set(top.id, 2);
        topo.push(top.id);
        stack.pop();
      }
    }
  }
  topo.reverse();
  const depth = new Map<string, number>(order.map((id) => [id, 0]));
  for (const id of topo) {
    const d = depth.get(id)!;
    for (const t of dag.get(id)!) if (depth.get(t)! < d + 1) depth.set(t, d + 1);
  }
  return depth;
}

/**
 * New positions for a tidy layered layout of `ids` (default: every node except comments). The
 * top-left of the laid-out block stays where the nodes' bounding box was. Positions are integers.
 */
export function tidyLayout(
  doc: GraphDoc,
  sizes: ReadonlyMap<string, Size>,
  ids?: readonly string[],
  opts: TidyOptions = {},
): Record<string, Position> {
  const columnGap = opts.columnGap ?? 90;
  const rowGap = opts.rowGap ?? 36;
  const byId = new Map<string, GraphDoc['nodes'][number]>();
  for (const n of doc.nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  const wanted = (ids ?? [...byId.keys()]).filter((id, i, all) => {
    const n = byId.get(id);
    return !!n && n.type !== COMMENT_TYPE && all.indexOf(id) === i;
  });
  if (wanted.length === 0) return {};
  const depth = layerDepths(doc, wanted);
  // Dataflow reads left → right: the app / graph outputs are the last column, graph inputs the first.
  const last = Math.max(0, ...depth.values());
  for (const id of wanted) {
    const type = byId.get(id)!.type;
    if (type === OUTPUT_TYPE || type === GRAPH_OUTPUT_TYPE) depth.set(id, last);
    else if (type === GRAPH_INPUT_TYPE) depth.set(id, 0);
  }
  const originX = Math.min(...wanted.map((id) => posOf(byId.get(id)!.position).x));
  const originY = Math.min(...wanted.map((id) => posOf(byId.get(id)!.position).y));

  const columns: string[][] = [];
  for (const id of wanted) {
    const d = depth.get(id) ?? 0;
    (columns[d] ??= []).push(id);
  }
  const dense = columns.filter((c) => c && c.length > 0);
  for (const col of dense) {
    col.sort((a, b) => {
      const pa = posOf(byId.get(a)!.position);
      const pb = posOf(byId.get(b)!.position);
      return pa.y - pb.y || pa.x - pb.x || (a < b ? -1 : a > b ? 1 : 0);
    });
  }
  const heights = dense.map((col) => col.reduce((sum, id) => sum + sizeOf(sizes, id).height, 0) + rowGap * (col.length - 1));
  const tallest = Math.max(...heights);

  const result: Record<string, Position> = {};
  let x = originX;
  dense.forEach((col, ci) => {
    let y = originY + (tallest - heights[ci]) / 2;
    let width = 0;
    for (const id of col) {
      const s = sizeOf(sizes, id);
      result[id] = { x: Math.round(x), y: Math.round(y) };
      y += s.height + rowGap;
      width = Math.max(width, s.width);
    }
    x += width + columnGap;
  });
  return result;
}

function overlaps(a: Rect, b: Rect, margin: number): boolean {
  return a.x < b.x + b.width + margin && b.x < a.x + a.width + margin && a.y < b.y + b.height + margin && b.y < a.y + a.height + margin;
}

/**
 * The first position (starting at `desired`, then stepping diagonally down-right) where a node of
 * `size` does not overlap any of `occupied` (with a small margin). Falls back to `desired`.
 */
export function findFreePosition(occupied: readonly Rect[], desired: Position, size: Size = DEFAULT_NODE_SIZE, step = 32, maxTries = 80): Position {
  for (let i = 0; i < maxTries; i++) {
    const p = { x: Math.round(desired.x + i * step), y: Math.round(desired.y + i * step) };
    const rect = { ...p, ...size };
    if (!occupied.some((o) => overlaps(rect, o, 8))) return p;
  }
  return { x: Math.round(desired.x), y: Math.round(desired.y) };
}

/**
 * The free spot nearest to `desired` (on a `step` grid around it) that lies fully inside `view` — the
 * visible part of the canvas, in flow coordinates — so a node added from the Library shows up where
 * the artist is looking. Overlays over the canvas (minimap, zoom controls) can be passed as occupied
 * rects. Falls back to `findFreePosition` (a diagonal walk) when the view has no free spot for it or
 * is smaller than the node.
 */
export function findFreePositionInView(occupied: readonly Rect[], desired: Position, view: Rect | null, size: Size = DEFAULT_NODE_SIZE, step = 32): Position {
  if (view && view.width >= size.width && view.height >= size.height) {
    const fits = (p: Position) => p.x >= view.x && p.y >= view.y && p.x + size.width <= view.x + view.width && p.y + size.height <= view.y + view.height;
    const reach = Math.ceil(Math.max(view.width, view.height) / step) + 1;
    let best: Position | null = null;
    let bestDist = Infinity;
    for (let dy = -reach; dy <= reach; dy++)
      for (let dx = -reach; dx <= reach; dx++) {
        const d = Math.hypot(dx, dy);
        if (d >= bestDist) continue;
        const p = { x: desired.x + dx * step, y: desired.y + dy * step };
        if (!fits(p)) continue;
        const rect = { ...p, ...size };
        if (occupied.some((o) => overlaps(rect, o, 8))) continue;
        best = p;
        bestDist = d;
      }
    if (best) return { x: Math.round(best.x), y: Math.round(best.y) };
  }
  return findFreePosition(occupied, desired, size, step);
}

/**
 * The smallest shift (dx, dy) that moves `rect` inside `view` (same coordinate space): 0 on an axis
 * where it already fits; when it is larger than the view, its top / left edge is kept in view.
 */
export function shiftIntoView(rect: Rect, view: Rect): { dx: number; dy: number } {
  const axis = (start: number, size: number, vStart: number, vSize: number): number => {
    if (start < vStart) return vStart - start;
    if (start + size > vStart + vSize) return Math.max(vStart + vSize - (start + size), vStart - start);
    return 0;
  };
  return { dx: axis(rect.x, rect.width, view.x, view.width), dy: axis(rect.y, rect.height, view.y, view.height) };
}

/** A fit-view padding: xyflow's numeric fraction, or per side with units. */
export type FitPadding = number | { top: `${number}%`; right: `${number}%`; bottom: `${number}px`; left: `${number}%` };

/** Space kept free at the bottom of a fitted view while the minimap (120 px + its 15 px margin) is shown. */
export const MINIMAP_RESERVE_PX = 150;

/**
 * Fit-view padding (xyflow `fitView` options). `fraction` is xyflow's numeric padding (0.15 = the view
 * is 15 % larger than the nodes). With the minimap shown, the bottom keeps clear of it (and of the
 * zoom controls in the other corner): on a small canvas a fitted node would otherwise sit under the
 * minimap, and pressing on its ports would drag the minimap — throwing the view far away.
 */
export function fitViewPadding(minimap: boolean, fraction: number): FitPadding {
  if (!minimap) return fraction;
  const side = `${Math.round((1 - 1 / (1 + fraction)) * 5000) / 100}%` as const; // the per-side share of `fraction`
  return { top: side, right: side, bottom: `${MINIMAP_RESERVE_PX}px`, left: side };
}

/** Rects of the doc's nodes (measured size when known, else the default). */
export function nodeRects(doc: GraphDoc, sizes: ReadonlyMap<string, Size>): Rect[] {
  return doc.nodes.map((n) => ({ ...posOf(n.position), ...sizeOf(sizes, n.id) }));
}

/** Snap a position to a grid. */
export function snapPosition(p: Position, grid: number): Position {
  return { x: Math.round(p.x / grid) * grid || 0, y: Math.round(p.y / grid) * grid || 0 };
}

/**
 * Keyboard navigation: the node whose center lies in direction (dx, dy) from `from` (a unit step such
 * as (1, 0) = right), preferring nodes close to that axis. Null when there is none.
 */
export function nearestInDirection(rects: ReadonlyMap<string, Rect>, from: Position, dx: number, dy: number, exclude?: string): string | null {
  let best: string | null = null;
  let bestScore = Infinity;
  for (const [id, r] of rects) {
    if (id === exclude) continue;
    const cx = r.x + r.width / 2 - from.x;
    const cy = r.y + r.height / 2 - from.y;
    const along = cx * dx + cy * dy;
    if (along <= 1) continue; // behind or level
    const across = Math.abs(cx * dy - cy * dx);
    const score = along + across * 2;
    if (score < bestScore) {
      bestScore = score;
      best = id;
    }
  }
  return best;
}

/**
 * The smallest zoom a graph opens at: node titles, port names and actions stay readable (11–12 px text
 * becomes ≈ 7 px at 0.6 — the limit). Below it the first view shows part of the graph instead.
 */
export const READABLE_ZOOM = 0.6;

/** Union of rects (null for none). */
export function boundsOf(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null;
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const r of rects) {
    x1 = Math.min(x1, r.x);
    y1 = Math.min(y1, r.y);
    x2 = Math.max(x2, r.x + r.width);
    y2 = Math.max(y2, r.y + r.height);
  }
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/** Padding around fitted content, in px per side. */
export interface PadPx {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * The viewport of a graph opened for the first time (no saved view): fit it all, at most 1:1 — but
 * never below READABLE_ZOOM. When the graph does not fit at that zoom, the view shows its BEGINNING:
 * the left edge (signal flow runs left → right, so that is where the sources / controls are) and,
 * when it is also too tall, the top; along an axis that fits, it stays centered. F / the minimap show
 * the rest. Returns a finite 1:1 view for degenerate input.
 */
export function firstViewport(bounds: Rect, view: { width: number; height: number }, pad: PadPx, opts: { maxZoom?: number; minZoom?: number } = {}): { x: number; y: number; zoom: number } {
  const maxZoom = opts.maxZoom ?? 1;
  const minZoom = opts.minZoom ?? READABLE_ZOOM;
  const availW = view.width - pad.left - pad.right;
  const availH = view.height - pad.top - pad.bottom;
  const finite = [bounds.x, bounds.y, bounds.width, bounds.height, availW, availH].every(Number.isFinite);
  if (!finite || availW <= 0 || availH <= 0) return { x: 0, y: 0, zoom: 1 };
  const bw = Math.max(bounds.width, 1);
  const bh = Math.max(bounds.height, 1);
  const zoom = Math.max(minZoom, Math.min(maxZoom, availW / bw, availH / bh));
  const axis = (start: number, size: number, avail: number, padStart: number) =>
    size * zoom <= avail + 0.5 ? padStart + (avail - size * zoom) / 2 - start * zoom : padStart - start * zoom;
  return { x: axis(bounds.x, bw, availW, pad.left), y: axis(bounds.y, bh, availH, pad.top), zoom };
}
