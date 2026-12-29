import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { ConversationEntry } from '../../../shared/conversation';
import type { ConversationState, ServerState } from '../../../shared/types';
import { api, ApiRequestError } from '../../api/client';
import { DialogHost } from '../../dialogs/DialogHost';
import { createAppStore, useStore } from '../../state/store';
import { notify, resetUiForTests, useUi } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { flushPromises, makeDialog, makeFakeApi, makeServerState, makeTask } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { AgentPanel } from '../AgentPanel';
import { DRAFT_STORAGE_KEY, KEEP_STORAGE_KEY } from './Composer';
import { resetDialogHistoryForTests, useDialogHistory } from './dialogHistory';
import { resetStoredConversationForTests, STORAGE_TEXT, trackStoredConversation, useStoredConversation } from './storedConversation';

const initial = useStore.getState();
const at = (s: number) => new Date(Date.UTC(2026, 11, 20, 10, 0, s)).toISOString();
const entry = (id: string, s: number, patch: Partial<ConversationEntry> = {}): ConversationEntry => ({ id, from: 'user', at: at(s), text: `text ${id}`, ...patch });
const on = (patch: Partial<ConversationState> = {}): ConversationState => ({ choice: 'on', files: 1, ...patch });

let page: { entries: ConversationEntry[]; more: boolean };
const getConversation = vi.spyOn(api, 'getConversation');
const setConversation = vi.spyOn(api, 'setConversation');
const deleteConversation = vi.spyOn(api, 'deleteConversation');
const agentMessage = vi.spyOn(api, 'agentMessage');

function setServer(patch: Partial<ServerState>) {
  useStore.setState({ server: makeServerState(patch) });
}
async function renderPanel(patch: Partial<ServerState>) {
  setServer(patch);
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <AgentPanel />
      <DialogHost />
    </ThemeProvider>,
  );
  await act(() => flushPromises());
}
const storage = () => screen.getByTestId('conversation-storage');
const timeline = () => screen.getByRole('log', { name: 'Agent timeline' });
const box = () => screen.getByRole('textbox', { name: 'Message to the agent' });
const menu = async (name: string) => {
  await userEvent.click(within(storage()).getByRole('button'));
  return (await screen.findAllByRole('menuitem')).map((i) => i.textContent).includes(name) ? screen.getByRole('menuitem', { name }) : null;
};

beforeEach(() => {
  localStorage.clear();
  resetUiForTests();
  resetDialogHistoryForTests();
  resetStoredConversationForTests();
  useStore.setState(initial, true);
  page = { entries: [], more: false };
  getConversation.mockReset().mockImplementation(async () => page);
  setConversation.mockReset().mockImplementation(async ({ store }) => ({ conversation: { choice: store ? 'on' : 'off', files: 0 } }));
  deleteConversation.mockReset().mockResolvedValue({ deleted: 1, inHistory: false });
  agentMessage.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  resetDialogHistoryForTests();
  resetStoredConversationForTests();
});
afterAll(() => vi.restoreAllMocks());

