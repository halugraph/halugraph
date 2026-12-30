/** *(chat first)* The Agent panel as the plain chat of the simple view. */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { ConversationEntry } from '../../../shared/conversation';
import { NO_AGENT_TITLE, type DialogEntry, type LogEntry, type ServerState } from '../../../shared/types';
import { api } from '../../api/client';
import { DialogHost, CHAT_WAIT_MS } from '../../dialogs/DialogHost';
import { offerConnect, resetConnectForTests, showConnect } from '../../launcher/connect';
import { resetLauncherForTests } from '../../launcher/state';
import { showAgentCompileToast, resetAgentCompileToastsForTests } from '../../commands/agentCompiles';
import { useStore } from '../../state/store';
import { notify, resetUiForTests, useUi } from '../../state/ui';
import { resetViewForTests, useView } from '../../state/view';
import { resetWorkbenchForTests, workbench } from '../../state/workbench';
import { resetLaunchTerminalForTests } from '../../terminal/launchTerminal';
import { createAppTheme } from '../../theme';
import { __resetTutorialForTests, useTutorial } from '../../tutorial/controller';
import { makeCompile, makeDialog, makeGraph, makeServerState, makeStatus } from '../../test/fixtures';
import { AgentPanel } from '../AgentPanel';
import { DRAFT_STORAGE_KEY } from './Composer';
import { resetDialogHistoryForTests } from './dialogHistory';
import { resetStoredConversationForTests } from './storedConversation';

const initial = useStore.getState();
const at = (s: number) => new Date(Date.UTC(2026, 11, 29, 12, 0, s)).toISOString();
const log = (id: string, s: number, patch: Partial<LogEntry> = {}): LogEntry => ({ id, level: 'info', text: `log ${id}`, source: 'agent', createdAt: at(s), ...patch });
const ask = (id: string, patch: Partial<DialogEntry> = {}) => makeDialog(id, { source: 'agent', kind: 'ask', title: 'How fast?', markdown: '', actions: ['60', '120'], createdAt: at(1), ...patch });
const setServer = (patch: Partial<ServerState>) => useStore.setState({ server: makeServerState(patch) });
const tree = (
  <ThemeProvider theme={createAppTheme('dark')}>
    <AgentPanel />
    <DialogHost />
  </ThemeProvider>
);
const box = () => screen.getByRole('textbox', { name: 'Message to the agent' });
const timeline = () => screen.getByRole('log', { name: 'Agent timeline' });

let answerDialog: ReturnType<typeof vi.fn>;
let sendAgentMessage: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  resetDialogHistoryForTests();
  resetLauncherForTests();
  resetConnectForTests();
  resetStoredConversationForTests();
  resetViewForTests();
  resetAgentCompileToastsForTests();
  localStorage.clear();
  useStore.setState(initial, true);
  answerDialog = vi.fn(async () => {});
  sendAgentMessage = vi.fn(async () => {});
  useStore.setState({ answerDialog, sendAgentMessage } as never);
  useView.setState({ view: 'simple' });
  setServer({});
});
afterEach(() => {
  resetDialogHistoryForTests();
  resetLaunchTerminalForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetViewForTests();
});

