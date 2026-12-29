import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { AgentCli, AgentTask, Diagnostic } from '../../shared/types';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { workbench } from '../state/workbench';
import { makeCompile, makeDialog, makeProject, makeServerState, makeStatus, makeTask } from '../test/fixtures';
import { onUiEvent, type UiEvents } from '../state/events';
import { AI_STOPPED_TITLE, HALUGRAPH_AI_CHOOSE_FIRST, HALUGRAPH_AI_NOT_OFFERED, HALUGRAPH_AI_STATUS_LABEL, loadChoice, saveAiChoice } from '../launcher/model';
import { resetLauncherForTests, setLauncherFetchForTests, startAgent } from '../launcher/state';
import { resetTerminalsForTests, setTerminalDepsForTests } from '../terminal/terminals';
import { createAppTheme } from '../theme';
import { StatusBar, resetUpdateNoticeForTests, statusHoverColor } from './StatusBar';
import { resetStoppedForTests, useStopped } from '../commands/stop';
import type { CloudPublishInfo, CloudSite } from '../../shared/cloudApi';
import { resetCloudMeForTests, useCloudMe } from '../cloud/usage';
import { T0, makeCloudMe, makeHosted } from '../test/fixtures';

/** The terminal feature's `POST /api/agents/launch`, faked: records the request, answers `terminal`. */
function fakeLaunch(terminalId = 't-new') {
  const launchAgent = vi.fn((req: { agent: AgentCli }) =>
    Promise.resolve({ terminal: { id: terminalId, title: req.agent, kind: 'agent' as const, agent: req.agent, shell: 'default' as const, cols: 80, rows: 24, running: true, createdAt: '2026-09-30T12:00:00.000Z' } }),
  );
  setTerminalDepsForTests({ api: { launchAgent, createTerminal: vi.fn(), deleteTerminal: vi.fn() } });
  return launchAgent;
}

const initial = useStore.getState();
const renderBar = (mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <StatusBar />
    </ThemeProvider>,
  );
const bar = () => document.querySelector('[data-tour="statusbar"]') as HTMLElement;
const d = (id: string, severity: Diagnostic['severity'], source: Diagnostic['source'] = 'validator'): Diagnostic => ({
  id,
  severity,
  code: 'c',
  message: id,
  source,
});

beforeEach(() => {
  resetUiForTests();
  useStore.setState(initial, true);
  useStore.setState({ ready: true, wsConnected: true, server: makeServerState() });
});
afterEach(() => vi.restoreAllMocks());

