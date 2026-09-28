/**
 * The docking workbench (spec §7.1): dockview with our panel registry, theme and persisted layout.
 * Registers its dockview api with state/workbench.ts so the rest of the app can open editors etc.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Box } from '@mui/material';
import { DockviewReact, type DockviewApi, type DockviewReadyEvent } from 'dockview-react';
import { useUi } from '../state/ui';
import { attachDockApi, installDocSync, noteActivePanel, noteRemovedPanel } from '../state/workbench';
import { dockviewTheme } from '../theme';
import { dockComponents, tabComponents, Watermark } from './panels';
import { restoreLayout, writeLayout } from './persistence';

/** Debounce for writing the layout to localStorage. */
export const LAYOUT_SAVE_DELAY_MS = 300;

export function Workbench() {
  const mode = useUi((s) => s.themeMode);
  const theme = useMemo(() => dockviewTheme(mode), [mode]);
  const cleanup = useRef<Array<() => void>>([]);

  const onReady = useCallback((event: DockviewReadyEvent) => {
    const api: DockviewApi = event.api;
    restoreLayout(api);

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
    ];
    const offDocSync = installDocSync();
    window.addEventListener('pagehide', flush);
    cleanup.current.push(() => {
      window.removeEventListener('pagehide', flush);
      flush();
      for (const s of subs) s.dispose();
      offDocSync();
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
    <Box data-testid="workbench" sx={{ height: '100%', width: '100%', bgcolor: 'vg.editor' }}>
      <DockviewReact
        theme={theme}
        components={dockComponents}
        tabComponents={tabComponents}
        watermarkComponent={Watermark}
        onReady={onReady}
        noPanelsOverlay="watermark"
        getTabContextMenuItems={() => ['close', 'closeOthers', 'closeAll', 'separator', 'maximize', 'float']}
      />
    </Box>
  );
}
