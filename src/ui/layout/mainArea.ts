/**
 * The main area never collapses (spec §7.1), like VS Code's editor area: when its last tab closes, is dragged into
 * another group or onto an edge, or floats, its group stays — empty, in the same place, at the same size — and shows
 * the placeholder (dockview's watermark of an empty group: `MainAreaPlaceholder.tsx`) without a tab strip, as VS Code
 * shows an empty editor area; the strip comes back with the first tab. Opening a graph, a node type, docs or the
 * Welcome page fills that group again (`placement.ts` `findEditorGroup` takes an empty grid group), and a tab dragged
 * back onto it lands there. The empty group is saved with the layout (`views: []`) and restored by dockview as it was.
 *
 * Why this way: dockview removes a group once its last panel leaves (`removeEmptyGroup` / `keepEmptyGroups` default
 * to removing, and moving a group's only panel onto an edge moves the group itself) and has no option or event to
 * veto it — `noPanelsOverlay: 'emptyGroup'` only keeps the very last group of the whole dock. So
 * {@link installMainArea} wraps the three entry points of dockview's component that take a panel out of a group —
 * `removePanel` (every close: tab button, middle click, Close / Close Others / Close All, `api.removePanel`),
 * `moveGroupOrPanel` (drag and drop, `panel.api.moveTo`) and `addFloatingGroup` (Float, Shift+press on a tab or on a
 * tab strip) — and, only when the panel leaving is the last one of the main area, asks dockview to keep the group:
 * `removeEmptyGroup: false`, `keepEmptyGroups: true`, or a keeper panel that holds the group for the duration of the
 * call — for an edge drop (dockview moves the whole group when it has a single panel; with the keeper it takes its
 * "group with several panels" path and splits the drop target exactly as for any other tab) and for Float (which
 * removes an emptied group by itself). The whole main group dropped into another group gives its tabs one by one and
 * stays; floated as a whole (Shift+press on its tab strip) its tabs float as a new floating group and it stays; an
 * empty grid group never floats (it has nothing to float). A maximized main area that empties is restored. Nothing
 * else changes: groups of tool panels and a split of the main area still close when emptied (VS Code merges an empty
 * editor group too), and Reset layout / `fromJSON` (dockview's own `clear`) are not affected.
 *
 * Relies on dockview internals — the api's `component` and its `removePanel` / `moveGroupOrPanel` / `addFloatingGroup`,
 * which dockview's own tabs, strips, drops and menus call —, so package.json pins `dockview-react` exactly (8.3.1) and
 * `dockview` / `dockview-core`, where they live, through `overrides`.
 *
 * Which group is the main area: the one found when installed (a group of editors / Welcome only, else an empty grid
 * group, else a grid group holding an editor), kept by identity — a main area left with a tool panel dragged into it
 * is still the main area — and found again the same way when it is really gone (its split took over). It is kept
 * only while no other grid group is a main-area group (editors only).
 */
import type { DockviewApi, DockviewGroupPanel, IDockviewPanel } from 'dockview-react';
import { isEditorAreaId } from './panelIds';

/** Id of the keeper panel that holds the main group for one dockview call (never saved, never rendered). */
export const MAIN_KEEPER_ID = 'main-area-keeper';
/** dockview component of the keeper panel (registered in `panels.tsx`, renders nothing). */
export const MAIN_KEEPER_COMPONENT = 'mainAreaKeeper';

type GroupLike = { panels: readonly { id: string }[] };

/** A group of the main area: editors / Welcome only — or nothing (its placeholder). A tool panel makes it a mixed group. */
export function isMainAreaGroup(group: GroupLike): boolean {
  return group.panels.every((p) => isEditorAreaId(p.id));
}

/** Whether a group holds an editor (or the Welcome page). */
export function holdsEditor(group: GroupLike): boolean {
  return group.panels.some((p) => isEditorAreaId(p.id));
}

const inGrid = (g: DockviewGroupPanel) => g.api.location.type === 'grid';

/**
 * The main area's group by structure (no tracking): a grid group of editors only, else an empty grid group (the
 * placeholder), else a grid group holding an editor. Undefined when there is none.
 */
export function findMainAreaGroup(api: DockviewApi): DockviewGroupPanel | undefined {
  const grid = api.groups.filter(inGrid);
  return grid.find((g) => g.panels.length > 0 && isMainAreaGroup(g)) ?? grid.find((g) => g.panels.length === 0) ?? grid.find(holdsEditor);
}

type Position = 'top' | 'bottom' | 'left' | 'right' | 'center';

