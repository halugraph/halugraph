/**
 * Where panels and editors go in the dockview grid: the default layout (spec §7.1) and the rules
 * for re-adding a closed panel to its zone or opening an editor in the editor area.
 */
import type { AddPanelOptions, DockviewApi, DockviewGroupPanel, IDockviewPanel } from 'dockview-react';
import {
  PANEL_IDS,
  PANEL_META,
  TERMINAL_COMPONENT,
  TERMINAL_PLACEHOLDER_ID,
  editorId,
  editorTitle,
  isEditorAreaId,
  isTerminalPanelId,
  parseTerminalPanelId,
  terminalPanelId,
  type EditorKind,
  type PanelId,
  type Zone,
} from './panelIds';

/** Initial sizes (px) of the side columns / bottom row. */
export const ZONE_SIZES = { left: 260, right: 330, bottom: 220 } as const;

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
 * The group editors open in: the group of the most recently focused editor (if it still exists),
 * else the group of any open editor / the welcome page.
 */
export function findEditorGroup(api: DockviewApi, preferredGroupId?: string | null): DockviewGroupPanel | undefined {
  if (preferredGroupId) {
    const g = api.groups.find((x) => x.id === preferredGroupId);
    if (g && g.panels.some((p) => isEditorAreaId(p.id))) return g;
  }
  const active = api.activePanel;
  if (active && isEditorAreaId(active.id)) return active.group;
  return api.panels.find((p) => isEditorAreaId(p.id))?.group;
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
        size: { initialHeight: ZONE_SIZES.bottom },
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
  api.addPanel(panelOptions('welcome'));
  api.addPanel({ ...panelOptions('explorer'), position: { referencePanel: 'welcome', direction: 'left' }, initialWidth: ZONE_SIZES.left });
  api.addPanel({ ...panelOptions('library'), position: { referencePanel: 'explorer', direction: 'within' }, inactive: true });
  api.addPanel({ ...panelOptions('inspector'), position: { referencePanel: 'welcome', direction: 'right' }, initialWidth: ZONE_SIZES.right });
  api.addPanel({ ...panelOptions('preview'), position: { referencePanel: 'inspector', direction: 'below' } });
  api.addPanel({ ...panelOptions('problems'), position: { referencePanel: 'welcome', direction: 'below' }, initialHeight: ZONE_SIZES.bottom });
  for (const id of ['agent', 'compiles', 'history'] as const) {
    api.addPanel({ ...panelOptions(id), position: { referencePanel: 'problems', direction: 'within' }, inactive: true });
  }
  api.getPanel('explorer')?.api.setActive();
  api.getPanel('welcome')?.api.setActive();
  for (const fn of [...defaultLayoutHooks]) {
    try {
      fn(api);
    } catch (e) {
      console.error('vibegraph: default layout hook failed', e);
    }
  }
}
