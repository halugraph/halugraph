import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { connect, type GraphDoc } from '../../../shared';
import { registerCommand } from '../../commands/registry';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { makeGraph, makeNode } from '../../test/fixtures';
import { Inspector } from '../Inspector';
import { EXTRACT_COMMAND_IDS } from './MultiInspector';
import { answerDialog, docOf, openDialogs, renderWithTheme, resetAll, seed, toasts } from './testUtils';

function patch(): GraphDoc {
  let g = makeGraph([
    makeNode('kb', 'ui/keyboard', { position: { x: 0, y: 100 }, outputs: [{ name: 'note', connection: [] }] }),
    makeNode('osc1', 'audio/oscillator', { position: { x: 300, y: 80 }, inputs: [{ name: 'frequency', connection: [] }], outputs: [{ name: 'signal', connection: [] }] }),
    makeNode('osc2', 'audio/oscillator', { label: 'Sub', position: { x: 320, y: 260 }, inputs: [{ name: 'frequency', connection: [] }], outputs: [{ name: 'signal', connection: [] }] }),
    makeNode('dac', 'audio/dac', { position: undefined, inputs: [{ name: 'left', connection: [] }] }),
    makeNode('app', 'output', { position: { x: 900, y: 0 } }),
  ]);
  g = connect(g, { node: 'kb', index: 0 }, { node: 'osc1', index: 0 });
  g = connect(g, { node: 'osc1', index: 0 }, { node: 'dac', index: 0 });
  return g;
}

function show(nodes: string[], activeGraph: string | null = 'main') {
  seed({ graphs: { main: patch() }, activeGraph, selection: { graph: 'main', nodes } });
  return renderWithTheme(<Inspector />);
}
const pos = (id: string) => docOf('main').nodes.find((n) => n.id === id)!.position;

beforeEach(() => resetAll());
afterEach(() => vi.restoreAllMocks());