describe('the plain chat', () => {
  it('empty: the question, one box, one line; no info column, no quick prompts', () => {
    render(tree);
    expect(screen.getByRole('heading', { name: 'What do you want to make?' })).toBeInTheDocument();
    expect(box()).toHaveAttribute('placeholder', 'What do you want to make?');
    expect(screen.getByTestId('agent-line')).toHaveTextContent('No AI connected yet');
    expect(screen.queryByTestId('agent-presence')).toBeNull();
    expect(screen.queryByTestId('agent-launcher')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Quick prompts' })).toBeNull();
  });

  it('the full editor keeps its panel', () => {
    useView.setState({ view: 'full' });
    render(tree);
    expect(screen.queryByTestId('chat')).toBeNull();
    expect(screen.getByTestId('agent-presence')).toBeInTheDocument();
    expect(useUi.getState().chatOnScreen).toBe(false);
  });

  it("hides the server's own info lines, never its problems or a graph change", () => {
    const server = { source: 'server' as const };
    setServer({
      log: [
        log('a', 1, { ...server, text: 'halugraph started' }),
        log('b', 2, { ...server, level: 'debug', text: 'a detail' }),
        log('c', 3, { ...server, level: 'warning', text: 'a warning' }),
        log('d', 4, { ...server, level: 'error', text: 'an error' }),
        log('e', 5, { ...server, text: 'Added an echo', changeId: 'g1' }),
        log('f', 6, { text: 'an agent line' }),
      ],
    });
    render(tree);
    const text = timeline().textContent!;
    for (const shown of ['a warning', 'an error', 'Added an echo', 'an agent line']) expect(text).toContain(shown);
    for (const hidden of ['halugraph started', 'a detail']) expect(text).not.toContain(hidden);
  });

  it('only hidden lines count as empty; after a message of the user the box says so', () => {
    setServer({ log: [log('a', 1, { source: 'server' })] });
    render(tree);
    expect(screen.getByTestId('chat')).toHaveAttribute('data-empty');
    act(() => setServer({ log: [log('u', 2, { source: 'user', text: 'hi' })] }));
    expect(screen.getByTestId('chat')).not.toHaveAttribute('data-empty');
    expect(box()).toHaveAttribute('placeholder', 'Write a message');
  });

  it('a status that reports an error is shown', () => {
    setServer({ statuses: [makeStatus('agent', { state: 'error', text: 'npm failed' }), makeStatus('b', { state: 'done', text: 'fine' })] });
    render(tree);
    expect(within(screen.getByRole('list', { name: 'Errors' })).getAllByRole('listitem').map((e) => e.textContent)).toEqual(['npm failed']);
  });

  it('sends the graph only while it is on screen', async () => {
    useStore.getState().createGraph('main', makeGraph());
    useStore.setState((s) => ({ activeGraph: 'main', graphs: { main: { ...s.graphs.main, onDisk: true, dirty: false } } }));
    render(tree);
    await userEvent.type(box(), 'one{Enter}');
    await waitFor(() => expect(sendAgentMessage).toHaveBeenLastCalledWith('one', undefined, undefined, undefined, 'chat'));
    act(() => useView.setState({ shown: ['graph'] }));
    expect(screen.getByRole('group', { name: 'Quick prompts' })).toBeInTheDocument();
    await userEvent.type(box(), 'two{Enter}');
    await waitFor(() => expect(sendAgentMessage).toHaveBeenLastCalledWith('two', { graph: 'main' }));
  });
});

describe('starting an agent', () => {
  it('Choose one puts the launcher at the end of the conversation and the keyboard into it; Hide gives it back', async () => {
    setServer({ log: [log('u', 1, { source: 'user' })] });
    render(tree);
    await userEvent.click(screen.getByRole('button', { name: 'Choose one' }));
    const last = screen.getByTestId('timeline-last');
    expect(within(last).getByTestId('agent-launcher')).toBeInTheDocument();
    expect(timeline().lastElementChild).toBe(last);
    expect(last).toContainElement(document.activeElement as HTMLElement);
    expect(screen.queryByRole('button', { name: 'Choose one' })).toBeNull();
    await userEvent.click(within(last).getByRole('button', { name: 'Hide' }));
    expect(screen.queryByTestId('agent-launcher')).toBeNull();
    expect(box()).toHaveFocus();
  });

  it('a message sent while nobody is there brings the launcher; it goes once an agent is connected', async () => {
    render(tree);
    await userEvent.type(box(), 'a metronome{Enter}');
    expect(await screen.findByTestId('agent-launcher')).toBeInTheDocument();
    await waitFor(() => expect(box()).toHaveFocus());
    act(() => setServer({ agent: { connected: true, waiting: true } }));
    expect(screen.queryByTestId('agent-launcher')).toBeNull();
  });

  it('with an agent there is no launcher', async () => {
    setServer({ agent: { connected: true, waiting: true } });
    render(tree);
    await userEvent.type(box(), 'hello{Enter}');
    await waitFor(() => expect(sendAgentMessage).toHaveBeenCalled());
    expect(screen.queryByTestId('agent-launcher')).toBeNull();
  });
});

describe('How to connect', () => {
  it('opens the launcher with the keyboard in it; asked for by halugraph it leaves the keyboard alone', () => {
    vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    render(tree);
    act(() => box().focus());
    act(() => offerConnect());
    const last = screen.getByTestId('timeline-last');
    expect(within(last).getByTestId('agent-launcher')).toBeInTheDocument();
    expect(box()).toHaveFocus();
    act(() => showConnect());
    expect(last).toContainElement(document.activeElement as HTMLElement);
  });

  it("the server's warning with the shell command is neither a toast nor an item here; the full editor has both", () => {
    const n = { id: 'n1', level: 'warning' as const, title: NO_AGENT_TITLE, message: 'cd /p && claude', source: 'server' as const, createdAt: at(1) };
    setServer({ notifications: [n] });
    render(tree);
    act(() => void notify(n.message, n.level, n));
    expect(useUi.getState().toasts).toEqual([]);
    expect(screen.getByTestId('chat')).not.toHaveTextContent('claude');
    expect(screen.getByTestId('quiet-announcer')).toBeEmptyDOMElement();
    act(() => useView.setState({ view: 'full' }));
    expect(screen.getByTestId('timeline-notification')).toHaveTextContent('cd /p && claude');
    act(() => void notify(n.message, n.level, { ...n, id: 'n2' }));
    expect(useUi.getState().toasts).toHaveLength(1);
  });
});

describe('an agent without a terminal of halugraph', () => {
  it('quiet: Start it again opens the launcher', async () => {
    setServer({ agent: { connected: false, waiting: false, name: 'Codex', lastSeen: at(0) }, log: [log('u', 1, { source: 'user' })] });
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(at(0)) + 100_000);
    render(tree);
    expect(screen.getByTestId('agent-line')).toHaveTextContent('Nothing heard from the agent for a while.');
    await userEvent.click(screen.getByRole('button', { name: 'Start it again' }));
    expect(screen.getByTestId('agent-launcher')).toBeInTheDocument();
  });
});

