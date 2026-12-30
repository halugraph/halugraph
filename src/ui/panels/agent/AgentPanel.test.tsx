import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { CompileRecord, Diagnostic, LogEntry, NotificationEntry, ServerState } from '../../../shared/types';
import { api } from '../../api/client';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetWorkbenchForTests, workbench } from '../../state/workbench';
import { flushPromises, makeCompile, makeDialog, makeGraph, makeServerState, makeStatus, makeTask } from '../../test/fixtures';
import { resetCompileFocusForTests, useCompileFocus } from '../compiles/focus';
import { resetCompileGroupsForTests } from './compileGroupState';
import { createAppTheme } from '../../theme';
import { AgentPanel } from '../AgentPanel';
import { onUiEvent, type UiEvents } from '../../state/events';
import { showConnect } from '../../launcher/connect';
import { resetLauncherForTests, setLauncherFetchForTests, startAgent, useLauncher } from '../../launcher/state';
import { resetTerminalsForTests, setTerminalDepsForTests } from '../../terminal/terminals';
import type { AgentCli, TerminalInfo } from '../../../shared/types';
import { makeCloudMe, makeHosted, makeProject } from '../../test/fixtures';
import { resetCloudMeForTests, useCloudMe } from '../../cloud/usage';
import { resetAiStoppedForTests } from '../../launcher/AiStoppedNotice';
import { resetDialogHistoryForTests } from './dialogHistory';
import { DRAFT_STORAGE_KEY } from './Composer';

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
      <AgentPanel />
    </ThemeProvider>,
  );
const at = (s: number) => new Date(Date.UTC(2026, 8, 28, 12, 0, s)).toISOString();
const log = (id: string, s: number, patch: Partial<LogEntry> = {}): LogEntry => ({ id, level: 'info', text: `log ${id}`, source: 'agent', createdAt: at(s), ...patch });
const note = (id: string, s: number, patch: Partial<NotificationEntry> = {}): NotificationEntry => ({ id, level: 'info', message: `note ${id}`, source: 'agent', createdAt: at(s), ...patch });

function setServer(patch: Partial<ServerState>) {
  useStore.setState({ server: makeServerState(patch) });
}
const timeline = () => screen.getByRole('log', { name: 'Agent timeline' });
const box = () => screen.getByRole('textbox', { name: 'Message to the agent' });
/** A saved graph (nothing to save before a message). */
function savedGraph(name: string) {
  useStore.getState().createGraph(name, makeGraph());
  useStore.setState((s) => ({ graphs: { ...s.graphs, [name]: { ...s.graphs[name], onDisk: true, dirty: false } } }));
}

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  resetDialogHistoryForTests();
  resetLauncherForTests();
  useStore.setState(initial, true);
  setServer({});
});
afterEach(() => {
  resetDialogHistoryForTests();
  setLauncherFetchForTests(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AgentPanel — presence', () => {
  it('no agent: says so and shows how to connect', () => {
    renderPanel();
    expect(document.querySelector('[data-tour="agent"]')).toBeInTheDocument();
    expect(screen.getByTestId('agent-presence')).toHaveTextContent('No agent connected');
    expect(screen.getByTestId('agent-connect-card')).toBeInTheDocument();
  });

  it('waiting agent: ready, with name and last seen; no connect card', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(at(0)) + 120_000);
    setServer({ agent: { connected: true, waiting: true, name: 'Fake agent ✨', lastSeen: at(0) } });
    renderPanel();
    const p = screen.getByTestId('agent-presence');
    expect(p).toHaveTextContent('Fake agent ✨');
    expect(p).toHaveTextContent(/ready/i);
    expect(p).toHaveTextContent('2 min ago');
    expect(screen.queryByTestId('agent-connect-card')).toBeNull();
    expect(p).toHaveAttribute('data-presence', 'waiting');
  });

  it('(background tasks) ready with open tasks: says how many run, compile tasks included; otherwise the usual line', () => {
    const agent = { connected: true, waiting: true };
    const one = [makeTask('a'), makeTask('old', { state: 'done' })];
    setServer({ agent, tasks: one });
    renderPanel();
    const p = screen.getByTestId('agent-presence');
    expect(p).toHaveTextContent('Ready to talk — 1 task running in the background.');
    act(() => setServer({ agent, tasks: [...one, makeTask('b', { compileId: 'c1' })] }));
    expect(p).toHaveTextContent('Ready to talk — 2 tasks running in the background.');
    act(() => setServer({ agent, tasks: [...one, makeTask('q', { state: 'blocked' })] }));
    expect(p).toHaveTextContent('Ready to talk — 2 tasks in the background, 1 needs an answer.');
    act(() => setServer({ agent, tasks: [] }));
    expect(p).toHaveTextContent('Waiting for work — compile or send a message.');
    act(() => setServer({ agent: { connected: true, waiting: false }, tasks: one }));
    expect(p).toHaveTextContent('Busy with a request');
  });

  it('(background tasks) a task card stands in the timeline with its lines, not beside them', () => {
    setServer({
      tasks: [makeTask('t', { title: 'Make a reverb' })],
      log: [log('u', 1, { taskId: 't', text: 'Wrote the impulse' }), log('x', 2, { text: 'Hello' })],
    });
    renderPanel();
    const card = within(timeline()).getByTestId('timeline-task');
    expect(card).toHaveTextContent('Wrote the impulse');
    expect(within(timeline()).getAllByText('Wrote the impulse')).toHaveLength(1);
    expect(within(timeline()).getAllByTestId('timeline-agent')).toHaveLength(1);
  });

  it('an agent that dropped (not connected, but seen and named before): no agent, never "working"', () => {
    setServer({ agent: { connected: false, waiting: false, name: 'Claude', lastSeen: at(0) } });
    renderPanel();
    const p = screen.getByTestId('agent-presence');
    expect(p).toHaveAttribute('data-presence', 'none');
    expect(p).toHaveTextContent('No agent connected');
    expect(p).not.toHaveTextContent(/working/);
    expect(screen.getByTestId('agent-connect-card')).toBeInTheDocument();
  });

  it('connected but busy', () => {
    setServer({ agent: { connected: true, waiting: false } });
    renderPanel();
    expect(screen.getByTestId('agent-presence')).toHaveTextContent(/Agent is working/);
    expect(screen.getByTestId('agent-presence')).toHaveAttribute('data-presence', 'connected');
  });

  it('can still show the connect card on demand while connected', async () => {
    setServer({ agent: { connected: true, waiting: true } });
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'How to connect' }));
    expect(screen.getByTestId('agent-connect-card')).toBeInTheDocument();
  });

  it.each([
    [{ connected: true, waiting: true, name: 'Claude Code', transport: 'mcp' as const }, 'mcp', 'Connected via MCP'],
    [{ connected: true, waiting: false, name: 'Claude Code', transport: 'mcp' as const }, 'mcp', 'Connected via MCP'],
    [{ connected: true, waiting: true, name: 'Codex', transport: 'cli' as const }, 'cli', 'Connected via the command-line client'],
  ])('(M6) shows how the agent is connected: %j', (agent, transport, text) => {
    setServer({ agent });
    renderPanel();
    const p = screen.getByTestId('agent-presence');
    const note = within(p).getByTestId('agent-transport');
    expect(note).toHaveAttribute('data-transport', transport);
    expect(note).toHaveTextContent(text);
    expect(p).toHaveAttribute('data-transport', transport);
  });

  it('(M6) no transport line without an agent, for a dropped agent, or from an older server', () => {
    setServer({ agent: { connected: false, waiting: false, name: 'Claude Code', transport: 'mcp' } });
    const { unmount } = renderPanel();
    expect(screen.queryByTestId('agent-transport')).toBeNull();
    expect(screen.getByTestId('agent-presence')).not.toHaveAttribute('data-transport');
    unmount();
    setServer({ agent: { connected: true, waiting: true, name: 'Claude Code' } });
    renderPanel('light');
    expect(screen.queryByTestId('agent-transport')).toBeNull();
    expect(screen.getByTestId('agent-presence')).toHaveTextContent('Claude Code is ready');
  });

  it('(M6) follows the presence live: MCP → dropped → back over the client', () => {
    setServer({ agent: { connected: true, waiting: true, name: 'Claude Code', transport: 'mcp' } });
    renderPanel();
    expect(screen.getByTestId('agent-transport')).toHaveAttribute('data-transport', 'mcp');
    act(() => setServer({ agent: { connected: false, waiting: false, name: 'Claude Code', transport: 'mcp' } }));
    expect(screen.queryByTestId('agent-transport')).toBeNull();
    act(() => setServer({ agent: { connected: true, waiting: false, name: 'Claude Code', transport: 'cli' } }));
    expect(screen.getByTestId('agent-transport')).toHaveTextContent('Connected via the command-line client');
  });

  it.each([
    [0, null],
    [1, '1 request waiting for the agent'],
    [2, '2 requests waiting for the agent'],
  ])('pending events %d', (n, text) => {
    setServer({ pendingEvents: n });
    renderPanel();
    if (text) expect(screen.getByTestId('agent-pending')).toHaveTextContent(text);
    else expect(screen.queryByTestId('agent-pending')).toBeNull();
  });
});

