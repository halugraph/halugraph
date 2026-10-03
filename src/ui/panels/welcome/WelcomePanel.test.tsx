import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { AgentCli, GraphDoc } from '../../../shared/types';
import { useStore, type GraphState } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetWorkbenchForTests, workbench } from '../../state/workbench';
import { makeCompile, makeGraph, makeNode, makeNodeType, makeProject, makeServerState, makeHlg } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { WelcomePanel } from '../WelcomePanel';
import { resetPreviewUiForTests, usePreviewUi } from '../preview/previewState';
import { resetDialogHistoryForTests } from '../agent/dialogHistory';
import { resetCompileFocusForTests, useCompileFocus } from '../compiles/focus';
import { onUiEvent, type UiEvents } from '../../state/events';
import { resetLauncherForTests, setLauncherFetchForTests, startAgent } from '../../launcher/state';
import { resetTerminalsForTests, setTerminalDepsForTests } from '../../terminal/terminals';
import { DESKTOP_TEXT, dependencyRow } from '../../../shared/desktop';
import { resetDependenciesForTests, setDependenciesFetchForTests } from './DependenciesCard';

const tutorial = vi.hoisted(() => ({ startTutorial: vi.fn() }));
vi.mock('../../tutorial', () => ({ startTutorial: tutorial.startTutorial, stopTutorial: vi.fn(), TutorialOverlay: () => null }));

/** The terminal feature's `POST /api/agents/launch`, faked: records the request, answers `terminal`. */
function fakeLaunch(terminalId = 't-new') {
  const launchAgent = vi.fn((req: { agent: AgentCli }) =>
    Promise.resolve({ terminal: { id: terminalId, title: req.agent, kind: 'agent' as const, agent: req.agent, shell: 'default' as const, cols: 80, rows: 24, running: true, createdAt: '2026-09-30T12:00:00.000Z' } }),
  );
  setTerminalDepsForTests({ api: { launchAgent, createTerminal: vi.fn(), deleteTerminal: vi.fn() } });
  return launchAgent;
}

const initial = useStore.getState();
const renderPanel = (mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <WelcomePanel />
    </ThemeProvider>,
  );

function graphState(name: string, doc: GraphDoc): GraphState {
  return { name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, file: `graphs/${name}.yml`, past: [], future: [], lastEdit: null };
}

