/**
 * *(maps, spec §3.2)* What a map (`kind: map`) allows, for the canvas, the Inspector and the Library: the
 * definition a node has in its graph, whether a new node fits, and opening what an idea turned into.
 */
import { SUBGRAPH_TYPE, callFits, isMap, nodeTypeIn, parseMapLink, typeFits, type GraphDoc, type NodeTypeDef } from '../../shared';
import { useStore, type Store } from './store';
import { notify } from './ui';
import { workbench } from './workbench';

function docIn(s: Pick<Store, 'graphs'>, graph: string): GraphDoc | undefined {
  return Object.hasOwn(s.graphs, graph) ? s.graphs[graph].doc : undefined;
}

/** True when `graph` is a map (a selector: stable while the kind is). */
export function graphIsMap(s: Pick<Store, 'graphs'>, graph: string): boolean {
  return isMap(docIn(s, graph));
}

/** The definition of `type` for a node in `doc`: an idea of a map has halugraph's own, everything else the project's. */
export function typeDefIn(s: Pick<Store, 'nodeTypes'>, doc: GraphDoc | undefined, type: string): NodeTypeDef | undefined {
  // (one entry: this runs in render selectors, so it must not copy the whole table)
  const def = Object.hasOwn(s.nodeTypes, type) ? s.nodeTypes[type].doc : undefined;
  return nodeTypeIn(doc, type, def ? { [type]: def } : {});
}

/** Why a new node of `type` (a subgraph node: calling `target`) does not belong in `graph`, or null when it does. */
export function fitProblem(graph: string, type: string, target?: string): string | null {
  const s = useStore.getState();
  const doc = docIn(s, graph);
  if (!doc) return null;
  if (!typeFits(doc, type)) return `“${graph}” is a map: it holds ideas, questions and decisions, not “${type}” nodes. Add the node to another graph.`;
  const called = type === SUBGRAPH_TYPE && target !== undefined ? docIn(s, target) : undefined;
  if (called && !callFits(doc, called)) {
    return isMap(doc) ? `“${graph}” is a map and can only contain other maps; “${target}” is not one.` : `“${target}” is a map, and maps are never compiled: it cannot be part of “${graph}”.`;
  }
  return null;
}

/** True when a `became` link leads to a graph (and node) that exists. */
export function mapLinkExists(s: Pick<Store, 'graphs'>, link: string): boolean {
  const target = parseMapLink(link);
  const doc = target ? docIn(s, target.graph) : undefined;
  return !!doc && (target!.node === undefined || doc.nodes.some((n) => n.id === target!.node));
}

/** Open what an idea turned into: the graph, with the node selected and in view. */
export function openMapLink(link: string): void {
  const target = parseMapLink(link);
  if (!target || !mapLinkExists(useStore.getState(), link)) {
    notify(`“${link}” does not exist any more. Change the link in the Inspector.`, 'warning', { title: 'Nothing to open' });
    return;
  }
  if (target.node === undefined) workbench.openGraph(target.graph);
  else workbench.revealNode(target.graph, target.node);
}
