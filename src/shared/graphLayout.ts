/**
 * Where the nodes of a graph go. Shared by the canvas (`src/ui/editors/graph/layout.ts` re-exports it) and by the agent's
 * graph edits (graphEdit.ts), which run where no node was ever measured: {@link modelSize} stands in there.
 *
 * - `tidyLayout`: a layered left to right layout (columns by topological depth, longest path; feedback wires are ignored;
 *   order inside a column by current y) that keeps the graph where it was. `output` / `graph-output` nodes go to the last
 *   column, `graph-input` nodes to the first. Comments stay where they are.
 * - `placeNodes`: positions for new nodes only. No other node moves.
 */
import { getEdges } from './graphQuery';
import { COMMENT_TYPE, GRAPH_INPUT_TYPE, GRAPH_OUTPUT_TYPE, OUTPUT_TYPE, type GraphDoc, type GraphNode, type Position } from './types';

export interface NodeSize {
  width: number;
  height: number;
}

/** Size assumed on the canvas for nodes that were never measured. */
export const DEFAULT_NODE_SIZE: NodeSize = { width: 220, height: 120 };

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TidyOptions {
  /** Horizontal gap between columns. */
  columnGap?: number;
  /** Vertical gap between nodes of a column. */
  rowGap?: number;
}

export function sizeOf(sizes: ReadonlyMap<string, NodeSize>, id: string): NodeSize {
  const s = sizes.get(id);
  return s && s.width > 0 && s.height > 0 ? s : DEFAULT_NODE_SIZE;
}

export function posOf(p: Position | undefined): Position {
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : { x: 0, y: 0 };
}

/**
 * Depth (column) of every node: longest path from a source over the wires between `ids`, after
 * removing the wires that close a cycle (found by a DFS in reading order, so results are stable).
 */
export function layerDepths(doc: GraphDoc, ids: readonly string[]): Map<string, number> {
  const set = new Set(ids);
  const pos = new Map(doc.nodes.map((n) => [n.id, posOf(n.position)] as const));
  const order = [...set].sort((a, b) => {
    const pa = pos.get(a)!;
    const pb = pos.get(b)!;
    return pa.x - pb.x || pa.y - pb.y || (a < b ? -1 : a > b ? 1 : 0);
  });
  const rank = new Map(order.map((id, i) => [id, i]));
  const out = new Map<string, string[]>();
  for (const id of order) out.set(id, []);
  for (const e of getEdges(doc)) {
    const s = e.source.node;
    const t = e.target.node;
    if (s === t || !set.has(s) || !set.has(t)) continue;
    const list = out.get(s)!;
    if (!list.includes(t)) list.push(t);
  }
  for (const list of out.values()) list.sort((a, b) => rank.get(a)! - rank.get(b)!);

  // DFS (iterative) to find back edges → acyclic adjacency.
  const state = new Map<string, 0 | 1 | 2>(); // 0 new, 1 on stack, 2 done
  const dag = new Map<string, string[]>(order.map((id) => [id, []]));
  const topo: string[] = [];
  for (const root of order) {
    if (state.get(root)) continue;
    const stack: Array<{ id: string; i: number }> = [{ id: root, i: 0 }];
    state.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const next = out.get(top.id)!;
      if (top.i < next.length) {
        const t = next[top.i++];
        const st = state.get(t) ?? 0;
        if (st === 1) continue; // back edge: feedback wire, ignored for layering
        dag.get(top.id)!.push(t);
        if (st === 0) {
          state.set(t, 1);
          stack.push({ id: t, i: 0 });
        }
      } else {
        state.set(top.id, 2);
        topo.push(top.id);
        stack.pop();
      }
    }
  }
  topo.reverse();
  const depth = new Map<string, number>(order.map((id) => [id, 0]));
  for (const id of topo) {
    const d = depth.get(id)!;
    for (const t of dag.get(id)!) if (depth.get(t)! < d + 1) depth.set(t, d + 1);
  }
  return depth;
}

