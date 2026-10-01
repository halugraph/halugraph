import { act, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { STORAGE_SCOPE_META } from '../../shared/api';
import type { CloudUsage } from '../../shared/types';
import { useStore } from '../state/store';
import { SCOPES_INDEX_KEY } from '../state/storageScope';
import { resetUiForTests, useUi } from '../state/ui';
import { T0, makeCloudMe, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { CloudBanner, OUTDATED_TEXT } from './CloudBanner';
import type { CloudClient } from './client';
import { installCloud } from './install';
import { SessionDialog } from './SessionDialog';
import { SESSION_END_TEXT, reportSessionEnd, resetCloudSessionForTests, useCloudSession } from './session';
import { resetCloudMeForTests, useCloudMe } from './usage';

const initial = useStore.getState();
const GB = 2 ** 30;
const usage = (ratio: number): CloudUsage => ({ usedBytes: ratio * 50 * GB, quotaBytes: 50 * GB, ratio, level: 'ok', measuredAt: T0 });

const wrap = (ui: React.ReactNode, mode: 'dark' | 'light' = 'dark') => render(<ThemeProvider theme={createAppTheme(mode)}>{ui}</ThemeProvider>);

/** Hosted info whose links are on the test page's origin (jsdom's), as the gateway gives them. */
function hosted(patch = {}) {
  const o = window.location.origin;
  const info = makeHosted({ dashboardUrl: `${o}/skmp/`, signInUrl: `${o}/_/auth/login?return=%2Fskmp%2Fmy-synth%2F`, publicUrl: `${o}/skmp/my-synth/`, ...patch });
  useStore.setState({ server: makeServerState({ project: makeProject({ hosted: info }) }) });
}

/** The jsdom page at a project's base path, as the gateway serves it (restored after each test). */
function onProjectPage(path = '/skmp/my-synth/') {
  window.history.replaceState(null, '', path);
}

beforeEach(() => {
  useStore.setState(initial, true);
  resetCloudSessionForTests();
  resetCloudMeForTests();
  resetUiForTests();
});
afterEach(() => window.history.replaceState(null, '', '/'));

describe('SessionDialog', () => {
  it('is not there while the session is fine (and never in local mode)', () => {
    wrap(<SessionDialog />);
    expect(screen.queryByTestId('session-dialog')).toBeNull();
  });

  it('signed out: links the gateway sign-in, back to this project', () => {
    onProjectPage();
    hosted();
    wrap(<SessionDialog />);
    act(() => reportSessionEnd('signed-out'));
    expect(screen.getByRole('dialog', { name: SESSION_END_TEXT['signed-out'].title })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', `${window.location.origin}/_/auth/login?return=%2Fskmp%2Fmy-synth%2F`);
  });

  it.each(['javascript:alert(1)', '/skmp/my-synth/api/assets/0123456789abcdef-signin.html', `/_/auth/login?return=%2F%2Fevil.example%2F`])(
    '(finding 16) signed out: the link is built from the page, never from hosted.signInUrl (%s)',
    (signInUrl) => {
      onProjectPage();
      hosted({ signInUrl: signInUrl.startsWith('/') ? `${window.location.origin}${signInUrl}` : signInUrl });
      wrap(<SessionDialog />);
      act(() => reportSessionEnd('signed-out'));
      expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', `${window.location.origin}/_/auth/login?return=%2Fskmp%2Fmy-synth%2F`);
    },
  );

  it('access removed: says so, no way back in', () => {
    wrap(<SessionDialog />);
    act(() => reportSessionEnd('access-removed'));
    expect(screen.getByRole('dialog', { name: 'Your access was removed' })).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('workspace stopped: Reload; Close hides it until the status bar asks again', () => {
    const reload = vi.fn();
    wrap(<SessionDialog reload={reload} />);
    act(() => reportSessionEnd('workspace-stopped'));
    expect(screen.getByRole('dialog', { name: 'Your workspace stopped — reload to start it' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(useCloudSession.getState().dialogHidden).toBe(true);
  });

  it('a later, more telling end shows the dialog again', () => {
    wrap(<SessionDialog />);
    act(() => reportSessionEnd('workspace-stopped'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    act(() => reportSessionEnd('access-removed'));
    expect(screen.getByRole('dialog', { name: 'Your access was removed' })).toBeInTheDocument();
  });
});

describe('CloudBanner', () => {
  it('shows nothing in local mode, below 80 %, or before the gateway answered', () => {
    wrap(<CloudBanner />);
    expect(document.body.textContent).toBe('');
    act(() => useCloudMe.setState({ me: makeCloudMe({ usage: usage(0.95) }) }));
    expect(screen.queryByTestId('cloud-usage-banner')).toBeNull(); // local: no hosted info
    act(() => hosted());
    act(() => useCloudMe.setState({ me: makeCloudMe({ usage: usage(0.5) }) }));
    expect(screen.queryByTestId('cloud-usage-banner')).toBeNull();
  });

  it.each(['dark', 'light'] as const)('a warning at 80 %% can be closed (%s)', (mode) => {
    hosted();
    useCloudMe.setState({ me: makeCloudMe({ usage: usage(0.85) }) });
    wrap(<CloudBanner />, mode);
    const banner = screen.getByTestId('cloud-usage-banner');
    expect(banner).toHaveAttribute('data-level', 'warn');
    expect(banner).toHaveTextContent('Your workspace is 85 % full (42.5 of 50 GB).');
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    expect(screen.queryByTestId('cloud-usage-banner')).toBeNull();
  });

  it('critical and full stay and link the dashboard (finding 16: /<login>/ from the page, never hosted.dashboardUrl)', () => {
    onProjectPage();
    hosted({ dashboardUrl: `${window.location.origin}/skmp/my-synth/api/assets/0123456789abcdef-dash.html` });
    useCloudMe.setState({ me: makeCloudMe({ usage: usage(0.99) }) });
    wrap(<CloudBanner />);
    expect(screen.getByTestId('cloud-usage-banner')).toHaveAttribute('data-level', 'full');
    expect(screen.queryByRole('button', { name: /close/i })).toBeNull();
    expect(screen.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', `${window.location.origin}/skmp/`);
  });

  it('an outdated workspace offers Restart workspace', async () => {
    hosted();
    useCloudMe.setState({ me: makeCloudMe({ workspace: { status: 'running', since: T0, version: '0.6.0', outdated: true } }) });
    wrap(<CloudBanner />);
    expect(screen.getByTestId('cloud-outdated-banner')).toHaveTextContent(OUTDATED_TEXT);
    fireEvent.click(screen.getByRole('button', { name: 'Restart workspace' }));
    await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Restart workspace?'));
    act(() => useUi.getState().resolveLocalDialog(useUi.getState().localDialogs[0].id, { action: 'Cancel' }));
  });

  it('hides once the session ended (the dialog speaks then)', () => {
    hosted();
    useCloudMe.setState({ me: makeCloudMe({ usage: usage(0.99) }) });
    wrap(<CloudBanner />);
    act(() => reportSessionEnd('signed-out'));
    expect(screen.queryByTestId('cloud-usage-banner')).toBeNull();
  });
});

describe('installCloud', () => {
  const client = () => ({ me: vi.fn(async () => makeCloudMe()), restartWorkspace: vi.fn(), operation: vi.fn() }) as unknown as CloudClient & { me: ReturnType<typeof vi.fn> };
  afterEach(() => document.head.querySelectorAll(`meta[name="${STORAGE_SCOPE_META}"]`).forEach((m) => m.remove()));

  it('asks the gateway only once the project says it is hosted', async () => {
    vi.useFakeTimers();
    try {
      const c = client();
      const undo = installCloud({ client: c });
      await vi.advanceTimersByTimeAsync(10);
      expect(c.me).not.toHaveBeenCalled();
      act(() => hosted());
      await vi.advanceTimersByTimeAsync(10);
      expect(c.me).toHaveBeenCalledTimes(1);
      act(() => hosted({ version: '0.7.1' }));
      await vi.advanceTimersByTimeAsync(10);
      expect(c.me).toHaveBeenCalledTimes(1);
      undo();
    } finally {
      vi.useRealTimers();
    }
  });

  it('(finding 41) a hosted page (the gateway meta) asks the gateway even when the workspace leaves `hosted` out', async () => {
    vi.useFakeTimers();
    try {
      const meta = document.createElement('meta');
      meta.setAttribute('name', STORAGE_SCOPE_META);
      meta.setAttribute('content', '9.pp');
      document.head.appendChild(meta);
      const c = client();
      const undo = installCloud({ client: c });
      await vi.advanceTimersByTimeAsync(10);
      expect(c.me).toHaveBeenCalledTimes(1);
      undo();
    } finally {
      vi.useRealTimers();
    }
  });

  it('records the storage scope of a hosted page (the 30-project cap)', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', STORAGE_SCOPE_META);
    meta.setAttribute('content', '9.pp');
    document.head.appendChild(meta);
    const undo = installCloud({ client: client() });
    expect(JSON.parse(localStorage.getItem(SCOPES_INDEX_KEY)!)).toEqual(['9.pp']);
    undo();
  });

  it('local mode: no scope index', () => {
    const undo = installCloud({ client: client() });
    expect(localStorage.getItem(SCOPES_INDEX_KEY)).toBeNull();
    undo();
  });
});
