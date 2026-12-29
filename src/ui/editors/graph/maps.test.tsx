/** *(maps, spec §3.2)* Maps on the canvas: ideas, the quick-add, the toolbar, and what may be added where. */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { ReactFlow, ReactFlowProvider } from '@xyflow/react';
import type { GraphDoc, GraphNode } from '../../../shared';
import { applyUnclaimedAddRequests, addNodeToGraph } from '../../panels/library/addNode';
import { addCustomPort, customFlagsKey, promoteProblem } from '../../state/customPorts';
import { requestAddNode } from '../../state/events';
import { useStore } from '../../state/store';
import { useUi } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { createAppTheme } from '../../theme';
import { addNodeOfType, openNodeTarget, renameNodeId, subgraphStatus } from './actions';
import { IDEA_COLORS, nodeColor } from './colors';
import { CanvasContextMenu, type MenuActions } from './ContextMenu';
import { createNodeConverter, nodeKind } from './convert';
import { GraphEditorContext, createEditorUiStore } from './editorContext';
import { NODE_TYPES } from './nodes';
import { QuickAdd } from './QuickAdd';
import { buildQuickAddItems } from './quickAddModel';
import { TEST_TYPES, docNow, gnode, port, seedStore, typeDef } from './test-utils';
import { GraphToolbar } from './Toolbar';

const idea = (id: string, patch: Partial<GraphNode> = {}) => gnode(id, 'idea', { inputs: [port('from')], outputs: [port('to')], action: 'x', ...patch });
const mapOf = (...nodes: GraphNode[]): GraphDoc => ({ kind: 'map', description: '', nodes });
const PROGRAM: GraphDoc = { description: '', nodes: [gnode('echo'), gnode('app', 'output', { inputs: [port('content')], outputs: [] })] };
/** A project with a node type of its own called `idea`. */
const OWN = { ...TEST_TYPES, idea: typeDef({ description: 'A bulb', color: '#123456', inputs: [{ name: 'on' }], outputs: [{ name: 'element' }] }) };

const themed = (ui: React.ReactNode) => render(<ThemeProvider theme={createAppTheme('dark')}>{ui}</ThemeProvider>);
const notices = () => useUi.getState().notifications.map((n) => n.message);

function renderCanvas(graph: string) {
  const doc = docNow(graph);
  const nodes = createNodeConverter()(doc, { graph, selected: new Set(), measured: new Map(doc.nodes.map((n) => [n.id, { width: 200, height: 120 }])) });
  return themed(
    <GraphEditorContext.Provider value={{ graph, ui: createEditorUiStore(), focusCanvas: () => {} }}>
      <ReactFlowProvider>
        <div style={{ width: 800, height: 600 }}>
          <ReactFlow nodes={nodes} edges={[]} nodeTypes={NODE_TYPES} />
        </div>
      </ReactFlowProvider>
    </GraphEditorContext.Provider>,
  );
}
const nodeEl = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;

afterEach(() => vi.restoreAllMocks());