describe('StatusBar', () => {
  it('renders with data-tour and no busy bar when idle', () => {
    renderBar();
    expect(bar()).not.toBeNull();
    expect(screen.queryByTestId('busy-bar')).toBeNull();
    expect(bar()).toHaveAttribute('data-busy', 'false');
  });

  it('shows the busy bar while any status is busy', () => {
    useStore.setState({ server: makeServerState({ statuses: [makeStatus('compile', { text: 'Compiling main…', progress: 0.42 })] }) });
    renderBar();
    expect(screen.getByTestId('busy-bar')).toBeInTheDocument();
    expect(bar()).toHaveAttribute('data-busy', 'true');
    expect(bar()).toHaveTextContent('Compiling main…');
    expect(bar()).toHaveTextContent('42%');
  });

  it('shows the busy bar while a compile is queued (even without a status)', () => {
    useStore.setState({ server: makeServerState({ compiles: [makeCompile('c1', { state: 'queued' })] }) });
    renderBar();
    expect(screen.getByTestId('busy-bar')).toBeInTheDocument();
  });

  it('shows done / error statuses but hides idle ones', () => {
    useStore.setState({
      server: makeServerState({
        statuses: [
          makeStatus('a', { state: 'error', text: 'Build failed' }),
          makeStatus('b', { state: 'idle', text: 'Sleeping' }),
          makeStatus('c', { state: 'done', text: 'Plan ready' }),
        ],
      }),
    });
    renderBar();
    expect(bar()).toHaveTextContent('Build failed');
    expect(bar()).toHaveTextContent('Plan ready');
    expect(bar()).not.toHaveTextContent('Sleeping');
    expect(screen.queryByTestId('busy-bar')).toBeNull();
  });

  it.each([
    [{ connected: false, waiting: false }, '○', 'No agent'],
    [{ connected: true, waiting: false }, '●', 'Agent connected'],
    [{ connected: true, waiting: true }, '●', 'Agent waiting'],
  ])('agent presence %j', (agent, glyph, text) => {
    useStore.setState({ server: makeServerState({ agent }) });
    renderBar();
    const item = screen.getByTestId('status-agent');
    expect(item).toHaveTextContent(glyph);
    expect(item).toHaveTextContent(text);
  });

  describe('(background tasks) status-tasks', () => {
    const show = (tasks?: AgentTask[]) => {
      useStore.setState({ server: makeServerState(tasks ? { tasks } : {}) });
      return renderBar();
    };

    it('nothing without tasks, with none open, or with only a compile’s task', () => {
      for (const tasks of [undefined, [], [makeTask('a', { state: 'done' })], [makeTask('b', { compileId: 'c1' })]]) {
        const { unmount } = show(tasks);
        expect(screen.queryByTestId('status-tasks')).toBeNull();
        unmount();
      }
    });

    it('counts the open ones, names them in the tooltip, spins, and opens the Agent panel', async () => {
      const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
      const user = userEvent.setup();
      show([makeTask('a', { title: 'Make a reverb' }), makeTask('b', { title: 'Draw icons', state: 'blocked' }), makeTask('c', { state: 'failed' })]);
      const item = screen.getByTestId('status-tasks');
      expect(item).toHaveTextContent(/^2 tasks$/);
      expect(within(item).getByRole('progressbar')).toBeInTheDocument();
      expect(bar()).toHaveAttribute('data-busy', 'true');
      await user.hover(item);
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Make a reverb, Draw icons (needs an answer)');
      expect(item).toHaveAccessibleName('2 tasks, 1 needs an answer');
      await user.click(item);
      expect(showPanel).toHaveBeenCalledWith('agent');
    });

    it('only a blocked one: no spinner, not busy', () => {
      show([makeTask('a', { state: 'blocked' })]);
      const item = screen.getByTestId('status-tasks');
      expect(item).toHaveTextContent(/^1 task$/);
      expect(within(item).queryByRole('progressbar')).toBeNull();
      expect(bar()).toHaveAttribute('data-busy', 'false');
    });
  });

  describe('(M6) how the agent is connected', () => {
    const hoverTip = async (el: HTMLElement) => {
      await userEvent.hover(el);
      return screen.findByRole('tooltip', {}, { timeout: 2000 });
    };

    it('MCP: a tiny "MCP" tag after the presence label; the tooltip says it in words', async () => {
      useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: true, name: 'Claude Code', transport: 'mcp' } }) });
      renderBar();
      const item = screen.getByTestId('status-agent');
      expect(item).toHaveAttribute('data-transport', 'mcp');
      expect(item).toHaveTextContent('Claude Code waiting');
      expect(within(item).getByTestId('status-agent-transport')).toHaveTextContent(/^MCP$/);
      // the item stays a button named by what it shows — the tag is part of it, not a second control
      expect(within(item).queryByRole('button')).toBeNull();
      const tip = await hoverTip(item);
      expect(tip).toHaveTextContent('Claude Code is connected via MCP.');
      expect(tip).toHaveTextContent('Agent panel');
    });

    it('command-line client: no visible tag (it is the classic way), the tooltip still says it', async () => {
      useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: false, name: 'Codex', transport: 'cli' } }) });
      renderBar();
      const item = screen.getByTestId('status-agent');
      expect(item).toHaveAttribute('data-transport', 'cli');
      expect(item).toHaveTextContent(/^●Codex connected$/);
      expect(screen.queryByTestId('status-agent-transport')).toBeNull();
      const tip = await hoverTip(item);
      expect(tip).toHaveTextContent('Codex is connected via the command-line client.');
    });

    it('queued events and the transport share the tooltip', async () => {
      useStore.setState({ server: makeServerState({ pendingEvents: 2, agent: { connected: true, waiting: false, name: 'Claude Code', transport: 'mcp' } }) });
      renderBar();
      const tip = await hoverTip(screen.getByTestId('status-agent'));
      expect(tip).toHaveTextContent('Claude Code is connected via MCP. 2 events queued for the agent.');
    });

    it.each([
      ['no agent (a dropped MCP agent keeps its transport on the server)', { connected: false, waiting: false, name: 'Claude Code', transport: 'mcp' as const }],
      ['an older server without the field', { connected: true, waiting: true, name: 'Claude Code' }],
    ])('nothing about the transport for %s', async (_label, agent) => {
      useStore.setState({ server: makeServerState({ agent }) });
      renderBar();
      const item = screen.getByTestId('status-agent');
      expect(item).not.toHaveAttribute('data-transport');
      expect(screen.queryByTestId('status-agent-transport')).toBeNull();
      const tip = await hoverTip(item);
      expect(tip).not.toHaveTextContent(/via/);
      expect(tip).toHaveTextContent('Agent panel');
    });

    it('the tag stays readable on the busy (accent) bar: it inherits the bar text colour', () => {
      useStore.setState({
        server: makeServerState({ statuses: [makeStatus('compile', { text: 'Compiling…' })], agent: { connected: true, waiting: false, name: 'Claude Code', transport: 'mcp' } }),
      });
      renderBar();
      expect(bar()).toHaveAttribute('data-busy', 'true');
      const tag = screen.getByTestId('status-agent-transport');
      expect(getComputedStyle(tag).color).toBe(getComputedStyle(screen.getByTestId('status-agent')).color);
    });
  });

  it('counts problems from validation + server diagnostics and opens Problems on click', async () => {
    const user = userEvent.setup();
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    useStore.setState({
      validation: [d('1', 'error'), d('2', 'warning'), d('3', 'warning')],
      server: makeServerState({ diagnostics: [d('4', 'error', 'agent'), d('1', 'error')] }),
    });
    renderBar();
    const item = screen.getByTestId('status-problems');
    expect(item).toHaveAccessibleName('Problems: 2 errors, 2 warnings');
    expect(within(item).getByTestId('count-errors')).toHaveTextContent('2');
    expect(within(item).getByTestId('count-warnings')).toHaveTextContent('2');
    await user.click(item);
    expect(showPanel).toHaveBeenCalledWith('problems');
  });

  it('shows a pending-questions badge for dialogs hidden with Later', async () => {
    const user = userEvent.setup();
    useStore.setState({ server: makeServerState({ dialogs: [makeDialog('d1'), makeDialog('d2')] }) });
    renderBar();
    expect(screen.queryByTestId('status-questions')).toBeNull();
    act(() => {
      useUi.getState().hideDialog('d1');
    });
    expect(screen.getByTestId('status-questions')).toHaveTextContent('1 question');
    act(() => useUi.getState().hideDialog('d2'));
    expect(screen.getByTestId('status-questions')).toHaveTextContent('2 questions');
    await user.click(screen.getByTestId('status-questions'));
    expect(useUi.getState().hiddenDialogs).toEqual([]);
  });

  it('(Agent says) the badge counts messages to read apart from questions', async () => {
    const user = userEvent.setup();
    const say = (id: string) => makeDialog(id, { actions: ['OK'], kind: 'say' });
    useStore.setState({ server: makeServerState({ dialogs: [say('m1'), say('m2'), makeDialog('q1', { kind: 'ask' })] }) });
    renderBar();
    act(() => useUi.getState().hideDialog('m1'));
    const badge = () => screen.getByTestId('status-questions');
    expect(badge()).toHaveTextContent(/^1 message$/);
    expect(within(badge()).getByTestId('MarkChatUnreadOutlinedIcon')).toBeInTheDocument();
    await user.hover(badge());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('The agent has a message for you — click to show');
    act(() => useUi.getState().hideDialog('m2'));
    expect(badge()).toHaveTextContent(/^2 messages$/);
    act(() => useUi.getState().hideDialog('q1'));
    expect(badge()).toHaveTextContent(/^1 question · 2 messages$/);
    expect(within(badge()).getByTestId('QuestionAnswerOutlinedIcon')).toBeInTheDocument();
    await user.click(badge());
    expect(useUi.getState().hiddenDialogs).toEqual([]);
  });

  it('shows the git head and the preview URL link', () => {
    useStore.setState({ server: makeServerState({ head: 'abc1234' }) });
    renderBar();
    expect(bar()).toHaveTextContent('abc1234');
    const link = screen.getByRole('link', { name: /preview/i });
    expect(link).toHaveAttribute('href', 'http://127.0.0.1:4747/preview/latest/');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('shows reconnecting when the websocket is down and an error when loading failed', () => {
    useStore.setState({ wsConnected: false });
    const r = renderBar();
    expect(bar()).toHaveTextContent(/Reconnecting/);
    r.unmount();
    useStore.setState({ ready: false, loadError: 'cannot reach the halugraph server', server: null });
    renderBar();
    expect(bar()).toHaveTextContent(/Cannot reach the halugraph server/i);
  });

  it('shows saving and unsaved indicators', () => {
    useStore.setState({ saving: true });
    renderBar();
    expect(bar()).toHaveTextContent(/Saving/);
  });

  it('hover feedback is visible on every status bar background (dark, light, busy)', () => {
    const lum = (rgba: string) => {
      const [r, g, b] = rgba.match(/[\d.]+/g)!.map(Number);
      return (r + g + b) / 3;
    };
    // light, idle: the bar is near-white, so the hover overlay must darken it
    expect(lum(statusHoverColor('light', false))).toBeLessThan(128);
    // dark or busy (accent background): a light overlay
    expect(lum(statusHoverColor('dark', false))).toBeGreaterThan(128);
    expect(lum(statusHoverColor('light', true))).toBeGreaterThan(128);
    expect(lum(statusHoverColor('dark', true))).toBeGreaterThan(128);
  });

  it('never blocks: renders without server state', () => {
    useStore.setState({ server: null });
    renderBar();
    expect(bar()).toBeInTheDocument();
  });
});

