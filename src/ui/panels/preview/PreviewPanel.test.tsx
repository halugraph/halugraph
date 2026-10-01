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
import { PreviewPanel } from '../PreviewPanel';
import { DEVICE_STORAGE_KEY, resetPreviewUiForTests, usePreviewUi } from './previewState';
import { resetLauncherForTests, setLauncherFetchForTests } from '../../launcher/state';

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

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  __resetCommandsForTests();
  resetPreviewUiForTests();
  useStore.setState(initial, true);
  setServer({});
});
afterEach(() => vi.restoreAllMocks());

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
    const f = frame()!;
    expect(f.getAttribute('src')).toBe('https://abcdefghijklmnop.halugraph-preview.com/preview/latest/');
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
        unmount();
      }
    } finally {
      meta.remove();
    }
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
