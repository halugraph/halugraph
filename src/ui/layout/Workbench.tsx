/**
 * The docking workbench (spec §7.1): dockview with our panel registry, theme and persisted layout.
 * Registers its dockview api with state/workbench.ts so the rest of the app can open editors etc.
 * Installs the bottom panel's auto-collapse (`bottomPanel.ts`): a collapsed bottom area is saved at its expanded
 * height, and its tab strip looks unselected. The bottom area's strip shows the pin at its far right
 * (`BottomPanelPin`), a strip with a terminal in front its Hide button (`StripActions`, dockview's right header-actions slot; a
 * module-level component, so the prop stays stable).
 * The main area never collapses (`mainArea.ts`): an empty one shows its placeholder (`MainAreaPlaceholder`, dockview's
 * watermark of an empty group) without a tab strip.
 * *(chat first)* It follows `state/view.ts`: another arrangement rebuilds the dock (`arrange.ts`), a part of the simple
 * view is added or removed. Only the full editor's layout is written; the phone form has neither the bottom panel's
 * auto-collapse nor a build that shows itself (`installBuildReveal` marks its Preview button), and `phone/shell.ts` hears
 * which panel is on screen there.
 */
import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { Box } from '@mui/material';
import { DockviewReact, type DockviewApi, type DockviewReadyEvent, type GetTabContextMenuItemsParams } from 'dockview-react';
import { useStore } from '../state/store';
import { useUi } from '../state/ui';
import { arrangementOf, useView, type Part } from '../state/view';
import { attachDockApi, installDocSync, noteActivePanel, noteRemovedPanel } from '../state/workbench';
import { STRIP_CONTAINER } from '../terminal/HideTerminalButton';
import { installTerminals, closeTerminal } from '../terminal/terminals';
import { dockviewTheme } from '../theme';
import { dockComponents, tabComponents } from './panels';
import { installMainArea } from './mainArea';
import { MainAreaWatermark } from './MainAreaPlaceholder';
import { restoreLayout, writeLayout } from './persistence';
import { applyArrangement, isArranging, stripHidden, syncSimpleParts } from './arrange';
import { editorId, parseEditorId, parseTerminalPanelId } from './panelIds';
import { notePhonePanel } from './phone/shell';
import { STACKED_BELOW, ensurePanelRenderer } from './placement';
import { COLLAPSED_CLASS, installBottomPanel, type BottomPanelController } from './bottomPanel';
import { installBuildReveal } from './revealBuild';
import { StripActions } from './StripActions';

/** Debounce for writing the layout to localStorage. */
export const LAYOUT_SAVE_DELAY_MS = 300;

/**
 * The workbench root; a collapsed bottom strip (auto-collapse) shows its tabs unselected — its panel is not
 * on screen — and has no line under them (it sits on the status bar).
 */
const ROOT_SX = {
  height: '100%',
  width: '100%',
  bgcolor: 'hlg.editor',
  // dockview colours the shown tab through these variables: give it the hidden tabs' colours
  [`& .${COLLAPSED_CLASS}`]: {
    '--dv-activegroup-visiblepanel-tab-background-color': 'var(--dv-activegroup-hiddenpanel-tab-background-color)',
    '--dv-inactivegroup-visiblepanel-tab-background-color': 'var(--dv-inactivegroup-hiddenpanel-tab-background-color)',
    '--dv-activegroup-visiblepanel-tab-color': 'var(--dv-activegroup-hiddenpanel-tab-color)',
    '--dv-inactivegroup-visiblepanel-tab-color': 'var(--dv-inactivegroup-hiddenpanel-tab-color)',
  },
  [`& .${COLLAPSED_CLASS}.dv-groupview > .dv-tabs-and-actions-container`]: { borderBottomColor: 'transparent' },
  [`& .${COLLAPSED_CLASS}.dv-groupview > .dv-tabs-and-actions-container .dv-tab.dv-active-tab`]: { boxShadow: 'none' },
  // HideTerminalButton leaves out its word on a narrow one
  '& .dv-tabs-and-actions-container': { container: `${STRIP_CONTAINER} / inline-size` },
  // the conversation alone (simple view): a readable column in the middle
  '&[data-chat-alone] .hlg-panel[data-panel="agent"] > *': { width: '100%', maxWidth: 720, mx: 'auto' },
} as const;

/** After a rebuild: `activeGraph` follows the shown tab; in the full editor it never names a graph without a tab. */
function settleActiveGraph(api: DockviewApi): void {
  noteActivePanel(api.activePanel);
  const { activeGraph, setActiveGraph } = useStore.getState();
  if (activeGraph === null || api.getPanel(editorId('graph', activeGraph))) return;
  const tab = api.panels.map((p) => parseEditorId(p.id)).find((e) => e?.kind === 'graph');
  setActiveGraph(tab?.name ?? null);
}

type TabMenuItem = 'close' | 'closeOthers' | 'closeAll' | 'separator' | 'maximize' | 'float' | { label: string; action: () => void };
/**
 * Tab right-click menu (a module constant: a new function per render would make dockview re-lay out).
 * *(M5)* A terminal tab's Close goes through `closeTerminal` (asks while the process runs).
 */
export const getTabContextMenuItems = ({ panel }: Pick<GetTabContextMenuItemsParams, 'panel'>): TabMenuItem[] => {
  const session = parseTerminalPanelId(panel.id);
  if (session) return [{ label: 'Close terminal', action: () => void closeTerminal(session) }, 'closeOthers', 'closeAll', 'separator', 'maximize', 'float'];
  return ['close', 'closeOthers', 'closeAll', 'separator', 'maximize', 'float'];
};

