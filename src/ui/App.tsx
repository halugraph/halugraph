/**
 * App shell: theme, menu bar, docking workbench, status bar and the global overlays
 * (dialogs, toasts, command palette, quick open, shortcuts, tutorial; *(M7)* the cloud session dialog,
 * *(Publishing, spec §13.13)* the Publish dialog and *(M7, zip; spec §13.15)* the Download .zip dialog — a lazy chunk
 * mounted only on a hosted page once its command ran, `cloud/zipLoader.ts`).
 * *(chat first, spec §7.1)* In the simple view a small top bar replaces the menu bar and the status bar goes; the toasts
 * that once lived in the status bar are watched here. The workbench appears once the project's view is decided.
 * *(mobile first)* The phone form has its own bars (`layout/phone/`): a top bar by screen, the toasts in a line of their own
 * below it, and the bottom bar.
 */
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Box, Button, CssBaseline, GlobalStyles, LinearProgress } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { BRAND, say } from './brand';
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
import { useAiStoppedWatch } from './launcher/AiStoppedNotice';
import { useAutoStartWatch } from './launcher/autoStart';
import { MenuBar } from './layout/MenuBar';
import { phoneGlobalStyles, phoneMiddleSx, phoneRootSx } from './layout/phone/look';
import { PhoneBar } from './layout/phone/PhoneBar';
import { PhoneLayoutDialog } from './layout/phone/PhoneLayoutSettings';
import { PhoneGuide } from './panels/agent/GuideCard';
import { PhoneShell } from './layout/phone/PhoneShell';
import { usePhonePage } from './layout/phone/page';
import { SimpleBar } from './layout/SimpleBar';
import { StatusBar, useUpdateNotice } from './layout/StatusBar';
import { Workbench } from './layout/Workbench';
import { Toasts } from './notifications/Toasts';
import { installFollow } from './state/follow';
import { useStore } from './state/store';
import { isHostedPage } from './api/client';
import { useUi } from './state/ui';
import { installView, startView, useView } from './state/view';
import { createAppTheme, dockviewGlobalStyles } from './theme';
import { TutorialOverlay, stopTutorial, useTutorial } from './tutorial';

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
  return `${dirty ? '● ' : ''}${name ? `${name} — ${BRAND.name}` : BRAND.name}`;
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
  return hosted ? 'Lost the connection to your workspace — reload the page.' : say('Is halugraph still running?');
}

