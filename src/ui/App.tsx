/**
 * App shell: theme, menu bar, docking workbench, status bar and the global overlays
 * (dialogs, toasts, command palette, quick open, shortcuts, tutorial).
 */
import { useEffect, useMemo } from 'react';
import { Alert, Box, Button, CssBaseline, GlobalStyles, LinearProgress } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { AttachmentsHost } from './attachments/AttachmentsHost';
import { CommandPalette } from './commands/CommandPalette';
import { QuickOpen } from './commands/QuickOpen';
import { DialogHost } from './dialogs/DialogHost';
import { ShortcutsDialog } from './help/ShortcutsDialog';
import { MenuBar } from './layout/MenuBar';
import { StatusBar } from './layout/StatusBar';
import { Workbench } from './layout/Workbench';
import { Toasts } from './notifications/Toasts';
import { useStore } from './state/store';
import { useUi } from './state/ui';
import { createAppTheme, dockviewGlobalStyles } from './theme';
import { TutorialOverlay } from './tutorial';

/** Browser tab title: "● project — halugraph" (dot = unsaved changes). */
export function documentTitle(projectName: string, dirty: boolean): string {
  const name = projectName.trim();
  return `${dirty ? '● ' : ''}${name ? `${name} — halugraph` : 'halugraph'}`;
}

function useDocumentTitle() {
  const name = useStore((s) => s.hlg?.name ?? '');
  const dirty = useStore((s) => s.isDirty());
  useEffect(() => {
    document.title = documentTitle(name, dirty);
  }, [name, dirty]);
}

/** Loading indicator / "server unreachable" banner above the workbench. */
function ConnectionBanner() {
  const ready = useStore((s) => s.ready);
  const loadError = useStore((s) => s.loadError);
  if (ready) return null;
  if (!loadError) return <LinearProgress aria-label="Loading project" sx={{ flexShrink: 0 }} />;
  return (
    <Alert
      severity="error"
      variant="filled"
      sx={{ borderRadius: 0, py: 0, flexShrink: 0 }}
      action={
        <Button color="inherit" size="small" onClick={() => void useStore.getState().init()}>
          Retry
        </Button>
      }
    >
      Cannot load the project: {loadError}. Is halugraph still running?
    </Alert>
  );
}

export function App() {
  const mode = useUi((s) => s.themeMode);
  const theme = useMemo(() => createAppTheme(mode), [mode]);
  const dockStyles = useMemo(() => dockviewGlobalStyles(theme), [theme]);
  useDocumentTitle();
  useEffect(() => {
    // index.html paints the initial background before React mounts; keep it in sync with the theme.
    document.documentElement.style.background = theme.palette.hlg.editor;
  }, [theme]);

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline enableColorScheme />
      <GlobalStyles styles={dockStyles} />
      <Box
        data-theme={mode}
        sx={{ height: '100vh', display: 'flex', flexDirection: 'column', bgcolor: 'hlg.editor', color: 'text.primary', overflow: 'hidden' }}
      >
        <MenuBar />
        <ConnectionBanner />
        <Box component="main" sx={{ flex: 1, minHeight: 0, position: 'relative' }}>
          <Workbench />
        </Box>
        <StatusBar />
      </Box>
      <DialogHost />
      <AttachmentsHost />
      <Toasts />
      <CommandPalette />
      <QuickOpen />
      <ShortcutsDialog />
      <TutorialOverlay />
    </ThemeProvider>
  );
}
