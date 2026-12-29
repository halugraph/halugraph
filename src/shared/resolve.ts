/**
 * Resolution: inline node type definitions and subgraph structure — the shape the agent compiles from.
 * Results are fresh plain data (safe to mutate / JSON-serialize).
 */
import { isAssetPath } from './attachments';
import { customPortFlags, declaredPorts } from './customPorts';
import { getEdges, graphInterface } from './graphQuery';
import { nodeTypeIn } from './maps';
import { CallGraph } from './subgraphs';
import {
  FREEFORM_TYPE,
  type Attachment,
  type GraphDoc,
  type GraphNode,
  type NodeTypeDef,
  type ProjectContext,
  type ResolvedAttachment,
  type ResolvedGraph,
  type ResolvedNode,
  type ResolvedPort,
  type Side,
} from './types';
import { getOwn } from './util';
import { validateGraph } from './validate';

function copy<T>(value: T): T {
  return typeof structuredClone === 'function' ? structuredClone(value) : (JSON.parse(JSON.stringify(value)) as T);
}

function definitionFor(node: GraphNode, graph: GraphDoc, ctx: ProjectContext): NodeTypeDef | null {
  if (node.type === FREEFORM_TYPE) {
    return {
      function: node.function ?? '',
      approach: node.approach ?? '',
      deliverables: node.deliverables ?? '',
      preconditions: node.preconditions ?? '',
    };
  }
  const def = nodeTypeIn(graph, node.type, ctx.nodeTypes);
  return def ? copy(def) : null;
}

/**
 * An attachment as the agent sees it (spec §12): the node's entry (fresh copy) plus the facts ctx.assets knows
 * about its file — `size`, `width` / `height`, `duration`, and `mime` when the entry has none. `a.file` is an
 * asset path (resolvedNode filters).
 */
function resolvedAttachment(a: Attachment, ctx: ProjectContext): ResolvedAttachment {
  const info = ctx.assets ? getOwn(ctx.assets, a.file) : undefined;
  const out: ResolvedAttachment = { file: a.file, name: a.name, role: a.role };
  const mime = a.mime ?? info?.mime;
  if (mime !== undefined) out.mime = mime;
  if (a.description !== undefined) out.description = a.description;
  if (a.extra !== undefined) out.extra = copy(a.extra);
  if (info) {
    for (const key of ['size', 'width', 'height', 'duration'] as const) {
      const v = info[key];
      if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    }
  }
  return out;
}

/** A fresh copy of the node whose custom ports carry `custom: true` (spec §7.3) and whose attachments carry file facts (§12). */
function resolvedNode(node: GraphNode, graph: GraphDoc, ctx: ProjectContext): ResolvedNode {
  const declared = declaredPorts(node, ctx, graph);
  const ports = (side: Side): ResolvedPort[] => {
    const flags = customPortFlags(node, side, declared);
    return copy(side === 'input' ? node.inputs : node.outputs).map((p, i) => (flags[i] ? { ...p, custom: true } : p));
  };
  const { attachments, ...rest } = node;
  const resolved: ResolvedNode = { ...copy(rest), inputs: ports('input'), outputs: ports('output'), definition: definitionFor(node, graph, ctx) };
  // only real asset paths reach the agent: anything else (`../../.ssh/id_rsa`) is left out, and the graph's
  // diagnostics carry `invalid-attachment-path` for it (with the attachment's name)
  const safe = (attachments ?? []).filter((a) => a && isAssetPath(a.file));
  if (safe.length) resolved.attachments = safe.map((a) => resolvedAttachment(a, ctx));
  return resolved;
}

function resolveWith(name: string, ctx: ProjectContext, calls: CallGraph): ResolvedGraph {
  const graph = getOwn(ctx.graphs, name);
  if (!graph) throw new Error(`unknown graph: ${name}`);
  const nodes: ResolvedNode[] = graph.nodes.map((n) => resolvedNode(n, graph, ctx));
  return {
    name,
    ...(graph.kind ? { kind: graph.kind } : {}),
    description: graph.description ?? '',
    nodes,
    edges: getEdges(graph),
    interface: graphInterface(graph),
    dependencies: calls.dependencies(name),
    diagnostics: validateGraph(graph, name, ctx),
  };
}

/**
 * Resolve one graph (no recursion into subgraphs' bodies): each node gets its `definition`,
 * its custom ports `custom: true` (spec §7.3), its attachments with file facts from ctx.assets (§12; only
 * those whose file is an asset path — the rest are reported as invalid-attachment-path; omitted when none),
 * (freeform nodes: an inline NodeTypeDef built from the node's own function/approach/… fields;
 * unknown types: null), edges, interface, transitive `dependencies`, and validator diagnostics for this graph.
 * Throws Error(`unknown graph: <name>`) when the graph does not exist.
 */
export function resolveGraph(name: string, ctx: ProjectContext): ResolvedGraph {
  return resolveWith(name, ctx, new CallGraph(ctx));
}

/** resolveGraph + `subgraphs` map with every transitive dependency resolved (cycles cut, never infinite). */
export function resolveProjectGraph(name: string, ctx: ProjectContext): ResolvedGraph {
  const calls = new CallGraph(ctx);
  const root = resolveWith(name, ctx, calls);
  const subgraphs: Record<string, ResolvedGraph> = {};
  for (const dep of root.dependencies) subgraphs[dep] = resolveWith(dep, ctx, calls);
  return { ...root, subgraphs };
}