describe('multiple selection', () => {
  it('shows the count, a types summary and the selected nodes', () => {
    show(['osc1', 'osc2', 'dac']);
    expect(screen.getByRole('heading', { name: '3 nodes selected' })).toBeInTheDocument();
    const types = screen.getByLabelText('Types in the selection');
    expect(within(types).getByText('2 × audio/oscillator')).toBeInTheDocument();
    expect(within(types).getByText('1 × audio/dac')).toBeInTheDocument();
    const list = screen.getByRole('region', { name: 'Selected nodes' });
    expect(within(list).getByRole('button', { name: 'Select only osc2' })).toHaveTextContent('Sub');
  });

  it('clicking a node selects only it', async () => {
    const user = userEvent.setup();
    show(['osc1', 'osc2']);
    await user.click(screen.getByRole('button', { name: 'Select only osc2' }));
    expect(useStore.getState().selection.nodes).toEqual(['osc2']);
    expect(screen.getByTestId('node-inspector')).toHaveAttribute('data-node', 'osc2');
  });

  it('choosing a node by keyboard keeps the focus in the Inspector (the list goes away)', async () => {
    const user = userEvent.setup();
    show(['osc1', 'osc2']);
    screen.getByRole('button', { name: 'Select only osc2' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('node-inspector')).toHaveAttribute('data-node', 'osc2');
    expect(document.querySelector('[data-tour="inspector"]')).toHaveFocus();
    await user.tab();
    expect(document.activeElement).toHaveAccessibleName('Show in graph');
  });

  it('deletes the selection (one undo step) and clears it', async () => {
    const user = userEvent.setup();
    show(['osc1', 'kb']);
    await user.click(screen.getByRole('button', { name: 'Delete 2 nodes' }));
    expect(docOf('main').nodes.map((n) => n.id)).toEqual(['osc2', 'dac', 'app']);
    expect(docOf('main').nodes.find((n) => n.id === 'dac')!.inputs[0].connection).toEqual([]);
    expect(useStore.getState().selection.nodes).toEqual([]);
    act(() => useStore.getState().undo('main'));
    expect(docOf('main').nodes).toHaveLength(5);
  });

  it('aligns left and top edges (nodes without a position stay put)', async () => {
    const user = userEvent.setup();
    show(['osc1', 'osc2', 'kb', 'dac']);
    await user.click(screen.getByRole('button', { name: 'Align left' }));
    expect([pos('osc1'), pos('osc2'), pos('kb'), pos('dac')]).toEqual([{ x: 0, y: 80 }, { x: 0, y: 260 }, { x: 0, y: 100 }, undefined]);
    await user.click(screen.getByRole('button', { name: 'Align top' }));
    expect([pos('osc1'), pos('osc2'), pos('kb')]).toEqual([{ x: 0, y: 80 }, { x: 0, y: 80 }, { x: 0, y: 80 }]);
    expect(useStore.getState().graphs.main.past).toHaveLength(2);
  });

  it('a huge selection lists the first 50 nodes, the rest on demand (the counts stay exact)', async () => {
    const user = userEvent.setup();
    const many = makeGraph(Array.from({ length: 120 }, (_, i) => makeNode(`n${i}`, i % 2 ? 'ui/slider' : 'audio/oscillator', { position: { x: i, y: i } })));
    const ids = many.nodes.map((n) => n.id);
    seed({ graphs: { main: many }, activeGraph: 'main', selection: { graph: 'main', nodes: ids } });
    renderWithTheme(<Inspector />);
    expect(screen.getByRole('heading', { name: '120 nodes selected' })).toBeInTheDocument();
    expect(screen.getByText('60 × audio/oscillator')).toBeInTheDocument();
    const list = screen.getByRole('region', { name: 'Selected nodes' });
    expect(within(list).getAllByRole('button', { name: /^Select only / })).toHaveLength(50);
    expect(within(list).getByRole('button', { name: 'Select only n49' })).toBeInTheDocument();
    await user.click(within(list).getByRole('button', { name: 'Show all 120 nodes' }));
    expect(within(list).getAllByRole('button', { name: /^Select only / })).toHaveLength(120);
    expect(within(list).queryByRole('button', { name: /^Show all/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete 120 nodes' })).toBeInTheDocument();
  });

  it('disables align with fewer than two placed nodes', () => {
    show(['dac', 'osc1']);
    expect(screen.getByRole('button', { name: 'Align left' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Align top' })).toBeDisabled();
  });
});

describe('extract to subgraph', () => {
  it.each(EXTRACT_COMMAND_IDS)('runs the graph editor command "%s" when it is registered for the active graph', async (id) => {
    const user = userEvent.setup();
    const run = vi.fn();
    registerCommand({ id, title: 'Extract to subgraph', category: 'Graph', run });
    show(['osc1', 'osc2']);
    await user.click(screen.getByRole('button', { name: 'Extract to subgraph…' }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(openDialogs()).toHaveLength(0);
  });

  it('prefers graph.extract over graph.extractSubgraph', async () => {
    const user = userEvent.setup();
    const a = vi.fn();
    const b = vi.fn();
    registerCommand({ id: 'graph.extractSubgraph', title: 'B', category: 'Graph', run: b });
    registerCommand({ id: 'graph.extract', title: 'A', category: 'Graph', run: a });
    show(['osc1', 'osc2']);
    await user.click(screen.getByRole('button', { name: 'Extract to subgraph…' }));
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 0]);
  });

  it('falls back to the graph editor’s own flow (same as Ctrl+G) when the command is missing or disabled', async () => {
    const user = userEvent.setup();
    const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    registerCommand({ id: 'graph.extract', title: 'Extract', category: 'Graph', run: vi.fn(), when: () => false });
    show(['osc1', 'kb']);
    await user.click(screen.getByRole('button', { name: 'Extract to subgraph…' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(openDialogs()[0].input?.default).toBe('main-part');
    answerDialog('Extract', 'lib/voice');
    await waitFor(() => expect(openGraph).toHaveBeenCalledWith('lib/voice'));
    const child = docOf('lib/voice');
    expect(child.nodes.map((n) => n.id)).toEqual(expect.arrayContaining(['kb', 'osc1']));
    const parent = docOf('main');
    const sub = parent.nodes.find((n) => n.type === 'subgraph')!;
    expect(sub.graph).toBe('lib/voice');
    expect(parent.nodes.map((n) => n.id)).not.toContain('osc1');
    expect(useStore.getState().selection).toMatchObject({ graph: 'main', nodes: [sub.id] });
  });

  it('uses the fallback when the shown graph is not the active one', async () => {
    const user = userEvent.setup();
    const run = vi.fn();
    registerCommand({ id: 'graph.extract', title: 'Extract', category: 'Graph', run });
    show(['osc1', 'kb'], null);
    await user.click(screen.getByRole('button', { name: 'Extract to subgraph…' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(run).not.toHaveBeenCalled();
    answerDialog('Cancel');
  });

  it('the fallback counts only nodes that move and asks again for a taken name', async () => {
    const user = userEvent.setup();
    vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    seed({ graphs: { main: patch(), taken: makeGraph() }, activeGraph: null, selection: { graph: 'main', nodes: ['osc1', 'app'] } });
    renderWithTheme(<Inspector />);
    await user.click(screen.getByRole('button', { name: 'Extract to subgraph…' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(openDialogs()[0].markdown).toMatch(/Move 1 node/);
    answerDialog('Extract', 'taken');
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(openDialogs()[0].markdown).toMatch(/already exists/);
    answerDialog('Cancel');
    await act(async () => {});
    expect(Object.keys(useStore.getState().graphs).sort()).toEqual(['main', 'taken']);
  });

  it('only graph-level nodes selected: explains that they stay', async () => {
    const user = userEvent.setup();
    seed({ graphs: { main: makeGraph([makeNode('app', 'output'), makeNode('gi', 'graph-input')]) }, activeGraph: null, selection: { graph: 'main', nodes: ['app', 'gi'] } });
    renderWithTheme(<Inspector />);
    await user.click(screen.getByRole('button', { name: 'Extract to subgraph…' }));
    await waitFor(() => expect(toasts()[0]?.message).toMatch(/stay in their graph/));
    expect(openDialogs()).toHaveLength(0);
  });
});
