/**
 * *(maps, spec §3.2)* A **map** is a graph with `kind: map`. It holds what was thought about the app — ideas, open
 * questions, decisions — and is never compiled. Its own node type is `idea`: built in, and only inside a map. In any
 * other graph `idea` is an ordinary name, because a project may have a `nodes/idea.yaml` of its own; so no code asks for
 * the type name alone. {@link isMapNode} decides, and {@link nodeTypeIn} gives the definition that counts for a node.
 *
 * Also here: the fields of a map in a file (`kind`, `status`, `became`) and the links of `became`.
 */
import { isValidEntityName, isValidNodeId } from './names';
import {
  COMMENT_TYPE,
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  SPECIAL_TYPES,
  SUBGRAPH_TYPE,
  type GraphDoc,
  type GraphNode,
  type IdeaStatus,
  type NodeTypeDef,
} from './types';
import { getOwn } from './util';

export const MAP_KIND = 'map' as const;
export const IDEA_TYPE = 'idea';
export const IDEA_STATUSES: readonly IdeaStatus[] = ['idea', 'question', 'decision'];

/** The input every idea and every map has: what it follows from. */
export const IDEA_INPUT = 'from';
/** The output every idea and every map has: what follows from it. */
export const IDEA_OUTPUT = 'to';

/** The node types a map may hold. */
export const MAP_TYPES: readonly string[] = [IDEA_TYPE, SUBGRAPH_TYPE, COMMENT_TYPE, GRAPH_INPUT_TYPE, GRAPH_OUTPUT_TYPE];

/** The definition of `idea` inside a map. It is in code: no `nodes/idea.yaml` is seeded, and one in the project does not change it. */
export const IDEA_DEF: Readonly<NodeTypeDef> = {
  description: 'A thought about the app: an idea, an open question or a decision',
  category: 'Map',
  color: '#ffca28',
  icon: 'lightbulb',
  function: 'Holds one thought about the app: an idea, an open question or a decision.',
  approach: 'The action is the thought, in one to three plain sentences; a decision also says why.',
  deliverables: 'Nothing: a map is never compiled. `became` names the nodes and graphs the thought turned into.',
  preconditions: 'Only inside a map (a graph with `kind: map`).',
  inputs: [{ name: IDEA_INPUT, description: 'What this follows from' }],
  outputs: [{ name: IDEA_OUTPUT, description: 'What follows from this' }],
};

/** True for a map (a graph with `kind: map`). */
export function isMap(graph: Pick<GraphDoc, 'kind'> | undefined): boolean {
  return graph?.kind === MAP_KIND;
}

/** True when `node` is an idea of the map `graph`; never in a graph that is not a map. */
export function isMapNode(graph: Pick<GraphDoc, 'kind'> | undefined, node: Pick<GraphNode, 'type'>): boolean {
  return isMap(graph) && node.type === IDEA_TYPE;
}

/** The definition of node type `type` for a node in `graph`: an idea's own in a map, else the project's. */
export function nodeTypeIn(graph: Pick<GraphDoc, 'kind'> | undefined, type: string, nodeTypes: Record<string, NodeTypeDef>): NodeTypeDef | undefined {
  return isMapNode(graph, { type }) ? IDEA_DEF : getOwn(nodeTypes, type);
}

/** True for the types halugraph itself defines in `graph`: the special types, and `idea` in a map. */
export function isBuiltInType(graph: Pick<GraphDoc, 'kind'> | undefined, type: string): boolean {
  return (SPECIAL_TYPES as readonly string[]).includes(type) || isMapNode(graph, { type });
}

/** Whether a node of `type` may be in `graph`: a map takes {@link MAP_TYPES} only, any other graph every type. */
export function typeFits(graph: Pick<GraphDoc, 'kind'> | undefined, type: string): boolean {
  return !isMap(graph) || MAP_TYPES.includes(type);
}

/** Whether `caller` may call `target` as a subgraph: maps call maps, other graphs call other graphs. */
export function callFits(caller: Pick<GraphDoc, 'kind'> | undefined, target: Pick<GraphDoc, 'kind'> | undefined): boolean {
  return isMap(caller) === isMap(target);
}

/** What an idea is (absent = `idea`). */
export function ideaStatus(node: Pick<GraphNode, 'status'>): IdeaStatus {
  return node.status ?? 'idea';
}

// ---------------------------------------------------------------------------
// Links of `became`
// ---------------------------------------------------------------------------

/** What an idea became: a graph, or one node of it. */
export interface MapTarget {
  graph: string;
  node?: string;
}

/** Read `graph#node` or `graph` (`#`, because graph names may contain dots); null when it is neither. */
export function parseMapLink(link: string): MapTarget | null {
  const at = link.indexOf('#');
  const graph = at < 0 ? link : link.slice(0, at);
  if (!isValidEntityName(graph)) return null;
  if (at < 0) return { graph };
  const node = link.slice(at + 1);
  return isValidNodeId(node) ? { graph, node } : null;
}

