import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { Diagnostic } from '../../../shared/types';
import { __resetPendingAddNodesForTests, takePendingAddNode } from '../../state/events';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetWorkbenchForTests, workbench } from '../../state/workbench';
import { flushPromises, makeGraph, makeNode, makeNodeType } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { Explorer } from '../Explorer';
import { NODE_TYPE_MIME } from '../library/addNode';
import { GRAPH_MIME, explorerMime } from './ExplorerSection';
import { EXPLORER_PREFS_KEY } from './prefs';
import { graphState, seedStore } from './testing';

const initial = useStore.getState();
const S = () => useStore.getState();

function seed() {
  seedStore({
    graphs: {
      main: makeGraph([makeNode('app', 'output'), makeNode('b1', 'ui/button')]),
      'examples/synth': makeGraph([makeNode('v', 'subgraph', { graph: 'examples/lib/voice' }), makeNode('b1', 'ui/button')]),
      'examples/lib/voice': makeGraph(),
      'examples/hello': makeGraph(),
      zeta: makeGraph(),
    },
    nodes: {
      output: makeNodeType({ icon: 'web', inputs: [{ name: 'content' }] }),
      'ui/button': makeNodeType({ icon: 'smart_button', color: '#42a5f5' }),
      'ui/slider': makeNodeType({ icon: 'tune' }),
      'audio/dac': makeNodeType({ icon: 'speaker' }),
    },
  });
}

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  __resetPendingAddNodesForTests();
  useStore.setState(initial, true);
  seed();
});
afterEach(() => vi.restoreAllMocks());

const renderExplorer = (mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <div style={{ height: 600 }}>
        <Explorer />
      </div>
    </ThemeProvider>,
  );

const graphsTree = () => screen.getByRole('tree', { name: 'Graphs' });
const nodesTree = () => screen.getByRole('tree', { name: 'Node types' });
const labels = (tree: HTMLElement) => within(tree).queryAllByRole('treeitem').map((el) => el.getAttribute('data-path'));
const item = (tree: HTMLElement, path: string, kind: 'leaf' | 'folder' = 'leaf') => {
  const el = tree.querySelector<HTMLElement>(`[data-path="${path}"][data-kind="${kind}"]`);
  if (!el) throw new Error(`no ${kind} row ${path}`);
  return el;
};
const activeRow = (tree: HTMLElement) => {
  const id = tree.getAttribute('aria-activedescendant');
  return id ? document.getElementById(id) : null;
};

async function answerDialog(action: string) {
  await waitFor(() => expect(useUi.getState().localDialogs.length).toBeGreaterThan(0));
  const d = useUi.getState().localDialogs[0];
  act(() => useUi.getState().resolveLocalDialog(d.id, { action }));
  await act(flushPromises);
  return d;
}

function makeDataTransfer() {
  const data = new Map<string, string>();
  return {
    data,
    dropEffect: 'none',
    effectAllowed: 'all',
    get types() {
      return [...data.keys()];
    },
    setData: (t: string, v: string) => void data.set(t, v),
    getData: (t: string) => data.get(t) ?? '',
    clearData: () => data.clear(),
    setDragImage: vi.fn(),
  };
}

