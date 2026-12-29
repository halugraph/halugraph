import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { connect, renameNode, type GraphDoc } from '../../../shared';
import { getCommand, registerCommand } from '../../commands/registry';
import { emitUiEvent, onUiEvent, requestAddNode } from '../../state/events';
import { useStore } from '../../state/store';
import { useUi } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { createAppTheme } from '../../theme';
import { useEntered } from './graphPath';
import { getInternalClipboard, setInternalClipboard } from './clipboard';
import { resetGraphEditorsForTests } from './commands';
import { GraphEditor } from './GraphEditor';
import { useGraphPrefs } from './prefs';
import { docNow, gnode, port, resetStore, seedStore } from './test-utils';
import { makeCompile, makeServerState } from '../../test/fixtures';

function base(): GraphDoc {
  let g: GraphDoc = {
    description: 'demo',
    nodes: [
      gnode('s1', 'ui/slider', { position: { x: 0, y: 0 } }),
      gnode('s2', 'ui/slider', { position: { x: 0, y: 200 } }),
      gnode('app', 'output', { inputs: [port('content'), port('title')], outputs: [], position: { x: 400, y: 0 } }),
    ],
  };
  g = connect(g, { node: 's1', index: 1 }, { node: 'app', index: 0 });
  return g;
}

function renderEditor(name = 'main', mode: 'dark' | 'light' = 'dark') {
  const user = userEvent.setup();
  const utils = render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <div style={{ width: 1000, height: 700 }}>
        <GraphEditor name={name} />
      </div>
    </ThemeProvider>,
  );
  return { ...utils, user };
}

const canvas = () => screen.getByTestId('graph-canvas');
const sel = () => useStore.getState().selection;
const nodeEl = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);

async function ready() {
  // xyflow's onInit runs after mount; the canvas then consumes pending requests
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
}

beforeEach(() => {
  resetGraphEditorsForTests();
  seedStore({ main: base(), other: { description: '', nodes: [] } });
  useStore.getState().setActiveGraph('main');
});

afterEach(() => resetGraphEditorsForTests());

describe('GraphEditor states', () => {
  it('keeps the data-tour root and shows a spinner while loading', () => {
    resetStore();
    const { container } = renderEditor('synth/voice');
    expect(container.querySelector('[data-tour="graph:synth/voice"]')).not.toBeNull();
    expect(screen.getByRole('progressbar', { name: 'Loading graph' })).toBeInTheDocument();
  });

  it('shows a not-found state with a Close button', async () => {
    const close = vi.spyOn(workbench, 'closeEditor').mockImplementation(() => {});
    const { user, container } = renderEditor('gone/away');
    expect(container.querySelector('[data-tour="graph:gone/away"]')).not.toBeNull();
    expect(screen.getByText('Graph not found')).toBeInTheDocument();
    expect(screen.getByText('gone/away')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(close).toHaveBeenCalledWith('graph', 'gone/away');
    close.mockRestore();
  });

  it('switches to not-found when the graph is deleted meanwhile', () => {
    renderEditor();
    expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
    act(() => useStore.getState().deleteGraph('main'));
    expect(screen.getByText('Graph not found')).toBeInTheDocument();
  });

  it('a graph whose file was deleted outside halugraph shows not-found, then its canvas again when the file comes back', () => {
    renderEditor();
    const doc = useStore.getState().graphs.main;
    act(() => useStore.setState((s) => ({ graphs: Object.fromEntries(Object.entries(s.graphs).filter(([n]) => n !== 'main')) })));
    expect(screen.getByText('Graph not found')).toBeInTheDocument();
    expect(screen.getByText(/If its file comes back, it shows here again\./)).toBeInTheDocument();
    act(() => useStore.setState((s) => ({ graphs: { ...s.graphs, main: doc } })));
    expect(screen.queryByText('Graph not found')).toBeNull();
    expect(nodeEl('app')).not.toBeNull();
  });

  it('renders the toolbar and the nodes', () => {
    renderEditor();
    expect(screen.getByRole('toolbar', { name: 'Graph main' })).toBeInTheDocument();
    expect(nodeEl('s1')).not.toBeNull();
    expect(nodeEl('app')).not.toBeNull();
    expect(screen.getByRole('application', { name: /Graph canvas main/ })).toBeInTheDocument();
  });

  it('keeps the hooks other panels rely on: focusable application root, xyflow data-id on nodes', () => {
    const { container } = renderEditor();
    // the Inspector's Esc returns focus to this element; the tutorial spotlights [data-tour] [data-id]
    const root = container.querySelector('[data-tour="graph:main"] [role="application"]');
    expect(root).toBe(canvas());
    expect(root).toHaveAttribute('tabindex', '0');
    expect(container.querySelector('[data-tour="graph:main"] [data-id="s1"]')).toBe(nodeEl('s1'));
  });

  it('renders in the light theme', () => {
    renderEditor('main', 'light');
    expect(nodeEl('s1')).not.toBeNull();
  });

  it('shows an empty-graph hint (and no empty mini map)', () => {
    renderEditor('other');
    expect(screen.getByText('An empty graph')).toBeInTheDocument();
    expect(document.querySelector('.react-flow__minimap')).toBeNull();
    act(() => useStore.getState().updateGraph('other', (g) => ({ ...g, nodes: [gnode('x')] })));
    expect(screen.queryByText('An empty graph')).toBeNull();
    expect(document.querySelector('.react-flow__minimap')).not.toBeNull();
  });
});

describe('conflict banner', () => {
  it('offers Reload / Keep mine', async () => {
    const resolve = vi.fn(async () => {});
    useStore.setState({ resolveConflict: resolve });
    const { user } = renderEditor();
    expect(screen.queryByText(/changed on disk/)).toBeNull();
    act(() => useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, conflict: true } } })));
    expect(screen.getByText(/changed on disk while you have unsaved edits/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    expect(resolve).toHaveBeenCalledWith('graph', 'main', 'reload');
    await user.click(screen.getByRole('button', { name: 'Keep mine' }));
    expect(resolve).toHaveBeenCalledWith('graph', 'main', 'keep');
  });

  it('reports a failing reload', async () => {
    useStore.setState({ resolveConflict: vi.fn(async () => Promise.reject(new Error('offline'))) });
    const { user } = renderEditor();
    act(() => useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, conflict: true, onDisk: false } } })));
    expect(screen.getByText(/deleted on disk/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Discard mine' }));
    await waitFor(() => expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', message: 'offline' }));
  });
});