/** Loading indicator / "server unreachable" banner above the workbench. */
function ConnectionBanner() {
  const ready = useStore((s) => s.ready);
  const loadError = useStore((s) => s.loadError);
  const hosted = useHosted() !== null;
  // *(M7)* a cloud page carries the storage-scope meta before the project loads (spec §13.6)
  const hostedPage = hosted || isHostedPage();
  const ended = useCloudSession((s) => s.ended);
  const decided = useView((s) => s.view !== null);
  if ((ready && decided) || ended) return null;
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

/** How long a loaded project may take to say its state before the full editor opens without it (ms). */
export const VIEW_WAIT_MS = 3000;

/** Decides the project's view, and follows it. Returns whether the workbench can be shown. */
function useViewStart(): boolean {
  const ready = useStore((s) => s.ready);
  const known = useStore((s) => s.server !== null);
  const loadError = useStore((s) => s.loadError !== null);
  const decided = useView((s) => s.view !== null);
  const phone = useView((s) => s.form === 'phone');
  // in the phone form a tour that was begun waits (tutorial/TutorialOverlay.tsx)
  const touring = useTutorial((s) => s.status === 'running' && s.chapter === 'tour') && !phone;
  useEffect(() => installView(), []);
  useEffect(() => installFollow(), []);
  useEffect(() => {
    if (!ready || decided) return;
    if (known) {
      startView();
      return;
    }
    const timer = setTimeout(startView, VIEW_WAIT_MS);
    return () => clearTimeout(timer);
  }, [ready, known, decided]);
  useEffect(() => {
    if (!touring || !decided) return;
    // the tour points at the full editor: there without remembering it, and back when the tour ends
    const from = useView.getState().view;
    if (from === 'simple') useView.setState({ view: 'full' });
    const off = useView.subscribe((s) => {
      if (s.view === 'simple') stopTutorial();
    });
    return () => {
      off();
      if (from === 'simple') useView.setState({ view: from });
    };
  }, [touring, decided]);
  // a project that could not be loaded shows the full editor under its banner, also while it is tried again
  const [open, setOpen] = useState(false);
  if (!open && (decided || loadError)) setOpen(true);
  return open || decided || loadError;
}

/**
 * After a switch the user made: the control that had the keyboard is gone with its bar, so the one that leads back gets it
 * (unless something else has it by then), and screen readers hear the new view. Returns the announcement.
 */
function useViewSwitch(simple: boolean, phone: boolean): string {
  const [said, setSaid] = useState('');
  const decided = useView((s) => s.view !== null);
  const last = useRef<boolean | null>(null);
  useEffect(() => {
    if (!decided) return;
    const before = last.current;
    last.current = simple;
    if (before === null || before === simple || phone) return; // on a phone the switch stays where it is, and says it
    setSaid(simple ? 'Simple view' : 'Full editor');
    const tutorial = useTutorial.getState();
    if (tutorial.status === 'running' && tutorial.chapter === 'tour') return;
    // a menu or a dialog that was used for it gives the keyboard back first
    const timer = setTimeout(() => {
      if (document.activeElement !== document.body && document.activeElement !== null) return;
      document.querySelector<HTMLElement>(simple ? '[data-testid="view-full"]' : '[data-tour="menubar"] [data-menu="view"]')?.focus();
    });
    return () => clearTimeout(timer);
  }, [simple, decided, phone]);
  return said;
}

const VISUALLY_HIDDEN = { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' } as const;

export function App() {
  const mode = useUi((s) => s.themeMode);
  const theme = useMemo(() => createAppTheme(mode), [mode]);
  const dockStyles = useMemo(() => dockviewGlobalStyles(theme), [theme]);
  useDocumentTitle();
  useUpdateNotice();
  // *(halugraph AI)* the toast when halugraph AI stopped OpenCode, in every arrangement
  useAiStoppedWatch();
  useAutoStartWatch();
  const open = useViewStart();
  const phone = useView((s) => s.form === 'phone');
  const simple = useView((s) => s.view === 'simple');
  const said = useViewSwitch(simple, phone);
  usePhonePage();
  useEffect(() => {
    // index.html paints the initial background before React mounts; keep it in sync with the theme.
    document.documentElement.style.background = theme.palette.hlg.editor;
  }, [theme]);

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline enableColorScheme />
      <GlobalStyles styles={dockStyles} />
      {phone && <GlobalStyles styles={phoneGlobalStyles(theme)} />}
      <Box
        data-theme={mode}
        sx={{ height: '100vh', overscrollBehavior: 'none', display: 'flex', flexDirection: 'column', bgcolor: phone ? 'hlg.sidebar' : 'hlg.editor', color: 'text.primary', overflow: 'hidden', ...(phone ? phoneRootSx : { '@supports (height: 100dvh)': { height: '100dvh' } }) }}
      >
        {phone ? <PhoneBar /> : simple ? <SimpleBar /> : <MenuBar />}
        <ConnectionBanner />
        <CloudBanner />
        {phone && <Toasts />}
        {/* the same element in every form: the workbench below it stays */}
        <Box sx={phone ? phoneMiddleSx : { display: 'contents' }}>
          <Box component="main" sx={{ flex: 1, minHeight: 0, minWidth: 0, position: 'relative' }}>
            {open && <Workbench />}
          </Box>
          {phone && <PhoneGuide />}
        </Box>
        {phone ? <PhoneShell /> : !simple && <StatusBar />}
        <Box aria-live="polite" data-testid="view-announcer" sx={VISUALLY_HIDDEN}>
          {said}
        </Box>
      </Box>
      {open && <DialogHost />}
      <SessionDialog />
      <PublishDialog />
      <LazyZipDownload />
      <AttachmentsHost />
      {!phone && <Toasts />}
      <CommandPalette />
      <QuickOpen />
      <ShortcutsDialog />
      <PhoneLayoutDialog />
      <TutorialOverlay />
    </ThemeProvider>
  );
}
