/**
 * Focus requests for Inspector fields (`focusInspector` UI event: canvas Enter → action, F2 → id).
 *
 * The Inspector root turns every event into a pending request; the field that matches takes it —
 * immediately when it is mounted, or when it mounts shortly afterwards (the event can arrive in the
 * same tick as the selection change that mounts the node view). Requests expire after
 * FOCUS_REQUEST_TTL_MS so a field mounted much later does not steal focus.
 */
import { useEffect, useRef } from 'react';
import type { UiEvents } from '../../state/events';

export type InspectorField = UiEvents['focusInspector']['field'];

export const FOCUS_REQUEST_TTL_MS = 1500;

let pending: { field: InspectorField; at: number } | null = null;
const listeners = new Set<() => void>();

/** Record a focus request and offer it to mounted fields. */
export function requestFieldFocus(field: InspectorField): void {
  pending = { field, at: Date.now() };
  for (const l of [...listeners]) l();
}

/** Consume a pending request for `field` (true when there was a fresh one). */
export function takeFieldFocus(field: InspectorField): boolean {
  if (!pending || pending.field !== field) return false;
  const fresh = Date.now() - pending.at <= FOCUS_REQUEST_TTL_MS;
  pending = null;
  return fresh;
}

/** Test helper: forget any pending request. */
export function resetFieldFocusForTests(): void {
  pending = null;
  listeners.clear();
}

/**
 * Run `focus` whenever a request for `field` arrives while mounted, or on mount when one is pending.
 * `enabled: false` (e.g. a view without that field) leaves requests for others.
 */
export function useFieldFocus(field: InspectorField, focus: () => void, enabled = true): void {
  const focusRef = useRef(focus);
  focusRef.current = focus;
  useEffect(() => {
    if (!enabled) return;
    const check = () => {
      if (takeFieldFocus(field)) focusRef.current();
    };
    listeners.add(check);
    check();
    return () => {
      listeners.delete(check);
    };
  }, [field, enabled]);
}

/** Focus an input, select its text (or put the caret at the end) and scroll it into view. */
export function focusInput(el: HTMLInputElement | HTMLTextAreaElement | null, mode: 'select' | 'end'): void {
  if (!el) return;
  el.focus();
  if (mode === 'select') el.select();
  else {
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }
  el.scrollIntoView?.({ block: 'nearest' });
}

/**
 * The focusable canvas of the graph editor for `graph` (inside its `data-tour="graph:<name>"` root):
 * the `role="application"` element, else the first focusable non-control element (toolbar buttons
 * carry tabindex="0" too). Null when that editor is not open.
 */
export function graphCanvasOf(graph: string): HTMLElement | null {
  const tour = `graph:${graph}`;
  const root = [...document.querySelectorAll<HTMLElement>('[data-tour]')].find((el) => el.getAttribute('data-tour') === tour);
  if (!root) return null;
  return (
    root.querySelector<HTMLElement>('[role="application"][tabindex="0"]') ??
    root.querySelector<HTMLElement>('[tabindex="0"]:not(button):not(a):not(input):not(textarea):not([role="button"])')
  );
}

/**
 * After the Inspector deleted what it showed (the focused button goes away with it): hand the keyboard
 * to the graph's canvas, so Ctrl+Z / arrows / Delete keep working — else keep it in the Inspector.
 */
export function focusAfterDelete(graph: string): void {
  const canvas = graphCanvasOf(graph);
  canvas?.focus({ preventScroll: true });
  // no editor, or it is in a hidden tab (display: none ignores focus())
  if (!canvas || document.activeElement !== canvas) focusInspectorRoot();
}

/** Focus the Inspector panel itself (Tab then reaches its first control). */
export function focusInspectorRoot(): void {
  document.querySelector<HTMLElement>('[data-tour="inspector"]')?.focus({ preventScroll: true });
}