describe('halugraph was restarted before an AI answered', () => {
  const entry: ConversationEntry = { id: 'old', from: 'user', at: at(0), text: 'a metronome' };
  const restarted = (entries: ConversationEntry[] = [entry]) => {
    vi.spyOn(api, 'getConversation').mockResolvedValue({ entries, more: false } as never);
    setServer({ conversation: { choice: 'on', files: 1, ignored: 0 } as never, log: [log('s', 5, { source: 'server', text: 'halugraph started' })] });
    render(tree);
  };

  it('says so; Send again sends it, brings the launcher, and the notice goes', async () => {
    restarted();
    const notice = await screen.findByTestId('lost-message');
    expect(notice).toHaveTextContent('halugraph was restarted. No AI has answered your last message.');
    sendAgentMessage.mockImplementation(async () => setServer({ log: [log('u', 9, { source: 'user', text: 'a metronome' })] }));
    await userEvent.click(within(notice).getByRole('button', { name: 'Send again' }));
    expect(sendAgentMessage).toHaveBeenCalledWith('a metronome', undefined, undefined, undefined, 'chat');
    await waitFor(() => expect(screen.queryByTestId('lost-message')).toBeNull());
    expect(await screen.findByTestId('agent-launcher')).toBeInTheDocument();
  });

  it('a message that was cut goes into the box', async () => {
    restarted([{ ...entry, cut: true }]);
    await userEvent.click(within(await screen.findByTestId('lost-message')).getByRole('button', { name: 'Send again' }));
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(box()).toHaveValue('a metronome');
  });

  it('the guide says it in its card, once', async () => {
    restarted();
    await screen.findByTestId('lost-message');
    useStore.setState({ ready: true });
    act(() => useTutorial.setState({ status: 'running', chapter: 'chat', index: 0 }));
    expect(screen.queryByTestId('lost-message')).toBeNull();
    const guide = screen.getByTestId('guide-card');
    expect(guide).toHaveTextContent('halugraph was restarted');
    await userEvent.click(within(guide).getByRole('button', { name: 'Send again' }));
    expect(sendAgentMessage).toHaveBeenCalledWith('a metronome', undefined, undefined, undefined, 'chat');
    act(() => __resetTutorialForTests());
  });
});

