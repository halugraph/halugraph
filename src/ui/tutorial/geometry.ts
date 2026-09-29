/**
 * Pure layout math for the tutorial overlay: spotlight cutouts around targets and where the popover
 * card goes (next to its target without covering it, inside it when nothing else fits, centered
 * without a target) — always fully inside the viewport.
 */
import type { Placement } from './engine';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

/** Space between the target and the card (px). */
export const CARD_GAP = 14;
/** Minimum distance of the card from the viewport edges (px). */
export const VIEWPORT_MARGIN = 12;
/** Inset of a card placed inside a (huge) target (px). */
const INSIDE_INSET = 16;

/** Where the card ended up: beside the anchor, in a corner inside the largest target, in a corner of the screen, centered. */
export type CardSide = 'right' | 'left' | 'top' | 'bottom' | 'inside' | 'corner' | 'center';

export interface CardPlacement {
  left: number;
  top: number;
  side: CardSide;
}

/** A DOMRect-like value → Rect. */
export function rectFromDom(r: { left: number; top: number; width: number; height: number }): Rect {
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

/** Grow a rect by `pad` on every side, clamped to the viewport. */
export function padRect(r: Rect, pad: number, viewport: Size): Rect {
  const p = Math.max(0, pad);
  const x1 = Math.max(0, r.x - p);
  const y1 = Math.max(0, r.y - p);
  const x2 = Math.min(viewport.width, r.x + r.width + p);
  const y2 = Math.min(viewport.height, r.y + r.height + p);
  return { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) };
}

