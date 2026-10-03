/**
 * App shell: theme, menu bar, docking workbench, status bar and the global overlays
 * (dialogs, toasts, command palette, quick open, shortcuts, tutorial; *(M7)* the cloud session dialog,
 * *(Publishing, spec §13.13)* the Publish dialog and *(M7, zip; spec §13.15)* the Download .zip dialog — a lazy chunk
 * mounted only on a hosted page once its command ran, `cloud/zipLoader.ts`).
 */
import { lazy, Suspense, useEffect, useMemo } from 'react';
import { Alert, Box, Button, CssBaseline, GlobalStyles, LinearProgress } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { AttachmentsHost } from './attachments/AttachmentsHost';
import { CloudBanner } from './cloud/CloudBanner';
import { useHosted, useHostedPage } from './cloud/hosted';
import { PublishDialog } from './cloud/PublishDialog';
import { SessionDialog } from './cloud/SessionDialog';
import { useCloudSession } from './cloud/session';
import { useZipChunk } from './cloud/zipLoader';
import { CommandPalette } from './commands/CommandPalette';
import { QuickOpen } from './commands/QuickOpen';
import { DialogHost } from './dialogs/DialogHost';
import { ShortcutsDialog } from './help/ShortcutsDialog';
import { MenuBar } from './layout/MenuBar';
import { StatusBar } from './layout/StatusBar';
import { Workbench } from './layout/Workbench';
import { Toasts } from './notifications/Toasts';
import { useStore } from './state/store';
import { isHostedPage } from './api/client';
import { useUi } from './state/ui';
import { createAppTheme, dockviewGlobalStyles } from './theme';
import { TutorialOverlay } from './tutorial';

/** *(M7, zip)* The Download .zip dialog's host: its own chunk, never fetched in local mode (spec §13.15). */
const ZipDownloadHost = lazy(() => import('./cloud/zip/ZipDownloadHost'));

/** Mounts the lazy Download .zip dialog on a hosted page once `cloud.downloadZip` ran there. */
function LazyZipDownload() {
  const wanted = useZipChunk((s) => s.wanted);
  const hostedPage = useHostedPage();
  if (!wanted || !hostedPage) return null;
  return (
    <Suspense fallback={null}>
      <ZipDownloadHost />
    </Suspense>
  );
}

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

/** *(M7)* What to do when the project cannot be loaded: start halugraph again (local) or reload (cloud). */
export function loadErrorAdvice(hosted: boolean): string {
  return hosted ? 'Lost the connection to your workspace — reload the page.' : 'Is halugraph still running?';
}

/** Loading indicator / "server unreachable" banner above the workbench. */
function ConnectionBanner() {
  const ready = useStore((s) => s.ready);
  const loadError = useStore((s) => s.loadError);
  const hosted = useHosted() !== null;
  // *(M7)* a cloud page carries the storage-scope meta before the project loads (spec §13.6)
  const hostedPage = hosted || isHostedPage();
  const ended = useCloudSession((s) => s.ended);
  if (ready || ended) return null;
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
      Cannot load the project: {loadError}. {loadErrorAdvice(hostedPage)}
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
        <CloudBanner />
        <Box component="main" sx={{ flex: 1, minHeight: 0, position: 'relative' }}>
          <Workbench />
        </Box>
        <StatusBar />
      </Box>
      <DialogHost />
      <SessionDialog />
      <PublishDialog />
      <LazyZipDownload />
      <AttachmentsHost />
      <Toasts />
      <CommandPalette />
      <QuickOpen />
      <ShortcutsDialog />
      <TutorialOverlay />
    </ThemeProvider>
  );
}
