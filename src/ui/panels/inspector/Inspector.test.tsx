import { Profiler } from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { connect, moveNodes, updateNode } from '../../../shared';
import { emitUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { makeGraph, makeNode, makeNodeType, makeServerState, makeStatus } from '../../test/fixtures';
import { Inspector } from '../Inspector';
import { FOCUS_REQUEST_TTL_MS } from './focus';
import { docOf, freezeClock, renderWithTheme, resetAll, seed } from './testUtils';

const root = () => document.querySelector('[data-tour="inspector"]') as HTMLElement;

function synth() {
  let g = makeGraph(
    [
      makeNode('slider1', 'ui/slider', { action: 'Cutoff', outputs: [{ name: 'value', connection: [] }] }),
      makeNode('osc1', 'audio/oscillator', { action: 'A saw', inputs: [{ name: 'frequency', connection: [] }] }),
      makeNode('app', 'output', { inputs: [{ name: 'content', connection: [] }] }),
    ],
    'A synth',
  );
  g = connect(g, { node: 'slider1', index: 0 }, { node: 'osc1', index: 0 });
  return g;
}

beforeEach(() => resetAll());
afterEach(() => vi.restoreAllMocks());

describe('Inspector — views', () => {
  it('keeps its data-tour root while loading', () => {
    renderWithTheme(<Inspector />);
    expect(root()).not.toBeNull();
    expect(root()).toHaveAttribute('data-view', 'loading');
    expect(screen.getByTestId('inspector-loading')).toBeInTheDocument();
  });

  it('shows a friendly empty state when no graph is open', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    const show = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    seed({ graphs: { main: synth() } });
    renderWithTheme(<Inspector />);
    expect(root()).toHaveAttribute('data-view', 'none');
    expect(screen.getByText('Nothing to inspect yet')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open main graph' }));
    expect(open).toHaveBeenCalledWith('main');
    await user.click(screen.getByRole('button', { name: 'Browse graphs' }));
    expect(show).toHaveBeenCalledWith('explorer');
  });

  it('hides "Open main graph" when the main graph does not exist', () => {
    seed({ graphs: { other: synth() }, main: 'main' });
    renderWithTheme(<Inspector />);
    expect(screen.queryByRole('button', { name: 'Open main graph' })).toBeNull();
  });

  it('shows graph properties when nothing is selected', () => {
    seed({ graphs: { main: synth() }, activeGraph: 'main' });
    renderWithTheme(<Inspector />);
    expect(root()).toHaveAttribute('data-view', 'graph');
    expect(screen.getByTestId('graph-inspector')).toBeInTheDocument();
  });

  it('switches to the node view, the multi view and back as the selection changes', () => {
    seed({ graphs: { main: synth() }, activeGraph: 'main' });
    renderWithTheme(<Inspector />);
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['osc1'] }));
    expect(screen.getByTestId('node-inspector')).toHaveAttribute('data-node', 'osc1');
    act(() => useStore.getState().setSelection({ nodes: ['osc1', 'slider1'] }));
    expect(screen.getByTestId('multi-inspector')).toHaveTextContent('2 nodes selected');
    act(() => useStore.getState().setSelection({ nodes: [] }));
    expect(screen.getByTestId('graph-inspector')).toBeInTheDocument();
  });

  it('follows the selection graph when no editor is focused', () => {
    seed({ graphs: { main: synth() }, activeGraph: null, selection: { graph: 'main', nodes: ['slider1'] } });
    renderWithTheme(<Inspector />);
    expect(screen.getByTestId('node-inspector')).toHaveAttribute('data-node', 'slider1');
  });

  it('shows the empty state when the open graph is deleted', () => {
    seed({ graphs: { main: synth(), other: makeGraph() }, activeGraph: 'other' });
    renderWithTheme(<Inspector />);
    expect(screen.getByTestId('graph-inspector')).toBeInTheDocument();
    act(() => useStore.getState().deleteGraph('other'));
    expect(screen.getByTestId('inspector-empty')).toBeInTheDocument();
  });

  it('drops a deleted node from the view (graph view again)', () => {
    seed({ graphs: { main: synth() }, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1'] } });
    renderWithTheme(<Inspector />);
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.filter((n) => n.id !== 'osc1') })));
    expect(screen.getByTestId('graph-inspector')).toBeInTheDocument();
  });

  it('does not re-render the node view for layout-only changes (canvas drags)', async () => {
    seed({ graphs: { main: synth() }, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1'] } });
    const commits = vi.fn();
    renderWithTheme(
      <Profiler id="inspector" onRender={commits}>
        <Inspector />
      </Profiler>,
    );
    // let mount effects and the debounced validation settle first
    await act(() => new Promise((r) => setTimeout(r, 200)));
    commits.mockClear();
    act(() => useStore.getState().updateGraph('main', (g) => moveNodes(g, { osc1: { x: 500, y: 500 }, slider1: { x: 1, y: 1 } }), { coalesce: 'move' }));
    expect(commits).not.toHaveBeenCalled();
    act(() => useStore.getState().updateGraph('main', (g) => updateNode(g, 'osc1', { action: 'changed' })));
    expect(commits).toHaveBeenCalled();
    expect(screen.getByLabelText('Action')).toHaveValue('changed');
  });

  it('does not re-render the graph view for layout-only changes either', async () => {
    seed({ graphs: { main: synth() }, activeGraph: 'main' });
    const commits = vi.fn();
    renderWithTheme(
      <Profiler id="inspector" onRender={commits}>
        <Inspector />
      </Profiler>,
    );
    await act(() => new Promise((r) => setTimeout(r, 200)));
    commits.mockClear();
    act(() => useStore.getState().updateGraph('main', (g) => moveNodes(g, { osc1: { x: 500, y: 500 } })));
    expect(commits).not.toHaveBeenCalled();
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'new' })));
    expect(screen.getByLabelText('Description')).toHaveValue('new');
  });

  it.each([
    ['node', { graph: 'main', nodes: ['osc1'] }],
    ['graph', { graph: 'main', nodes: [] as string[] }],
  ])('the %s view ignores server pushes and validation runs that do not change its problems', async (_view, selection) => {
    seed({ graphs: { main: synth() }, activeGraph: 'main', selection });
    const commits = vi.fn();
    renderWithTheme(
      <Profiler id="inspector" onRender={commits}>
        <Inspector />
      </Profiler>,
    );
    await act(() => new Promise((r) => setTimeout(r, 200)));
    commits.mockClear();
    // a status / presence push: a new server object, same diagnostics
    act(() => useStore.setState({ server: makeServerState({ statuses: [makeStatus('compile', { text: 'Compiling…' })] }) }));
    // a validation run with the same result
    act(() => useStore.setState({ validation: [...useStore.getState().validation] }));
    expect(commits).not.toHaveBeenCalled();
    // a new problem for the node / graph does show
    act(() =>
      useStore.setState({
        server: makeServerState({ diagnostics: [{ id: 'a1', severity: 'error', code: 'x', message: 'The agent found a bug', source: 'agent', graph: 'main', node: 'osc1' }] }),
      }),
    );
    expect(await screen.findByText(/The agent found a bug/)).toBeInTheDocument();
  });

  it('does not re-render the multi view for layout-only changes (dragging the selection)', async () => {
    seed({ graphs: { main: synth() }, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1', 'slider1'] } });
    const commits = vi.fn();
    renderWithTheme(
      <Profiler id="inspector" onRender={commits}>
        <Inspector />
      </Profiler>,
    );
    await act(() => new Promise((r) => setTimeout(r, 200)));
    commits.mockClear();
    act(() => useStore.getState().updateGraph('main', (g) => moveNodes(g, { osc1: { x: 500, y: 500 }, slider1: { x: 1, y: 1 } }), { coalesce: 'move' }));
    act(() => useStore.getState().updateGraph('main', (g) => moveNodes(g, { osc1: { x: 510, y: 520 }, slider1: { x: 11, y: 21 } }), { coalesce: 'move' }));
    expect(commits).not.toHaveBeenCalled();
    act(() => useStore.getState().updateGraph('main', (g) => updateNode(g, 'osc1', { label: 'Lead' })));
    expect(screen.getByRole('button', { name: 'Select only osc1' })).toHaveTextContent('Lead');
  });

  it('renders in the light theme too', () => {
    seed({ graphs: { main: synth() }, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1'] } });
    renderWithTheme(<Inspector />, 'light');
    expect(screen.getByTestId('node-inspector')).toBeInTheDocument();
  });
});

describe('Inspector — focusInspector events', () => {
  beforeEach(() => {
    seed({
      graphs: { main: synth() },
      nodeTypes: { 'audio/oscillator': makeNodeType() },
      activeGraph: 'main',
      selection: { graph: 'main', nodes: ['osc1'] },
    });
  });

  it('focuses and selects the id field', () => {
    renderWithTheme(<Inspector />);
    act(() => emitUiEvent('focusInspector', { field: 'id' }));
    const input = screen.getByLabelText('Id') as HTMLInputElement;
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 4]);
  });

  it('focuses and selects the label field', () => {
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'osc1' ? { ...n, label: 'Lead' } : n)) })));
    renderWithTheme(<Inspector />);
    act(() => emitUiEvent('focusInspector', { field: 'label' }));
    const input = screen.getByLabelText('Label') as HTMLInputElement;
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 4]);
  });

  it('focuses the action with the caret at the end, leaving preview mode', async () => {
    const user = userEvent.setup();
    renderWithTheme(<Inspector />);
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.queryByLabelText('Action')).toBeNull();
    act(() => emitUiEvent('focusInspector', { field: 'action' }));
    const input = await screen.findByLabelText('Action');
    await waitFor(() => expect(input).toHaveFocus());
    expect((input as HTMLTextAreaElement).selectionStart).toBe('A saw'.length);
  });

  it('takes a request made just before the node view mounts', () => {
    // Pin the clock: under a loaded full run, mounting the node view can take longer than the request TTL.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    act(() => useStore.getState().setSelection({ nodes: [] }));
    renderWithTheme(<Inspector />);
    act(() => emitUiEvent('focusInspector', { field: 'action' }));
    act(() => useStore.getState().setSelection({ nodes: ['slider1'] }));
    expect(screen.getByLabelText('Action')).toHaveFocus();
    clock.mockRestore();
  });

  it('ignores stale requests', () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    act(() => useStore.getState().setSelection({ nodes: [] }));
    renderWithTheme(<Inspector />);
    act(() => emitUiEvent('focusInspector', { field: 'id' }));
    clock.mockReturnValue(now + FOCUS_REQUEST_TTL_MS + 1);
    act(() => useStore.getState().setSelection({ nodes: ['slider1'] }));
    expect(screen.getByLabelText('Id')).not.toHaveFocus();
  });

  it('stops listening when unmounted', () => {
    const { unmount } = renderWithTheme(<Inspector />);
    unmount();
    expect(() => emitUiEvent('focusInspector', { field: 'id' })).not.toThrow();
  });
});

