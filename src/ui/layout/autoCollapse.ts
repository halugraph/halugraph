/**
 * Auto-collapse of the bottom panel (View → Auto-collapse bottom panel, or the pin at the far right of its tab strip:
 * `BottomPanelPin.tsx`; spec §7.1): the setting (per browser, off by default — pinned), the panel's collapsed state,
 * the group that shows the pin, and the rule — a pure step function — that decides when the bottom area collapses
 * to its tab strip and when it expands again. `bottomPanel.ts` feeds it the page's pointer, keyboard, focus and drag
 * events and dockview's activations, and does what it answers. A click on the pin only changes the setting.
 *
 * The rule:
 * - collapse when the user works elsewhere: a click (decided when the press ended and its click ran — never in
 *   the middle of a drag, a splitter resize or a box selection) or a focus move into the editor area, the canvas
 *   or the side bars; never while the focus is inside the panel (typing in a terminal), and not for focus that a
 *   click in the panel sent elsewhere (a Problems row revealing its node) — until the next key or press;
 * - expand on a click on its tab strip (when the press ends: a press may start a tab drag, which keeps it
 *   collapsed), on any command or event that shows a bottom panel (`show`: `workbench.showPanel`; `activate`:
 *   dockview made one of its panels active — Ctrl+`, Ctrl+Shift+M, a tab click) and on focus moving into it.
 */
import { create } from 'zustand';

/** localStorage key of the setting (`'1'` = on; per browser, `state/storageScope.ts`). */
export const AUTO_COLLAPSE_STORAGE_KEY = 'halugraph.bottomPanel.autoCollapse.v1';

export interface BottomPanelUi {
  /** View → Auto-collapse bottom panel (also the pin on the bottom strip: pinned = off). */
  autoCollapse: boolean;
  /** The bottom area is collapsed to its tab strip right now. */
  collapsed: boolean;
  /**
   * The dockview group whose tab strip shows the pin (`BottomPanelPin`): the bottom area's rightmost group, null
   * without a bottom area. Kept by the controller (`bottomPanel.ts`).
   */
  pinGroup: string | null;
}