describe('AgentPanel — launcher (M5)', () => {
  const agentTerm = (id: string, patch: Partial<TerminalInfo> = {}): TerminalInfo => ({
    id,
    title: 'claude',
    kind: 'agent',
    agent: 'claude',
    shell: 'default',
    cols: 80,
    rows: 24,
    running: true,
    createdAt: at(0),
    ...patch,
  });
  const withTerminals = (patch: Partial<ServerState> = {}) => setServer({ project: makeProject({ terminal: { available: true } }), ...patch });
  beforeEach(() => {
    resetTerminalsForTests();
    fakeLaunch('t1');
    setLauncherFetchForTests(() => Promise.resolve(new Response(JSON.stringify({ agents: [{ id: 'claude', found: true, version: '2.1.0' }, { id: 'codex', found: true, version: '0.159.2' }] }))));
  });

  it('no agent: the launcher, and Start Claude Code opens its terminal', async () => {
    const user = userEvent.setup();
    withTerminals();
    const seen: UiEvents['openTerminal'][] = [];
    const off = onUiEvent('openTerminal', (p) => seen.push(p));
    const launch = fakeLaunch();
    renderPanel();
    expect(screen.getByTestId('agent-presence')).toHaveTextContent('Start one below');
    const launcher = screen.getByTestId('agent-launcher');
    await user.click(await within(launcher).findByRole('button', { name: 'Start Claude Code' }));
    off();
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'claude' }));
    expect(seen).toEqual([]);
    expect(within(launcher).getByTestId('launcher-progress')).toBeInTheDocument();
  });

  it('terminals unavailable: the launcher shows only the manual card, with the reason', () => {
    setServer({ project: makeProject({ terminal: { available: false, reason: 'the host is not loopback' } }) });
    renderPanel();
    expect(screen.getByTestId('launcher-unavailable')).toHaveTextContent('the host is not loopback');
    expect(screen.getByTestId('agent-connect-card')).toBeInTheDocument();
  });

  it('connected: no launcher until asked; then it warns that an agent is connected', async () => {
    const user = userEvent.setup();
    withTerminals({ agent: { connected: true, waiting: true, name: 'Claude' } });
    renderPanel();
    expect(screen.queryByTestId('agent-launcher')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'How to connect' }));
    expect(screen.getByTestId('launcher-connected-warning')).toHaveTextContent('Claude is already connected');
  });

  it('*(auto start)* asked for while the agent that ended still counts as connected: the launcher shows, and goes once the new one is there', async () => {
    withTerminals({ agent: { connected: true, waiting: false, name: 'OpenCode' } });
    renderPanel();
    act(() => showConnect());
    expect(screen.getByTestId('agent-launcher')).toBeInTheDocument();
    const pending = { agent: 'claude' as const, startedAt: Date.now(), knownIds: [], wasConnected: false, terminalId: 't9' };
    act(() => useLauncher.setState({ pending: { ...pending, failure: 'error' } }));
    act(() => useLauncher.setState({ pending: null }));
    expect(screen.getByTestId('agent-launcher')).toBeInTheDocument();
    act(() => useLauncher.setState({ pending }));
    act(() => useLauncher.setState({ pending: null }));
    expect(screen.queryByTestId('agent-launcher')).toBeNull();
  });

  it('the agent terminal is one click away while connected', async () => {
    const user = userEvent.setup();
    withTerminals({ agent: { connected: true, waiting: true }, terminals: [agentTerm('t3')] });
    const seen: UiEvents['openTerminal'][] = [];
    const off = onUiEvent('openTerminal', (p) => seen.push(p));
    renderPanel();
    await user.click(within(screen.getByTestId('agent-presence')).getByRole('button', { name: 'Open its terminal' }));
    off();
    expect(seen).toEqual([{ id: 't3' }]);
  });

  it('no "Open its terminal" without an agent terminal', () => {
    withTerminals({ agent: { connected: true, waiting: true }, terminals: [agentTerm('t1', { kind: 'shell', agent: undefined })] });
    renderPanel();
    expect(screen.queryByRole('button', { name: 'Open its terminal' })).toBeNull();
  });

  it('a launch that just connected stays visible for a moment ("connected"), then the panel is the conversation', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    withTerminals();
    startAgent('claude');
    renderPanel();
    act(() => withTerminals({ agent: { connected: true, waiting: true, name: 'claude' }, terminals: [agentTerm('t1')] }));
    expect(screen.getByTestId('launcher-progress')).toHaveAttribute('data-phase', 'connected');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.queryByTestId('agent-launcher')).toBeNull();
  });
});

