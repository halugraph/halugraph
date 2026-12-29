import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { GraphChange, GraphEditChange } from '../../../shared/types';
import { ApiRequestError, api } from '../../api/client';
import { registerCommand } from '../../commands/registry';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { makeGraph, makeNode, makeServerState } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { ChangeCard, changeText } from './ChangeCard';

const edit = (graph: string, patch: Partial<GraphEditChange> = {}): GraphEditChange => ({ graph, event: 'change', added: [], changed: [], removed: [], ...patch });
const change = (id: string, patch: Partial<GraphChange> = {}): GraphChange => ({ id, at: '2026-12-28T12:00:00.000Z', summary: `Change ${id}`, changes: [edit('main', { added: ['a'] })], messageId: 'm1', ...patch });

const initial = useStore.getState();
function setup(changes: GraphChange[], { chat = false, uncommitted = true, shown = changes.at(-1)! } = {}) {
  useStore.getState().createGraph('main', makeGraph([makeNode('a'), makeNode('b')]));
  useStore.setState({ server: makeServerState({ graphChanges: changes, uncommitted }) });
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <ChangeCard change={shown} at={0} chat={chat} />
    </ThemeProvider>,
  );
  return userEvent.setup();
}
const card = () => screen.getByTestId('timeline-change');
const button = (name: string) => within(card()).queryByRole('button', { name });
const refuse = (error: string, code?: string) => vi.spyOn(api, 'undoGraphChanges').mockRejectedValue(new ApiRequestError(409, { error, ...(code ? { code } : {}) }));

beforeEach(() => useStore.setState(initial, true));
afterEach(() => vi.restoreAllMocks());

it('says in a few characters what happened to a graph', () => {
  expect([
    edit('g', { added: ['a', 'b'], changed: ['c'], removed: ['d'] }),
    edit('g', { event: 'add', added: ['a'] }),
    edit('g', { event: 'add' }),
    edit('g', { event: 'unlink', removed: ['a'] }),
    edit('g'),
  ].map(changeText)).toEqual(['+2 −1 1 changed', 'new, 1 node', 'new', 'deleted', 'changed']);
});

describe('ChangeCard', () => {
  it('names the graphs with what changed; a graph that is gone is no link', async () => {
    const reveal = vi.spyOn(workbench, 'revealNodes').mockImplementation(() => {});
    const user = setup([change('1', { summary: 'Added an echo', changes: [edit('main', { added: ['a', 'gone'], changed: ['b'] }), edit('old', { event: 'unlink' })] })]);
    expect(screen.getByRole('group', { name: 'Added an echo' })).toHaveTextContent('main +2 1 changedold deleted');
    expect(button('old')).toBeNull();
    await user.click(button('main')!);
    await user.click(button('Show')!);
    expect(reveal.mock.calls).toEqual([['main', ['a', 'b']], ['main', ['a', 'b']]]);
  });

  it('Save runs the save, until a commit has the change', async () => {
    const save = vi.fn();
    const off = registerCommand({ id: 'file.save', title: 'Save', category: 'File', run: save });
    const user = setup([change('1')]);
    expect(card()).toHaveTextContent('Not saved yet');
    await user.click(button('Save')!);
    expect(save).toHaveBeenCalledTimes(1);
    off();
  });

  it.each<[string, Partial<GraphChange>, boolean, string | null]>([
    ['saved', { commit: 'a1b2c3d' }, true, 'Saved in a1b2c3d'],
    ['committed in a terminal', {}, false, null],
    ['a save found nothing of it', { commit: null }, true, null],
    ['undone', { undoneBy: 'u' }, true, 'Undone'],
  ])('%s: no Save', (_what, patch, uncommitted, text) => {
    setup([change('1', patch)], { uncommitted });
    expect(button('Save')).toBeNull();
    expect(screen.queryByTestId('change-state')?.textContent ?? null).toBe(text);
  });

  it('an undone change and one that is too old have no Undo', () => {
    setup([change('1', { undoneBy: 'u' })]);
    expect(button('Undo')).toBeNull();
    expect(button('Show')).toBeNull();
  });

  it('Undo asks the server; the undo of an undo too', async () => {
    const undo = vi.spyOn(api, 'undoGraphChanges').mockResolvedValue({ change: change('u') });
    const user = setup([change('1', { undoneBy: '2' }), change('2', { undoes: ['1'], messageId: undefined })]);
    await user.click(button('Undo')!);
    expect(undo).toHaveBeenCalledWith(['2']);
    expect(card()).toHaveFocus();
  });

  it('the last of several changes for one message also undoes them together; not those of another, nor undone ones', async () => {
    const undo = vi.spyOn(api, 'undoGraphChanges').mockResolvedValue({ change: change('u') });
    const user = setup([change('0', { messageId: 'm0' }), change('1'), change('2', { undoneBy: 'x' }), change('3'), change('4')]);
    await user.click(button('Undo all 3')!);
    expect(undo).toHaveBeenCalledWith(['1', '3', '4']);
  });

  it('an older one offers that only after its own undo was refused', async () => {
    const all = [change('1'), change('2')];
    const user = setup(all, { shown: all[0] });
    expect(button('Undo all 2')).toBeNull();
    refuse('main was changed after this', 'undo-conflict');
    await user.click(button('Undo')!);
    expect(within(card()).getByRole('alert')).toHaveTextContent('Not undone: main was changed after this');
    expect(button('Undo all 2')).not.toBeNull();
  });

  it('in the plain chat: no graph names, no numbers', async () => {
    const user = setup([change('1', { summary: 'Added an echo' })], { chat: true });
    expect(card()).toHaveTextContent(/^Added an echo.*ShowUndoSaveNot saved yet$/);
    refuse('main was changed after this', 'undo-conflict');
    await user.click(button('Undo')!);
    expect(within(card()).getByRole('alert')).toHaveTextContent('Not undone: something was changed after this');
  });

  it('what is being typed is applied before an undo', async () => {
    const order: string[] = [];
    vi.spyOn(api, 'undoGraphChanges').mockImplementation(async () => (order.push('undo'), { change: change('u') }));
    const user = setup([change('1')]);
    act(() => useStore.setState({ flushPendingEdits: () => void order.push('flush') }));
    await user.click(button('Undo')!);
    expect(order).toEqual(['flush', 'undo']);
  });
});