describe('StatusBar — Start agent (M5)', () => {
  const withTerminals = (patch: Parameters<typeof makeServerState>[0] = {}) =>
    useStore.setState({ server: makeServerState({ project: makeProject({ root: '/home/ada/synth', terminal: { available: true } }), ...patch }) });
  const serveAgents = (agents: unknown[]) => setLauncherFetchForTests(() => Promise.resolve(new Response(JSON.stringify({ agents }))));
  const capture = () => {
    const seen: UiEvents['openTerminal'][] = [];
    offs.push(onUiEvent('openTerminal', (p) => seen.push(p)));
    return seen;
  };
  let offs: (() => void)[] = [];
  let launch: ReturnType<typeof fakeLaunch>;
  beforeEach(() => {
    resetLauncherForTests();
    resetTerminalsForTests();
    launch = fakeLaunch('t6');
    withTerminals();
    serveAgents([
      { id: 'claude', found: true, version: '2.1.285' },
      { id: 'codex', found: true, version: '0.1.2504251709', outdated: true },
      { id: 'opencode', found: true, version: '1.18.34', firstPrompt: false },
    ]);
  });
  afterEach(() => {
    offs.forEach((f) => f());
    offs = [];
    setLauncherFetchForTests(null);
  });

  it('shows "Start agent" only while no agent is connected', () => {
    const r = renderBar();
    expect(screen.getByTestId('status-start-agent')).toHaveTextContent('Start agent');
    r.unmount();
    withTerminals({ agent: { connected: true, waiting: true } });
    renderBar();
    expect(screen.queryByTestId('status-start-agent')).toBeNull();
  });

  it('the menu lists the agents with their state; a ready one starts in a terminal', async () => {
    const user = userEvent.setup();
    const seen = capture();
    renderBar();
    await user.click(screen.getByTestId('status-start-agent'));
    const menu = await screen.findByRole('menu', { name: 'Start agent' });
    await waitFor(() => expect(within(menu).getByRole('menuitem', { name: /Claude Code/ })).toHaveTextContent('Ready · 2.1.285'));
    expect(within(menu).getByRole('menuitem', { name: /Codex/ })).toHaveTextContent('Needs an update');
    await user.click(within(menu).getByRole('menuitem', { name: /Claude Code/ }));
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'claude' }));
    expect(seen).toEqual([]);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('(OpenCode) the menu lists Claude Code, Codex, OpenCode and Manual instructions…, in that order; a ready OpenCode starts', async () => {
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByTestId('status-start-agent'));
    const menu = await screen.findByRole('menu', { name: 'Start agent' });
    await waitFor(() => expect(within(menu).getByRole('menuitem', { name: /OpenCode/ })).toHaveTextContent('Ready · 1.18.34'));
    expect(within(menu).getAllByRole('menuitem').map((i) => i.textContent)).toEqual([
      expect.stringMatching(/^Claude Code/),
      expect.stringMatching(/^Codex/),
      expect.stringMatching(/^OpenCode/),
      'Manual instructions…',
    ]);
    await user.click(within(menu).getByRole('menuitem', { name: /OpenCode/ }));
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'opencode' }));
  });

  it('(OpenCode) an older server (no OpenCode in its list): the menu has no OpenCode', async () => {
    const user = userEvent.setup();
    serveAgents([
      { id: 'claude', found: true, version: '2.1.285' },
      { id: 'codex', found: true, version: '0.159.2' },
    ]);
    renderBar();
    await user.click(screen.getByTestId('status-start-agent'));
    const menu = await screen.findByRole('menu', { name: 'Start agent' });
    await waitFor(() => expect(within(menu).getByRole('menuitem', { name: /Codex/ })).toHaveTextContent('Ready · 0.159.2'));
    expect(within(menu).queryByRole('menuitem', { name: /OpenCode/ })).toBeNull();
  });

  it('a ready agent already running in a terminal tab (not connected yet): shows that tab instead of starting a second one', async () => {
    const user = userEvent.setup();
    withTerminals({ terminals: [{ id: 't3', title: 'claude', kind: 'agent', agent: 'claude', shell: 'default', cols: 80, rows: 24, running: true, createdAt: '2026-09-30T12:00:00.000Z' }] });
    const seen = capture();
    renderBar();
    await user.click(screen.getByTestId('status-start-agent'));
    const menu = await screen.findByRole('menu', { name: 'Start agent' });
    const item = within(menu).getByRole('menuitem', { name: /Claude Code/ });
    await waitFor(() => expect(item).toHaveTextContent('Running in a terminal tab'));
    await user.click(item);
    expect(launch).not.toHaveBeenCalled();
    expect(seen).toEqual([{ id: 't3' }]);
  });

  it('an agent that needs an update / install opens the Agent panel on it (the launcher shows how)', async () => {
    const user = userEvent.setup();
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    const seen = capture();
    renderBar();
    await user.click(screen.getByTestId('status-start-agent'));
    const menu = await screen.findByRole('menu', { name: 'Start agent' });
    await waitFor(() => expect(within(menu).getByRole('menuitem', { name: /Codex/ })).toHaveTextContent('Needs an update'));
    await user.click(within(menu).getByRole('menuitem', { name: /Codex/ }));
    expect(seen).toEqual([]);
    expect(launch).not.toHaveBeenCalled();
    expect(showPanel).toHaveBeenCalledWith('agent');
    expect(loadChoice('/home/ada/synth')).toBe('codex');
  });

  it('Manual instructions… opens the Agent panel on the manual card', async () => {
    const user = userEvent.setup();
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    renderBar();
    await user.click(screen.getByTestId('status-start-agent'));
    await user.click(await screen.findByRole('menuitem', { name: /Manual instructions/ }));
    expect(showPanel).toHaveBeenCalledWith('agent');
    expect(loadChoice('/home/ada/synth')).toBe('manual');
  });

  it('terminals unavailable: the button goes straight to the manual instructions', async () => {
    const user = userEvent.setup();
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: false, reason: 'off' } }) }) });
    renderBar();
    const item = screen.getByTestId('status-start-agent');
    expect(item).toHaveTextContent('Connect agent');
    await user.click(item);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(showPanel).toHaveBeenCalledWith('agent');
  });

  it('while a launch runs: "Starting Claude Code…"; a click shows its terminal', async () => {
    const user = userEvent.setup();
    const seen = capture();
    await startAgent('claude');
    withTerminals({ terminals: [{ id: 't6', title: 'claude', kind: 'agent', agent: 'claude', shell: 'default', cols: 80, rows: 24, running: true, createdAt: '2026-09-30T12:00:00.000Z' }] });
    renderBar();
    const item = screen.getByTestId('status-start-agent');
    expect(item).toHaveTextContent('Starting Claude Code…');
    seen.length = 0;
    await user.click(item);
    expect(seen).toEqual([{ id: 't6' }]);
  });

  it('(OpenCode) while its launch runs: "Starting OpenCode…"', async () => {
    await startAgent('opencode');
    withTerminals({ terminals: [{ id: 't6', title: 'opencode', kind: 'agent', agent: 'opencode', shell: 'default', cols: 80, rows: 24, running: true, createdAt: '2026-09-30T12:00:00.000Z' }] });
    renderBar();
    expect(screen.getByTestId('status-start-agent')).toHaveTextContent('Starting OpenCode…');
  });

  it('a launch that failed says so; a click shows the Agent panel', async () => {
    const user = userEvent.setup();
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    await startAgent('codex');
    withTerminals({ terminals: [{ id: 't6', title: 'codex', kind: 'agent', agent: 'codex', shell: 'default', cols: 80, rows: 24, running: false, exitCode: 1, createdAt: '2026-09-30T12:00:00.000Z' }] });
    renderBar();
    const item = screen.getByTestId('status-start-agent');
    expect(item).toHaveTextContent('Codex did not start');
    await user.click(item);
    expect(showPanel).toHaveBeenCalledWith('agent');
  });

  it('renders in the light theme and while busy', () => {
    withTerminals({ statuses: [makeStatus('compile')] });
    render(
      <ThemeProvider theme={createAppTheme('light')}>
        <StatusBar />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('status-start-agent')).toBeInTheDocument();
  });
});

