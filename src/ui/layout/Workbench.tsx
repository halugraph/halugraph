/**
 * The docking workbench (spec §7.1): dockview with our panel registry, theme and persisted layout.
 * Registers its dockview api with state/workbench.ts so the rest of the app can open editors etc.
 * Installs the bottom panel's auto-collapse (`bottomPanel.ts`): a collapsed bottom area is saved at its expanded
 * height, and its tab strip looks unselected. The bottom area's strip shows the pin at its far right
 * (`BottomPanelPin`, dockview's right header-actions slot; a module-level component, so the prop stays stable).
 * The main area never collapses (`mainArea.ts`): an empty one shows its placeholder (`MainAreaPlaceholder`, dockview's
 * watermark of an empty group) without a tab strip.
 */
import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { Box } from '@mui/material';
import { DockviewReact, type DockviewApi, type DockviewReadyEvent, type GetTabContextMenuItemsParams } from 'dockview-react';
import { useUi } from '../state/ui';
import { attachDockApi, installDocSync, noteActivePanel, noteRemovedPanel } from '../state/workbench';
import { installTerminals, closeTerminal } from '../terminal/terminals';
import { dockviewTheme } from '../theme';
import { dockComponents, tabComponents } from './panels';
import { installMainArea } from './mainArea';
import { MainAreaWatermark } from './MainAreaPlaceholder';
import { restoreLayout, writeLayout } from './persistence';
import { parseTerminalPanelId } from './panelIds';
import { ensurePanelRenderer } from './placement';
import { COLLAPSED_CLASS, installBottomPanel } from './bottomPanel';
import { installBuildReveal } from './revealBuild';
import { BottomPanelPin } from './BottomPanelPin';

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
} as const;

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
    restoreLayout(api);
    const offMainArea = installMainArea(api);
    for (const p of api.panels) ensurePanelRenderer(p);
    const bottom = installBottomPanel(api, rootRef.current ?? document.body);

    let timer: ReturnType<typeof setTimeout> | null = null;
    const write = () => {
      if (api.panels.length > 0) writeLayout(bottom.layoutForSave(api.toJSON()));
    };
    const save = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        write();
      }, LAYOUT_SAVE_DELAY_MS);
    };
    /** Write a pending (debounced) save now — the page is going away. */
    const flush = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
      write();
    };
    const subs = [
      api.onDidLayoutChange(save),
      api.onDidActivePanelChange((e) => noteActivePanel(e.panel)),
      api.onDidRemovePanel((p) => noteRemovedPanel(p)),
      api.onDidAddPanel((p) => ensurePanelRenderer(p)),
    ];
    const offDocSync = installDocSync();
    const offTerminals = installTerminals(api);
    const offBuildReveal = installBuildReveal(api);
    window.addEventListener('pagehide', flush);
    cleanup.current.push(() => {
      window.removeEventListener('pagehide', flush);
      flush();
      bottom.dispose();
      offMainArea();
      for (const s of subs) s.dispose();
      offDocSync();
      offTerminals();
      offBuildReveal();
      attachDockApi(null);
    });
    noteActivePanel(api.activePanel);
    attachDockApi(api);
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
        rightHeaderActionsComponent={BottomPanelPin}
      />
    </Box>
  );
});
