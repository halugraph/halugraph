import { Profiler } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { ReactFlow, ReactFlowProvider } from '@xyflow/react';
import { connect, moveNodes, updateNode, type Diagnostic, type GraphDoc, type NodeTypeDef } from '../../../../shared';
import { nodeTypeColor as sharedNodeTypeColor } from '../../../components/NodeTypeIcon';
import { useStore } from '../../../state/store';
import { workbench } from '../../../state/workbench';
import { createAppTheme } from '../../../theme';
import { createEdgeConverter, createNodeConverter } from '../convert';
import { EDGE_TYPES } from '../edges/HlgEdge';
import { GraphEditorContext, createEditorUiStore } from '../editorContext';
import { TEST_TYPES, docNow, gnode, port, seedStore, typeDef } from '../test-utils';
import { NODE_TYPES } from './index';

function renderGraph(doc: GraphDoc, opts: { graphs?: Record<string, GraphDoc>; mode?: 'dark' | 'light'; types?: Record<string, NodeTypeDef>; onRender?: () => void } = {}) {
  seedStore({ main: doc, ...(opts.graphs ?? {}) }, opts.types);
  const nodes = createNodeConverter()(doc, { graph: 'main', selected: new Set(), measured: new Map(doc.nodes.map((n) => [n.id, { width: 200, height: 120 }])) });
  const edges = createEdgeConverter()(doc, { selected: new Set(), colorOf: () => '#42a5f5' });
  const ui = createEditorUiStore();
  const focusCanvas = vi.fn();
  const utils = render(
    <ThemeProvider theme={createAppTheme(opts.mode ?? 'dark')}>
      <GraphEditorContext.Provider value={{ graph: 'main', ui, focusCanvas }}>
        <ReactFlowProvider>
          <div style={{ width: 800, height: 600 }}>
            <Profiler id="flow" onRender={() => opts.onRender?.()}>
              <ReactFlow nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} edgeTypes={EDGE_TYPES} />
            </Profiler>
          </div>
        </ReactFlowProvider>
      </GraphEditorContext.Provider>
    </ThemeProvider>,
  );
  return { ...utils, ui, focusCanvas, user: userEvent.setup() };
}

/** Let the store's debounced validation run (it would overwrite injected diagnostics). */
async function settleValidation() {
  await act(() => new Promise((r) => setTimeout(r, 160)));
}

const nodeEl = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;

function diag(id: string, patch: Partial<Diagnostic>): Diagnostic {
  return { id, severity: 'error', code: 'x', message: `problem ${id}`, source: 'validator', graph: 'main', node: 'a', ...patch };
}