// *(halugraph AI, spec §13.17 The launcher)* the status bar's OpenCode entry goes through the quick choice
describe('StatusBar — OpenCode with halugraph AI', () => {
  const ROOT = '/home/artist/projects/my-synth';
  const AI_INFO = { model: 'gemini-3.8-flash', usedMicroUsd: 0, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' };
  const serveAgents = (agents: unknown[]) => setLauncherFetchForTests(() => Promise.resolve(new Response(JSON.stringify({ agents }))));
  const CAPABLE = [
    { id: 'claude', found: true, version: '2.1.285' },
    { id: 'opencode', found: true, version: '1.18.34', firstPrompt: false, halugraphAi: { model: 'gemini-3.8-flash' } },
  ];
  let launch: ReturnType<typeof fakeLaunch>;
  function hosted(agents: unknown[] = CAPABLE) {
    useStore.setState({ server: makeServerState({ project: makeProject({ root: ROOT, terminal: { available: true }, hosted: makeHosted() }) }) });
    useCloudMe.setState({ me: makeCloudMe({ ai: AI_INFO }) });
    serveAgents(agents);
  }
  async function openMenu() {
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByTestId('status-start-agent'));
    const menu = await screen.findByRole('menu', { name: 'Start agent' });
    await waitFor(() => expect(within(menu).getByRole('menuitem', { name: /OpenCode/ })).toHaveTextContent('Ready · 1.18.34'));
    return { user, menu };
  }
  beforeEach(() => {
    resetLauncherForTests();
    resetTerminalsForTests();
    resetCloudMeForTests();
    localStorage.clear();
    launch = fakeLaunch('t7');
  });
  afterEach(() => {
    setLauncherFetchForTests(null);
    resetCloudMeForTests();
  });

  it('remembered halugraph AI and offered: the entry reads "OpenCode (halugraph AI)" and starts it', async () => {
    hosted();
    saveAiChoice(ROOT, 'halugraph');
    const { user, menu } = await openMenu();
    const item = within(menu).getByRole('menuitem', { name: /OpenCode/ });
    await waitFor(() => expect(item).toHaveTextContent(HALUGRAPH_AI_STATUS_LABEL));
    await user.click(item);
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'opencode', ai: 'halugraph' }));
  });

  it('nothing remembered: no launch — the Agent panel on OpenCode and the "choose first" toast', async () => {
    hosted();
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    const { user, menu } = await openMenu();
    const item = within(menu).getByRole('menuitem', { name: /OpenCode/ });
    expect(item).not.toHaveTextContent('halugraph AI');
    await user.click(item);
    expect(launch).not.toHaveBeenCalled();
    expect(showPanel).toHaveBeenCalledWith('agent');
    expect(loadChoice(ROOT)).toBe('opencode');
    expect(useUi.getState().toasts.map((t) => t.message)).toContain(HALUGRAPH_AI_CHOOSE_FIRST);
  });

  it('remembered halugraph AI, not offered now (no capability): no launch — the "not available right now" toast', async () => {
    hosted([CAPABLE[0], { id: 'opencode', found: true, version: '1.18.34', firstPrompt: false }]);
    saveAiChoice(ROOT, 'halugraph');
    vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    const { user, menu } = await openMenu();
    await user.click(within(menu).getByRole('menuitem', { name: /OpenCode/ }));
    expect(launch).not.toHaveBeenCalled();
    expect(useUi.getState().toasts.map((t) => t.message)).toContain(HALUGRAPH_AI_NOT_OFFERED);
  });

  it('remembered own AI: OpenCode starts without ai, the entry reads "OpenCode"', async () => {
    hosted();
    saveAiChoice(ROOT, 'own');
    const { user, menu } = await openMenu();
    const item = within(menu).getByRole('menuitem', { name: /OpenCode/ });
    expect(item).not.toHaveTextContent('halugraph AI');
    await user.click(item);
    expect(launch.mock.calls[0][0]).not.toHaveProperty('ai');
  });

  it('mounts the "OpenCode stopped" watch: a refusal after a halugraph AI terminal started shows its toast', async () => {
    hosted();
    useStore.setState({
      server: makeServerState({
        project: makeProject({ root: ROOT, terminal: { available: true }, hosted: makeHosted() }),
        terminals: [{ id: 't9', title: 'OpenCode · halugraph AI', kind: 'agent', agent: 'opencode', ai: 'halugraph', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-10-11T10:00:00.000Z' }],
      }),
    });
    renderBar();
    expect(useUi.getState().toasts.some((t) => t.title === AI_STOPPED_TITLE)).toBe(false);
    act(() => useCloudMe.setState({ me: makeCloudMe({ ai: { ...AI_INFO, lastError: { code: 'budget-request', text: 'This step needs more.', at: '2026-10-11T10:05:00.000Z' } } }) }));
    await waitFor(() => expect(useUi.getState().toasts.find((t) => t.title === AI_STOPPED_TITLE)?.message).toBe('This step needs more.'));
  });
});

