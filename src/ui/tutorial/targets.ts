/**
 * DOM lookups for tutorial spotlight targets: `data-tour` hooks (spec §7.1), nodes inside a graph
 * editor, the Inspector's action field. Everything returns null / [] when the element is not in the
 * DOM (panel closed, tab hidden) — the overlay then centers its card.
 */
import type { TargetContext, TargetSpec } from './engine';
import { intersectRect, rectFromDom, type Rect } from './geometry';

/** xyflow's node wrapper (edges and handles carry `data-id` too, so the class tells nodes apart). */
const NODE_SELECTOR = '.react-flow__node';

/** Escape a value for a double-quoted CSS attribute selector. */
export function cssAttrValue(value: string): string {
  return value.replace(/["\\]/g, '\\$&').replace(/[\n\r\f]/g, ' ');
}

/** The element with `data-tour="<id>"`, or null. */
export function byTour(doc: ParentNode, id: string): Element | null {
  return doc.querySelector(`[data-tour="${cssAttrValue(id)}"]`);
}

/** The root of the graph editor of `graph`. */
export function graphEditor(doc: ParentNode, graph: string): Element | null {
  return byTour(doc, `graph:${graph}`);
}

/** The canvas element of node `nodeId` inside the graph editor of `graph` (xyflow sets `data-id`). */
export function graphNodeElement(doc: ParentNode, graph: string, nodeId: string): Element | null {
  const editor = graphEditor(doc, graph);
  return editor?.querySelector(`${NODE_SELECTOR}[data-id="${cssAttrValue(nodeId)}"]`) ?? null;
}

/** Every node element on the canvas of `graph` (empty when its editor is not in the DOM). */
export function canvasNodes(doc: ParentNode, graph: string): Element[] {
  const editor = graphEditor(doc, graph);
  return editor ? [...editor.querySelectorAll(NODE_SELECTOR)] : [];
}

/**
 * The Library row of node type `type` (rows carry `data-item="e:<section>:<type>"`): the first one
 * that is visible (Recent, its category or a search result), else the first one (not ringed then),
 * else null.
 */
export function libraryItem(doc: ParentNode, type: string): Element | null {
  const library = byTour(doc, 'library');
  if (!library) return null;
  const rows = [...library.querySelectorAll(`[data-item^="e:"][data-item$=":${cssAttrValue(type)}"]`)].filter(
    (el) => el.getAttribute('data-item')?.endsWith(`:${type}`) === true,
  );
  const cache = new Map<Element, Rect | null>();
  return rows.find((el) => visibleRect(el, cache) !== null) ?? rows[0] ?? null;
}

/** The Inspector's action field (`data-tour="inspector-action"`), else the Inspector panel. */
export function inspectorAction(doc: ParentNode): Element | null {
  return byTour(doc, 'inspector-action') ?? byTour(doc, 'inspector');
}

function isElementList(v: Element | readonly Element[]): v is readonly Element[] {
  return Array.isArray(v);
}

function callTarget(fn: (ctx: TargetContext) => Element | readonly Element[] | null, ctx: TargetContext): Array<Element | null> {
  let res: Element | readonly Element[] | null;
  try {
    res = fn(ctx);
  } catch {
    return [];
  }
  if (res === null) return [];
  return isElementList(res) ? [...res] : [res];
}

/** Resolve a step target to elements (missing ones dropped, duplicates removed, order kept). */
export function resolveTargets(spec: TargetSpec | undefined, ctx: TargetContext): Element[] {
  if (!spec) return [];
  let found: Array<Element | null>;
  if (typeof spec === 'string') found = [byTour(ctx.doc, spec)];
  else if (typeof spec === 'function') found = callTarget(spec, ctx);
  else found = spec.map((id) => byTour(ctx.doc, id));
  const out: Element[] = [];
  for (const el of found) if (el && !out.includes(el)) out.push(el);
  return out;
}

function clips(el: Element): boolean {
  const cs = getComputedStyle(el);
  return [cs.overflow, cs.overflowX, cs.overflowY].some((v) => !!v && v.split(' ').some((part) => part !== 'visible'));
}

/**
 * The part of `el` the user can see: its rect clipped by every scrolling / overflow-hidden ancestor
 * (a node panned half out of the canvas, a field scrolled half out of the Inspector). Null when
 * nothing is visible. `cache` holds the ancestors' clip rects for one measuring pass.
 */
export function visibleRect(el: Element, cache: Map<Element, Rect | null> = new Map()): Rect | null {
  let r: Rect | null = rectFromDom(el.getBoundingClientRect());
  const stop = el.ownerDocument.body;
  for (let a = el.parentElement; a && r && a !== stop; a = a.parentElement) {
    let clip = cache.get(a);
    if (clip === undefined) {
      clip = clips(a) ? rectFromDom(a.getBoundingClientRect()) : null;
      cache.set(a, clip);
    }
    if (clip) r = intersectRect(r, clip);
  }
  return r && r.width > 0 && r.height > 0 ? r : null;
}

/** Margin kept between a revealed element and the edge of its scroll container (px). */
const REVEAL_MARGIN = 8;

function scrollParent(el: Element): HTMLElement | null {
  const stop = el.ownerDocument.body;
  for (let a = el.parentElement; a && a !== stop; a = a.parentElement) {
    const cs = getComputedStyle(a);
    if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && a.scrollHeight > a.clientHeight) return a;
  }
  return null;
}

/**
 * Scroll the nearest vertical scroll container (e.g. the Inspector) just enough to show `el`, keeping
 * its top edge visible when it is taller than the container. Only that container's `scrollTop`
 * changes — unlike `scrollIntoView`, which also scrolls overflow-hidden layout boxes (dockview, the
 * canvas). True when it scrolled.
 */
export function revealInScroller(el: Element): boolean {
  const scroller = scrollParent(el);
  if (!scroller) return false;
  const box = el.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  let delta = 0;
  if (box.bottom > view.bottom) delta = box.bottom - view.bottom + REVEAL_MARGIN;
  if (box.top - delta < view.top) delta = box.top - view.top - REVEAL_MARGIN;
  if (delta === 0) return false;
  scroller.scrollTop += delta;
  return true;
}
