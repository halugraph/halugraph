import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { connect, type Diagnostic, type GraphDoc } from '../../../shared';
import { registerCommand } from '../../commands/registry';
import { useStore } from '../../state/store';
import { useUi } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { makeCompile, makeGraph, makeNode, makeServerState } from '../../test/fixtures';
import { Inspector } from '../Inspector';
import { answerDialog, docOf, freezeClock, openDialogs, renderWithTheme, resetAll, seed, toasts } from './testUtils';

function voice(): GraphDoc {
  let g = makeGraph(
    [
      makeNode('f', 'graph-input', { outputs: [{ name: 'freq', connection: [] }] }),
      makeNode('osc', 'audio/oscillator', { inputs: [{ name: 'frequency', connection: [] }], outputs: [{ name: 'signal', connection: [] }] }),
      makeNode('o', 'graph-output', { inputs: [{ name: 'signal', connection: [] }] }),
    ],
    'One synth voice',
  );
  g = connect(g, { node: 'f', index: 0 }, { node: 'osc', index: 0 });
  g = connect(g, { node: 'osc', index: 0 }, { node: 'o', index: 0 });
  return g;
}

function show(graph = 'synth/voice', docs: Record<string, GraphDoc> = { main: makeGraph([makeNode('app', 'output')]), 'synth/voice': voice() }) {
  seed({ graphs: docs, activeGraph: graph });
  return renderWithTheme(<Inspector />);
}
const d = (id: string, severity: Diagnostic['severity'], node?: string, graph = 'synth/voice'): Diagnostic => ({
  id,
  severity,
  code: 'agent-report',
  message: `problem ${id}`,
  source: 'agent',
  graph,
  ...(node ? { node } : {}),
});

beforeEach(() => resetAll());
afterEach(() => vi.restoreAllMocks());

describe('graph properties', () => {
  it('shows the name, stats and interface', () => {
    show();
    expect(screen.getByRole('heading', { name: 'synth/voice' })).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText('nodes')).toBeInTheDocument();
    expect(screen.getByText('wires')).toBeInTheDocument();
    const iface = screen.getByRole('region', { name: 'Interface' });
    expect(within(iface).getByText('freq')).toBeInTheDocument();
    expect(within(iface).getByText('signal')).toBeInTheDocument();
  });

  it('singular stats and an empty interface', () => {
    show('main');
    expect(screen.getByText('node')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Interface' })).getAllByText('—')).toHaveLength(2);
  });

  it('edits the description as one undo step per typing burst', async () => {
    const user = userEvent.setup();
    freezeClock();
    show();
    const desc = screen.getByLabelText('Description');
    expect(desc).toHaveValue('One synth voice');
    await user.type(desc, ' ✨');
    expect(docOf('synth/voice').description).toBe('One synth voice ✨');
    expect(useStore.getState().graphs['synth/voice'].past).toHaveLength(1);
    await user.clear(desc);
    expect(docOf('synth/voice').description).toBe('');
  });

  it('sets the main graph; the main graph shows a star instead', async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole('button', { name: 'Set as main graph' }));
    expect(useStore.getState().hlg?.main).toBe('synth/voice');
    expect(useStore.getState().hlgDirty).toBe(true);
    expect(screen.getByTestId('main-badge')).toHaveTextContent('Main graph');
    expect(screen.queryByRole('button', { name: 'Set as main graph' })).toBeNull();
  });
});