/** The stored setting (off when missing, unreadable or anything but `'1'`). */
export function readAutoCollapse(): boolean {
  try {
    return localStorage.getItem(AUTO_COLLAPSE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export const useBottomPanel = create<BottomPanelUi>()(() => ({ autoCollapse: readAutoCollapse(), collapsed: false, pinGroup: null }));

/** Turn auto-collapse on or off (remembered in this browser; storage that throws: this page only). */
export function setAutoCollapse(on: boolean): void {
  try {
    localStorage.setItem(AUTO_COLLAPSE_STORAGE_KEY, on ? '1' : '0');
  } catch {
    // storage blocked: the setting holds for this page only
  }
  useBottomPanel.setState({ autoCollapse: on });
}

/** View → Auto-collapse bottom panel, and a click on the pin. */
export function toggleAutoCollapse(): void {
  setAutoCollapse(!useBottomPanel.getState().autoCollapse);
}

/** Test helper: the stored setting again, expanded. */
export function resetBottomPanelForTests(): void {
  useBottomPanel.setState({ autoCollapse: readAutoCollapse(), collapsed: false, pinGroup: null }, true);
}

/** Where a press or a focus landed, as far as the rule cares. */
export type Where =
  /** the bottom area's tab strip (tabs, the empty strip) */
  | 'areaHeader'
  /** inside the bottom area's panels */
  | 'area'
  /** another part of the workbench: editors, the canvas, the side bars, floating groups */
  | 'elsewhere'
  /** neither: menu bar, status bar, dialogs, menus, toasts, a splitter, the page outside the workbench */
  | 'neutral';

export interface RuleState {
  /** Where the pointer that is down now went down (null: none is down). */
  pressed: Where | null;
  /** Where the last press was; null after a key press (keyboard intent). */
  lastPress: Where | null;
  /** A drag and drop (a dockview tab, a Library entry, files) is running. */
  dragging: boolean;
  /** Expand when the press ends (it went down on the collapsed strip). */
  expandOnRelease: boolean;
  /** Collapse when the press ends (it went down elsewhere). */
  collapseOnRelease: boolean;
}

export const INITIAL_RULE_STATE: RuleState = Object.freeze({ pressed: null, lastPress: null, dragging: false, expandOnRelease: false, collapseOnRelease: false });

export type RuleEvent =
  | { type: 'pointerdown'; where: Where }
  /** the press ended (pointerup / pointercancel) */
  | { type: 'pointerup' }
  /** a moment after the press ended: its click and whatever the click ran are done */
  | { type: 'release' }
  | { type: 'keydown' }
  | { type: 'focusin'; where: Where }
  | { type: 'dragstart' }
  /** a drag ended (dragend or drop) */
  | { type: 'dragend' }
  /** dockview's active panel changed; `inArea`: to a panel of the bottom area */
  | { type: 'activate'; inArea: boolean }
  /** code showed a panel of the bottom area (`workbench.showPanel`) */
  | { type: 'show' };

export interface RuleContext {
  /** The setting. */
  on: boolean;
  /** The area is collapsed now. */
  collapsed: boolean;
  /** The keyboard focus is inside the area now. */
  focusInArea: boolean;
}

export type RuleAction = 'collapse' | 'expand' | null;

const inArea = (w: Where | null) => w === 'area' || w === 'areaHeader';

/**
 * One step of the auto-collapse rule (see the module header): the next state and what to do now. Pure; never
 * collapses when the setting is off or the area is collapsed, never expands an area that is open.
 */
export function autoCollapseStep(state: RuleState, event: RuleEvent, ctx: RuleContext): { state: RuleState; action: RuleAction } {
  const canCollapse = ctx.on && !ctx.collapsed;
  const keep = (next: RuleState) => ({ state: next, action: null });
  const expand = (next: RuleState) => ({ state: next, action: ctx.collapsed ? ('expand' as const) : null });
  switch (event.type) {
    case 'pointerdown':
      // a new press: no drag is running any more (a dragend may have been lost with its tab)
      return keep({
        pressed: event.where,
        lastPress: event.where,
        dragging: false,
        expandOnRelease: event.where === 'areaHeader' && ctx.collapsed,
        collapseOnRelease: event.where === 'elsewhere' && canCollapse,
      });
    case 'pointerup':
      return keep({ ...state, pressed: null });
    case 'release': {
      // a newer press decides; so does a running drag when it ends (Chromium cancels the press at dragstart)
      if (state.pressed !== null || state.dragging) return keep(state);
      const next = { ...state, expandOnRelease: false, collapseOnRelease: false };
      if (state.expandOnRelease && ctx.collapsed) return { state: next, action: 'expand' };
      if (state.collapseOnRelease && canCollapse && !ctx.focusInArea) return { state: next, action: 'collapse' };
      return keep(next);
    }
    case 'keydown':
      return keep({ ...state, lastPress: null });
    case 'focusin': {
      if (inArea(event.where)) {
        const next = { ...state, collapseOnRelease: false };
        if (state.pressed === 'areaHeader') return keep({ ...next, expandOnRelease: ctx.collapsed && !state.dragging });
        return expand(next);
      }
      if (event.where === 'elsewhere' && canCollapse && !state.dragging && state.pressed === null && !state.collapseOnRelease && !inArea(state.lastPress)) {
        return { state, action: 'collapse' };
      }
      return keep(state);
    }
    case 'dragstart':
      return keep({ ...state, dragging: true, expandOnRelease: false });
    case 'dragend': {
      const next = { ...state, pressed: null, dragging: false, expandOnRelease: false, collapseOnRelease: false };
      if (state.collapseOnRelease && canCollapse && !ctx.focusInArea) return { state: next, action: 'collapse' };
      return keep(next);
    }
    case 'activate': {
      if (!event.inArea) return keep(state);
      const next = { ...state, collapseOnRelease: false };
      if (state.pressed === 'areaHeader') {
        // a tab dragged along or out of the strip stays collapsed; a click on it expands when the press ends
        return keep(state.dragging ? next : { ...next, expandOnRelease: ctx.collapsed });
      }
      return expand(next);
    }
    case 'show':
      return expand({ ...state, collapseOnRelease: false });
  }
}
