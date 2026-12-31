/**
 * *(chat first, spec §7.1)* The three arrangements of the one dock (`state/view.ts`): `full`, the editor with the user's
 * saved layout; `simple`, the conversation and the parts shown beside it; `phone`, one group without tab strips.
 *
 * Changing the arrangement rebuilds the dock ({@link applyArrangement}): terminals are detached and keep running, a
 * running app in the Preview loads again. Showing or hiding a part of the simple view does not rebuild
 * ({@link syncSimpleParts}): the app in the Preview keeps running. Only `full` reads the saved layout; the Workbench
 * writes it only in `full`.
 */
import type { DockviewApi, DockviewGroupPanel, IDockviewPanel } from 'dockview-react';
import { useStore } from '../state/store';
import { ONE_PART_BELOW, graphToOpen, programToOpen, type Arrangement, type Part } from '../state/view';
import { attachTerminals, detachTerminals, keepTerminals } from '../terminal/terminals';
import { keepFocus } from './keepFocus';
import { editorId, parseEditorId, type EditorKind } from './panelIds';
import { restoreLayout } from './persistence';
import { STACKED_BELOW, defaultDiscussWidth, dockWidth, openEditorIn, panelOptions, showPanelIn, simpleChatWidth, simpleRightWidth, ZONE_SIZES } from './placement';

let arranging = false;

/** Whether the dock is being rearranged now: panels come and go, and none of it is the user's doing. */
export const isArranging = (): boolean => arranging;

/** Run `fn` as a rearrangement. An element that had the keyboard and is still there has it afterwards. */
function rearranging(fn: () => void): void {
  const outer = arranging;
  const focused = document.activeElement;
  arranging = true;
  try {
    fn();
  } finally {
    arranging = outer;
  }
  if (focused instanceof HTMLElement && focused !== document.body && focused.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

/** Whether `arrangement` hides the tab strip of `group`: every one on a phone, the conversation's in the simple view. */
export function stripHidden(arrangement: Arrangement, group: Pick<DockviewGroupPanel, 'panels'>): boolean {
  if (arrangement === 'phone') return true;
  return arrangement === 'simple' && group.panels.length === 1 && group.panels[0].id === 'agent';
}

interface OpenEditor {
  kind: EditorKind;
  name: string;
}
const editorsOf = (api: DockviewApi): OpenEditor[] => api.panels.map((p) => parseEditorId(p.id)).filter((e): e is OpenEditor => e !== null);
/** The tabs of the part 'graph': graphs and *(atto view)* programs. */
const isGraphKind = (kind: EditorKind | undefined): boolean => kind === 'graph' || kind === 'atto';
const graphTabs = (api: DockviewApi): IDockviewPanel[] => api.panels.filter((p) => isGraphKind(parseEditorId(p.id)?.kind));

/** Show a panel without making its group the active one. */
function addQuietly(api: DockviewApi, id: 'inspector' | 'preview'): void {
  const active = api.activePanel;
  showPanelIn(api, id);
  if (active && api.getPanel(active.id) === active) active.api.setActive();
}

/** The starting sizes of the simple view with `shown`. */
function sizeSimple(api: DockviewApi, shown: readonly Part[]): void {
  const width = dockWidth();
  if (shown.length === 0 || width < STACKED_BELOW) return;
  const both = shown.length > 1;
  api.getPanel('agent')?.group.api.setSize({ width: both ? defaultDiscussWidth(width) : simpleChatWidth(width) });
  if (both) api.getPanel('preview')?.group.api.setSize({ width: simpleRightWidth(width) });
  else if (shown[0] === 'graph' && width >= ONE_PART_BELOW) api.getPanel('inspector')?.group.api.setSize({ width: ZONE_SIZES.right });
}

/**
 * Bring the dock from the parts `before` to `shown`: adds and removes panels, never rebuilds. What the user closed or
 * opened besides stays as it is.
 */
export function syncSimpleParts(api: DockviewApi, shown: readonly Part[], before: readonly Part[] = []): void {
  rearranging(() => {
    if (!shown.includes('preview')) api.getPanel('preview')?.api.close();
    if (!shown.includes('graph')) {
      for (const tab of graphTabs(api)) tab.api.close();
      api.getPanel('inspector')?.api.close();
      for (const g of [...api.groups]) if (g.panels.length === 0) api.removeGroup(g);
    }
    if (shown.includes('graph') && !before.includes('graph')) {
      if (graphTabs(api).length === 0) {
        const program = programToOpen(useStore.getState());
        if (program !== null) openEditorIn(api, 'atto', program);
        else openEditorIn(api, 'graph', graphToOpen(useStore.getState()));
      }
      // the Inspector knows graphs only
      if (dockWidth() >= STACKED_BELOW && graphTabs(api).some((p) => parseEditorId(p.id)?.kind === 'graph')) addQuietly(api, 'inspector'); // stacked, it would leave the conversation no room
    }
    if (shown.includes('preview') && !before.includes('preview')) addQuietly(api, 'preview');
    sizeSimple(api, shown);
  });
}

/** The conversation, and the parts beside it. `api` is empty. */
export function buildSimpleLayout(api: DockviewApi, shown: readonly Part[]): void {
  api.addPanel(panelOptions('agent'));
  syncSimpleParts(api, shown);
}

/** One group with the conversation; everything opened later joins it (`placement.ts` `zonePosition`). `api` is empty. */
export function buildPhoneLayout(api: DockviewApi): void {
  api.addPanel(panelOptions('agent'));
}

/**
 * Build the dock as `a`; `useView` already says so. Open editors come back where there is room for them: not in the
 * simple view without its graph, unless they were open there. The same arrangement built again keeps its terminals. A
 * resized window can change the form while somebody types: the same field of the new form goes on (`keepFocus.ts`).
 */
export function applyArrangement(api: DockviewApi, a: Arrangement, shown: readonly Part[], from: Arrangement | null = null): void {
  const refocus = from !== null && a !== from && (a === 'phone' || from === 'phone') ? keepFocus() : null;
  rearranging(() => {
    const former = api.activePanel?.id ?? null;
    const editors = editorsOf(api).filter((e) => a !== 'simple' || shown.includes('graph') || (from === 'simple' && !isGraphKind(e.kind)));
    const showTerminals = a !== 'full' && a === from ? keepTerminals(api) : null;
    detachTerminals(api);
    api.clear();
    if (a === 'full') {
      restoreLayout(api);
      attachTerminals(api);
    } else if (a === 'phone') buildPhoneLayout(api);
    else buildSimpleLayout(api, []);
    for (const e of editors) if (!api.getPanel(editorId(e.kind, e.name))) openEditorIn(api, e.kind, e.name);
    if (a === 'simple') syncSimpleParts(api, shown);
    showTerminals?.();
    if (former && (a !== 'full' || parseEditorId(former))) api.getPanel(former)?.api.setActive();
  });
  refocus?.();
}