describe('an idea on the canvas', () => {
  it('shows its status in words and in colour, has no + handles, and is known without a definition file', () => {
    seedStore({ m: mapOf(idea('a'), idea('q', { status: 'question' }), idea('d', { status: 'decision' })) });
    renderCanvas('m');
    for (const [id, status] of [['a', 'idea'], ['q', 'question'], ['d', 'decision']] as const) {
      const el = nodeEl(id);
      expect(el.querySelector('.hlg-chip')).toHaveTextContent(status);
      expect(el.querySelector<HTMLElement>('.hlg-node')!.style.getPropertyValue('--c')).toBe(IDEA_COLORS[status]);
      expect(el.querySelector('.hlg-plus')).toBeNull();
      expect(el.querySelector('.hlg-node--unknown')).toBeNull();
      expect(el.querySelector('.hlg-node__icon svg')).toHaveAttribute('data-testid', 'LightbulbIcon');
    }
  });

  it('links to what it became open the node or the graph; a link that leads nowhere says so', () => {
    seedStore({ main: PROGRAM, m: mapOf(idea('a', { became: ['main#echo', 'main', 'gone'] })) });
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    const open = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    renderCanvas('m');
    const links = within(within(nodeEl('a')).getByRole('group', { name: 'Became' }));
    fireEvent.click(links.getByRole('button', { name: 'main#echo' }));
    expect(reveal).toHaveBeenCalledWith('main', 'echo');
    fireEvent.click(links.getByRole('button', { name: 'main' }));
    expect(open).toHaveBeenCalledWith('main');
    const gone = links.getByRole('button', { name: 'gone' });
    expect(gone).toHaveClass('hlg-became__link--missing');
    fireEvent.click(gone);
    expect(open).toHaveBeenCalledTimes(1);
    expect(notices().join()).toContain('does not exist any more');
  });

  it('outside a map a node of type idea is an ordinary node of the project', () => {
    seedStore({ main: { description: '', nodes: [gnode('a', 'idea', { inputs: [port('on')], outputs: [port('element')] })] } }, OWN);
    renderCanvas('main');
    expect(nodeEl('a').querySelector<HTMLElement>('.hlg-node')!.style.getPropertyValue('--c')).toBe('#123456');
    expect(nodeEl('a').querySelector('.hlg-chip')).toBeNull();
    expect(nodeEl('a').querySelector('.hlg-plus')).not.toBeNull();
    expect(nodeKind('idea')).toBe('hlg');
    expect(nodeKind('idea', { kind: 'map' })).toBe('hlgIdea');
    expect(nodeColor(undefined, { type: 'idea', status: 'decision' }, OWN.idea)).toBe('#123456');
  });

  it('the converter follows a graph that becomes a map', () => {
    const conv = createNodeConverter();
    const nodes = [idea('a')];
    const opts = { graph: 'm', selected: new Set<string>(), measured: new Map() };
    expect(conv({ description: '', nodes }, opts)[0].type).toBe('hlg');
    expect(conv({ kind: 'map', description: '', nodes }, opts)[0].type).toBe('hlgIdea');
  });
});

describe('what fits where', () => {
  it('quick-add offers what a map holds, and elsewhere what it always did', () => {
    expect(buildQuickAddItems({}, true).map((i) => i.type).sort()).toEqual(['comment', 'graph-input', 'graph-output', 'idea', 'subgraph']);
    const own = Object.fromEntries(Object.entries(OWN).map(([n, doc]) => [n, { doc }]));
    expect(buildQuickAddItems(own, true).find((i) => i.type === 'idea')).toMatchObject({ category: 'Map', inputs: 1, outputs: 1 });
    expect(buildQuickAddItems(own).find((i) => i.type === 'idea')).toMatchObject({ description: 'A bulb' });
    expect(buildQuickAddItems({}).some((i) => i.type === 'idea')).toBe(false);
  });

  it('the graph step lists graphs of the same kind only', () => {
    seedStore({ main: PROGRAM, voice: PROGRAM, m: mapOf(), 'maps/sound': mapOf() });
    const request = { anchor: { x: 0, y: 0 }, subgraphOnly: true };
    const { unmount } = themed(<QuickAdd graph="m" request={request} onPick={() => {}} onClose={() => {}} />);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['maps/sound']);
    unmount();
    themed(<QuickAdd graph="main" request={request} onPick={() => {}} onClose={() => {}} />);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['voice']);
  });

  it('adding refuses what does not belong and says why', () => {
    seedStore({ main: PROGRAM, m: mapOf(), 'maps/sound': mapOf() }, OWN);
    expect(addNodeOfType('m', 'ui/slider')).toBeNull();
    expect(addNodeOfType('m', 'subgraph', { subgraph: 'main' })).toBeNull();
    expect(addNodeOfType('main', 'subgraph', { subgraph: 'm' })).toBeNull();
    expect(notices()).toHaveLength(3);
    expect(docNow('m').nodes).toEqual([]);
    expect(docNow('main')).toBe(PROGRAM);
    expect(addNodeOfType('m', 'idea')).toBe('idea1');
    expect(docNow('m').nodes[0]).toMatchObject({ inputs: [{ name: 'from' }], outputs: [{ name: 'to' }] });
    const sub = addNodeOfType('m', 'subgraph', { subgraph: 'maps/sound' })!;
    expect(docNow('m').nodes.find((n) => n.id === sub)).toMatchObject({ inputs: [{ name: 'from' }], outputs: [{ name: 'to' }] });
    expect(docNow('main').kind).toBeUndefined();
  });

  it('the Library refuses too, also when no editor takes the request', () => {
    seedStore({ m: mapOf() }, OWN);
    useStore.setState({ activeGraph: 'm' });
    expect(addNodeToGraph('ui/slider')).toBeNull();
    requestAddNode({ graph: 'm', type: 'ui/slider' });
    requestAddNode({ graph: 'm', type: 'idea' });
    expect(applyUnclaimedAddRequests('m')).toEqual(['idea1']);
    expect(docNow('m').nodes[0].inputs.map((p) => p.name)).toEqual(['from']);
  });

  it('a subgraph node of the other kind has its own status, before a port mismatch', () => {
    const calls = gnode('s', 'subgraph', { graph: 't', inputs: [], outputs: [] });
    const graphs = { m: { doc: mapOf(calls) }, t: { doc: PROGRAM } };
    expect(subgraphStatus(graphs, 'm', calls)).toBe('kind');
    expect(subgraphStatus({ ...graphs, t: { doc: mapOf() } }, 'm', calls)).toBe('mismatch');
  });
});

