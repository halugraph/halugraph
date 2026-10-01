/**
 * The tutorial's scratch graph in the store: create it (with an output node `app`) when missing, and
 * delete it at the end when the user does not want to keep it. The user's other graphs are never
 * touched.
 */
import type { Store } from '../state/store';
import { OUTPUT_TYPE } from '../../shared/types';
import { ensureOutputNode, tutorialGraphDoc } from './checks';

type StoreLike = { getState(): Store };

/**
 * Make sure `graph` exists and has an output node. Returns true when the graph exists afterwards
 * (false for an invalid name / before the project is loaded).
 */
export function ensureTutorialGraph(store: StoreLike, graph: string): boolean {
  const s = store.getState();
  if (!s.ready) return false;
  const outputDef = s.nodeTypes.output?.doc;
  if (s.graphs[graph]) {
    s.updateGraph(graph, (g) => ensureOutputNode(g, outputDef));
    return true;
  }
  return s.createGraph(graph, tutorialGraphDoc(outputDef));
}

/** Unsaved changes other than the scratch graph itself. */
export function hasOtherUnsavedChanges(s: Store, graph: string): boolean {
  return (
    s.hlgDirty ||
    s.pendingDeletes.graphs.some((n) => n !== graph) ||
    s.pendingDeletes.nodes.length > 0 ||
    Object.values(s.graphs).some((g) => g.name !== graph && g.dirty) ||
    Object.values(s.nodeTypes).some((n) => n.dirty)
  );
}

export type DeleteOutcome = 'none' | 'removed' | 'saved' | 'pending';

/**
 * Delete the scratch graph. Never saved → it is simply gone ('removed'). Saved before → the delete is
 * committed right away when nothing else is unsaved ('saved'), otherwise it stays pending until the
 * user's next save ('pending') so their other work is not committed behind their back.
 */
export async function deleteTutorialGraph(store: StoreLike, graph: string): Promise<DeleteOutcome> {
  const s = store.getState();
  const g = s.graphs[graph];
  if (!g) return 'none';
  const onDisk = g.onDisk;
  const others = hasOtherUnsavedChanges(s, graph);
  s.deleteGraph(graph);
  if (!onDisk) return 'removed';
  if (others) return 'pending';
  await store.getState().save('Remove the tutorial graph');
  return 'saved';
}

/**
 * Remove the scratch graph when the user left the tutorial before patching anything: never saved and
 * nothing but App nodes in it. Leaves no trace (and no "unsaved changes" prompt). True when removed.
 */
export function discardUntouchedTutorialGraph(store: StoreLike, graph: string): boolean {
  const s = store.getState();
  const g = s.graphs[graph];
  if (!g || g.onDisk || g.doc.nodes.some((n) => n.type !== OUTPUT_TYPE)) return false;
  s.deleteGraph(graph);
  return true;
}
