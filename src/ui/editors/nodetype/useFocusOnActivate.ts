/**
 * Keyboard focus for editor tabs (src/ui/AGENTS.md → "keyboard focus"): when the tab opens active or
 * becomes active later (clicking its tab, quick open, a link), move the focus into the editor so its
 * keys (undo, search, back / forward) work right away. Used by the node type editor and the Docs
 * panel; the graph editor has its own copy for its canvas.
 */
import { useEffect, type RefObject } from 'react';
import { getDockApi } from '../../state/workbench';

/** Something that takes focus over the editor (a dialog, a menu, a picker) — never steal from it. */
const OVERLAY = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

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
        const active = document.activeElement;
        if (active && (within.current ?? el).contains(active)) return;
        if (active instanceof HTMLElement && active !== document.body && active.closest(OVERLAY)) return;
        el.focus({ preventScroll: true });
      });
    };
    const panel = getDockApi()?.getPanel(panelId);
    if (!panel) {
      focus();
      return () => cancelAnimationFrame(frame);
    }
    if (panel.api.isActive) focus();
    const sub = panel.api.onDidActiveChange((e) => {
      if (e.isActive) focus();
    });
    return () => {
      cancelAnimationFrame(frame);
      sub.dispose();
    };
  }, [panelId, ref, within]);
}