describe('Inspector — Escape returns to the canvas', () => {
  beforeEach(() => {
    seed({ graphs: { main: synth() }, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1'] } });
  });

  it('focuses the open graph editor canvas', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <>
        <div data-tour="graph:other">
          <div tabIndex={0} data-testid="other-canvas" />
        </div>
        <div data-tour="graph:main">
          <button tabIndex={0}>toolbar</button>
          <div tabIndex={0} role="application" data-testid="canvas" />
        </div>
        <Inspector />
      </>,
    );
    await user.click(screen.getByLabelText('Action'));
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('canvas')).toHaveFocus();
  });

  it('without role="application" it picks the first focusable non-control element', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <>
        <div data-tour="graph:main">
          <button tabIndex={0}>toolbar</button>
          <div tabIndex={0} data-testid="canvas" />
        </div>
        <Inspector />
      </>,
    );
    await user.click(screen.getByLabelText('Label'));
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('canvas')).toHaveFocus();
  });

  it('a CommitField draft is reverted by the first Escape, the second one leaves', async () => {
    const user = userEvent.setup();
    renderWithTheme(
      <>
        <div data-tour="graph:main">
          <div tabIndex={0} data-testid="canvas" />
        </div>
        <Inspector />
      </>,
    );
    const id = screen.getByLabelText('Id');
    await user.type(id, 'xyz');
    await user.keyboard('{Escape}');
    expect(id).toHaveFocus();
    expect(id).toHaveValue('osc1');
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('canvas')).toHaveFocus();
  });

  it('just leaves the field when the graph editor is not open', async () => {
    const user = userEvent.setup();
    renderWithTheme(<Inspector />);
    await user.click(screen.getByLabelText('Label'));
    await user.keyboard('{Escape}');
    expect(screen.getByLabelText('Label')).not.toHaveFocus();
  });
});

