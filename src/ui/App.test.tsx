import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App, VIEW_WAIT_MS, documentTitle, loadErrorAdvice } from './App';
import { bootstrap } from './bootstrap';
import { __resetCommandsForTests } from './commands/registry';
import { useStore } from './state/store';
import { resetUiForTests, useUi } from './state/ui';
import { getDockApi, resetWorkbenchForTests } from './state/workbench';
import { makeCloudMe, makeCompile, makeDialog, makeGraph, makeHosted, makeNode, makeProject, makeServerState, makeHlg } from './test/fixtures';
import { resetPublishForTests, usePublish } from './cloud/publish';
import { resetCloudMeForTests, useCloudMe } from './cloud/usage';
import { emitUiEvent } from './state/events';
import { api } from './api/client';
import { AI_STOPPED_TITLE } from './launcher/model';
import { resetAiStoppedForTests } from './launcher/AiStoppedNotice';
import { resetUpdateNoticeForTests } from './layout/StatusBar';
import { VIEW_KEY, resetViewForTests, saveView, useView } from './state/view';
import { useTutorial } from './tutorial';
import { __resetTutorialForTests } from './tutorial/controller';
import { resetDialogHistoryForTests, useDialogHistory } from './panels/agent/dialogHistory';

const initial = useStore.getState();

beforeEach(() => {
  localStorage.clear();
  __resetCommandsForTests();
  resetUiForTests();
  resetWorkbenchForTests();
  useStore.setState(initial, true);
  resetViewForTests();
  __resetTutorialForTests();
});