describe('ConversationStorage — the states (tracked prompts, spec §7.5)', () => {
  it('shows nothing for an older server, and reads nothing', async () => {
    await renderPanel({});
    expect(screen.queryByTestId('conversation-storage')).toBeNull();
    expect(getConversation).not.toHaveBeenCalled();
  });

  it('unset: the question with its text; nothing is read; each button sends the choice', async () => {
    await renderPanel({ conversation: { choice: 'unset', files: 2 } });
    expect(storage()).toHaveTextContent(
      "Store this conversation with the project? Your messages and the agent's answers go into agents/conversation/, and your next save commits them. Anyone who gets the repository can read them. Earlier messages are not stored.",
    );
    expect(getConversation).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: "Don't store" }));
    expect(setConversation).toHaveBeenLastCalledWith({ store: false });
    expect(within(storage()).getByRole('button', { name: 'Not stored' })).toHaveFocus();

    act(() => setServer({ conversation: { choice: 'unset', files: 0 } }));
    await userEvent.click(screen.getByRole('button', { name: 'Store from now on' }));
    expect(setConversation).toHaveBeenLastCalledWith({ store: true });
    expect(within(storage()).getByRole('button', { name: 'Stored with the project' })).toBeInTheDocument();
    expect(getConversation).toHaveBeenCalledTimes(1);
  });

  it('a choice the server refuses: says why, stays the question', async () => {
    setConversation.mockRejectedValue(new ApiRequestError(409, { error: 'no git repository', hint: 'Run git init' }));
    await renderPanel({ conversation: { choice: 'unset', files: 0 } });
    await userEvent.click(screen.getByRole('button', { name: 'Store from now on' }));
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', message: 'no git repository\nRun git init' });
    expect(storage()).toHaveAttribute('data-state', 'unset');
  });

  it.each([
    ['disk-full', 'Not stored: the disk is full. halugraph tries again.'],
    ['full', 'Not stored: the stored conversation has reached 32 MB. To store again, delete all stored messages in the menu.'],
    ['link', 'Not stored: agents/conversation is not a normal folder.'],
    ['failed', 'Not stored: the file could not be written. halugraph tries again.'],
  ] as const)('problem %s: says it and keeps the menu of on', async (problem, text) => {
    await renderPanel({ conversation: on({ problem }) });
    expect(within(storage()).getByRole('status')).toHaveTextContent(text);
    expect(screen.queryByText('Stored with the project')).toBeNull();
    expect(await menu('Stop storing…')).not.toBeNull();
  });

  it('on: the menu; Stop storing… asks', async () => {
    await renderPanel({ conversation: on() });
    expect(await menu('Stop storing…')).not.toBeNull();
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Leave out the next message', 'Stop storing…', 'Delete all stored messages…', 'What is stored?']);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Stop storing…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Stop storing?' });
    expect(dialog).toHaveTextContent('New messages are no longer stored. What is already in agents/conversation/ stays, and your next save commits what is not committed yet.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stop storing' }));
    expect(setConversation).toHaveBeenCalledWith({ store: false });
  });

  it('off: Store from now on… asks with the same words; Delete all only when there are files; the docs open at the part', async () => {
    const openDocs = vi.spyOn(workbench, 'openDocs').mockImplementation(() => {});
    await renderPanel({ conversation: { choice: 'off', files: 0 } });
    expect(await menu('Delete all stored messages…')).toBeNull();
    await userEvent.click(screen.getByRole('menuitem', { name: 'What is stored?' }));
    expect(openDocs).toHaveBeenCalledWith('agent', 'what-is-stored');
    openDocs.mockRestore();
    act(() => setServer({ conversation: { choice: 'off', files: 1 } }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(await menu('Delete all stored messages…')).not.toBeNull();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    // files git ignores can be deleted here too; what only commits hold cannot
    act(() => setServer({ conversation: { choice: 'off', files: 0, committed: true } }));
    expect(await menu('Delete all stored messages…')).toBeNull();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    act(() => setServer({ conversation: { choice: 'off', files: 0, ignored: 2 } }));
    expect(await menu('Delete all stored messages…')).not.toBeNull();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Store from now on…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Store this conversation with the project?' });
    expect(dialog).toHaveTextContent('Earlier messages are not stored.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(setConversation).not.toHaveBeenCalled();
  });
});

describe('leaving out the next message', () => {
  it('sends keep: false once, then the next message is stored again', async () => {
    await renderPanel({ conversation: on() });
    await userEvent.click((await menu('Leave out the next message'))!);
    expect(storage()).toHaveTextContent('The next message is not stored. The agent still reads it.');
    await userEvent.type(box(), 'secret{Enter}');
    expect(agentMessage).toHaveBeenLastCalledWith({ text: 'secret', keep: false });
    await waitFor(() => expect(storage()).toHaveTextContent('Stored with the project'));
    await userEvent.type(box(), 'open{Enter}');
    expect(agentMessage).toHaveBeenLastCalledWith({ text: 'open' });
  });

  it('stays after a failed send, and with a draft across a closed panel or a reload; Undo ends it', async () => {
    localStorage.setItem(DRAFT_STORAGE_KEY, 'secret');
    localStorage.setItem(KEEP_STORAGE_KEY, '0');
    agentMessage.mockRejectedValue(new Error('down'));
    await renderPanel({ conversation: on() });
    expect(storage()).toHaveTextContent('The next message is not stored.');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(agentMessage).toHaveBeenLastCalledWith({ text: 'secret', keep: false });
    expect(storage()).toHaveTextContent('The next message is not stored.');
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(storage()).toHaveTextContent('Stored with the project');
    expect(localStorage.getItem(KEEP_STORAGE_KEY)).toBeNull();
  });

  it('with a problem both are said', async () => {
    localStorage.setItem(KEEP_STORAGE_KEY, '0');
    await renderPanel({ conversation: on({ problem: 'disk-full' }) });
    expect(storage()).toHaveTextContent('the disk is full');
    expect(storage()).toHaveTextContent('The next message is not stored.');
  });

  it('a left-out user line says "Not stored"', async () => {
    await renderPanel({ conversation: on(), log: [{ id: 'l1', level: 'info', source: 'user', text: 'secret', createdAt: at(1), stored: false }] });
    expect(within(timeline()).getByTestId('timeline-user')).toHaveTextContent('Not stored');
    expect(within(timeline()).queryByRole('button', { name: STORAGE_TEXT.deleteItem })).toBeNull();
  });

  it('(assistants, spec §13.19) what came through an assistant says so, beside "Not stored"', async () => {
    const via = { name: 'Claude' };
    const line = { id: 'l1', level: 'info' as const, source: 'user' as const, text: 'higher', createdAt: at(1), via };
    useDialogHistory.setState({
      closed: [
        { dialog: makeDialog('a', { title: 'Double jump?', state: 'answered', answer: { action: 'Yes', answeredAt: at(3), via } }), closedAt: at(3) },
        { dialog: makeDialog('b', { title: 'Report', kind: 'say', actions: ['OK'], state: 'answered', answer: { action: 'OK', answeredAt: at(4), via } }), closedAt: at(4) },
        { dialog: makeDialog('c', { title: 'Typed?', state: 'answered', answer: { action: 'No', answeredAt: at(5) } }), closedAt: at(5) },
      ],
    });
    await renderPanel({ conversation: on(), log: [line, { ...line, id: 'l2', stored: false, createdAt: at(2) }, { ...line, id: 'l3', via: undefined, createdAt: at(6) }] });
    const [first, second, third] = within(timeline()).getAllByTestId('timeline-user');
    expect(within(first).getByText('via Claude')).toBeInTheDocument();
    expect(within(second).getByText('via Claude · Not stored')).toBeInTheDocument();
    expect(third).not.toHaveTextContent('via');
    const [asked, said, typed] = within(timeline()).getAllByTestId('timeline-dialog');
    expect(asked).toHaveTextContent('You answered Yes via Claude');
    expect(said).toHaveTextContent('You read it via Claude');
    expect(typed).not.toHaveTextContent('via');
  });
});

describe('the answer dialog', () => {
  const ask = (patch = {}) => makeDialog('d1', { title: 'Name?', input: {}, actions: ['OK'], stored: true, ...patch });
  it("Don't store my answer sends keep: false; unticked it sends nothing about it", async () => {
    const answer = vi.spyOn(api, 'answerDialog').mockResolvedValue(undefined);
    await renderPanel({ conversation: on(), dialogs: [ask(), makeDialog('d2', { title: 'Again?', input: {}, actions: ['OK'], stored: true, createdAt: '2027-01-01T00:00:00.000Z' })] });
    const tick = screen.getByRole('checkbox', { name: "Don't store my answer" });
    expect(tick).not.toBeChecked();
    expect(tick).toHaveAccessibleDescription('The agent still reads it. Its question stays stored.');
    await userEvent.type(screen.getByRole('textbox', { name: 'Your answer' }), 'x');
    await userEvent.click(tick);
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(answer).toHaveBeenLastCalledWith('d1', { action: 'OK', text: 'x', keep: false });
    const second = await screen.findByRole('dialog', { name: /Again\?/ });
    expect(within(second).getByRole('checkbox')).not.toBeChecked();
    await userEvent.click(within(second).getByRole('button', { name: 'OK' }));
    expect(answer).toHaveBeenLastCalledWith('d2', { action: 'OK', text: '' });
    answer.mockRestore();
  });
  it('a question from before storing was turned on: its answer would be stored, so it can be left out', async () => {
    await renderPanel({ conversation: on(), dialogs: [ask({ stored: undefined })] });
    expect(screen.getByRole('checkbox', { name: "Don't store my answer" })).toHaveAccessibleDescription('The agent still reads it.');
  });
  it.each([
    ['no text field', on(), { input: null }],
    ['a left-out question', on(), { stored: false }],
    ['storing is off', { choice: 'off', files: 1 } as ConversationState, {}],
  ])('no checkbox: %s', async (_n, conversation, patch) => {
    await renderPanel({ conversation, dialogs: [ask(patch)] });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});

describe('restored items', () => {
  it('silent, without answer buttons, no toast, no "N new"; No stored answer; Show message', async () => {
    page = {
      more: true,
      entries: [
        entry('log-1', 1, { text: 'An octave lower' }),
        entry('dlg-1', 2, { from: 'question', title: 'Which key?', text: 'They **disagree**.', kind: 'ask', choices: ['C', 'D'] }),
        entry('dlg-2', 3, { from: 'question', title: 'What I did', text: 'Long story', kind: 'say', choices: ['OK'] }),
      ],
    };
    await renderPanel({ conversation: on() });
    const list = timeline();
    expect(list).toHaveTextContent('Older messages are in agents/conversation/.');
    expect(within(list).getByTestId('timeline-user')).toHaveAttribute('aria-live', 'off');
    const [ask, say] = within(list).getAllByTestId('timeline-dialog');
    expect(ask).toHaveTextContent('No stored answer');
    expect(say).not.toHaveTextContent('No stored answer');
    expect(ask).toHaveAttribute('aria-live', 'off');
    expect(within(ask).queryByRole('button', { name: 'D' })).toBeNull();
    expect(ask).not.toHaveTextContent('They disagree');
    await userEvent.click(within(ask).getByRole('button', { name: 'Show message' }));
    expect(within(ask).getByText('disagree').tagName).toBe('STRONG');
    await userEvent.click(within(ask).getByRole('button', { name: 'Hide message' }));
    expect(ask).not.toHaveTextContent('They disagree');
    expect(useUi.getState().toasts).toEqual([]);
    expect(screen.queryByRole('button', { name: /new$/ })).toBeNull();
  });

  it('arriving while the user reads older entries they are not announced as new; at the bottom the end stays in view', async () => {
    await renderPanel({ conversation: { choice: 'off', files: 1 }, log: [{ id: 'l', level: 'info', source: 'user', text: 'x', createdAt: at(9) }] });
    const el = timeline();
    let top = 0;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 200 });
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => (top = v) });
    act(() => useStoredConversation.setState({ entries: [entry('a', 1)], more: false }));
    expect(top).toBe(1000);
    top = 100;
    fireEvent.scroll(el);
    act(() => useStoredConversation.setState({ entries: [entry('a', 1), entry('b', 2)], more: false }));
    expect(top).toBe(100);
    expect(screen.queryByRole('button', { name: /new$/ })).toBeNull();
  });

  it('a live dialog with a text has Show message too', async () => {
    useDialogHistory.setState({ closed: [{ dialog: makeDialog('d', { state: 'answered', answer: { action: 'Yes', answeredAt: at(1) } }), closedAt: at(1) }] });
    await renderPanel({});
    expect(within(timeline()).getByRole('button', { name: 'Show message' })).toBeInTheDocument();
  });

  it('a question that closes never flashes as unanswered while its answer is fetched', async () => {
    page = { more: false, entries: [entry('d1', 1, { from: 'question', title: 'Which key?' })] };
    let done!: () => void;
    const answered = makeDialog('d1', { title: 'Which key?', state: 'answered', answer: { action: 'D', answeredAt: at(2) } });
    const get = vi.spyOn(api, 'getDialog').mockImplementation(() => new Promise((r) => (done = () => r({ dialog: answered }))));
    await renderPanel({ conversation: on(), dialogs: [makeDialog('d1', { title: 'Which key?' })] });
    act(() => setServer({ conversation: on() }));
    expect(within(timeline()).queryByTestId('timeline-dialog')).toBeNull();
    await act(async () => {
      done();
      await flushPromises();
    });
    expect(within(timeline()).getByTestId('timeline-dialog')).toHaveTextContent('You answered D');
    get.mockRestore();
  });
});