describe('Inspector — Delete hands the keyboard to the canvas (Ctrl+Z works right away)', () => {
  const withCanvas = () =>
    renderWithTheme(
      <>
        <div data-tour="graph:main">
          <div tabIndex={0} role="application" data-testid="canvas" />
        </div>
        <Inspector />
      </>,
    );

  it('the node header Delete', async () => {
    const user = userEvent.setup();
    seed({ graphs: { main: synth() }, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1'] } });
    withCanvas();
    await user.click(screen.getByRole('button', { name: 'Delete node' }));
    expect(docOf('main').nodes.map((n) => n.id)).toEqual(['slider1', 'app']);
    expect(screen.getByTestId('canvas')).toHaveFocus();
  });

  it('the multiple selection Delete (also by keyboard)', async () => {
    const user = userEvent.setup();
    seed({ graphs: { main: synth() }, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1', 'slider1'] } });
    withCanvas();
    screen.getByRole('button', { name: 'Delete 2 nodes' }).focus();
    await user.keyboard('{Enter}');
    expect(docOf('main').nodes.map((n) => n.id)).toEqual(['app']);
    expect(screen.getByTestId('canvas')).toHaveFocus();
  });

  it('when the canvas can’t take the focus (its tab is hidden) the focus stays in the Inspector', async () => {
    const user = userEvent.setup();
    seed({ graphs: { main: synth() }, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1'] } });
    withCanvas();
    // a hidden (display: none) element ignores focus() in a browser
    screen.getByTestId('canvas').focus = () => {};
    await user.click(screen.getByRole('button', { name: 'Delete node' }));
    expect(root()).toHaveFocus();
  });

  it('without an open graph editor the focus stays in the Inspector', async () => {
    const user = userEvent.setup();
    seed({ graphs: { main: synth() }, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1'] } });
    renderWithTheme(<Inspector />);
    await user.click(screen.getByRole('button', { name: 'Delete node' }));
    expect(root()).toHaveFocus();
  });
});

describe('Inspector — undo / redo keys in live fields', () => {
  beforeEach(() => {
    seed({ graphs: { main: synth() }, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1'] } });
  });

  it('Ctrl+Z in the action field undoes the typing burst; Ctrl+Shift+Z / Ctrl+Y redo it', async () => {
    const user = userEvent.setup();
    freezeClock();
    renderWithTheme(<Inspector />);
    const action = screen.getByLabelText('Action');
    await user.click(action);
    await user.type(action, ' wave');
    expect(docOf('main').nodes[1].action).toBe('A saw wave');
    fireEvent.keyDown(action, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(docOf('main').nodes[1].action).toBe('A saw');
    expect(screen.getByLabelText('Action')).toHaveValue('A saw');
    fireEvent.keyDown(action, { key: 'Z', code: 'KeyZ', ctrlKey: true, shiftKey: true });
    expect(docOf('main').nodes[1].action).toBe('A saw wave');
    fireEvent.keyDown(action, { key: 'z', code: 'KeyZ', ctrlKey: true });
    fireEvent.keyDown(action, { key: 'y', code: 'KeyY', ctrlKey: true });
    expect(docOf('main').nodes[1].action).toBe('A saw wave');
  });

  it('undoing a rename from a live field keeps the node in view (the selection follows the id back and forth)', async () => {
    const user = userEvent.setup();
    renderWithTheme(<Inspector />);
    const id = screen.getByLabelText('Id');
    await user.clear(id);
    await user.type(id, 'lead{Enter}');
    expect(useStore.getState().selection.nodes).toEqual(['lead']);
    const label = screen.getByLabelText('Label');
    await user.click(label);
    fireEvent.keyDown(label, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(docOf('main').nodes[1].id).toBe('osc1');
    expect(useStore.getState().selection.nodes).toEqual(['osc1']);
    expect(screen.getByTestId('node-inspector')).toHaveAttribute('data-node', 'osc1');
    expect(screen.getByLabelText('Label')).toHaveFocus();
    fireEvent.keyDown(screen.getByLabelText('Label'), { key: 'y', code: 'KeyY', ctrlKey: true });
    expect(useStore.getState().selection.nodes).toEqual(['lead']);
    expect(screen.getByTestId('node-inspector')).toHaveAttribute('data-node', 'lead');
  });

  it('leaves undo to the browser in draft fields (id)', () => {
    renderWithTheme(<Inspector />);
    const undo = vi.spyOn(useStore.getState(), 'undo');
    const id = screen.getByLabelText('Id');
    fireEvent.keyDown(id, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(undo).not.toHaveBeenCalled();
  });

  it('buttons of the panel undo the graph too (e.g. right after removing a port by keyboard)', async () => {
    const user = userEvent.setup();
    renderWithTheme(<Inspector />);
    const before = docOf('main');
    screen.getByRole('button', { name: 'Add input' }).focus();
    await user.keyboard('{Enter}');
    expect(docOf('main').nodes[1].inputs.map((p) => p.name)).toEqual(['frequency', 'in1']);
    // the focus is in the new port's name (a draft field): leave it for a button
    const show = screen.getByRole('button', { name: 'Show in graph' });
    show.focus();
    fireEvent.keyDown(show, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(docOf('main')).toBe(before);
    fireEvent.keyDown(show, { key: 'y', code: 'KeyY', ctrlKey: true });
    expect(docOf('main').nodes[1].inputs.map((p) => p.name)).toEqual(['frequency', 'in1']);
  });

  it('ignores other modifiers', () => {
    renderWithTheme(<Inspector />);
    act(() => useStore.getState().updateGraph('main', (g) => updateNode(g, 'osc1', { label: 'X' })));
    const after = docOf('main');
    fireEvent.keyDown(screen.getByRole('button', { name: 'Show in graph' }), { key: 'z', code: 'KeyZ' });
    fireEvent.keyDown(screen.getByRole('button', { name: 'Show in graph' }), { key: 'z', code: 'KeyZ', ctrlKey: true, altKey: true });
    expect(docOf('main')).toBe(after);
  });

  it('ignores keys from its portals (the subgraph target menu): no undo, no jump to the canvas', async () => {
    const user = userEvent.setup();
    seed({
      graphs: { main: makeGraph([makeNode('sub', 'subgraph')]), other: makeGraph() },
      activeGraph: 'main',
      selection: { graph: 'main', nodes: ['sub'] },
    });
    renderWithTheme(
      <>
        <div data-tour="graph:main">
          <div tabIndex={0} role="application" data-testid="canvas" />
        </div>
        <Inspector />
      </>,
    );
    act(() => useStore.getState().updateGraph('main', (g) => updateNode(g, 'sub', { label: 'X' })));
    const after = docOf('main');
    await user.click(screen.getByRole('combobox', { name: 'Target graph' }));
    const option = await screen.findByRole('option', { name: 'other' });
    expect(root().contains(option)).toBe(false);
    fireEvent.keyDown(option, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(docOf('main')).toBe(after);
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('canvas')).not.toHaveFocus();
  });
});