describe('ports and definitions of an idea', () => {
  it('from and to are its own; it takes no custom ports and promotes nothing into the project’s own type', () => {
    seedStore({ m: mapOf(idea('a', { inputs: [port('from'), port('extra')] })) }, OWN);
    expect(customFlagsKey(useStore.getState(), 'm', 'a')).toBe('01|0');
    expect(addCustomPort('m', 'a', 'input')).toBeNull();
    expect(promoteProblem('m', { node: 'a', side: 'input', index: 1 })).toContain('built-in');
  });

  it('opening an idea does not open the project’s own type of that name', () => {
    seedStore({ m: mapOf(idea('a')) }, OWN);
    const open = vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    openNodeTarget('m', 'a');
    expect(open).not.toHaveBeenCalled();
  });

  it('the menu of an idea has no definition and no ports to add', () => {
    seedStore({ m: mapOf(idea('a')) }, OWN);
    const actions = new Proxy({}, { get: () => () => {} }) as MenuActions;
    const { unmount } = themed(
      <GraphEditorContext.Provider value={{ graph: 'm', ui: createEditorUiStore(), focusCanvas: () => {} }}>
        <CanvasContextMenu graph="m" request={{ target: { kind: 'node', nodeId: 'a' }, anchor: { x: 0, y: 0 } }} actions={actions} onClose={() => {}} />
      </GraphEditorContext.Provider>,
    );
    const ids = () => [...document.querySelectorAll('[data-menu-item]')].map((e) => e.getAttribute('data-menu-item'));
    expect(ids()).toContain('rename');
    for (const id of ['open', 'addInput', 'addOutput']) expect(ids()).not.toContain(id);
    unmount();
    themed(
      <GraphEditorContext.Provider value={{ graph: 'm', ui: createEditorUiStore(), focusCanvas: () => {} }}>
        <CanvasContextMenu graph="m" request={{ target: { kind: 'port', port: { node: 'a', side: 'input', index: 0 } }, anchor: { x: 0, y: 0 } }} actions={actions} onClose={() => {}} />
      </GraphEditorContext.Provider>,
    );
    expect(ids()).toEqual(['disconnectPort']);
  });

  it('renaming a node by hand leaves the link: the validator says so', async () => {
    seedStore({ main: PROGRAM, m: mapOf(idea('a', { became: ['main#echo'] })) });
    expect(renameNodeId('main', 'echo', 'tape')).toBeNull();
    await act(() => new Promise((r) => setTimeout(r, 200)));
    expect(useStore.getState().validation.filter((d) => d.graph === 'm').map((d) => d.code)).toEqual(['map-link-missing']);
  });

  it('renaming a graph keeps the links', () => {
    seedStore({ main: PROGRAM, m: mapOf(idea('a', { became: ['main#echo', 'main'] })) });
    useStore.getState().renameGraph('main', 'app');
    expect(docNow('m').nodes[0].became).toEqual(['app#echo', 'app']);
  });
});

describe('the toolbar of a map', () => {
  const bar = (graph: string) => <GraphToolbar graph={graph} sourceOpen={false} onToggleSource={() => {}} onFit={() => {}} onAddNode={() => {}} onTidy={() => {}} onCompile={() => {}} />;
  it('has no Compile button and says MAP', () => {
    seedStore({ main: PROGRAM, m: mapOf(gnode('app', 'output')) });
    const { unmount } = themed(bar('m'));
    expect(screen.queryByTestId('compile-graph')).toBeNull();
    expect(screen.getByText('MAP')).toBeInTheDocument();
    unmount();
    themed(bar('main'));
    expect(screen.getByTestId('compile-graph')).toBeEnabled();
    expect(screen.queryByText('MAP')).toBeNull();
  });
});
