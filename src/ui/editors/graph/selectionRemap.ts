/**
 * Keep the selection pointing at existing nodes when a graph changes under it — mainly undo / redo of
 * a node rename (the doc goes back to the old id while `store.selection` still names the new one), but
 * also agent edits reloaded from disk and undoing an add.
 *
 * A selected id that vanished is mapped to a node that appeared in the same change when exactly one
 * candidate looks the same apart from its id (type, position, label, action, port names) — that is a
 * rename. Otherwise the id is dropped. Wires are remapped through the renamed node ids.
 */
import type { GraphDoc, GraphNode } from '../../../shared';
import { edgesOf, nodeIndex } from './convert';

export interface SelectionIds {
  nodes: readonly string[];
  edges: readonly string[];
}

/** Everything that identifies a node except its id and its wires. */
function signature(n: GraphNode): string {
  return JSON.stringify([n.type, n.position?.x ?? null, n.position?.y ?? null, n.label ?? '', n.action, n.graph ?? '', n.inputs.map((p) => p.name), n.outputs.map((p) => p.name)]);
}

/** Old id → new id for the nodes renamed between `prev` and `next` (unambiguous matches only). */
function renamedIds(prev: GraphDoc, next: GraphDoc): Map<string, string> {
  const prevIdx = nodeIndex(prev);
  const nextIdx = nodeIndex(next);
  const appeared = new Map<string, string[]>();
  for (const n of next.nodes) {
    if (prevIdx.has(n.id)) continue;
    const sig = signature(n);
    appeared.set(sig, [...(appeared.get(sig) ?? []), n.id]);
  }
  const vanished = new Map<string, string[]>();
  for (const n of prev.nodes) {
    if (nextIdx.has(n.id)) continue;
    const sig = signature(n);
    vanished.set(sig, [...(vanished.get(sig) ?? []), n.id]);
  }
  const out = new Map<string, string>();
  for (const [sig, olds] of vanished) {
    const news = appeared.get(sig);
    if (olds.length === 1 && news?.length === 1) out.set(olds[0], news[0]);
  }
  return out;
}

/**
 * The selection after `prev` became `next`, or null when every selected id still exists (nothing to do).
 * Order is kept; ids never repeat.
 */
export function remapSelection(prev: GraphDoc, next: GraphDoc, sel: SelectionIds): { nodes: string[]; edges: string[] } | null {
  if (prev === next) return null;
  const nextNodes = nodeIndex(next);
  // (called on every doc change, e.g. each drag frame: no wire work unless wires are selected)
  const nextEdges = new Set(sel.edges.length ? edgesOf(next).map((e) => e.id) : []);
  if (sel.nodes.every((id) => nextNodes.has(id)) && sel.edges.every((id) => nextEdges.has(id))) return null;

  const renames = renamedIds(prev, next);
  const nodes: string[] = [];
  for (const id of sel.nodes) {
    const to = nextNodes.has(id) ? id : renames.get(id);
    if (to !== undefined && !nodes.includes(to)) nodes.push(to);
  }
  const prevEdges = new Map(edgesOf(prev).map((e) => [e.id, e]));
  const edges: string[] = [];
  for (const id of sel.edges) {
    let to: string | undefined = nextEdges.has(id) ? id : undefined;
    const e = to === undefined ? prevEdges.get(id) : undefined;
    if (e) {
      const s = renames.get(e.source.node) ?? e.source.node;
      const t = renames.get(e.target.node) ?? e.target.node;
      const candidate = `${s}.${e.source.index}->${t}.${e.target.index}`;
      if (nextEdges.has(candidate)) to = candidate;
    }
    if (to !== undefined && !edges.includes(to)) edges.push(to);
  }
  return { nodes, edges };
}
