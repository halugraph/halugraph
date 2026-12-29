/**
 * Pure graph checks and edits for the tutorial's scratch graph: what the step predicates look for
 * ("is there a ui/button?", "is button.clicked wired to label.text?") and the edits behind "Do it for
 * me". No store, no DOM — everything takes and returns GraphDocs (shared ops only).
 */
import { addNode, connect, createNode, getEdges, suggestNodeId, updateNode } from '../../shared';
import type { GraphDoc, GraphNode, NodeTypeDef, Position } from '../../shared/types';
import { OUTPUT_TYPE } from '../../shared/types';
import { say } from '../brand';

/** Name of the scratch graph the tutorial patches in (the user's graphs stay untouched). */
export const TUTORIAL_GRAPH = 'tutorial';
/** Description of a fresh scratch graph — how the tutorial recognizes its own graph. */
const OWN_DESCRIPTION = 'Scratch graph of the halugraph tutorial — safe to delete.';
export const SCRATCH_DESCRIPTION = say(OWN_DESCRIPTION);
/** Id of the output node in a fresh tutorial graph. */
export const APP_NODE_ID = 'app';
export const BUTTON_TYPE = 'ui/button';
export const LABEL_TYPE = 'ui/label';
/** The action the tutorial suggests for the label. */
export const LABEL_ACTION = 'Show how many times the button was clicked';

const APP_ACTION =
  'A playful click counter: one big round button and, right under it, a huge number that counts the clicks. ' +
  'Centred on a dark background with one bright accent colour.';

/** Standard ports of the seeded node types, used when the project lacks (or changed) a definition. */
const FALLBACK_DEFS: Record<string, NodeTypeDef> = {
  [OUTPUT_TYPE]: fallbackDef(['content', 'title', 'style', 'url', 'description'], []),
  [BUTTON_TYPE]: fallbackDef(['label', 'enabled'], ['element', 'clicked', 'pressed']),
  [LABEL_TYPE]: fallbackDef(['text'], ['element']),
};

/** Where the App node of a fresh tutorial graph goes. */
const APP_POSITION: Position = { x: 460, y: 160 };

/** Where "Do it for me" puts new nodes, relative to the App node: left of it, button above label. */
const OFFSETS: Record<string, Position> = {
  [BUTTON_TYPE]: { x: -300, y: -70 },
  [LABEL_TYPE]: { x: -300, y: 110 },
};

/** Position for a new node of `type` next to the graph's App node (undefined for other types). */
export function tutorialNodePosition(doc: GraphDoc, type: string): Position | undefined {
  const offset = OFFSETS[type];
  if (!offset) return undefined;
  const app = nodesOfType(doc, OUTPUT_TYPE)[0]?.position ?? APP_POSITION;
  return { x: app.x + offset.x, y: app.y + offset.y };
}

function fallbackDef(inputs: string[], outputs: string[]): NodeTypeDef {
  return {
    function: '',
    approach: '',
    deliverables: '',
    preconditions: '',
    inputs: inputs.map((name) => ({ name })),
    outputs: outputs.map((name) => ({ name })),
  };
}

/** The project's definition when it declares ports, else the standard one. */
function usableDef(type: string, def: NodeTypeDef | undefined): NodeTypeDef | undefined {
  if (def && ((def.inputs?.length ?? 0) > 0 || (def.outputs?.length ?? 0) > 0)) return def;
  return FALLBACK_DEFS[type] ?? def;
}

/** A fresh tutorial graph: one output node `app` with an action describing the tiny app. */
export function tutorialGraphDoc(outputDef: NodeTypeDef | undefined): GraphDoc {
  const app = createNode(OUTPUT_TYPE, usableDef(OUTPUT_TYPE, outputDef), {
    id: APP_NODE_ID,
    position: APP_POSITION,
    action: APP_ACTION,
  });
  return {
    description: SCRATCH_DESCRIPTION,
    nodes: [app],
  };
}

/** True for the tutorial's own scratch graph (recognized by its description). */
export function isScratchGraph(doc: GraphDoc | undefined): boolean {
  // *(brands)* also one made before the site had its brand, or on another site
  return !!doc && (doc.description === SCRATCH_DESCRIPTION || doc.description === OWN_DESCRIPTION);
}

/**
 * Name of the scratch graph to patch in: `tutorial`, unless the user has a graph of their own by
 * that name (in any letter case — one file on macOS / Windows); then `tutorial-2`, `tutorial-3`, …
 * The tutorial never takes over a graph it did not create.
 */
