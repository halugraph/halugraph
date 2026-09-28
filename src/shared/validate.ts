/**
 * Validation → Diagnostic[] (source "validator"). Diagnostic ids are deterministic:
 * `validator:<code>:<graph|nodeType>:<node>:<side><index>` (missing parts empty) so the UI can diff lists.
 *
 * Graph checks (code → severity):
 *  - duplicate-node-id (error), invalid-node-id (error), missing-type (error: node has empty type)
 *  - unknown-type (error: nodes/<type> not found; special types are always known if present in nodeTypes OR in SPECIAL_TYPES)
 *  - malformed-link (error), dangling-link (error: node or port not found),
 *    wrong-direction (error: an input links to an input, or output to output)
 *  - asymmetric-link (warning: link present on one side only)
 *  - duplicate-port-name (error: two ports on the same side share a non-empty name)
 *  - subgraph-missing-graph (error), subgraph-unknown-graph (error), subgraph-recursion (error: cycle through subgraphs),
 *    subgraph-port-mismatch (warning: node ports differ from the target graph's interface)
 *  - graph-port-unnamed (warning: graph-input/graph-output without a usable port name),
 *    graph-port-duplicate (error: two graph-inputs (or outputs) with the same name)
 *  - freeform-empty (warning: freeform node without function)
 *  - empty-action (info: non-special, non-comment node with empty action)
 *  - no-output (warning: the MAIN graph has no `output` node), multiple-outputs (warning: >1 output node in one graph)
 *  - output-in-subgraph (warning: an `output` node inside a graph that is used as a subgraph)
 *  - unconnected-output-node (warning: output node with no incoming wires)
 * Node type checks: node-type-no-function (warning), node-type-duplicate-port (error), invalid-name (error).
 */
import type { Diagnostic, GraphDoc, NodeTypeDef, ProjectContext } from './types';
import { notImplemented } from './notImplemented';

export function validateGraph(graph: GraphDoc, name: string, ctx: ProjectContext): Diagnostic[] {
  return notImplemented('validateGraph', graph, name, ctx);
}

export function validateNodeType(def: NodeTypeDef, name: string): Diagnostic[] {
  return notImplemented('validateNodeType', def, name);
}

/** All graphs + all node types + project-level checks (main graph exists: code "missing-main", error). Sorted: errors first, then by graph/nodeType, node. */
export function validateProject(ctx: ProjectContext): Diagnostic[] {
  return notImplemented('validateProject', ctx);
}

/** Graph names that (transitively) call `name` as a subgraph. */
export function graphUsers(ctx: ProjectContext, name: string): string[] {
  return notImplemented('graphUsers', ctx, name);
}

/** Every subgraph cycle in the project, each as a list of graph names (first repeated at the end). */
export function findSubgraphCycles(ctx: ProjectContext): string[][] {
  return notImplemented('findSubgraphCycles', ctx);
}

/** Node types referenced by a graph (direct only), sorted unique. */
export function typesUsedBy(graph: GraphDoc): string[] {
  return notImplemented('typesUsedBy', graph);
}
