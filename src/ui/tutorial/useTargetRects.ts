/**
 * Track where a tutorial step's targets (and the things its card must keep clear) are on screen —
 * only their visible part, clipped by scrolling / overflow-hidden ancestors, so a node panned half out
 * of the canvas is not ringed over the neighbouring panel. Re-measures (requestAnimationFrame-throttled,
 * only re-rendering when a rect really moved) on: target resize (ResizeObserver), DOM changes
 * (panels opening, tabs switching, nodes moving — MutationObserver), window resize / scroll, pointer
 * and wheel gestures (canvas pan/zoom), dockview layout changes, store changes (targets that depend
 * on the selection) and a slow interval as a safety net.
 */
import { useLayoutEffect, useState } from 'react';
import { useStore } from '../state/store';
import { getDockApi } from '../state/workbench';
import type { TutorialStep } from './engine';
import { sameRects, type Rect, type Size } from './geometry';
import { resolveTargets, revealInScroller, visibleRect } from './targets';

export interface TargetLayout {
  /** Visible targets, in step order (zero-sized / hidden / scrolled-away ones are dropped). */
  rects: Rect[];
  /** Visible parts of what the card must not cover (step.keepClear). */
  keepClear: Rect[];
  viewport: Size;
}

const EMPTY: Rect[] = [];

/** Fallback re-measure period (ms). */
export const TRACK_INTERVAL_MS = 1000;

function viewportSize(): Size {
  return { width: window.innerWidth, height: window.innerHeight };
}

type FrameHandle = { cancel(): void };

function requestFrame(cb: () => void): FrameHandle {
  if (typeof window.requestAnimationFrame === 'function') {
    const id = window.requestAnimationFrame(cb);
    return { cancel: () => window.cancelAnimationFrame(id) };
  }
  const id = window.setTimeout(cb, 16);
  return { cancel: () => window.clearTimeout(id) };
}

/** Measure `step`'s targets now. */
export function measureTargets(step: TutorialStep, graph: string): Element[] {
  return resolveTargets(step.target, { graph, state: useStore.getState(), doc: document });
}

function visibleRects(els: readonly Element[], cache: Map<Element, Rect | null>): Rect[] {
  const out: Rect[] = [];
  for (const el of els) {
    const r = visibleRect(el, cache);
    if (r) out.push(r);
  }
  return out;
}

/** Rects of `step`'s visible targets and the viewport size, kept up to date while the step is shown. */
export function useTargetRects(step: TutorialStep | null, graph: string): TargetLayout {
  const [layout, setLayout] = useState<TargetLayout>(() => ({ rects: EMPTY, keepClear: EMPTY, viewport: viewportSize() }));

  useLayoutEffect(() => {
    if (!step) return;
    let frame: FrameHandle | null = null;
    let disposed = false;
    let observed: Element[] = [];
    const revealed = new Set<Element>();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => schedule()) : null;

    function measure() {
      frame = null;
      if (disposed || !step) return;
      const els = measureTargets(step, graph);
      if (ro) {
        for (const el of observed) if (!els.includes(el)) ro.unobserve(el);
        for (const el of els) if (!observed.includes(el)) ro.observe(el);
      }
      observed = els;
      // show a field / row cut off by its panel's scrolling, once per element (the user may scroll
      // away again), never inside the canvas: xyflow owns its viewport
      const toReveal = step.revealTarget ? els[0] : step.reveal ? resolveTargets(step.reveal, { graph, state: useStore.getState(), doc: document })[0] : undefined;
      if (toReveal && !revealed.has(toReveal)) {
        revealed.add(toReveal);
        if (!toReveal.closest('[data-tour^="graph:"]')) revealInScroller(toReveal);
      }
      const cache = new Map<Element, Rect | null>();
      const rects = visibleRects(els, cache);
      const clearEls = resolveTargets(step.keepClear, { graph, state: useStore.getState(), doc: document }).filter((el) => !els.includes(el));
      const keepClear = clearEls.length > 0 ? visibleRects(clearEls, cache) : EMPTY;
      const viewport = viewportSize();
      setLayout((prev) =>
        sameRects(prev.rects, rects) &&
        sameRects(prev.keepClear, keepClear) &&
        prev.viewport.width === viewport.width &&
        prev.viewport.height === viewport.height
          ? prev
          : { rects, keepClear, viewport },
      );
    }

    function schedule() {
      if (!frame && !disposed) frame = requestFrame(measure);
    }

    measure();
    const windowEvents = ['resize', 'scroll', 'pointerup', 'wheel', 'keyup', 'transitionend'] as const;
    for (const type of windowEvents) window.addEventListener(type, schedule, { capture: true, passive: true });
    const mo = typeof MutationObserver === 'function' ? new MutationObserver(schedule) : null;
    mo?.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'data-tour'] });
    const offStore = useStore.subscribe(schedule);
    const dockSub = getDockApi()?.onDidLayoutChange(schedule);
    const interval = window.setInterval(schedule, TRACK_INTERVAL_MS);

    return () => {
      disposed = true;
      frame?.cancel();
      for (const type of windowEvents) window.removeEventListener(type, schedule, { capture: true });
      mo?.disconnect();
      ro?.disconnect();
      offStore();
      dockSub?.dispose();
      window.clearInterval(interval);
    };
  }, [step, graph]);

  return step ? layout : { rects: EMPTY, keepClear: EMPTY, viewport: layout.viewport };
}