describe('standard node', () => {
  it('shows id, type, ports on both sides and the action placeholder', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { inputs: [port('min'), port('')], outputs: [port('value')] })] });
    const n = nodeEl('a');
    expect(within(n).getByText('a')).toBeInTheDocument();
    expect(within(n).getByText('ui/slider')).toBeInTheDocument();
    expect(within(n).getByText('min')).toBeInTheDocument();
    expect(within(n).getByText('·')).toBeInTheDocument(); // unnamed port
    expect(within(n).getByText('value')).toBeInTheDocument();
    expect(within(n).getByText('Describe what this node should do…')).toBeInTheDocument();
    expect(n.querySelector('[data-handleid="in:0"]')).toHaveAttribute('aria-label', 'Input min');
    expect(n.querySelector('[data-handleid="in:1"]')).toHaveAttribute('aria-label', 'Input #1 (custom)'); // ui/slider declares min, max
    expect(n.querySelector('[data-handleid="out:0"]')).toHaveAttribute('aria-label', 'Output value');
    expect(n.querySelector('.hlg-node__icon svg')).not.toBeNull();
  });

  it('shows the label as title (id · type below) and the action text', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { label: 'Volume', action: 'Loudness 0–11 ✨' })] });
    const n = nodeEl('a');
    expect(within(n).getByText('Volume')).toBeInTheDocument();
    expect(within(n).getByText('a · ui/slider')).toBeInTheDocument();
    expect(within(n).getByText('Loudness 0–11 ✨')).toBeInTheDocument();
  });

  it('fills handles that have wires', () => {
    let doc: GraphDoc = { description: '', nodes: [gnode('a'), gnode('b')] };
    doc = connect(doc, { node: 'a', index: 0 }, { node: 'b', index: 1 });
    renderGraph(doc);
    expect(nodeEl('a').querySelector('[data-handleid="out:0"]')).toHaveClass('hlg-handle--wired');
    expect(nodeEl('a').querySelector('[data-handleid="out:1"]')).not.toHaveClass('hlg-handle--wired');
    expect(nodeEl('b').querySelector('[data-handleid="in:1"]')).toHaveClass('hlg-handle--wired');
    expect(nodeEl('b').querySelector('.hlg-port--in.hlg-port--wired')).toHaveTextContent('max');
  });

  it('shows the node color from the type definition', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'audio/dac', { inputs: [port('left')], outputs: [] })] });
    expect(nodeEl('a').querySelector<HTMLElement>('.hlg-node')!.style.getPropertyValue('--c')).toBe('#7e57c2');
  });

  it('uses the shared node type icon (definition icon › special type › category › generic)', () => {
    renderGraph(
      {
        description: '',
        nodes: [
          gnode('a', 'ui/slider'),
          gnode('b', 'input/mouse', { inputs: [], outputs: [port('x')] }), // no icon: category icon
          gnode('c', 'output', { inputs: [port('content')], outputs: [] }),
          gnode('d', 'nope/thing'), // unknown type: generic icon
        ],
      },
    );
    const icon = (id: string) => nodeEl(id).querySelector('.hlg-node__icon svg')?.getAttribute('data-testid');
    expect(icon('a')).toBe('TuneIcon');
    expect(icon('b')).toBe('TouchAppIcon');
    expect(icon('c')).toBe('WebIcon');
    expect(icon('d')).toBe('ExtensionIcon');
  });

  it('special nodes keep their icon when their definition file is missing', () => {
    const { output: _o, subgraph: _s, freeform: _f, ...rest } = TEST_TYPES;
    renderGraph(
      { description: '', nodes: [gnode('app', 'output', { inputs: [port('content')], outputs: [] }), gnode('sub', 'subgraph', { inputs: [], outputs: [] }), gnode('ff', 'freeform', { inputs: [], outputs: [] })] },
      { types: rest },
    );
    const icon = (id: string) => nodeEl(id).querySelector('.hlg-node__icon svg')?.getAttribute('data-testid');
    expect(icon('app')).toBe('WebIcon');
    expect(icon('sub')).toBe('AccountTreeIcon');
    expect(icon('ff')).toBe('EditNoteIcon');
  });

  it('matches the Library / Inspector color of the type (shared nodeTypeColor)', () => {
    const types: Record<string, NodeTypeDef> = { ...TEST_TYPES, 'fx/named': typeDef({ color: 'tomato' }), 'math/plain': typeDef({}) };
    renderGraph({ description: '', nodes: [gnode('a', 'fx/named'), gnode('b', 'math/plain'), gnode('c', 'input/mouse', { inputs: [], outputs: [port('x')] })] }, { types });
    const c = (id: string) => nodeEl(id).querySelector<HTMLElement>('.hlg-node')!.style.getPropertyValue('--c');
    expect(c('a')).toBe(sharedNodeTypeColor('fx/named', types['fx/named']));
    expect(c('a')).toBe('tomato');
    expect(c('b')).toBe(sharedNodeTypeColor('math/plain', types['math/plain']));
    expect(c('c')).toBe(sharedNodeTypeColor('input/mouse', types['input/mouse']));
  });

  it('marks unknown types', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'nope/thing')] });
    const n = nodeEl('a');
    expect(n.querySelector('.hlg-node')).toHaveClass('hlg-node--unknown');
    expect(within(n).getByText('nope/thing · unknown type')).toBeInTheDocument();
  });

  it('badges errors / warnings (not infos) with a tooltip listing the messages', async () => {
    const { user } = renderGraph({ description: '', nodes: [gnode('a'), gnode('b'), gnode('c')] });
    await settleValidation();
    act(() =>
      useStore.setState({
        validation: [
          diag('e1', { message: 'Broken wire' }),
          diag('w1', { severity: 'warning', message: 'Odd value' }),
          diag('w2', { severity: 'warning', node: 'b', message: 'Hmm' }),
          diag('i1', { severity: 'info', node: 'c', message: 'No action yet' }),
        ],
      }),
    );
    const a = within(nodeEl('a')).getByTestId('node-problems');
    expect(a).toHaveTextContent('1');
    expect(a).toHaveClass('hlg-badge--error');
    expect(a).toHaveAttribute('aria-label', '1 error, 1 warning');
    expect(within(nodeEl('b')).getByTestId('node-problems')).toHaveClass('hlg-badge--warning');
    expect(within(nodeEl('c')).queryByTestId('node-problems')).toBeNull();
    await user.hover(a);
    expect(await screen.findByText('Broken wire')).toBeInTheDocument();
    expect(screen.getByText('Odd value')).toBeInTheDocument();
  });

  it('includes agent diagnostics from the server', async () => {
    renderGraph({ description: '', nodes: [gnode('a')] });
    await settleValidation();
    act(() => useStore.setState((s) => ({ server: { ...s.server!, diagnostics: [diag('agent-1', { source: 'agent', severity: 'warning' })] } })));
    expect(within(nodeEl('a')).getByTestId('node-problems')).toHaveClass('hlg-badge--warning');
  });

  it('shows port descriptions from the type definition in a tooltip', async () => {
    const { user } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { inputs: [port('min'), port('max')] })] });
    await user.hover(within(nodeEl('a')).getByText('max'));
    expect(await screen.findByText('Upper bound')).toBeInTheDocument();
  });
});