describe('toolbar', () => {
  it('undo / redo buttons follow the history', async () => {
    const { user } = renderEditor();
    const bar = screen.getByRole('toolbar', { name: 'Graph main' });
    const undo = within(bar).getByRole('button', { name: 'Undo' });
    const redo = within(bar).getByRole('button', { name: 'Redo' });
    expect(undo).toBeDisabled();
    expect(redo).toBeDisabled();
    expect(within(bar).getByTestId('graph-dirty')).toHaveAttribute('data-dirty', 'false');
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'x' })));
    expect(undo).toBeEnabled();
    expect(within(bar).getByTestId('graph-dirty')).toHaveAttribute('data-dirty', 'true');
    await user.click(undo);
    expect(docNow().description).toBe('demo');
    expect(redo).toBeEnabled();
    await user.click(redo);
    expect(docNow().description).toBe('x');
  });

  it('"Compile this graph" needs an output node and compiles THIS graph (active graph untouched, not via run.compileActive)', async () => {
    const run = vi.fn();
    registerCommand({ id: 'run.compileActive', title: 'Compile active graph', category: 'Run', run });
    const compile = vi.fn(async () => makeCompile('c1', { graph: 'main' }));
    useStore.setState({ compile, server: makeServerState({ agent: { connected: true, waiting: true } }) });
    useStore.getState().setActiveGraph('other');
    const { user } = renderEditor();
    const button = screen.getByTestId('compile-graph');
    expect(button).toBeEnabled();
    await user.click(button);
    await waitFor(() => expect(compile).toHaveBeenCalledWith('main'));
    expect(run).not.toHaveBeenCalled();
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.filter((n) => n.type !== 'output') })));
    expect(screen.getByTestId('compile-graph')).toBeDisabled();
  });

  it('snap and minimap toggles are persisted preferences', async () => {
    const { user } = renderEditor();
    const bar = screen.getByRole('toolbar', { name: 'Graph main' });
    const snap = within(bar).getByRole('button', { name: 'Snap to grid' });
    const minimap = within(bar).getByRole('button', { name: 'MiniMap' });
    expect(snap).toHaveAttribute('aria-pressed', 'false');
    expect(minimap).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelector('.react-flow__minimap')).not.toBeNull();
    await user.click(snap);
    await user.click(minimap);
    expect(useGraphPrefs.getState()).toMatchObject({ snap: true, minimap: false });
    expect(localStorage.getItem('halugraph.graph.snap')).toBe('1');
    expect(document.querySelector('.react-flow__minimap')).toBeNull();
  });

  it('a mouse click on a canvas tool hands the keyboard back to the canvas (keyboard activation keeps focus)', async () => {
    const { user } = renderEditor();
    await ready();
    const bar = screen.getByRole('toolbar', { name: 'Graph main' });
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s2'], edges: [] }));
    for (const name of ['Fit view', 'Tidy up', 'Snap to grid', 'MiniMap']) {
      act(() => within(bar).getByRole('button', { name }).focus());
      await user.click(within(bar).getByRole('button', { name }));
      await waitFor(() => expect(canvas()).toHaveFocus());
    }
    // …so Delete right after a click on "Fit view" deletes the selected node
    await user.keyboard('{Delete}');
    expect(docNow().nodes.map((n) => n.id)).not.toContain('s2');
    await user.click(within(bar).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(canvas()).toHaveFocus());
    expect(docNow().nodes.map((n) => n.id)).toContain('s2');
    // keyboard users stay on the toolbar
    const fit = within(bar).getByRole('button', { name: 'Fit view' });
    act(() => fit.focus());
    await user.keyboard('{Enter}');
    await new Promise((r) => setTimeout(r, 30));
    expect(fit).toHaveFocus();
  });

  it('toggles the YAML source view', async () => {
    const { user } = renderEditor();
    const toggle = screen.getByRole('button', { name: 'Source (YAML)' });
    await user.click(toggle);
    expect(screen.getByTestId('graph-source')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Add node' })).toBeDisabled();
    await user.click(toggle);
    expect(screen.queryByTestId('graph-source')).toBeNull();
  });

  it('Add node opens quick-add; picking creates a node', async () => {
    const { user } = renderEditor();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Add node' }));
    const input = await screen.findByRole('combobox', { name: 'Add node' });
    await user.type(input, 'audio/dac{Enter}');
    await waitFor(() => expect(docNow().nodes.some((n) => n.id === 'dac1')).toBe(true));
    expect(sel()).toMatchObject({ graph: 'main', nodes: ['dac1'] });
  });
});

