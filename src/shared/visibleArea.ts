/**
 * *(mobile first, spec §13.6)* The on-screen keyboard, for the dashboard and the editor. Android's Chrome makes the page
 * smaller for it (`interactive-widget`, {@link reachEdges}); Safari on iOS lays it over the page, so the visible part comes from
 * `visualViewport` as two CSS variables on the root element: `--hlg-vh` (its height) and `--hlg-top` (how far the page is
 * pushed up). Only a device whose main pointer is a finger has such a keyboard: on a computer a window that gets shorter is just
 * that. Pure: the caller hands in its window.
 */

/** The visible height must shrink by more than this (px): an address bar that comes back is less. */
export const KEYBOARD_MIN = 120;

const NO_TEXT = /^(?:button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/;

/** Whether this element brings up a keyboard. */
export function takesText(el: object | null): boolean {
  if (!el) return false;
  const { tagName, type, readOnly, isContentEditable } = el as { tagName?: string; type?: string; readOnly?: boolean; isContentEditable?: boolean };
  if (tagName === 'TEXTAREA') return !readOnly;
  if (tagName === 'INPUT') return !readOnly && !NO_TEXT.test(type ?? '');
  return isContentEditable === true;
}

interface Listens {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface AreaWindow {
  matchMedia?: (query: string) => { matches: boolean };
  visualViewport?: (Listens & { readonly height: number; readonly width: number; readonly offsetTop: number; readonly scale: number }) | null;
  document: Listens & { readonly activeElement: object | null; documentElement: { style: { setProperty(name: string, value: string): void; removeProperty(name: string): unknown } } };
  requestAnimationFrame(run: () => void): number;
  cancelAnimationFrame(id: number): void;
}

const EDGES = 'viewport-fit=cover, interactive-widget=resizes-content';

interface ViewportDocument {
  querySelector(selector: string): { getAttribute(name: string): string | null; setAttribute(name: string, value: string): void } | null;
}

/**
 * The page reaches under a notch and makes room for the keyboard. Only for a page that keeps the safe-area insets free, so only
 * while the phone form is on: call the returned function when it goes.
 */
export function reachEdges(doc: ViewportDocument): () => void {
  const meta = doc.querySelector('meta[name="viewport"]');
  const content = () => meta?.getAttribute('content') ?? '';
  meta?.setAttribute('content', `${content()}, ${EDGES}`);
  // only its own part: `pageZoom.ts` adds to the tag too
  return () => meta?.setAttribute('content', content().replace(`, ${EDGES}`, ''));
}

/** Keep the two variables and call `onKeyboard` at the start and whenever the keyboard opens or closes. Returns "stop". */
export function watchVisibleArea(win: AreaWindow, onKeyboard: (open: boolean) => void): () => void {
  const vv = win.visualViewport;
  if (!vv) return () => {};
  const doc = win.document;
  const style = doc.documentElement.style;
  let frame = 0;
  let width = 0;
  /** The largest visible height by width: held upright and sideways, a phone has one each. */
  const tallest = new Map<number, number>();
  /** Turned while the keyboard was open, to a width whose full height is not known: the least height seen since. */
  let turned: number | null = null;
  let open: boolean | null = null;
  const measure = () => {
    frame = 0;
    if (vv.scale > 1.01) return; // zoomed in: the visible part is small without any keyboard
    if (vv.width !== width) {
      turned = open && !tallest.has(vv.width) ? vv.height : null;
      width = vv.width;
    }
    const full = Math.max(tallest.get(width) ?? 0, vv.height);
    tallest.set(width, full);
    style.setProperty('--hlg-vh', `${vv.height}px`);
    style.setProperty('--hlg-top', `${vv.offsetTop}px`);
    const typing = takesText(doc.activeElement) && (win.matchMedia?.('(pointer: coarse)').matches ?? true);
    if (turned !== null) turned = typing && vv.height - turned <= KEYBOARD_MIN ? Math.min(turned, vv.height) : null;
    const now = typing && (turned !== null || full - vv.height > KEYBOARD_MIN);
    if (now !== open) onKeyboard((open = now));
  };
  const later = () => {
    frame ||= win.requestAnimationFrame(measure);
  };
  measure();
  const heard: [Listens, string][] = [
    [vv, 'resize'],
    [vv, 'scroll'],
    [doc, 'focusin'],
    [doc, 'focusout'],
  ];
  for (const [target, type] of heard) target.addEventListener(type, later);
  return () => {
    win.cancelAnimationFrame(frame);
    for (const [target, type] of heard) target.removeEventListener(type, later);
    style.removeProperty('--hlg-vh');
    style.removeProperty('--hlg-top');
  };
}