describe('deleting', () => {
  const del = (el: HTMLElement) => within(el).getByRole('button', { name: 'Delete from the project…' });

  it('a restored question: asks with the words about the answer, deletes, forgets it everywhere in the window', async () => {
    page = { more: false, entries: [entry('dlg-1', 1, { from: 'question', title: 'Which key?' }), entry('dlg-1', 2, { from: 'answer', title: 'Which key?', action: 'D' }), entry('log-2', 3)] };
    await renderPanel({ conversation: on() });
    const item = within(timeline()).getByTestId('timeline-dialog');
    await userEvent.click(del(item));
    let dialog = await screen.findByRole('dialog', { name: 'Delete this message from the project?' });
    expect(dialog).toHaveTextContent('It is removed from agents/conversation/. The agent may already have read it. Your answer is removed with it.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(deleteConversation).not.toHaveBeenCalled();
    page = { more: false, entries: [entry('log-2', 3)] };
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await userEvent.click(del(item));
    dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(deleteConversation).toHaveBeenCalledWith({ id: 'dlg-1' });
    await waitFor(() => expect(within(timeline()).queryByTestId('timeline-dialog')).toBeNull());
    expect(within(timeline()).getByTestId('timeline-user')).toBeInTheDocument();
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ message: 'Deleted. No commit in this copy holds it.' });
    await waitFor(() => expect(timeline()).toHaveFocus());
  });

  it('a live stored notification: also gone from the toasts and the bell; committed → a warning that stays', async () => {
    deleteConversation.mockResolvedValue({ deleted: 1, inHistory: true });
    notify('the key is 123', 'info', { id: 'n-1' });
    await renderPanel({ conversation: on(), notifications: [{ id: 'n-1', level: 'info', message: 'the key is 123', source: 'agent', createdAt: at(1), stored: true }] });
    await userEvent.click(del(within(timeline()).getByTestId('timeline-notification')));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).not.toHaveTextContent('Your answer');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(useUi.getState().toasts).toHaveLength(1));
    expect(useUi.getState().toasts[0]).toMatchObject({
      level: 'warning',
      persist: true,
      message:
        "Deleted from the project's files; save to commit that. Earlier commits still contain it, and so does every copy that was pushed, shared or downloaded. halugraph does not rewrite history. If it was a password or key, change it.",
    });
    expect(useUi.getState().notifications.some((n) => n.id === 'n-1')).toBe(false);
  });

  const run = async () => {
    await userEvent.click(del(within(timeline()).getByTestId('timeline-user')));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  };

  it.each([409, 500])('a delete that failed (%i) says why with its hint and keeps the item', async (status) => {
    page = { more: false, entries: [entry('log-1', 1)] };
    await renderPanel({ conversation: on() });
    deleteConversation.mockRejectedValue(new ApiRequestError(status, { error: 'not a normal folder', hint: 'Put it back' }));
    await run();
    expect(within(timeline()).getByTestId('timeline-user')).toBeInTheDocument();
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', message: 'not a normal folder\nPut it back' });
  });

  const MAYBE = "It is not in the project's files now. Earlier commits or other branches may still contain it. If it was a password or key, change it.";
  it.each([
    ['the history holds the folder', { inHistory: true }, 'warning', MAYBE],
    ['an older server that does not say', {}, 'warning', MAYBE],
    ['no commit holds it', { inHistory: false }, 'info', "It is not in the project's files any more. No commit in this copy holds it."],
  ])('a 404 never says "Deleted": %s', async (_n, body, level, message) => {
    page = { more: false, entries: [entry('log-1', 1)] };
    await renderPanel({ conversation: on() });
    deleteConversation.mockRejectedValue(new ApiRequestError(404, { error: 'unknown', ...body }));
    page = { more: false, entries: [] };
    await run();
    expect(within(timeline()).queryByTestId('timeline-user')).toBeNull();
    const toast = useUi.getState().toasts.at(-1)!;
    expect(toast).toMatchObject({ level, message });
    expect(toast.persist === true).toBe(level === 'warning');
  });

  it('a live question: its answer may not be stored, so the words do not promise it', async () => {
    useDialogHistory.setState({ closed: [{ dialog: makeDialog('d', { state: 'answered', stored: true, answer: { action: 'Yes', answeredAt: at(1) } }), closedAt: at(1) }] });
    await renderPanel({ conversation: on() });
    await userEvent.click(del(within(timeline()).getByTestId('timeline-dialog')));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('If your answer is stored, it is removed too.');
    expect(dialog).not.toHaveTextContent('Your answer is removed with it.');
  });

  it.each([
    [{ deleted: 0, inHistory: true }, 'warning', "There were no stored messages in the project's files. Earlier commits or other branches may still contain some. If one was a password or key, change it."],
    [{ deleted: 0, inHistory: false }, 'info', "There were no stored messages in the project's files. No commit in this copy holds any."],
    [{ deleted: 2, inHistory: false }, 'info', 'Deleted. No commit in this copy holds any of them.'],
  ])('Delete all says what it found: %o', async (answer, level, message) => {
    deleteConversation.mockResolvedValue(answer);
    await renderPanel({ conversation: on() });
    await userEvent.click((await menu('Delete all stored messages…'))!);
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete all' }));
    await waitFor(() => expect(useUi.getState().toasts.at(-1)).toMatchObject({ level, message }));
  });

  it('an ended stored task can be deleted; an open or unstored one cannot', async () => {
    await renderPanel({ conversation: on(), tasks: [makeTask('t1', { state: 'done', finishedAt: at(1), stored: true }), makeTask('t2', { state: 'done', finishedAt: at(2) }), makeTask('t3', { stored: true })] });
    const buttons = screen.getAllByTestId('timeline-task').map((t) => within(t).queryByRole('button', { name: 'Delete from the project…' }) !== null);
    expect(buttons).toEqual([true, false, false]);
  });

  it.each([
    ['on', 'Storing stays on.'],
    ['off', 'Storing stays off.'],
  ] as const)('all of them, while %s', async (choice, words) => {
    page = { more: true, entries: [entry('log-1', 1)] };
    useDialogHistory.setState({ closed: [{ dialog: makeDialog('d', { state: 'answered', stored: true }), closedAt: at(1) }, { dialog: makeDialog('e', { state: 'answered' }), closedAt: at(1) }] });
    await renderPanel({ conversation: { choice, files: 2 } });
    page = { more: false, entries: [] };
    await userEvent.click((await menu('Delete all stored messages…'))!);
    const dialog = await screen.findByRole('dialog', { name: 'Delete all stored messages?' });
    expect(dialog).toHaveTextContent(`All stored messages are removed from agents/conversation/. ${words}`);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete all' }));
    expect(deleteConversation).toHaveBeenCalledWith({ all: true });
    await waitFor(() => expect(useStoredConversation.getState()).toMatchObject({ entries: [], more: false }));
    expect(useDialogHistory.getState().closed.map((c) => c.dialog.id)).toEqual(['e']);
  });
});