/** Bounding box of several rects (null for none). */
export function unionRect(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null;
  const x1 = Math.min(...rects.map((r) => r.x));
  const y1 = Math.min(...rects.map((r) => r.y));
  const x2 = Math.max(...rects.map((r) => r.x + r.width));
  const y2 = Math.max(...rects.map((r) => r.y + r.height));
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/** Same rects within `tolerance` px (used to skip re-renders while tracking targets). */
export function sameRects(a: readonly Rect[], b: readonly Rect[], tolerance = 0.5): boolean {
  if (a.length !== b.length) return false;
  return a.every((r, i) => {
    const o = b[i];
    return (
      Math.abs(r.x - o.x) <= tolerance &&
      Math.abs(r.y - o.y) <= tolerance &&
      Math.abs(r.width - o.width) <= tolerance &&
      Math.abs(r.height - o.height) <= tolerance
    );
  });
}

function clamp(v: number, min: number, max: number): number {
  return max < min ? min : Math.min(max, Math.max(min, v));
}

const ORDER: Record<Exclude<Placement, 'center'>, Array<'right' | 'left' | 'top' | 'bottom'>> = {
  auto: ['right', 'left', 'bottom', 'top'],
  right: ['right', 'left', 'bottom', 'top'],
  left: ['left', 'right', 'bottom', 'top'],
  bottom: ['bottom', 'top', 'right', 'left'],
  top: ['top', 'bottom', 'right', 'left'],
};

/** True when two rects overlap (touching edges do not count). */
export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** The overlap of two rects, or null when they do not overlap (touching edges do not count). */
export function intersectRect(a: Rect, b: Rect): Rect | null {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  return x2 > x1 && y2 > y1 ? { x: x1, y: y1, width: x2 - x1, height: y2 - y1 } : null;
}

function area(r: Rect): number {
  return r.width * r.height;
}

/** How much of `rects` `a` covers, as the sum of the covered fractions (0 = nothing, 1 per rect fully covered). */
function coveredFraction(a: Rect, rects: readonly Rect[]): number {
  let sum = 0;
  for (const r of rects) {
    const o = intersectRect(a, r);
    if (o) sum += area(o) / area(r);
  }
  return sum;
}

export interface PlaceOptions {
  /** Space between the anchor and the card (default CARD_GAP). */
  gap?: number;
  /** The step's other spotlighted targets: never covered when a side fits. */
  avoid?: readonly Rect[];
  /**
   * Things inside the targets the user works on (the canvas nodes to wire): never covered when a side
   * fits, and covered as little as possible otherwise.
   */
  keepClear?: readonly Rect[];
  /**
   * Where the card is now (same step): kept while it is still a free spot beside the targets, or —
   * for a corner — while no corner is better, so the card does not jump around while the user drags
   * nodes or types.
   */
  keep?: CardPlacement | null;
}

/**
 * Covering a fraction of a keep-clear rect (a node to wire) costs this much more than covering the
 * same fraction of a target: a sliver of a node's edge hides its ports, a strip of the canvas hides
 * nothing.
 */
const KEEP_CLEAR_WEIGHT = 3;

/**
 * Position of the card (fixed coordinates of its top-left corner). Tries the preferred side of the
 * anchor (centered on it, then slid to its start / end), then the other sides, then the sides of the `avoid` rects (the step's other targets); a
 * side "fits" when the card stays VIEWPORT_MARGIN away from the edges and covers neither the anchor,
 * any `avoid` rect nor any `keepClear` rect. When nothing fits (a target filling most of the screen,
 * like the graph canvas), the card goes into the corner — of the screen, or inside the largest
 * target — that covers the smallest share of the `keepClear` rects (weighted) and of the targets;
 * among equally good corners the one nearest to the anchor wins (then the order bottom-right,
 * bottom-left, top-right, top-left; inside the largest target first). `keep` (the current spot) wins
 * while it is still as good.
 */
export function placeCard(anchor: Rect | null, card: Size, viewport: Size, preferred: Placement = 'auto', opts: PlaceOptions = {}): CardPlacement {
  const gap = opts.gap ?? CARD_GAP;
  const avoid = opts.avoid ?? [];
  const keepClear = opts.keepClear ?? [];
  const m = VIEWPORT_MARGIN;
  const maxLeft = viewport.width - card.width - m;
  const maxTop = viewport.height - card.height - m;
  if (!anchor || preferred === 'center') {
    return {
      left: clamp((viewport.width - card.width) / 2, m, maxLeft),
      // a little above the middle reads better than dead center
      top: clamp((viewport.height - card.height) * 0.42, m, maxTop),
      side: 'center',
    };
  }
  const holes = [anchor, ...avoid];
  const blocked = [...holes, ...keepClear];
  const free = (left: number, top: number) => {
    const r = { x: left, y: top, width: card.width, height: card.height };
    return (
      left >= m &&
      top >= m &&
      left + card.width + m <= viewport.width &&
      top + card.height + m <= viewport.height &&
      !blocked.some((h) => intersects(r, h))
    );
  };
  const keep = opts.keep;
  /** The card at `k` still sits on that side of `ref`, `gap` away, and alongside it. */
  const beside = (k: CardPlacement, ref: Rect) => {
    const near = (a: number, b: number) => Math.abs(a - b) < 1;
    const alongY = k.top < ref.y + ref.height && k.top + card.height > ref.y;
    const alongX = k.left < ref.x + ref.width && k.left + card.width > ref.x;
    if (k.side === 'right') return alongY && near(k.left, ref.x + ref.width + gap);
    if (k.side === 'left') return alongY && near(k.left + card.width, ref.x - gap);
    if (k.side === 'bottom') return alongX && near(k.top, ref.y + ref.height + gap);
    if (k.side === 'top') return alongX && near(k.top + card.height, ref.y - gap);
    return false;
  };
  if (keep && free(keep.left, keep.top) && holes.some((ref) => beside(keep, ref))) return keep;
  for (const ref of holes) {
    // centered on the target first, then slid to its start / end (to get past a node)
    const tops = [ref.y + ref.height / 2 - card.height / 2, ref.y, ref.y + ref.height - card.height].map((t) => clamp(t, m, maxTop));
    const lefts = [ref.x + ref.width / 2 - card.width / 2, ref.x, ref.x + ref.width - card.width].map((l) => clamp(l, m, maxLeft));
    for (const side of ORDER[preferred]) {
      const spots: Array<[number, number]> =
        side === 'right'
          ? tops.map((t) => [ref.x + ref.width + gap, t])
          : side === 'left'
            ? tops.map((t) => [ref.x - gap - card.width, t])
            : side === 'bottom'
              ? lefts.map((l) => [l, ref.y + ref.height + gap])
              : lefts.map((l) => [l, ref.y - gap - card.height]);
      for (const [left, top] of spots) if (free(left, top)) return { left, top, side };
    }
  }
  const host = holes.reduce((a, b) => (area(b) > area(a) ? b : a));
  const corners = (r: Rect, inset: number, side: CardSide): CardPlacement[] =>
    [
      [r.x + r.width - card.width - inset, r.y + r.height - card.height - inset],
      [r.x + inset, r.y + r.height - card.height - inset],
      [r.x + r.width - card.width - inset, r.y + inset],
      [r.x + inset, r.y + inset],
    ].map(([left, top]) => ({ left: clamp(left, m, maxLeft), top: clamp(top, m, maxTop), side }));
  const screen = { x: 0, y: 0, width: viewport.width, height: viewport.height };
  const candidates = [...corners(host, INSIDE_INSET, 'inside'), ...corners(screen, m, 'corner')];
  const ax = anchor.x + anchor.width / 2;
  const ay = anchor.y + anchor.height / 2;
  const costOf = (c: CardPlacement) => {
    const r = { x: c.left, y: c.top, width: card.width, height: card.height };
    return KEEP_CLEAR_WEIGHT * coveredFraction(r, keepClear) + coveredFraction(r, holes);
  };
  let best = candidates[0];
  let bestCost = Infinity;
  let bestDistance = Infinity;
  for (const c of candidates) {
    const cost = costOf(c);
    const distance = Math.hypot(c.left + card.width / 2 - ax, c.top + card.height / 2 - ay);
    if (cost < bestCost || (cost === bestCost && distance < bestDistance)) {
      best = c;
      bestCost = cost;
      bestDistance = distance;
    }
  }
  if (keep && (keep.side === 'inside' || keep.side === 'corner')) {
    const same = candidates.find((c) => c.left === keep.left && c.top === keep.top);
    if (same && costOf(same) <= bestCost + 1e-9) return same;
  }
  return best;
}
