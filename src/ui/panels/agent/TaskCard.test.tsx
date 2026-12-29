/** *(background tasks, spec §6.6 / §7.5)* The card of a background task without a compile. */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { AgentTask, LogEntry } from '../../../shared/types';
import { api, ApiRequestError } from '../../api/client';
import { DialogHost } from '../../dialogs/DialogHost';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { makeServerState, makeTask } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { resetCompileGroupsForTests } from './compileGroupState';
import { TaskCard } from './TaskCard';
import { buildTimeline, type TaskItem } from './timeline';

const at = (s: number) => new Date(Date.UTC(2026, 8, 28, 12, 0, s)).toISOString();
const line = (n: number, patch: Partial<LogEntry> = {}): LogEntry => ({ id: `u${n}`, level: 'info', source: 'agent', text: `Step ${n}`, createdAt: at(n), taskId: 't', ...patch });
const task = (patch: Partial<AgentTask> = {}) => makeTask('t', { title: 'Make a reverb ✨', ...patch });

function item(t: AgentTask, lines: LogEntry[] = []): TaskItem {
  const it = buildTimeline(lines, [], [], [], [t])[0];
  if (it.kind !== 'task') throw new Error('no task card');
  return it;
}
const renderCard = (t: AgentTask, lines: LogEntry[] = []) =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <TaskCard item={item(t, lines)} />
      <DialogHost />
    </ThemeProvider>,
  );
const card = () => screen.getByTestId('timeline-task');
const rows = () => within(card()).queryAllByTestId('task-update').map((r) => r.textContent);
const cancel = () => within(card()).getByRole('button', { name: 'Cancel' });

const initial = useStore.getState();
beforeEach(() => {
  resetUiForTests();
  resetCompileGroupsForTests();
  useStore.setState(initial, true);
  useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: true } }) });
});
afterEach(() => vi.restoreAllMocks());

