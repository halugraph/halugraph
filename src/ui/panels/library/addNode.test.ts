import { __resetPendingAddNodesForTests, onUiEvent, requestAddNode, takePendingAddNode } from '../../state/events';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetWorkbenchForTests, workbench } from '../../state/workbench';
import { makeGraph, makeNode, makeNodeType } from '../../test/fixtures';
import { seedStore } from '../explorer/testing';
import { ADD_FALLBACK_MS, addNodeToGraph, applyUnclaimedAddRequests, fallbackPosition, targetGraph } from './addNode';
import { reloadRecentTypesForTests, useRecentTypes } from './recent';

const initial = useStore.getState();
const S = () => useStore.getState();

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  __resetPendingAddNodesForTests();
  reloadRecentTypesForTests();
  useStore.setState(initial, true);
  seedStore({
    graphs: { main: makeGraph([makeNode('app', 'output', { position: { x: 400, y: 100 } })]), other: makeGraph(), 'a/b': makeGraph() },
    nodes: { 'ui/button': makeNodeType({ inputs: [{ name: 'label' }], outputs: [{ name: 'clicked' }] }) },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('targetGraph', () => {
  it('prefers the active graph, then main, then the first graph', () => {
    expect(targetGraph(S())).toBe('main');
    S().setActiveGraph('other');
    expect(targetGraph(S())).toBe('other');
    S().setActiveGraph('gone');
    expect(targetGraph(S())).toBe('main');
    useStore.setState({ hlg: { ...S().hlg!, main: 'missing' } });
    expect(targetGraph(S())).toBe('a/b');
  });

  it('skips graphs pending deletion and returns null without graphs', () => {
    S().deleteGraph('main');
    expect(targetGraph(S())).toBe('a/b');
    seedStore({ graphs: {} });
    expect(targetGraph(S())).toBeNull();
  });
});

describe('fallbackPosition', () => {
  it('places right of the rightmost node', () => {
    expect(fallbackPosition(makeGraph())).toEqual({ x: 80, y: 80 });
    expect(fallbackPosition(makeGraph([makeNode('a', 'x', { position: { x: 10, y: 20 } }), makeNode('b', 'x', { position: { x: 300.4, y: 50.6 } })]))).toEqual({
      x: 580,
      y: 51,
    });
    expect(fallbackPosition(makeGraph([makeNode('a', 'x', { position: undefined })]))).toEqual({ x: 80, y: 80 });
  });
});

describe('addNodeToGraph', () => {
  it('emits addNode for the active graph without reopening it', () => {
    S().setActiveGraph('other');
    const open = vi.spyOn(workbench, 'openGraph');
    const seen: unknown[] = [];
    const off = onUiEvent('addNode', (e) => seen.push(e));
    expect(addNodeToGraph('ui/button')).toBe('other');
    off();
    expect(seen).toEqual([{ graph: 'other', type: 'ui/button' }]);
    expect(open).not.toHaveBeenCalled();
  });

  it('opens the main graph first when no graph is active, and leaves the request pending for its editor', () => {
    const open = vi.spyOn(workbench, 'openGraph');
    expect(addNodeToGraph('ui/button')).toBe('main');
    expect(open).toHaveBeenCalledWith('main');
    expect(takePendingAddNode('main')).toEqual([{ graph: 'main', type: 'ui/button' }]);
  });

  it('passes an explicit graph and position', () => {
    addNodeToGraph('ui/button', { graph: 'a/b', position: { x: 1, y: 2 } });
    expect(takePendingAddNode('a/b')).toEqual([{ graph: 'a/b', type: 'ui/button', position: { x: 1, y: 2 } }]);
  });

  it('records the type as recently used', () => {
    addNodeToGraph('ui/button');
    expect(useRecentTypes.getState().recent[0]).toBe('ui/button');
  });

  it('warns when there is no graph', () => {
    seedStore({ graphs: {} });
    expect(addNodeToGraph('ui/button')).toBeNull();
    expect(useUi.getState().toasts.at(-1)?.title).toBe('No graph to add to');
  });

  it('applies the request itself when no editor took it in time', () => {
    vi.useFakeTimers();
    addNodeToGraph('ui/button');
    expect(S().graphs.main.doc.nodes).toHaveLength(1);
    vi.advanceTimersByTime(ADD_FALLBACK_MS);
    const nodes = S().graphs.main.doc.nodes;
    expect(nodes.map((n) => n.id)).toEqual(['app', 'button1']);
    expect(nodes[1].inputs.map((p) => p.name)).toEqual(['label']);
    expect(nodes[1].position).toEqual({ x: 680, y: 100 });
    expect(S().selection).toEqual({ graph: 'main', nodes: ['button1'], edges: [] });
  });

  it('a fallback armed before a reset never fires into later requests (tests stay independent)', () => {
    // a stale fallback of an earlier test took the next test's request under load ("the + button adds" flake)
    vi.useFakeTimers();
    addNodeToGraph('ui/button');
    __resetPendingAddNodesForTests();
    requestAddNode({ graph: 'main', type: 'ui/button' });
    vi.advanceTimersByTime(ADD_FALLBACK_MS * 2);
    expect(takePendingAddNode('main')).toEqual([{ graph: 'main', type: 'ui/button' }]);
    expect(S().graphs.main.doc.nodes.map((n) => n.id)).toEqual(['app']);
  });

  it('does not add twice when an editor took the request', () => {
    vi.useFakeTimers();
    const off = onUiEvent('addNode', (e) => takePendingAddNode(e.graph));
    addNodeToGraph('ui/button');
    off();
    vi.advanceTimersByTime(ADD_FALLBACK_MS);
    expect(S().graphs.main.doc.nodes).toHaveLength(1);
  });
});

describe('applyUnclaimedAddRequests', () => {
  it('adds every pending request with fresh ids at their positions', () => {
    requestAddNode({ graph: 'other', type: 'ui/button', position: { x: 5, y: 6 } });
    requestAddNode({ graph: 'other', type: 'ui/button' });
    expect(applyUnclaimedAddRequests('other')).toEqual(['button1', 'button2']);
    expect(S().graphs.other.doc.nodes[0].position).toEqual({ x: 5, y: 6 });
    expect(applyUnclaimedAddRequests('other')).toEqual([]);
  });

  it('ignores requests for graphs that are gone', () => {
    requestAddNode({ graph: 'nope', type: 'ui/button' });
    expect(applyUnclaimedAddRequests('nope')).toEqual([]);
  });
});