describe('AgentPanel — statuses', () => {
  it('lists statuses with progress and state', () => {
    setServer({
      statuses: [
        makeStatus('compile', { text: 'Compiling main…', progress: 0.42 }),
        makeStatus('lint', { text: 'Linting', state: 'busy' }),
        makeStatus('tests', { text: 'Tests failed', state: 'error' }),
        makeStatus('plan', { text: 'Plan ready', state: 'done' }),
        makeStatus('sleep', { text: 'Idle', state: 'idle' }),
      ],
    });
    renderPanel();
    const list = screen.getByRole('list', { name: 'Agent statuses' });
    const compile = within(list).getByTestId('agent-status-compile');
    expect(compile).toHaveTextContent('Compiling main…');
    expect(compile).toHaveTextContent('42%');
    expect(within(compile).getByRole('progressbar', { name: 'Compiling main… progress' })).toHaveAttribute('aria-valuenow', '42');
    expect(within(within(list).getByTestId('agent-status-lint')).getByRole('progressbar', { name: 'Linting progress' })).not.toHaveAttribute('aria-valuenow');
    expect(within(list).getByTestId('agent-status-tests')).toHaveAttribute('data-state', 'error');
    expect(within(list).getByTestId('agent-status-plan')).toHaveAttribute('data-state', 'done');
    expect(within(list).getByTestId('agent-status-sleep')).toHaveAttribute('data-state', 'idle');
  });

  it('no statuses → no list', () => {
    renderPanel();
    expect(screen.queryByRole('list', { name: 'Agent statuses' })).toBeNull();
  });
});

describe('AgentPanel — timeline', () => {
  it('shows log entries by source, notifications and an empty hint', () => {
    const { unmount } = renderPanel();
    expect(within(timeline()).getByText(/appear here/)).toBeInTheDocument();
    unmount();
    setServer({
      log: [
        log('1', 1, { source: 'server', text: 'halugraph started' }),
        log('2', 2, { source: 'user', text: 'Make it purple' }),
        log('3', 3, { source: 'agent', text: 'On it!' }),
        log('4', 5, { source: 'agent', level: 'error', text: 'npm failed' }),
      ],
      notifications: [note('n1', 4, { title: 'Done', message: 'Purple applied', level: 'success' })],
    });
    renderPanel();
    const items = within(timeline()).getAllByTestId(/^timeline-/);
    expect(items.map((i) => i.dataset.testid)).toEqual(['timeline-server', 'timeline-user', 'timeline-agent', 'timeline-notification', 'timeline-agent']);
    expect(items[1]).toHaveTextContent('Make it purple');
    expect(items[3]).toHaveTextContent('Done');
    expect(items[3]).toHaveTextContent('Purple applied');
    expect(items[4]).toHaveAttribute('data-level', 'error');
  });

  it('does not repeat the server line of a build notification', () => {
    setServer({
      log: [log('1', 1, { source: 'server', text: 'Build c1 ready — app' })],
      notifications: [note('n1', 1, { source: 'server', level: 'success', message: 'Build c1 ready — app' })],
    });
    renderPanel();
    expect(within(timeline()).getAllByText('Build c1 ready — app')).toHaveLength(1);
  });

  it('shows answered dialogs (tracked while mounted)', async () => {
    vi.spyOn(api, 'getDialog').mockResolvedValue({
      dialog: makeDialog('d1', { title: 'Pick a color', state: 'answered', answer: { action: 'Yes', text: 'blue', answeredAt: at(9) } }),
    });
    setServer({ dialogs: [makeDialog('d1', { title: 'Pick a color' })] });
    renderPanel();
    await act(async () => {
      setServer({ dialogs: [] });
      await flushPromises();
    });
    const item = within(timeline()).getByTestId('timeline-dialog');
    expect(item).toHaveTextContent('Pick a color');
    expect(item).toHaveTextContent('You answered');
    expect(item).toHaveTextContent('Yes');
    expect(item).toHaveTextContent('blue');
  });

  it('(Agent says) a message read with its only button says "You read it"; a message with a choice or a text keeps "You answered"', async () => {
    const say = (id: string, title: string, patch = {}) => makeDialog(id, { title, kind: 'say', actions: ['OK'], ...patch });
    const answered = {
      m1: say('m1', 'What I changed', { state: 'answered', answer: { action: 'OK', answeredAt: at(9) } }),
      m2: say('m2', 'Report', { actions: ['Open preview', 'OK'], state: 'answered', answer: { action: 'Open preview', answeredAt: at(9) } }),
      m3: say('m3', 'Anything off?', { input: {}, state: 'answered', answer: { action: 'OK', text: 'all good', answeredAt: at(9) } }),
    } as Record<string, ReturnType<typeof makeDialog>>;
    vi.spyOn(api, 'getDialog').mockImplementation(async (id: string) => ({ dialog: answered[id] }));
    setServer({ dialogs: [say('m1', 'What I changed'), say('m2', 'Report'), say('m3', 'Anything off?')] });
    renderPanel();
    await act(async () => {
      setServer({ dialogs: [] });
      await flushPromises();
    });
    const items = within(timeline()).getAllByTestId('timeline-dialog');
    const byTitle = (t: string) => items.find((i) => i.textContent?.includes(t))!;
    expect(byTitle('What I changed')).toHaveTextContent('You read it');
    expect(within(byTitle('What I changed')).getByTestId('ChatOutlinedIcon')).toBeInTheDocument();
    expect(byTitle('What I changed')).toHaveAttribute('data-kind', 'say');
    expect(byTitle('Report')).toHaveTextContent('You answered Open preview');
    expect(byTitle('Anything off?')).toHaveTextContent('all good');
    expect(byTitle('Anything off?')).not.toHaveTextContent('You read it');
  });

  it('shows cancelled dialogs', async () => {
    vi.spyOn(api, 'getDialog').mockResolvedValue({ dialog: makeDialog('d1', { title: 'Old question', state: 'cancelled' }) });
    setServer({ dialogs: [makeDialog('d1', { title: 'Old question' })] });
    renderPanel();
    await act(async () => {
      setServer({ dialogs: [] });
      await flushPromises();
    });
    expect(within(timeline()).getByTestId('timeline-dialog')).toHaveTextContent(/withdrawn|cancelled/i);
  });

  it('sticks to the bottom; when scrolled up, new entries show a jump button', async () => {
    setServer({ log: [log('1', 1)] });
    const user = userEvent.setup();
    renderPanel();
    const el = timeline();
    let top = 0;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 200 });
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
    act(() => setServer({ log: [log('1', 1), log('2', 2)] }));
    expect(top).toBe(1000); // followed the new entry
    top = 100;
    fireEvent.scroll(el);
    act(() => setServer({ log: [log('1', 1), log('2', 2), log('3', 3)] }));
    expect(top).toBe(100); // did not jump while the user reads older entries
    const jump = screen.getByRole('button', { name: /new/ });
    expect(jump).toHaveTextContent('1 new');
    await user.click(jump);
    expect(top).toBe(1000);
    expect(screen.queryByRole('button', { name: /new/ })).toBeNull();
  });

  it('keeps following when the server log is full (oldest entries drop, the length stays the same)', () => {
    // the server keeps the newest 500 log lines: at the cap every new line pushes the oldest out
    setServer({ log: [log('1', 1), log('2', 2), log('3', 3)] });
    renderPanel();
    const el = timeline();
    let top = 0;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 200 });
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
    act(() => setServer({ log: [log('2', 2), log('3', 3), log('4', 4)] }));
    expect(top).toBe(1000); // followed although the list length did not change

    top = 100;
    fireEvent.scroll(el);
    act(() => setServer({ log: [log('3', 3), log('4', 4), log('5', 5), log('6', 6)].slice(-3) }));
    expect(top).toBe(100);
    expect(screen.getByRole('button', { name: /new/ })).toHaveTextContent('2 new');
  });

  it('does not count old entries dropping out as new ones', () => {
    setServer({ log: [log('1', 1), log('2', 2), log('3', 3)] });
    renderPanel();
    const el = timeline();
    let top = 100;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 200 });
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
    fireEvent.scroll(el);
    act(() => setServer({ log: [log('2', 2), log('3', 3)] }));
    expect(screen.queryByRole('button', { name: /new/ })).toBeNull();
    expect(top).toBe(100);
  });
});