function seed() {
  const graphs: Record<string, GraphDoc> = {
    main: makeGraph([makeNode('app', 'output')], 'Main graph'),
    'examples/hello-button': makeGraph([makeNode('app', 'output'), makeNode('btn', 'ui/button'), makeNode('n', 'comment')], 'A button that counts clicks'),
    'examples/lib/voice': makeGraph([makeNode('in', 'graph-input')], 'One synth voice'),
  };
  const hlg = makeHlg({ name: 'My Synth ✨', description: 'A reactive synth' });
  useStore.setState({
    hlg,
    hlgBase: hlg,
    graphs: Object.fromEntries(Object.entries(graphs).map(([n, g]) => [n, graphState(n, g)])),
    nodeTypes: { 'ui/button': { name: 'ui/button', doc: makeNodeType({ color: '#ff0000' }), base: makeNodeType(), dirty: false, diagnostics: [], conflict: false, onDisk: true } },
    server: makeServerState({ project: makeProject({ root: '/home/ada/my synth', hlg }) }),
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  resetUiForTests();
  resetWorkbenchForTests();
  resetPreviewUiForTests();
  resetDialogHistoryForTests();
  resetCompileFocusForTests();
  useStore.setState(initial, true);
  seed();
  vi.runOnlyPendingTimers(); // let the store's debounced validation run now
  vi.useRealTimers();
  tutorial.startTutorial.mockReset();
  // *(installers)* the Missing on this computer card asks the server; no answer unless a test gives one
  resetDependenciesForTests();
  setDependenciesFetchForTests(async () => Promise.reject(new Error('no dependency report in this test')));
});
afterEach(() => {
  resetDialogHistoryForTests();
  vi.restoreAllMocks();
});

describe('WelcomePanel — project', () => {
  it('shows the project name, description and folder', () => {
    renderPanel();
    expect(document.querySelector('[data-tour="welcome"]')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('My Synth ✨');
    expect(screen.getByText('A reactive synth')).toBeInTheDocument();
    expect(screen.getByText('/home/ada/my synth')).toBeInTheDocument();
  });

  it('renames the project inline (Enter commits → setHlg, unsaved hint)', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'Edit project name' }));
    const input = screen.getByRole('textbox', { name: 'Project name' });
    expect(input).toHaveFocus();
    await user.clear(input);
    await user.type(input, 'Moon Synth{Enter}');
    expect(useStore.getState().hlg?.name).toBe('Moon Synth');
    expect(useStore.getState().hlgDirty).toBe(true);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Moon Synth');
    expect(screen.getByTestId('welcome-unsaved')).toBeInTheDocument();
  });

  it('Esc cancels; an empty name is not accepted', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'Edit project name' }));
    await user.type(screen.getByRole('textbox', { name: 'Project name' }), ' changed{Escape}');
    expect(useStore.getState().hlg?.name).toBe('My Synth ✨');
    await user.click(screen.getByRole('button', { name: 'Edit project name' }));
    await user.clear(screen.getByRole('textbox', { name: 'Project name' }));
    await user.keyboard('{Enter}');
    expect(useStore.getState().hlg?.name).toBe('My Synth ✨');
  });

  it('edits the description (Enter commits, Shift+Enter new line, blur commits)', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'Edit project description' }));
    const input = screen.getByRole('textbox', { name: 'Project description' });
    await user.clear(input);
    await user.type(input, 'Line one{Shift>}{Enter}{/Shift}line two');
    await user.click(document.body);
    expect(useStore.getState().hlg?.description).toBe('Line one\nline two');
  });

  it('keyboard: after Enter or Esc the focus goes back to the edit button (not lost to the page)', async () => {
    const user = userEvent.setup();
    renderPanel();
    const edit = screen.getByRole('button', { name: 'Edit project name' });
    edit.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('textbox', { name: 'Project name' })).toHaveFocus();
    await user.keyboard(' 2{Enter}');
    expect(useStore.getState().hlg?.name).toBe('My Synth ✨ 2');
    expect(screen.getByRole('button', { name: 'Edit project name' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Edit project name' })).toHaveFocus();
  });

  it('offers to add a description when there is none', () => {
    useStore.setState({ hlg: makeHlg({ name: 'x', description: '' }) });
    renderPanel();
    expect(screen.getByText(/Add a description/)).toBeInTheDocument();
  });
});