describe('App shell', () => {
  it('renders menu bar, workbench and status bar with their tour targets', async () => {
    useStore.setState({ ready: true, wsConnected: true, hlg: makeHlg({ name: 'Space Synth' }), server: makeServerState({ compiles: [makeCompile('1')] }) });
    render(<App />);
    for (const t of ['menubar', 'statusbar', 'save-button', 'compile-button']) {
      expect(document.querySelector(`[data-tour="${t}"]`), t).not.toBeNull();
    }
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    await waitFor(() => expect(document.querySelector('[data-tour="welcome"]')).not.toBeNull());
    expect(document.title).toBe('Space Synth — halugraph');
  });

  it('shows a loading bar, then an error banner with Retry when the project cannot load', async () => {
    const user = userEvent.setup();
    const init = vi.fn(async () => {});
    useStore.setState({ ready: false, loadError: null, init });
    render(<App />);
    expect(screen.getByLabelText('Loading project')).toBeInTheDocument();
    act(() => useStore.setState({ loadError: 'cannot reach the halugraph server' }));
    expect(screen.getByText(/Cannot load the project/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(init).toHaveBeenCalled();
  });

  it('switches theme mode', () => {
    useStore.setState({ ready: true });
    const { container } = render(<App />);
    expect(container.querySelector('[data-theme="dark"]')).not.toBeNull();
    expect(document.documentElement.style.background).toMatch(/31, 31, 31|#1f1f1f/);
    act(() => useUi.getState().toggleTheme());
    expect(container.querySelector('[data-theme="light"]')).not.toBeNull();
    expect(document.documentElement.style.background).toMatch(/255, 255, 255|#ffffff/);
  });

  it('marks the title when there are unsaved changes', () => {
    useStore.setState({ ready: true, hlg: makeHlg({ name: 'P' }) });
    render(<App />);
    act(() => void useStore.getState().createGraph('x', makeGraph()));
    expect(document.title).toBe('● P — halugraph');
  });

  it('(M7) the load error says what to do: start halugraph again, or reload in the cloud', async () => {
    expect(loadErrorAdvice(false)).toBe('Is halugraph still running?');
    expect(loadErrorAdvice(true)).toBe('Lost the connection to your workspace — reload the page.');
    useStore.setState({ ready: false, loadError: 'cannot reach the halugraph server: Failed to fetch' });
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'halugraph-storage-scope');
    meta.setAttribute('content', '1.p');
    document.head.appendChild(meta);
    try {
      render(<App />);
      expect(screen.getByText(/Cannot load the project: .*Lost the connection to your workspace — reload the page\./)).toBeInTheDocument();
    } finally {
      meta.remove();
    }
  });

  it('(Publishing, spec §13.13) mounts the Publish dialog next to the session dialog', async () => {
    window.history.replaceState(null, '', '/skmp/neon-synth/');
    try {
      useStore.setState({ ready: true, wsConnected: true, hlg: makeHlg(), server: makeServerState({ project: makeProject({ hosted: makeHosted({ login: 'skmp', project: 'neon-synth' }) }) }) });
      useCloudMe.setState({
        me: makeCloudMe({ publish: { domain: 'halugraph.cc', siteUrl: 'https://skmp.halugraph.cc/', maxSites: 10, maxSiteBytes: 100 * 2 ** 20, maxSiteFiles: 5000, usedBytes: 0, sites: [] } }),
        error: null,
      });
      render(<App />);
      expect(screen.queryByTestId('publish-dialog')).toBeNull();
      act(() => usePublish.setState({ open: true }));
      expect(await screen.findByTestId('publish-dialog')).toHaveTextContent('Publish neon-synth');
    } finally {
      window.history.replaceState(null, '', '/');
      resetPublishForTests();
      resetCloudMeForTests();
    }
  });

  it('documentTitle', () => {
    expect(documentTitle('', false)).toBe('halugraph');
    expect(documentTitle('  ', true)).toBe('● halugraph');
    expect(documentTitle('Grüße', false)).toBe('Grüße — halugraph');
  });
});

describe('the project’s view (chat first)', () => {
  const ROOT = '/home/ada/metronome';
  const load = () => useStore.setState({ ready: true, wsConnected: true, hlg: makeHlg({ name: 'Metronome' }), server: makeServerState({ project: makeProject({ root: ROOT }) }) });
  const simple = () => screen.queryByTestId('simple-bar') !== null;

  it('shows no workbench before the view is decided, then opens a new project in the chat', async () => {
    useStore.setState({ ready: true, hlg: makeHlg() });
    render(<App />);
    expect(screen.getByLabelText('Loading project')).toBeInTheDocument();
    expect(screen.queryByTestId('workbench')).toBeNull();
    act(load);
    expect(await screen.findByTestId('workbench')).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading project')).toBeNull();
    expect(simple()).toBe(true);
    expect(await screen.findByTestId('guide-card')).toHaveAttribute('data-step', 'chat-say');
  });

  it('a project that has something opens in the full editor', async () => {
    load();
    useStore.setState((s) => ({ server: { ...s.server!, compiles: [makeCompile('1')] } }));
    render(<App />);
    await screen.findByTestId('workbench');
    expect(simple()).toBe(false);
  });

  it('opens in the remembered simple view: its bar, no menu bar, no status bar; and back', async () => {
    saveView(ROOT, { view: 'simple', shown: [] }, 1);
    load();
    render(<App />);
    await waitFor(() => expect(getDockApi()?.panels.map((p) => p.id)).toEqual(['agent']));
    expect(simple()).toBe(true);
    for (const t of ['menubar', 'statusbar']) expect(document.querySelector(`[data-tour="${t}"]`), t).toBeNull();
    await userEvent.setup().click(screen.getByTestId('view-full'));
    expect(document.querySelector('[data-tour="menubar"]')).not.toBeNull();
    expect(getDockApi()!.getPanel('inspector')).toBeDefined();
  });

  it('opens the full editor when the server state does not come', () => {
    vi.useFakeTimers();
    try {
      useStore.setState({ ready: true, hlg: makeHlg() });
      render(<App />);
      act(() => void vi.advanceTimersByTime(VIEW_WAIT_MS));
      expect(screen.getByTestId('workbench')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a project that could not be loaded keeps the editor on screen while it is tried again', () => {
    useStore.setState({ ready: false, loadError: 'cannot reach the halugraph server' });
    render(<App />);
    expect(screen.getByTestId('workbench')).toBeInTheDocument();
    act(() => useStore.setState({ loadError: null }));
    expect(screen.getByTestId('workbench')).toBeInTheDocument();
  });

  it('the tour takes the user to the full editor it points at', async () => {
    saveView(ROOT, { view: 'simple', shown: [] }, 1);
    load();
    render(<App />);
    await waitFor(() => expect(simple()).toBe(true));
    const before = useTutorial.getState();
    const stored = localStorage.getItem(VIEW_KEY);
    act(() => useTutorial.setState({ status: 'running', chapter: 'tour' }));
    expect(simple()).toBe(false);
    expect(localStorage.getItem(VIEW_KEY)).toBe(stored); // the user did not choose it
    act(() => useTutorial.setState(before, true));
    expect(simple()).toBe(true);
    expect(localStorage.getItem(VIEW_KEY)).toBe(stored);
  });

  it('choosing the simple view during the tour ends the tour', async () => {
    saveView(ROOT, { view: 'full', shown: [] }, 1);
    load();
    render(<App />);
    await screen.findByTestId('workbench');
    const before = useTutorial.getState();
    act(() => useTutorial.setState({ status: 'running', chapter: 'tour' }));
    act(() => useView.getState().setView('simple'));
    expect(useTutorial.getState().status).toBe('idle');
    expect(simple()).toBe(true);
    act(() => useTutorial.setState(before, true));
  });

  it('after a switch the keyboard is on the control that leads back, and the new view is announced; not at the start', async () => {
    saveView(ROOT, { view: 'simple', shown: [] }, 1);
    load();
    render(<App />);
    await waitFor(() => expect(simple()).toBe(true));
    expect(screen.getByTestId('view-announcer')).toBeEmptyDOMElement();
    expect(document.body).toHaveFocus();
    screen.getByTestId('view-full').focus();
    act(() => useView.getState().setView('full'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'View' })).toHaveFocus());
    expect(screen.getByTestId('view-announcer')).toHaveTextContent('Full editor');
    act(() => useView.getState().setView('simple'));
    await waitFor(() => expect(screen.getByTestId('view-full')).toHaveFocus());
    expect(screen.getByTestId('view-announcer')).toHaveTextContent('Simple view');
  });

  it('the toasts that need no status bar: an update that is ready, the agent stopped by halugraph AI', async () => {
    resetUpdateNoticeForTests();
    resetAiStoppedForTests();
    saveView(ROOT, { view: 'simple', shown: [] }, 1);
    useStore.setState({
      ready: true,
      wsConnected: true,
      hlg: makeHlg(),
      server: makeServerState({
        project: makeProject({ root: ROOT, hosted: makeHosted(), terminal: { available: true }, install: { release: '0.1.0-aaaaaaa', current: '0.2.0-bbbbbbb', autoUpdate: true } }),
        terminals: [{ id: 't9', title: 'OpenCode · halugraph AI', kind: 'agent', agent: 'opencode', ai: 'halugraph', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-10-11T10:00:00.000Z' }],
      }),
    });
    render(<App />);
    expect(simple()).toBe(true);
    expect(useUi.getState().toasts.some((t) => t.message.startsWith('halugraph 0.2.0-bbbbbbb is ready'))).toBe(true);
    const ai = { model: 'gemini-3.8-flash', usedMicroUsd: 0, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' };
    act(() => useCloudMe.setState({ me: makeCloudMe({ ai: { ...ai, lastError: { code: 'budget-request', text: 'This step needs more.', at: '2026-10-11T10:05:00.000Z' } } }) }));
    await waitFor(() => expect(useUi.getState().toasts.find((t) => t.title === AI_STOPPED_TITLE)?.message).toBe('This step needs more.'));
    resetCloudMeForTests();
  });
});

describe('bootstrap', () => {
  it('registers commands, installs keybindings, exposes the debug handle and cleans up', async () => {
    const save = vi.fn(async () => ({ commit: null, message: '', written: [], deleted: [] }));
    useStore.setState({ save });
    const dispose = bootstrap({ init: false });
    expect(window.__halugraph?.store).toBe(useStore);
    expect(window.__halugraph?.publish).toBe(usePublish); // (Publishing) screenshots and e2e stage the dialog through it
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    dispose();
    expect(window.__halugraph).toBeUndefined();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('tracks answered / closed agent dialogs from startup, without the Agent or Welcome panel mounted', async () => {
    resetDialogHistoryForTests(); // earlier App renders mounted the Welcome panel, which installs it too
    const getDialog = vi.spyOn(api, 'getDialog').mockResolvedValue({ dialog: makeDialog('d1', { state: 'cancelled' }) });
    useStore.setState({ server: makeServerState({ dialogs: [makeDialog('d1')] }) });
    const dispose = bootstrap({ init: false });
    try {
      useStore.setState({ server: makeServerState({ dialogs: [] }) });
      await waitFor(() => expect(useDialogHistory.getState().closed.map((c) => c.dialog.id)).toEqual(['d1']));
    } finally {
      dispose();
      resetDialogHistoryForTests();
      getDialog.mockRestore();
    }
  });

  it('mounts the global attachment overlays: the sketch pad opens from an openSketch event anywhere', async () => {
    const doc = makeGraph([makeNode('player', 'media/audio', { label: 'Player' })]);
    useStore.setState({
      ready: true,
      wsConnected: true,
      hlg: makeHlg(),
      server: makeServerState(),
      graphs: { main: { name: 'main', doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null } },
    });
    render(<App />);
    act(() => emitUiEvent('openSketch', { graph: 'main', nodeId: 'player' }));
    // the sketch pad is a lazy chunk: under a full parallel run (Linux + Windows at once) its first import
    // took ~9 s, so wait up to 20 s (the test timeout is 30 s)
    expect(await screen.findByRole('dialog', { name: 'New sketch' }, { timeout: 20_000 })).toBeInTheDocument();
  });

  it('(agent compiles) installs the toasts of agent compiles from startup, and removes them on dispose', () => {
    const rec = makeCompile('c1', { requestedBy: 'agent', requestReason: 'Made the title pink' });
    useStore.setState({ server: makeServerState({ compiles: [rec] }) });
    const dispose = bootstrap({ init: false });
    emitUiEvent('agentCompileRequested', { record: rec, resync: false });
    expect(useUi.getState().toasts.map((t) => t.title)).toEqual(['The agent requested a compile of "main"']);
    dispose();
    resetUiForTests();
    emitUiEvent('agentCompileRequested', { record: makeCompile('c2', { requestedBy: 'agent' }), resync: false });
    expect(useUi.getState().toasts).toEqual([]);
  });

  it('warns before unload only with unsaved changes', () => {
    const dispose = bootstrap({ init: false });
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
    useStore.getState().createGraph('dirty', makeGraph());
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
    dispose();
  });
});
