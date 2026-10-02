/**
 * The bottom panel's auto-collapse (spec §7.1; the rule: `autoCollapse.ts`). Installed by the Workbench on the
 * dockview api: it feeds the page's presses, keys, focus moves, drags and dockview's activations to the rule and
 * collapses / expands the bottom area (`bottomArea.ts`) as it answers.
 *
 * - **Collapsed** = the area's groups held at the height of their tab strip (dockview collapses only edge groups,
 *   so ours get `minimumHeight = maximumHeight = strip` constraints). The strip stays in place with its tabs, so
 *   keyboard users reach them (Tab); each tab carries `aria-expanded` while the setting is on, and the workbench
 *   root `data-bottom-panel="collapsed" | "expanded"`.
 * - **Expanding** returns to the last expanded height (recorded when it collapsed; never the strip), else the
 *   default (`defaultBottomHeight`). A collapsed area is saved at that height (`layoutForSave`), so a reload or an
 *   older version never restores the strip — the saved layout format is unchanged.
 * - **Smooth but quick**: ~140 ms, eased, per animation frame; none with `prefers-reduced-motion`. While it
 *   moves AND while it is collapsed, the visible panels' contents keep their expanded size (pinned, clipped by the
 *   group or by the overlay's paint containment): a terminal sees no in-between size and is never fitted to the
 *   strip (its host's padding alone would fit it to 1 row and resize the PTY); expanded, it refits once to the
 *   new size (the window may have changed meanwhile).
 * - The area changing under a collapsed strip (a group added or removed, Reset layout) expands it.
 * - It names the group whose strip shows the pin (`useBottomPanel` `pinGroup`, the area's rightmost group;
 *   `BottomPanelPin.tsx`, dockview's right header-actions slot). A press on the pin is a press on the strip; its
 *   click only changes the setting (pinned = off), whose rule turning it off expands the area.
 */
import type { DockviewApi, DockviewGroupPanel, IDockviewPanel, SerializedDockview } from 'dockview-react';
import { INITIAL_RULE_STATE, autoCollapseStep, useBottomPanel, type RuleEvent, type RuleState, type Where } from './autoCollapse';
import { findBottomArea, pinGroupOf, withAreaHeight, type BottomArea } from './bottomArea';
import { defaultBottomHeight, onDefaultLayoutStart } from './placement';

/** The tab strip's height (px) when it cannot be measured (30 px + its 1 px border, `theme.ts`). */
export const STRIP_FALLBACK_PX = 31;
/** dockview's own minimum group height, given back when the area expands. */
export const GROUP_MIN_HEIGHT = 100;
/** How long a collapse / expand takes (ms; 0 with `prefers-reduced-motion`). */
export const BOTTOM_ANIMATION_MS = 140;
/** Class on a collapsed area group (styles: Workbench). */
export const COLLAPSED_CLASS = 'hlg-bottom-collapsed';
/** Attribute of the workbench root: `collapsed` / `expanded`. */
export const BOTTOM_STATE_ATTR = 'data-bottom-panel';

const NO_MAX = Number.MAX_SAFE_INTEGER;

export interface BottomPanelOptions {
  /** Animation length (default {@link BOTTOM_ANIMATION_MS}). */
  durationMs?: number;
  /** Whether the user asked for reduced motion (default: the media query). */
  reducedMotion?: () => boolean;
  /** The moment after a press ended (default `setTimeout(fn, 0)`: after its click). */
  afterRelease?: (fn: () => void) => void;
}

export interface BottomPanelController {
  /** Collapse the bottom area now (false: nothing to collapse — none, already, a maximized group). */
  collapse(opts?: { animate?: boolean }): boolean;
  /** Expand it now (false: it was not collapsed). */
  expand(opts?: { animate?: boolean }): boolean;
  /** Code showed `panelId` (`workbench.showPanel`): expand when it is in the bottom area. */
  revealPanel(panelId: string): void;
  /** `layout` as it should be saved: a collapsed area at its expanded height. */
  layoutForSave(layout: SerializedDockview): SerializedDockview;
  dispose(): void;
}

let installed: BottomPanelController | null = null;

