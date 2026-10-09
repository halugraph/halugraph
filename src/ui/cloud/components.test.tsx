import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { STORAGE_SCOPE_META } from '../../shared/api';
import type { CloudMeResponse, CloudOperation, CloudProject, CloudPublishInfo, CloudSite } from '../../shared/cloudApi';
import type { CloudUsage, CompileRecord } from '../../shared/types';
import { ApiRequestError } from '../api/client';
import { useStore } from '../state/store';
import { SCOPES_INDEX_KEY } from '../state/storageScope';
import { resetUiForTests, useUi } from '../state/ui';
import { T0, makeCloudMe, makeCompile, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { CloudBanner, OUTDATED_TEXT } from './CloudBanner';
import type { CloudClient } from './client';
import { installCloud } from './install';
import { PublishButton } from './PublishButton';
import { PublishDialog } from './PublishDialog';
import { PUBLISH_TEXT, resetPublishForTests, usePublish } from './publish';
import { FEATURED_TEXT, featuredLabel, featuredWaitingLabel } from '../../shared/featured';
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
  resetPublishForTests();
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

// -------------------------------------------------------------------------------------------- publishing

/** *(Publishing, spec §13.13 "UI: the hosted project page")* the Publish button and the Publish dialog. */
describe('publishing', () => {
  const PID = '0123456789ab';
  const SITE_URL = 'https://skmp.halugraph.cc/';
  const URL_ = 'https://skmp.halugraph.cc/neon-synth/';
  const B1 = '20260928-110000';
  const B2 = '20260928-120000';
  const B3 = '20260928-130000';
  const site = (patch: Partial<CloudSite> = {}): CloudSite => ({ projectId: PID, slug: 'neon-synth', url: URL_, compile: B2, publishedAt: T0, bytes: 2 * 2 ** 20, files: 12, isDefault: false, ...patch });
  const info = (patch: Partial<CloudPublishInfo> = {}): CloudPublishInfo => ({ domain: 'halugraph.cc', siteUrl: SITE_URL, maxSites: 10, maxSiteBytes: 100 * 2 ** 20, maxSiteFiles: 5000, usedBytes: 0, sites: [], ...patch });
  const proj = (patch: Partial<CloudProject> = {}): CloudProject => ({
    id: PID,
    slug: 'neon-synth',
    createdAt: T0,
    url: 'https://halugraph.com/skmp/neon-synth/',
    previewBaseUrl: 'https://abcdefghijklmnop.halugraph-preview.com/preview/',
    running: true,
    ...patch,
  });
  const me = (publish: CloudPublishInfo | undefined, projects: CloudProject[] = [proj(), proj({ id: 'aaaaaaaaaaaa', slug: 'home' })]): CloudMeResponse => makeCloudMe({ publish, projects });
  const ok = (id: string, finishedAt: string): CompileRecord => makeCompile(id, { state: 'succeeded', finishedAt });
  const BUILDS = [ok(B1, '2026-09-28T11:05:00Z'), ok(B2, '2026-09-28T12:05:00Z'), makeCompile(B3, { state: 'failed', finishedAt: '2026-09-28T13:05:00Z' })];

  /** The hosted page of skmp/neon-synth with these builds and this gateway answer. */
  function page(answer: CloudMeResponse | null = me(info()), compiles: CompileRecord[] = BUILDS, hostedPatch = {}) {
    onProjectPage('/skmp/neon-synth/');
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted({ login: 'skmp', project: 'neon-synth', ...hostedPatch }) }), compiles }) });
    useCloudMe.setState({ me: answer, error: null });
  }

  const op = (patch: Partial<CloudOperation> = {}): CloudOperation => ({ id: 'op1', kind: 'publish', state: 'running', startedAt: T0, ...patch });
  function fakeClient(final: CloudOperation = op({ state: 'done', site: site() })) {
    return {
      me: vi.fn(async () => useCloudMe.getState().me),
      restartWorkspace: vi.fn(),
      previewHandoff: vi.fn(),
      publish: vi.fn(async () => ({ operation: op() })),
      operation: vi.fn(async () => ({ operation: final })),
      unpublishSite: vi.fn(async () => ({ publish: info() })),
      setDefaultSite: vi.fn(async (id: string | null) => ({ publish: info({ defaultProjectId: id ?? undefined, sites: [site({ isDefault: id !== null })] }) })),
      rotatePreview: vi.fn(async () => ({ project: proj() })),
    } as unknown as CloudClient & Record<'publish' | 'operation' | 'unpublishSite' | 'setDefaultSite' | 'rotatePreview', ReturnType<typeof vi.fn>>;
  }

  const dialog = () => screen.getByTestId('publish-dialog');
  const fast = () => new Promise<void>((r) => setTimeout(r, 5));
  const openDialog = (props: React.ComponentProps<typeof PublishDialog> = {}, mode: 'dark' | 'light' = 'dark') => {
    const r = wrap(
      <>
        <PublishButton />
        <PublishDialog sleep={fast} {...props} />
      </>,
      mode,
    );
    fireEvent.click(screen.getByTestId('publish-button'));
    return r;
  };

  describe('the button', () => {
    it('is not there in local mode, without the gateway answer, or while publishing is off — whatever HostedInfo claims', () => {
      useCloudMe.setState({ me: me(info()) });
      const { rerender } = wrap(<PublishButton />);
      expect(screen.queryByTestId('publish-button')).toBeNull(); // local: no hosted page
      page(me(undefined), BUILDS, { publishUrl: URL_ });
      rerender(
        <ThemeProvider theme={createAppTheme('dark')}>
          <PublishButton />
        </ThemeProvider>,
      );
      expect(screen.queryByTestId('publish-button')).toBeNull();
      act(() => useCloudMe.setState({ me: null }));
      expect(screen.queryByTestId('publish-button')).toBeNull();
    });

    it.each(['dark', 'light'] as const)('not published: enabled, a globe, the would-be address in its tooltip (%s)', async (mode) => {
      page();
      wrap(<PublishButton />, mode);
      const b = screen.getByTestId('publish-button');
      expect(b).toBeEnabled();
      expect(b).toHaveAccessibleName('Publish');
      expect(b).toHaveAttribute('data-tour', 'publish');
      fireEvent.mouseOver(b.parentElement!);
      expect(await screen.findByRole('tooltip')).toHaveTextContent(`Publish a build of this project at ${URL_}`);
    });

    it('published: the URL and build in the tooltip; a click opens the dialog', async () => {
      page(me(info({ sites: [site()] })));
      wrap(<PublishButton />);
      const b = screen.getByTestId('publish-button');
      expect(b).toHaveAttribute('data-published', 'true');
      fireEvent.mouseOver(b.parentElement!);
      expect(await screen.findByRole('tooltip')).toHaveTextContent(`Published at ${URL_} (build ${B2}) — republish, change or unpublish`);
      fireEvent.click(b);
      expect(usePublish.getState().open).toBe(true);
    });

    it('disabled with the reason after the session ended, for each problem, and while a publish runs (a spinner)', () => {
      page();
      wrap(<PublishButton />);
      act(() => reportSessionEnd('signed-out'));
      expect(screen.getByTestId('publish-button')).toBeDisabled();
      expect(screen.getByTestId('publish-button')).toHaveAccessibleName(`Publish — ${SESSION_END_TEXT['signed-out'].title}`);
      act(() => resetCloudSessionForTests());
      for (const problem of [
        { code: 'login' as const, text: "You can't publish: your login “sk_mp” can't be a web address on halugraph.cc — it contains “_”, which a web address cannot hold." },
        { code: 'not-allowed' as const, text: "Publishing isn't turned on for your account — ask the administrator." },
        { code: 'blocked' as const, text: 'The administrator turned publishing off for your account. Your published sites are offline.' },
      ]) {
        act(() => useCloudMe.setState({ me: me(info({ problem, siteUrl: problem.code === 'login' ? undefined : SITE_URL })) }));
        expect(screen.getByTestId('publish-button'), problem.code).toBeDisabled();
        expect(screen.getByTestId('publish-button')).toHaveAccessibleName(`Publish — ${problem.text}`);
      }
      act(() => {
        useCloudMe.setState({ me: me(info()) });
        usePublish.setState({ running: { slug: 'neon-synth', opId: 'op1', progress: null } });
      });
      expect(screen.getByTestId('publish-button')).toBeDisabled();
      expect(screen.getByTestId('publish-button')).toHaveAccessibleName('Publish — Publishing…');
      expect(screen.getByLabelText('Publish in progress')).toBeInTheDocument();
    });
  });

  describe('the dialog, not published', () => {
    it.each(['dark', 'light'] as const)('says what publishing does, the shared origin, the address, the limits (%s)', (mode) => {
      page();
      openDialog({}, mode);
      const d = within(dialog());
      expect(dialog()).toHaveAttribute('data-state', 'not-published');
      expect(d.getByRole('heading', { name: 'Publish neon-synth' })).toBeInTheDocument();
      expect(dialog()).toHaveTextContent(PUBLISH_TEXT.intro);
      expect(dialog()).toHaveTextContent(PUBLISH_TEXT.shared('https://skmp.halugraph.cc'));
      expect(d.getByTestId('publish-address')).toHaveValue(URL_);
      expect(d.getByTestId('publish-address')).toHaveAttribute('readonly');
      expect(dialog()).toHaveTextContent('Up to 100 MB and 5000 files. Files and folders whose names start with “.” are left out. Use relative paths in the build, as the preview does.');
      expect(d.getByTestId('publish-default')).not.toBeChecked();
      expect(dialog()).toHaveTextContent(`Also at ${SITE_URL}`);
    });

    it('the build select: succeeded builds, newest first, the newest chosen and marked (latest)', () => {
      page();
      openDialog();
      const select = within(dialog()).getByTestId('publish-build') as HTMLSelectElement;
      expect(select.tagName).toBe('SELECT');
      expect([...select.options].map((o) => o.value)).toEqual([B2, B1]);
      expect(select.options[0].textContent).toMatch(new RegExp(`^${B2} · .+ \\(latest\\)$`));
      expect(select.options[1].textContent).not.toContain('(latest)');
      expect(select).toHaveValue(B2);
    });

    it('Publish sends the id shown (never latest) and the switch; progress shows; the toast keeps going when it is closed', async () => {
      page();
      const c = fakeClient();
      // the gateway's answer stays what the test says until it changes it (no state lasts only one poll)
      let answer: CloudOperation = op();
      c.operation.mockImplementation(async () => ({ operation: answer }));
      openDialog({ client: c });
      fireEvent.change(within(dialog()).getByTestId('publish-build'), { target: { value: B1 } });
      fireEvent.click(within(dialog()).getByTestId('publish-default'));
      fireEvent.click(within(dialog()).getByTestId('publish-submit'));
      await vi.waitFor(() => expect(c.publish).toHaveBeenCalledWith('neon-synth', { compile: B1, makeDefault: true }));
      await vi.waitFor(() => expect(c.operation).toHaveBeenCalled());
      expect(screen.getByTestId('publish-progress')).toBeInTheDocument();
      expect(dialog()).toHaveAttribute('data-state', 'publishing');
      expect(within(dialog()).getByTestId('publish-submit')).toBeDisabled();
      expect(screen.getByTestId('publish-button')).toBeDisabled();
      answer = op({ progress: 'Copying files: 3 of 12 (1 of 2 MB)…' });
      await vi.waitFor(() => expect(screen.getByTestId('publish-progress')).toHaveTextContent('Copying files: 3 of 12 (1 of 2 MB)…'));
      fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
      expect(screen.queryByTestId('publish-dialog')).toBeNull();
      answer = op({ state: 'done', site: site() });
      await vi.waitFor(() => expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'success', message: `Published neon-synth at ${URL_}` }));
      expect(useUi.getState().toasts.some((t) => t.progress)).toBe(false);
    });

    it('without a succeeded build Publish is off and says to compile first', () => {
      page(me(info()), [makeCompile(B3, { state: 'failed' })]);
      openDialog();
      expect(within(dialog()).getByTestId('publish-submit')).toBeDisabled();
      expect(dialog()).toHaveTextContent('Compile first: there is no successful build to publish.');
    });

    it('the switch says which default it replaces, and the shadowing warning shows while it is off', () => {
      page(me(info({ defaultProjectId: 'aaaaaaaaaaaa', defaultTopNames: ['assets', 'neon-synth'], sites: [site({ projectId: 'aaaaaaaaaaaa', slug: 'home', isDefault: true, url: 'https://skmp.halugraph.cc/home/' })] })));
      openDialog();
      expect(dialog()).toHaveTextContent(`Replaces home at ${SITE_URL}`);
      expect(screen.getByTestId('publish-shadow-warning')).toHaveTextContent(`Publishing neon-synth hides /neon-synth/ of your default site at ${SITE_URL} (it stays at /home/neon-synth/).`);
      fireEvent.click(within(dialog()).getByTestId('publish-default'));
      expect(screen.queryByTestId('publish-shadow-warning')).toBeNull();
    });

    it('no shadowing warning when the slug is not a top-level name of the default', () => {
      page(me(info({ defaultProjectId: 'aaaaaaaaaaaa', defaultTopNames: ['assets'], sites: [site({ projectId: 'aaaaaaaaaaaa', slug: 'home', isDefault: true })] })));
      openDialog();
      expect(screen.queryByTestId('publish-shadow-warning')).toBeNull();
    });

    it("a failure: the gateway's message and hint", async () => {
      page();
      const c = fakeClient(op({ state: 'failed', error: { code: 'refused-content', message: 'assets/logo.svg is a symbolic link — publishing copies only regular files' } }));
      openDialog({ client: c });
      fireEvent.click(within(dialog()).getByTestId('publish-submit'));
      const alert = await screen.findByTestId('publish-failure');
      expect(alert).toHaveAttribute('data-code', 'refused-content');
      expect(alert).toHaveTextContent('assets/logo.svg is a symbolic link — publishing copies only regular files');
      expect(within(alert).queryByRole('button')).toBeNull();
    });

    it('outdated → Restart workspace (the existing flow)', async () => {
      page();
      const restart = vi.fn(async () => {});
      openDialog({ client: fakeClient(op({ state: 'failed', error: { code: 'outdated', message: 'your workspace runs an older halugraph', hint: 'Restart the workspace to publish.' } })), restart });
      fireEvent.click(within(dialog()).getByTestId('publish-submit'));
      const alert = await screen.findByTestId('publish-failure');
      expect(alert).toHaveTextContent('your workspace runs an older halugraphRestart the workspace to publish.');
      fireEvent.click(within(alert).getByRole('button', { name: 'Restart workspace' }));
      expect(restart).toHaveBeenCalledTimes(1);
    });

    it('preview-link → Rotate preview link (asks first, then the rotate route)', async () => {
      page();
      const c = fakeClient(op({ state: 'failed', error: { code: 'preview-link', message: 'index.html contains your private preview address' } }));
      openDialog({ client: c });
      fireEvent.click(within(dialog()).getByTestId('publish-submit'));
      const alert = await screen.findByTestId('publish-failure');
      fireEvent.click(within(alert).getByRole('button', { name: 'Rotate preview link' }));
      await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Rotate the preview link?'));
      act(() => useUi.getState().resolveLocalDialog(useUi.getState().localDialogs[0].id, { action: 'Rotate' }));
      await vi.waitFor(() => expect(c.rotatePreview).toHaveBeenCalledWith('neon-synth'));
      await vi.waitFor(() => expect(screen.queryByTestId('publish-failure')).toBeNull());
    });

    it('a 404 on the poll: halugraph restarted during the publish — publish again', async () => {
      page();
      const c = fakeClient();
      c.operation.mockImplementation(async () => {
        throw new ApiRequestError(404, { error: 'no such operation' });
      });
      openDialog({ client: c });
      fireEvent.click(within(dialog()).getByTestId('publish-submit'));
      expect(await screen.findByTestId('publish-failure')).toHaveTextContent('halugraph restarted during the publish — publish again.');
    });
  });

  describe('the dialog, published', () => {
    it.each(['dark', 'light'] as const)('the URL, Copy link, Open (noopener), the facts (%s)', async (mode) => {
      page(me(info({ sites: [site({ skipped: 3 })] })));
      const openUrl = vi.fn();
      const copy = vi.fn(async () => true);
      openDialog({ openUrl, copy }, mode);
      expect(dialog()).toHaveAttribute('data-state', 'published');
      expect(within(dialog()).getByRole('heading', { name: 'Published: neon-synth' })).toBeInTheDocument();
      expect(within(dialog()).getByTestId('publish-address')).toHaveValue(URL_);
      fireEvent.click(within(dialog()).getByTestId('publish-copy'));
      await vi.waitFor(() => expect(copy).toHaveBeenCalledWith(URL_));
      expect(await within(dialog()).findByText('Copied')).toBeInTheDocument();
      fireEvent.click(within(dialog()).getByTestId('publish-open'));
      expect(openUrl).toHaveBeenCalledWith(URL_);
      expect(screen.getByTestId('publish-facts')).toHaveTextContent(new RegExp(`^Build ${B2} · published .+ · 12 files, 2\\.0 MB · 3 hidden files left out$`));
    });

    it('Open uses window.open with noopener by default', () => {
      page(me(info({ sites: [site()] })));
      const spy = vi.spyOn(window, 'open').mockReturnValue(null);
      try {
        openDialog();
        fireEvent.click(within(dialog()).getByTestId('publish-open'));
        expect(spy).toHaveBeenCalledWith(URL_, '_blank', 'noopener');
      } finally {
        spy.mockRestore();
      }
    });

    it('an unsafe URL never opens', () => {
      page(me(info({ sites: [site({ url: 'javascript:alert(1)' })] })));
      const openUrl = vi.fn();
      openDialog({ openUrl });
      expect(within(dialog()).getByTestId('publish-open')).toBeDisabled();
      fireEvent.click(within(dialog()).getByTestId('publish-open'));
      expect(openUrl).not.toHaveBeenCalled();
    });

    it('the default: the host URL too, and the switch applies at once (errors inline)', async () => {
      page(me(info({ defaultProjectId: PID, sites: [site({ isDefault: true })] })));
      const c = fakeClient();
      openDialog({ client: c });
      expect(dialog()).toHaveTextContent(`Also at ${SITE_URL}`);
      expect(within(dialog()).getByTestId('publish-default')).toBeChecked();
      fireEvent.click(within(dialog()).getByTestId('publish-default'));
      await vi.waitFor(() => expect(c.setDefaultSite).toHaveBeenCalledWith(null));
      await vi.waitFor(() => expect(within(dialog()).getByTestId('publish-default')).not.toBeChecked());
      c.setDefaultSite.mockImplementationOnce(async () => {
        throw new ApiRequestError(404, { error: 'this site is not served', code: 'not-published' });
      });
      fireEvent.click(within(dialog()).getByTestId('publish-default'));
      expect(await screen.findByTestId('publish-inline-error')).toHaveTextContent('this site is not served');
    });

    it('the shadowed paths of this (default) site', () => {
      page(me(info({ defaultProjectId: PID, sites: [site({ isDefault: true, shadowed: ['home', 'assets'] })] })));
      openDialog();
      expect(screen.getByTestId('publish-shadowed')).toHaveTextContent(`On ${SITE_URL} these paths of this site are hidden by your other published projects: /home/, /assets/. They still work under /neon-synth/.`);
    });

    it('Republish latest build when a newer succeeded build exists; it sends the id shown', async () => {
      const newer = ok(B3, '2026-09-28T13:05:00Z');
      page(me(info({ sites: [site()] })), [...BUILDS.slice(0, 2), newer]);
      const c = fakeClient();
      openDialog({ client: c });
      expect(dialog()).toHaveTextContent(`A newer build (${B3}) exists.`);
      expect(within(dialog()).getByTestId('publish-submit')).toHaveTextContent('Republish latest build');
      fireEvent.change(within(dialog()).getByTestId('publish-build'), { target: { value: B2 } });
      expect(within(dialog()).getByTestId('publish-submit')).toHaveTextContent(/^Republish$/);
      fireEvent.change(within(dialog()).getByTestId('publish-build'), { target: { value: B3 } });
      fireEvent.click(within(dialog()).getByTestId('publish-submit'));
      await vi.waitFor(() => expect(c.publish).toHaveBeenCalledWith('neon-synth', { compile: B3, makeDefault: false }));
    });

    it('just Republish when the published build is the newest', () => {
      page(me(info({ sites: [site()] })));
      openDialog();
      expect(within(dialog()).getByTestId('publish-submit')).toHaveTextContent(/^Republish$/);
      expect(dialog()).not.toHaveTextContent('A newer build');
    });

    it('Unpublish… confirms first, then unpublishes; the dialog turns to "not published"', async () => {
      page(me(info({ sites: [site()] })));
      const c = fakeClient();
      openDialog({ client: c });
      fireEvent.click(within(dialog()).getByTestId('publish-unpublish'));
      await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Unpublish neon-synth?'));
      expect(c.unpublishSite).not.toHaveBeenCalled();
      act(() => useUi.getState().resolveLocalDialog(useUi.getState().localDialogs[0].id, { action: 'Unpublish' }));
      await vi.waitFor(() => expect(c.unpublishSite).toHaveBeenCalledWith(PID));
      await vi.waitFor(() => expect(dialog()).toHaveAttribute('data-state', 'not-published'));
    });

    // *(featured, spec §13.16 UI: the project page's Publish dialog)* the chip next to the address, the republish sentence
    it.each(['dark', 'light'] as const)('a featured work: the chip "Featured at <d>" next to the address opens the Featured page; the republish sentence (%s)', (mode) => {
      page(me(info({ sites: [site({ featured: { url: 'https://halugraph.cc/', hero: true } })] })));
      const openUrl = vi.fn();
      openDialog({ openUrl }, mode);
      const chip = within(dialog()).getByTestId('publish-featured');
      expect(chip).toHaveTextContent(featuredLabel('halugraph.cc'));
      fireEvent.click(chip);
      expect(openUrl).toHaveBeenCalledWith('https://halugraph.cc/');
      expect(within(dialog()).getByTestId('publish-featured-republish')).toHaveTextContent(FEATURED_TEXT.republish('halugraph.cc'));
      expect(FEATURED_TEXT.republish('halugraph.cc')).toBe('Republishing takes it off halugraph.cc until an administrator approves the new build.');
    });

    it('waiting for approval: "Awaiting review at <d>"; no republish sentence (it is off already)', () => {
      page(me(info({ sites: [site({ featured: { url: 'https://halugraph.cc/', waiting: true } })] })));
      openDialog();
      expect(within(dialog()).getByTestId('publish-featured')).toHaveTextContent(featuredWaitingLabel('halugraph.cc'));
      expect(within(dialog()).queryByTestId('publish-featured-republish')).toBeNull();
    });

    it('a featured address that is not http(s) never opens; a work not featured has no chip', () => {
      page(me(info({ sites: [site({ featured: { url: 'javascript:alert(1)' } })] })));
      const openUrl = vi.fn();
      const r = openDialog({ openUrl });
      fireEvent.click(within(dialog()).getByTestId('publish-featured'));
      expect(openUrl).not.toHaveBeenCalled();
      r.unmount();
      resetPublishForTests();
      page(me(info({ sites: [site()] })));
      openDialog();
      expect(within(dialog()).queryByTestId('publish-featured')).toBeNull();
      expect(within(dialog()).queryByTestId('publish-featured-republish')).toBeNull();
    });

    it('after the session ended the actions are off', () => {
      page(me(info({ sites: [site()] })));
      openDialog();
      act(() => reportSessionEnd('workspace-stopped'));
      expect(within(dialog()).getByTestId('publish-submit')).toBeDisabled();
      expect(within(dialog()).getByTestId('publish-unpublish')).toBeDisabled();
      expect(within(dialog()).getByTestId('publish-default')).toBeDisabled();
    });
  });
});