describe('WelcomePanel — quick actions', () => {
  it('Open main graph', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: /Open main graph/ }));
    expect(openGraph).toHaveBeenCalledWith('main');
  });

  it('New app graph asks for a name and creates a graph with an App node', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: /New app graph/ }));
    const dialog = useUi.getState().localDialogs[0];
    expect(dialog.input?.default).toBe('app');
    await act(async () => useUi.getState().resolveLocalDialog(dialog.id, { action: 'Create', text: 'apps/My App.yml' }));
    expect(useStore.getState().graphs['apps/My App']).toBeUndefined(); // invalid name (space) → error toast
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error' });
    await user.click(screen.getByRole('button', { name: /New app graph/ }));
    const again = useUi.getState().localDialogs[0];
    await act(async () => useUi.getState().resolveLocalDialog(again.id, { action: 'Create', text: 'apps/visuals.yml' }));
    const g = useStore.getState().graphs['apps/visuals'];
    expect(g.doc.nodes.map((n) => n.type)).toEqual(['output']);
    expect(g.dirty).toBe(true);
    expect(openGraph).toHaveBeenCalledWith('apps/visuals');
  });

  it('New app graph: cancel does nothing; an existing name is refused', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: /New app graph/ }));
    let dialog = useUi.getState().localDialogs[0];
    await act(async () => useUi.getState().resolveLocalDialog(dialog.id, { action: 'Cancel' }));
    expect(Object.keys(useStore.getState().graphs)).toHaveLength(3);
    await user.click(screen.getByRole('button', { name: /New app graph/ }));
    dialog = useUi.getState().localDialogs[0];
    await act(async () => useUi.getState().resolveLocalDialog(dialog.id, { action: 'Create', text: 'main' }));
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/already exists/);
  });

  it('Start tutorial, Documentation, Keyboard shortcuts', async () => {
    const openDocs = vi.spyOn(workbench, 'openDocs').mockImplementation(() => {});
    const user = userEvent.setup();
    renderPanel();
    // same promise as the tutorial invitation ("Take the 3-minute tour")
    expect(screen.getByRole('button', { name: /Start tutorial/ })).toHaveTextContent(/3-minute tour/);
    expect(screen.getByRole('button', { name: /Start tutorial/ })).not.toHaveTextContent(/5 minutes/);
    await user.click(screen.getByRole('button', { name: /Start tutorial/ }));
    expect(tutorial.startTutorial).toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /Documentation/ }));
    expect(openDocs).toHaveBeenCalledWith();
    await user.click(screen.getByRole('button', { name: /Keyboard shortcuts/ }));
    expect(useUi.getState().overlay).toBe('shortcuts');
  });

  it('shows the three-step explainer', () => {
    renderPanel();
    const how = screen.getByRole('region', { name: 'How halugraph works' });
    expect(within(how).getByText('Patch')).toBeInTheDocument();
    expect(within(how).getByText('Save')).toBeInTheDocument();
    expect(within(how).getByText('Compile')).toBeInTheDocument();
  });
});

describe('WelcomePanel — examples', () => {
  it('lists examples with description and node count; click opens', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    const user = userEvent.setup();
    renderPanel();
    const gallery = screen.getByRole('region', { name: 'Examples' });
    const cards = within(gallery).getAllByRole('button');
    expect(cards.map((c) => c.getAttribute('data-graph'))).toEqual(['examples/hello-button', 'examples/lib/voice']);
    expect(cards[0]).toHaveTextContent('Hello button');
    expect(cards[0]).toHaveTextContent('A button that counts clicks');
    expect(cards[0]).toHaveTextContent('2 nodes');
    expect(cards[1]).toHaveTextContent('Subgraph');
    await user.click(cards[0]);
    expect(openGraph).toHaveBeenCalledWith('examples/hello-button');
  });

  it('hides the gallery without examples', () => {
    useStore.setState({ graphs: { main: graphState('main', makeGraph([])) } });
    renderPanel();
    expect(screen.queryByRole('region', { name: 'Examples' })).toBeNull();
  });
});