/** `workbench.showPanel` showed `panelId`: expand the bottom area when the panel is in it (no-op before install). */
export function revealBottomPanel(panelId: string): void {
  installed?.revealPanel(panelId);
}

const prefersReducedMotion = () => {
  try {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
};

/** The group's content container (everything below its tab strip). */
const contentOf = (g: DockviewGroupPanel): HTMLElement | null => g.element.querySelector<HTMLElement>(':scope > .dv-content-container');

/** The tab strip's height: the group minus its content (measured; the fallback when there is no layout). */
function stripHeight(g: DockviewGroupPanel): number {
  const total = g.element.getBoundingClientRect().height;
  const content = contentOf(g)?.getBoundingClientRect().height ?? 0;
  const h = Math.ceil(total - content);
  return h > 0 && h < GROUP_MIN_HEIGHT ? h : STRIP_FALLBACK_PX;
}

/**
 * Install auto-collapse on `api`; `root` is the workbench element (presses and focus inside it but outside the
 * bottom area are "elsewhere"). One at a time: a second install replaces the first.
 */
export function installBottomPanel(api: DockviewApi, root: HTMLElement, opts: BottomPanelOptions = {}): BottomPanelController {
  const doc = root.ownerDocument;
  const durationMs = opts.durationMs ?? BOTTOM_ANIMATION_MS;
  const reducedMotion = opts.reducedMotion ?? prefersReducedMotion;
  const afterRelease = opts.afterRelease ?? ((fn: () => void) => void setTimeout(fn, 0));

  let rule: RuleState = INITIAL_RULE_STATE;
  let areaCache: BottomArea | null | undefined;
  /** The groups held collapsed (or moving). */
  let held: DockviewGroupPanel[] = [];
  let strip = STRIP_FALLBACK_PX;
  let expandedHeight: number | null = null;
  let frame = 0;
  /** The area changed shape while it moved: look again when it stops. */
  let reconcileAfterMove = false;
  let pinned: Array<{ el: HTMLElement; height: string }> = [];
  let marked = new Set<Element>();
  let disposed = false;

  const state = () => useBottomPanel.getState();
  const area = (): BottomArea | null => {
    if (areaCache === undefined) areaCache = findBottomArea(api.toJSON().grid);
    return areaCache;
  };
  const groupsOf = (a: BottomArea | null): DockviewGroupPanel[] =>
    (a?.groupIds ?? []).map((id) => api.groups.find((g) => g.id === id)).filter((g): g is DockviewGroupPanel => g !== undefined);
  const alive = (g: DockviewGroupPanel) => api.groups.includes(g);

  function whereOf(target: EventTarget | null): Where {
    if (!(target instanceof Node)) return 'neutral';
    for (const g of groupsOf(area())) {
      if (g.element.contains(target)) return contentOf(g)?.contains(target) ? 'area' : 'areaHeader';
      // always-rendered panels (terminals) live in an overlay outside their group
      if (g.panels.some((p: IDockviewPanel) => p.view.content.element.contains(target))) return 'area';
    }
    const el = target instanceof Element ? target : target.parentElement;
    if (el?.closest('.dv-sash, .dv-sash-container, .dv-context-menu')) return 'neutral';
    return root.contains(target) ? 'elsewhere' : 'neutral';
  }
  const focusInArea = () => {
    const w = whereOf(doc.activeElement);
    return w === 'area' || w === 'areaHeader';
  };

  // ---- the DOM side -------------------------------------------------------------------------------------

  function markState() {
    const { autoCollapse, collapsed, pinGroup } = state();
    root.setAttribute(BOTTOM_STATE_ATTR, collapsed ? 'collapsed' : 'expanded');
    const nextPin = pinGroupOf(area());
    if (nextPin !== pinGroup) useBottomPanel.setState({ pinGroup: nextPin });
    const next = new Set<Element>();
    if (autoCollapse || collapsed) {
      for (const g of groupsOf(area())) for (const tab of g.element.querySelectorAll('[role="tab"]')) next.add(tab);
    }
    for (const tab of marked) if (!next.has(tab)) tab.removeAttribute('aria-expanded');
    for (const tab of next) tab.setAttribute('aria-expanded', String(!collapsed));
    marked = next;
    for (const g of api.groups) g.element.classList.toggle(COLLAPSED_CLASS, collapsed && held.includes(g));
  }

  function unpin() {
    for (const { el, height } of pinned) el.style.height = height;
    pinned = [];
  }

  /** Keep the visible panels' contents at `contentHeight` px while the groups move or stay collapsed (clipped). */
  function pin(groups: DockviewGroupPanel[], contentHeight: number) {
    unpin();
    if (!(contentHeight > 0)) return;
    for (const g of groups) {
      const el = g.activePanel?.view.content.element;
      if (!el) continue;
      pinned.push({ el, height: el.style.height });
      el.style.height = `${Math.round(contentHeight)}px`;
    }
  }

  function stopAnimation() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  }

  /** Move the held groups from their height to `to`, then `done` (after dockview placed its overlays). */
  function move(to: number, animate: boolean, done: () => void) {
    stopAnimation();
    const lead = held[0];
    if (!lead) return;
    const from = lead.api.height;
    const ms = animate && !reducedMotion() ? durationMs : 0;
    if (ms <= 0 || from === to) {
      lead.api.setSize({ height: to });
      done();
      return;
    }
    const start = performance.now();
    const step = () => {
      const t = Math.min(1, (performance.now() - start) / ms);
      const eased = 1 - (1 - t) ** 3;
      lead.api.setSize({ height: Math.round(from + (to - from) * eased) });
      frame = requestAnimationFrame(
        t < 1
          ? step
          : () => {
              frame = 0;
              done();
              if (reconcileAfterMove) reconcile();
            },
      );
    };
    frame = requestAnimationFrame(step);
  }

  function collapse({ animate = true } = {}): boolean {
    if (disposed || state().collapsed || api.hasMaximizedGroup()) return false;
    const groups = groupsOf(area());
    if (groups.length === 0) return false;
    // an expand still moving was going to its target (already `expandedHeight`): never record an in-between height
    const moving = frame !== 0;
    held = groups;
    if (!moving) strip = stripHeight(groups[0]);
    const from = groups[0].api.height;
    if (!moving && from > strip + 8) expandedHeight = from;
    useBottomPanel.setState({ collapsed: true });
    for (const g of groups) g.api.setConstraints({ minimumHeight: strip, maximumHeight: NO_MAX });
    // pinned until it expands again (an interrupted expand already pinned them at their expanded size: keep that)
    if (!moving) pin(groups, Math.max(0, from - strip));
    move(strip, animate, () => {
      for (const g of held) if (alive(g)) g.api.setConstraints({ minimumHeight: strip, maximumHeight: strip });
      markState();
    });
    markState();
    return true;
  }

  function expand({ animate = true } = {}): boolean {
    if (disposed || !state().collapsed) return false;
    held = held.filter(alive);
    if (held.length === 0) held = groupsOf(area());
    useBottomPanel.setState({ collapsed: false });
    const target = (expandedHeight ??= defaultBottomHeight(api.height));
    for (const g of held) g.api.setConstraints({ minimumHeight: strip, maximumHeight: NO_MAX });
    pin(held, target - strip);
    move(target, animate, () => {
      unpin();
      for (const g of held) if (alive(g)) g.api.setConstraints({ minimumHeight: GROUP_MIN_HEIGHT, maximumHeight: NO_MAX });
      held = [];
      markState();
    });
    markState();
    return true;
  }

  function feed(event: RuleEvent) {
    const s = state();
    if (!s.autoCollapse && !s.collapsed) {
      rule = INITIAL_RULE_STATE;
      return;
    }
    const needsFocus = event.type === 'release' || event.type === 'dragend';
    const r = autoCollapseStep(rule, event, { on: s.autoCollapse, collapsed: s.collapsed, focusInArea: needsFocus && focusInArea() });
    rule = r.state;
    if (r.action === 'collapse') collapse();
    else if (r.action === 'expand') expand();
  }

  /** The area changed shape: a collapsed strip whose groups changed (or vanished) expands. */
  let reconcileQueued = false;
  function reconcile() {
    reconcileQueued = false;
    if (disposed) return;
    if (frame) {
      reconcileAfterMove = true;
      return;
    }
    reconcileAfterMove = false;
    if (state().collapsed) {
      const now = groupsOf(area());
      const same = now.length === held.length && now.every((g) => held.includes(g));
      if (!same) {
        unpin();
        for (const g of [...held.filter(alive), ...now]) g.api.setConstraints({ minimumHeight: GROUP_MIN_HEIGHT, maximumHeight: NO_MAX });
        held = [];
        useBottomPanel.setState({ collapsed: false });
        now[0]?.api.setSize({ height: expandedHeight ?? defaultBottomHeight(api.height) });
      }
    }
    markState();
  }
  const structureChanged = () => {
    areaCache = undefined;
    if (reconcileQueued) return;
    reconcileQueued = true;
    queueMicrotask(reconcile);
  };

  const listeners: Array<[string, (e: Event) => void]> = [
    ['pointerdown', (e) => feed({ type: 'pointerdown', where: whereOf(e.target) })],
    [
      'pointerup',
      () => {
        feed({ type: 'pointerup' });
        afterRelease(() => !disposed && feed({ type: 'release' }));
      },
    ],
    [
      'pointercancel',
      () => {
        feed({ type: 'pointerup' });
        afterRelease(() => !disposed && feed({ type: 'release' }));
      },
    ],
    ['keydown', () => feed({ type: 'keydown' })],
    ['focusin', (e) => feed({ type: 'focusin', where: whereOf(e.target) })],
    ['dragstart', () => feed({ type: 'dragstart' })],
    ['dragend', () => feed({ type: 'dragend' })],
    ['drop', () => feed({ type: 'dragend' })],
  ];
  for (const [type, fn] of listeners) doc.addEventListener(type, fn, true);

  const subs = [
    api.onDidActivePanelChange((e) => {
      const p = e.panel;
      feed({ type: 'activate', inArea: !!p && groupsOf(area()).some((g) => g.id === p.group.id) });
    }),
    api.onDidAddPanel(structureChanged),
    api.onDidRemovePanel(structureChanged),
    api.onDidMovePanel(structureChanged),
    api.onDidAddGroup(structureChanged),
    api.onDidRemoveGroup(structureChanged),
    api.onDidLayoutFromJSON(structureChanged),
  ];
  const offReset = onDefaultLayoutStart(() => {
    // Reset layout: a fresh default (expanded at the default height), nothing held — before its panels are
    // added, so their activation is not taken for "show the collapsed panel"
    stopAnimation();
    unpin();
    held = [];
    expandedHeight = null;
    rule = INITIAL_RULE_STATE;
    areaCache = undefined;
    useBottomPanel.setState({ collapsed: false });
  });
  const offSetting = useBottomPanel.subscribe((s, prev) => {
    if (s.autoCollapse === prev.autoCollapse) return;
    rule = INITIAL_RULE_STATE;
    if (!s.autoCollapse) expand();
    markState();
  });

  const controller: BottomPanelController = {
    collapse,
    expand,
    revealPanel(panelId) {
      if (groupsOf(area()).some((g) => g.panels.some((p) => p.id === panelId))) feed({ type: 'show' });
    },
    layoutForSave(layout) {
      if (!state().collapsed || expandedHeight === null) return layout;
      const a = findBottomArea(layout.grid);
      return a ? withAreaHeight(layout, a.path, expandedHeight) : layout;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopAnimation();
      unpin();
      for (const g of held) if (alive(g)) g.api.setConstraints({ minimumHeight: GROUP_MIN_HEIGHT, maximumHeight: NO_MAX });
      held = [];
      for (const [type, fn] of listeners) doc.removeEventListener(type, fn, true);
      for (const s of subs) s.dispose();
      offReset();
      offSetting();
      for (const tab of marked) tab.removeAttribute('aria-expanded');
      marked = new Set();
      root.removeAttribute(BOTTOM_STATE_ATTR);
      if (installed === controller) installed = null;
      useBottomPanel.setState({ collapsed: false, pinGroup: null });
    },
  };
  installed?.dispose();
  installed = controller;
  // with the setting on, a page starts with the bottom panel collapsed (the saved layout has its height)
  if (state().autoCollapse) collapse({ animate: false });
  markState();
  return controller;
}