describe('AgentPanel — compile cards (compile updates, spec §7.5)', () => {
  const ID = '20260928-120000';
  const upd = (id: string, s: number, text = `update ${id}`, patch: Partial<LogEntry> = {}) => log(id, s, { compileId: ID, text, ...patch });
  const srv = (id: string, s: number, text: string, patch: Partial<LogEntry> = {}) => log(id, s, { source: 'server', text, ...patch });
  const requested = srv('req', 1, `Compile ${ID} of synth requested`, { compileId: ID });
  const running = (patch: Partial<CompileRecord> = {}) => makeCompile(ID, { graph: 'synth', state: 'running', requestedAt: at(1), startedAt: at(2), progress: { text: 'Planning', value: 0.25 }, ...patch });
  const ended = (state: 'succeeded' | 'failed' | 'cancelled', patch: Partial<CompileRecord> = {}) => running({ state, finishedAt: at(50), progress: undefined, ...patch });
  const cardEl = () => within(timeline()).getByTestId('timeline-compile');
  /** The timeline's direct children that are items (cards, lines, notifications, pending messages). */
  const children = () => Array.from(timeline().children).filter((el) => (el as HTMLElement).dataset.testid?.startsWith('timeline-')) as HTMLElement[];
  const expand = () => fireEvent.click(within(cardEl()).getByRole('button', { name: /^Show details/ }));
  const updates = [requested, upd('u1', 3, 'Read synth: 9 nodes; reviewing it next'), upd('u2', 4, 'Reviewed it: no problems; planning next'), upd('u3', 5, 'Planned 9 nodes: 7 reused, 2 new; writing the 2 new ones next'), upd('u4', 6, 'Wrote 1 of 2 modules; the filter next')];

  beforeEach(() => {
    resetCompileGroupsForTests();
    resetCompileFocusForTests();
  });

  it.each(['dark', 'light'] as const)('the card root (%s): a named group, silent for the live region, with test hooks', (mode) => {
    setServer({ log: updates, compiles: [running()] });
    renderPanel(mode);
    const card = cardEl();
    expect(card).toHaveAttribute('role', 'group');
    expect(card).toHaveAttribute('aria-label', `Compile of synth (${ID}), Running`);
    expect(card).toHaveAttribute('aria-live', 'off');
    expect(card).toHaveAttribute('data-compile-id', ID);
    expect(card).toHaveAttribute('data-state', 'running');
    expect(screen.getByRole('group', { name: `Compile of synth (${ID}), Running` })).toBe(card);
  });

  it('header: the graph, the state chip and the duration; expanded, the id and the start time; the duration hidden from screen readers', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(at(2)) + 65_000);
    setServer({ log: updates, compiles: [running()] });
    renderPanel();
    const card = cardEl();
    expect(card).toHaveTextContent('Compile of synth');
    expect(within(card).getByText('Running')).toBeInTheDocument();
    expect(within(card).queryByTestId('compile-id')).toBeNull();
    expect(within(card).queryByTestId('compile-started')).toBeNull();
    expect(within(card).getByTestId('compile-duration')).toHaveTextContent('1 min 5 s');
    expand();
    expect(within(card).getByTestId('compile-id')).toHaveTextContent(ID);
    const start = within(card).getByTestId('compile-started');
    expect(start.tagName).toBe('TIME');
    expect(start).toHaveAttribute('dateTime', at(2));
    const duration = within(card).getByTestId('compile-duration');
    expect(duration).toHaveAttribute('aria-hidden', 'true');
    expect(duration).toHaveTextContent('1 min 5 s');
  });

  it('live, collapsed: the bar and the newest update on one line, marked; expanded: the progress text and every update', () => {
    setServer({ log: updates, compiles: [running()] });
    renderPanel();
    const card = cardEl();
    expect(card).not.toHaveTextContent('Planning');
    expect(within(card).getByTestId('compile-update')).toHaveTextContent('Wrote 1 of 2');
    expect(within(card).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');
    expand();
    expect(card).toHaveTextContent('Planning');
    const rows = within(card).getAllByTestId('compile-update').slice(1);
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('Reviewed it'), expect.stringContaining('Planned 9 nodes'), expect.stringContaining('Wrote 1 of 2')]);
    expect(rows[2]).toHaveAttribute('data-latest', 'true');
    expect(rows[2]).toHaveAttribute('aria-current', 'step');
    expect(rows[1]).not.toHaveAttribute('data-latest');
    expect(rows[1]).not.toHaveAttribute('aria-current');
    expect(rows[2].querySelector('time')).toHaveAttribute('dateTime', at(6));
  });

  it('queued: "Waiting for the agent…"', () => {
    setServer({ log: [requested], compiles: [makeCompile(ID, { graph: 'synth', state: 'queued', requestedAt: at(1) })] });
    renderPanel();
    expect(cardEl()).toHaveAttribute('data-state', 'queued');
    expect(cardEl()).toHaveTextContent('Waiting for the agent…');
    expect(within(cardEl()).queryByTestId('compile-duration')).toBeNull();
  });

  it('queued while halugraph prepares it: "Preparing — copying the app of <prev>…" with a bar, never "Waiting for the agent…"; the status list keeps nothing the card does not say', () => {
    const PREV = '20260928-110000';
    const prepReq = srv('req', 1, `Compile ${ID} of synth requested (preparing it from ${PREV})`, { compileId: ID });
    setServer({
      agent: { connected: true, waiting: true, name: 'Claude Code' },
      log: [prepReq],
      compiles: [makeCompile(ID, { graph: 'synth', state: 'queued', requestedAt: at(1), preparingFrom: PREV })],
      statuses: [makeStatus('compile', { text: `Preparing ${ID} from ${PREV}…`, state: 'busy' })],
    });
    renderPanel();
    const card = cardEl();
    expect(card).toHaveTextContent(`Preparing — copying the app of ${PREV}…`);
    expect(card).not.toHaveTextContent('Waiting for the agent');
    expect(within(card).getByRole('progressbar', { name: `Preparing ${ID}` })).toBeInTheDocument();
    // prepared: the agent gets it — waiting for it now
    act(() => setServer({ agent: { connected: true, waiting: true, name: 'Claude Code' }, log: [prepReq], compiles: [makeCompile(ID, { graph: 'synth', state: 'queued', requestedAt: at(1) })] }));
    expect(cardEl()).toHaveTextContent('Waiting for the agent…');
    expect(cardEl()).not.toHaveTextContent('Preparing');
  });

  it('the live card stays the last item, below a user message and an "Agent connected" line, above messages still sending', async () => {
    let resolve!: () => void;
    useStore.setState({ sendAgentMessage: vi.fn(() => new Promise<void>((r) => (resolve = r))) });
    setServer({ log: [requested], compiles: [makeCompile(ID, { graph: 'synth', state: 'queued', requestedAt: at(1) })] });
    const user = userEvent.setup();
    renderPanel();
    act(() => setServer({ log: [requested, srv('hello', 20, 'Agent connected: Claude'), upd('u1', 21)], compiles: [running({ startedAt: at(21) })] }));
    expect(children().map((el) => el.dataset.testid)).toEqual(['timeline-server', 'timeline-compile']);
    act(() =>
      setServer({
        log: [requested, srv('hello', 20, 'Agent connected: Claude'), upd('u1', 21), log('m', 22, { source: 'user', text: 'make it red' }), upd('u2', 23)],
        compiles: [running({ startedAt: at(21) })],
      }),
    );
    expect(children().map((el) => el.dataset.testid)).toEqual(['timeline-server', 'timeline-user', 'timeline-compile']);
    await user.type(box(), 'and louder{Enter}');
    await act(async () => resolve());
    expect(children().map((el) => el.dataset.testid)).toEqual(['timeline-server', 'timeline-user', 'timeline-compile', 'timeline-pending']);
  });

  it("the status list leaves out the server's compile status while a card is live; the agent's own status stays", () => {
    const statuses = [makeStatus('compile', { text: 'Planning', progress: 0.25 }), makeStatus('agent', { text: 'Compiling synth…' })];
    setServer({ statuses, log: updates, compiles: [running()] });
    renderPanel();
    const list = screen.getByRole('list', { name: 'Agent statuses' });
    expect(within(list).queryByTestId('agent-status-compile')).toBeNull();
    expect(within(list).getByTestId('agent-status-agent')).toHaveTextContent('Compiling synth…');
    act(() => setServer({ statuses, log: updates, compiles: [ended('succeeded')] }));
    expect(within(screen.getByRole('list', { name: 'Agent statuses' })).getByTestId('agent-status-compile')).toBeInTheDocument();
  });

  it('only the compile status: the list is hidden while the card shows it', () => {
    setServer({ statuses: [makeStatus('compile', { text: 'Planning' })], log: updates, compiles: [running()] });
    renderPanel();
    expect(screen.queryByRole('list', { name: 'Agent statuses' })).toBeNull();
  });

  it('"Show details (N)" toggles aria-expanded and shows the server lines; "Show fewer" folds them again', async () => {
    setServer({ log: updates, compiles: [running()] });
    const user = userEvent.setup();
    renderPanel();
    const toggle = within(cardEl()).getByRole('button', { name: 'Show details (5) — Compile of synth' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(cardEl()).queryByTestId('compile-system')).toBeNull();
    await user.click(toggle);
    const fewer = within(cardEl()).getByRole('button', { name: 'Show fewer — Compile of synth' });
    expect(fewer).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById(fewer.getAttribute('aria-controls')!)).toBeInTheDocument();
    expect(within(cardEl()).getByTestId('compile-system')).toHaveTextContent(`Compile ${ID} of synth requested`);
    expect(within(cardEl()).getAllByTestId('compile-update')).toHaveLength(4);
    await user.click(fewer);
    expect(within(cardEl()).getAllByTestId('compile-update')).toHaveLength(1);
  });

  it('succeeded: collapses to its outcome in the same place; the done line and its notification are folded into it', () => {
    setServer({ log: [...updates, log('x', 7, { text: 'unrelated' })], compiles: [running()] });
    renderPanel();
    const before = children().map((el) => el.dataset.testid);
    expect(before).toEqual(['timeline-agent', 'timeline-compile']);
    const message = `Build ${ID} ready — a tiny synth`;
    act(() =>
      setServer({
        log: [...updates, log('x', 7, { text: 'unrelated' }), srv('done', 50, message, { compileId: ID })],
        notifications: [note('n', 50, { source: 'server', level: 'success', title: 'Compiled synth', message })],
        compiles: [ended('succeeded', { summary: 'a tiny synth' })],
      }),
    );
    expect(children().map((el) => el.dataset.testid)).toEqual(before);
    const card = cardEl();
    expect(card).toHaveAttribute('data-state', 'succeeded');
    expect(within(card).getByTestId('compile-outcome')).toHaveTextContent('Built in 48 s — a tiny synth');
    expect(within(card).queryByTestId('compile-update')).toBeNull();
    expect(card.querySelector('[data-latest]')).toBeNull();
    expect(within(timeline()).queryByTestId('timeline-notification')).toBeNull();
    expect(within(timeline()).queryAllByText(/Build .* ready/)).toHaveLength(0);
  });

  it('a card the user expanded stays expanded when its compile ends', async () => {
    setServer({ log: updates, compiles: [running()] });
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(cardEl()).getByRole('button', { name: /Show details/ }));
    act(() => setServer({ log: updates, compiles: [ended('succeeded')] }));
    expect(within(cardEl()).getByRole('button', { name: 'Show fewer — Compile of synth' })).toHaveAttribute('aria-expanded', 'true');
    expect(within(cardEl()).getAllByTestId('compile-update')).toHaveLength(4);
  });

  it('failed: the error outcome stays visible while collapsed, the last update too when no summary says why; "2 problems in the Problems panel" opens Problems', async () => {
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    const failedLines = [...updates, upd('u5', 30, 'The build failed on a CSS error; fixing it (attempt 2 of 5)', { level: 'warning' }), srv('done', 50, `Build ${ID} failed: CSS error`, { compileId: ID, level: 'error' })];
    const diag = (id: string, compileId?: string): Diagnostic => ({ id, severity: 'error', code: 'x', message: id, source: 'agent', ...(compileId ? { compileId } : {}) });
    setServer({ log: failedLines, compiles: [ended('failed', { summary: 'CSS error' })], diagnostics: [diag('a', ID), diag('b', ID), diag('c', 'other'), diag('d')] });
    const user = userEvent.setup();
    renderPanel();
    const card = cardEl();
    const outcome = within(card).getByTestId('compile-outcome');
    expect(outcome).toHaveTextContent('Failed after 48 s — CSS error');
    expect(outcome).toHaveAttribute('data-kind', 'failed');
    expect(within(card).queryByTestId('compile-update')).toBeNull();
    act(() => setServer({ log: failedLines, compiles: [ended('failed')], diagnostics: [diag('a', ID), diag('b', ID)] }));
    const last = within(card).getByTestId('compile-update');
    expect(last).toHaveTextContent('The build failed on a CSS error; fixing it (attempt 2 of 5)');
    expect(last).toHaveAttribute('data-level', 'warning');
    await user.click(within(card).getByRole('button', { name: '2 problems in the Problems panel' }));
    expect(showPanel).toHaveBeenCalledWith('problems');
    // the problems are cleared → the line goes
    act(() => setServer({ log: failedLines, compiles: [ended('failed', { summary: 'CSS error' })], diagnostics: [diag('c', 'other')] }));
    expect(within(cardEl()).queryByRole('button', { name: /in the Problems panel/ })).toBeNull();
  });

  it('cancelled and deleted cards say so', () => {
    const OTHER = '20260928-110000';
    setServer({
      log: [requested, srv('c', 9, `Compile ${ID} cancelled by the user`, { compileId: ID }), upd('gone', 2, 'from a deleted compile', { compileId: OTHER })],
      compiles: [ended('cancelled', { finishedAt: at(9) })],
    });
    renderPanel();
    const cards = within(timeline()).getAllByTestId('timeline-compile');
    expect(cards.map((el) => el.dataset.state)).toEqual(['deleted', 'cancelled']);
    expect(within(cards[0]).getByTestId('compile-outcome')).toHaveTextContent('Deleted');
    expect(cards[0]).toHaveAttribute('aria-label', `Compile ${OTHER} (${OTHER}), Deleted`);
    expect(within(cards[0]).queryByRole('button', { name: 'Show in Compiles' })).toBeNull();
    expect(within(cards[1]).getByTestId('compile-outcome')).toHaveTextContent('Cancelled after 7 s');
  });

  it('Show in Compiles brings the compile into view', async () => {
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    setServer({ log: updates, compiles: [running()] });
    const user = userEvent.setup();
    renderPanel();
    expand();
    await user.click(within(cardEl()).getByRole('button', { name: 'Show in Compiles' }));
    expect(showPanel).toHaveBeenCalledWith('compiles');
    expect(useCompileFocus.getState()).toMatchObject({ id: ID, pending: true });
  });

  it('"N new" counts a new update in a live card, not a line added to an ended card', () => {
    setServer({ log: updates, compiles: [running()] });
    renderPanel();
    const el = timeline();
    let top = 100;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 200 });
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
    fireEvent.scroll(el);
    act(() => setServer({ log: [...updates, upd('u5', 7)], compiles: [running()] }));
    expect(screen.getByRole('button', { name: /new/ })).toHaveTextContent('1 new');
    expect(top).toBe(100);
    act(() => setServer({ log: [...updates, upd('u5', 7)], compiles: [ended('succeeded')] }));
    act(() => setServer({ log: [...updates, upd('u5', 7), upd('u6', 60, 'one more after done')], compiles: [ended('succeeded')] }));
    expect(screen.getByRole('button', { name: /new/ })).toHaveTextContent('1 new');
  });

  it('a long update is clamped to one line until the card is expanded', async () => {
    const long = 'word '.repeat(400).trim();
    setServer({ log: [requested, upd('u1', 3, long)], compiles: [running()] });
    const user = userEvent.setup();
    renderPanel();
    const text = within(cardEl()).getByTestId('compile-update').querySelector('[data-clamped]');
    expect(text).toHaveAttribute('data-clamped', 'true');
    expect(text).toHaveTextContent(long);
    await user.click(within(cardEl()).getByRole('button', { name: /Show details/ }));
    expect(within(cardEl()).getAllByTestId('compile-update')[0].querySelector('[data-clamped]')).toHaveAttribute('data-clamped', 'false');
  });

  it('the announcer: one visually hidden polite status region', () => {
    setServer({ log: updates, compiles: [running()] });
    renderPanel();
    const region = screen.getByTestId('compile-announcer');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toHaveAttribute('aria-atomic', 'true');
    expect(region).toHaveStyle({ position: 'absolute', width: '1px', height: '1px', overflow: 'hidden' });
    expect(region).toBeEmptyDOMElement(); // nothing present at mount is spoken
    act(() => setServer({ log: [...updates, upd('u5', 7, 'Wrote 2 of 2 modules; checking the types now')], compiles: [running()] }));
    expect(region).toHaveTextContent('synth compile: Wrote 2 of 2 modules; checking the types now');
    expect(screen.getAllByTestId('compile-announcer')).toHaveLength(1);
  });

  it('the announcer after a page reload: mounted before the first server state, it speaks none of the updates that state brings — only later ones', () => {
    useStore.setState({ server: null }); // the Workbench renders before the first WebSocket state
    renderPanel();
    const region = screen.getByTestId('compile-announcer');
    expect(region).toBeEmptyDOMElement();
    act(() => setServer({ log: updates, compiles: [running()] })); // a compile running since before the reload
    expect(region).toBeEmptyDOMElement();
    act(() => setServer({ log: [...updates, upd('u5', 7, 'Wrote 2 of 2 modules; checking the types now')], compiles: [running()] }));
    expect(region).toHaveTextContent('synth compile: Wrote 2 of 2 modules; checking the types now');
  });

  it('the announcer: an update held back by the 30 s window is dropped when its compile ends (the toast says how it ended)', () => {
    vi.useFakeTimers({ now: Date.parse(at(10)) });
    setServer({ log: updates, compiles: [running()] });
    renderPanel();
    const region = screen.getByTestId('compile-announcer');
    act(() => setServer({ log: [...updates, upd('u5', 7, 'Wrote all 2 modules; checking the types now')], compiles: [running()] }));
    expect(region).toHaveTextContent('synth compile: Wrote all 2 modules; checking the types now');
    act(() => vi.advanceTimersByTime(10_000));
    const more = [...updates, upd('u5', 7, 'Wrote all 2 modules; checking the types now'), upd('u6', 8, 'The types check out; building the app now')];
    act(() => setServer({ log: more, compiles: [running()] })); // held: inside the window
    act(() => vi.advanceTimersByTime(5_000));
    act(() => setServer({ log: [...more, srv('done', 9, `Build ${ID} ready`, { compileId: ID })], compiles: [ended('succeeded')] }));
    act(() => vi.advanceTimersByTime(60_000));
    expect(region).toHaveTextContent('synth compile: Wrote all 2 modules; checking the types now');
    expect(region).not.toHaveTextContent('building the app now');
  });

  it('untagged lines from an older server look exactly as before (no card)', () => {
    setServer({ log: [log('1', 1, { text: 'Planned 9 nodes' }), log('2', 2, { source: 'server', text: `Compile ${ID} of synth requested` })], compiles: [running()] });
    renderPanel();
    expect(within(timeline()).queryByTestId('timeline-compile')).toBeNull();
    expect(children().map((el) => el.dataset.testid)).toEqual(['timeline-agent', 'timeline-server']);
  });
});

