/**
 * GraphDoc → xyflow nodes / edges (spec §7.3). The canvas is controlled from the store: node objects
 * are tiny (`data = { graph, nodeId }`) and node components read their GraphNode from the store.
 *
 * Both converters cache their output per id: an object is only rebuilt when its inputs changed
 * (GraphNode reference, selection, measured size, …). Shared graph ops share untouched nodes, so a
 * drag frame rebuilds only the dragged nodes and xyflow re-renders only those. A rebuilt node keeps its
 * `data` object, so the memoized node components (and their bodies) skip a move or a (de)selection.
 */
import type { Edge as FlowEdge, Node as FlowNode } from '@xyflow/react';
import {
  COMMENT_TYPE,
  FREEFORM_TYPE,
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  OUTPUT_TYPE,
  SUBGRAPH_TYPE,
  getEdges,
  isMapNode,
  type Edge,
  type GraphDoc,
  type GraphNode,
  type PortRef,
} from '../../../shared';
import { handleId } from './handles';

/** xyflow node type (component) per special kind. */
export type HlgNodeKind = 'hlg' | 'hlgOutput' | 'hlgSubgraph' | 'hlgComment' | 'hlgGraphInput' | 'hlgGraphOutput' | 'hlgFreeform' | 'hlgIdea';

/** Node data: just enough for the component to find its GraphNode in the store. */
export type HlgNodeData = { graph: string; nodeId: string };
export type HlgFlowNode = FlowNode<HlgNodeData, HlgNodeKind>;

export type HlgEdgeData = { color: string; sourceNode: string; targetNode: string };
export type HlgFlowEdge = FlowEdge<HlgEdgeData, 'hlg'>;

export interface Size {
  width: number;
  height: number;
}

/** Default size of a comment without `size`. */
export const COMMENT_DEFAULT_SIZE: Size = { width: 260, height: 140 };
/** Minimum size of a resized comment. */
export const COMMENT_MIN_SIZE: Size = { width: 120, height: 60 };

const KINDS: Record<string, HlgNodeKind> = {
  [OUTPUT_TYPE]: 'hlgOutput',
  [SUBGRAPH_TYPE]: 'hlgSubgraph',
  [COMMENT_TYPE]: 'hlgComment',
  [GRAPH_INPUT_TYPE]: 'hlgGraphInput',
  [GRAPH_OUTPUT_TYPE]: 'hlgGraphOutput',
  [FREEFORM_TYPE]: 'hlgFreeform',
};

/** The xyflow node type of a GraphNode type in `graph` (`idea` is special in a map only). */
export function nodeKind(type: string, graph?: Pick<GraphDoc, 'kind'>): HlgNodeKind {
  if (isMapNode(graph, { type })) return 'hlgIdea';
  return Object.prototype.hasOwnProperty.call(KINDS, type) ? KINDS[type] : 'hlg';
}

export interface NodeConvertOptions {
  graph: string;
  selected: ReadonlySet<string>;
  /** Last measured size per node id (keeps xyflow from re-measuring rebuilt nodes). */
  measured: ReadonlyMap<string, Size>;
  /** *(by touch)* Only selected nodes can be dragged: a finger that starts on any other node pans. */
  touch?: boolean;
}

interface NodeCacheEntry {
  src: GraphNode;
  graph: string;
  kind: HlgNodeKind;
  selected: boolean;
  measured: Size | undefined;
  touch: boolean;
  out: HlgFlowNode;
}

function commentSize(node: GraphNode): Size {
  const w = node.size?.width;
  const h = node.size?.height;
  return {
    width: Number.isFinite(w) && (w as number) > 0 ? Math.max(COMMENT_MIN_SIZE.width, w as number) : COMMENT_DEFAULT_SIZE.width,
    height: Number.isFinite(h) && (h as number) > 0 ? Math.max(COMMENT_MIN_SIZE.height, h as number) : COMMENT_DEFAULT_SIZE.height,
  };
}

function buildNode(node: GraphNode, kind: HlgNodeKind, selected: boolean, measured: Size | undefined, data: HlgNodeData, touch: boolean): HlgFlowNode {
  const p = node.position;
  const out: HlgFlowNode = {
    id: node.id,
    type: kind,
    position: p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : { x: 0, y: 0 },
    data,
    selected,
  };
  if (kind === 'hlgComment') {
    const size = commentSize(node);
    out.width = size.width;
    out.height = size.height;
    out.zIndex = -1;
    out.ariaLabel = `Comment ${node.id}`;
  } else {
    out.ariaLabel = `${node.label?.trim() || node.id} (${node.type})`;
  }
  if (touch) out.draggable = selected;
  if (measured) out.measured = { width: measured.width, height: measured.height };
  return out;
}

/**
 * A node converter with its own cache (one per editor). Nodes that repeat an earlier id are skipped
 * (xyflow requires unique ids; the validator reports the duplicate).
 */
