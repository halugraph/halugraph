/**
 * Pure logic behind the Inspector panel (spec §7.4): what to show for the current selection, node id
 * validation, port / wire descriptions, subgraph interface checks, alignment math, small text helpers.
 * No React, no store access — everything here is unit-tested in model.test.ts.
 */
import {
  COMMENT_TYPE,
  FREEFORM_TYPE,
  GRAPH_INPUT_TYPE,
  GRAPH_OUTPUT_TYPE,
  OUTPUT_TYPE,
  MAP_KIND,
  SUBGRAPH_TYPE,
  createNode,
  getEdges,
  isValidNodeId,
  parseLink,
  resolvePortIndex,
  sanitizeNodeIdBase,
  uniqueName,
  type Diagnostic,
  type GraphDoc,
  type GraphInterface,
  type GraphNode,
  type Port,
  type Position,
  type Side,
} from '../../../shared';
import { deepEqual } from '../../state/equal';

// ---------------------------------------------------------------------------
// What the Inspector shows
// ---------------------------------------------------------------------------

export type InspectorView =
  | { kind: 'loading' }
  | { kind: 'none' }
  | { kind: 'graph'; graph: string }
  | { kind: 'node'; graph: string; nodeId: string }
  | { kind: 'multi'; graph: string; nodeIds: string[] };

export interface InspectorInput {
  ready: boolean;
  activeGraph: string | null;
  selection: { graph: string | null; nodes: string[] };
  graphs: Record<string, { doc: GraphDoc }>;
}

/**
 * The Inspector follows the focused graph editor (`activeGraph`), or the selection's graph when no
 * editor is focused. Selected ids that no longer exist are ignored (e.g. right after a delete).
 */
export function inspectorView(s: InspectorInput): InspectorView {
  if (!s.ready) return { kind: 'loading' };
  const graph = s.activeGraph ?? s.selection.graph;
  if (graph === null || !Object.hasOwn(s.graphs, graph)) return { kind: 'none' };
  const doc = s.graphs[graph].doc;
  const ids = s.selection.graph === graph && s.selection.nodes.length > 0 ? liveIds(doc, s.selection.nodes) : [];
  if (ids.length === 0) return { kind: 'graph', graph };
  if (ids.length === 1) return { kind: 'node', graph, nodeId: ids[0] };
  return { kind: 'multi', graph, nodeIds: ids };
}

const idCache = new WeakMap<GraphDoc, Set<string>>();

/** The node ids of a graph (cached per doc version). */
function idsOf(doc: GraphDoc): Set<string> {
  let ids = idCache.get(doc);
  if (!ids) {
    ids = new Set(doc.nodes.map((n) => n.id));
    idCache.set(doc, ids);
  }
  return ids;
}

/** Selected ids that exist in `doc`, de-duplicated, in selection order (linear in both sizes). */
function liveIds(doc: GraphDoc, selected: readonly string[]): string[] {
  if (selected.length === 1) return doc.nodes.some((n) => n.id === selected[0]) ? [selected[0]] : [];
  const present = idsOf(doc);
  return [...new Set(selected)].filter((id) => present.has(id));
}

// ---------------------------------------------------------------------------
// Node ids
// ---------------------------------------------------------------------------

/**
 * Selected ids after an undo / redo: renames keep a node at its place in the node list, so an id that
 * vanished follows the node now at its place — when the node count and that node's type are unchanged
 * and its id is new. Anything else is left alone. Same array back when nothing changed.
 */
export function followRenames(before: GraphDoc, after: GraphDoc, ids: readonly string[]): readonly string[] {
  if (before === after || before.nodes.length !== after.nodes.length) return ids;
  const now = idsOf(after);
  const was = idsOf(before);
  let changed = false;
  const next = ids.map((id) => {
    if (now.has(id)) return id;
    const i = before.nodes.findIndex((n) => n.id === id);
    const there = i >= 0 ? after.nodes[i] : undefined;
    if (!there || there.type !== before.nodes[i].type || was.has(there.id)) return id;
    changed = true;
    return there.id;
  });
  return changed ? next : ids;
}

export type IdCheck = { ok: true; id: string } | { ok: false; message: string; suggestion?: string };

function describeBadChars(id: string): string {
  if (/\s/.test(id)) return 'Ids can’t contain spaces.';
  if (id.includes('.')) return 'Ids can’t contain a dot — dots separate node and port in wires (osc1.frequency).';
  const bad = [...new Set(Array.from(id).filter((ch) => !/^[A-Za-z0-9_-]$/.test(ch)))];
  return `Only letters, digits, _ and - are allowed (not ${bad.map((c) => `“${c}”`).join(' ')}).`;
}

/**
 * Validate a node id typed by the user (surrounding whitespace is ignored). Ok for the node's own id
 * and for free, valid ids; otherwise a human message and, when possible, a valid free suggestion.
 */
