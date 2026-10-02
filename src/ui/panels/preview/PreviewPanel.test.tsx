import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { CompileRecord, ServerState } from '../../../shared/types';
import { __resetCommandsForTests, registerCommand } from '../../commands/registry';
import { useStore } from '../../state/store';
import { resetUiForTests } from '../../state/ui';
import { resetWorkbenchForTests } from '../../state/workbench';
import { makeCompile, makeProject, makeServerState } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { HOSTED_PREVIEW_SANDBOX, PreviewPanel } from '../PreviewPanel';
import { DEVICE_STORAGE_KEY, resetPreviewUiForTests, showBuildInPreview, usePreviewUi } from './previewState';
import { resetLauncherForTests, setLauncherFetchForTests } from '../../launcher/state';
import type { CloudPreviewHandoffRequest, CloudPreviewHandoffResponse } from '../../../shared/cloudApi';
import { StatusBar } from '../../layout/StatusBar';
import { PreviewHandoffError } from '../../cloud/client';
import { HOSTED_FRAME_TEXT, setPreviewHandoffForTests } from './hostedFrame';

const initial = useStore.getState();
const renderPanel = (mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <PreviewPanel />
    </ThemeProvider>,
  );
const frame = () => screen.queryByTitle('App preview') as HTMLIFrameElement | null;
const ok = (id: string, s = 0, patch: Partial<CompileRecord> = {}) =>
  makeCompile(id, { state: 'succeeded', previewUrl: `/preview/${id}/`, finishedAt: new Date(Date.UTC(2026, 8, 28, 12, 0, s)).toISOString(), ...patch });

function setServer(patch: Partial<ServerState>) {
  useStore.setState({ server: makeServerState({ project: makeProject({ previewBaseUrl: 'http://127.0.0.1:4747/preview/' }), ...patch }) });
}

/** Count iframes added to the document while `fn` runs (each one is a page load). */
function framesAddedDuring(fn: () => void): number {
  let added = 0;
  const mo = new MutationObserver((records) => {
    for (const r of records) for (const n of r.addedNodes) if (n instanceof HTMLElement) added += n.tagName === 'IFRAME' ? 1 : n.querySelectorAll('iframe').length;
  });
  mo.observe(document.body, { childList: true, subtree: true });
  try {
    act(fn);
    for (const r of mo.takeRecords()) for (const n of r.addedNodes) if (n instanceof HTMLElement) added += n.tagName === 'IFRAME' ? 1 : n.querySelectorAll('iframe').length;
  } finally {
    mo.disconnect();
  }
  return added;
}

/**
 * *(M7, spec §13.7 Preview access)* The completion call of a hosted Preview frame, faked for every test (jsdom never
 * fetches): each call is recorded and stays pending until the test settles it.
 */
let handoffCalls: { req: CloudPreviewHandoffRequest; resolve: (v: CloudPreviewHandoffResponse) => void; reject: (e: unknown) => void }[] = [];
const handoff = vi.fn((req: CloudPreviewHandoffRequest) => new Promise<CloudPreviewHandoffResponse>((resolve, reject) => handoffCalls.push({ req, resolve, reject })));

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  __resetCommandsForTests();
  resetPreviewUiForTests();
  useStore.setState(initial, true);
  setServer({});
  handoffCalls = [];
  handoff.mockClear();
  setPreviewHandoffForTests(handoff);
});
afterEach(() => {
  setPreviewHandoffForTests(null);
  vi.restoreAllMocks();
});

describe('PreviewPanel — empty state', () => {
  it('explains how to compile and offers the Compile command', async () => {
    const run = vi.fn();
    registerCommand({ id: 'run.compile', title: 'Compile', category: 'Run', run });
    const user = userEvent.setup();
    renderPanel();
    expect(document.querySelector('[data-tour="preview"]')).toBeInTheDocument();
    expect(frame()).toBeNull();
    expect(screen.getByText('Nothing to preview yet')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Compile/ }));
    expect(run).toHaveBeenCalled();
  });

  it('no agent, terminals available: the agent launcher (Start Claude Code), not just instructions', async () => {
    setLauncherFetchForTests(() => Promise.resolve(new Response(JSON.stringify({ agents: [{ id: 'claude', found: true, version: '2.1.285' }] }))));
    try {
      useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: true } }) }) });
      renderPanel();
      const launcher = screen.getByTestId('agent-launcher');
      expect(await within(launcher).findByRole('button', { name: 'Start Claude Code' })).toBeEnabled();
      expect(within(launcher).queryByTestId('agent-connect-card')).toBeNull();
    } finally {
      setLauncherFetchForTests(null);
      resetLauncherForTests();
    }
  });

  it('no agent: starting one comes first (compiling needs it); Compile stays, as the secondary action', () => {
    renderPanel();
    const launcher = screen.getByTestId('agent-launcher');
    const compile = screen.getByRole('button', { name: /^Compile$/ });
    expect(launcher.compareDocumentPosition(compile) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(compile).not.toHaveClass('MuiButton-contained');
  });

  it('with an agent: Compile is the primary action', () => {
    setServer({ agent: { connected: true, waiting: true } });
    renderPanel();
    expect(screen.getByRole('button', { name: /^Compile$/ })).toHaveClass('MuiButton-contained');
  });

  it('no agent, terminals unavailable: the launcher shows the manual instructions', () => {
    renderPanel();
    expect(within(screen.getByTestId('agent-launcher')).getByTestId('agent-connect-card')).toBeInTheDocument();
  });

  it('hides the launcher when an agent is connected', () => {
    setServer({ agent: { connected: true, waiting: true } });
    renderPanel();
    expect(screen.queryByTestId('agent-launcher')).toBeNull();
    expect(screen.queryByTestId('agent-connect-card')).toBeNull();
  });

  it('shows a running compile', () => {
    setServer({ agent: { connected: true, waiting: false }, compiles: [makeCompile('c1', { state: 'running', progress: { text: 'Writing modules', value: 0.5 } })] });
    renderPanel();
    expect(screen.getByTestId('preview-building')).toHaveTextContent(/Writing modules/);
  });

  it('renders nothing broken without a server state', () => {
    useStore.setState({ server: null });
    renderPanel('light');
    expect(screen.getByText('Nothing to preview yet')).toBeInTheDocument();
  });
});