/**
 * The workbench. Memoized (it has no props): App re-renders (dirty flag, busy state …) must not reach
 * DockviewReact, which pushes every prop whose identity changed into dockview (updateOptions → a full
 * layout with forced reflow). Every prop below is stable; only a theme change updates dockview.
 */
export const Workbench = memo(function Workbench() {
  const mode = useUi((s) => s.themeMode);
  const theme = useMemo(() => dockviewTheme(mode), [mode]);
  const cleanup = useRef<Array<() => void>>([]);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const onReady = useCallback((event: DockviewReadyEvent) => {
    const api: DockviewApi = event.api;
    const root = rootRef.current ?? document.body;
    let applied = arrangementOf(useView.getState());
    if (applied === 'full') restoreLayout(api);
    else applyArrangement(api, applied, useView.getState().shown);
    const offMainArea = installMainArea(api, {
      keepsEmpty: () => applied === 'full' || (applied === 'simple' && useView.getState().shown.includes('graph')),
      stripHidden: (group) => stripHidden(applied, group),
    });
    for (const p of api.panels) ensurePanelRenderer(p);

    let bottom: BottomPanelController | null = null;
    let offBuildReveal = () => {};
    const installAreas = () => {
      offBuildReveal = installBuildReveal(api);
      if (applied !== 'phone') bottom = installBottomPanel(api, root);
    };
    const removeAreas = () => {
      bottom?.dispose();
      bottom = null;
      offBuildReveal();
      offBuildReveal = () => {};
    };
    installAreas();

    let timer: ReturnType<typeof setTimeout> | null = null;
    const write = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (applied !== 'full' || api.panels.length === 0) return;
      const layout = api.toJSON();
      writeLayout(bottom ? bottom.layoutForSave(layout) : layout);
    };
    const save = () => {
      if (applied !== 'full') return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(write, LAYOUT_SAVE_DELAY_MS);
    };
    /** Write a pending (debounced) save now — the page is going away. */
    const flush = () => {
      if (timer) write();
    };

    /** The one group of the phone form shows one panel. */
    const noteScreen = () => notePhonePanel((applied === 'phone' && api.groups[0]?.activePanel?.id) || 'agent');
    const markRoot = () => {
      root.setAttribute('data-arrangement', applied);
      root.toggleAttribute('data-chat-alone', applied === 'simple' && api.groups.length === 1);
    };
    const rebuild = () => {
      write(); // the full editor's layout as it is now: a change may not have been reported yet
      removeAreas();
      const from = applied;
      const { shown } = useView.getState();
      applied = arrangementOf(useView.getState());
      applyArrangement(api, applied, shown, from);
      installAreas();
      if (applied === 'full') settleActiveGraph(api);
      markRoot();
      noteScreen();
    };
    const syncParts = (shown: readonly Part[], before: readonly Part[]) => {
      // a resize can be the reason: dockview hears of it later than the window
      if (root.clientWidth > 0 && root.clientHeight > 0) api.layout(root.clientWidth, root.clientHeight);
      syncSimpleParts(api, shown, before);
    };
    const offView = useView.subscribe((s, prev) => {
      if (arrangementOf(s) !== applied) rebuild();
      else if (applied === 'simple' && s.shown !== prev.shown) syncParts(s.shown, prev.shown);
    });
    let stacked = window.innerWidth < STACKED_BELOW;
    const onResize = () => {
      const now = window.innerWidth < STACKED_BELOW;
      if (now === stacked) return;
      stacked = now;
      if (applied !== 'simple' || api.groups.length === 1) return;
      if (root.clientWidth > 0 && root.clientHeight > 0) api.layout(root.clientWidth, root.clientHeight);
      rebuild();
    };
    window.addEventListener('resize', onResize);

    const subs = [
      api.onDidLayoutChange(save),
      api.onDidActivePanelChange((e) => {
        if (isArranging()) return;
        noteActivePanel(e.panel);
        noteScreen();
      }),
      api.onDidRemovePanel((p) => {
        if (isArranging()) return; // a graph hidden with its part stays the active one: showing it again opens it
        noteRemovedPanel(p);
        if (p.id !== 'preview') return;
        queueMicrotask(() => {
          // closed by its tab (not moved): the part is off
          if (applied === 'simple' && !api.getPanel('preview') && useView.getState().shown.includes('preview')) useView.getState().setPart('preview', false);
        });
      }),
      api.onDidAddPanel((p) => ensurePanelRenderer(p)),
      api.onDidAddGroup(markRoot),
      api.onDidRemoveGroup(markRoot),
    ];
    const offDocSync = installDocSync();
    const offTerminals = installTerminals(api);
    markRoot();
    noteScreen();
    window.addEventListener('pagehide', flush);
    cleanup.current.push(() => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('resize', onResize);
      offView();
      flush();
      removeAreas();
      offMainArea();
      for (const s of subs) s.dispose();
      offDocSync();
      offTerminals();
      attachDockApi(null);
    });
    noteActivePanel(api.activePanel);
    attachDockApi(api, rebuild);
  }, []);

  useEffect(
    () => () => {
      for (const fn of cleanup.current) fn();
      cleanup.current = [];
    },
    [],
  );

  return (
    <Box data-testid="workbench" ref={rootRef} sx={ROOT_SX}>
      <DockviewReact
        theme={theme}
        components={dockComponents}
        tabComponents={tabComponents}
        watermarkComponent={MainAreaWatermark}
        onReady={onReady}
        noPanelsOverlay="watermark"
        getTabContextMenuItems={getTabContextMenuItems}
        rightHeaderActionsComponent={StripActions}
      />
    </Box>
  );
});