export function checkNodeId(input: string, graph: GraphDoc, currentId: string): IdCheck {
  const id = input.trim();
  if (id === '') return { ok: false, message: 'An id is required.' };
  if (id === currentId) return { ok: true, id };
  const taken = graph.nodes.map((n) => n.id).filter((n) => n !== currentId);
  if (id === '__proto__') return { ok: false, message: '“__proto__” is reserved — pick another id.' };
  if (!isValidNodeId(id)) {
    const message = /^[0-9-]/.test(id) ? 'Ids must start with a letter or _.' : describeBadChars(id);
    const fixed = freeId(sanitizeNodeIdBase(id), taken);
    return isValidNodeId(fixed) ? { ok: false, message, suggestion: fixed } : { ok: false, message };
  }
  if (taken.includes(id)) return { ok: false, message: `Another node already uses “${id}”.`, suggestion: freeId(id, taken) };
  return { ok: true, id };
}

/** `id` when free, else the next free number: slider1 → slider2 (not slider12), osc → osc2. */
function freeId(id: string, taken: readonly string[]): string {
  const set = new Set(taken);
  if (!set.has(id)) return id;
  const m = /^(.*?[^0-9])([0-9]+)$/.exec(id);
  if (!m) return uniqueName(id, set);
  for (let n = Number(m[2]) + 1; ; n++) if (!set.has(`${m[1]}${n}`)) return `${m[1]}${n}`;
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/** Characters (code points) and whitespace-separated words. */
export function textStats(text: string): { chars: number; words: number } {
  const trimmed = text.trim();
  return { chars: Array.from(text).length, words: trimmed === '' ? 0 : trimmed.split(/\s+/).length };
}

// ---------------------------------------------------------------------------
// Ports & wires
// ---------------------------------------------------------------------------

/** How a port is shown: its name, or "(unnamed #i)". */
export function portDisplayName(port: Port, index: number): string {
  return port.name.trim() === '' ? `(unnamed #${index})` : port.name;
}

export interface WireInfo {
  /** The link string as stored on this port. */
  link: string;
  /** What to show: the link text. */
  label: string;
  /** The resolved peer port (on the opposite side); null for dangling / malformed links. */
  peer: { node: string; index: number } | null;
}

/** The wires of one port, resolved against the graph (in stored order). */
export function portWires(graph: GraphDoc, nodeId: string, side: Side, index: number): WireInfo[] {
  const node = graph.nodes.find((n) => n.id === nodeId);
  const port = node ? (side === 'input' ? node.inputs : node.outputs)[index] : undefined;
  if (!port) return [];
  return port.connection.map((link) => {
    const parsed = parseLink(link);
    const peerNode = parsed ? graph.nodes.find((n) => n.id === parsed.node) : undefined;
    const peerIndex = parsed && peerNode ? resolvePortIndex(side === 'input' ? peerNode.outputs : peerNode.inputs, parsed.port) : -1;
    return { link, label: link, peer: peerNode && peerIndex >= 0 ? { node: peerNode.id, index: peerIndex } : null };
  });
}

const LAYOUT_KEYS = new Set(['position', 'size']);

/**
 * True when two versions of a node differ at most in layout (position / size). Other fields are
 * compared structurally (graph ops copy the ports of a node they touch, even for a move).
 */
export function sameIgnoringLayout(a: GraphNode, b: GraphNode): boolean {
  if (a === b) return true;
  const ra = a as unknown as Record<string, unknown>; // plain data: compare fields generically
  const rb = b as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
  for (const k of keys) if (!LAYOUT_KEYS.has(k) && ra[k] !== rb[k] && !deepEqual(ra[k], rb[k])) return false;
  return true;
}

const structureCache = new WeakMap<GraphDoc, string>();

/**
 * What the Inspector needs to know about the rest of a graph (to resolve wires and interfaces):
 * node ids, types, labels and port names — not positions, actions or links. Cached per doc version.
 */
export function structureKey(graph: GraphDoc): string {
  let key = structureCache.get(graph);
  if (key === undefined) {
    key = `${graph.kind ?? ''}${JSON.stringify(graph.nodes.map((n) => [n.id, n.type, n.label ?? null, n.inputs.map((p) => p.name), n.outputs.map((p) => p.name)]))}`;
    structureCache.set(graph, key);
  }
  return key;
}

const selectionCache = new WeakMap<GraphDoc, Map<string, string>>();

/**
 * What the multiple-selection view shows about its nodes — id, type, label and whether it has a
 * position — as a primitive, so dragging the selection (positions only) changes nothing. Cached per
 * doc version and selection.
 */
export function selectionKey(graph: GraphDoc, ids: readonly string[]): string {
  let perDoc = selectionCache.get(graph);
  if (!perDoc) {
    perDoc = new Map();
    selectionCache.set(graph, perDoc);
  }
  const cacheKey = ids.join('\u0000');
  let key = perDoc.get(cacheKey);
  if (key === undefined) {
    const byId = new Map(graph.nodes.map((n) => [n.id, n] as const));
    key = JSON.stringify(ids.map((id) => byId.get(id)).filter((n) => n !== undefined).map((n) => [n.id, n.type, n.label ?? null, n.position !== undefined]));
    perDoc.set(cacheKey, key);
  }
  return key;
}

const wireCache = new WeakMap<GraphDoc, number>();

/** Number of wires in a graph (cached per doc version). */
export function wireCount(graph: GraphDoc): number {
  let n = wireCache.get(graph);
  if (n === undefined) {
    n = getEdges(graph).length;
    wireCache.set(graph, n);
  }
  return n;
}

/**
 * Remove one dangling link (naming a node or port that does not exist) from a port. Real wires are
 * left alone — they go through `disconnect`, which updates both ends. Pure: returns the same
 * reference when there is nothing to remove; untouched nodes / ports are shared, `Port.extra` kept.
 */
export function removeDanglingLink(graph: GraphDoc, nodeId: string, side: Side, index: number, link: string): GraphDoc {
  const at = graph.nodes.findIndex((n) => n.id === nodeId);
  if (at < 0) return graph;
  const node = graph.nodes[at];
  const ports = side === 'input' ? node.inputs : node.outputs;
  const port = ports[index];
  if (!port || !port.connection.includes(link)) return graph;
  if (portWires(graph, nodeId, side, index).some((w) => w.link === link && w.peer !== null)) return graph;
  const nextPorts = ports.map((p, i) => (i === index ? { ...p, connection: p.connection.filter((l) => l !== link) } : p));
  const nextNode: GraphNode = side === 'input' ? { ...node, inputs: nextPorts } : { ...node, outputs: nextPorts };
  return { ...graph, nodes: graph.nodes.map((n, i) => (i === at ? nextNode : n)) };
}

// ---------------------------------------------------------------------------
// Selections
// ---------------------------------------------------------------------------

/** Node types in a selection with their counts, most frequent first (ties by name). */
export function typeSummary(nodes: ReadonlyArray<{ type: string }>): Array<{ type: string; count: number }> {
  const counts = new Map<string, number>();
  for (const n of nodes) counts.set(n.type, (counts.get(n.type) ?? 0) + 1);
  return [...counts]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
}

/**
 * New positions that align the selected nodes' left (x) or top (y) edges with the outermost one.
 * Nodes without a position are left alone; fewer than two positioned nodes → no change ({}).
 */
export function alignPositions(graph: GraphDoc, ids: string[], edge: 'left' | 'top'): Record<string, Position> {
  const wanted = new Set(ids);
  const nodes = graph.nodes.filter((n) => wanted.has(n.id) && n.position);
  if (nodes.length < 2) return {};
  const key = edge === 'left' ? 'x' : 'y';
  const target = Math.min(...nodes.map((n) => n.position![key]));
  return Object.fromEntries(nodes.map((n) => [n.id, { ...n.position!, [key]: target }]));
}

// ---------------------------------------------------------------------------
// Subgraphs
// ---------------------------------------------------------------------------

export interface PortMismatch {
  /** Interface ports the node lacks (inputs then outputs). */
  missing: string[];
  /** Node ports the interface does not have. */
  extra: string[];
  /** Same names, different order. */
  reordered: boolean;
}

/** How a subgraph node's ports differ from its target's interface (null when they match, like the validator). */
export function subgraphMismatch(node: GraphNode, iface: GraphInterface): PortMismatch | null {
  const same = (ports: Port[], specs: { name: string }[]) => ports.length === specs.length && ports.every((p, i) => p.name === specs[i].name);
  if (same(node.inputs, iface.inputs) && same(node.outputs, iface.outputs)) return null;
  const missing: string[] = [];
  const extra: string[] = [];
  for (const [ports, specs] of [
    [node.inputs, iface.inputs],
    [node.outputs, iface.outputs],
  ] as const) {
    const have = ports.map((p) => p.name);
    const want = specs.map((s) => s.name);
    missing.push(...want.filter((n) => !have.includes(n)));
    extra.push(...have.filter((n) => !want.includes(n)));
  }
  return { missing, extra, reordered: missing.length === 0 && extra.length === 0 };
}

/** Folder part of a graph name ("" at the root). */
export function graphFolder(name: string): string {
  const i = name.lastIndexOf('/');
  return i < 0 ? '' : name.slice(0, i);
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Subgraph targets grouped by folder (root first, then folders A→Z), without `current`. */
export function graphOptions(names: string[], current: string): Array<{ folder: string; graphs: string[] }> {
  const groups = new Map<string, string[]>();
  for (const name of names) {
    if (name === current) continue;
    const folder = graphFolder(name);
    groups.set(folder, [...(groups.get(folder) ?? []), name]);
  }
  return [...groups]
    .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : byName(a, b)))
    .map(([folder, graphs]) => ({ folder, graphs: graphs.sort(byName) }));
}