describe('PreviewPanel — with a build', () => {
  it('shows the latest build in an iframe with the full URL', () => {
    setServer({ compiles: [ok('c1')] });
    renderPanel();
    const f = frame()!;
    expect(f.getAttribute('src')).toBe('http://127.0.0.1:4747/preview/latest/');
    expect(f.getAttribute('allow')).toBe('autoplay; microphone; camera; midi; fullscreen; clipboard-read; clipboard-write');
    expect(f.hasAttribute('sandbox')).toBe(false);
    expect(screen.getByRole('textbox', { name: 'Preview URL' })).toHaveValue('http://127.0.0.1:4747/preview/latest/');
  });

  it('(M7) in the cloud the frame is sandboxed: the generated app cannot navigate the halugraph tab away', async () => {
    const { makeHosted } = await import('../../test/fixtures');
    useStore.setState({
      server: makeServerState({ project: makeProject({ previewBaseUrl: 'https://abcdefghijklmnop.halugraph-preview.com/preview/', hosted: makeHosted() }), compiles: [ok('c1')] }),
    });
    renderPanel();
    // (spec §13.7 Preview access) straight after the render: the plain URL with the sandbox — the hand-off, if one is
    // needed, runs inside the frame; no call before the frame has loaded
    const f = frame()!;
    expect(f.getAttribute('src')).toBe('https://abcdefghijklmnop.halugraph-preview.com/preview/latest/');
    expect(handoff).not.toHaveBeenCalled();
    expect(f.getAttribute('sandbox')).toBe(
      'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock allow-presentation',
    );
    expect(f.getAttribute('sandbox')).not.toMatch(/allow-top-navigation/);
    expect(f.getAttribute('allow')).toBe('autoplay; microphone; camera; midi; fullscreen; clipboard-read; clipboard-write');
  });

  it('(M7, finding 15) a hosted page is sandboxed even when the workspace leaves `hosted` out or sends it malformed', async () => {
    // the storage-scope meta comes from the gateway; ProjectInfo.hosted comes from the (untrusted) workspace
    const { STORAGE_SCOPE_META } = await import('../../../shared/api');
    const { makeHosted } = await import('../../test/fixtures');
    const meta = document.createElement('meta');
    meta.name = STORAGE_SCOPE_META;
    meta.content = 'u1.p1';
    document.head.appendChild(meta);
    try {
      for (const hosted of [undefined, { ...makeHosted(), login: 3 }]) {
        useStore.setState({
          server: makeServerState({ project: makeProject({ previewBaseUrl: 'https://abcdefghijklmnop.halugraph-preview.com/preview/', ...(hosted ? { hosted: hosted as never } : {}) }), compiles: [ok('c1')] }),
        });
        const { unmount } = renderPanel();
        expect(frame()!.getAttribute('sandbox')).toBe(
          'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock allow-presentation',
        );
        expect(frame()!.getAttribute('src')).toBe('https://abcdefghijklmnop.halugraph-preview.com/preview/latest/');
        unmount();
      }
    } finally {
      meta.remove();
    }
    expect(handoff).not.toHaveBeenCalled();
  });

  it('(M7) a preview base that is not http(s) shows no frame at all', () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ previewBaseUrl: 'javascript:alert(1)//' }), compiles: [ok('c1')] }) });
    renderPanel();
    expect(frame()).toBeNull();
  });

  it('copies the URL and opens it in a new tab', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    setServer({ compiles: [ok('c1')] });
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'Copy preview URL' }));
    await expect(navigator.clipboard.readText()).resolves.toBe('http://127.0.0.1:4747/preview/latest/');
    await user.click(screen.getByRole('button', { name: 'Open in a new tab' }));
    expect(open).toHaveBeenCalledWith('http://127.0.0.1:4747/preview/latest/', '_blank', 'noopener');
  });

  it('build selector: latest + succeeded compiles; picking one shows it', async () => {
    setServer({ compiles: [makeCompile('c3', { state: 'failed' }), ok('c2', 2, { graph: 'synth' }), ok('c1', 1)] });
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('combobox', { name: 'Build' }));
    const options = screen.getAllByRole('option');
    expect(options.map((o) => o.getAttribute('data-value'))).toEqual(['latest', 'c2', 'c1']);
    await user.click(options[1]);
    expect(usePreviewUi.getState().build).toBe('c2');
    expect(frame()!.getAttribute('src')).toBe('http://127.0.0.1:4747/preview/c2/');
    expect(screen.getByTestId('preview-older-build')).toHaveTextContent('c2');
    await user.click(within(screen.getByTestId('preview-older-build')).getByRole('button', { name: 'Show latest' }));
    expect(frame()!.getAttribute('src')).toBe('http://127.0.0.1:4747/preview/latest/');
  });

  it('"Latest build" names the build the server serves as latest (finished last), not the newest id', async () => {
    setServer({
      compiles: [
        makeCompile('c3', { state: 'succeeded', finishedAt: '2026-09-28T12:03:00.000Z' }),
        makeCompile('c2', { state: 'succeeded', finishedAt: '2026-09-28T12:09:00.000Z' }),
      ],
    });
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('combobox', { name: 'Build' }));
    const latest = screen.getAllByRole('option')[0];
    expect(latest).toHaveTextContent(/c2/);
    expect(latest).not.toHaveTextContent(/c3/);
  });

  it('derives URLs from a preview origin of its own', () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ previewBaseUrl: 'http://127.0.0.1:4800/' }), compiles: [ok('c1')] }) });
    usePreviewUi.getState().setBuild('c1');
    renderPanel();
    expect(frame()!.getAttribute('src')).toBe('http://127.0.0.1:4800/preview/c1/');
  });

  it('falls back to latest when the selected build is not previewable', () => {
    setServer({ compiles: [ok('c1')] });
    usePreviewUi.getState().setBuild('gone');
    renderPanel();
    expect(frame()!.getAttribute('src')).toBe('http://127.0.0.1:4747/preview/latest/');
  });

  it('shows a loading bar until the frame has loaded', () => {
    setServer({ compiles: [ok('c1')] });
    renderPanel();
    expect(screen.getByTestId('preview-loading')).toBeInTheDocument();
    fireEvent.load(frame()!);
    expect(screen.queryByTestId('preview-loading')).toBeNull();
  });

  it('reload button reloads the frame', async () => {
    setServer({ compiles: [ok('c1')] });
    const user = userEvent.setup();
    renderPanel();
    const before = frame();
    fireEvent.load(before!);
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    expect(frame()).not.toBe(before);
    expect(screen.getByTestId('preview-loading')).toBeInTheDocument();
  });

  it('auto-reloads the latest build when a compile succeeds', () => {
    setServer({ compiles: [makeCompile('c2', { state: 'running' }), ok('c1', 1)] });
    renderPanel();
    const before = frame();
    act(() => setServer({ compiles: [makeCompile('c2', { state: 'running', progress: { text: 'x' } }), ok('c1', 1)] }));
    expect(frame()).toBe(before); // unrelated changes don't reload
    act(() => setServer({ compiles: [ok('c2', 9), ok('c1', 1)] }));
    expect(frame()).not.toBe(before);
    expect(screen.getByTestId('preview-updated')).toHaveTextContent('c2');
  });

  it('the "updated" badge goes away after a few seconds', () => {
    vi.useFakeTimers();
    try {
      setServer({ compiles: [ok('c1', 1)] });
      renderPanel();
      act(() => setServer({ compiles: [ok('c2', 9), ok('c1', 1)] }));
      expect(screen.getByTestId('preview-updated')).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.queryByTestId('preview-updated')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reload a pinned older build when a new one succeeds', () => {
    setServer({ compiles: [makeCompile('c2', { state: 'running' }), ok('c1', 1)] });
    usePreviewUi.getState().setBuild('c1');
    renderPanel();
    const before = frame();
    act(() => setServer({ compiles: [ok('c2', 9), ok('c1', 1)] }));
    expect(frame()).toBe(before);
  });

  it('switches from the empty state to the frame when the first build succeeds', () => {
    setServer({ compiles: [makeCompile('c1', { state: 'running' })] });
    renderPanel();
    expect(frame()).toBeNull();
    act(() => setServer({ compiles: [ok('c1', 5)] }));
    expect(frame()).not.toBeNull();
  });

  it('loads the first build once (no second, automatic reload right after it appears)', () => {
    setServer({ compiles: [makeCompile('c1', { state: 'running' })] });
    renderPanel();
    expect(framesAddedDuring(() => setServer({ compiles: [ok('c1', 5)] }))).toBe(1);
    expect(screen.queryByTestId('preview-updated')).toBeNull();
  });

  it('loads once when the server state arrives after the panel mounted', () => {
    useStore.setState({ server: null });
    renderPanel();
    expect(frame()).toBeNull();
    expect(framesAddedDuring(() => setServer({ compiles: [ok('c1', 5)] }))).toBe(1);
  });

  it('shows a building banner over the frame while a compile runs', () => {
    setServer({ compiles: [makeCompile('c2', { state: 'running', progress: { text: 'Bundling', value: 0.8 } }), ok('c1', 1)] });
    renderPanel();
    expect(screen.getByTestId('preview-building')).toHaveTextContent(/Bundling/);
    expect(screen.getByTestId('preview-building')).toHaveTextContent(/80%/);
  });
});

