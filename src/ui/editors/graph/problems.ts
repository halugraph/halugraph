/**
 * Diagnostics per node for the canvas badges (spec §7.3): UI validation ∪ agent/server diagnostics
 * (selectors.allProblems), indexed by graph + node. The index is memoized on the input arrays and
 * keeps the previous array for a node whose problems did not change, so a zustand selector that
 * returns it only re-renders the nodes whose problems changed.
 */
import type { Diagnostic, ServerState } from '../../../shared';
import { allProblems } from '../../state/selectors';

const EMPTY: Diagnostic[] = [];

function key(graph: string, node: string): string {
  return `${graph}\u0000${node}`;
}

function sameProblems(a: Diagnostic[], b: Diagnostic[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].message !== b[i].message || a[i].severity !== b[i].severity) return false;
  }
  return true;
}

export interface ProblemIndex {
  byNode: Map<string, Diagnostic[]>;
  byGraph: Map<string, Diagnostic[]>;
}

/** Group problems by graph+node and by graph. Arrays equal to `prev`'s are reused. */
export function buildProblemIndex(problems: readonly Diagnostic[], prev?: ProblemIndex): ProblemIndex {
  const byNode = new Map<string, Diagnostic[]>();
  const byGraph = new Map<string, Diagnostic[]>();
  for (const d of problems) {
    if (!d.graph) continue;
    let g = byGraph.get(d.graph);
    if (!g) byGraph.set(d.graph, (g = []));
    g.push(d);
    if (!d.node) continue;
    const k = key(d.graph, d.node);
    let list = byNode.get(k);
    if (!list) byNode.set(k, (list = []));
    list.push(d);
  }
  if (prev) {
    for (const [k, list] of byNode) {
      const old = prev.byNode.get(k);
      if (old && sameProblems(old, list)) byNode.set(k, old);
    }
    for (const [k, list] of byGraph) {
      const old = prev.byGraph.get(k);
      if (old && sameProblems(old, list)) byGraph.set(k, old);
    }
  }
  return { byNode, byGraph };
}

let memo: { validation: Diagnostic[]; server: Diagnostic[] | undefined; index: ProblemIndex } | null = null;

/** The index for the current store data (memoized on the validation / server diagnostics arrays). */
export function problemIndexFor(validation: Diagnostic[], server: ServerState | null): ProblemIndex {
  const serverDiags = server?.diagnostics;
  if (memo && memo.validation === validation && memo.server === serverDiags) return memo.index;
  const index = buildProblemIndex(allProblems(validation, server), memo?.index);
  memo = { validation, server: serverDiags, index };
  return index;
}

/** Problems of one node (a stable empty array when there are none). */
export function nodeProblems(validation: Diagnostic[], server: ServerState | null, graph: string, node: string): Diagnostic[] {
  return problemIndexFor(validation, server).byNode.get(key(graph, node)) ?? EMPTY;
}

/** Problems of one graph (any node or none). */
export function graphProblems(validation: Diagnostic[], server: ServerState | null, graph: string): Diagnostic[] {
  return problemIndexFor(validation, server).byGraph.get(graph) ?? EMPTY;
}

/** Worst severity first, then by message. */
export function sortProblems(list: readonly Diagnostic[]): Diagnostic[] {
  const rank = { error: 0, warning: 1, info: 2 } as const;
  return [...list].sort((a, b) => rank[a.severity] - rank[b.severity] || a.message.localeCompare(b.message));
}