describe('TaskCard — open', () => {
  it('a named quiet group with the title, the kind, the state and the start time', () => {
    renderCard(task({ kind: 'workflow' }));
    expect(card()).toHaveAttribute('role', 'group');
    expect(card()).toHaveAttribute('aria-live', 'off');
    expect(card()).toHaveAttribute('data-task-id', 't');
    expect(card()).toHaveAttribute('data-state', 'running');
    expect(card()).toHaveAccessibleName('Make a reverb ✨, Running');
    expect(card()).toHaveTextContent('Workflow');
    expect(within(card()).getByTestId('task-started')).toHaveAttribute('dateTime', '2026-09-28T12:00:00.000Z');
    expect(card()).toHaveTextContent('Started, no update yet');
    expect(within(card()).queryByRole('progressbar')).toBeNull();
  });

  it('the latest three updates, the bar, and every update under Show details', async () => {
    const user = userEvent.setup();
    renderCard(task({ progress: 0.424, text: 'Step 4' }), [1, 2, 3, 4].map((n) => line(n)));
    expect(rows()).toEqual([expect.stringContaining('Step 2'), expect.stringContaining('Step 3'), expect.stringContaining('Step 4')]);
    expect(within(card()).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42');
    expect(card()).not.toHaveTextContent('no update yet');
    await user.click(within(card()).getByRole('button', { name: 'Show details (4)' }));
    expect(rows()).toHaveLength(4);
    await user.click(within(card()).getByRole('button', { name: 'Show fewer' }));
    expect(rows()).toHaveLength(3);
  });

  it('its lines fell out of the log: the server’s newest text stands in', () => {
    renderCard(task({ text: 'Step 9', updatedAt: at(9) }));
    expect(rows()).toEqual([expect.stringContaining('Step 9')]);
    expect(card()).not.toHaveTextContent('no update yet');
  });

  it('blocked: the question once, as a warning', () => {
    renderCard(task({ state: 'blocked', text: 'Hall or plate?' }), [line(1), line(2, { text: 'Hall or plate?', level: 'warning' })]);
    expect(card()).toHaveAccessibleName('Make a reverb ✨, Needs an answer');
    expect(screen.getAllByText('Hall or plate?')).toHaveLength(1);
    expect(screen.getByTestId('task-question')).toHaveTextContent('Hall or plate?');
    expect(rows()).toEqual([expect.stringContaining('Step 1')]);
    expect(cancel()).toBeEnabled();
  });

  it('no agent connected: says the work may have stopped', () => {
    const text = 'The agent is not connected, so this may have stopped.';
    renderCard(task());
    expect(card()).not.toHaveTextContent(text);
    act(() => useStore.setState({ server: makeServerState() }));
    expect(card()).toHaveTextContent(text);
  });
});

describe('TaskCard — ended', () => {
  it.each([
    ['done', 'Done'],
    ['failed', 'Failed'],
    ['cancelled', 'Cancelled'],
  ] as const)('%s: only the result, the updates under Show details, no Cancel', async (state, label) => {
    const user = userEvent.setup();
    useStore.setState({ server: makeServerState() });
    renderCard(task({ state, text: 'The result', progress: 0.5, finishedAt: at(9) }), [line(1), line(2)]);
    expect(card()).toHaveAccessibleName(`Make a reverb ✨, ${label}`);
    expect(screen.getByTestId('task-outcome')).toHaveTextContent('The result');
    expect(rows()).toEqual([]);
    expect(within(card()).queryByRole('progressbar')).toBeNull();
    expect(within(card()).queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(card()).not.toHaveTextContent('not connected');
    await user.click(within(card()).getByRole('button', { name: 'Show details (2)' }));
    expect(rows()).toHaveLength(2);
  });

  it('without a text or updates: neither a result line nor Show details', () => {
    renderCard(task({ state: 'cancelled', finishedAt: at(9) }));
    expect(screen.queryByTestId('task-outcome')).toBeNull();
    expect(within(card()).queryByRole('button')).toBeNull();
  });
});

describe('TaskCard — Cancel', () => {
  const ask = async (user: ReturnType<typeof userEvent.setup>, answer: string) => {
    await user.click(cancel());
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Cancel “Make a reverb ✨”?');
    expect(dialog).toHaveTextContent('The agent stops working on it. What it already wrote stays.');
    await user.click(within(dialog).getByRole('button', { name: answer }));
  };
  const toasts = () => useUi.getState().toasts;

  it('Keep going changes nothing', async () => {
    const call = vi.spyOn(api, 'cancelTask');
    renderCard(task());
    await ask(userEvent.setup(), 'Keep going');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(call).not.toHaveBeenCalled();
  });

  it('Cancel task calls the route; the button is disabled meanwhile', async () => {
    let answer!: (v: Awaited<ReturnType<typeof api.cancelTask>>) => void;
    const call = vi.spyOn(api, 'cancelTask').mockReturnValue(new Promise((r) => (answer = r)));
    renderCard(task());
    const button = cancel();
    await ask(userEvent.setup(), 'Cancel task');
    await waitFor(() => expect(button).toBeDisabled());
    expect(call).toHaveBeenCalledWith('t');
    await act(async () => answer({ task: task({ state: 'cancelled' }), cancelled: true }));
    expect(button).toBeEnabled();
    expect(toasts()).toEqual([]);
  });

  it('already ended: an info toast', async () => {
    vi.spyOn(api, 'cancelTask').mockResolvedValue({ task: task({ state: 'done' }), cancelled: false });
    renderCard(task());
    await ask(userEvent.setup(), 'Cancel task');
    await waitFor(() => expect(toasts()).toMatchObject([{ level: 'info', message: '“Make a reverb ✨” already ended — nothing to cancel.' }]));
  });

  it('refused: an error toast with the hint; the button works again', async () => {
    vi.spyOn(api, 'cancelTask').mockRejectedValue(new ApiRequestError(404, { error: 'unknown task "t"', hint: 'It is gone.' }));
    renderCard(task());
    await ask(userEvent.setup(), 'Cancel task');
    await waitFor(() => expect(toasts()).toMatchObject([{ level: 'error', title: 'Could not cancel the task', message: 'unknown task "t"\nIt is gone.' }]));
    expect(cancel()).toBeEnabled();
  });
});