/** The part of dockview's component that {@link installMainArea} wraps (dockview 8; checked at install). */
interface DockComponent {
  removePanel(panel: IDockviewPanel, options?: { removeEmptyGroup?: boolean; skipDispose?: boolean; skipSetActiveGroup?: boolean }): void;
  moveGroupOrPanel(options: {
    from: { groupId: string; panelId?: string; tabGroupId?: string };
    to: { group: DockviewGroupPanel; position: Position; index?: number };
    skipSetActive?: boolean;
    keepEmptyGroups?: boolean;
  }): void;
  addFloatingGroup(item: IDockviewPanel | DockviewGroupPanel, options?: unknown): unknown;
}

type Wrapped = keyof DockComponent;
const WRAPPED: readonly Wrapped[] = ['removePanel', 'moveGroupOrPanel', 'addFloatingGroup'];

function componentOf(api: DockviewApi): DockComponent | null {
  const c = (api as unknown as { component?: Partial<DockComponent> }).component;
  if (!c || WRAPPED.some((k) => typeof c[k] !== 'function')) return null;
  return c as DockComponent;
}

export interface MainAreaOptions {
  /** Whether the emptied main area stays now (default: always). The simple view without a graph gives its room back. */
  keepsEmpty?: () => boolean;
  /** Groups whose tab strip the arrangement hides (`arrange.ts` `stripHidden`), besides the empty main area's. */
  stripHidden?: (group: DockviewGroupPanel) => boolean;
}

let warned = false;

/**
 * Keep the main area's group when its last tab leaves (see the module header). Returns the uninstall function, which
 * puts dockview's methods back. Without the expected dockview internals it warns once and changes nothing (an empty
 * main area then closes, as before).
 */