describe('compile this graph', () => {
  it('is disabled without an App (output) node', () => {
    show();
    expect(screen.getByRole('button', { name: 'Compile this graph' })).toBeDisabled();
  });

  it('compiles THIS graph through the shared compileGraph (not via run.compileActive)', async () => {
    const user = userEvent.setup();
    const run = vi.fn();
    registerCommand({ id: 'run.compileActive', title: 'Compile active graph', category: 'Run', run });
    const compile = vi.fn(async () => makeCompile('c1', { graph: 'main' }));
    show('main');
    useStore.setState({ compile, server: makeServerState({ agent: { connected: true, waiting: true } }) });
    await user.click(screen.getByRole('button', { name: 'Compile this graph' }));
    await waitFor(() => expect(compile).toHaveBeenCalledWith('main'));
    expect(run).not.toHaveBeenCalled();
    expect(toasts()).toHaveLength(0);
  });

  it('compiles and warns without an agent', async () => {
    const user = userEvent.setup();
    const compile = vi.fn(async () => makeCompile('c1', { graph: 'main' }));
    show('main');
    useStore.setState({ compile });
    await user.click(screen.getByRole('button', { name: 'Compile this graph' }));
    await waitFor(() => expect(compile).toHaveBeenCalledWith('main'));
    await waitFor(() => expect(toasts()[0]?.title).toBe('Waiting for an agent'));
  });

  it('asks before overwriting docs changed on disk; Cancel does not compile', async () => {
    const user = userEvent.setup();
    const compile = vi.fn(async () => makeCompile('c1'));
    show('main');
    useStore.setState((s) => ({ compile, server: makeServerState({ agent: { connected: true, waiting: true } }), graphs: { ...s.graphs, main: { ...s.graphs.main, dirty: true, conflict: true } } }));
    await user.click(screen.getByRole('button', { name: 'Compile this graph' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(answerDialog('Cancel').title).toBe('Overwrite changes on disk?');
    await act(async () => {});
    expect(compile).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Compile this graph' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    answerDialog('Overwrite');
    await waitFor(() => expect(compile).toHaveBeenCalledWith('main'));
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('reports a failing compile with its hint', async () => {
    const user = userEvent.setup();
    const err = Object.assign(new Error('no output node'), { hint: 'Add an App node' });
    show('main');
    useStore.setState({ compile: vi.fn(async () => Promise.reject(err)) });
    await user.click(screen.getByRole('button', { name: 'Compile this graph' }));
    await waitFor(() => expect(toasts()[0]?.level).toBe('error'));
    expect(toasts()[0].message).toBe('no output node\nAdd an App node');
  });
});

describe('problems', () => {
  it('lists the graph problems, errors first, top 5 + a link to the Problems panel', async () => {
    const user = userEvent.setup();
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    show();
    act(() =>
      useStore.setState({
        server: makeServerState({
          diagnostics: [d('i1', 'info'), d('w1', 'warning', 'osc'), d('e1', 'error', 'osc'), d('w2', 'warning'), d('w3', 'warning'), d('w4', 'warning'), d('x', 'error', 'app', 'main')],
        }),
      }),
    );
    const region = screen.getByRole('region', { name: 'Problems' });
    const items = within(region).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('problem e1');
    expect(within(region).queryByText('problem x')).toBeNull();
    expect(within(region).queryByText('problem i1')).toBeNull();
    await user.click(within(region).getByRole('button', { name: /problem e1/ }));
    expect(reveal).toHaveBeenCalledWith('synth/voice', 'osc');
    await user.click(within(region).getByRole('button', { name: /\d+ more in Problems/ }));
    expect(showPanel).toHaveBeenCalledWith('problems');
  });

  it('says when there are none', () => {
    show();
    expect(screen.getByText(/No problems in this graph/)).toBeInTheDocument();
  });

  it('long messages are clamped to a few lines with the full text on hover (like the node header)', () => {
    show();
    const long = `Very long ${'words '.repeat(120)}end`;
    act(() => useStore.setState({ server: makeServerState({ diagnostics: [{ ...d('l1', 'warning', 'osc'), message: long }] }) }));
    const button = within(screen.getByRole('region', { name: 'Problems' })).getByRole('button', { name: /Very long/ });
    expect(button).toHaveAttribute('title', long);
    expect(within(button).getByText(/Very long/)).toHaveStyle({ overflow: 'hidden' });
  });

  it('graph-level problems (no node) are not clickable', () => {
    show();
    act(() => useStore.setState({ server: makeServerState({ diagnostics: [d('g1', 'warning')] }) }));
    expect(screen.getByRole('button', { name: /problem g1/ })).toBeDisabled();
  });
});