/** A fresh graph for "New graph…" of a subgraph node: one graph-input and one graph-output; *(maps)* in a map an empty map. */
export function newSubgraphDoc(inMap = false): GraphDoc {
  if (inMap) return { kind: MAP_KIND, description: '', nodes: [] };
  const input = createNode(GRAPH_INPUT_TYPE, undefined, { existingIds: [], position: { x: 80, y: 120 } });
  const output = createNode(GRAPH_OUTPUT_TYPE, undefined, { existingIds: [input.id], position: { x: 480, y: 120 } });
  return { description: '', nodes: [input, output] };
}

// ---------------------------------------------------------------------------
// Presentation helpers
// ---------------------------------------------------------------------------

const SPECIAL_LABELS: Record<string, string> = {
  [OUTPUT_TYPE]: 'App',
  [FREEFORM_TYPE]: 'Freeform',
  [GRAPH_INPUT_TYPE]: 'Graph input',
  [GRAPH_OUTPUT_TYPE]: 'Graph output',
  [SUBGRAPH_TYPE]: 'Subgraph',
  [COMMENT_TYPE]: 'Comment',
};

/** Badge text for the special node types (null for library types). */
export function specialKind(type: string): string | null {
  return Object.hasOwn(SPECIAL_LABELS, type) ? SPECIAL_LABELS[type] : null;
}