describe('trackStoredConversation', () => {
  const setup = () => {
    const store = createAppStore({ api: makeFakeApi(), connectWs: () => null });
    const fetchPage = vi.fn(async () => ({ entries: [entry('a', 1)], more: false }));
    return { store, fetchPage, off: trackStoredConversation(store, fetchPage) };
  };
  const state = (choice: ConversationState['choice']) => ({ server: makeServerState({ conversation: { choice, files: 1 } }) });

  it('reads once after the first state, again with the state after a reconnect, and when the choice becomes on', async () => {
    const { store, fetchPage, off } = setup();
    store.setState({ wsConnected: true });
    expect(fetchPage).not.toHaveBeenCalled();
    store.setState(state('on'));
    store.setState(state('on'));
    expect(fetchPage).toHaveBeenCalledTimes(1);
    store.setState({ wsConnected: false });
    store.setState({ wsConnected: true });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    store.setState(state('on'));
    expect(fetchPage).toHaveBeenCalledTimes(2);
    store.setState(state('off'));
    expect(fetchPage).toHaveBeenCalledTimes(2);
    store.setState(state('on'));
    expect(fetchPage).toHaveBeenCalledTimes(3);
    off();
    store.setState(state('off'));
    store.setState(state('on'));
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('a failure or an odd answer is silent and keeps what was read', async () => {
    const { store, fetchPage, off } = setup();
    store.setState(state('on'));
    await flushPromises();
    expect(useStoredConversation.getState().entries).toHaveLength(1);
    fetchPage.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({} as never);
    for (let i = 0; i < 2; i++) {
      store.setState(state('off'));
      store.setState(state('on'));
      await flushPromises();
    }
    expect(useStoredConversation.getState().entries).toHaveLength(1);
    expect(useUi.getState().toasts).toEqual([]);
    off();
  });
});