describe('inline action editing', () => {
  it('double-click edits, every keystroke reaches the store, one undo step, Ctrl+Enter commits', async () => {
    const { user, focusCanvas } = renderGraph({ description: '', nodes: [gnode('a')] });
    fireEvent.doubleClick(within(nodeEl('a')).getByText('Describe what this node should do…'));
    const box = screen.getByRole('textbox', { name: 'Action of a' });
    expect(box).toHaveFocus();
    expect(box).toHaveClass('nodrag');
    await user.type(box, 'Hi ✨');
    expect(docNow().nodes[0].action).toBe('Hi ✨');
    expect(useStore.getState().graphs.main.past.length).toBe(1);
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(screen.queryByRole('textbox', { name: 'Action of a' })).toBeNull();
    expect(within(nodeEl('a')).getByText('Hi ✨')).toBeInTheDocument();
    expect(focusCanvas).toHaveBeenCalled();
  });

  it('Esc restores the previous action (undoing the session)', async () => {
    const { user } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { action: 'Old' })] });
    fireEvent.doubleClick(within(nodeEl('a')).getByText('Old'));
    const box = screen.getByRole('textbox', { name: 'Action of a' });
    await user.type(box, ' and new');
    expect(docNow().nodes[0].action).toBe('Old and new');
    await user.keyboard('{Escape}');
    expect(docNow().nodes[0].action).toBe('Old');
    expect(useStore.getState().graphs.main.past.length).toBe(0);
    expect(useStore.getState().graphs.main.future.length).toBe(1);
  });

  it('Esc after an unrelated edit restores with a new edit instead of undoing it', async () => {
    const { user } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { action: 'Old' }), gnode('b')] });
    fireEvent.doubleClick(within(nodeEl('a')).getByText('Old'));
    const box = screen.getByRole('textbox', { name: 'Action of a' });
    await user.type(box, '!');
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'changed elsewhere' })));
    await user.keyboard('{Escape}');
    expect(docNow().nodes[0].action).toBe('Old');
    expect(docNow().description).toBe('changed elsewhere');
  });

  it('blur commits', async () => {
    renderGraph({ description: '', nodes: [gnode('a')] });
    fireEvent.doubleClick(nodeEl('a').querySelector('.hlg-node')!);
    const box = screen.getByRole('textbox', { name: 'Action of a' });
    fireEvent.change(box, { target: { value: 'typed' } });
    fireEvent.blur(box);
    expect(screen.queryByRole('textbox', { name: 'Action of a' })).toBeNull();
    expect(docNow().nodes[0].action).toBe('typed');
  });
});

