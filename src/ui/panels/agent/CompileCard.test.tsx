/**
 * *(agent compiles, spec §7.5)* The expanded compile card shows the **Agent** chip of a compile the agent requested
 * (after the id), with the reason and the artist's message in its tooltip; a replaced compile's
 * outcome names the compile that replaced it.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { CompileRecord, LogEntry } from '../../../shared/types';
import { makeCompile, makeTask } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { CompileCard } from './CompileCard';
import { resetCompileGroupsForTests } from './compileGroupState';
import type { CompileItem } from './timeline';

const T0 = '2026-09-28T12:00:00.000Z';
const T1 = '2026-09-28T12:00:30.000Z';

function item(record: CompileRecord | undefined, entries: LogEntry[] = []): CompileItem {
  const live = record?.state === 'queued' || record?.state === 'running';
  return { kind: 'compile', id: `compile:${record?.id ?? 'gone'}`, at: Date.parse(T1), compileId: record?.id ?? 'gone', live, entries, ...(record ? { record } : {}) };
}
const renderCard = (it: CompileItem, mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <CompileCard item={it} problems={0} />
    </ThemeProvider>,
  );
const expand = () => fireEvent.click(screen.getByRole('button', { name: /^Show details/ }));
const agent = (id: string, patch: Partial<CompileRecord> = {}) =>
  makeCompile(id, { requestedAt: T0, requestedBy: 'agent', requestReason: 'Made the title pink', requestMessage: 'make the title pink and compile', ...patch });

beforeEach(() => resetCompileGroupsForTests());

describe('CompileCard — (agent compiles) the Agent chip', () => {
  it('expanded: the chip after the id, with the reason and the message line in its tooltip', async () => {
    const user = userEvent.setup();
    renderCard(item(agent('a1')));
    const card = screen.getByTestId('timeline-compile');
    expect(within(card).queryByTestId('compile-by-agent')).toBeNull();
    expand();
    const chip = within(card).getByTestId('compile-by-agent');
    expect(chip).toHaveTextContent('Agent');
    const id = within(card).getByTestId('compile-id');
    expect(id.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.hover(chip);
    const tip = await screen.findByRole('tooltip');
    expect(tip).toHaveTextContent('Requested by the agent: Made the title pink');
    expect(tip).toHaveTextContent('For: make the title pink and compile');
  });

  it('no chip for a compile the artist requested, nor for a deleted one', () => {
    const { unmount } = renderCard(item(makeCompile('u1', { requestedAt: T0 })), 'light');
    expect(screen.queryByTestId('compile-by-agent')).toBeNull();
    unmount();
    renderCard(item(undefined, [{ id: 'l1', level: 'info', source: 'server', text: 'Compile gone requested', createdAt: T0 }]));
    expect(screen.queryByTestId('compile-by-agent')).toBeNull();
  });

  it('a replaced compile: the cancelled outcome names the compile that replaced it', () => {
    renderCard(item(agent('a1', { state: 'cancelled', finishedAt: T1, summary: 'replaced by compile a2' })));
    const outcome = screen.getByTestId('compile-outcome');
    expect(outcome).toHaveAttribute('data-kind', 'cancelled');
    expect(outcome).toHaveTextContent('Cancelled after 30 s — replaced by compile a2');
    expand();
    expect(screen.getByTestId('compile-by-agent')).toBeInTheDocument();
  });
});

describe('CompileCard — (background tasks) the chip of a compile built in the background', () => {
  const running = () => item(makeCompile('c1', { state: 'running', startedAt: T0, progress: { text: 'Wrote it', value: 0.4 } }), [
    { id: 'l1', level: 'info', source: 'agent', text: 'Wrote it', createdAt: T1, compileId: 'c1', taskId: 't' },
  ]);

  it.each([
    ['running', 'worker', 'Background'],
    ['blocked', 'workflow', 'Needs an answer'],
  ] as const)('%s: the title and the kind (%s) in its tooltip', async (state, kind, text) => {
    const user = userEvent.setup();
    renderCard({ ...running(), task: makeTask('t', { title: 'Compile main ✨', compileId: 'c1', state, kind }) });
    // collapsed, only a question is worth the space: it takes the state chip's place
    if (state === 'blocked') expect(screen.getByTestId('compile-task')).toHaveTextContent(text);
    else expect(screen.queryByTestId('compile-task')).toBeNull();
    expand();
    const chip = screen.getByTestId('compile-task');
    expect(chip).toHaveTextContent(text);
    expect(chip).toHaveAttribute('data-state', state);
    await user.hover(chip);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(`Compile main ✨ · ${kind}`);
    // the update says it: no second line with the same text, but the bar
    expect(screen.getAllByText('Wrote it')).toHaveLength(1);
    expect(screen.getByRole('progressbar', { name: 'Progress of c1' })).toHaveAttribute('aria-valuenow', '40');
  });

  it('no chip without a task', () => {
    renderCard(running());
    expect(screen.getAllByText('Wrote it')).toHaveLength(1);
    expand();
    expect(screen.queryByTestId('compile-task')).toBeNull();
    expect(screen.getAllByText('Wrote it')).toHaveLength(2);
  });
});
