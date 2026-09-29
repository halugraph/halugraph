import { Profiler } from 'react';
import { act, render, screen, within } from '@testing-library/react';
import { moveNodes } from '../../../shared';
import { useStore } from '../../state/store';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../../theme';
import { QuickAdd, type QuickAddRequest } from './QuickAdd';
import { gnode, seedStore } from './test-utils';

function setup(request: QuickAddRequest | null = { anchor: { x: 100, y: 100 } }, graphs = ['main', 'synth/voice', 'lib/fx']) {
  seedStore(Object.fromEntries(graphs.map((g) => [g, { description: '', nodes: [] }])));
  const onPick = vi.fn();
  const onClose = vi.fn();
  const utils = render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <QuickAdd graph="main" request={request} onPick={onPick} onClose={onClose} />
    </ThemeProvider>,
  );
  return { ...utils, onPick, onClose, user: userEvent.setup() };
}

const options = () => screen.getAllByRole('option');
const activeOption = () => options().find((o) => o.getAttribute('aria-selected') === 'true');

describe('QuickAdd', () => {
  it('renders nothing when closed', () => {
    setup(null);
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('does not re-render while closed when a graph is edited (every drag frame is one)', () => {
    seedStore({ main: { description: '', nodes: [gnode('a')] }, other: { description: '', nodes: [] } });
    let renders = 0;
    render(
      <Profiler id="qa" onRender={() => renders++}>
        <ThemeProvider theme={createAppTheme('dark')}>
          <QuickAdd graph="main" request={null} onPick={vi.fn()} onClose={vi.fn()} />
        </ThemeProvider>
      </Profiler>,
    );
    renders = 0;
    act(() => useStore.getState().updateGraph('main', (g) => moveNodes(g, { a: { x: 5, y: 5 } })));
    act(() => useStore.getState().updateGraph('other', (g) => ({ ...g, description: 'x' })));
    expect(renders).toBe(0);
    // a new graph does matter (the subgraph picker lists it)
    act(() => void useStore.getState().createGraph('brand-new', { description: '', nodes: [] }));
    expect(renders).toBeGreaterThan(0);
  });

  it('lists node types with categories and focuses the search', () => {
    setup();
    const input = screen.getByRole('combobox', { name: 'Add node' });
    expect(input).toHaveFocus();
    expect(options().length).toBeGreaterThan(5);
    expect(screen.getByRole('toolbar', { name: 'Categories' })).toBeInTheDocument();
    expect(within(screen.getByRole('toolbar')).getByText('Audio')).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-activedescendant', activeOption()!.id);
  });

  it('filters fuzzily and picks with Enter', async () => {
    const { user, onPick } = setup();
    await user.keyboard('sli');
    expect(activeOption()).toHaveAttribute('data-type', 'ui/slider');
    expect(screen.getByText('A slider')).toBeInTheDocument(); // description of the active item
    await user.keyboard('{Enter}');
    expect(onPick).toHaveBeenCalledWith({ type: 'ui/slider' });
  });

  it('navigates with arrows (wrapping) and picks by click', async () => {
    const { user, onPick } = setup();
    const first = activeOption()!.getAttribute('data-type');
    await user.keyboard('{ArrowDown}');
    expect(activeOption()!.getAttribute('data-type')).not.toBe(first);
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(activeOption()).toBe(options().at(-1));
    await user.keyboard('{PageUp}');
    expect(options().indexOf(activeOption()!)).toBe(Math.max(0, options().length - 1 - 8));
    await user.click(options()[0]);
    expect(onPick).toHaveBeenCalledWith({ type: options()[0].getAttribute('data-type') });
  });

  it('restricts to a category via chips', async () => {
    const { user } = setup();
    await user.click(screen.getByRole('button', { name: 'Audio' }));
    expect(options().map((o) => o.getAttribute('data-type'))).toEqual(['audio/dac']);
    await user.click(screen.getByRole('button', { name: 'Audio' }));
    expect(options().length).toBeGreaterThan(1);
  });

  it('shows an empty state', async () => {
    const { user } = setup();
    await user.keyboard('zzzzqqq');
    expect(screen.getByText('No node types match.')).toBeInTheDocument();
    await user.keyboard('{Enter}');
  });

  it('only offers types that fit a dangling wire', () => {
    setup({ anchor: { x: 0, y: 0 }, wire: { node: 's1', side: 'input', index: 0 } });
    const types = options().map((o) => o.getAttribute('data-type'));
    expect(types).toContain('input/mouse');
    expect(types).not.toContain('audio/dac');
    expect(types).not.toContain('comment');
  });

  it('subgraph asks for the graph (excluding this one), Backspace goes back', async () => {
    const { user, onPick } = setup();
    await user.keyboard('subgraph{Enter}');
    expect(screen.getByRole('combobox', { name: 'Pick the graph to call' })).toBeInTheDocument();
    expect(options().map((o) => o.textContent)).toEqual(['lib/fx', 'synth/voice']);
    await user.keyboard('{Backspace}');
    expect(screen.getByRole('combobox', { name: 'Add node' })).toBeInTheDocument();
    await user.keyboard('subgraph{Enter}voi{Enter}');
    expect(onPick).toHaveBeenCalledWith({ type: 'subgraph', subgraph: 'synth/voice' });
  });

  it('explains when there is no other graph to call', async () => {
    const { user } = setup({ anchor: { x: 0, y: 0 } }, ['main']);
    await user.keyboard('subgraph{Enter}');
    expect(screen.getByText(/no other graph yet/)).toBeInTheDocument();
  });

  it('can start in the graph picker', () => {
    setup({ anchor: { x: 0, y: 0 }, subgraphOnly: true });
    expect(screen.getByRole('combobox', { name: 'Pick the graph to call' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back to node types' })).toBeNull();
  });

  it('Esc closes', async () => {
    const { user, onClose } = setup();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('keeps Tab inside the popup', async () => {
    const { user } = setup();
    await user.keyboard('{Tab}');
    expect(screen.getByRole('combobox', { name: 'Add node' })).toHaveFocus();
  });
});