describe('questions in the chat', () => {
  it('an open question is an item, never also a dialog; the answer goes to the server', async () => {
    setServer({ dialogs: [ask('q')] });
    render(tree);
    expect(screen.queryByRole('dialog')).toBeNull();
    const card = within(timeline()).getByRole('group', { name: 'How fast?' });
    expect(card).toHaveTextContent('Agent asks');
    await userEvent.click(within(card).getByRole('button', { name: '60' }));
    expect(answerDialog).toHaveBeenCalledWith('q', '60', undefined);
    await waitFor(() => expect(box()).toHaveFocus());
  });

  it('postponed ones show too, oldest first; the default title is left out', () => {
    useUi.setState({ hiddenDialogs: ['b'] });
    setServer({ dialogs: [ask('b', { createdAt: at(5) }), ask('a', { title: 'Question from the agent', markdown: 'Which color?' })] });
    render(tree);
    expect(screen.getAllByTestId('dialog-card').map((c) => c.dataset.dialogId)).toEqual(['a', 'b']);
    expect(screen.getByRole('group', { name: 'Which color?' })).toBeInTheDocument();
    expect(screen.queryByText('Question from the agent')).toBeNull();
  });

  it("the server's own dialogs stay dialogs", () => {
    setServer({ dialogs: [makeDialog('s', { source: 'server', title: 'From the server' })] });
    render(tree);
    expect(screen.getByRole('dialog')).toHaveTextContent('From the server');
    expect(screen.queryByTestId('dialog-card')).toBeNull();
  });

  it('while the chat is not on screen the question is a dialog, after a moment', () => {
    vi.useFakeTimers();
    setServer({ dialogs: [ask('q')] });
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <DialogHost />
      </ThemeProvider>,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => void vi.advanceTimersByTime(CHAT_WAIT_MS));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('Enter answers with the last action; an error keeps the text', async () => {
    answerDialog.mockRejectedValueOnce(new Error('no server'));
    setServer({ dialogs: [ask('q', { input: {} as DialogEntry['input'], actions: ['Submit'] })] });
    render(tree);
    const field = screen.getByRole('textbox', { name: 'Your answer' });
    expect(field).not.toHaveFocus();
    await userEvent.type(field, 'fast{Enter}');
    expect(answerDialog).toHaveBeenCalledWith('q', 'Submit', 'fast');
    expect(await screen.findByRole('alert')).toHaveTextContent('no server');
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('fast');
  });

  it('a half-typed answer survives the switch to the full editor and back', async () => {
    setServer({ dialogs: [ask('q', { input: {} as DialogEntry['input'], actions: ['Submit'] })] });
    render(tree);
    await userEvent.type(screen.getByRole('textbox', { name: 'Your answer' }), 'half');
    act(() => useView.setState({ view: 'full' }));
    expect(within(screen.getByRole('dialog')).getByRole('textbox', { name: 'Your answer' })).toHaveValue('half');
    act(() => useView.setState({ view: 'simple' }));
    expect(within(screen.getByTestId('dialog-card')).getByRole('textbox', { name: 'Your answer' })).toHaveValue('half');
  });

  it.each([
    ['an empty message box', '', 'half an answer'],
    ['a message box in use', 'my draft', 'my draft'],
  ])('withdrawn while the user types, with %s: the text is not lost', async (_n, draft, expected) => {
    localStorage.setItem(DRAFT_STORAGE_KEY, draft);
    const q = ask('q', { input: {} as DialogEntry['input'], actions: ['Submit'] });
    vi.spyOn(api, 'getDialog').mockResolvedValue({ dialog: { ...q, state: 'cancelled' } });
    setServer({ dialogs: [q] });
    render(tree);
    await userEvent.type(screen.getByRole('textbox', { name: 'Your answer' }), 'half an answer');
    act(() => setServer({ dialogs: [] }));
    const item = await screen.findByTestId('timeline-dialog');
    expect(item).toHaveTextContent('Withdrawn by the agent');
    await waitFor(() => expect(box()).toHaveValue(expected));
    if (draft) expect(item).toHaveTextContent('Not sent: half an answer');
    else expect(item).not.toHaveTextContent('half an answer');
  });

  it('an answer that arrives before the reply to it is not taken for unsent', async () => {
    const q = ask('q', { input: {} as DialogEntry['input'], actions: ['Submit'] });
    vi.spyOn(api, 'getDialog').mockResolvedValue({ dialog: { ...q, state: 'answered', answer: { action: 'Submit', text: 'fast', answeredAt: at(9) } } });
    let done = () => {};
    answerDialog.mockImplementation(() => new Promise<void>((r) => (done = r)));
    setServer({ dialogs: [q] });
    render(tree);
    await userEvent.type(screen.getByRole('textbox', { name: 'Your answer' }), 'fast{Enter}');
    act(() => setServer({ dialogs: [] }));
    expect(await screen.findByTestId('timeline-dialog')).toHaveTextContent('You answered Submit');
    expect(box()).toHaveValue('');
    await act(async () => done());
    expect(box()).toHaveValue('');
    expect(useUi.getState().dialogDrafts).toEqual({});
  });
});

describe('toasts and the chat', () => {
  const agentNote = () => notify('Done, have a look', 'info', { id: 'n1', source: 'agent' });
  const showNote = () => setServer({ notifications: [{ id: 'n1', level: 'info', message: 'Done, have a look', source: 'agent', createdAt: at(1) }] });

  it("the agent's notification is an item that is read out, no toast; the bell keeps it", () => {
    render(tree);
    act(() => {
      showNote();
      agentNote();
    });
    expect(useUi.getState()).toMatchObject({ toasts: [], unread: 0, notifications: [{ id: 'n1' }] });
    expect(screen.getByTestId('timeline-notification')).not.toHaveAttribute('aria-live');
  });

  it('a hidden page, or the full editor: the toast, and the item is silent', () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    render(tree);
    act(() => {
      showNote();
      agentNote();
    });
    expect(useUi.getState().toasts).toHaveLength(1);
    expect(screen.getByTestId('timeline-notification')).toHaveAttribute('aria-live', 'off');
  });

  it("the server's and the editor's own keep their toast", () => {
    render(tree);
    act(() => {
      notify('Build ready', 'success', { source: 'server' });
      notify('Save failed', 'error');
    });
    expect(useUi.getState().toasts).toHaveLength(2);
  });

  it('a compile the agent requested: said once, without a toast; with unsaved changes the warning shows', () => {
    const record = makeCompile('c1', { state: 'queued', requestedBy: 'agent', graph: 'main' });
    setServer({ compiles: [record] });
    render(tree);
    act(() => showAgentCompileToast({ record, resync: false }));
    expect(useUi.getState().toasts).toEqual([]);
    expect(screen.getByTestId('quiet-announcer')).toHaveTextContent('The agent requested a compile of "main"');
    act(() => {
      useStore.getState().createGraph('other', makeGraph());
      showAgentCompileToast({ record: { ...record, id: 'c2' }, resync: false });
    });
    expect(useUi.getState().toasts).toMatchObject([{ level: 'warning', persist: true }]);
  });
});

describe('the compile card', () => {
  const card = (state: 'queued' | 'running' | 'succeeded' | 'failed') => {
    setServer({ compiles: [makeCompile('c1', { state })], log: [log('l', 1, { compileId: 'c1', source: 'server' })] });
    render(tree);
    return within(screen.getByTestId('timeline-compile'));
  };

  it.each(['queued', 'running'] as const)('%s: Cancel compile, at once', async (state) => {
    const cancelCompile = vi.fn(async () => {});
    useStore.setState({ cancelCompile });
    await userEvent.click(card(state).getByRole('button', { name: 'Cancel compile' }));
    expect(cancelCompile).toHaveBeenCalledWith('c1');
  });

  it('succeeded: Open the app; failed: neither', async () => {
    const show = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    await userEvent.click(card('succeeded').getByRole('button', { name: 'Open the app' }));
    expect(show).toHaveBeenCalledWith('preview');
    act(() => setServer({ compiles: [makeCompile('c1', { state: 'failed' })], log: [log('l', 1, { compileId: 'c1', source: 'server' })] }));
    expect(screen.queryByRole('button', { name: /Open the app|Cancel compile/ })).toBeNull();
  });
});
