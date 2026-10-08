/**
 * Where panels and editors go in the dockview grid: the default layout (spec §7.1) and the rules
 * for re-adding a closed panel to its zone or opening an editor in the editor area.
 */
import type { AddPanelOptions, DockviewApi, DockviewGroupPanel, IDockviewPanel } from 'dockview-react';
import { bottomPanelKind } from './bottomArea';
import { findMainAreaGroup } from './mainArea';
import {
  PANEL_IDS,
  PANEL_META,
  TERMINAL_COMPONENT,
  TERMINAL_PLACEHOLDER_ID,
  editorId,
  editorTitle,
  isEditorAreaId,
  isPanelId,
  isTerminalPanelId,
  parseTerminalPanelId,
  terminalPanelId,
  type EditorKind,
  type PanelId,
  type Zone,
} from './panelIds';

/** Initial widths (px) of the side columns (the bottom row's height: {@link defaultBottomHeight}). */
export const ZONE_SIZES = { left: 260, right: 330 } as const;

/**
 * How tall the bottom group (Problems, Agent, Compiles, History, terminals) starts in a fresh or reset layout:
 * `share` of the workbench height, clamped to `min`–`max` px, but never more than `maxShare` of it (a small
 * window keeps its editor) nor less than a dockview group can be (`floor`). `fallback` when the workbench has
 * no size yet. Was a fixed 220 px (a terminal showed 9 rows); now 320 px at 1280×800 (15 rows) and 329 px at
 * 1600×1000 (16 rows; the template's main graph still opens at 1:1 there). Saved layouts keep their own size.
 */
export const BOTTOM_HEIGHT = { share: 0.35, min: 320, max: 420, maxShare: 0.45, floor: 100, fallback: 320 } as const;

/** The bottom group's starting height (px) for a workbench `workbenchHeight` px tall (see {@link BOTTOM_HEIGHT}). */
export function defaultBottomHeight(workbenchHeight: number): number {
  const h = workbenchHeight;
  if (!Number.isFinite(h) || h <= 0) return BOTTOM_HEIGHT.fallback;
  const preferred = Math.min(BOTTOM_HEIGHT.max, Math.max(BOTTOM_HEIGHT.min, Math.round(h * BOTTOM_HEIGHT.share)));
  return Math.max(BOTTOM_HEIGHT.floor, Math.min(preferred, Math.floor(h * BOTTOM_HEIGHT.maxShare)));
}

type Position = NonNullable<AddPanelOptions['position']>;

/** Identity part of AddPanelOptions (position/size are added by the callers). */
export interface PanelBaseOptions {
  id: string;
  component: string;
  tabComponent: string;
  title: string;
  params: Record<string, unknown>;
  renderer?: 'always';
}

/**
 * Panels dockview must keep rendered while hidden (renderer 'always'): the Preview hosts the
 * running app in an iframe, and detaching it from the DOM (a hidden tab of a shared group) would
 * reload the app and lose its state.
 */
export const ALWAYS_RENDERED: ReadonlySet<string> = new Set<PanelId>(['preview']);

/** Options for adding a panel by id (component = id, tab = 'panel' or 'editor'). */
export function panelOptions(id: PanelId): PanelBaseOptions {
  return {
    id,
    component: id,
    tabComponent: id === 'welcome' ? 'editor' : 'panel',
    title: PANEL_META[id].title,
    params: {},
    ...(ALWAYS_RENDERED.has(id) ? { renderer: 'always' as const } : {}),
  };
}

/**
 * Whether a panel must stay rendered while hidden: the ALWAYS_RENDERED panels and *(M5)* terminal tabs
 * (detaching xterm's DOM would lose its viewport and selection; a hidden tab is 0×0 and not fitted).
 */
export function needsAlwaysRenderer(id: string): boolean {
  return ALWAYS_RENDERED.has(id) || parseTerminalPanelId(id) !== null;
}

/** Give `panel` the renderer it needs (layouts saved by older versions lack it). */
export function ensurePanelRenderer(panel: IDockviewPanel): void {
  if (needsAlwaysRenderer(panel.id) && panel.api.renderer !== 'always') panel.api.setRenderer('always');
}

/** *(M5)* Options for a terminal session tab `terminal:<id>` (its tab component is `terminal`). */
export function terminalPanelOptions(sessionId: string, title: string): PanelBaseOptions {
  return {
    id: terminalPanelId(sessionId),
    component: TERMINAL_COMPONENT,
    tabComponent: TERMINAL_COMPONENT,
    title: title || 'Terminal',
    params: { id: sessionId },
    renderer: 'always',
  };
}

/** *(M5)* Options for the terminal placeholder tab (no session: why terminals are unavailable). */
export function terminalPlaceholderOptions(): PanelBaseOptions {
  return { id: TERMINAL_PLACEHOLDER_ID, component: TERMINAL_COMPONENT, tabComponent: TERMINAL_COMPONENT, title: 'Terminal', params: {} };
}

/**
 * *(M5)* Where a new terminal tab goes: next to the most recently added terminal tab (any group it was
 * dragged to), else into the bottom zone (with Problems, Agent …; a new bottom row when none is open).
 */
