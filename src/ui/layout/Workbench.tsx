/**
 * The docking workbench (spec §7.1): dockview with our panel registry, theme and persisted layout.
 * Registers its dockview api with state/workbench.ts so the rest of the app can open editors etc.
 */
import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { Box } from '@mui/material';
import { DockviewReact, type DockviewApi, type DockviewReadyEvent, type GetTabContextMenuItemsParams } from 'dockview-react';
import { useUi } from '../state/ui';
import { attachDockApi, installDocSync, noteActivePanel, noteRemovedPanel } from '../state/workbench';
import { installTerminals, closeTerminal } from '../terminal/terminals';
import { dockviewTheme } from '../theme';
import { dockComponents, tabComponents, Watermark } from './panels';
import { restoreLayout, writeLayout } from './persistence';
import { parseTerminalPanelId } from './panelIds';
import { ensurePanelRenderer } from './placement';

/** Debounce for writing the layout to localStorage. */
export const LAYOUT_SAVE_DELAY_MS = 300;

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

  const onReady = useCallback((event: DockviewReadyEvent) => {
    const api: DockviewApi = event.api;
    restoreLayout(api);
    for (const p of api.panels) ensurePanelRenderer(p);

    let timer: ReturnType<typeof setTimeout> | null = null;
    const write = () => {
      if (api.panels.length > 0) writeLayout(api.toJSON());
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
    window.addEventListener('pagehide', flush);
    cleanup.current.push(() => {
      window.removeEventListener('pagehide', flush);
      flush();
      for (const s of subs) s.dispose();
      offDocSync();
      offTerminals();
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
    <Box data-testid="workbench" sx={{ height: '100%', width: '100%', bgcolor: 'hlg.editor' }}>
      <DockviewReact
        theme={theme}
        components={dockComponents}
        tabComponents={tabComponents}
        watermarkComponent={Watermark}
        onReady={onReady}
        noPanelsOverlay="watermark"
        getTabContextMenuItems={getTabContextMenuItems}
      />
    </Box>
  );
});
