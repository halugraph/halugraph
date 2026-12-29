/**
 * Explorer actions over the store: create / rename / move / duplicate / delete graphs and node
 * types, set the main graph, usages. Every mutation validates first (tree.ts `checkName`) and returns
 * an artist-friendly error message instead of throwing. Deletes and renames stay pending until Save.
 */
import { createNode, emptyNodeType } from '../../../shared';
import { lastSegment } from '../../../shared/names';
import { isMapNode } from '../../../shared/maps';
import { OUTPUT_TYPE, SPECIAL_TYPES, SUBGRAPH_TYPE, type GraphDoc, type NodeTypeDef } from '../../../shared/types';
import { useStore, type DocState, type GraphState, type Store } from '../../state/store';
import { notify, showDialog } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { checkName, parentPath, uniqueChildName } from './tree';
import { say } from '../../brand';

export type EntityKind = 'graph' | 'node';

export const ENTITY_WHAT: Record<EntityKind, 'graph' | 'node type'> = { graph: 'graph', node: 'node type' };

type DocsView = Pick<Store, 'graphs' | 'nodeTypes' | 'pendingDeletes'>;

const BUILTIN_TYPES: ReadonlySet<string> = new Set(SPECIAL_TYPES);

/**
 * The special core node types (output, freeform, graph-input, graph-output, subgraph, comment):
 * halugraph and the compiler rely on their exact names, so the Explorer never renames or deletes them.
 */
export function isBuiltinType(name: string): boolean {
  return BUILTIN_TYPES.has(name);
}

/** Why a doc cannot be renamed / moved / deleted, or null when it can. */
export function lockedReason(kind: EntityKind, name: string): string | null {
  return kind === 'node' && isBuiltinType(name) ? say`“${name}” is built into halugraph — it can’t be renamed, moved or deleted.` : null;
}

/** Names of the live docs of a kind (pending deletes are hidden). */
export function entityNames(s: DocsView, kind: EntityKind): string[] {
  const pending = new Set(kind === 'graph' ? s.pendingDeletes.graphs : s.pendingDeletes.nodes);
  return Object.keys(kind === 'graph' ? s.graphs : s.nodeTypes).filter((n) => !pending.has(n));
}

/** Names of the docs of a kind deleted but not saved yet. */
export function pendingNames(s: DocsView, kind: EntityKind): string[] {
  return kind === 'graph' ? s.pendingDeletes.graphs : s.pendingDeletes.nodes;
}

/** A new graph with just the App (`output`) node — the starting point of an application. */
export function newAppGraphDoc(outputDef?: NodeTypeDef): GraphDoc {
  return { description: '', nodes: [createNode(OUTPUT_TYPE, outputDef, { id: 'app', position: { x: 480, y: 160 } })] };
}

/** A new node type with guiding text in the four core fields and one input / one output. */
export function newNodeTypeDoc(): NodeTypeDef {
  return {
    ...emptyNodeType(),
    description: '',
    function: 'What is this node for? One or two sentences — e.g. “Shows the incoming number as a big glowing counter.”\n',
    approach: 'How should it work? Browser APIs or libraries to use, the look and feel, edge cases.\n',
    deliverables: 'What must it produce? For each output port: what flows out and when. What the user sees or hears.\n',
    preconditions: 'What does it need to work? Required inputs, value ranges, permissions (microphone, camera, MIDI), nodes it must be wired to.\n',
    inputs: [{ name: 'in' }],
    outputs: [{ name: 'out' }],
  };
}

/** Open the editor of a doc. */
export function openEntity(kind: EntityKind, name: string): void {
  if (kind === 'graph') workbench.openGraph(name);
  else workbench.openNodeType(name);
}

/**
 * Create a graph (empty, or an app graph with an output node) or a node type (template) and open
 * it. Returns an error message, or null on success.
 */
export function createEntity(kind: EntityKind, name: string, variant: 'empty' | 'app' = 'empty'): string | null {
  const s = useStore.getState();
  const err = checkName(name, entityNames(s, kind), ENTITY_WHAT[kind], { pending: pendingNames(s, kind) });
  if (err) return err;
  const ok =
    kind === 'graph'
      ? s.createGraph(name, variant === 'app' ? newAppGraphDoc(s.nodeTypes[OUTPUT_TYPE]?.doc) : undefined)
      : s.createNodeType(name, newNodeTypeDoc());
  if (!ok) return `Could not create the ${ENTITY_WHAT[kind]} “${name}”.`;
  openEntity(kind, name);
  return null;
}