describe('canvas keyboard', () => {
  async function focused() {
    const r = renderEditor();
    await ready();
    act(() => canvas().focus());
    return r;
  }

  it('Delete removes the selection; Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y undo and redo', async () => {
    const { user } = await focused();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s2'], edges: [] }));
    await user.keyboard('{Delete}');
    expect(docNow().nodes.map((n) => n.id)).toEqual(['s1', 'app']);
    await user.keyboard('{Control>}z{/Control}');
    expect(docNow().nodes.map((n) => n.id)).toEqual(['s1', 's2', 'app']);
    await user.keyboard('{Control>}{Shift>}z{/Shift}{/Control}');
    expect(docNow().nodes.map((n) => n.id)).toEqual(['s1', 'app']);
    await user.keyboard('{Control>}z{/Control}{Control>}y{/Control}');
    expect(docNow().nodes.map((n) => n.id)).toEqual(['s1', 'app']);
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: [], edges: ['s1.1->app.0'] }));
    await user.keyboard('{Backspace}');
    expect(docNow().nodes.find((n) => n.id === 'app')!.inputs[0].connection).toEqual([]);
  });

  it('undo / redo of a node rename keep the renamed node selected (and its wires)', async () => {
    const { user } = await focused();
    // rename like the Inspector does: one graph edit, then the selection follows
    act(() => {
      useStore.getState().updateGraph('main', (g) => renameNode(g, 's1', 'knob'));
      useStore.getState().setSelection({ graph: 'main', nodes: ['knob'], edges: ['knob.1->app.0'] });
    });
    await user.keyboard('{Control>}z{/Control}');
    expect(docNow().nodes.map((n) => n.id)).toEqual(['s1', 's2', 'app']);
    expect(sel()).toMatchObject({ graph: 'main', nodes: ['s1'], edges: ['s1.1->app.0'] });
    expect(nodeEl('s1')).toHaveClass('selected');
    await user.keyboard('{Control>}{Shift>}z{/Shift}{/Control}');
    expect(sel()).toMatchObject({ nodes: ['knob'], edges: ['knob.1->app.0'] });
    // an undo from outside the canvas (menu, toolbar, Inspector) is followed too
    act(() => useStore.getState().undo('main'));
    expect(sel().nodes).toEqual(['s1']);
  });

  it('drops selected ids whose node disappeared (undo of an add, agent edits)', async () => {
    await focused();
    act(() => {
      useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: [...g.nodes, gnode('fresh', 'ui/slider', { position: { x: 900, y: 900 } })] }));
      useStore.getState().setSelection({ graph: 'main', nodes: ['s2', 'fresh'], edges: [] });
    });
    act(() => useStore.getState().undo('main'));
    expect(sel().nodes).toEqual(['s2']);
  });

  it('leaves the selection of another graph alone', async () => {
    await focused();
    act(() => useStore.getState().setSelection({ graph: 'other', nodes: ['ghost'], edges: [] }));
    act(() => useStore.getState().updateGraph('main', (g) => renameNode(g, 's2', 's2b')));
    expect(sel()).toMatchObject({ graph: 'other', nodes: ['ghost'] });
  });

  it('Ctrl+A selects all, Escape clears, arrows nudge (Shift = 50)', async () => {
    const { user } = await focused();
    await user.keyboard('{Control>}a{/Control}');
    expect(sel().nodes).toEqual(['s1', 's2', 'app']);
    expect(sel().edges).toEqual(['s1.1->app.0']);
    await user.keyboard('{Escape}');
    expect(sel().nodes).toEqual([]);
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
    await user.keyboard('{ArrowRight}{ArrowDown}{Shift>}{ArrowLeft}{/Shift}');
    expect(docNow().nodes[0].position).toEqual({ x: -40, y: 10 });
  });

  it('Alt+arrows walk from node to node; the selection is announced', async () => {
    const { user } = await focused();
    await user.keyboard('{Alt>}{ArrowRight}{/Alt}');
    expect(sel().nodes).toHaveLength(1); // something is picked from the view center
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(sel().nodes).toEqual(['s2']);
    expect(screen.getByTestId('canvas-announcer')).toHaveTextContent('s2 selected');
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}{Alt>}{ArrowRight}{/Alt}');
    expect(sel().nodes).toEqual(['app']);
    await user.keyboard('{Alt>}{ArrowRight}{/Alt}');
    expect(sel().nodes).toEqual(['app']); // nothing further right
    await user.keyboard('{Control>}a{/Control}');
    expect(screen.getByTestId('canvas-announcer')).toHaveTextContent('3 nodes and 1 wire selected');
  });

  it('arrows pan the view when nothing is selected', async () => {
    const { user } = await focused();
    const before = document.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform;
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(document.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform).not.toBe(before));
    expect(docNow().nodes[0].position).toEqual({ x: 0, y: 0 });
  });

  it('Ctrl+D duplicates; Ctrl+C / Ctrl+V use the clipboard (internal fallback)', async () => {
    const { user } = await focused();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
    await user.keyboard('{Control>}d{/Control}');
    expect(docNow().nodes.map((n) => n.id)).toContain('s3');
    expect(sel().nodes).toEqual(['s3']);
    await user.keyboard('{Control>}c{/Control}');
    expect(getInternalClipboard()?.nodes.map((n) => n.id)).toEqual(['s3']);
    await user.keyboard('{Control>}v{/Control}');
    await waitFor(() => expect(docNow().nodes.map((n) => n.id)).toContain('s4'));
  });

  it('Ctrl+X cuts (copy + delete)', async () => {
    const { user } = await focused();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s2'], edges: [] }));
    await user.keyboard('{Control>}x{/Control}');
    expect(getInternalClipboard()?.nodes.map((n) => n.id)).toEqual(['s2']);
    await waitFor(() => expect(docNow().nodes.map((n) => n.id)).toEqual(['s1', 'app']));
  });

  it('paste / copy / cut ClipboardEvents carry YAML text', async () => {
    await focused();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
    const data = new Map<string, string>();
    const copy = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(copy, 'clipboardData', { value: { setData: (t: string, v: string) => data.set(t, v), getData: (t: string) => data.get(t) ?? '' } });
    act(() => void document.dispatchEvent(copy));
    expect(copy.defaultPrevented).toBe(true);
    expect(data.get('text/plain')).toContain('halugraphClipboard: 1');
    setInternalClipboard(null);
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => data.get('text/plain') } });
    act(() => void document.dispatchEvent(paste));
    expect(docNow().nodes.map((n) => n.id)).toContain('s3');
    // non-graph text: a friendly note, nothing pasted
    const junk = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(junk, 'clipboardData', { value: { getData: () => 'hello' } });
    act(() => void document.dispatchEvent(junk));
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/does not contain halugraph nodes/);
    const cut = new Event('cut', { bubbles: true, cancelable: true });
    Object.defineProperty(cut, 'clipboardData', { value: { setData: () => {} } });
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s3'], edges: [] }));
    act(() => void document.dispatchEvent(cut));
    expect(docNow().nodes.map((n) => n.id)).not.toContain('s3');
  });

  it('ignores clipboard events when the canvas is not focused', async () => {
    await focused();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
    act(() => (document.activeElement as HTMLElement).blur());
    const cut = new Event('cut', { bubbles: true, cancelable: true });
    Object.defineProperty(cut, 'clipboardData', { value: { setData: () => {} } });
    act(() => void document.dispatchEvent(cut));
    expect(cut.defaultPrevented).toBe(false);
    expect(docNow().nodes.map((n) => n.id)).toContain('s1');
  });

  it('F2 / Enter ask the Inspector to focus the id / action field', async () => {
    const show = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    const seen: string[] = [];
    const off = onUiEvent('focusInspector', (e) => seen.push(e.field));
    const { user } = await focused();
    await user.keyboard('{F2}');
    expect(seen).toEqual([]); // nothing selected
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
    await user.keyboard('{F2}');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(seen).toEqual(['id', 'action']));
    expect(show).toHaveBeenCalledWith('inspector');
    off();
    show.mockRestore();
  });

  it('Space and Tab open quick-add; keys typed into it do not act on the canvas', async () => {
    const { user } = await focused();
    await user.keyboard(' ');
    const input = await screen.findByRole('combobox', { name: 'Add node' });
    await user.type(input, '{Delete}a');
    expect(docNow().nodes).toHaveLength(3);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Add node' })).toBeNull());
    act(() => canvas().focus());
    await user.keyboard('{Tab}');
    expect(await screen.findByRole('combobox', { name: 'Add node' })).toBeInTheDocument();
  });

  it('Ctrl+G asks for a graph name and extracts', async () => {
    const open = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    const { user } = await focused();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1', 's2'], edges: [] }));
    await user.keyboard('{Control>}g{/Control}');
    await waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
    act(() => useUi.getState().resolveLocalDialog(useUi.getState().localDialogs[0].id, { action: 'Extract', text: 'parts' }));
    await waitFor(() => expect(useStore.getState().graphs.parts).toBeDefined());
    expect(docNow().nodes.some((n) => n.type === 'subgraph' && n.graph === 'parts')).toBe(true);
    expect(open).toHaveBeenCalledWith('parts');
    open.mockRestore();
  });

  it('does not steal keys from text inputs inside the canvas', async () => {
    const { user } = await focused();
    fireEvent.doubleClick(nodeEl('s1')!.querySelector('.hlg-node__action')!);
    const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Action of s1"]')!;
    expect(box).toHaveFocus();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s2'], edges: [] }));
    await user.type(box, 'x{Backspace}{Delete} ');
    expect(docNow().nodes.map((n) => n.id)).toContain('s2');
  });
});