export function scratchGraphName(graphs: Readonly<Record<string, { doc: GraphDoc } | undefined>>): string {
  const names = Object.keys(graphs);
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? TUTORIAL_GRAPH : `${TUTORIAL_GRAPH}-${i}`;
    const lower = candidate.toLowerCase();
    const taken = names.filter((n) => n.toLowerCase() === lower);
    if (taken.length === 0) return candidate;
    if (taken.length === 1 && taken[0] === candidate && isScratchGraph(graphs[candidate]?.doc)) return candidate;
  }
}

/** Nodes of `type` (empty for a missing graph). */
export function nodesOfType(doc: GraphDoc | undefined, type: string): GraphNode[] {
  return doc ? doc.nodes.filter((n) => n.type === type) : [];
}

/** True when the graph has a node of `type`. */
export function hasNodeOfType(doc: GraphDoc | undefined, type: string): boolean {
  return nodesOfType(doc, type).length > 0;
}

/** Id of the first output node, or null. */
export function outputNodeId(doc: GraphDoc | undefined): string | null {
  return nodesOfType(doc, OUTPUT_TYPE)[0]?.id ?? null;
}

/** One end of a wire, by node type and port name. */
export interface PortEnd {
  type: string;
  port: string;
}

/** True when some node of `from.type` has its output `from.port` wired to input `to.port` of a node of `to.type`. */
export function hasWire(doc: GraphDoc | undefined, from: PortEnd, to: PortEnd): boolean {
  if (!doc) return false;
  const byId = new Map(doc.nodes.map((n) => [n.id, n] as const));
  return getEdges(doc).some((e) => {
    const src = byId.get(e.source.node);
    const dst = byId.get(e.target.node);
    return (
      src?.type === from.type &&
      dst?.type === to.type &&
      src.outputs[e.source.index]?.name === from.port &&
      dst.inputs[e.target.index]?.name === to.port
    );
  });
}

/** True when a label has a non-blank action. */
export function labelHasAction(doc: GraphDoc | undefined): boolean {
  return nodesOfType(doc, LABEL_TYPE).some((n) => n.action.trim() !== '');
}

/** Id of a selected label of `graph`, or null. */
export function selectedLabel(doc: GraphDoc | undefined, selection: { graph: string | null; nodes: string[] }, graph: string): string | null {
  if (!doc || selection.graph !== graph) return null;
  const labels = new Set(nodesOfType(doc, LABEL_TYPE).map((n) => n.id));
  return selection.nodes.find((id) => labels.has(id)) ?? null;
}

/** Add an output node (`app`, or a free id) when the graph has none. Same reference when it has one. */
export function ensureOutputNode(doc: GraphDoc, outputDef: NodeTypeDef | undefined): GraphDoc {
  if (outputNodeId(doc)) return doc;
  const ids = doc.nodes.map((n) => n.id);
  const id = ids.includes(APP_NODE_ID) ? suggestNodeId(APP_NODE_ID, ids) : APP_NODE_ID;
  const app = createNode(OUTPUT_TYPE, usableDef(OUTPUT_TYPE, outputDef), { id, position: APP_POSITION, action: APP_ACTION });
  return addNode(doc, app);
}

/** Add one node of `type` unless the graph already has one (same reference then). */
export function addTutorialNode(doc: GraphDoc, type: string, def: NodeTypeDef | undefined): GraphDoc {
  if (hasNodeOfType(doc, type)) return doc;
  const node = createNode(type, usableDef(type, def), {
    existingIds: doc.nodes.map((n) => n.id),
    position: tutorialNodePosition(doc, type),
  });
  return addNode(doc, node);
}

function findPort(doc: GraphDoc, end: PortEnd, side: 'inputs' | 'outputs'): { node: string; index: number } | null {
  for (const n of nodesOfType(doc, end.type)) {
    const index = n[side].findIndex((p) => p.name === end.port);
    if (index >= 0) return { node: n.id, index };
  }
  return null;
}

/** Wire the first matching output port to the first matching input port (same reference when impossible or already wired). */
export function wirePorts(doc: GraphDoc, from: PortEnd, to: PortEnd): GraphDoc {
  if (hasWire(doc, from, to)) return doc;
  const a = findPort(doc, from, 'outputs');
  const b = findPort(doc, to, 'inputs');
  if (!a || !b) return doc;
  return connect(doc, a, b);
}

/** Give the first label without an action the `text` action (same reference when every label has one). */
export function setLabelAction(doc: GraphDoc, text: string): GraphDoc {
  if (labelHasAction(doc)) return doc;
  const label = nodesOfType(doc, LABEL_TYPE)[0];
  return label ? updateNode(doc, label.id, { action: text }) : doc;
}