describe('StatusBar — push and the cloud (M7, spec §13.6, §13.8)', () => {
  // dynamic imports keep the module graph of the older tests unchanged
  const mods = async () => ({
    git: await import('../git/state'),
    session: await import('../cloud/session'),
    registry: await import('../commands/registry'),
    fx: await import('../test/fixtures'),
  });
  afterEach(async () => {
    const { git, session, registry } = await mods();
    git.resetGitForTests();
    session.resetCloudSessionForTests();
    registry.__resetCommandsForTests();
  });

  it('↑N shows saved commits not pushed yet; a click pushes', async () => {
    const { git, registry, fx } = await mods();
    const push = vi.fn();
    registry.registerCommand({ id: 'git.push', title: 'Push', category: 'Git', run: push });
    git.useGit.setState({ info: fx.makeGitRemoteInfo({ ahead: 3 }) });
    renderBar();
    const item = screen.getByTestId('status-git');
    expect(item).toHaveTextContent('↑3');
    expect(item).toHaveAccessibleName('3 saved commits are not pushed to origin/main yet — click to push');
    await userEvent.setup().click(item);
    expect(push).toHaveBeenCalled();
  });

  it('nothing to push: no item; a running push shows itself', async () => {
    const { git, fx } = await mods();
    git.useGit.setState({ info: fx.makeGitRemoteInfo({ ahead: 0 }) });
    renderBar();
    expect(screen.queryByTestId('status-git')).toBeNull();
    act(() => git.useGit.setState({ running: fx.makeGitOperation({ kind: 'pull' }) }));
    expect(screen.getByTestId('status-git')).toHaveTextContent('Pulling…');
  });

  it('a session that ended replaces "Reconnecting…" and brings its dialog back', async () => {
    const { session } = await mods();
    useStore.setState({ wsConnected: false });
    renderBar();
    expect(within(bar()).getByText('Reconnecting…')).toBeInTheDocument();
    act(() => session.reportSessionEnd('signed-out'));
    act(() => session.setSessionDialogHidden(true));
    expect(within(bar()).queryByText('Reconnecting…')).toBeNull();
    const item = screen.getByTestId('status-session');
    expect(item).toHaveTextContent('Signed out');
    await userEvent.setup().click(item);
    expect(session.useCloudSession.getState().dialogHidden).toBe(false);
  });

  it('once the session ended, Start agent and ↑N are gone (both would fail); the session item says why', async () => {
    const { git, session, fx } = await mods();
    for (const end of ['workspace-stopped', 'signed-out', 'access-removed'] as const) {
      useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: true }, hosted: fx.makeHosted() }) }) });
      git.useGit.setState({ info: fx.makeGitRemoteInfo({ ahead: 2 }) });
      const r = renderBar();
      expect(screen.getByTestId('status-start-agent')).toBeInTheDocument();
      expect(screen.getByTestId('status-git')).toHaveTextContent('↑2');
      act(() => session.reportSessionEnd(end));
      expect(screen.queryByTestId('status-start-agent'), end).toBeNull();
      expect(screen.queryByTestId('status-git'), end).toBeNull();
      expect(screen.getByTestId('status-session')).toHaveAttribute('data-ended', end);
      r.unmount();
      session.resetCloudSessionForTests();
    }
  });

  it('hosted wording for a lost connection', async () => {
    const { fx } = await mods();
    useStore.setState({ ready: false, loadError: 'cannot reach the halugraph server: Failed to fetch', server: makeServerState({ project: makeProject({ hosted: fx.makeHosted() }) }) });
    renderBar();
    expect(within(bar()).getByText('Cannot reach your workspace')).toBeInTheDocument();
  });
});