describe('Explorer — rendering', () => {
  it('has the tour root, two sections with counts, collapsed folders first', () => {
    renderExplorer();
    expect(document.querySelector('[data-tour="explorer"]')).not.toBeNull();
    expect(labels(graphsTree())).toEqual(['examples', 'main', 'zeta']);
    expect(labels(nodesTree())).toEqual(['audio', 'ui', 'output']);
    expect(screen.getByRole('button', { name: /graphs\s*5/i })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: /node types\s*4/i })).toBeInTheDocument();
    expect(item(graphsTree(), 'examples', 'folder')).toHaveAttribute('aria-expanded', 'false');
    expect(item(graphsTree(), 'examples', 'folder')).toHaveAttribute('aria-level', '1');
  });

  it('marks the main graph with a star, dirty docs with a dot and conflicts with a marker', () => {
    useStore.setState((s) => ({
      graphs: { ...s.graphs, zeta: graphState('zeta', makeGraph(), { dirty: true, conflict: true }) },
    }));
    renderExplorer();
    expect(within(item(graphsTree(), 'main')).getByTestId('main-star')).toBeInTheDocument();
    expect(item(graphsTree(), 'main')).toHaveAccessibleName('main, main graph');
    expect(within(item(graphsTree(), 'zeta')).getByTestId('dirty-dot')).toBeInTheDocument();
    expect(within(item(graphsTree(), 'zeta')).getByTestId('conflict-marker')).toBeInTheDocument();
    expect(item(graphsTree(), 'zeta')).toHaveAccessibleName('zeta, unsaved changes, changed on disk');
  });

  it('marks folders containing unsaved docs', () => {
    act(() => S().updateGraph('examples/hello', (g) => ({ ...g, description: 'changed' })));
    renderExplorer();
    expect(item(graphsTree(), 'examples', 'folder')).toHaveAttribute('data-dirty', 'true');
    expect(item(graphsTree(), 'main')).not.toHaveAttribute('data-dirty');
  });

  it('hides docs pending deletion and follows store changes', () => {
    renderExplorer();
    act(() => S().deleteGraph('zeta'));
    expect(labels(graphsTree())).toEqual(['examples', 'main']);
    act(() => void S().createGraph('new-one'));
    expect(labels(graphsTree())).toContain('new-one');
  });

  it('shows problem counts from validation and agent diagnostics', () => {
    const d = (id: string, severity: Diagnostic['severity'], patch: Partial<Diagnostic>): Diagnostic => ({ id, severity, code: 'x', message: id, source: 'validator', ...patch });
    useStore.setState({
      validation: [d('1', 'error', { graph: 'main' }), d('2', 'warning', { graph: 'main' }), d('3', 'warning', { graph: 'examples/hello' }), d('4', 'error', { nodeType: 'ui/button' })],
    });
    useStore.setState((s) => ({ server: s.server && { ...s.server, diagnostics: [d('5', 'error', { graph: 'main', source: 'agent' }), d('1', 'error', { graph: 'main' })] } }));
    renderExplorer();
    expect(item(graphsTree(), 'main')).toHaveAccessibleName('main, main graph, 2 errors, 1 warning');
    expect(item(graphsTree(), 'examples', 'folder')).toHaveAccessibleName('examples, folder, 3 graphs, 1 warning');
    expect(item(nodesTree(), 'ui', 'folder')).toHaveAccessibleName(/1 error/);
  });

  it('marks app graphs (with an App node) with their own icon', () => {
    renderExplorer();
    expect(within(item(graphsTree(), 'main')).getByTestId('app-graph-icon')).toBeInTheDocument();
    expect(within(item(graphsTree(), 'zeta')).queryByTestId('app-graph-icon')).toBeNull();
    expect(item(graphsTree(), 'main')).toHaveAttribute('title', 'main — app (has an App node)');
  });

  it('shows the node type icons', () => {
    renderExplorer();
    fireEvent.click(item(nodesTree(), 'ui', 'folder'));
    expect(item(nodesTree(), 'ui/button').querySelector('[data-testid="SmartButtonIcon"]')).not.toBeNull();
    expect(item(nodesTree(), 'output').querySelector('[data-testid="WebIcon"]')).not.toBeNull();
  });

  it('renders in the light theme', () => {
    renderExplorer('light');
    expect(labels(graphsTree())).toHaveLength(3);
  });

  it('shows empty states with a create button', async () => {
    seedStore({ graphs: {}, nodes: {} });
    renderExplorer();
    expect(screen.getByText(/no graphs yet/i)).toBeInTheDocument();
    expect(screen.getByText(/no node types yet/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create a node type' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Create an app graph' }));
    expect(screen.getByRole('textbox', { name: 'New app graph name' })).toHaveValue('untitled');
  });
});

describe('Explorer — folders & sections', () => {
  it('toggles folders on click and remembers them', () => {
    const { unmount } = renderExplorer();
    fireEvent.click(item(graphsTree(), 'examples', 'folder'));
    expect(labels(graphsTree())).toEqual(['examples', 'examples/lib', 'examples/hello', 'examples/synth', 'main', 'zeta']);
    expect(JSON.parse(localStorage.getItem(EXPLORER_PREFS_KEY) ?? '{}').expanded.graph).toEqual(['examples']);
    unmount();
    renderExplorer();
    expect(labels(graphsTree())).toContain('examples/synth');
    fireEvent.click(item(graphsTree(), 'examples', 'folder'));
    expect(labels(graphsTree())).toEqual(['examples', 'main', 'zeta']);
  });

  it('collapses a section and remembers it', async () => {
    const { unmount } = renderExplorer();
    await userEvent.click(screen.getByRole('button', { name: /node types/i }));
    expect(screen.queryByRole('tree', { name: 'Node types' })).toBeNull();
    unmount();
    renderExplorer();
    expect(screen.queryByRole('tree', { name: 'Node types' })).toBeNull();
    expect(screen.getByRole('tree', { name: 'Graphs' })).toBeInTheDocument();
  });

  it('collapse all folders', async () => {
    renderExplorer();
    fireEvent.click(item(graphsTree(), 'examples', 'folder'));
    fireEvent.click(item(graphsTree(), 'examples/lib', 'folder'));
    expect(labels(graphsTree())).toContain('examples/lib/voice');
    await userEvent.click(within(screen.getByRole('button', { name: /^graphs/i }).parentElement!).getByRole('button', { name: 'Collapse all folders' }));
    expect(labels(graphsTree())).toEqual(['examples', 'main', 'zeta']);
  });

  it('scrolls to the active row when it changes or appears, not when other rows come and go', () => {
    const scrolled: string[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this.getAttribute('data-path') ?? '?');
    });
    renderExplorer();
    act(() => S().setActiveGraph('examples/lib/voice'));
    expect(scrolled.at(-1)).toBe('examples/lib/voice');
    scrolled.length = 0;
    // A graph created elsewhere (another tab, the agent, the file watcher): the user's scroll stays.
    act(() => void S().createGraph('zzz-new'));
    act(() => void S().createGraph('examples/lib/aaa'));
    expect(scrolled).toEqual([]);
    // Keyboard moves still scroll.
    act(() => graphsTree().focus());
    fireEvent.keyDown(graphsTree(), { key: 'ArrowDown' });
    expect(scrolled.length).toBeGreaterThan(0);
  });

  it('reveals the active graph (expands its folders and selects it)', () => {
    renderExplorer();
    act(() => S().setActiveGraph('examples/lib/voice'));
    expect(labels(graphsTree())).toContain('examples/lib/voice');
    expect(activeRow(graphsTree())).toBe(item(graphsTree(), 'examples/lib/voice'));
  });
});