describe('WelcomePanel — agent launcher (M5)', () => {
  let launch: ReturnType<typeof fakeLaunch>;
  beforeEach(() => {
    resetLauncherForTests();
    resetTerminalsForTests();
    launch = fakeLaunch();
    setLauncherFetchForTests(() =>
      Promise.resolve(new Response(JSON.stringify({ agents: [{ id: 'claude', found: false }, { id: 'codex', found: true, version: '0.159.2' }, { id: 'opencode', found: true, version: '1.18.34' }] }))),
    );
  });
  afterEach(() => setLauncherFetchForTests(null));

  it('(OpenCode) the launcher rows: Claude Code, Codex, OpenCode, Manual instructions', async () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: true } }) }) });
    renderPanel();
    const section = screen.getByRole('region', { name: 'Agent' });
    const group = within(section).getByRole('radiogroup', { name: 'Agent' });
    expect(within(group).getAllByRole('radio').map((r) => r.getAttribute('data-choice'))).toEqual(['claude', 'codex', 'opencode', 'manual']);
    await within(section).findByRole('button', { name: 'Start Codex' });
    expect(within(group).getByRole('radio', { name: /OpenCode/ })).toHaveTextContent('Ready · 1.18.34');
  });

  it('no agent, terminals available → the launcher in the Agent section; Start Codex', async () => {
    const user = userEvent.setup();
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: true } }) }) });
    const seen: UiEvents['openTerminal'][] = [];
    const off = onUiEvent('openTerminal', (p) => seen.push(p));
    renderPanel();
    const section = screen.getByRole('region', { name: 'Agent' });
    // Claude Code missing → Codex is preselected
    await user.click(await within(section).findByRole('button', { name: 'Start Codex' }));
    off();
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex' }));
    expect(seen).toEqual([]);
  });

  it('a launch in progress stays visible after hello until it fades (the progress says "connected")', () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: true } }) }) });
    startAgent('codex');
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: true } }), agent: { connected: true, waiting: true, name: 'codex' } }) });
    renderPanel();
    expect(screen.getByTestId('launcher-progress')).toHaveAttribute('data-phase', 'connected');
  });

  it('connected with an agent terminal → "Open its terminal" next to the ready message', async () => {
    const user = userEvent.setup();
    useStore.setState({
      server: makeServerState({
        agent: { connected: true, waiting: true, name: 'Codex' },
        terminals: [{ id: 't2', title: 'codex', kind: 'agent', agent: 'codex', shell: 'default', cols: 80, rows: 24, running: true, createdAt: '2026-09-30T12:00:00.000Z' }],
      }),
    });
    const seen: UiEvents['openTerminal'][] = [];
    const off = onUiEvent('openTerminal', (p) => seen.push(p));
    renderPanel();
    await user.click(within(screen.getByTestId('welcome-agent')).getByRole('button', { name: 'Open its terminal' }));
    off();
    expect(seen).toEqual([{ id: 't2' }]);
  });
});

describe('WelcomePanel — agent & compiles', () => {
  it('no agent → connect card', () => {
    renderPanel();
    expect(screen.getByTestId('agent-connect-card')).toBeInTheDocument();
  });

  it('agent connected → ready message, no card', async () => {
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: true, name: 'Claude' } }) });
    const user = userEvent.setup();
    renderPanel();
    expect(screen.queryByTestId('agent-connect-card')).toBeNull();
    expect(screen.getByTestId('welcome-agent')).toHaveTextContent('Claude is ready');
    await user.click(within(screen.getByTestId('welcome-agent')).getByRole('button', { name: 'Open the Agent panel' }));
    expect(showPanel).toHaveBeenCalledWith('agent');
  });

  it.each([
    ['mcp', 'Connected via MCP'],
    ['cli', 'Connected via the command-line client'],
  ] as const)('(M6) the agent box says how the agent is connected: %s', (transport, text) => {
    useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: true, name: 'Claude Code', transport } }) });
    renderPanel();
    const note = within(screen.getByTestId('welcome-agent')).getByTestId('agent-transport');
    expect(note).toHaveAttribute('data-transport', transport);
    expect(note).toHaveTextContent(text);
  });

  it('(M6) no transport line from an older server (no transport field)', () => {
    useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: false, name: 'Claude Code' } }) });
    renderPanel();
    expect(screen.getByTestId('welcome-agent')).toHaveTextContent('Claude Code is working');
    expect(screen.queryByTestId('agent-transport')).toBeNull();
  });

  it('agent said hello but is not waiting → working, requests queue', () => {
    useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: false, name: 'Claude' } }) });
    renderPanel();
    const box = screen.getByTestId('welcome-agent');
    expect(box).toHaveTextContent('Claude is working');
    expect(box).toHaveTextContent('Your requests wait in its queue.');
  });

  it('an agent that dropped (not connected, but seen and named before) → connect card, never "working"', () => {
    useStore.setState({ server: makeServerState({ agent: { connected: false, waiting: false, name: 'Claude', lastSeen: '2026-09-28T10:00:00.000Z' } }) });
    renderPanel();
    expect(screen.getByTestId('agent-connect-card')).toBeInTheDocument();
    expect(screen.queryByTestId('welcome-agent')).toBeNull();
    expect(document.body).not.toHaveTextContent(/is working/);
  });

  it('recent compiles: at most five; succeeded ones open in the preview', async () => {
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    useStore.setState({
      server: makeServerState({
        compiles: [
          makeCompile('c7', { state: 'running' }),
          makeCompile('c6', { state: 'succeeded' }),
          makeCompile('c5', { state: 'failed' }),
          makeCompile('c4'),
          makeCompile('c3'),
          makeCompile('c2'),
        ],
      }),
    });
    const user = userEvent.setup();
    renderPanel();
    const recent = screen.getByRole('region', { name: 'Recent compiles' });
    const rows = within(recent).getAllByRole('button', { name: /^Compile c/ });
    expect(rows.map((r) => r.getAttribute('data-compile'))).toEqual(['c7', 'c6', 'c5', 'c4', 'c3']);
    await user.click(rows[1]);
    expect(usePreviewUi.getState().build).toBe('c6');
    expect(showPanel).toHaveBeenLastCalledWith('preview');
    await user.click(rows[2]);
    expect(showPanel).toHaveBeenLastCalledWith('compiles');
    expect(useCompileFocus.getState().id).toBe('c5'); // the Compiles panel points at that compile
  });

  it('no compiles → a hint', () => {
    renderPanel();
    expect(within(screen.getByRole('region', { name: 'Recent compiles' })).getByText(/No compiles yet/)).toBeInTheDocument();
  });
});