describe('PreviewPanel — devices', () => {
  it('device menu sets a scaled frame of the preset size and remembers it', async () => {
    setServer({ compiles: [ok('c1')] });
    const user = userEvent.setup();
    renderPanel();
    expect(frame()!.style.width).toBe('100%');
    await user.click(screen.getByRole('button', { name: /Device: Responsive/ }));
    await user.click(screen.getByRole('menuitemradio', { name: /Phone/ }));
    expect(frame()!.style.width).toBe('390px');
    expect(frame()!.style.height).toBe('844px');
    expect(localStorage.getItem(DEVICE_STORAGE_KEY)).toBe('phone');
    expect(screen.getByTestId('preview-device-label')).toHaveTextContent('390 × 844');
    await user.click(screen.getByRole('button', { name: /Device: Phone/ }));
    expect(screen.getByRole('menuitemradio', { name: /Phone/ })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('menuitemradio', { name: /Tablet/ }));
    expect(frame()!.style.width).toBe('820px');
    await user.click(screen.getByRole('button', { name: /Device: Tablet/ }));
    await user.click(screen.getByRole('menuitemradio', { name: /Responsive/ }));
    expect(frame()!.style.width).toBe('100%');
  });

  it('switching devices keeps the running app (the frame is resized, not reloaded)', async () => {
    setServer({ compiles: [ok('c1')] });
    const user = userEvent.setup();
    renderPanel();
    const before = frame();
    fireEvent.load(before!);
    await user.click(screen.getByRole('button', { name: /Device: Responsive/ }));
    await user.click(screen.getByRole('menuitemradio', { name: /Phone/ }));
    expect(frame()).toBe(before);
    await user.click(screen.getByRole('button', { name: /Device: Phone/ }));
    await user.click(screen.getByRole('menuitemradio', { name: /Desktop/ }));
    expect(frame()).toBe(before);
    await user.click(screen.getByRole('button', { name: /Device: Desktop/ }));
    await user.click(screen.getByRole('menuitemradio', { name: /Responsive/ }));
    expect(frame()).toBe(before);
    expect(screen.queryByTestId('preview-loading')).toBeNull();
  });
});

