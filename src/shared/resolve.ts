/**
 * Resolution: inline node type definitions and subgraph structure — the shape the agent compiles from.
 */
import type { ProjectContext, ResolvedGraph } from './types';
import { notImplemented } from './notImplemented';

/**
 * Resolve one graph (no recursion into subgraphs' bodies): each node gets its `definition`
 * (freeform nodes: an inline NodeTypeDef built from the node's own function/approach/… fields;
 * unknown types: null), edges, interface, transitive `dependencies`, and validator diagnostics for this graph.
 * Throws Error(`unknown graph: <name>`) when the graph does not exist.
 */
export function resolveGraph(name: string, ctx: ProjectContext): ResolvedGraph {
  return notImplemented('resolveGraph', name, ctx);
}

/** resolveGraph + `subgraphs` map with every transitive dependency resolved (cycles cut, never infinite). */
export function resolveProjectGraph(name: string, ctx: ProjectContext): ResolvedGraph {
  return notImplemented('resolveProjectGraph', name, ctx);
}