describe('WelcomePanel — robustness', () => {
  it('renders before the project is loaded, and in the light theme', () => {
    useStore.setState({ hlg: null, server: null, graphs: {} });
    renderPanel('light');
    expect(document.querySelector('[data-tour="welcome"]')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('halugraph');
  });
});

describe('WelcomePanel — (installers) Missing on this computer, the footer (spec §7.5, §14.2, §14.7)', () => {
  afterEach(() => {
    setDependenciesFetchForTests(null);
    resetDependenciesForTests();
  });

  it('the card sits above the agent box when something is missing', async () => {
    resetDependenciesForTests();
    setDependenciesFetchForTests(async () => ({ rows: [dependencyRow('git', 'linux', { status: 'missing' })], ok: false, os: 'linux', checkedAt: '2026-10-03T12:00:00.000Z' }));
    renderPanel();
    const card = await screen.findByRole('region', { name: DESKTOP_TEXT.missingCardTitle });
    const agent = screen.getByRole('region', { name: 'Agent' });
    expect(card.compareDocumentPosition(agent) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card).toHaveClass('w-missing');
  });

  it('nothing missing → no card', async () => {
    resetDependenciesForTests();
    setDependenciesFetchForTests(async () => ({ rows: [dependencyRow('git', 'linux', { status: 'ok', found: '2.44.0' })], ok: true, os: 'linux', checkedAt: '2026-10-03T12:00:00.000Z' }));
    renderPanel();
    await act(async () => undefined);
    expect(screen.queryByRole('region', { name: DESKTOP_TEXT.missingCardTitle })).toBeNull();
  });

  it('an installed copy: the footer says the release and whether updates are automatic; a checkout has none', async () => {
    resetDependenciesForTests();
    setDependenciesFetchForTests(async () => Promise.reject(new Error('not here')));
    const hlg = makeHlg({ name: 'My Synth ✨' });
    useStore.setState({ server: makeServerState({ project: makeProject({ hlg, install: { release: '0.1.0-1a4dd61', current: '0.1.0-1a4dd61', autoUpdate: true } }) }) });
    const first = renderPanel();
    expect(screen.getByTestId('welcome-install-footer')).toHaveTextContent('halugraph 0.1.0-1a4dd61 · updates automatic');
    first.unmount();
    useStore.setState({ server: makeServerState({ project: makeProject({ hlg, install: { release: 'R-1', current: 'R-1', autoUpdate: false, lastResult: 'failed', failures: 3, lastError: 'offline' } }) }) });
    const second = renderPanel('light');
    expect(screen.getByTestId('welcome-install-footer')).toHaveTextContent('halugraph R-1 · updates off — halugraph update --on · the last update check failed (offline)');
    second.unmount();
    useStore.setState({ server: makeServerState({ project: makeProject({ hlg }) }) });
    renderPanel();
    expect(screen.queryByTestId('welcome-install-footer')).toBeNull();
  });
});
