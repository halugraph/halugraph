/**
 * Bulk rewire gesture on the canvas (spec §7.3): Shift+left-drag or right-drag starting ON a port
 * carries all its wires (ghost wires follow the pointer) and drops them on another port of the same
 * side. Pointer handling is our own — the press is captured before xyflow (so it neither starts a
 * connection nor pans), the target is found with `document.elementsFromPoint` + the handles'
 * `data-nodeid` / `data-handleid`. The decisions are made by the pure state machine in bulkRewire.ts.
 */
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import type { StoreApi } from 'zustand/vanilla';
import type { PortRef, Side } from '../../../shared';
import { bulkMoveWires, docOf, dropOnPlus, peersOf } from './actions';
import { IDLE, bulkRewireStep, isBulkActive, isBulkDragging, type BulkState, type Point } from './bulkRewire';
import type { EditorUiState } from './editorContext';
import { handleId, plusRefFromHandle, portRefFromHandle } from './handles';

export interface GhostState {
  /** Peer handle centers, relative to the canvas root. */
  peers: Point[];
  pointer: Point;
  side: Side;
  valid: boolean;
}

/** Escape a value for a double-quoted CSS attribute selector. */
export function attrValue(value: string): string {
  return value.replace(/["\\]/g, '\\$&').replace(/\n/g, '\\a ');
}

/** Center of a port's handle, relative to the canvas root (null when it is not rendered). */
export function portCenter(root: HTMLElement, port: PortRef): Point | null {
  const el = root.querySelector(`.react-flow__handle[data-nodeid="${attrValue(port.node)}"][data-handleid="${handleId(port.side, port.index)}"]`);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const rr = root.getBoundingClientRect();
  return { x: r.left + r.width / 2 - rr.left, y: r.top + r.height / 2 - rr.top };
}

export interface BulkRewireOptions {
  graph: string;
  rootRef: RefObject<HTMLElement | null>;
  ui: StoreApi<EditorUiState>;
  /** Right-click on a port without travel. */
  onPortMenu(port: PortRef, point: Point): void;
  /** Wires were moved. */
  onMoved(count: number, to: PortRef): void;
  /** A right button was released (so the contextmenu that may follow is not a keyboard one). */
  onRightUp(): void;
}

export interface BulkRewire {
  /** Offer a pointerdown on a handle; true when the gesture captured it (caller stops propagation). */
  begin(e: ReactPointerEvent, handle: Element): boolean;
  /** Esc: cancel an active gesture; true when one was active. */
  cancel(): boolean;
  isActive(): boolean;
  ghost: GhostState | null;
}

/**
 * Swallow the `click` the browser fires right after a released left-button press (same task as the
 * pointerup): a Shift+left gesture on a port is ours, and xyflow's node click would otherwise treat it
 * as Shift+click = add the node to the selection. The trap removes itself after that one click, or on
 * the next task when no click follows (the release was outside the node).
 */
export function swallowNextClick(): void {
  const stop = (e: MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    remove();
  };
  const remove = () => window.removeEventListener('click', stop, true);
  window.addEventListener('click', stop, true);
  setTimeout(remove, 0);
}

/** Call `then` once on the next release of `button` (a cancelled pointer or a lost window focus ends the wait). */
function awaitRelease(button: number, then: () => void): void {
  const onUp = (e: PointerEvent) => {
    if (e.button !== button) return;
    stop();
    then();
  };
  const stop = () => {
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', stop, true);
    window.removeEventListener('blur', stop);
  };
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', stop, true);
  window.addEventListener('blur', stop);
}

/** The bulk rewire gesture of one canvas. */
export function useBulkRewire({ graph, rootRef, ui, onPortMenu, onMoved, onRightUp }: BulkRewireOptions): BulkRewire {
  const state = useRef<BulkState>(IDLE);
  const peers = useRef<PortRef[]>([]);
  const cleanupRef = useRef<(() => void) | null>(null);
  const [ghost, setGhost] = useState<GhostState | null>(null);
  const callbacks = useRef({ onPortMenu, onMoved, onRightUp });
  callbacks.current = { onPortMenu, onMoved, onRightUp };

  useEffect(() => () => cleanupRef.current?.(), []);

  const handleAt = useCallback(
    (p: Point): { port: PortRef; el: Element } | null => {
      const root = rootRef.current;
      if (!root || typeof document.elementsFromPoint !== 'function') return null;
      for (const el of document.elementsFromPoint(p.x, p.y)) {
        if (!el.classList.contains('react-flow__handle') || !root.contains(el)) continue;
        // a `+` handle is a target too: the wires move onto a new port there (spec §7.3)
        const port = portRefFromHandle(el.getAttribute('data-nodeid'), el.getAttribute('data-handleid')) ?? plusRefFromHandle(el.getAttribute('data-nodeid'), el.getAttribute('data-handleid'));
        if (port) return { port, el };
      }
      return null;
    },
    [rootRef],
  );

  const handleCenter = useCallback((port: PortRef): Point | null => (rootRef.current ? portCenter(rootRef.current, port) : null), [rootRef]);

  const listen = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    let hoverEl: Element | null = null;
    const setHover = (el: Element | null) => {
      if (hoverEl === el) return;
      hoverEl?.classList.remove('hlg-bulk-hover');
      hoverEl = el;
      hoverEl?.classList.add('hlg-bulk-hover');
    };
    const show = (s: BulkState) => {
      if (!isBulkDragging(s)) return;
      const rr = root.getBoundingClientRect();
      const points = peers.current.map(handleCenter).filter((p): p is Point => p !== null);
      setGhost({ peers: points, pointer: { x: s.pointer.x - rr.left, y: s.pointer.y - rr.top }, side: s.port.side, valid: s.target !== null && s.wires > 0 });
      if (!root.classList.contains('hlg-bulk-active')) {
        root.classList.add('hlg-bulk-active', `hlg-bulk-${s.port.side}`);
        ui.setState({ pickedUp: s.port });
      }
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('blur', onCancel);
      setHover(null);
      root.classList.remove('hlg-bulk-active', 'hlg-bulk-input', 'hlg-bulk-output');
      setGhost(null);
      ui.setState({ pickedUp: null });
      cleanupRef.current = null;
    };
    function onMove(ev: PointerEvent) {
      const hit = handleAt({ x: ev.clientX, y: ev.clientY });
      const r = bulkRewireStep(state.current, { type: 'move', point: { x: ev.clientX, y: ev.clientY }, target: hit?.port ?? null });
      state.current = r.state;
      setHover(isBulkDragging(r.state) && r.state.target ? (hit?.el ?? null) : null);
      show(r.state);
      if (isBulkActive(r.state)) ev.preventDefault();
    }
    function onUp(ev: PointerEvent) {
      const hit = handleAt({ x: ev.clientX, y: ev.clientY });
      const r = bulkRewireStep(state.current, { type: 'up', point: { x: ev.clientX, y: ev.clientY }, target: hit?.port ?? null });
      state.current = r.state;
      if (ev.button === 2) callbacks.current.onRightUp();
      if (ev.button === 0) swallowNextClick();
      cleanup();
      if (r.effect.type === 'move') {
        const { from, to } = r.effect;
        if ('plus' in to) {
          const made = dropOnPlus(graph, ui, to.node, to.side, { kind: 'move', from });
          if (made) callbacks.current.onMoved(peers.current.length, made);
        } else if (bulkMoveWires(graph, from, to)) callbacks.current.onMoved(peers.current.length, to);
      } else if (r.effect.type === 'portMenu') {
        callbacks.current.onPortMenu(r.effect.port, r.effect.point);
      }
    }
    function onCancel() {
      state.current = bulkRewireStep(state.current, { type: 'cancel' }).state;
      cleanup();
    }
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('blur', onCancel);
    cleanupRef.current = cleanup;
  }, [graph, rootRef, ui, handleAt, handleCenter]);

  const begin = useCallback(
    (e: ReactPointerEvent, handle: Element): boolean => {
      const port = portRefFromHandle(handle.getAttribute('data-nodeid'), handle.getAttribute('data-handleid'));
      const current = docOf(graph);
      if (!port || !current) return false;
      const carried = peersOf(current, port);
      const r = bulkRewireStep(state.current, { type: 'down', port, point: { x: e.clientX, y: e.clientY }, button: e.button, shift: e.shiftKey, wires: carried.length });
      if (r.effect.type !== 'capture') return false;
      state.current = r.state;
      peers.current = carried;
      listen();
      return true;
    },
    [graph, listen],
  );

  const cancel = useCallback(() => {
    const s = state.current;
    if (!isBulkActive(s)) return false;
    state.current = bulkRewireStep(s, { type: 'escape' }).state;
    cleanupRef.current?.();
    // the right button is still down: its release still ends this (cancelled) right-drag. Windows fires
    // `contextmenu` right after that release — the canvas must see it as a drag's, not open its menu.
    if (s.phase !== 'idle' && s.button === 2) awaitRelease(2, () => callbacks.current.onRightUp());
    return true;
  }, []);

  const isActive = useCallback(() => isBulkActive(state.current), []);

  return { begin, cancel, isActive, ghost };
}