describe('AgentPanel — composer', () => {
  it('Enter sends with the active graph as context; the box clears', async () => {
    const send = vi.fn(async () => {});
    savedGraph('main');
    useStore.setState({ sendAgentMessage: send, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1'], edges: [] } });
    setServer({ agent: { connected: true, waiting: true } });
    const user = userEvent.setup();
    renderPanel();
    await user.type(box(), 'Make it purple{Enter}');
    expect(send).toHaveBeenCalledWith('Make it purple', { graph: 'main', nodes: ['osc1'] });
    expect(box()).toHaveValue('');
    expect(localStorage.getItem(DRAFT_STORAGE_KEY)).toBeNull();
  });

  it('context can be left out', async () => {
    const send = vi.fn(async () => {});
    savedGraph('main');
    useStore.setState({ sendAgentMessage: send, activeGraph: 'main' });
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: /Context: main/ }));
    await user.type(box(), 'hi{Enter}');
    expect(send).toHaveBeenCalledWith('hi', undefined);
  });

  it('a graph deleted / renamed outside halugraph (its tab still focused) is not the context; quick prompts name the main graph', async () => {
    const send = vi.fn(async () => {});
    savedGraph('main');
    useStore.setState({
      sendAgentMessage: send,
      activeGraph: 'examples/hello-button', // its file is gone: the tab shows "Graph not found"
      hlg: { halugraph: '0.1.0', name: 'x', description: '', main: 'main' },
    });
    const user = userEvent.setup();
    renderPanel();
    expect(screen.queryByRole('button', { name: /Context:/ })).toBeNull();
    await user.type(box(), 'rename it back{Enter}');
    expect(send).toHaveBeenCalledWith('rename it back', undefined);
    await user.click(screen.getByRole('button', { name: 'Explain this graph' }));
    expect(box()).toHaveValue('Explain what the graph `main` does, node by node, in plain language.');
  });

  it('Shift+Enter adds a new line; empty messages are not sent', async () => {
    const send = vi.fn(async () => {});
    useStore.setState({ sendAgentMessage: send });
    const user = userEvent.setup();
    renderPanel();
    await user.type(box(), '{Enter}');
    expect(send).not.toHaveBeenCalled();
    await user.type(box(), 'line one{Shift>}{Enter}{/Shift}line two');
    expect(box()).toHaveValue('line one\nline two');
    expect(send).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(send).toHaveBeenCalledWith('line one\nline two', undefined);
  });

  it('is disabled while sending and shows the message as pending until the server logs it', async () => {
    let resolve!: () => void;
    const send = vi.fn(() => new Promise<void>((r) => (resolve = r)));
    useStore.setState({ sendAgentMessage: send });
    const user = userEvent.setup();
    renderPanel();
    await user.type(box(), 'Hello{Enter}');
    expect(box()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await act(async () => resolve());
    expect(box()).not.toBeDisabled();
    expect(within(timeline()).getByTestId('timeline-pending')).toHaveTextContent('Hello');
    act(() => setServer({ log: [log('u1', 0, { source: 'user', text: 'Hello', createdAt: new Date().toISOString() })] }));
    expect(within(timeline()).queryByTestId('timeline-pending')).toBeNull();
    expect(within(timeline()).getByTestId('timeline-user')).toHaveTextContent('Hello');
  });

  it('drops a pending message the server never logged after a while', async () => {
    // fake only timers + Date: React flushes effects through setImmediate / MessageChannel, keep those real
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    try {
      const send = vi.fn(async () => {});
      useStore.setState({ sendAgentMessage: send });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderPanel();
      await user.type(box(), 'Lost{Enter}');
      expect(await within(timeline()).findByTestId('timeline-pending')).toBeInTheDocument();
      await act(async () => {}); // flush the effect that schedules the expiry
      await act(async () => {
        vi.advanceTimersByTime(16_000);
      });
      expect(within(timeline()).queryByTestId('timeline-pending')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an unconfirmed pending message on time even while the agent keeps logging', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    try {
      useStore.setState({ sendAgentMessage: vi.fn(async () => {}) });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderPanel();
      await user.type(box(), 'Lost{Enter}');
      expect(await within(timeline()).findByTestId('timeline-pending')).toBeInTheDocument();
      const lines: LogEntry[] = [];
      for (let i = 0; i < 8; i++) {
        // a chatty agent: a new log line every 2.5 s (each one re-renders the panel)
        lines.push(log(`busy${i}`, i, { createdAt: new Date().toISOString() }));
        act(() => setServer({ log: [...lines] }));
        await act(async () => {
          vi.advanceTimersByTime(2500);
        });
      }
      expect(within(timeline()).queryByTestId('timeline-pending')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the text and reports an error when sending fails', async () => {
    useStore.setState({
      sendAgentMessage: async () => {
        throw new Error('server gone');
      },
    });
    const user = userEvent.setup();
    renderPanel();
    await user.type(box(), 'Hello{Enter}');
    expect(box()).toHaveValue('Hello');
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error' });
    expect(within(timeline()).queryByTestId('timeline-pending')).toBeNull();
  });

  it('saves unsaved edits before it sends (the agent reads the files); Cancel on "Overwrite changes on disk?" keeps the text', async () => {
    const order: string[] = [];
    useStore.setState({
      save: vi.fn(async () => (order.push('save'), { commit: 'c', message: 'Save', written: [], deleted: [] })),
      sendAgentMessage: vi.fn(async () => void order.push('send')),
      hlg: { halugraph: '0.1.0', name: 'x', description: '', main: 'main' },
      hlgDirty: true,
    });
    const user = userEvent.setup();
    renderPanel();
    await user.type(box(), 'Make it purple{Enter}');
    await vi.waitFor(() => expect(order).toEqual(['save', 'send']));
    await vi.waitFor(() => expect(box()).toHaveValue(''));
    // a doc changed on disk while edited: the save asks first — Cancel sends nothing and keeps the draft
    order.length = 0;
    act(() => {
      useStore.getState().createGraph('edited');
      useStore.setState((s) => ({ graphs: { ...s.graphs, edited: { ...s.graphs.edited, onDisk: true, conflict: true } } }));
    });
    await user.type(box(), 'Again{Enter}');
    await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?'));
    act(() => useUi.getState().resolveLocalDialog(useUi.getState().localDialogs[0].id, { action: 'Cancel' }));
    await vi.waitFor(() => expect(box()).not.toBeDisabled());
    expect(order).toEqual([]);
    expect(box()).toHaveValue('Again');
    expect(useUi.getState().toasts.filter((t) => t.level === 'error')).toEqual([]);
  });

  it('keeps the draft across remounts (localStorage)', async () => {
    const user = userEvent.setup();
    const { unmount } = renderPanel();
    await user.type(box(), 'half a thought');
    unmount();
    expect(localStorage.getItem(DRAFT_STORAGE_KEY)).toBe('half a thought');
    renderPanel();
    expect(box()).toHaveValue('half a thought');
  });

  it('quick prompts fill the box (not send)', async () => {
    const send = vi.fn(async () => {});
    useStore.setState({ sendAgentMessage: send, hlg: { halugraph: '0.1.0', name: 'x', description: '', main: 'main' } });
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'Explain this graph' }));
    expect(box()).toHaveValue('Explain what the graph `main` does, node by node, in plain language.');
    expect(box()).toHaveFocus();
    expect(send).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Check before I compile' }));
    expect((box() as HTMLTextAreaElement).value).toMatch(/^Check the main graph `main` before I compile/);
  });

  it('explains that messages wait when no agent is connected', () => {
    const { unmount } = renderPanel();
    expect(box()).toHaveAttribute('placeholder', expect.stringMatching(/once an agent connects/));
    unmount();
    setServer({ agent: { connected: true, waiting: true } });
    renderPanel();
    expect(box()).toHaveAttribute('placeholder', expect.stringMatching(/Enter to send/));
  });
});