/** Rename one doc (references in graphs follow). Returns an error message or null. */
export function renameEntity(kind: EntityKind, from: string, to: string): string | null {
  if (from === to) return null;
  const s = useStore.getState();
  const err = checkName(to, entityNames(s, kind), ENTITY_WHAT[kind], { ignore: [from], pending: pendingNames(s, kind) });
  if (err) return err;
  const ok = kind === 'graph' ? s.renameGraph(from, to) : s.renameNodeType(from, to);
  return ok ? null : `Could not rename “${from}” to “${to}”.`;
}

/** Apply a rename plan (folder rename / move). Stops at the first failure and reports it. */
export function applyRenames(kind: EntityKind, pairs: ReadonlyArray<readonly [string, string]>): string | null {
  for (const [from, to] of pairs) {
    const s = useStore.getState();
    const ok = kind === 'graph' ? s.renameGraph(from, to) : s.renameNodeType(from, to);
    if (!ok) return `Could not move “${from}” to “${to}”.`;
  }
  return null;
}

/** Duplicate a doc next to itself ("name-copy", "name-copy2", …). Returns the new name or null. */
export function duplicateEntity(kind: EntityKind, name: string): string | null {
  const s = useStore.getState();
  const copyName = uniqueChildName(parentPath(name), `${lastSegment(name)}-copy`, entityNames(s, kind));
  // A deep copy keeps the duplicate independent of the original.
  if (kind === 'graph') {
    const src = s.graphs[name]?.doc;
    return src && s.createGraph(copyName, structuredClone(src)) ? copyName : null;
  }
  const src = s.nodeTypes[name]?.doc;
  return src && s.createNodeType(copyName, structuredClone(src)) ? copyName : null;
}

export interface Usage {
  graph: string;
  /** Ids of the nodes that use it. */
  nodes: string[];
}

/** Graphs (and node ids) using a node type. The ideas of a map do not use the project's own type of that name. */
export function usagesOfType(graphs: Record<string, GraphState>, type: string): Usage[] {
  const out: Usage[] = [];
  for (const [graph, g] of Object.entries(graphs)) {
    const nodes = g.doc.nodes.filter((n) => n.type === type && !isMapNode(g.doc, n)).map((n) => n.id);
    if (nodes.length) out.push({ graph, nodes });
  }
  return out.sort((a, b) => a.graph.localeCompare(b.graph));
}

/** Graphs (and subgraph node ids) calling `graph` as a subgraph. */
export function usagesOfGraph(graphs: Record<string, GraphState>, graph: string): Usage[] {
  const out: Usage[] = [];
  for (const [name, g] of Object.entries(graphs)) {
    if (name === graph) continue;
    const nodes = g.doc.nodes.filter((n) => n.type === SUBGRAPH_TYPE && n.graph === graph).map((n) => n.id);
    if (nodes.length) out.push({ graph: name, nodes });
  }
  return out.sort((a, b) => a.graph.localeCompare(b.graph));
}

/** Make `name` the main graph (what Compile builds by default). Saved with the next Save. */
export function setMainGraph(name: string): void {
  useStore.getState().setHlg({ main: name });
}

const code = (s: string) => `\`${s.replace(/`/g, 'ˋ')}\``;

function listNames(names: string[], max = 8): string {
  const shown = names.slice(0, max).map(code).join(', ');
  return names.length > max ? `${shown} and ${names.length - max} more` : shown;
}

function usageLine(kind: EntityKind, names: string[]): string {
  const s = useStore.getState();
  const lines: string[] = [];
  if (kind === 'graph') {
    if (s.hlg?.main && names.includes(s.hlg.main)) lines.push(`⚠️ ${code(s.hlg.main)} is the **main graph** (what Compile builds) — choose another main graph afterwards.`);
    const callers = names.flatMap((n) => usagesOfGraph(s.graphs, n)).filter((u) => !names.includes(u.graph));
    if (callers.length) lines.push(`Used as a subgraph in ${listNames([...new Set(callers.map((u) => u.graph))])}.`);
  } else {
    const uses = names.flatMap((n) => usagesOfType(s.graphs, n));
    const count = uses.reduce((a, u) => a + u.nodes.length, 0);
    if (count) lines.push(`⚠️ ${count} node${count === 1 ? '' : 's'} in ${listNames([...new Set(uses.map((u) => u.graph))])} use${count === 1 ? 's' : ''} it — they will show as unknown types.`);
  }
  return lines.length ? `\n\n${lines.join('\n\n')}` : '';
}