describe('Explorer — keyboard', () => {
  it('focus selects the first row; arrows, Right/Left, Home/End move', async () => {
    renderExplorer();
    const tree = graphsTree();
    act(() => tree.focus());
    expect(activeRow(tree)).toBe(item(tree, 'examples', 'folder'));
    await userEvent.keyboard('{ArrowRight}');
    expect(item(tree, 'examples', 'folder')).toHaveAttribute('aria-expanded', 'true');
    await userEvent.keyboard('{ArrowRight}');
    expect(activeRow(tree)).toBe(item(tree, 'examples/lib', 'folder'));
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(activeRow(tree)).toBe(item(tree, 'examples/synth'));
    await userEvent.keyboard('{ArrowLeft}');
    expect(activeRow(tree)).toBe(item(tree, 'examples', 'folder'));
    await userEvent.keyboard('{ArrowLeft}');
    expect(item(tree, 'examples', 'folder')).toHaveAttribute('aria-expanded', 'false');
    await userEvent.keyboard('{End}');
    expect(activeRow(tree)).toBe(item(tree, 'zeta'));
    await userEvent.keyboard('{Home}');
    expect(activeRow(tree)).toBe(item(tree, 'examples', 'folder'));
    expect(item(tree, 'examples', 'folder')).toHaveAttribute('aria-selected', 'true');
  });

  it('Enter opens graphs and node types; Space too', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph');
    const openNode = vi.spyOn(workbench, 'openNodeType');
    renderExplorer();
    act(() => graphsTree().focus());
    await userEvent.keyboard('{ArrowDown}{Enter}');
    expect(openGraph).toHaveBeenCalledWith('main');
    act(() => nodesTree().focus());
    await userEvent.keyboard('{End} ');
    expect(openNode).toHaveBeenCalledWith('output');
  });

  it('ignores modified Enter (Ctrl+Enter is the global compile shortcut)', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph');
    renderExplorer();
    act(() => graphsTree().focus());
    await userEvent.keyboard('{ArrowDown}{Control>}{Enter}{/Control}');
    expect(openGraph).not.toHaveBeenCalled();
  });

  it('collapsing a folder moves the cursor out of it', async () => {
    renderExplorer();
    const tree = graphsTree();
    fireEvent.click(item(tree, 'examples', 'folder'));
    fireEvent.click(item(tree, 'examples/synth'));
    act(() => tree.focus());
    fireEvent.click(item(tree, 'examples', 'folder'));
    expect(activeRow(tree)).toBe(item(tree, 'examples', 'folder'));
  });

  it('type-ahead jumps to matching names (typed quickly = one prefix)', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    renderExplorer();
    act(() => graphsTree().focus());
    await userEvent.keyboard('z');
    expect(activeRow(graphsTree())).toBe(item(graphsTree(), 'zeta'));
    now += 2000;
    await userEvent.keyboard('m');
    expect(activeRow(graphsTree())).toBe(item(graphsTree(), 'main'));
    now += 2000;
    await userEvent.keyboard('ex');
    expect(activeRow(graphsTree())).toBe(item(graphsTree(), 'examples', 'folder'));
    now += 2000;
    await userEvent.keyboard('q');
    expect(activeRow(graphsTree())).toBe(item(graphsTree(), 'examples', 'folder'));
  });

  it('double-click opens', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph');
    renderExplorer();
    await userEvent.dblClick(item(graphsTree(), 'zeta'));
    expect(openGraph).toHaveBeenCalledWith('zeta');
  });
});