describe('special nodes', () => {
  it('output: App title, APP chip, gold styling and its own placeholder', () => {
    renderGraph({ description: '', nodes: [gnode('app', 'output', { inputs: [port('content')], outputs: [] })] });
    const n = nodeEl('app');
    expect(n.querySelector('.hlg-node')).toHaveClass('hlg-node--output');
    expect(within(n).getByText('App')).toBeInTheDocument();
    expect(within(n).getByText('APP')).toBeInTheDocument();
    expect(within(n).getByText(/Describe the whole app/)).toBeInTheDocument();
  });

  it('freeform: dashed look + chip', () => {
    renderGraph({ description: '', nodes: [gnode('ff', 'freeform', { inputs: [], outputs: [] })] });
    expect(nodeEl('ff').querySelector('.hlg-node')).toHaveClass('hlg-node--freeform');
    expect(nodeEl('ff').querySelector('.hlg-chip')).toHaveTextContent('freeform');
  });

  describe('subgraph', () => {
    const child: GraphDoc = {
      description: '',
      nodes: [gnode('f', 'graph-input', { inputs: [], outputs: [port('freq')] }), gnode('o', 'graph-output', { inputs: [port('signal')], outputs: [] })],
    };

    it('shows the target with an open button; double-click opens it', async () => {
      const open = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
      const { user } = renderGraph({ description: '', nodes: [gnode('v', 'subgraph', { graph: 'voice', inputs: [port('freq')], outputs: [port('signal')] })] }, { graphs: { voice: child } });
      const n = nodeEl('v');
      expect(within(n).getByText('voice')).toBeInTheDocument();
      expect(n.querySelector('.hlg-subgraph__warning')).toBeNull();
      await user.click(within(n).getByRole('button', { name: 'Open graph voice' }));
      expect(open).toHaveBeenCalledWith('voice');
      open.mockClear();
      fireEvent.doubleClick(n.querySelector('.hlg-node__header')!);
      expect(open).toHaveBeenCalledWith('voice');
      open.mockRestore();
    });

    it('warns about mismatching ports and syncs them', async () => {
      const { user } = renderGraph({ description: '', nodes: [gnode('v', 'subgraph', { graph: 'voice', inputs: [], outputs: [] })] }, { graphs: { voice: child } });
      const n = nodeEl('v');
      expect(within(n).getByText(/Ports differ/)).toBeInTheDocument();
      await user.click(within(n).getByRole('button', { name: /Sync ports/ }));
      expect(docNow().nodes[0].inputs.map((p) => p.name)).toEqual(['freq']);
      expect(within(nodeEl('v')).queryByText(/Ports differ/)).toBeNull();
    });

    it.each([
      [{ graph: 'gone' }, 'Graph not found'],
      [{ graph: undefined }, /No graph chosen/],
      [{ graph: 'main' }, 'A graph cannot call itself'],
    ])('%j → %s', (patch, message) => {
      renderGraph({ description: '', nodes: [gnode('v', 'subgraph', { inputs: [], outputs: [], ...patch })] });
      expect(within(nodeEl('v')).getByText(message)).toBeInTheDocument();
    });
  });

  describe('comment', () => {
    it('renders the note as markdown, no ports', () => {
      renderGraph({ description: '', nodes: [gnode('c', 'comment', { action: 'Hello **world**', inputs: [], outputs: [], size: { width: 300, height: 200 } })] });
      const n = nodeEl('c');
      expect(within(n).getByText('world').tagName).toBe('STRONG');
      expect(n.querySelector('.react-flow__handle')).toBeNull();
      expect(n.style.width).toBe('300px');
    });

    it('placeholder + double-click edit', async () => {
      const { user } = renderGraph({ description: '', nodes: [gnode('c', 'comment', { inputs: [], outputs: [] })] });
      expect(within(nodeEl('c')).getByText('Double-click to write a note…')).toBeInTheDocument();
      fireEvent.doubleClick(nodeEl('c').querySelector('.hlg-comment')!);
      const box = screen.getByRole('textbox', { name: 'Action of c' });
      await user.type(box, 'Remember');
      await user.keyboard('{Control>}{Enter}{/Control}');
      expect(docNow().nodes[0].action).toBe('Remember');
    });
  });

  describe('graph-input / graph-output', () => {
    it('renders pills with the port name and one handle on the outer side', () => {
      renderGraph({
        description: '',
        nodes: [gnode('i', 'graph-input', { inputs: [], outputs: [port('freq')] }), gnode('o', 'graph-output', { inputs: [port('signal')], outputs: [] })],
      });
      const i = nodeEl('i');
      expect(i.querySelector('.hlg-io--input')).not.toBeNull();
      expect(within(i).getByText('freq')).toBeInTheDocument();
      expect(i.querySelectorAll('.react-flow__handle')).toHaveLength(1);
      expect(i.querySelector('[data-handleid="out:0"]')).not.toBeNull();
      const o = nodeEl('o');
      expect(o.querySelector('.hlg-io--output')).not.toBeNull();
      expect(o.querySelector('[data-handleid="in:0"]')).not.toBeNull();
    });

    it('double-click renames the port (Enter commits, Esc cancels)', async () => {
      const { user } = renderGraph({ description: '', nodes: [gnode('i', 'graph-input', { inputs: [], outputs: [port('freq')] })] });
      fireEvent.doubleClick(nodeEl('i').querySelector('.hlg-io')!);
      const input = screen.getByRole('textbox', { name: 'Port name' });
      await user.clear(input);
      await user.type(input, 'pitch{Enter}');
      expect(docNow().nodes[0].outputs[0].name).toBe('pitch');
      fireEvent.doubleClick(nodeEl('i').querySelector('.hlg-io')!);
      await user.type(screen.getByRole('textbox', { name: 'Port name' }), 'zzz{Escape}');
      expect(docNow().nodes[0].outputs[0].name).toBe('pitch');
      expect(screen.queryByRole('textbox', { name: 'Port name' })).toBeNull();
    });

    it('a Save / Compile while renaming the port commits the typed name first (store flush)', async () => {
      const { user } = renderGraph({ description: '', nodes: [gnode('i', 'graph-input', { inputs: [], outputs: [port('freq')] })] });
      fireEvent.doubleClick(nodeEl('i').querySelector('.hlg-io')!);
      const input = screen.getByRole('textbox', { name: 'Port name' });
      await user.clear(input);
      await user.type(input, 'pitch');
      act(() => useStore.getState().flushPendingEdits());
      expect(docNow().nodes[0].outputs[0].name).toBe('pitch');
    });

    it('falls back to the standard look for hand-edited nodes with extra ports', () => {
      renderGraph({ description: '', nodes: [gnode('i', 'graph-input', { inputs: [port('x')], outputs: [port('a'), port('b')] })] });
      expect(nodeEl('i').querySelector('.hlg-io')).toBeNull();
      expect(nodeEl('i').querySelector('.hlg-node')).not.toBeNull();
    });
  });

  it('renders in the light theme too', () => {
    renderGraph({ description: '', nodes: [gnode('a'), gnode('c', 'comment', { inputs: [], outputs: [] })] }, { mode: 'light' });
    expect(nodeEl('a')).toBeInTheDocument();
  });

  it('renders nothing for a node that disappeared from the store', () => {
    renderGraph({ description: '', nodes: [gnode('a')] });
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: [] })));
    expect(nodeEl('a')?.querySelector('.hlg-node') ?? null).toBeNull();
  });

  it('does not re-render a node whose position alone changed (a drag frame), but does for real changes', async () => {
    let renders = 0;
    const doc: GraphDoc = {
      description: '',
      nodes: [gnode('a', 'ui/slider', { action: 'x' }), gnode('c', 'comment', { inputs: [], outputs: [] }), gnode('i', 'graph-input', { inputs: [], outputs: [port('pitch')] })],
    };
    renderGraph(doc, { onRender: () => renders++ });
    await settleValidation();
    renders = 0;
    // 200 selected nodes dragged = 200 of these per frame: the node bodies must not render again
    act(() => useStore.getState().updateGraph('main', (g) => moveNodes(g, { a: { x: 50, y: 60 }, c: { x: 1, y: 2 }, i: { x: 3, y: 4 } }), { coalesce: 'move' }));
    await settleValidation();
    expect(renders).toBe(0);
    act(() => useStore.getState().updateGraph('main', (g) => updateNode(g, 'a', { action: 'changed' })));
    expect(renders).toBeGreaterThan(0);
    expect(within(nodeEl('a')).getByText('changed')).toBeInTheDocument();
  });
});