describe('requests from other panels', () => {
  it('creates nodes requested before and after mount (viewport center, selected)', async () => {
    requestAddNode({ graph: 'main', type: 'ui/button' });
    renderEditor();
    await ready();
    await waitFor(() => expect(docNow().nodes.some((n) => n.id === 'button1')).toBe(true));
    expect(sel().nodes).toEqual(['button1']);
    act(() => requestAddNode({ graph: 'main', type: 'audio/dac', position: { x: 777, y: 555 } }));
    const dac = docNow().nodes.find((n) => n.id === 'dac1')!;
    expect(dac.position).toEqual({ x: 777, y: 555 });
    // requests for other graphs are left alone
    act(() => requestAddNode({ graph: 'other', type: 'audio/dac' }));
    expect(useStore.getState().graphs.other.doc.nodes).toHaveLength(0);
  });

  it('asks for the graph when a subgraph node is requested', async () => {
    renderEditor();
    await ready();
    act(() => requestAddNode({ graph: 'main', type: 'subgraph' }));
    expect(await screen.findByRole('combobox', { name: 'Pick the graph to call' })).toBeInTheDocument();
  });

  it('reveals a node: selects it and pulses', async () => {
    renderEditor();
    await ready();
    act(() => workbench.revealNode('main', 's2'));
    await waitFor(() => expect(nodeEl('s2')!.querySelector('.hlg-pulse')).not.toBeNull());
    expect(sel()).toMatchObject({ graph: 'main', nodes: ['s2'] });
  });

  it('creates a node for a Library drop at the drop point', async () => {
    renderEditor();
    await ready();
    const dataTransfer = {
      types: ['application/x-halugraph-node-type'],
      getData: (t: string) => (t === 'application/x-halugraph-node-type' ? 'ui/button' : ''),
      dropEffect: 'none',
    };
    const over = fireEvent.dragOver(canvas(), { dataTransfer });
    expect(over).toBe(false); // default prevented → drop allowed
    expect(screen.getByText('Drop to add it here')).toBeInTheDocument();
    fireEvent.dragLeave(canvas(), { dataTransfer, relatedTarget: document.body });
    expect(screen.queryByText('Drop to add it here')).toBeNull();
    fireEvent.dragOver(canvas(), { dataTransfer });
    fireEvent.drop(canvas(), { dataTransfer, clientX: 300, clientY: 200 });
    expect(screen.queryByText('Drop to add it here')).toBeNull();
    const node = docNow().nodes.find((n) => n.id === 'button1')!;
    expect(node).toBeDefined();
    expect(sel().nodes).toEqual(['button1']);
  });

  it('hides the drop hint when the drag ends elsewhere (cancelled with Esc, dropped outside)', async () => {
    renderEditor();
    await ready();
    const dataTransfer = { types: ['application/x-halugraph-node-type'], getData: () => 'ui/button', dropEffect: 'none' };
    fireEvent.dragOver(canvas(), { dataTransfer });
    expect(canvas()).toHaveAttribute('data-drop-target', 'true');
    act(() => void window.dispatchEvent(new Event('dragend')));
    expect(screen.queryByText('Drop to add it here')).toBeNull();
    expect(canvas()).not.toHaveAttribute('data-drop-target');
    fireEvent.dragOver(canvas(), { dataTransfer });
    act(() => void window.dispatchEvent(new Event('drop')));
    expect(screen.queryByText('Drop to add it here')).toBeNull();
    // moving between children of the canvas keeps it
    // (jsdom has no DragEvent, so fireEvent would drop relatedTarget: build the event by hand)
    fireEvent.dragOver(canvas(), { dataTransfer });
    const leave = (to: Element | null) => {
      const ev = new MouseEvent('dragleave', { bubbles: true, cancelable: true, relatedTarget: to });
      Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer });
      act(() => void canvas().dispatchEvent(ev));
    };
    leave(nodeEl('s1'));
    expect(screen.getByText('Drop to add it here')).toBeInTheDocument();
    leave(document.body);
    expect(screen.queryByText('Drop to add it here')).toBeNull();
  });

  it('ignores drags of other data', async () => {
    renderEditor();
    await ready();
    const dataTransfer = { types: ['text/plain'], getData: () => 'hello', dropEffect: 'none' };
    expect(fireEvent.dragOver(canvas(), { dataTransfer })).toBe(true);
    expect(screen.queryByText('Drop to add it here')).toBeNull();
    fireEvent.drop(canvas(), { dataTransfer });
    expect(docNow().nodes).toHaveLength(3);
  });

  it('a graph dragged from the Explorer becomes a subgraph node', async () => {
    renderEditor();
    await ready();
    const dataTransfer = { types: ['application/x-halugraph-graph'], getData: (t: string) => (t === 'application/x-halugraph-graph' ? 'other' : ''), dropEffect: 'none' };
    fireEvent.drop(canvas(), { dataTransfer, clientX: 100, clientY: 100 });
    expect(docNow().nodes.find((n) => n.type === 'subgraph')).toMatchObject({ graph: 'other' });
  });
});