const PLACEHOLDERS: Array<[RegExp, string]> = [
  [/^output$/, 'Describe the whole app — e.g. “A dark, full-screen synth: the keyboard at the bottom, the visualizer filling the rest.”'],
  [/^comment$/, 'Write a note for yourself or collaborators — markdown works.'],
  [/^subgraph$/, 'e.g. “The second voice: one octave up, a little quieter.”'],
  [/^graph-input$/, 'What comes in here — e.g. “The pitch to play, in Hz.”'],
  [/^graph-output$/, 'What goes out here — e.g. “The finished audio signal, ready for the speakers.”'],
  [/^freeform$/, 'What this particular node does — e.g. “Show the webcam as green ASCII art, 30 frames a second.”'],
  [/^ui\//, 'e.g. “A big round knob labelled Cutoff, 50–5000 Hz, that glows while you turn it.”'],
  [/^audio\//, 'e.g. “A warm, slightly detuned saw bass — one octave below the keyboard.”'],
  [/^graphics\//, 'e.g. “Slow swirling neon plasma that ripples wherever the mouse moves.”'],
  [/^media\//, 'e.g. “Loop the dropped audio file and start playing as soon as it is loaded.”'],
  [/^(math|logic)\//, 'e.g. “Map the slider’s 0–1 value to 200–2000 Hz on a logarithmic curve.”'],
  [/^time\//, 'e.g. “Tick 4 times per beat at 120 BPM, only while the toggle is on.”'],
  [/^data\//, 'e.g. “Remember the last 10 values and output their average.”'],
];

/** Placeholder for the action editor: what to write, with an example that fits the type. */
export function actionPlaceholder(type: string): string {
  for (const [re, text] of PLACEHOLDERS) if (re.test(type)) return text;
  return 'Describe what this node should do in plain words — e.g. “Count the clicks and show the total in big friendly digits.”';
}

/** True when the graph has an `output` node (it can be compiled as an app). */
export function hasOutputNode(graph: GraphDoc): boolean {
  return graph.nodes.some((n) => n.type === OUTPUT_TYPE);
}

const SEVERITY_RANK: Record<Diagnostic['severity'], number> = { error: 0, warning: 1, info: 2 };

/** Problems of one graph (optionally one node of it), errors first (stable within a severity). */
export function problemsFor(problems: Diagnostic[], graph: string, node?: string): Diagnostic[] {
  return problems
    .filter((p) => p.graph === graph && (node === undefined || p.node === node))
    .map((p, i) => ({ p, i }))
    .sort((a, b) => SEVERITY_RANK[a.p.severity] - SEVERITY_RANK[b.p.severity] || a.i - b.i)
    .map(({ p }) => p);
}

/** True when two problem lists show the same thing (id, severity, message, location — in order). */
export function sameProblems(a: readonly Diagnostic[], b: readonly Diagnostic[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((p, i) => {
    const q = b[i];
    return (
      p.id === q.id &&
      p.severity === q.severity &&
      p.message === q.message &&
      p.code === q.code &&
      p.source === q.source &&
      p.graph === q.graph &&
      p.node === q.node &&
      p.nodeType === q.nodeType &&
      deepEqual(p.port, q.port)
    );
  });
}
