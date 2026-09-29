/**
 * Soft toast obstacles marked in the DOM: controls that must stay clickable while toasts are up (the
 * Compiles panel's row actions). Spread `toastAvoidProps` on the element; the toast stack measures every
 * marked element while it is shown and prefers a corner that covers none of them (toastPlacement.ts).
 *
 * Only what is really on screen counts: each rect is clipped by its scrolling / clipping ancestors
 * (rows scrolled out of a list do not count) and by the viewport; hidden elements (inactive tabs) have
 * no size and are skipped.
 */
import type { Rect } from '../tutorial/geometry';

export const TOAST_AVOID_ATTR = 'data-toast-avoid';

/** Spread on an element toasts should keep clear of. */
export const toastAvoidProps: Readonly<Record<typeof TOAST_AVOID_ATTR, string>> = { [TOAST_AVOID_ATTR]: '' };

function intersect(a: Rect, b: Rect): Rect | null {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  return x2 > x1 && y2 > y1 ? { x: x1, y: y1, width: x2 - x1, height: y2 - y1 } : null;
}

function domRect(el: Element): Rect {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

function clips(el: Element): boolean {
  const cs = getComputedStyle(el);
  const visible = (v: string) => v === '' || v === 'visible';
  return !visible(cs.overflowX) || !visible(cs.overflowY) || !visible(cs.overflow);
}

/** Visible rects of every marked element in `root`, clipped to their clipping ancestors and the viewport. */
export function collectToastAvoidRects(root: ParentNode = document, viewport: { width: number; height: number } = { width: window.innerWidth, height: window.innerHeight }): Rect[] {
  const marked = root.querySelectorAll(`[${TOAST_AVOID_ATTR}]`);
  if (marked.length === 0) return [];
  const screen: Rect = { x: 0, y: 0, width: viewport.width, height: viewport.height };
  // visible area of an element's content (null = nothing visible); memoized: rows share their ancestors
  const areas = new Map<Element, Rect | null>();
  const areaOf = (el: Element | null): Rect | null => {
    if (!el || el === document.documentElement || el === document.body) return screen;
    const known = areas.get(el);
    if (known !== undefined) return known;
    const outer = areaOf(el.parentElement);
    const area = outer && clips(el) ? intersect(outer, domRect(el)) : outer;
    areas.set(el, area);
    return area;
  };
  const out: Rect[] = [];
  for (const el of marked) {
    const r = domRect(el);
    if (r.width <= 0 || r.height <= 0) continue;
    const area = areaOf(el.parentElement);
    const visible = area && intersect(area, r);
    if (visible) out.push(visible);
  }
  return out;
}