describe('context menus', () => {
  function rightClick(target: Element, x = 100, y = 100, travel = 0) {
    fireEvent.pointerDown(target, { button: 2, clientX: x, clientY: y, pointerId: 1 });
    if (travel) window.dispatchEvent(new PointerEvent('pointermove', { clientX: x + travel, clientY: y, button: 2 }));
    window.dispatchEvent(new PointerEvent('pointerup', { clientX: x + travel, clientY: y, button: 2 }));
    fireEvent.contextMenu(target, { button: 2, clientX: x, clientY: y });
  }

  it('right-click without travel on a node opens its menu and selects it', async () => {
    renderEditor();
    await ready();
    act(() => rightClick(nodeEl('s2')!.querySelector('.hlg-node__header')!));
    const menu = await screen.findByRole('menu', { name: 'Node s2' });
    expect(sel().nodes).toEqual(['s2']);
    expect(within(menu).getByRole('menuitem', { name: /Open definition/ })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /Disconnect all/ })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(within(menu).getByRole('menuitem', { name: /^Delete/ }));
    expect(docNow().nodes.map((n) => n.id)).toEqual(['s1', 'app']);
  });

  it('a right-DRAG (travel > 4 px) does not open a menu', async () => {
    renderEditor();
    await ready();
    act(() => rightClick(nodeEl('s2')!.querySelector('.hlg-node__header')!, 100, 100, 30));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('a right-DRAG that starts on a node pans the view like one on the empty canvas (no menu, node stays put)', async () => {
    renderEditor();
    await ready();
    const vp = () => document.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform;
    const before = vp();
    const header = nodeEl('s2')!.querySelector('.hlg-node__header')!;
    act(() => {
      fireEvent.pointerDown(header, { button: 2, clientX: 100, clientY: 100, pointerId: 1 });
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 102, clientY: 101, button: 2 }));
    });
    expect(vp()).toBe(before); // within the click threshold: nothing moves yet
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 160, clientY: 130, button: 2 }));
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 160, clientY: 130, button: 2 }));
    });
    await waitFor(() => expect(vp()).not.toBe(before));
    const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(vp())!;
    const m0 = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(before)!;
    expect(Number(m[1]) - Number(m0[1])).toBeCloseTo(60, 0);
    expect(Number(m[2]) - Number(m0[2])).toBeCloseTo(30, 0);
    fireEvent.contextMenu(header, { button: 2, clientX: 160, clientY: 130 });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(docNow().nodes.find((n) => n.id === 's2')!.position).toEqual({ x: 0, y: 200 });
    // later moves (button up) do not pan any more
    const after = vp();
    act(() => window.dispatchEvent(new PointerEvent('pointermove', { clientX: 400, clientY: 400 })));
    expect(vp()).toBe(after);
  });

  it('right-click on the pane opens the canvas menu (Add node, Paste, Select all, Fit view, Tidy up)', async () => {
    renderEditor();
    await ready();
    act(() => rightClick(document.querySelector('.react-flow__pane')!));
    const menu = await screen.findByRole('menu', { name: 'Graph main' });
    for (const name of [/Add node/, /Paste/, /Select all/, /Fit view/, /Tidy up/]) expect(within(menu).getByRole('menuitem', { name })).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole('menuitem', { name: /Select all/ }));
    expect(sel().nodes).toHaveLength(3);
  });

  it('right-click on a wire offers Delete wire', async () => {
    renderEditor();
    await ready();
    const edge = document.querySelector('.react-flow__edge[data-id="s1.1->app.0"]');
    if (!edge) return; // edges need measured handles; jsdom has no layout — covered by e2e
    act(() => rightClick(edge));
    const menu = await screen.findByRole('menu', { name: 'Wire' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete wire' }));
    expect(docNow().nodes.find((n) => n.id === 'app')!.inputs[0].connection).toEqual([]);
  });

  it('right-click on a port opens the port menu (Disconnect, Rename, Remove)', async () => {
    renderEditor();
    await ready();
    const h = nodeEl('app')!.querySelector('[data-handleid="in:0"]')!;
    act(() => rightClick(h));
    const menu = await screen.findByRole('menu', { name: 'Input port' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Disconnect' }));
    expect(docNow().nodes.find((n) => n.id === 'app')!.inputs[0].connection).toEqual([]);
    act(() => rightClick(nodeEl('app')!.querySelector('[data-handleid="in:1"]')!));
    fireEvent.click(within(await screen.findByRole('menu', { name: 'Input port' })).getByRole('menuitem', { name: 'Remove port' }));
    expect(docNow().nodes.find((n) => n.id === 'app')!.inputs.map((p) => p.name)).toEqual(['content']);
  });

  it('after a port menu, the next press on the canvas is not swallowed (review: it ate the first click into the port editor)', async () => {
    renderEditor();
    await ready();
    // a right press on a port is the bulk gesture's: the browser sends no mousedown after a prevented pointerdown
    const h = nodeEl('app')!.querySelector('[data-handleid="in:0"]')!;
    act(() => {
      expect(fireEvent.pointerDown(h, { button: 2, clientX: 100, clientY: 100, pointerId: 1 })).toBe(false);
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 100, clientY: 100, button: 2 }));
    });
    const menu = await screen.findByRole('menu', { name: 'Input port' });
    fireEvent.keyDown(menu, { key: 'Escape' });
    await new Promise((r) => setTimeout(r, 10));
    // a later ordinary left press (e.g. into a text field, or on a node) keeps its default (focus moves)
    expect(fireEvent.mouseDown(canvas(), { button: 0, clientX: 50, clientY: 250 })).toBe(true);
  });

  it('right-click on the box-selection rectangle opens the menu for the selected nodes', async () => {
    renderEditor();
    await ready();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1', 's2'], edges: [] }));
    const pane = document.querySelector('.react-flow__pane')!;
    const box = document.createElement('div');
    box.className = 'react-flow__nodesselection';
    const rect = document.createElement('div');
    box.appendChild(rect);
    pane.appendChild(box);
    act(() => rightClick(rect));
    const menu = await screen.findByRole('menu', { name: 'Node s1' });
    expect(within(menu).getByRole('menuitem', { name: /Delete 2 nodes/ })).toBeInTheDocument();
    box.remove();
  });

  it('a right-click elsewhere while a menu is open moves the menu there (outside the canvas: just closes it)', async () => {
    renderEditor();
    await ready();
    act(() => rightClick(nodeEl('s2')!.querySelector('.hlg-node__header')!));
    await screen.findByRole('menu', { name: 'Node s2' });
    const pane = document.querySelector('.react-flow__pane')!;
    const original = document.elementsFromPoint;
    const backdrop = () => [...document.querySelectorAll('.MuiBackdrop-root')].at(-1)!;
    const under = (el: Element) => (document.elementsFromPoint = () => [backdrop(), el, document.body]);
    try {
      under(pane);
      act(() => rightClick(backdrop(), 300, 200));
      expect(await screen.findByRole('menu', { name: 'Graph main' })).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole('menu', { name: 'Node s2' })).toBeNull());
      // a right-DRAG on the backdrop only closes it
      act(() => rightClick(backdrop(), 300, 200, 40));
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      act(() => rightClick(nodeEl('s1')!.querySelector('.hlg-node__header')!));
      await screen.findByRole('menu', { name: 'Node s1' });
      under(document.body);
      act(() => rightClick(backdrop(), 5, 5));
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    } finally {
      document.elementsFromPoint = original;
    }
  });

  it('the keyboard context-menu key opens the menu of the selected node', async () => {
    renderEditor();
    await ready();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
    fireEvent.contextMenu(canvas());
    expect(await screen.findByRole('menu', { name: 'Node s1' })).toBeInTheDocument();
  });

  it('prevents the browser menu', async () => {
    renderEditor();
    const ev = fireEvent.contextMenu(document.querySelector('.react-flow__pane')!);
    expect(ev).toBe(false);
  });
});