export function formatMapLink(target: MapTarget): string {
  return target.node === undefined ? target.graph : `${target.graph}#${target.node}`;
}

/** Rewrite the `became` links of a map; the same graph when nothing changed, and always for a graph that is not a map. */
function mapLinks(graph: GraphDoc, rewrite: (target: MapTarget) => MapTarget): GraphDoc {
  if (!isMap(graph)) return graph;
  let changed = false;
  const nodes = graph.nodes.map((node) => {
    if (!node.became) return node;
    const next = node.became.map((link) => {
      const target = parseMapLink(link);
      return target ? formatMapLink(rewrite(target)) : link;
    });
    if (next.every((link, i) => link === node.became![i])) return node;
    changed = true;
    return { ...node, became: [...new Set(next)] };
  });
  return changed ? { ...graph, nodes } : graph;
}

/** After graph `from` was renamed to `to`: its links, and those to its nodes, follow. */
export function renameGraphInMapLinks(graph: GraphDoc, from: string, to: string): GraphDoc {
  return mapLinks(graph, (t) => (t.graph === from ? { ...t, graph: to } : t));
}

/** After node `from` of graph `owner` was renamed to `to`. */
export function renameNodeInMapLinks(graph: GraphDoc, owner: string, from: string, to: string): GraphDoc {
  return mapLinks(graph, (t) => (t.graph === owner && t.node === from ? { ...t, node: to } : t));
}

/** After the nodes `ids` moved from graph `from` to graph `to` with their ids (extract to subgraph). */
export function moveNodesInMapLinks(graph: GraphDoc, from: string, ids: Iterable<string>, to: string): GraphDoc {
  const moved = new Set(ids);
  return mapLinks(graph, (t) => (t.graph === from && t.node !== undefined && moved.has(t.node) ? { ...t, graph: to } : t));
}

// ---------------------------------------------------------------------------
// The fields in files
// ---------------------------------------------------------------------------

/** The keys whose value was not understood and so stayed in `extra` (see {@link settleMapNode}). */
export const MAP_NODE_KEYS = ['status', 'became'] as const;

/** `key` in `extra`: the exact spelling, else the first in another letter case. */
export function extraEntry(extra: Record<string, unknown> | undefined, key: string): { key: string; value: unknown } | null {
  if (!extra) return null;
  const found = Object.hasOwn(extra, key) ? key : Object.keys(extra).find((k) => k.toLowerCase() === key);
  return found === undefined ? null : { key: found, value: extra[found] };
}

function dropExtra(holder: { extra?: Record<string, unknown> }, key: string): void {
  if (!holder.extra || !Object.hasOwn(holder.extra, key)) return;
  delete holder.extra[key];
  if (Object.keys(holder.extra).length === 0) delete holder.extra;
}

export function isIdeaStatus(value: unknown): value is IdeaStatus {
  return typeof value === 'string' && (IDEA_STATUSES as readonly string[]).includes(value);
}

/** The links of a `became` value (one, or a list): trimmed, without empty and repeated ones. Null when it is anything else. */
export function readBecame(value: unknown): string[] | null {
  const links = new Set<string>();
  for (const item of Array.isArray(value) ? value : [value]) {
    if (typeof item !== 'string' && typeof item !== 'number') return null;
    const link = String(item).trim();
    if (link !== '') links.add(link);
  }
  return [...links];
}

/**
 * Take `kind: map` out of `extra` into the field. Any other value stays in `extra` and means nothing, so a graph that is
 * not a map is written back as it was read. MUTATES `graph` (fresh data of a reader).
 */
export function settleMapKind(graph: GraphDoc): void {
  if (!isMap(graph)) {
    delete graph.kind;
    const entry = extraEntry(graph.extra, 'kind');
    if (entry?.value !== MAP_KIND) return;
    graph.kind = MAP_KIND;
    dropExtra(graph, entry.key);
  }
  dropExtra(graph, 'kind');
}

/**
 * The same for `status` and `became` of a node in a map. A value that cannot be read stays in `extra`, so nothing the
 * user wrote is lost, and the validator reports it (`map-invalid-field`). In other graphs both are unknown keys: never
 * call it for those. MUTATES `node`.
 */
export function settleMapNode(node: GraphNode): void {
  if (node.status === undefined) {
    const entry = extraEntry(node.extra, 'status');
    if (isIdeaStatus(entry?.value)) {
      node.status = entry.value;
      dropExtra(node, entry.key);
    }
  }
  if (node.status !== undefined) dropExtra(node, 'status');
  if (node.became === undefined) {
    const entry = extraEntry(node.extra, 'became');
    const links = entry ? readBecame(entry.value) : null;
    if (entry && links?.length) {
      node.became = links;
      dropExtra(node, entry.key);
    }
  }
  if (node.became !== undefined) dropExtra(node, 'became');
}
