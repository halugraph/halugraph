import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { LogEntry, NotificationEntry, ServerState } from '../../../shared/types';
import { api } from '../../api/client';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetWorkbenchForTests } from '../../state/workbench';
import { flushPromises, makeDialog, makeServerState, makeStatus } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { AgentPanel } from '../AgentPanel';
import { onUiEvent, type UiEvents } from '../../state/events';
import { resetLauncherForTests, setLauncherFetchForTests, startAgent } from '../../launcher/state';
import { resetTerminalsForTests, setTerminalDepsForTests } from '../../terminal/terminals';
import type { TerminalInfo } from '../../../shared/types';
import { makeProject } from '../../test/fixtures';
import { resetDialogHistoryForTests } from './dialogHistory';
import { DRAFT_STORAGE_KEY } from './Composer';

/** The terminal feature's `POST /api/agents/launch`, faked: records the request, answers `terminal`. */
function fakeLaunch(terminalId = 't-new') {
  const launchAgent = vi.fn((req: { agent: 'claude' | 'codex' }) =>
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

describe('AgentPanel — composer', () => {
  it('Enter sends with the active graph as context; the box clears', async () => {
    const send = vi.fn(async () => {});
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
    useStore.setState({ sendAgentMessage: send, activeGraph: 'main' });
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: /Context: main/ }));
    await user.type(box(), 'hi{Enter}');
    expect(send).toHaveBeenCalledWith('hi', undefined);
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