describe('the published site (Publishing, spec §13.13)', () => {
  const URL_ = 'https://skmp.halugraph.cc/my-synth/';
  const site = (patch: Partial<CloudSite> = {}): CloudSite => ({ projectId: '0123456789ab', slug: 'my-synth', url: URL_, compile: '20260928-120000', publishedAt: T0, bytes: 1, files: 1, isDefault: false, ...patch });
  const info = (sites: CloudSite[]): CloudPublishInfo => ({ domain: 'halugraph.cc', siteUrl: 'https://skmp.halugraph.cc/', maxSites: 10, maxSiteBytes: 100 * 2 ** 20, maxSiteFiles: 5000, usedBytes: 0, sites });
  function hostedPage(publish: CloudPublishInfo | undefined) {
    window.history.replaceState(null, '', '/skmp/my-synth/');
    useStore.setState({
      server: makeServerState({
        project: makeProject({ hosted: makeHosted() }),
        compiles: [makeCompile('20260928-120000', { state: 'succeeded', finishedAt: T0, previewUrl: '/preview/20260928-120000/' })],
      }),
    });
    useCloudMe.setState({ me: makeCloudMe({ publish, projects: [{ id: '0123456789ab', slug: 'my-synth', createdAt: T0, url: 'https://halugraph.com/skmp/my-synth/', previewBaseUrl: 'https://abcdefghijklmnop.halugraph-preview.com/preview/', running: true }] }), error: null });
  }
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    resetCloudMeForTests();
  });

  it('"Published" right after the preview link: a new-tab link to the site, its build in the tooltip', async () => {
    hostedPage(info([site()]));
    renderBar();
    const item = screen.getByTestId('status-site');
    expect(item).toHaveTextContent('Published');
    expect(item).toHaveAttribute('href', URL_);
    expect(item).toHaveAttribute('target', '_blank');
    expect(item).toHaveAttribute('rel', 'noopener noreferrer');
    const ids = [...bar().querySelectorAll('[data-testid^="status-"]')].map((e) => e.getAttribute('data-testid'));
    expect(ids).toContain('status-preview');
    expect(ids.indexOf('status-site')).toBe(ids.indexOf('status-preview') + 1);
    await userEvent.hover(item);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(`Published at ${URL_} (build 20260928-120000)`);
  });

  it('absent when not published, not served, with an unsafe URL, without publishing, and in local mode', () => {
    const cases: Array<CloudPublishInfo | undefined> = [info([]), info([site({ url: undefined, notServed: 'blocked' })]), info([site({ url: 'javascript:alert(1)' })]), undefined];
    for (const publish of cases) {
      hostedPage(publish);
      const { unmount } = renderBar();
      expect(screen.queryByTestId('status-site'), JSON.stringify(publish)).toBeNull();
      unmount();
    }
    window.history.replaceState(null, '', '/');
    useStore.setState({ server: makeServerState() });
    useCloudMe.setState({ me: makeCloudMe({ publish: info([site()]) }) });
    renderBar();
    expect(screen.queryByTestId('status-site')).toBeNull();
  });
});

