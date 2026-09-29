/**
 * Resolution: inline node type definitions and subgraph structure — the shape the agent compiles from.
 * Results are fresh plain data (safe to mutate / JSON-serialize).
 */
import { customPortFlags, declaredPorts } from './customPorts';
import { getEdges, graphInterface } from './graphQuery';
import { CallGraph } from './subgraphs';
import { FREEFORM_TYPE, type GraphNode, type NodeTypeDef, type ProjectContext, type ResolvedGraph, type ResolvedNode, type ResolvedPort, type Side } from './types';
import { getOwn } from './util';
import { validateGraph } from './validate';

function copy<T>(value: T): T {
  return typeof structuredClone === 'function' ? structuredClone(value) : (JSON.parse(JSON.stringify(value)) as T);
}

function definitionFor(node: GraphNode, ctx: ProjectContext): NodeTypeDef | null {
  if (node.type === FREEFORM_TYPE) {
    return {
      function: node.function ?? '',
      approach: node.approach ?? '',
      deliverables: node.deliverables ?? '',
      preconditions: node.preconditions ?? '',
    };
  }
  const def = getOwn(ctx.nodeTypes, node.type);
  return def ? copy(def) : null;
}

/** A fresh copy of the node whose custom ports carry `custom: true` (spec §7.3). */
function resolvedNode(node: GraphNode, ctx: ProjectContext): ResolvedNode {
  const declared = declaredPorts(node, ctx);
  const ports = (side: Side): ResolvedPort[] => {
    const flags = customPortFlags(node, side, declared);
    return copy(side === 'input' ? node.inputs : node.outputs).map((p, i) => (flags[i] ? { ...p, custom: true } : p));
  };
  return { ...copy(node), inputs: ports('input'), outputs: ports('output'), definition: definitionFor(node, ctx) };
}

function resolveWith(name: string, ctx: ProjectContext, calls: CallGraph): ResolvedGraph {
  const graph = getOwn(ctx.graphs, name);
  if (!graph) throw new Error(`unknown graph: ${name}`);
  const nodes: ResolvedNode[] = graph.nodes.map((n) => resolvedNode(n, ctx));
  return {
    name,
    description: graph.description ?? '',
    nodes,
    edges: getEdges(graph),
    interface: graphInterface(graph),
    dependencies: calls.dependencies(name),
    diagnostics: validateGraph(graph, name, ctx),
  };
}

/**
 * Resolve one graph (no recursion into subgraphs' bodies): each node gets its `definition`
 * and its custom ports `custom: true` (spec §7.3),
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