export function installMainArea(api: DockviewApi, { keepsEmpty = () => true, stripHidden = () => false }: MainAreaOptions = {}): () => void {
  const component = componentOf(api);
  if (!component) {
    if (!warned) console.warn('halugraph: dockview internals changed; an empty main area will close');
    warned = true;
    return () => {};
  }
  const original = {
    removePanel: component.removePanel,
    moveGroupOrPanel: component.moveGroupOrPanel,
    addFloatingGroup: component.addFloatingGroup,
  };
  const own = new Set(WRAPPED.filter((k) => Object.prototype.hasOwnProperty.call(component, k)));
  const call = {
    removePanel: (...a: Parameters<DockComponent['removePanel']>) => original.removePanel.apply(component, a),
    moveGroupOrPanel: (...a: Parameters<DockComponent['moveGroupOrPanel']>) => original.moveGroupOrPanel.apply(component, a),
    addFloatingGroup: (...a: Parameters<DockComponent['addFloatingGroup']>) => original.addFloatingGroup.apply(component, a),
  };

  let mainId: string | null = null;
  /** The tracked main group (found again when it is gone or left the grid). */
  const mainGroup = (): DockviewGroupPanel | undefined => {
    const tracked = mainId === null ? undefined : api.groups.find((g) => g.id === mainId && inGrid(g));
    if (tracked) return tracked;
    const found = findMainAreaGroup(api);
    mainId = found?.id ?? null;
    return found;
  };
  mainGroup();

  /** Whether `group` must stay when it empties: it is the main area and no other grid group of editors takes over. */
  const keeps = (group: DockviewGroupPanel | undefined): group is DockviewGroupPanel =>
    !!group && keepsEmpty() && inGrid(group) && mainGroup() === group && !api.groups.some((g) => g !== group && inGrid(g) && g.panels.length > 0 && isMainAreaGroup(g));
  /** Whether `panel` is the last panel of the kept main group. */
  const lastOfMain = (group: DockviewGroupPanel | undefined, panelId: string | undefined): group is DockviewGroupPanel =>
    !!group && panelId !== undefined && group.panels.length === 1 && group.panels[0].id === panelId && keeps(group);

  /** Run `fn` with a keeper panel in `group`, so dockview never sees it with a single panel; then take the keeper out, keeping the group. */
  const withKeeper = <T>(group: DockviewGroupPanel, fn: () => T): T => {
    let keeper: IDockviewPanel | undefined;
    try {
      keeper = api.addPanel({ id: MAIN_KEEPER_ID, component: MAIN_KEEPER_COMPONENT, title: '', position: { referenceGroup: group, direction: 'within' }, inactive: true });
    } catch (e) {
      console.warn('halugraph: could not hold the main area', e);
      return fn();
    }
    try {
      return fn();
    } finally {
      if (api.getPanel(MAIN_KEEPER_ID) === keeper) call.removePanel(keeper, { removeEmptyGroup: false });
    }
  };

  const groupById = (id: string) => api.groups.find((g) => g.id === id);
  /** Run a call that may empty the kept `group`; an emptied one never stays maximized (its placeholder would hide everything else). */
  const keeping = <T>(group: DockviewGroupPanel, fn: () => T): T => {
    try {
      return fn();
    } finally {
      if (group.panels.length === 0 && group.api.isMaximized()) group.api.exitMaximized();
    }
  };

  component.removePanel = (panel, options) => {
    const group = panel.group;
    if (panel.id !== MAIN_KEEPER_ID && (options?.removeEmptyGroup ?? true) && lastOfMain(group, panel.id)) {
      return keeping(group, () => call.removePanel(panel, { ...options, removeEmptyGroup: false }));
    }
    return call.removePanel(panel, options);
  };

  component.moveGroupOrPanel = (options) => {
    const source = groupById(options.from.groupId);
    const center = !options.to.position || options.to.position === 'center';
    const { panelId, tabGroupId } = options.from;
    if (panelId !== undefined && panelId !== null) {
      if (!lastOfMain(source, panelId) || source === options.to.group) return call.moveGroupOrPanel(options);
      // into another group: dockview removes the emptied source unless told not to; onto an edge it would move the
      // whole group there — with a keeper it splits the drop target as for any tab
      return keeping(source, () => (center ? call.moveGroupOrPanel({ ...options, keepEmptyGroups: true }) : withKeeper(source, () => call.moveGroupOrPanel(options))));
    }
    if (tabGroupId !== undefined || !keeps(source) || !center || source === options.to.group) return call.moveGroupOrPanel(options);
    // the whole main group dropped into another group: its tabs move there one by one; the group stays (an empty
    // one has nothing to give — it shows no tab strip to drag, only `group.api.moveTo` reaches here)
    const active = source.activePanel;
    const panels = [...source.panels];
    keeping(source, () =>
      panels.forEach((p, i) =>
        call.moveGroupOrPanel({
          from: { groupId: source.id, panelId: p.id },
          to: { group: options.to.group, position: 'center', ...(options.to.index !== undefined ? { index: options.to.index + i } : {}) },
          skipSetActive: true,
          keepEmptyGroups: true,
        }),
      ),
    );
    if (active && options.skipSetActive !== true) active.api.setActive();
  };

  /** The main group's tabs float as one new floating group (in their order, the active one active); the group stays. */
  const floatTabsOf = (group: DockviewGroupPanel, opts: unknown): void => {
    const [first, ...rest] = group.panels;
    const active = group.activePanel;
    keeping(group, () => {
      if (rest.length === 0) withKeeper(group, () => call.addFloatingGroup(first, opts));
      else call.addFloatingGroup(first, opts);
      const floated = first.group;
      if (floated === group) return; // dockview did not float it
      rest.forEach((p, i) =>
        call.moveGroupOrPanel({ from: { groupId: group.id, panelId: p.id }, to: { group: floated, position: 'center', index: i + 1 }, skipSetActive: true, keepEmptyGroups: true }),
      );
    });
    if (active && active.group !== group) active.api.setActive();
  };

  component.addFloatingGroup = (item, opts) => {
    const panel = item as IDockviewPanel;
    if (api.panels.includes(panel)) {
      const group = panel.group;
      if (lastOfMain(group, panel.id)) return keeping(group, () => withKeeper(group, () => call.addFloatingGroup(item, opts)));
      return call.addFloatingGroup(item, opts);
    }
    // a whole group (Shift+press on its tab strip, `api.addFloatingGroup(group)`): an empty one in the grid is the
    // main area — nothing to float, it stays; the kept main area's tabs float without it
    const group = item as DockviewGroupPanel;
    if (api.groups.includes(group) && inGrid(group)) {
      if (group.panels.length === 0) return undefined;
      if (keeps(group)) return floatTabsOf(group, opts);
    }
    return call.addFloatingGroup(item, opts);
  };

  /**
   * VS Code shows no tab strip in an empty editor area: the empty main area (the one empty grid group) hides its
   * strip, any group with tabs shows it unless the arrangement hides it (`stripHidden`); the group is laid out again at once, so its content gets the strip's height.
   */
  const syncStrips = () => {
    for (const g of api.groups) {
      const hide = (g.panels.length === 0 && inGrid(g)) || stripHidden(g);
      if (g.header.hidden === hide) continue;
      g.header.hidden = hide;
      g.relayout();
    }
  };
  syncStrips();
  // (`fromJSON` adds every group and panel: these cover a loaded layout too)
  const subs = [api.onDidAddPanel(syncStrips), api.onDidRemovePanel(syncStrips), api.onDidMovePanel(syncStrips), api.onDidAddGroup(syncStrips)];

  return () => {
    for (const s of subs) s.dispose();
    const target = component as unknown as Record<Wrapped, unknown>;
    for (const k of WRAPPED) {
      if (own.has(k)) target[k] = original[k];
      else delete target[k]; // dockview's own (prototype) method again
    }
  };
}