describe('StatusBar — (installers) stopped from the editor, an update ready (spec §7.7, §14.5, §14.7)', () => {
  beforeEach(() => {
    resetStoppedForTests();
    resetUpdateNoticeForTests();
    useStore.setState({ server: makeServerState({ project: makeProject({ root: '/home/ada/my synth', platform: 'linux' }) }) });
  });

  it('once stopped: the stopped line with the root quoted for the shell, never "Reconnecting…"; cleared when the server is back', () => {
    act(() => useStopped.setState({ stopped: { root: '/home/ada/my synth', disconnected: false } }));
    renderBar();
    const item = screen.getByTestId('status-stopped');
    expect(item).toHaveTextContent("halugraph stopped. Open it again from the halugraph icon, or run: halugraph '/home/ada/my synth'");
    // the socket closes after the answer
    act(() => useStore.setState({ wsConnected: false }));
    expect(screen.getByTestId('status-stopped')).toBeInTheDocument();
    expect(within(bar()).queryByText('Reconnecting…')).toBeNull();
    expect(useStopped.getState().stopped?.disconnected).toBe(true);
    // started again (halugraph <root>): the page reconnects and is live again
    act(() => useStore.setState({ wsConnected: true }));
    expect(screen.queryByTestId('status-stopped')).toBeNull();
    expect(useStopped.getState().stopped).toBeNull();
    act(() => useStore.setState({ wsConnected: false }));
    expect(within(bar()).getByText('Reconnecting…')).toBeInTheDocument();
  });

  it('once stopped, Start agent and ↑N are gone (both would only fail)', async () => {
    const git = await import('../git/state');
    const fx = await import('../test/fixtures');
    useStore.setState({ server: makeServerState({ project: makeProject({ terminal: { available: true } }) }) });
    git.useGit.setState({ info: fx.makeGitRemoteInfo({ ahead: 2 }) });
    renderBar();
    expect(screen.getByTestId('status-start-agent')).toBeInTheDocument();
    expect(screen.getByTestId('status-git')).toHaveTextContent('↑2');
    act(() => useStopped.setState({ stopped: { root: '/home/ada/my synth', disconnected: false } }));
    expect(screen.queryByTestId('status-start-agent')).toBeNull();
    expect(screen.queryByTestId('status-git')).toBeNull();
    git.resetGitForTests();
  });

  it('a Windows server: the root as the remembered Windows shell types it', () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ root: 'C:\\Users\\Ada\\my synth', platform: 'win32' }) }) });
    act(() => useStopped.setState({ stopped: { root: 'C:\\Users\\Ada\\my synth', disconnected: true } }));
    useStore.setState({ wsConnected: false });
    renderBar('light');
    expect(screen.getByTestId('status-stopped').textContent).toMatch(/run: halugraph ('C:\\Users\\Ada\\my synth'|"C:\\Users\\Ada\\my synth")$/);
  });

  it('an installed copy with an update ready: one info toast per page load naming the new release', () => {
    const install = { release: '0.1.0-aaaaaaa', current: '0.2.0-bbbbbbb', autoUpdate: true };
    useStore.setState({ server: makeServerState({ project: makeProject({ install }) }) });
    const r = renderBar();
    const toasts = () => useUi.getState().toasts.filter((t) => t.message.startsWith('halugraph 0.2.0'));
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ level: 'info', message: 'halugraph 0.2.0-bbbbbbb is ready. It starts when this project starts again (File → Stop halugraph, then open it again).' });
    // a new state (the WebSocket), a remount: still one
    act(() => useStore.setState({ server: makeServerState({ project: makeProject({ install: { ...install } }) }) }));
    r.unmount();
    renderBar();
    expect(toasts()).toHaveLength(1);
  });

  it('no toast without an update (current = release), without an install, or in a checkout', () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ install: { release: 'R-1', current: 'R-1', autoUpdate: true } }) }) });
    const r = renderBar();
    r.unmount();
    useStore.setState({ server: makeServerState() });
    renderBar();
    expect(useUi.getState().toasts.filter((t) => t.message.includes('is ready'))).toEqual([]);
  });
});
