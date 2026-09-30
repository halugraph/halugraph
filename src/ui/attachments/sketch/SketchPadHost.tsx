/**
 * Mounts the sketch pad when an `openSketch` UI event arrives (Inspector "Sketch…" / "Edit sketch",
 * the viewer, the `attachments.sketch` command). Mounted once in the app shell. The pad's code is
 * loaded on first use (its own chunk). One pad at a time: a second request while one is open is
 * refused with a hint, so a drawing in progress is never replaced.
 *
 * When the pad closes, the keyboard goes back to the graph's canvas (`handBackKeyboard`) after an
 * attach / save — Ctrl+Z undoes it at once, like Delete in the Inspector — and whenever the focus would
 * otherwise fall to the page (the opener, e.g. an "Edit sketch" menu item, is gone).
 */
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { mayTakeFocus } from '../../editors/nodetype/useFocusOnActivate';
import { graphCanvasOf } from '../../panels/inspector/focus';
import { onUiEvent } from '../../state/events';
import { notify } from '../../state/ui';
import type { SketchPadIo } from './SketchPad';
import type { SketchTarget } from './session';

const SketchPad = lazy(() => import('./SketchPad').then((m) => ({ default: m.SketchPad })));

let seq = 0;

/**
 * After the pad closed: MUI put the focus back on the element that opened it (or on <body> when that
 * element is gone). On the next tick (src/ui/AGENTS.md: move focus after a dialog closes on the next
 * tick) hand the keyboard to `graph`'s canvas when the pad changed the graph (`saved`) or the focus was
 * lost — never out of a dialog / menu that took it meanwhile, and not when that graph has no editor.
 */
export function handBackKeyboard(graph: string, saved: boolean): void {
  setTimeout(() => {
    const active = document.activeElement;
    const lost = !(active instanceof HTMLElement) || active === document.body;
    if (!saved && !lost) return;
    const canvas = graphCanvasOf(graph);
    if (!canvas?.isConnected || !mayTakeFocus(canvas)) return;
    canvas.focus({ preventScroll: true });
  }, 0);
}

/** `io`: the pad's file / image functions (tests); the real ones by default. */
export function SketchPadHost({ io }: { io?: SketchPadIo } = {}) {
  const [request, setRequest] = useState<(SketchTarget & { key: number }) | null>(null);
  const openRef = useRef(request);
  openRef.current = request;

  useEffect(
    () =>
      onUiEvent('openSketch', (t) => {
        const open = openRef.current;
        if (open) {
          const same = open.graph === t.graph && open.nodeId === t.nodeId && (open.name ?? '') === (t.name ?? '');
          if (!same) notify('Finish or close the sketch that is open first.', 'info', { title: 'Sketch' });
          return;
        }
        const next = { graph: t.graph, nodeId: t.nodeId, ...(t.name !== undefined ? { name: t.name } : {}), key: ++seq };
        openRef.current = next;
        setRequest(next);
      }),
    [],
  );

  if (!request) return null;
  const { key, ...target } = request;
  return (
    <Suspense fallback={null}>
      <SketchPad
        key={key}
        target={target}
        {...(io ? { io } : {})}
        onClose={(saved) => {
          setRequest(null);
          handBackKeyboard(target.graph, saved === true);
        }}
      />
    </Suspense>
  );
}
