/**
 * *(graphs by default, spec §7.3)* Where a graph is among the graphs that call each other: the path to it for the
 * breadcrumb, and the way up. The path is the one the user came in by (`useEntered`, this page only), as far as its calls
 * still exist, and from there the shortest one from the main graph (for a map: from `maps/main`).
 */
import { create } from 'zustand';
import { SUBGRAPH_TYPE, isMap, type GraphDoc } from '../../../shared';
import { useStore, type Store } from '../../state/store';
import { workbench } from '../../state/workbench';

/** A node that calls a graph. */
export interface Call {
  graph: string;
  node: string;
}

type Graphs = Readonly<Record<string, { doc: GraphDoc }>>;

/** The map a project's maps start from. */
const MAIN_MAP = 'maps/main';

/** By graph: the node through which the user opened it. */
export const useEntered = create<Record<string, Call>>()(() => ({}));

export function noteEntered(graph: string, by: Call): void {
  useEntered.setState({ [graph]: by });
}

const callsOf = new WeakMap<GraphDoc, { node: string; target: string }[]>();

function callsIn(graphs: Graphs, graph: string): { node: string; target: string }[] {
  if (!Object.hasOwn(graphs, graph)) return [];
  const { doc } = graphs[graph];
  let calls = callsOf.get(doc);
  if (!calls) {
    calls = doc.nodes.flatMap((n) => (n.type === SUBGRAPH_TYPE && n.graph ? [{ node: n.id, target: n.graph }] : []));
    callsOf.set(doc, calls);
  }
  return calls;
}

/** The nodes of other graphs that call `graph`. */
export function callersOf(graphs: Graphs, graph: string): Call[] {
  return Object.keys(graphs)
    .filter((name) => name !== graph)
    .flatMap((name) => callsIn(graphs, name).flatMap((c) => (c.target === graph ? [{ graph: name, node: c.node }] : [])));
}

/** The calls that lead to `graph`, the outermost first; empty when nothing leads there. No graph is in it twice. */
export function pathTo(graphs: Graphs, main: string | undefined, graph: string, entered: Readonly<Record<string, Call>>): Call[] {
  const path: Call[] = [];
  const seen = new Set([graph]);
  let at = graph;
  for (;;) {
    const by = Object.hasOwn(entered, at) ? entered[at] : undefined;
    if (!by || seen.has(by.graph) || !callsIn(graphs, by.graph).some((c) => c.node === by.node && c.target === at)) break;
    path.unshift(by);
    seen.add(by.graph);
    at = by.graph;
  }
  const start = Object.hasOwn(graphs, graph) && isMap(graphs[graph].doc) ? MAIN_MAP : main;
  if (start === undefined || seen.has(start)) return path;
  const via = new Map<string, Call>();
  const queue = [start];
  for (const from of queue) {
    for (const { node, target } of callsIn(graphs, from)) {
      if (target === start || via.has(target) || (seen.has(target) && target !== at)) continue;
      via.set(target, { graph: from, node });
      queue.push(target);
    }
  }
  for (let by = via.get(at); by; by = via.get(by.graph)) path.unshift(by);
  return path;
}

/** The node that called `graph` on its path, else any that does. */
function callingNode(s: Pick<Store, 'graphs' | 'hlg'>, graph: string): Call | undefined {
  return pathTo(s.graphs, s.hlg?.main, graph, useEntered.getState()).at(-1) ?? callersOf(s.graphs, graph)[0];
}

export const canGoUp = (graph: string): boolean => callingNode(useStore.getState(), graph) !== undefined;

/** Open the calling graph with the calling node selected and in view. */
export function goUp(graph: string): void {
  const by = callingNode(useStore.getState(), graph);
  if (by) workbench.revealNode(by.graph, by.node);
}
