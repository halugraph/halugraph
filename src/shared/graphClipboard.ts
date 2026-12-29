/**
 * Copy / paste of nodes (re-exported from graph.ts). The clipboard payload is plain JSON so the UI can
 * put it on the system clipboard (also as YAML text) and read it back from untrusted input.
 */
import { coerceGraphNode } from './coerce';
import { Draft, SIDES, portsOf, relinkNode } from './graphDraft';
import { parseLink } from './links';
import { suggestNodeId } from './names';
import { isMap } from './maps';
import type { GraphDoc, GraphNode, Position, Side } from './types';

/** Serializable clipboard payload for copy/paste. */
export interface ClipboardData {
  halugraphClipboard: 1;
  nodes: GraphNode[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Copy of `node` whose links are mapped through `keep` (null drops a link; results are de-duplicated). */
function filterLinks(node: GraphNode, keep: (link: string, side: Side) => string | null): GraphNode {
  const mapSide = (side: Side) =>
    portsOf(node, side).map((p) => {
      const connection: string[] = [];
      for (const l of p.connection) {
        const next = keep(l, side);
        if (next !== null && !connection.includes(next)) connection.push(next);
      }
      return { ...p, connection };
    });
  return { ...node, inputs: mapSide('input'), outputs: mapSide('output') };
}

/**
 * Copy nodes (graph order, first node per id). The copies keep only wires between selected nodes: links to
 * nodes outside the selection and dangling links (which would only multiply on paste) are dropped.
 * The payload is fresh JSON-like data (see coerce.ts), independent of the graph. *(maps)* `status` and `became` go
 * along from a map and arrive in a map only.
 */
export function copyNodes(graph: GraphDoc, ids: string[]): ClipboardData {
  const wanted = new Set(ids);
  const d = new Draft(graph);
  const nodes: GraphNode[] = [];
  graph.nodes.forEach((n, i) => {
    if (!wanted.has(n.id) || d.indexOf(n.id) !== i) return;
    const inside = filterLinks(n, (l, side) => {
      const peer = d.resolve(l, side);
      return peer && wanted.has(peer.node) ? l : null;
    });
    nodes.push(coerceGraphNode(inside, isMap(graph))!);
  });
  return { halugraphClipboard: 1, nodes };
}

/** True when `value` looks like a ClipboardData payload. */
export function isClipboardData(value: unknown): value is ClipboardData {
  return isRecord(value) && value.halugraphClipboard === 1 && Array.isArray(value.nodes);
}

function finiteOr0(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

/**
 * Paste: nodes get fresh unique ids (via suggestNodeId-style numbering of their original id's base,
 * i.e. the id without trailing digits: "slider3" → "slider1", "slider2", …), internal links are rewritten
 * to the new ids, positions are offset by `offset` (a missing position counts as 0,0; a non-finite offset
 * component as 0). Returns the new graph and new ids (clipboard order).
 *
 * The payload is untrusted: entries without a string id are skipped, the rest are coerced like the YAML
 * reader does (coerceGraphNode), links to nodes outside the clipboard and links that do not resolve among
 * the pasted nodes are dropped, and the remaining ones are respelled canonically. Dangling links already in
 * the graph that name a pasted id become real wires (as with addNode). Malformed payloads paste nothing.
 */
export function pasteNodes(
  graph: GraphDoc,
  clip: ClipboardData,
  offset: Position,
): { graph: GraphDoc; ids: string[] } {
  if (!isClipboardData(clip)) return { graph, ids: [] };
  const taken = new Set(graph.nodes.map((n) => n.id));
  const idMap = new Map<string, string>();
  const incoming: { node: GraphNode; id: string }[] = [];
  for (const raw of clip.nodes) {
    if (!isRecord(raw) || typeof raw.id !== 'string') continue;
    const node = coerceGraphNode(raw, isMap(graph))!;
    const id = suggestNodeId(node.id.replace(/\d+$/, ''), taken);
    taken.add(id);
    if (!idMap.has(node.id)) idMap.set(node.id, id);
    incoming.push({ node, id });
  }
  if (incoming.length === 0) return { graph, ids: [] };
  const d = new Draft(graph);
  const dx = finiteOr0(offset?.x);
  const dy = finiteOr0(offset?.y);
  for (const { node, id } of incoming) {
    const relinked = filterLinks(node, (l) => {
      const target = idMap.get(parseLink(l)?.node ?? '');
      return target === undefined ? null : relinkNode(l, target);
    });
    const position = { x: (node.position?.x ?? 0) + dx, y: (node.position?.y ?? 0) + dy };
    d.append({ ...relinked, id, position });
  }
  const ids = incoming.map((e) => e.id);
  // now that every pasted node exists, drop the links that still do not resolve (bad port names / sides)
  for (const id of ids) {
    const node = d.get(id)!;
    for (const side of SIDES) {
      portsOf(node, side).forEach((port, pi) => {
        const keep = port.connection.filter((l) => d.resolve(l, side) !== null);
        if (keep.length !== port.connection.length) portsOf(d.edit(id)!, side)[pi].connection = keep;
      });
    }
  }
  d.settleLinks(new Set(ids));
  return { graph: d.finish(), ids };
}
