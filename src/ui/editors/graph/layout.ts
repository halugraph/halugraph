/**
 * Canvas layout helpers:
 * - `tidyLayout`, `layerDepths`: re-exported from `src/shared/graphLayout.ts`, which the agent's graph edits use too.
 * - `findFreePosition`: a spot near a desired position that does not overlap existing nodes.
 * - `findFreePositionInView`: the nearest such spot that is also fully inside the visible canvas.
 * - `shiftIntoView`: how far to pan so a rect is fully visible.
 * - `fitViewPadding`: fit-view padding that keeps the nodes clear of the minimap.
 */
import type { GraphDoc, Position } from '../../../shared';
import { DEFAULT_NODE_SIZE, posOf, sizeOf, type Rect } from '../../../shared/graphLayout';
import type { Size } from './convert';

export { DEFAULT_NODE_SIZE, layerDepths, tidyLayout, type Rect, type TidyOptions } from '../../../shared/graphLayout';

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

/**
 * *(graphs by default)* The viewport that brings `rects` (flow coordinates) on screen at the same zoom: all of them, or the
 * first one where they do not fit. null: they are where they can stay, that is one of them is visible, or with `whole` all
 * of them are, completely.
 */
export function viewportShowing(rects: readonly Rect[], view: { width: number; height: number }, vp: { x: number; y: number; zoom: number }, { whole = false, pad = 40 }: { whole?: boolean; pad?: number } = {}): { x: number; y: number; zoom: number } | null {
  // the part of [start, start + size] on screen, along one axis
  const inside = (start: number, size: number, offset: number, length: number) => {
    const from = start * vp.zoom + offset;
    const to = from + size * vp.zoom;
    return whole ? from >= 0 && to <= length : to > 0 && from < length;
  };
  const visible = (r: Rect) => inside(r.x, r.width, vp.x, view.width) && inside(r.y, r.height, vp.y, view.height);
  const all = boundsOf(rects);
  if (!all || (whole ? visible(all) : rects.some(visible))) return null;
  const fits = all.width * vp.zoom <= view.width - 2 * pad && all.height * vp.zoom <= view.height - 2 * pad;
  const { x, y, width, height } = fits ? all : rects[0];
  return { x: view.width / 2 - (x + width / 2) * vp.zoom, y: view.height / 2 - (y + height / 2) * vp.zoom, zoom: vp.zoom };
}