/**
 * Ask, then delete a doc or every doc in a folder (pending until Save). The toast offers Undo.
 * Resolves true when something was deleted.
 */
export async function deleteWithConfirm(kind: EntityKind, target: { kind: 'leaf' | 'folder'; path: string }): Promise<boolean> {
  const what = ENTITY_WHAT[kind];
  const all = entityNames(useStore.getState(), kind);
  const names = target.kind === 'leaf' ? all.filter((n) => n === target.path) : all.filter((n) => n.startsWith(`${target.path}/`));
  if (names.length === 0) return false;
  const plural = `${what}${names.length === 1 ? '' : 's'}`;
  const markdown =
    (target.kind === 'leaf'
      ? `Delete the ${what} ${code(target.path)}?`
      : `Delete the folder ${code(target.path)} and the ${names.length} ${plural} in it (${listNames(names)})?`) +
    ' The file is removed when you save — the old version stays in the History (git).' +
    usageLine(kind, names);
  const res = await showDialog({
    title: target.kind === 'leaf' ? `Delete ${what}?` : 'Delete folder?',
    markdown,
    actions: ['Cancel', 'Delete'],
  });
  if (res.action !== 'Delete') return false;
  const s = useStore.getState();
  const saved: DocState<GraphDoc | NodeTypeDef>[] = names.flatMap((n) => {
    const st = kind === 'graph' ? s.graphs[n] : s.nodeTypes[n];
    return st ? [st] : [];
  });
  for (const n of names) {
    if (kind === 'graph') useStore.getState().deleteGraph(n);
    else useStore.getState().deleteNodeType(n);
  }
  const undo = () => {
    const clashes = restoreDocs(kind, saved);
    if (clashes.length) notify(`Could not restore ${listNames(clashes)}: a ${what} with that name already exists.`, 'warning', { title: 'Undo delete' });
  };
  const label = target.kind === 'leaf' ? `${what} “${target.path}”` : `folder “${target.path}” (${names.length} ${plural})`;
  notify(`Deleted ${label}. Save to remove the file${names.length === 1 ? '' : 's'}.`, 'info', { actions: [{ label: 'Undo', run: undo }] });
  return true;
}

/**
 * Put deleted docs back (the delete toast's Undo). A doc whose delete is still pending comes back
 * exactly as it was — clean, on disk, with its undo history — and leaves `pendingDeletes`, so deleting
 * it again still removes the file on Save. (Re-creating it with createGraph would mark it "new", and a
 * second delete would then leave the file on disk.) A doc whose delete was already saved comes back as
 * unsaved, so the next Save writes the file again. Names taken in the meantime are left alone and
 * returned.
 */
export function restoreDocs(kind: EntityKind, docs: ReadonlyArray<DocState<GraphDoc | NodeTypeDef>>): string[] {
  const clashes: string[] = [];
  useStore.setState((s) => {
    const current: Record<string, unknown> = kind === 'graph' ? s.graphs : s.nodeTypes;
    const pending = kind === 'graph' ? s.pendingDeletes.graphs : s.pendingDeletes.nodes;
    const back: Record<string, DocState<GraphDoc | NodeTypeDef>> = {};
    for (const st of docs) {
      if (Object.hasOwn(current, st.name)) {
        clashes.push(st.name);
        continue;
      }
      const stillPending = pending.includes(st.name);
      // Saved in the meantime: the file is gone, so the doc is new again.
      back[st.name] = !st.onDisk || stillPending ? st : { ...st, onDisk: false, dirty: true, file: undefined, conflict: false };
    }
    const names = Object.keys(back);
    if (names.length === 0) return s;
    const rest = pending.filter((n) => !names.includes(n));
    // The records were taken from this store for this kind (see deleteWithConfirm), so they have its shape.
    return kind === 'graph'
      ? { graphs: { ...s.graphs, ...(back as Record<string, GraphState>) }, pendingDeletes: { ...s.pendingDeletes, graphs: rest } }
      : { nodeTypes: { ...s.nodeTypes, ...(back as Record<string, DocState<NodeTypeDef>>) }, pendingDeletes: { ...s.pendingDeletes, nodes: rest } };
  });
  return clashes;
}