export function terminalPosition(api: DockviewApi): { position?: Position; size?: { initialWidth?: number; initialHeight?: number } } {
  const terminals = api.panels.filter((p) => isTerminalPanelId(p.id));
  const ref = terminals[terminals.length - 1];
  if (ref) return { position: { referencePanel: ref.id, direction: 'within' } };
  return zonePosition(api, 'bottom');
}

/** Hooks run after the default layout was (re)built — terminals put their tabs back after Reset layout. */
const defaultLayoutHooks = new Set<(api: DockviewApi) => void>();
/** Hooks run before the default layout is (re)built — the bottom panel forgets its collapsed group. */
const defaultLayoutStartHooks = new Set<(api: DockviewApi) => void>();

/** Run `fn` before every `buildDefaultLayout` adds its panels (first start, Reset layout). Returns an unsubscribe function. */
export function onDefaultLayoutStart(fn: (api: DockviewApi) => void): () => void {
  defaultLayoutStartHooks.add(fn);
  return () => {
    defaultLayoutStartHooks.delete(fn);
  };
}

function runHooks(hooks: Set<(api: DockviewApi) => void>, api: DockviewApi): void {
  for (const fn of [...hooks]) {
    try {
      fn(api);
    } catch (e) {
      console.error('halugraph: default layout hook failed', e);
    }
  }
}

/** *(M5)* Run `fn` after every `buildDefaultLayout` (first start, Reset layout). Returns an unsubscribe function. */
export function onDefaultLayoutBuilt(fn: (api: DockviewApi) => void): () => void {
  defaultLayoutHooks.add(fn);
  return () => {
    defaultLayoutHooks.delete(fn);
  };
}

/** Options for adding an editor tab. */
export function editorOptions(kind: EditorKind, name: string): PanelBaseOptions {
  return {
    id: editorId(kind, name),
    component: kind,
    tabComponent: 'editor',
    title: editorTitle(kind, name),
    params: kind === 'docs' ? { kind, page: name } : { kind, name },
  };
}

function panelInZone(api: DockviewApi, zone: Zone): IDockviewPanel | undefined {
  for (const id of PANEL_IDS) {
    if (PANEL_META[id].zone !== zone) continue;
    const p = api.getPanel(id);
    if (p) return p;
  }
  return undefined;
}

/** An empty group in the grid: the main area showing its placeholder (`mainArea.ts`; dockview keeps no other group empty). */
const isEmptyGridGroup = (g: DockviewGroupPanel) => g.panels.length === 0 && g.api.location.type === 'grid';

/**
 * The group editors open in: the group of the most recently focused editor (if it still holds an editor, or is the
 * empty main area), else the group of the active editor, else the main area (`findMainAreaGroup`: a group of
 * editors, else the empty main area with its placeholder, else any group holding an editor).
 */
export function findEditorGroup(api: DockviewApi, preferredGroupId?: string | null): DockviewGroupPanel | undefined {
  if (preferredGroupId) {
    const g = api.groups.find((x) => x.id === preferredGroupId);
    if (g && (g.panels.some((p) => isEditorAreaId(p.id)) || isEmptyGridGroup(g))) return g;
  }
  const active = api.activePanel;
  if (active && isEditorAreaId(active.id)) return active.group;
  return findMainAreaGroup(api) ?? api.panels.find((p) => isEditorAreaId(p.id))?.group;
}

/**
 * Give a layout without a main area one (spec §7.1: the main area never collapses): an empty group — its
 * placeholder — above the bottom group (which keeps the default bottom height), else right of the left column,
 * else left of the right column. Layouts saved by older versions after the last editor closed have none. A tab-less
 * floating group goes first: the main area floated by a build that let Shift+press on its empty tab strip float it
 * (the main area then comes back to the grid here).
 * Returns the main area's group (undefined only for a dock without any group).
 */
export function ensureMainArea(api: DockviewApi): DockviewGroupPanel | undefined {
  for (const g of [...api.groups]) if (g.panels.length === 0 && g.api.location.type === 'floating') api.removeGroup(g);
  const existing = findMainAreaGroup(api);
  if (existing) return existing;
  const grid = api.groups.filter((g) => g.api.location.type === 'grid');
  const bottom = grid.find((g) => g.panels.some((p) => bottomPanelKind(p.id) === 'bottom'));
  if (bottom) {
    const total = bottom.height;
    const below = defaultBottomHeight(api.height);
    const main = api.addGroup({ referenceGroup: bottom, direction: 'above', skipSetActive: true });
    // sized afterwards: dockview 8.3.1 reads `initialWidth`, not `initialHeight`, for a group added above one in a column
    if (total > below + BOTTOM_HEIGHT.floor) bottom.api.setSize({ height: below });
    return main;
  }
  const left = panelInZone(api, 'left');
  if (left?.group && left.group.api.location.type === 'grid') return api.addGroup({ referenceGroup: left.group, direction: 'right', skipSetActive: true });
  const right = grid.find((g) => g.panels.some((p) => isPanelId(p.id) && (PANEL_META[p.id].zone === 'right' || PANEL_META[p.id].zone === 'rightBottom')));
  if (right) return api.addGroup({ referenceGroup: right, direction: 'left', skipSetActive: true });
  return grid[0] ? api.addGroup({ referenceGroup: grid[0], direction: 'right', skipSetActive: true }) : undefined;
}