describe('custom ports: the + handles and the inline port editor (spec §7.3)', () => {
  const plus = (id: string, side: 'in' | 'out') => nodeEl(id).querySelector<HTMLElement>(`[data-handleid="${side}:+"]`);
  const nameField = () => screen.getByRole('textbox', { name: 'Port name' });
  const descField = () => screen.getByRole('textbox', { name: 'Port description' });

  it('every node except comment / graph-input / graph-output has a + on each side, after its last port', () => {
    renderGraph({
      description: '',
      nodes: [
        gnode('a', 'ui/slider', { inputs: [port('min'), port('max')], outputs: [port('value')] }),
        gnode('app', 'output', { inputs: [port('content')], outputs: [] }),
        gnode('note', 'comment', { inputs: [], outputs: [] }),
        gnode('gi', 'graph-input', { inputs: [], outputs: [port('in')] }),
        gnode('go', 'graph-output', { inputs: [port('out')], outputs: [] }),
      ],
    });
    expect(plus('a', 'in')).toHaveAttribute('aria-label', 'Add input to a');
    expect(plus('a', 'out')).toHaveAttribute('aria-label', 'Add output to a');
    expect(plus('app', 'in')).not.toBeNull();
    for (const id of ['note', 'gi', 'go']) expect(nodeEl(id).querySelector('.hlg-plus'), id).toBeNull();
    // the input + sits in the row after `max`; the output + in the row after `value` (next to `max`)
    const rows = nodeEl('a').querySelectorAll('.hlg-port-row');
    expect(rows).toHaveLength(3);
    expect(rows[1].querySelector('[data-handleid="out:+"]')).not.toBeNull();
    expect(rows[2].querySelector('[data-handleid="in:+"]')).not.toBeNull();
    expect(rows[2]).toHaveClass('hlg-port-row--plus');
  });

  it('custom ports get a dashed ring (hlg-handle--custom); defined ports do not', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { inputs: [port('min'), port('wobble')], outputs: [port('value')] })] });
    expect(nodeEl('a').querySelector('[data-handleid="in:0"]')).not.toHaveClass('hlg-handle--custom');
    expect(nodeEl('a').querySelector('[data-handleid="in:1"]')).toHaveClass('hlg-handle--custom');
    expect(nodeEl('a').querySelector('[data-handleid="in:1"]')).toHaveAttribute('aria-label', 'Input wobble (custom)');
  });

  it('click + → in1 added (name selected), type name + description, Enter → ONE undo step', async () => {
    const { user } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { inputs: [port('min')], outputs: [] })] });
    fireEvent.click(plus('a', 'in')!);
    expect(docNow().nodes[0].inputs[1]).toEqual({ name: 'in1', connection: [] });
    expect(useStore.getState().selection.nodes).toEqual(['a']);
    await act(async () => {});
    expect(nameField()).toHaveFocus();
    expect(nameField()).toHaveValue('in1');
    await user.keyboard('wobble');
    await user.click(descField());
    await user.keyboard('How much it shakes{Enter}');
    expect(docNow().nodes[0].inputs[1]).toEqual({ name: 'wobble', connection: [], description: 'How much it shakes' });
    expect(screen.queryByRole('textbox', { name: 'Port name' })).toBeNull();
    expect(useStore.getState().graphs.main.past).toHaveLength(1);
    useStore.getState().undo('main');
    expect(docNow().nodes[0].inputs).toHaveLength(1);
  });

  it('Esc on the just-added port removes it again (no undo step left)', async () => {
    const { user, focusCanvas } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { inputs: [], outputs: [port('value')] })] });
    fireEvent.click(plus('a', 'out')!);
    await act(async () => {});
    expect(docNow().nodes[0].outputs.map((p) => p.name)).toEqual(['value', 'out1']);
    await user.keyboard('{Escape}');
    expect(docNow().nodes[0].outputs.map((p) => p.name)).toEqual(['value']);
    expect(useStore.getState().graphs.main.past).toHaveLength(0);
    expect(focusCanvas).toHaveBeenCalled();
  });

  it('a double-click on + adds ONE port and keeps its editor open (review: the 2nd press used to blur and close it)', async () => {
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { inputs: [port('min')], outputs: [] })] });
    fireEvent.click(plus('a', 'in')!);
    await act(async () => {});
    expect(nameField()).toHaveFocus();
    // the 2nd press of the double-click lands where + was: now the new port's handle
    const newHandle = nodeEl('a').querySelector<HTMLElement>('[data-handleid="in:1"]')!;
    expect(fireEvent.mouseDown(newHandle, { detail: 2 })).toBe(false); // default (moving the focus) prevented
    expect(nameField()).toHaveFocus();
    // a single press elsewhere still leaves the card as usual; inside the card a double-click selects text
    expect(fireEvent.mouseDown(nameField(), { detail: 2 })).toBe(true);
    expect(fireEvent.mouseDown(newHandle, { detail: 1 })).toBe(true);
    expect(docNow().nodes[0].inputs.map((p) => p.name)).toEqual(['min', 'in1']);
  });

  it('a name another port has is refused (Enter keeps the editor open); blur confirms the description only', async () => {
    const { user } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { inputs: [port('min')], outputs: [] })] });
    fireEvent.click(plus('a', 'in')!);
    await act(async () => {});
    await user.keyboard('min{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent('already called “min”');
    expect(nameField()).toHaveAttribute('aria-invalid', 'true');
    await user.click(descField());
    await user.keyboard('note');
    act(() => (document.activeElement as HTMLElement).blur());
    expect(docNow().nodes[0].inputs[1]).toEqual({ name: 'in1', connection: [], description: 'note' });
    expect(useStore.getState().graphs.main.past).toHaveLength(1);
  });

  it('double-click on a custom port’s label edits it (Esc keeps it); defined labels keep editing the action', async () => {
    const { user, ui } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { inputs: [port('min'), port('wobble')], outputs: [] })] });
    fireEvent.doubleClick(within(nodeEl('a')).getByText('wobble'));
    expect(ui.getState().portEditor).toMatchObject({ node: 'a', side: 'input', index: 1, fresh: false });
    await user.keyboard('{Escape}');
    expect(docNow().nodes[0].inputs.map((p) => p.name)).toEqual(['min', 'wobble']);
    expect(ui.getState().portEditor).toBeNull();
    fireEvent.doubleClick(within(nodeEl('a')).getByText('min'));
    expect(ui.getState().portEditor).toBeNull();
    expect(ui.getState().editing).toBe('a');
  });

  it('editing an existing custom port is its own undo step; renames follow wires', async () => {
    let doc: GraphDoc = { description: '', nodes: [gnode('a', 'ui/slider', { inputs: [port('min'), port('wobble')], outputs: [] }), gnode('b')] };
    doc = connect(doc, { node: 'b', index: 0 }, { node: 'a', index: 1 });
    const { user, ui } = renderGraph(doc);
    act(() => ui.setState({ portEditor: { node: 'a', side: 'input', index: 1, fresh: false } }));
    await user.clear(nameField());
    await user.keyboard('shake{Enter}');
    expect(docNow().nodes[1].outputs[0].connection).toEqual(['a.shake']);
    expect(useStore.getState().graphs.main.past).toHaveLength(1);
  });

  it('the + of a subgraph node also adds a graph-input to the called graph (one undo step)', async () => {
    const child: GraphDoc = { description: '', nodes: [gnode('gi', 'graph-input', { inputs: [], outputs: [port('freq')] })] };
    const { user } = renderGraph({ description: '', nodes: [gnode('v', 'subgraph', { graph: 'voice', inputs: [port('freq')], outputs: [] })] }, { graphs: { voice: child } });
    fireEvent.click(plus('v', 'in')!);
    await act(async () => {});
    await user.keyboard('gate{Enter}');
    expect(docNow().nodes[0].inputs.map((p) => p.name)).toEqual(['freq', 'gate']);
    expect(docNow('voice').nodes[1]).toMatchObject({ type: 'graph-input', outputs: [{ name: 'gate' }] });
    expect(nodeEl('v').querySelector('.hlg-subgraph__warning')).toBeNull(); // still in sync
    useStore.getState().undo('main');
    expect(docNow('voice').nodes).toHaveLength(1);
  });

  it('double-clicking the label of the port a drop just created edits it, even when it is defined (a subgraph’s mirrored port)', () => {
    const child: GraphDoc = { description: '', nodes: [gnode('gi', 'graph-input', { inputs: [], outputs: [port('freq')] })] };
    const { ui } = renderGraph({ description: '', nodes: [gnode('v', 'subgraph', { graph: 'voice', inputs: [port('freq')], outputs: [] })] }, { graphs: { voice: child } });
    expect(nodeEl('v').querySelector('[data-handleid="in:0"]')).not.toHaveClass('hlg-handle--custom');
    act(() => ui.setState({ freshPort: { node: 'v', side: 'input', index: 0 } }));
    fireEvent.doubleClick(within(nodeEl('v')).getByText('freq'));
    expect(ui.getState().portEditor).toMatchObject({ node: 'v', side: 'input', index: 0, fresh: false });
  });

  it('a port created by a drop pulses (hlg-port--fresh)', () => {
    const { ui } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { inputs: [port('min'), port('x')], outputs: [] })] });
    act(() => ui.setState({ freshPort: { node: 'a', side: 'input', index: 1 } }));
    expect(nodeEl('a').querySelector('[data-handleid="in:1"]')!.closest('.hlg-port')).toHaveClass('hlg-port--fresh');
  });
});