/**
 * New positions for a tidy layered layout of `ids` (default: every node except comments). The
 * top-left of the laid-out block stays where the nodes' bounding box was. Positions are integers.
 */
export function tidyLayout(
  doc: GraphDoc,
  sizes: ReadonlyMap<string, NodeSize>,
  ids?: readonly string[],
  opts: TidyOptions = {},
): Record<string, Position> {
  const columnGap = opts.columnGap ?? 90;
  const rowGap = opts.rowGap ?? 36;
  const byId = new Map<string, GraphDoc['nodes'][number]>();
  for (const n of doc.nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  const wanted = (ids ?? [...byId.keys()]).filter((id, i, all) => {
    const n = byId.get(id);
    return !!n && n.type !== COMMENT_TYPE && all.indexOf(id) === i;
  });
  if (wanted.length === 0) return {};
  const depth = layerDepths(doc, wanted);
  // Dataflow reads left → right: the app / graph outputs are the last column, graph inputs the first.
  const last = Math.max(0, ...depth.values());
  for (const id of wanted) {
    const type = byId.get(id)!.type;
    if (type === OUTPUT_TYPE || type === GRAPH_OUTPUT_TYPE) depth.set(id, last);
    else if (type === GRAPH_INPUT_TYPE) depth.set(id, 0);
  }
  const originX = Math.min(...wanted.map((id) => posOf(byId.get(id)!.position).x));
  const originY = Math.min(...wanted.map((id) => posOf(byId.get(id)!.position).y));

  const columns: string[][] = [];
  for (const id of wanted) {
    const d = depth.get(id) ?? 0;
    (columns[d] ??= []).push(id);
  }
  const dense = columns.filter((c) => c && c.length > 0);
  for (const col of dense) {
    col.sort((a, b) => {
      const pa = posOf(byId.get(a)!.position);
      const pb = posOf(byId.get(b)!.position);
      return pa.y - pb.y || pa.x - pb.x || (a < b ? -1 : a > b ? 1 : 0);
    });
  }
  const heights = dense.map((col) => col.reduce((sum, id) => sum + sizeOf(sizes, id).height, 0) + rowGap * (col.length - 1));
  const tallest = Math.max(...heights);

  const result: Record<string, Position> = {};
  let x = originX;
  dense.forEach((col, ci) => {
    let y = originY + (tallest - heights[ci]) / 2;
    let width = 0;
    for (const id of col) {
      const s = sizeOf(sizes, id);
      result[id] = { x: Math.round(x), y: Math.round(y) };
      y += s.height + rowGap;
      width = Math.max(width, s.width);
    }
    x += width + columnGap;
  });
  return result;
}

/** Space between a new node and the node it is wired to, left to right. */
const PLACE_COLUMN_GAP = 60;
/** Space kept free around a new node otherwise. */
const PLACE_ROW_GAP = 36;
/** Where a graph without any placed node begins. */
const FIRST_POSITION = 40;

/** The size of a node nobody measured: its own, else 320 wide and a header plus 24 per row of ports high. */
export function modelSize(node: GraphNode): NodeSize {
  const { size } = node;
  if (size && size.width > 0 && size.height > 0) return { width: size.width, height: size.height };
  return { width: 320, height: 120 + 24 * Math.max(node.inputs.length, node.outputs.length) };
}

/** {@link modelSize} of every node, for `tidyLayout`. */
export function modelSizes(doc: GraphDoc): Map<string, NodeSize> {
  return new Map(doc.nodes.map((n) => [n.id, modelSize(n)]));
}

/** The first y from `rect.y` down at which `rect` keeps PLACE_ROW_GAP to every rect of `taken`. */
function freeRow(taken: readonly Rect[], rect: Rect): number {
  const column = taken
    .filter((t) => t.x < rect.x + rect.width + PLACE_ROW_GAP && rect.x < t.x + t.width + PLACE_ROW_GAP)
    .sort((a, b) => a.y - b.y);
  let y = rect.y;
  for (const t of column) if (y < t.y + t.height + PLACE_ROW_GAP && t.y < y + rect.height + PLACE_ROW_GAP) y = t.y + t.height + PLACE_ROW_GAP;
  return y;
}

/**
 * Positions for the nodes `ids`; every other node counts as placed and none of them moves. Nodes wired to a placed node go
 * first, in node order:
 * - column: right of the rightmost placed source, else left of the leftmost placed target, else the left edge of the graph;
 * - row: level with the average middle of the placed nodes it is wired to, then down to the first free spot. A node
 *   without wires goes below everything.
 * When `ids` are all the nodes there are, the graph is laid out with `tidyLayout`, its comments below it.
 */
export function placeNodes(doc: GraphDoc, ids: Iterable<string>): Record<string, Position> {
  const pending = new Set(ids);
  const nodes = [...new Map([...doc.nodes].reverse().map((n) => [n.id, n])).values()].reverse(); // the first node of an id
  const sizes = modelSizes(doc);
  const out: Record<string, Position> = {};
  const placed = new Map<string, Rect>();
  const put = (id: string, at: Position) => {
    out[id] = { x: Math.round(at.x), y: Math.round(at.y) };
    placed.set(id, { ...out[id], ...sizes.get(id)! });
    pending.delete(id);
  };
  if (nodes.every((n) => pending.has(n.id))) {
    // in node order: tidyLayout sorts by position
    const listed: GraphDoc = { ...doc, nodes: nodes.map((n, i) => ({ ...n, position: { x: FIRST_POSITION, y: FIRST_POSITION + i } })) };
    for (const [id, at] of Object.entries(tidyLayout(listed, sizes))) put(id, at);
  } else {
    for (const n of nodes) if (!pending.has(n.id)) placed.set(n.id, { ...posOf(n.position), ...sizes.get(n.id)! });
  }

  const sources = new Map<string, string[]>();
  const targets = new Map<string, string[]>();
  const note = (map: Map<string, string[]>, id: string, peer: string) => map.set(id, [...(map.get(id) ?? []), peer]);
  for (const e of getEdges(doc)) {
    if (e.source.node === e.target.node) continue;
    note(sources, e.target.node, e.source.node);
    note(targets, e.source.node, e.target.node);
  }
  const rectsOf = (peers: string[] | undefined): Rect[] => [...new Set(peers)].flatMap((id) => placed.get(id) ?? []);

  while (pending.size > 0) {
    const waiting = nodes.filter((n) => pending.has(n.id));
    if (waiting.length === 0) break;
    const node = waiting.find((n) => [...(sources.get(n.id) ?? []), ...(targets.get(n.id) ?? [])].some((p) => placed.has(p))) ?? waiting[0];
    const size = sizes.get(node.id)!;
    const taken = [...placed.values()];
    const before = rectsOf(sources.get(node.id));
    const after = rectsOf(targets.get(node.id));
    const left = taken.length ? Math.min(...taken.map((r) => r.x)) : FIRST_POSITION;
    let x = left;
    if (before.length) x = Math.max(...before.map((r) => r.x + r.width)) + PLACE_COLUMN_GAP;
    else if (after.length) x = Math.min(...after.map((r) => r.x)) - PLACE_COLUMN_GAP - size.width;
    const peers = [...before, ...after];
    const y = peers.length
      ? peers.reduce((sum, r) => sum + r.y + r.height / 2, 0) / peers.length - size.height / 2
      : taken.length
        ? Math.max(...taken.map((r) => r.y + r.height)) + PLACE_ROW_GAP
        : FIRST_POSITION;
    const at = { x: Math.round(x), y: Math.round(y) };
    put(node.id, { x: at.x, y: freeRow(taken, { ...at, ...size }) });
  }
  return out;
}