describe('AgentPanel — open questions', () => {
  it('lists questions postponed with Later; Answer brings one back', async () => {
    setServer({ dialogs: [makeDialog('d1', { title: 'Which color?' }), makeDialog('d2', { title: 'Visible one' })] });
    useUi.setState({ hiddenDialogs: ['d1'] });
    const user = userEvent.setup();
    renderPanel();
    const list = screen.getByRole('list', { name: 'Open questions' });
    expect(within(list).getByText('Which color?')).toBeInTheDocument();
    expect(within(list).queryByText('Visible one')).toBeNull();
    await user.click(within(list).getByRole('button', { name: 'Answer: Which color?' }));
    expect(useUi.getState().hiddenDialogs).toEqual([]);
  });

  it('no postponed questions → no section', () => {
    setServer({ dialogs: [makeDialog('d1')] });
    renderPanel();
    expect(screen.queryByRole('list', { name: 'Open questions' })).toBeNull();
  });

  // *(Agent says)* spec §7.6: messages to read are listed with Read, and the title says what is waiting
  it('postponed messages: "Messages to read" with Read; mixed with questions: "Open questions and messages"', async () => {
    const say = (id: string, title: string) => makeDialog(id, { title, actions: ['OK'], kind: 'say', createdAt: new Date().toISOString() });
    setServer({ dialogs: [say('m1', 'What I changed'), makeDialog('q1', { title: 'Which color?', kind: 'ask' })] });
    useUi.setState({ hiddenDialogs: ['m1'] });
    const user = userEvent.setup();
    const { unmount } = renderPanel();
    let list = screen.getByRole('list', { name: 'Messages to read' });
    expect(screen.getByText('Messages to read')).toBeInTheDocument();
    const row = within(list).getByRole('listitem');
    expect(row).toHaveTextContent('What I changed');
    expect(row).toHaveTextContent(/sent .*ago|sent just now/);
    expect(within(row).getByTestId('ChatOutlinedIcon')).toBeInTheDocument();
    expect(within(list).queryByRole('button', { name: /^Answer/ })).toBeNull();
    unmount();
    useUi.setState({ hiddenDialogs: ['m1', 'q1'] });
    renderPanel();
    list = screen.getByRole('list', { name: 'Open questions and messages' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(list).getByRole('button', { name: 'Answer: Which color?' })).toBeInTheDocument();
    await user.click(within(list).getByRole('button', { name: 'Read: What I changed' }));
    expect(useUi.getState().hiddenDialogs).toEqual(['q1']);
  });
});

describe('AgentPanel — themes', () => {
  it('renders in the light theme', () => {
    setServer({ log: [log('1', 1, { source: 'user', text: 'hi' })] });
    renderPanel('light');
    expect(timeline()).toBeInTheDocument();
  });

  it('works without a server state', () => {
    useStore.setState({ server: null });
    renderPanel();
    expect(screen.getByTestId('agent-presence')).toHaveTextContent('No agent connected');
  });
});

describe('AgentPanel — halugraph AI stopped OpenCode (spec §13.17)', () => {
  const START = '2026-10-11T10:00:00.000Z';
  const TEXT = 'This step needs more of your halugraph AI budget than you have left today. Start a new session (/new) to send less, or use your own AI.';
  const aiTerm: TerminalInfo = { id: 't1', title: 'OpenCode · halugraph AI', kind: 'agent', agent: 'opencode', ai: 'halugraph', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: START };
  beforeEach(() => {
    resetCloudMeForTests();
    resetAiStoppedForTests();
  });
  afterEach(() => resetCloudMeForTests());

  it('the notice shows in the info column also while the agent stays connected (its MCP pipe), and not without a refusal', () => {
    setServer({
      project: makeProject({ terminal: { available: true }, hosted: makeHosted() }),
      agent: { connected: true, waiting: true, name: 'OpenCode', transport: 'mcp' },
      terminals: [aiTerm],
    });
    const ai = { model: 'gemini-3.8-flash', usedMicroUsd: 4_100_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' };
    useCloudMe.setState({ me: makeCloudMe({ ai }) });
    const { unmount } = renderPanel();
    expect(screen.queryByTestId('ai-stopped')).toBeNull();
    unmount();
    useCloudMe.setState({ me: makeCloudMe({ ai: { ...ai, lastError: { code: 'budget-request', text: TEXT, at: '2026-10-11T10:05:00.000Z' } } }) });
    renderPanel('light');
    expect(screen.queryByTestId('agent-launcher')).toBeNull();
    const info = screen.getByTestId('agent-presence').parentElement as HTMLElement;
    const notice = within(info).getByTestId('ai-stopped');
    expect(notice).toHaveTextContent(`OpenCode stopped: ${TEXT}`);
    expect(within(notice).getByRole('button', { name: 'Use your own AI' })).toBeInTheDocument();
  });
});