export function createNodeConverter(): (doc: GraphDoc, opts: NodeConvertOptions) => HlgFlowNode[] {
  let cache = new Map<string, NodeCacheEntry>();
  return (doc, opts) => {
    const touch = opts.touch ?? false;
    const next = new Map<string, NodeCacheEntry>();
    const out: HlgFlowNode[] = [];
    for (const node of doc.nodes) {
      if (next.has(node.id)) continue;
      const selected = opts.selected.has(node.id);
      const measured = opts.measured.get(node.id);
      const kind = nodeKind(node.type, doc);
      const prev = cache.get(node.id);
      let entry: NodeCacheEntry;
      if (prev && prev.src === node && prev.graph === opts.graph && prev.kind === kind && prev.selected === selected && prev.touch === touch && sameSize(prev.measured, measured)) {
        entry = prev;
      } else {
        // keep `data` while it means the same node: the node components are memoized on it, so a drag
        // frame or a selection change re-renders xyflow's wrapper only, not the node body
        const data = prev && prev.graph === opts.graph ? prev.out.data : { graph: opts.graph, nodeId: node.id };
        entry = { src: node, graph: opts.graph, kind, selected, measured, touch, out: buildNode(node, kind, selected, measured, data, touch) };
      }
      next.set(node.id, entry);
      out.push(entry.out);
    }
    cache = next;
    return out;
  };
}

function sameSize(a: Size | undefined, b: Size | undefined): boolean {
  if (a === b) return true;
  return !!a && !!b && a.width === b.width && a.height === b.height;
}

export interface EdgeConvertOptions {
  selected: ReadonlySet<string>;
  /** Wire color by source node id. */
  colorOf: (sourceNodeId: string) => string;
  /** Port whose wires are being carried by a bulk rewire (rendered faded). */
  pickedUp?: PortRef | null;
  /** *(by touch)* A finger that starts on a wire, which is a wide target then, pans. */
  touch?: boolean;
}

interface EdgeCacheEntry {
  touch: boolean;
  selected: boolean;
  color: string;
  picked: boolean;
  out: HlgFlowEdge;
}

function touches(e: Edge, p: PortRef | null | undefined): boolean {
  if (!p) return false;
  return p.side === 'output' ? e.source.node === p.node && e.source.index === p.index : e.target.node === p.node && e.target.index === p.index;
}

const edgesOfDoc = new WeakMap<GraphDoc, Edge[]>();

/** getEdges, memoized per doc reference. */
export function edgesOf(doc: GraphDoc): Edge[] {
  let edges = edgesOfDoc.get(doc);
  if (!edges) {
    edges = getEdges(doc);
    edgesOfDoc.set(doc, edges);
  }
  return edges;
}

/** An edge converter with its own cache (one per editor). */
export function createEdgeConverter(): (doc: GraphDoc, opts: EdgeConvertOptions) => HlgFlowEdge[] {
  let cache = new Map<string, EdgeCacheEntry>();
  return (doc, opts) => {
    const touch = opts.touch ?? false;
    const next = new Map<string, EdgeCacheEntry>();
    const out: HlgFlowEdge[] = [];
    for (const e of edgesOf(doc)) {
      const selected = opts.selected.has(e.id);
      const color = opts.colorOf(e.source.node);
      const picked = touches(e, opts.pickedUp);
      const prev = cache.get(e.id);
      let entry: EdgeCacheEntry;
      if (prev && prev.selected === selected && prev.color === color && prev.picked === picked && prev.touch === touch) {
        entry = prev;
      } else {
        const edge: HlgFlowEdge = {
          id: e.id,
          type: 'hlg',
          source: e.source.node,
          target: e.target.node,
          sourceHandle: handleId('output', e.source.index),
          targetHandle: handleId('input', e.target.index),
          selected,
          data: { color, sourceNode: e.source.node, targetNode: e.target.node },
          ariaLabel: `Wire from ${e.source.node} to ${e.target.node}`,
        };
        // xyflow marks every edge `nopan`; the attributes it lets us add come after its class name
        if (touch) edge.domAttributes = { className: `react-flow__edge react-flow__edge-hlg${selected ? ' selected' : ''}${picked ? ' hlg-picked' : ''}` } as HlgFlowEdge['domAttributes'];
        if (picked) edge.className = 'hlg-picked';
        entry = { selected, color, picked, touch, out: edge };
      }
      next.set(e.id, entry);
      out.push(entry.out);
    }
    cache = next;
    return out;
  };
}

const nodeIndexOfDoc = new WeakMap<GraphDoc, Map<string, GraphNode>>();

/** id → first node with that id, memoized per doc reference (O(1) lookups for node components). */
export function nodeIndex(doc: GraphDoc): Map<string, GraphNode> {
  let index = nodeIndexOfDoc.get(doc);
  if (!index) {
    index = new Map();
    for (const n of doc.nodes) if (!index.has(n.id)) index.set(n.id, n);
    nodeIndexOfDoc.set(doc, index);
  }
  return index;
}

/**
 * Handles with at least one wire, per node, as a sorted comma-separated key (e.g. "in:0,out:1") —
 * a primitive, so a zustand selector returning it only re-renders a node when its own wiring changed.
 */
export function connectedHandlesKey(doc: GraphDoc, nodeId: string): string {
  return connectedIndex(doc).get(nodeId) ?? '';
}

const connectedOfDoc = new WeakMap<GraphDoc, Map<string, string>>();

function connectedIndex(doc: GraphDoc): Map<string, string> {
  let index = connectedOfDoc.get(doc);
  if (index) return index;
  const sets = new Map<string, Set<string>>();
  const add = (node: string, h: string) => {
    let s = sets.get(node);
    if (!s) sets.set(node, (s = new Set()));
    s.add(h);
  };
  for (const e of edgesOf(doc)) {
    add(e.source.node, handleId('output', e.source.index));
    add(e.target.node, handleId('input', e.target.index));
  }
  index = new Map([...sets].map(([node, s]) => [node, [...s].sort().join(',')]));
  connectedOfDoc.set(doc, index);
  return index;
}