describe('Explorer — rename', () => {
  it('F2 renames inline (Enter commits, tabs/refs follow)', async () => {
    renderExplorer();
    const tree = graphsTree();
    fireEvent.click(item(tree, 'examples', 'folder'));
    fireEvent.click(item(tree, 'examples/lib', 'folder'));
    fireEvent.click(item(tree, 'examples/lib/voice'));
    act(() => tree.focus());
    await userEvent.keyboard('{F2}');
    const input = screen.getByRole('textbox', { name: 'Rename graph examples/lib/voice' });
    expect(input).toHaveValue('voice');
    expect(input).toHaveFocus();
    await userEvent.clear(input);
    await userEvent.type(input, 'lead{Enter}');
    expect(S().graphs['examples/lib/lead']).toBeDefined();
    expect(S().graphs['examples/synth'].doc.nodes[0].graph).toBe('examples/lib/lead');
    expect(activeRow(graphsTree())).toBe(item(graphsTree(), 'examples/lib/lead'));
    expect(graphsTree()).toHaveFocus();
  });

  it('shows validation errors and refuses to commit invalid names', async () => {
    renderExplorer();
    fireEvent.click(item(graphsTree(), 'zeta'));
    act(() => graphsTree().focus());
    await userEvent.keyboard('{F2}');
    const input = screen.getByRole('textbox', { name: /rename graph zeta/i });
    await userEvent.clear(input);
    await userEvent.type(input, 'MAIN');
    expect(screen.getByRole('alert')).toHaveTextContent(/already exists/);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    await userEvent.keyboard('{Enter}');
    expect(input).toBeInTheDocument();
    await userEvent.clear(input);
    await userEvent.type(input, 'my zeta');
    expect(screen.getByRole('alert')).toHaveTextContent(/spaces — try “my-zeta”/);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(S().graphs.zeta).toBeDefined();
  });

  it('suggests fixes relative to the folder', async () => {
    renderExplorer();
    fireEvent.click(item(graphsTree(), 'examples', 'folder'));
    fireEvent.click(item(graphsTree(), 'examples/hello'));
    act(() => graphsTree().focus());
    await userEvent.keyboard('{F2}');
    const input = screen.getByRole('textbox', { name: 'Rename graph examples/hello' });
    await userEvent.clear(input);
    await userEvent.type(input, 'hello world');
    expect(screen.getByRole('alert')).toHaveTextContent('try “hello-world”');
    await userEvent.clear(input);
    await userEvent.type(input, 'synth');
    expect(screen.getByRole('alert')).toHaveTextContent('A graph named “examples/synth” already exists.');
  });

  it('commits a valid name on blur and cancels an unchanged one', async () => {
    renderExplorer();
    fireEvent.click(item(graphsTree(), 'zeta'));
    act(() => graphsTree().focus());
    await userEvent.keyboard('{F2}');
    let input = screen.getByRole('textbox', { name: /rename graph zeta/i });
    act(() => input.blur());
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(S().graphs.zeta).toBeDefined();
    act(() => graphsTree().focus());
    await userEvent.keyboard('{F2}');
    input = screen.getByRole('textbox', { name: /rename graph zeta/i });
    await userEvent.clear(input);
    await userEvent.type(input, 'omega');
    act(() => input.blur());
    expect(S().graphs.omega).toBeDefined();
  });

  it('drops the inline editor when its doc is renamed elsewhere', async () => {
    renderExplorer();
    fireEvent.click(item(graphsTree(), 'zeta'));
    act(() => graphsTree().focus());
    await userEvent.keyboard('{F2}');
    expect(screen.getByRole('textbox', { name: /rename graph zeta/i })).toBeInTheDocument();
    act(() => void S().renameGraph('zeta', 'omega'));
    expect(screen.queryByRole('textbox')).toBeNull();
    // dragging works again (it is blocked while editing)
    const dt = makeDataTransfer();
    fireEvent.dragStart(item(graphsTree(), 'omega'), { dataTransfer: dt });
    expect(dt.data.get('text/plain')).toBe('omega');
  });

  it('renames a folder with everything in it', async () => {
    renderExplorer();
    fireEvent.click(item(graphsTree(), 'examples', 'folder'));
    act(() => graphsTree().focus());
    fireEvent.click(item(graphsTree(), 'examples/lib', 'folder'));
    await userEvent.keyboard('{F2}');
    const input = screen.getByRole('textbox', { name: 'Rename folder examples/lib' });
    await userEvent.clear(input);
    await userEvent.type(input, 'library{Enter}');
    expect(S().graphs['examples/library/voice']).toBeDefined();
    expect(item(graphsTree(), 'examples/library', 'folder')).toHaveAttribute('aria-expanded', 'true');
  });

  it('renaming or moving a collapsed folder keeps it collapsed (and shows where it went)', async () => {
    renderExplorer();
    fireEvent.click(item(graphsTree(), 'examples', 'folder'));
    act(() => graphsTree().focus());
    // examples/lib stays collapsed: select it with the keyboard, not by clicking (a click toggles).
    await userEvent.keyboard('{Home}{ArrowDown}');
    expect(activeRow(graphsTree())).toHaveAttribute('data-path', 'examples/lib');
    expect(item(graphsTree(), 'examples/lib', 'folder')).toHaveAttribute('aria-expanded', 'false');
    await userEvent.keyboard('{F2}');
    const input = screen.getByRole('textbox', { name: 'Rename folder examples/lib' });
    await userEvent.clear(input);
    await userEvent.type(input, 'library{Enter}');
    expect(S().graphs['examples/library/voice']).toBeDefined();
    expect(item(graphsTree(), 'examples/library', 'folder')).toHaveAttribute('aria-expanded', 'false');
    // Moving it to the root: still collapsed, and selected where it landed.
    const dt = makeDataTransfer();
    fireEvent.dragStart(item(graphsTree(), 'examples/library', 'folder'), { dataTransfer: dt });
    fireEvent.drop(graphsTree(), { dataTransfer: dt });
    expect(S().graphs['library/voice']).toBeDefined();
    expect(item(graphsTree(), 'library', 'folder')).toHaveAttribute('aria-expanded', 'false');
    expect(activeRow(graphsTree())).toHaveAttribute('data-path', 'library');
  });

  it('renames node types (graph nodes follow)', async () => {
    renderExplorer();
    fireEvent.click(item(nodesTree(), 'ui', 'folder'));
    fireEvent.click(item(nodesTree(), 'ui/button'));
    act(() => nodesTree().focus());
    await userEvent.keyboard('{F2}');
    const input = screen.getByRole('textbox', { name: 'Rename node type ui/button' });
    await userEvent.clear(input);
    await userEvent.type(input, 'push{Enter}');
    expect(S().nodeTypes['ui/push']).toBeDefined();
    expect(S().graphs.main.doc.nodes[1].type).toBe('ui/push');
  });
});

