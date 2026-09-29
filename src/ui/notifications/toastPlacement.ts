/**
 * Where the toast stack goes: bottom-right (VS Code-like) unless something that must stay visible
 * sits there. Two kinds of obstacles:
 *  - hard: the tutorial card and its spotlight publish their rects (`useUi.toastAvoid`);
 *  - soft: buttons that must stay clickable while toasts are up (the Compiles panel's row actions),
 *    marked in the DOM with `data-toast-avoid` (toastAvoidDom.ts).
 * The first corner free of both wins (bottom-right, bottom-left, top-right, top-left); else the one
 * covering the least hard area, then the least soft area (a tutorial card matters more than buttons).
 */
import type { Rect } from '../tutorial/geometry';

export type ToastCorner = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';

const CORNERS: readonly ToastCorner[] = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];

/** Distance of the stack from the viewport edges: above the status bar, below the menu bar. */
export const TOAST_MARGIN = { side: 16, bottom: 34, top: 44 } as const;

/** The stack's rect in `corner`. */
export function stackRect(corner: ToastCorner, size: { width: number; height: number }, viewport: { width: number; height: number }): Rect {
  const x = corner.endsWith('right') ? viewport.width - TOAST_MARGIN.side - size.width : TOAST_MARGIN.side;
  const y = corner.startsWith('bottom') ? viewport.height - TOAST_MARGIN.bottom - size.height : TOAST_MARGIN.top;
  return { x, y, width: size.width, height: size.height };
}

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** The corner for a stack of `size` that covers none of `avoid` / `soft` (or the least of them, `avoid` first). */
export function toastCorner(
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  avoid: readonly Rect[],
  soft: readonly Rect[] = [],
): ToastCorner {
  let best: ToastCorner = CORNERS[0];
  let bestHard = Infinity;
  let bestSoft = Infinity;
  for (const corner of CORNERS) {
    const r = stackRect(corner, size, viewport);
    const hard = avoid.reduce((sum, a) => sum + overlap(r, a), 0);
    const light = soft.reduce((sum, a) => sum + overlap(r, a), 0);
    if (hard === 0 && light === 0) return corner;
    if (hard < bestHard || (hard === bestHard && light < bestSoft)) {
      best = corner;
      bestHard = hard;
      bestSoft = light;
    }
  }
  return best;
}