describe('graphs that call each other (graphs by default, spec §7.3)', () => {
  const caller = (...ids: string[]): GraphDoc => ({ description: '', nodes: ids.map((id, i) => gnode(id, 'subgraph', { graph: 'fx/echo', position: { x: 0, y: i * 200 } })) });
  const leaf: GraphDoc = { description: '', nodes: [gnode('n', 'ui/slider')] };

  beforeEach(() => useEntered.setState({}, true));
  afterEach(() => vi.restoreAllMocks());

  it('the toolbar has the path; a crumb opens the calling graph at the calling node', async () => {
    seedStore({ main: caller('call'), 'fx/echo': leaf });
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    const { user } = renderEditor('fx/echo');
    const path = within(screen.getByRole('navigation', { name: 'Path of the graph' }));
    expect(screen.getByTestId('graph-path')).toHaveTextContent('main›echo');
    expect(path.queryByText(/used in/)).toBeNull();
    await user.click(path.getByRole('button', { name: 'main' }));
    expect(reveal).toHaveBeenCalledWith('main', 'call');
  });

  it('several callers: a menu of the places', async () => {
    seedStore({ main: caller('left', 'right'), 'fx/echo': leaf });
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    const { user } = renderEditor('fx/echo');
    await user.click(screen.getByRole('button', { name: 'used in 2 places' }));
    await user.click(screen.getByRole('menuitem', { name: 'main › right' }));
    expect(reveal).toHaveBeenCalledWith('main', 'right');
  });

  it('Ctrl+Down opens the subgraph of the selected node, Ctrl+Up goes back the same way', async () => {
    seedStore({ main: caller('left', 'right'), 'fx/echo': leaf });
    useStore.getState().setActiveGraph('main');
    const open = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    const { unmount } = renderEditor('main');
    await ready();
    expect(getCommand('graph.openSubgraph')!.when!()).toBe(false);
    fireEvent.keyDown(canvas(), { key: 'ArrowDown', ctrlKey: true });
    expect(open).not.toHaveBeenCalled();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['right'], edges: [] }));
    expect(getCommand('graph.openSubgraph')!.when!()).toBe(true);
    fireEvent.keyDown(canvas(), { key: 'ArrowDown', ctrlKey: true });
    expect(open).toHaveBeenCalledWith('fx/echo');
    unmount();
    renderEditor('fx/echo');
    await ready();
    fireEvent.keyDown(canvas(), { key: 'ArrowUp', ctrlKey: true });
    expect(reveal).toHaveBeenCalledWith('main', 'right');
  });

  it('nodes that changed on disk glow for a moment', async () => {
    renderEditor();
    await ready();
    act(() => emitUiEvent('graphReloaded', { graph: 'main', added: ['s1'], changed: ['app'] }));
    expect([...document.querySelectorAll('.hlg-glow')].map((el) => el.getAttribute('data-node-id'))).toEqual(['s1', 'app']);
    await waitFor(() => expect(document.querySelector('.hlg-glow')).toBeNull(), { timeout: 3000 });
  });

  it('revealNodes selects the nodes that still exist', async () => {
    renderEditor();
    await ready();
    act(() => workbench.revealNodes('main', ['s2', 'gone', 'app']));
    expect(sel()).toEqual({ graph: 'main', nodes: ['s2', 'app'], edges: [] });
  });
});

describe('graph commands', () => {
  it('are registered while an editor is mounted and act on the active graph', async () => {
    const { unmount } = renderEditor();
    await ready();
    expect(getCommand('graph.selectAll')).toBeDefined();
    act(() => void getCommand('graph.selectAll')!.run());
    expect(sel().nodes).toHaveLength(3);
    expect(getCommand('graph.duplicate')!.when!()).toBe(true);
    act(() => void getCommand('graph.duplicate')!.run());
    expect(docNow().nodes.length).toBe(6);
    act(() => void getCommand('graph.delete')!.run());
    expect(docNow().nodes.length).toBe(3);
    act(() => void getCommand('graph.toggleMinimap')!.run());
    expect(useGraphPrefs.getState().minimap).toBe(false);
    act(() => void getCommand('graph.toggleSource')!.run());
    expect(screen.getByTestId('graph-source')).toBeInTheDocument();
    unmount();
    expect(getCommand('graph.selectAll')).toBeUndefined();
  });

  it('are disabled when no graph editor is active', () => {
    renderEditor();
    act(() => useStore.getState().setActiveGraph('other'));
    expect(getCommand('graph.fitView')!.when!()).toBe(false);
  });
});