/** Position for a new editor when no editor group exists: next to the side panels. */
function editorFallbackPosition(api: DockviewApi): Position | undefined {
  const left = panelInZone(api, 'left');
  if (left) return { referencePanel: left.id, direction: 'right' };
  const right = panelInZone(api, 'right') ?? panelInZone(api, 'rightBottom');
  if (right) return { referencePanel: right.id, direction: 'left' };
  const bottom = panelInZone(api, 'bottom');
  if (bottom) return { referencePanel: bottom.id, direction: 'above' };
  return undefined;
}

/** Position for (re-)adding a panel of `zone`. */
export function zonePosition(api: DockviewApi, zone: Zone, preferredGroupId?: string | null): { position?: Position; size?: { initialWidth?: number; initialHeight?: number } } {
  if (zone === 'center') {
    // the group editors open in (the last focused one, the empty main area its placeholder made preferred …) comes
    // before wherever the Welcome page sits
    const editors = findEditorGroup(api, preferredGroupId);
    if (editors) return { position: { referenceGroup: editors, direction: 'within' } };
  }
  const same = panelInZone(api, zone);
  if (same) return { position: { referencePanel: same.id, direction: 'within' } };
  const editors = findEditorGroup(api, preferredGroupId);
  switch (zone) {
    case 'center':
      return editors ? { position: { referenceGroup: editors, direction: 'within' } } : { position: editorFallbackPosition(api) };
    case 'left':
      return {
        position: editors ? { referenceGroup: editors, direction: 'left' } : { direction: 'left' },
        size: { initialWidth: ZONE_SIZES.left },
      };
    case 'right': {
      const below = panelInZone(api, 'rightBottom');
      if (below) return { position: { referencePanel: below.id, direction: 'above' } };
      return {
        position: editors ? { referenceGroup: editors, direction: 'right' } : { direction: 'right' },
        size: { initialWidth: ZONE_SIZES.right },
      };
    }
    case 'rightBottom': {
      const above = panelInZone(api, 'right');
      if (above) return { position: { referencePanel: above.id, direction: 'below' } };
      return {
        position: editors ? { referenceGroup: editors, direction: 'right' } : { direction: 'right' },
        size: { initialWidth: ZONE_SIZES.right },
      };
    }
    case 'bottom':
      return {
        position: editors ? { referenceGroup: editors, direction: 'below' } : { direction: 'below' },
        size: { initialHeight: defaultBottomHeight(api.height) },
      };
  }
}

/** Show a panel: focus it when open, else add it to its zone. Returns the panel. */
export function showPanelIn(api: DockviewApi, id: PanelId, preferredGroupId?: string | null): IDockviewPanel {
  const existing = api.getPanel(id);
  if (existing) {
    existing.api.setActive();
    return existing;
  }
  const { position, size } = zonePosition(api, PANEL_META[id].zone, preferredGroupId);
  return api.addPanel({ ...panelOptions(id), ...(position ? { position } : {}), ...size });
}

/** Open (or focus) an editor tab in the editor area. */
export function openEditorIn(api: DockviewApi, kind: EditorKind, name: string, preferredGroupId?: string | null): IDockviewPanel {
  const existing = api.getPanel(editorId(kind, name));
  if (existing) {
    existing.api.setActive();
    return existing;
  }
  const { position } = zonePosition(api, 'center', preferredGroupId);
  return api.addPanel({ ...editorOptions(kind, name), ...(position ? { position } : {}) });
}

/**
 * Build the default layout (spec §7.1): Explorer|Library on the left, editors (Welcome) in the
 * center with Problems|Agent|Compiles|History below, Inspector over Preview on the right.
 */
export function buildDefaultLayout(api: DockviewApi): void {
  runHooks(defaultLayoutStartHooks, api);
  api.addPanel(panelOptions('welcome'));
  api.addPanel({ ...panelOptions('explorer'), position: { referencePanel: 'welcome', direction: 'left' }, initialWidth: ZONE_SIZES.left });
  api.addPanel({ ...panelOptions('library'), position: { referencePanel: 'explorer', direction: 'within' }, inactive: true });
  api.addPanel({ ...panelOptions('inspector'), position: { referencePanel: 'welcome', direction: 'right' }, initialWidth: ZONE_SIZES.right });
  api.addPanel({ ...panelOptions('preview'), position: { referencePanel: 'inspector', direction: 'below' } });
  api.addPanel({ ...panelOptions('problems'), position: { referencePanel: 'welcome', direction: 'below' }, initialHeight: defaultBottomHeight(api.height) });
  for (const id of ['agent', 'compiles', 'history'] as const) {
    api.addPanel({ ...panelOptions(id), position: { referencePanel: 'problems', direction: 'within' }, inactive: true });
  }
  api.getPanel('explorer')?.api.setActive();
  api.getPanel('welcome')?.api.setActive();
  runHooks(defaultLayoutHooks, api);
}