describe('PreviewPanel — turning the preview off', () => {
  /** The toggle's accessible name never changes (a toggle button: `aria-pressed` carries the state). */
  const TOGGLE_NAME = 'Run the app in the Preview';
  /** Its tooltip says what a click does. */
  const OFF_TIP = 'Turn the preview off (the app stops running here)';
  const ON_TIP = 'Turn the preview on';
  const toggle = () => screen.getByRole('button', { name: TOGGLE_NAME });
  const placeholder = () => screen.queryByTestId('preview-off');

  it('the toggle sits between Reload and Open in a new tab: a stable name, aria-pressed = on, the tooltip says what a click does', async () => {
    setServer({ compiles: [ok('c1')] });
    const user = userEvent.setup();
    renderPanel();
    const btn = toggle();
    expect(btn).toBeEnabled();
    expect(btn).toHaveAttribute('aria-pressed', 'true');
    const reload = screen.getByRole('button', { name: 'Reload' });
    const open = screen.getByRole('button', { name: 'Open in a new tab' });
    expect(reload.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(btn.compareDocumentPosition(open) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.hover(btn);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(OFF_TIP);
    // no element in the toolbar is named after the action (it would contradict "pressed")
    expect(screen.queryByLabelText(OFF_TIP)).toBeNull();
    await user.click(btn);
    expect(usePreviewUi.getState().enabled).toBe(false);
    expect(toggle()).toBe(btn);
    expect(btn).toHaveAccessibleName(TOGGLE_NAME);
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    // the open tooltip follows the state
    await vi.waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent(ON_TIP));
    expect(screen.queryByLabelText(ON_TIP)).toBeNull();
    await user.click(btn);
    expect(usePreviewUi.getState().enabled).toBe(true);
    expect(btn).toHaveAccessibleName(TOGGLE_NAME);
    expect(btn).toHaveAttribute('aria-pressed', 'true');
  });

  it('off unmounts the frame and shows a calm placeholder naming the latest build', async () => {
    setServer({ compiles: [ok('c2', 2, { graph: 'synth' }), ok('c1', 1)] });
    const user = userEvent.setup();
    renderPanel();
    expect(frame()).not.toBeNull();
    expect(placeholder()).toBeNull();
    await user.click(toggle());
    expect(frame()).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
    const off = screen.getByTestId('preview-off');
    expect(within(off).getByText('Preview is off')).toBeInTheDocument();
    expect(off).toHaveTextContent(/not running here/);
    expect(off).toHaveTextContent(/latest build/i);
    expect(off).toHaveTextContent(/c2/);
    expect(off).toHaveTextContent(/synth/);
    expect(within(off).getByRole('button', { name: 'Turn on' })).toHaveClass('MuiButton-contained');
    expect(within(off).getByRole('button', { name: 'Open in a new tab' })).toBeEnabled();
    expect(screen.queryByTestId('preview-loading')).toBeNull();
  });

  it('the live region is the placeholder text only: a new build re-announces the sentence, never the buttons', async () => {
    setServer({ compiles: [makeCompile('c3', { state: 'running' }), ok('c2', 2, { graph: 'synth' })] });
    const user = userEvent.setup();
    renderPanel();
    await user.click(toggle());
    const off = screen.getByTestId('preview-off');
    expect(off).not.toHaveAttribute('role');
    const status = within(off).getByRole('status');
    expect(status).toHaveTextContent(/^Preview is off/);
    expect(status).toHaveTextContent(/c2 · synth/);
    expect(within(status).queryAllByRole('button')).toEqual([]);
    expect(status).not.toHaveTextContent(/Turn on|Open in a new tab/);
    act(() => setServer({ compiles: [ok('c3', 9, { graph: 'synth' }), ok('c2', 2, { graph: 'synth' })] }));
    expect(within(screen.getByTestId('preview-off')).getByRole('status')).toHaveTextContent(/c3 · synth/);
  });

  it('keyboard: "Turn on" in the placeholder hands the focus to the toolbar toggle (not to <body>)', async () => {
    setServer({ compiles: [ok('c1')] });
    const user = userEvent.setup();
    renderPanel();
    await user.click(toggle());
    const turnOn = within(placeholder()!).getByRole('button', { name: 'Turn on' });
    turnOn.focus();
    expect(turnOn).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(usePreviewUi.getState().enabled).toBe(true);
    expect(placeholder()).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(toggle()).toHaveFocus();
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
  });

  it('no stale "Updated" badge: off and on again within its few seconds shows the fresh frame without it', async () => {
    setServer({ compiles: [makeCompile('c2', { state: 'running' }), ok('c1', 1)] });
    renderPanel();
    act(() => setServer({ compiles: [ok('c2', 9), ok('c1', 1)] }));
    expect(screen.getByTestId('preview-updated')).toHaveTextContent('c2');
    act(() => usePreviewUi.getState().setEnabled(false));
    expect(screen.queryByTestId('preview-updated')).toBeNull();
    act(() => usePreviewUi.getState().setEnabled(true));
    expect(frame()).not.toBeNull();
    expect(screen.queryByTestId('preview-updated')).toBeNull();
  });

  it('a pinned older build: the placeholder names it, and the "Older build" notice waits until it is on', async () => {
    setServer({ compiles: [ok('c2', 2), ok('c1', 1, { graph: 'drums' })] });
    usePreviewUi.getState().setBuild('c1');
    const user = userEvent.setup();
    renderPanel();
    expect(screen.getByTestId('preview-older-build')).toBeInTheDocument();
    await user.click(toggle());
    expect(screen.queryByTestId('preview-older-build')).toBeNull();
    const off = screen.getByTestId('preview-off');
    expect(off).toHaveTextContent(/c1/);
    expect(off).toHaveTextContent(/drums/);
    expect(off).not.toHaveTextContent(/c2/);
    await user.click(within(off).getByRole('button', { name: 'Turn on' }));
    expect(frame()!.getAttribute('src')).toBe('http://127.0.0.1:4747/preview/c1/');
    expect(screen.getByTestId('preview-older-build')).toHaveTextContent('c1');
  });

  it('Reload is disabled while off; Open in a new tab still works (toolbar and placeholder)', async () => {
    const openTab = vi.spyOn(window, 'open').mockImplementation(() => null);
    setServer({ compiles: [ok('c1')] });
    const user = userEvent.setup();
    renderPanel();
    await user.click(toggle());
    const toolbarOpen = screen.getAllByRole('button', { name: 'Open in a new tab' }).find((b) => !placeholder()!.contains(b))!;
    expect(screen.getByRole('button', { name: 'Reload' })).toBeDisabled();
    expect(toolbarOpen).toBeEnabled();
    await user.click(within(placeholder()!).getByRole('button', { name: 'Open in a new tab' }));
    await user.click(toolbarOpen);
    expect(openTab.mock.calls).toEqual([
      ['http://127.0.0.1:4747/preview/latest/', '_blank', 'noopener'],
      ['http://127.0.0.1:4747/preview/latest/', '_blank', 'noopener'],
    ]);
    expect(frame()).toBeNull();
  });

  it('a build that succeeds while off loads nothing and shows no "Updated" badge; turning on loads the newest', async () => {
    setServer({ compiles: [makeCompile('c2', { state: 'running' }), ok('c1', 1)] });
    const user = userEvent.setup();
    renderPanel();
    fireEvent.load(frame()!);
    await user.click(toggle());
    expect(framesAddedDuring(() => setServer({ compiles: [ok('c2', 9), ok('c1', 1)] }))).toBe(0);
    expect(frame()).toBeNull();
    expect(screen.queryByTestId('preview-updated')).toBeNull();
    expect(placeholder()).toHaveTextContent(/c2/); // the newest served build now
    expect(framesAddedDuring(() => usePreviewUi.getState().setEnabled(true))).toBe(1);
    expect(frame()!.getAttribute('src')).toBe('http://127.0.0.1:4747/preview/latest/');
    expect(screen.queryByTestId('preview-updated')).toBeNull();
  });

  it('turning on mounts a fresh frame (with its loading bar) at the current target', async () => {
    setServer({ compiles: [ok('c2', 2), ok('c1', 1)] });
    const user = userEvent.setup();
    renderPanel();
    const before = frame()!;
    fireEvent.load(before);
    expect(screen.queryByTestId('preview-loading')).toBeNull();
    await user.click(toggle());
    await user.click(within(placeholder()!).getByRole('button', { name: 'Turn on' }));
    const after = frame()!;
    expect(after).not.toBe(before);
    expect(after.getAttribute('src')).toBe('http://127.0.0.1:4747/preview/latest/');
    expect(screen.getByTestId('preview-loading')).toBeInTheDocument();
    fireEvent.load(after);
    expect(screen.queryByTestId('preview-loading')).toBeNull();
    expect(placeholder()).toBeNull();
  });

  it('the build selector, device menu, URL bar and copy keep working while off', async () => {
    setServer({ compiles: [ok('c2', 2), ok('c1', 1)] });
    const user = userEvent.setup();
    renderPanel();
    await user.click(toggle());
    await user.click(screen.getByRole('combobox', { name: 'Build' }));
    await user.click(screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === 'c1')!);
    expect(usePreviewUi.getState().build).toBe('c1');
    expect(screen.getByRole('textbox', { name: 'Preview URL' })).toHaveValue('http://127.0.0.1:4747/preview/c1/');
    expect(placeholder()).toHaveTextContent(/c1/);
    await user.click(screen.getByRole('button', { name: 'Copy preview URL' }));
    await expect(navigator.clipboard.readText()).resolves.toBe('http://127.0.0.1:4747/preview/c1/');
    await user.click(screen.getByRole('button', { name: /Device: Responsive/ }));
    await user.click(screen.getByRole('menuitemradio', { name: /Phone/ }));
    expect(usePreviewUi.getState().device).toBe('phone');
    expect(frame()).toBeNull();
    await user.click(toggle());
    expect(frame()!.getAttribute('src')).toBe('http://127.0.0.1:4747/preview/c1/');
    expect(frame()!.style.width).toBe('390px');
  });

  it('remembered off: the panel starts with the placeholder, no frame ever mounted', () => {
    localStorage.setItem('halugraph.preview.enabled', '0');
    resetPreviewUiForTests();
    setServer({ compiles: [ok('c1')] });
    renderPanel('light');
    expect(frame()).toBeNull();
    expect(placeholder()).toBeInTheDocument();
    expect(toggle()).toHaveAttribute('aria-pressed', 'false');
  });

  it('showBuildInPreview (Compiles / Welcome) turns it on', () => {
    setServer({ compiles: [ok('c2', 2), ok('c1', 1)] });
    usePreviewUi.getState().setEnabled(false);
    renderPanel();
    expect(frame()).toBeNull();
    act(() => showBuildInPreview('c1'));
    expect(placeholder()).toBeNull();
    expect(frame()!.getAttribute('src')).toBe('http://127.0.0.1:4747/preview/c1/');
  });

  it('(M7) hosted: the frame keeps its sandbox after turning on again', async () => {
    const { makeHosted } = await import('../../test/fixtures');
    useStore.setState({
      server: makeServerState({ project: makeProject({ previewBaseUrl: 'https://abcdefghijklmnop.halugraph-preview.com/preview/', hosted: makeHosted() }), compiles: [ok('c1')] }),
    });
    const user = userEvent.setup();
    renderPanel();
    await user.click(toggle());
    expect(frame()).toBeNull();
    await user.click(toggle());
    expect(frame()!.getAttribute('sandbox')).toBe(HOSTED_PREVIEW_SANDBOX);
    expect(frame()!.getAttribute('sandbox')).not.toMatch(/allow-top-navigation/);
    expect(frame()!.getAttribute('src')).toBe('https://abcdefghijklmnop.halugraph-preview.com/preview/latest/');
    expect(handoff).not.toHaveBeenCalled();
  });

  it('the empty state is unchanged and the toggle is disabled there (on or off)', () => {
    renderPanel();
    expect(screen.getByText('Nothing to preview yet')).toBeInTheDocument();
    expect(toggle()).toBeDisabled();
    expect(placeholder()).toBeNull();
    act(() => usePreviewUi.getState().setEnabled(false));
    expect(screen.getByText('Nothing to preview yet')).toBeInTheDocument();
    expect(toggle()).toBeDisabled();
    expect(placeholder()).toBeNull();
  });

  it('the building banner shows while off (under the placeholder, not over a frame)', async () => {
    setServer({ compiles: [makeCompile('c2', { state: 'running', progress: { text: 'Bundling', value: 0.8 } }), ok('c1', 1)] });
    const user = userEvent.setup();
    renderPanel();
    await user.click(toggle());
    expect(frame()).toBeNull();
    const banners = screen.getAllByTestId('preview-building');
    expect(banners).toHaveLength(1);
    expect(banners[0]).toHaveTextContent(/Bundling/);
    expect(banners[0]).toHaveTextContent(/80%/);
    // its own live region, not nested in the placeholder's (a progress tick must not re-announce the placeholder)
    expect(placeholder()!.contains(banners[0])).toBe(false);
    expect(placeholder()!.compareDocumentPosition(banners[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

/** *(M7, spec §13.7 Preview access — The Preview frame)* The hosted frame's hand-off and its completion. */
describe('PreviewPanel — hosted preview access', () => {
  const ID = 'abcdefghijklmnop';
  const ORIGIN = `https://${ID}.halugraph-preview.com`;
  const PLAIN = `${ORIGIN}/preview/latest/`;
  const H = 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2Fy_-x';
  const HANDOFF = `${window.location.origin}/_/preview-handoff?${new URLSearchParams({ id: ID, h: H, r: '/preview/latest/' }).toString()}`;
  const CALLBACK = `${ORIGIN}/_/preview-auth?t=1.payload.mac&r=%2Fpreview%2Flatest%2F`;
  const opening = () => screen.queryByTestId('preview-opening');
  const notice = () => screen.queryByTestId('preview-access');

  async function hostedServer(patch: Partial<ServerState> = {}) {
    const { makeHosted } = await import('../../test/fixtures');
    useStore.setState({ server: makeServerState({ project: makeProject({ previewBaseUrl: `${ORIGIN}/preview/`, hosted: makeHosted() }), compiles: [ok('c1')], ...patch }) });
  }

  /** The frame's document: readable at `href` (the main site's hand-off page), or `null` = a preview-host page (reading throws). */
  function rest(href: string | null) {
    const f = frame()!;
    const win =
      href === null
        ? {
            location: {
              get href(): string {
                throw new DOMException('Blocked a frame from accessing a cross-origin frame.', 'SecurityError');
              },
            },
          }
        : { location: { href } };
    Object.defineProperty(f, 'contentWindow', { configurable: true, get: () => win });
    fireEvent.load(f);
  }

  async function answer(i: number, outcome: { url: string } | { error: unknown }) {
    await act(async () => {
      if ('url' in outcome) handoffCalls[i].resolve(outcome);
      else handoffCalls[i].reject(outcome.error);
      await Promise.resolve();
    });
  }

  it('the same-site path: the frame’s first load is the build — no call, no cover', async () => {
    await hostedServer();
    renderPanel();
    expect(screen.getByTestId('preview-loading')).toBeInTheDocument();
    rest(null);
    expect(screen.queryByTestId('preview-loading')).toBeNull();
    expect(opening()).toBeNull();
    expect(handoff).not.toHaveBeenCalled();
    expect(frame()!.getAttribute('src')).toBe(PLAIN);
  });

  it('the frame rests on the hand-off page: "Opening the preview…" covers it and the loading bar stays until the build loads', async () => {
    await hostedServer();
    renderPanel('light');
    const f = frame()!;
    rest(HANDOFF);
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(handoffCalls[0].req).toEqual({ id: ID, h: H, r: '/preview/latest/' });
    expect(opening()).toHaveTextContent(HOSTED_FRAME_TEXT.opening);
    expect(opening()).toHaveAttribute('role', 'status');
    expect(screen.getByTestId('preview-loading')).toBeInTheDocument();
    await answer(0, { url: CALLBACK });
    // the same frame element goes on to the callback (the app is not re-mounted), still covered
    expect(frame()).toBe(f);
    expect(f.getAttribute('src')).toBe(CALLBACK);
    expect(f.getAttribute('sandbox')).toBe(HOSTED_PREVIEW_SANDBOX);
    expect(opening()).toBeInTheDocument();
    expect(screen.getByTestId('preview-loading')).toBeInTheDocument();
    rest(null); // the build, on the preview host
    expect(opening()).toBeNull();
    expect(screen.queryByTestId('preview-loading')).toBeNull();
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('the URL bar, Copy, Open in a new tab and the status bar link stay on the plain URL — never the callback', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    await hostedServer();
    const user = userEvent.setup();
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <PreviewPanel />
        <StatusBar />
      </ThemeProvider>,
    );
    rest(HANDOFF);
    await answer(0, { url: CALLBACK });
    rest(null);
    expect(frame()!.getAttribute('src')).toBe(CALLBACK);
    expect(screen.getByRole('textbox', { name: 'Preview URL' })).toHaveValue(PLAIN);
    await user.click(screen.getByRole('button', { name: 'Copy preview URL' }));
    await expect(navigator.clipboard.readText()).resolves.toBe(PLAIN);
    await user.click(screen.getByRole('button', { name: 'Open in a new tab' }));
    expect(open).toHaveBeenCalledWith(PLAIN, '_blank', 'noopener');
    expect(screen.getByTestId('status-preview')).toHaveAttribute('href', PLAIN);
    for (const el of document.querySelectorAll('a, input')) {
      expect(el.getAttribute('href') ?? '', el.outerHTML).not.toContain('/_/preview-auth');
      expect((el as HTMLInputElement).value ?? '', el.outerHTML).not.toContain('/_/preview-auth');
    }
    expect(JSON.stringify(open.mock.calls)).not.toContain('/_/preview-auth');
  });

  it('hosted, the Copy tooltip asks to sign in on the phone first', async () => {
    await hostedServer();
    const user = userEvent.setup();
    renderPanel();
    await user.hover(screen.getByRole('button', { name: 'Copy preview URL' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Copy the testing URL (on your phone, sign in to halugraph there first)');
  });

  it('local mode keeps its Copy tooltip', async () => {
    setServer({ compiles: [ok('c1')] });
    const user = userEvent.setup();
    renderPanel();
    await user.hover(screen.getByRole('button', { name: 'Copy preview URL' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Copy the testing URL (open it on your phone too)');
  });

  it('local mode: a frame on a hand-off-shaped URL is just loaded — no call, no cover', () => {
    setServer({ compiles: [ok('c1')] });
    renderPanel();
    rest(HANDOFF);
    expect(handoff).not.toHaveBeenCalled();
    expect(opening()).toBeNull();
    expect(screen.queryByTestId('preview-loading')).toBeNull();
  });

  it('404: "This preview’s address changed — reload the page" (Reload the page reloads the page)', async () => {
    await hostedServer();
    const reloadPage = vi.fn();
    const user = userEvent.setup();
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <PreviewPanel reloadPage={reloadPage} />
      </ThemeProvider>,
    );
    rest(HANDOFF);
    await answer(0, { error: new PreviewHandoffError(404, { error: 'not found', code: 'not-found' }) });
    expect(opening()).toBeNull();
    expect(screen.queryByTestId('preview-loading')).toBeNull();
    expect(notice()).toHaveTextContent(HOSTED_FRAME_TEXT.moved);
    expect(notice()).toHaveAttribute('role', 'alert');
    expect(frame()!.getAttribute('src')).toBe(PLAIN);
    await user.click(within(notice()!).getByRole('button', { name: 'Reload the page' }));
    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('429: "Too many preview sign-ins — wait a minute, then reload"; the panel’s Reload is one more completion', async () => {
    await hostedServer();
    const user = userEvent.setup();
    renderPanel();
    rest(HANDOFF);
    await answer(0, { error: new PreviewHandoffError(429, { error: 'slow down', code: 'cloud-rate-limited' }) });
    expect(notice()).toHaveTextContent(HOSTED_FRAME_TEXT['rate-limited']);
    // the frame page stays; resting there again asks nothing
    rest(HANDOFF);
    expect(handoff).toHaveBeenCalledTimes(1);
    await user.click(within(notice()!).getByRole('button', { name: 'Reload' }));
    expect(notice()).toBeNull();
    expect(frame()!.getAttribute('src')).toBe(PLAIN);
    rest(HANDOFF);
    expect(handoff).toHaveBeenCalledTimes(2);
  });

  it('401 is left to the session dialog; any other refusal leaves the frame page as it is (no cover, no notice)', async () => {
    for (const error of [new PreviewHandoffError(401, { error: 'signed out' }), new PreviewHandoffError(403, { error: 'refused' }), new PreviewHandoffError(0, { error: 'offline' })]) {
      handoffCalls = [];
      handoff.mockClear();
      await hostedServer();
      const { unmount } = renderPanel();
      rest(HANDOFF);
      await answer(0, { error });
      expect(opening(), String(error.status)).toBeNull();
      expect(notice(), String(error.status)).toBeNull();
      expect(screen.queryByTestId('preview-loading')).toBeNull();
      expect(frame()!.getAttribute('src')).toBe(PLAIN);
      unmount();
    }
  });

  it('an answer off the frame’s preview origin is never framed', async () => {
    await hostedServer();
    renderPanel();
    rest(HANDOFF);
    await answer(0, { url: `${window.location.origin}/_/preview-auth?t=x&r=%2F` });
    expect(frame()!.getAttribute('src')).toBe(PLAIN);
    expect(opening()).toBeNull();
  });

  it('one completion per frame mount: Reload, a new build and turning the preview off and on each allow one more', async () => {
    await hostedServer({ compiles: [makeCompile('c2', { state: 'running' }), ok('c1', 1)] });
    const user = userEvent.setup();
    renderPanel();
    rest(HANDOFF);
    await answer(0, { url: CALLBACK });
    rest(HANDOFF); // the browser kept no cookie: back on the hand-off page — no second call
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(opening()).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    expect(frame()!.getAttribute('src')).toBe(PLAIN);
    rest(HANDOFF);
    expect(handoff).toHaveBeenCalledTimes(2);
    await answer(1, { url: CALLBACK });
    // a new build reloads the latest: a fresh mount at the plain URL
    act(() => useStore.setState((st) => ({ server: { ...st.server!, compiles: [ok('c2', 9), ok('c1', 1)] } })));
    expect(frame()!.getAttribute('src')).toBe(PLAIN);
    rest(HANDOFF);
    expect(handoff).toHaveBeenCalledTimes(3);
    await answer(2, { url: CALLBACK });
    await user.click(screen.getByRole('button', { name: 'Run the app in the Preview' }));
    expect(frame()).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Run the app in the Preview' }));
    expect(frame()!.getAttribute('src')).toBe(PLAIN);
    expect(screen.getByTestId('preview-loading')).toBeInTheDocument();
    rest(HANDOFF);
    expect(handoff).toHaveBeenCalledTimes(4);
  });

  it('switching devices keeps the frame on the callback (a re-render never changes src)', async () => {
    await hostedServer();
    const user = userEvent.setup();
    renderPanel();
    rest(HANDOFF);
    await answer(0, { url: CALLBACK });
    rest(null);
    const f = frame();
    await user.click(screen.getByRole('button', { name: /Device: Responsive/ }));
    await user.click(screen.getByRole('menuitemradio', { name: /Phone/ }));
    expect(frame()).toBe(f);
    expect(frame()!.getAttribute('src')).toBe(CALLBACK);
  });
});
