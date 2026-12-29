/**
 * "Add this node type to the graph" for the Library (double-click / Enter / + button) and the
 * Explorer's node-type context menu.
 *
 * The node is created by the graph editor (it knows the viewport): we emit `requestAddNode` (see
 * state/events.ts) after opening the target graph when it is not the active one. As a safety net, a
 * request that no editor consumed within ADD_FALLBACK_MS (e.g. the editor failed to mount) is
 * applied here directly — `takePendingAddNode` is atomic, so a request is never applied twice.
 */
import { addNode, createNode } from '../../../shared';
import type { GraphDoc, Position } from '../../../shared/types';
import { requestAddNode, scheduleAddFallback, takePendingAddNode } from '../../state/events';
import { fitProblem, typeDefIn } from '../../state/mapRules';
import { useStore, type Store } from '../../state/store';
import { notify } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { recordRecentType } from './recent';

/** dataTransfer type carrying a node type name (spec §7.5) — defined in state/dnd.ts. */
export { NODE_TYPE_MIME } from '../../state/dnd';
/** How long a request may wait for a graph editor before it is applied directly. */
export const ADD_FALLBACK_MS = 1500;

type GraphsView = Pick<Store, 'graphs' | 'pendingDeletes' | 'activeGraph' | 'hlg'>;

/** Where a new node goes: the active graph, else the main graph, else the first graph (null: none). */
export function targetGraph(s: GraphsView): string | null {
  const live = (n: string | null | undefined): n is string => !!n && Object.hasOwn(s.graphs, n) && !s.pendingDeletes.graphs.includes(n);
  if (live(s.activeGraph)) return s.activeGraph;
  if (live(s.hlg?.main)) return s.hlg.main;
  const names = Object.keys(s.graphs)
    .filter((n) => live(n))
    .sort();
  return names[0] ?? null;
}

/** A free spot for a node added without a viewport: right of the rightmost node, at its height. */
export function fallbackPosition(g: GraphDoc): Position {
  const placed = g.nodes.flatMap((n) => (n.position && Number.isFinite(n.position.x) && Number.isFinite(n.position.y) ? [n.position] : []));
  if (placed.length === 0) return { x: 80, y: 80 };
  const right = placed.reduce((a, b) => (b.x > a.x ? b : a));
  return { x: Math.round(right.x + 280), y: Math.round(right.y) };
}

/** Apply add requests no editor has taken (the fallback). Returns the ids of the created nodes. */
export function applyUnclaimedAddRequests(graph: string): string[] {
  const requests = takePendingAddNode(graph);
  const created: string[] = [];
  for (const req of requests) {
    const s = useStore.getState();
    const g = s.graphs[graph];
    if (!g) break;
    if (fitProblem(graph, req.type)) continue;
    const node = createNode(req.type, typeDefIn(s, g.doc, req.type), {
      existingIds: g.doc.nodes.map((n) => n.id),
      position: req.position ?? fallbackPosition(g.doc),
    });
    s.updateGraph(graph, (doc) => addNode(doc, node));
    created.push(node.id);
  }
  if (created.length) useStore.getState().setSelection({ graph, nodes: [created[created.length - 1]], edges: [] });
  return created;
}

/**
 * Ask the graph editor to add a node of `type` (to `opts.graph` or targetGraph()). Opens the graph
 * first when it is not the active one. Returns the graph, or null when there is no graph at all or the
 * type does not belong in it (an app node in a map).
 */
export function addNodeToGraph(type: string, opts: { graph?: string; position?: Position } = {}): string | null {
  const s = useStore.getState();
  const graph = opts.graph ?? targetGraph(s);
  if (!graph || !s.graphs[graph]) {
    notify('Create or open a graph first, then add nodes to it.', 'warning', { title: 'No graph to add to' });
    return null;
  }
  const problem = fitProblem(graph, type);
  if (problem) {
    notify(problem, 'warning', { title: 'Not added' });
    return null;
  }
  if (s.activeGraph !== graph) workbench.openGraph(graph);
  requestAddNode({ graph, type, ...(opts.position ? { position: opts.position } : {}) });
  recordRecentType(type);
  scheduleAddFallback(() => applyUnclaimedAddRequests(graph), ADD_FALLBACK_MS);
  return graph;
}