describe('Explorer — create', () => {
  it('New graph creates in the selected folder and opens it', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph');
    renderExplorer();
    fireEvent.click(item(graphsTree(), 'examples', 'folder'));
    await userEvent.click(screen.getByRole('button', { name: 'New graph' }));
    const input = screen.getByRole('textbox', { name: 'New graph name' });
    expect(input).toHaveValue('untitled');
    await userEvent.clear(input);
    await userEvent.type(input, 'drums{Enter}');
    expect(S().graphs['examples/drums'].doc.nodes).toEqual([]);
    expect(openGraph).toHaveBeenCalledWith('examples/drums');
    expect(activeRow(graphsTree())).toBe(item(graphsTree(), 'examples/drums'));
  });

  it('New app graph starts with an App output node', async () => {
    renderExplorer();
    await userEvent.click(screen.getByRole('button', { name: /new app graph/i }));
    await userEvent.keyboard('{Enter}');
    expect(S().graphs.untitled.doc.nodes.map((n) => n.type)).toEqual(['output']);
    expect(S().graphs.untitled.doc.nodes[0].inputs.map((p) => p.name)).toEqual(['content']);
  });

  it('the inline row shows what is being created (app graph icon vs plain graph)', async () => {
    renderExplorer();
    await userEvent.click(screen.getByRole('button', { name: /new app graph/i }));
    const appRow = screen.getByRole('textbox', { name: 'New app graph name' }).closest('[data-create]');
    expect(appRow?.querySelector('[data-testid="app-graph-icon"]')).not.toBeNull();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'New graph' }));
    const row = screen.getByRole('textbox', { name: 'New graph name' }).closest('[data-create]');
    expect(row).not.toBeNull();
    expect(row?.querySelector('[data-testid="app-graph-icon"]')).toBeNull();
  });

  it('refuses taken names while creating', async () => {
    renderExplorer();
    await userEvent.click(screen.getByRole('button', { name: 'New graph' }));
    const input = screen.getByRole('textbox', { name: 'New graph name' });
    await userEvent.clear(input);
    await userEvent.type(input, 'Zeta{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent(/already exists/);
    expect(Object.keys(S().graphs)).not.toContain('Zeta');
  });

  it('New folder creates folder/untitled', async () => {
    renderExplorer();
    await userEvent.click(within(screen.getByRole('button', { name: /^graphs/i }).parentElement!).getByRole('button', { name: 'New folder' }));
    const input = screen.getByRole('textbox', { name: 'New folder name' });
    expect(input).toHaveValue('new-folder');
    await userEvent.clear(input);
    await userEvent.type(input, 'sketches{Enter}');
    expect(S().graphs['sketches/untitled']).toBeDefined();
    expect(item(graphsTree(), 'sketches', 'folder')).toHaveAttribute('aria-expanded', 'true');
  });

  it('New node type uses the template and opens the editor', async () => {
    const openNode = vi.spyOn(workbench, 'openNodeType');
    renderExplorer();
    await userEvent.click(screen.getByRole('button', { name: 'New node type' }));
    const input = screen.getByRole('textbox', { name: 'New node type name' });
    await userEvent.clear(input);
    await userEvent.type(input, 'fx/glow{Enter}');
    expect(S().nodeTypes['fx/glow'].doc.function).toMatch(/what is this node for/i);
    expect(openNode).toHaveBeenCalledWith('fx/glow');
  });

  it('Escape cancels creating', async () => {
    renderExplorer();
    await userEvent.click(screen.getByRole('button', { name: 'New graph' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(Object.keys(S().graphs)).toHaveLength(5);
  });

  it('opens a collapsed section before creating', async () => {
    renderExplorer();
    await userEvent.click(screen.getByRole('button', { name: /^graphs/i }));
    expect(screen.queryByRole('tree', { name: 'Graphs' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'New graph' }));
    expect(screen.getByRole('textbox', { name: 'New graph name' })).toBeInTheDocument();
  });
});

describe('Explorer — delete', () => {
  it('Delete asks, then removes the doc (pending until save)', async () => {
    renderExplorer();
    fireEvent.click(item(graphsTree(), 'zeta'));
    act(() => graphsTree().focus());
    await userEvent.keyboard('{Delete}');
    const d = await answerDialog('Delete');
    expect(d.title).toBe('Delete graph?');
    expect(S().pendingDeletes.graphs).toEqual(['zeta']);
    expect(labels(graphsTree())).toEqual(['examples', 'main']);
    expect(activeRow(graphsTree())).toBe(item(graphsTree(), 'main'));
  });

  it('keeps the doc when cancelled', async () => {
    renderExplorer();
    fireEvent.click(item(graphsTree(), 'zeta'));
    act(() => graphsTree().focus());
    await userEvent.keyboard('{Delete}');
    await answerDialog('Cancel');
    expect(labels(graphsTree())).toContain('zeta');
  });
});

describe('Explorer — context menu', () => {
  const openMenu = async (row: HTMLElement) => {
    fireEvent.contextMenu(row, { clientX: 20, clientY: 30 });
    return screen.findByRole('menu');
  };
  const pick = async (name: RegExp | string) => {
    await userEvent.click(screen.getByRole('menuitem', { name }));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
  };

  it('offers the graph actions', async () => {
    renderExplorer();
    const menu = await openMenu(item(graphsTree(), 'zeta'));
    const names = within(menu)
      .getAllByRole('menuitem')
      .map((m) => m.textContent);
    expect(names).toEqual([
      'OpenEnter',
      'New graph here…',
      'New app graph here…',
      'New folder here…',
      'Rename…F2',
      'Duplicate',
      expect.stringMatching(/^Delete…/),
      'Set as main graph',
      'Reveal subgraph usages',
      'Copy name',
    ]);
  });

  it('(maps) a map has its own icon and name, and cannot be the main graph', async () => {
    seedStore({ graphs: { main: makeGraph(), m: { ...makeGraph([makeNode('app', 'output')]), kind: 'map' } } });
    renderExplorer();
    expect(item(graphsTree(), 'm')).toHaveAccessibleName(/^m, map/);
    expect(within(item(graphsTree(), 'm')).getByTestId('map-graph-icon')).toBeInTheDocument();
    expect(within(item(graphsTree(), 'main')).queryByTestId('map-graph-icon')).toBeNull();
    const menu = await openMenu(item(graphsTree(), 'm'));
    expect(within(menu).getByRole('menuitem', { name: 'Set as main graph' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('Set as main graph moves the star', async () => {
    renderExplorer();
    await openMenu(item(graphsTree(), 'zeta'));
    await pick('Set as main graph');
    expect(S().hlg?.main).toBe('zeta');
    expect(within(item(graphsTree(), 'zeta')).getByTestId('main-star')).toBeInTheDocument();
    await openMenu(item(graphsTree(), 'zeta'));
    expect(screen.getByRole('menuitem', { name: 'Main graph' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('Duplicate creates a copy next to it', async () => {
    renderExplorer();
    await openMenu(item(graphsTree(), 'main'));
    await pick('Duplicate');
    expect(S().graphs['main-copy'].doc).toEqual(S().graphs.main.doc);
    expect(activeRow(graphsTree())).toBe(item(graphsTree(), 'main-copy'));
  });

  it('Rename… starts the inline editor', async () => {
    renderExplorer();
    await openMenu(item(graphsTree(), 'zeta'));
    await pick(/^Rename…/);
    expect(screen.getByRole('textbox', { name: /rename graph zeta/i })).toHaveFocus();
  });

  it('Copy name writes the clipboard', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderExplorer();
    await openMenu(item(graphsTree(), 'main'));
    await pick('Copy name');
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('main'));
    await waitFor(() => expect(useUi.getState().toasts.at(-1)?.message).toBe('Copied “main”'));
  });

  it('Reveal usages lists the graphs using a node type and reveals them', async () => {
    const reveal = vi.spyOn(workbench, 'revealNode');
    renderExplorer();
    fireEvent.click(item(nodesTree(), 'ui', 'folder'));
    await openMenu(item(nodesTree(), 'ui/button'));
    await pick('Reveal usages');
    const usages = await screen.findByRole('menu', { name: 'Usages of ui/button' });
    expect(within(usages).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['examples/synth 1 node', 'main 1 node']);
    await userEvent.click(within(usages).getByRole('menuitem', { name: 'main 1 node' }));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(reveal).toHaveBeenCalledWith('main', 'b1');
  });

  it('Reveal usages says so when a type is unused', async () => {
    renderExplorer();
    fireEvent.click(item(nodesTree(), 'audio', 'folder'));
    await openMenu(item(nodesTree(), 'audio/dac'));
    await pick('Reveal usages');
    expect(useUi.getState().toasts.at(-1)?.message).toBe('No graph uses “audio/dac” yet.');
  });

  it('node types can be added to the current graph from the menu', async () => {
    renderExplorer();
    fireEvent.click(item(nodesTree(), 'audio', 'folder'));
    await openMenu(item(nodesTree(), 'audio/dac'));
    await pick('Add to “main”');
    expect(takePendingAddNode('main')).toEqual([{ graph: 'main', type: 'audio/dac' }]);
  });

  it('folder and empty-area menus', async () => {
    renderExplorer();
    let menu = await openMenu(item(graphsTree(), 'examples', 'folder'));
    expect(within(menu).getByRole('menuitem', { name: /^Rename folder…/ })).toBeInTheDocument();
    await pick('New graph here…');
    expect(screen.getByRole('textbox', { name: 'New graph name' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    fireEvent.contextMenu(graphsTree(), { clientX: 5, clientY: 5 });
    menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitem').map((m) => m.textContent)).toEqual([
      'New graph…',
      'New app graph…',
      'New folder…',
      'Collapse all folders',
      'Expand all folders',
    ]);
    await pick('Expand all folders');
    expect(labels(graphsTree())).toContain('examples/lib/voice');
  });

  it('opens from the keyboard (Shift+F10)', async () => {
    renderExplorer();
    act(() => graphsTree().focus());
    await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    expect(await screen.findByRole('menu', { name: 'Actions for examples' })).toBeInTheDocument();
  });
});

describe('Explorer — drag & drop', () => {
  it('puts the node type name on node type rows (library-compatible)', () => {
    renderExplorer();
    fireEvent.click(item(nodesTree(), 'ui', 'folder'));
    const dt = makeDataTransfer();
    fireEvent.dragStart(item(nodesTree(), 'ui/slider'), { dataTransfer: dt });
    expect(dt.data.get(NODE_TYPE_MIME)).toBe('ui/slider');
    expect(dt.data.get('text/plain')).toBe('ui/slider');
    expect(JSON.parse(dt.data.get(explorerMime('node')) ?? '')).toEqual({ kind: 'leaf', path: 'ui/slider' });
  });

  it('puts the graph name on graph rows', () => {
    renderExplorer();
    const dt = makeDataTransfer();
    fireEvent.dragStart(item(graphsTree(), 'zeta'), { dataTransfer: dt });
    expect(dt.data.get(GRAPH_MIME)).toBe('zeta');
    expect(dt.data.has(NODE_TYPE_MIME)).toBe(false);
  });

  it('moves a graph into a folder by dropping it on the folder row', () => {
    renderExplorer();
    const dt = makeDataTransfer();
    fireEvent.dragStart(item(graphsTree(), 'zeta'), { dataTransfer: dt });
    const folder = item(graphsTree(), 'examples', 'folder');
    fireEvent.dragOver(folder, { dataTransfer: dt });
    expect(folder).toHaveAttribute('data-drop-target', 'true');
    fireEvent.drop(folder, { dataTransfer: dt });
    expect(S().graphs['examples/zeta']).toBeDefined();
    expect(S().graphs.zeta).toBeUndefined();
    expect(activeRow(graphsTree())).toBe(item(graphsTree(), 'examples/zeta'));
  });

  it('dropping on the empty area moves to the root', () => {
    renderExplorer();
    fireEvent.click(item(graphsTree(), 'examples', 'folder'));
    const dt = makeDataTransfer();
    fireEvent.dragStart(item(graphsTree(), 'examples/hello'), { dataTransfer: dt });
    fireEvent.dragOver(graphsTree(), { dataTransfer: dt });
    fireEvent.drop(graphsTree(), { dataTransfer: dt });
    expect(S().graphs.hello).toBeDefined();
  });

  it('moves whole folders and refuses collisions', () => {
    seedStore({ graphs: { main: makeGraph(), 'a/x': makeGraph(), 'b/x': makeGraph(), 'b/a/x': makeGraph() } });
    renderExplorer();
    let dt = makeDataTransfer();
    fireEvent.dragStart(item(graphsTree(), 'a', 'folder'), { dataTransfer: dt });
    fireEvent.drop(item(graphsTree(), 'b', 'folder'), { dataTransfer: dt });
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/already exists/);
    expect(S().graphs['a/x']).toBeDefined();
    fireEvent.click(item(graphsTree(), 'b', 'folder'));
    dt = makeDataTransfer();
    fireEvent.dragStart(item(graphsTree(), 'b/a', 'folder'), { dataTransfer: dt });
    fireEvent.drop(graphsTree(), { dataTransfer: dt });
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/already exists/);
  });

  it('ignores drags from the other section and foreign data', () => {
    renderExplorer();
    const dt = makeDataTransfer();
    fireEvent.dragStart(item(nodesTree(), 'output'), { dataTransfer: dt });
    fireEvent.drop(item(graphsTree(), 'examples', 'folder'), { dataTransfer: dt });
    expect(S().nodeTypes.output).toBeDefined();
    const junk = makeDataTransfer();
    junk.setData(explorerMime('graph'), '{not json');
    fireEvent.drop(item(graphsTree(), 'examples', 'folder'), { dataTransfer: junk });
    junk.setData(explorerMime('graph'), '{"kind":"evil","path":5}');
    fireEvent.drop(item(graphsTree(), 'examples', 'folder'), { dataTransfer: junk });
    expect(Object.keys(S().graphs)).toHaveLength(5);
  });
});

describe('Explorer — built-in node types', () => {
  it('cannot be renamed, deleted or moved', async () => {
    renderExplorer();
    const tree = nodesTree();
    fireEvent.click(item(tree, 'output'));
    act(() => tree.focus());
    await userEvent.keyboard('{F2}');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/“output” is built into halugraph/);
    await userEvent.keyboard('{Delete}');
    expect(useUi.getState().localDialogs).toEqual([]);
    const dt = makeDataTransfer();
    fireEvent.dragStart(item(tree, 'output'), { dataTransfer: dt });
    fireEvent.drop(item(tree, 'ui', 'folder'), { dataTransfer: dt });
    expect(S().nodeTypes.output).toBeDefined();
    fireEvent.contextMenu(item(tree, 'output'), { clientX: 5, clientY: 5 });
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: /^Rename…/ })).toHaveAttribute('aria-disabled', 'true');
    expect(within(menu).getByRole('menuitem', { name: /^Delete…/ })).toHaveAttribute('aria-disabled', 'true');
    expect(within(menu).getByRole('menuitem', { name: 'Duplicate' })).not.toHaveAttribute('aria-disabled');
  });
});

describe('Explorer — drag hover', () => {
  it('expands a collapsed folder when a row hovers over it for a moment', () => {
    vi.useFakeTimers();
    try {
      renderExplorer();
      const dt = makeDataTransfer();
      fireEvent.dragStart(item(graphsTree(), 'zeta'), { dataTransfer: dt });
      fireEvent.dragOver(item(graphsTree(), 'examples', 'folder'), { dataTransfer: dt });
      expect(item(graphsTree(), 'examples', 'folder')).toHaveAttribute('aria-expanded', 'false');
      act(() => void vi.advanceTimersByTime(1000));
      expect(item(graphsTree(), 'examples', 'folder')).toHaveAttribute('aria-expanded', 'true');
      fireEvent.dragEnd(item(graphsTree(), 'zeta'), { dataTransfer: dt });
      expect(graphsTree().querySelector('[data-drop-target]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not accept foreign drags (e.g. files)', () => {
    renderExplorer();
    const dt = makeDataTransfer();
    dt.setData('Files', '');
    const ev = fireEvent.dragOver(item(graphsTree(), 'examples', 'folder'), { dataTransfer: dt });
    expect(ev).toBe(true); // not prevented → the browser refuses the drop
    expect(item(graphsTree(), 'examples', 'folder')).not.toHaveAttribute('data-drop-target');
  });
});
