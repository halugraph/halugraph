/**
 * Keyboard focus for editor tabs (src/ui/AGENTS.md → "keyboard focus"): when the tab opens active or
 * becomes active later (clicking its tab, quick open, a link), move the focus into the editor so its
 * keys (undo, search, back / forward) work right away — also when it is opened again from code while
 * already active (`onEditorOpened`). Used by the node type editor and the Docs panel; the graph editor
 * has its own copy for its canvas (with `mayTakeFocus`).
 */
import { useEffect, type RefObject } from 'react';
import { getDockApi, onEditorOpened } from '../../state/workbench';

/** Something that takes focus over the editor (a dialog, a menu, a picker) — never steal from it. */
const OVERLAY = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** A field the user types into (an input, a text area, a contenteditable). */
const TEXT_FIELD = 'input:not([type="button" i]):not([type="checkbox" i]):not([type="radio" i]):not([type="range" i]), textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

/**
 * Whether an editor opened / activated from code may take the keyboard focus now: not when the focus
 * already is inside `within` (the editor), in an overlay (dialog, menu, picker), or — with
 * `keepTextFields` — deliberately in a text field elsewhere (e.g. the Explorer's inline rename).
 */
export function mayTakeFocus(within: Element | null, opts: { keepTextFields?: boolean } = {}): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return true;
  if (within?.contains(active)) return false;
  if (active.closest(OVERLAY)) return false;
  if (opts.keepTextFields && active.closest(TEXT_FIELD)) return false;
  return true;
}

/**
 * Focus `ref` whenever the dockview panel `panelId` is (or becomes) active. Without a workbench
 * (tests, standalone rendering) it focuses once on mount. The focus moves on the next frame and
 * only when it is not already inside `within` (default: `ref` itself) — a field of the editor the
 * user clicked (which is also what activates the tab) keeps it.
 */
export function useFocusOnActivate(panelId: string, ref: RefObject<HTMLElement | null>, within: RefObject<HTMLElement | null> = ref): void {
  useEffect(() => {
    let frame = 0;
    const focus = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const el = ref.current;
        if (!el || !el.isConnected) return;
        if (!mayTakeFocus(within.current ?? el)) return;
        el.focus({ preventScroll: true });
      });
    };
    // opened again from code while already active: dockview re-renders the tab without an activation event
    const offOpened = onEditorOpened(panelId, focus);
    const panel = getDockApi()?.getPanel(panelId);
    if (!panel) {
      focus();
      return () => {
        cancelAnimationFrame(frame);
        offOpened();
      };
    }
    if (panel.api.isActive) focus();
    const sub = panel.api.onDidActiveChange((e) => {
      if (e.isActive) focus();
    });
    return () => {
      cancelAnimationFrame(frame);
      sub.dispose();
      offOpened();
    };
  }, [panelId, ref, within]);
}
