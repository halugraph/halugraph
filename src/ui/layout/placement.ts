/**
 * Where panels and editors go in the dockview grid: the default layout (spec §7.1) and the rules
 * for re-adding a closed panel to its zone or opening an editor in the editor area.
 */
import type { AddPanelOptions, DockviewApi, DockviewGroupPanel, IDockviewPanel } from 'dockview-react';
import { bottomPanelKind, findBottomArea } from './bottomArea';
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

/** Initial width (px) of the right column (the conversation's: {@link defaultDiscussWidth}; the bottom row's height: {@link defaultBottomHeight}). */
export const ZONE_SIZES = { right: 330 } as const;

/**
 * How wide the conversation (the Agent panel, the left column) starts in a fresh or reset layout: `share` of the
 * workbench width, clamped to `min`–`max` px. `fallback` when the workbench has no size yet.
 */
export const DISCUSS_WIDTH = { share: 0.25, min: 320, max: 480, fallback: 340 } as const;

/** The conversation column's starting width (px) for a workbench `workbenchWidth` px wide (see {@link DISCUSS_WIDTH}). */
export function defaultDiscussWidth(workbenchWidth: number): number {
  const w = workbenchWidth;
  if (!Number.isFinite(w) || w <= 0) return DISCUSS_WIDTH.fallback;
  return Math.min(DISCUSS_WIDTH.max, Math.max(DISCUSS_WIDTH.min, Math.round(w * DISCUSS_WIDTH.share)));
}

/**
 * How tall the bottom group (Problems, Compiles, History, terminals) starts in a fresh or reset layout:
 * `share` of the workbench height, clamped to `min`–`max` px, but never more than `maxShare` of it (a small
 * window keeps its editor) nor less than a dockview group can be (`floor`). `fallback` when the workbench has
 * no size yet. Was a fixed 220 px (a terminal showed 9 rows); now 320 px at 1280×800 (15 rows) and 329 px at
 * 1600×1000 (16 rows). Saved layouts keep their own size.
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
 * dragged to), else into the bottom zone (with Problems, Compiles …; a new bottom row when none is open).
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

/**
 * The docked panel to re-add a right-column panel next to (`id`: the one being added). Explorer and Library first go
 * back to each other, wherever that is. Else it is one of Preview, Explorer, Library that does not stand left of the
 * editors: layouts saved before the conversation got the left column keep Explorer|Library there, and a re-opened
 * Preview belongs under the Inspector, not into that column. Floating windows never count.
 */
function rightBottomPanel(api: DockviewApi, id?: PanelId): IDockviewPanel | undefined {
  const docked = (x: PanelId) => {
    const p = api.getPanel(x);
    return p?.group.api.location.type === 'grid' ? p : undefined;
  };
  const sibling = id === 'explorer' ? docked('library') : id === 'library' ? docked('explorer') : undefined;
  if (sibling) return sibling;
  const main = findMainAreaGroup(api);
  const edge = main ? main.element.getBoundingClientRect().left : Number.NEGATIVE_INFINITY;
  return PANEL_IDS.filter((x) => PANEL_META[x].zone === 'rightBottom')
    .map(docked)
    .find((p) => p !== undefined && p.group.element.getBoundingClientRect().left >= edge);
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
  // the Inspector or the Preview first: an older layout has Explorer|Library left of where the editors were
  const holds = (ids: readonly string[]) => grid.find((g) => g.panels.some((p) => ids.includes(p.id)));
  const right = holds(['inspector', 'preview']) ?? holds(['explorer', 'library']);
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
export function zonePosition(api: DockviewApi, zone: Zone, preferredGroupId?: string | null, id?: PanelId): { position?: Position; size?: { initialWidth?: number; initialHeight?: number } } {
  if (zone === 'center') {
    // the group editors open in (the last focused one, the empty main area its placeholder made preferred …) comes
    // before wherever the Welcome page sits
    const editors = findEditorGroup(api, preferredGroupId);
    if (editors) return { position: { referenceGroup: editors, direction: 'within' } };
  }
  const same = zone === 'rightBottom' ? rightBottomPanel(api, id) : panelInZone(api, zone);
  if (same) return { position: { referencePanel: same.id, direction: 'within' } };
  const editors = findEditorGroup(api, preferredGroupId);
  switch (zone) {
    case 'center':
      return editors ? { position: { referenceGroup: editors, direction: 'within' } } : { position: editorFallbackPosition(api) };
    case 'left':
      return {
        position: { direction: 'left' }, // the window's edge: a full-height column, not a split of the editors' row
        size: { initialWidth: defaultDiscussWidth(api.width) },
      };
    case 'right': {
      const below = rightBottomPanel(api);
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
    case 'bottom': {
      // an older layout can have the Agent panel alone below the editors: join it, no second row
      const area = findBottomArea(api.toJSON().grid);
      const below = area && api.groups.find((g) => g.id === area.groupIds[0]);
      if (below) return { position: { referenceGroup: below, direction: 'within' } };
      return {
        position: editors ? { referenceGroup: editors, direction: 'below' } : { direction: 'below' },
        size: { initialHeight: defaultBottomHeight(api.height) },
      };
    }
  }
}

/** Show a panel: focus it when open, else add it to its zone. Returns the panel. */
export function showPanelIn(api: DockviewApi, id: PanelId, preferredGroupId?: string | null): IDockviewPanel {
  const existing = api.getPanel(id);
  if (existing) {
    existing.api.setActive();
    return existing;
  }
  const { position, size } = zonePosition(api, PANEL_META[id].zone, preferredGroupId, id);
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
 * Build the default layout (spec §7.1), discussion first: the conversation (Agent) in a column of its own on the
 * left, editors (Welcome) in the center with Problems|Compiles|History below, on the right the Inspector over
 * Preview|Explorer|Library — so a node type can be dragged from the Library while the Inspector stays on screen.
 */
export function buildDefaultLayout(api: DockviewApi): void {
  runHooks(defaultLayoutStartHooks, api);
  api.addPanel(panelOptions('welcome'));
  api.addPanel({ ...panelOptions('agent'), position: { referencePanel: 'welcome', direction: 'left' }, initialWidth: defaultDiscussWidth(api.width) });
  api.addPanel({ ...panelOptions('inspector'), position: { referencePanel: 'welcome', direction: 'right' }, initialWidth: ZONE_SIZES.right });
  api.addPanel({ ...panelOptions('preview'), position: { referencePanel: 'inspector', direction: 'below' } });
  for (const id of ['explorer', 'library'] as const) {
    api.addPanel({ ...panelOptions(id), position: { referencePanel: 'preview', direction: 'within' }, inactive: true });
  }
  api.addPanel({ ...panelOptions('problems'), position: { referencePanel: 'welcome', direction: 'below' }, initialHeight: defaultBottomHeight(api.height) });
  for (const id of ['compiles', 'history'] as const) {
    api.addPanel({ ...panelOptions(id), position: { referencePanel: 'problems', direction: 'within' }, inactive: true });
  }
  api.getPanel('welcome')?.api.setActive();
  runHooks(defaultLayoutHooks, api);
}
