/**
 * The text typed in a graph's Source view that is not in the graph yet (spec §7.3), by graph name. It outlives the view:
 * a hidden or closed graph shows it again. {@link applyDraft} puts it into the graph and merges what changed there since
 * the typing began; when the two do not fit, nothing changes, the draft is marked `clash`, and whatever saves asks first
 * (`commands/overwrite.ts`). Not kept over a page load.
 */
import { create } from 'zustand';
import { onUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { parseSource, serializeGraphYaml, type Diagnostic } from './sourceModel';

export interface SourceDraft {
  text: string;
  /** The graph's YAML when the typing began. */
  base: string;
  /** It could not be brought together with what changed in the graph meanwhile. */
  clash: boolean;
}

export const useSourceDrafts = create<{ drafts: ReadonlyMap<string, SourceDraft> }>()(() => ({ drafts: new Map() }));

const draftOf = (graph: string): SourceDraft | undefined => useSourceDrafts.getState().drafts.get(graph);

let flushing = false;

/** Keep `draft`, or forget the one there is (null). */
export function setDraft(graph: string, draft: SourceDraft | null): void {
  const drafts = new Map(useSourceDrafts.getState().drafts);
  if (draft) drafts.set(graph, draft);
  else if (!drafts.delete(graph)) return;
  useSourceDrafts.setState({ drafts });
  if (draft && !flushing) {
    flushing = true;
    // also for a view that is not on screen: a save has all text that can be applied
    useStore.getState().onBeforeSave(() => {
      for (const name of [...useSourceDrafts.getState().drafts.keys()]) applyDraft(name);
    });
  }
}

/** Put the draft into the graph as one undo step. `applied`: there is none left; `diagnostics`: of its YAML. */
export function applyDraft(graph: string): { applied: boolean; diagnostics: Diagnostic[] } {
  const draft = draftOf(graph);
  if (!draft) return { applied: true, diagnostics: [] };
  const { doc, diagnostics } = parseSource(draft.text, graph);
  const { graphs, updateGraph, mergeGraphEdit } = useStore.getState();
  if (!doc || !Object.hasOwn(graphs, graph)) return { applied: false, diagnostics };
  if (serializeGraphYaml(graphs[graph].doc) === draft.base) updateGraph(graph, () => doc);
  else {
    const base = parseSource(draft.base, graph).doc;
    if (!base || !mergeGraphEdit(graph, base, doc)) {
      if (!draft.clash) setDraft(graph, { ...draft, clash: true });
      return { applied: false, diagnostics };
    }
  }
  setDraft(graph, null);
  return { applied: true, diagnostics };
}

/** The draft instead of the graph, whatever changed there meanwhile. */
export function takeDraft(graph: string): void {
  const draft = draftOf(graph);
  const doc = draft && parseSource(draft.text, graph).doc;
  if (!doc) return;
  useStore.getState().updateGraph(graph, () => doc);
  setDraft(graph, null);
}

/** The graphs whose draft does not fit; each is tried once more. */
export function clashingDrafts(): string[] {
  const { graphs } = useStore.getState();
  return [...useSourceDrafts.getState().drafts.keys()].filter((name) => Object.hasOwn(graphs, name) && !applyDraft(name).applied && draftOf(name)?.clash);
}

onUiEvent('docRenamed', ({ kind, from, to }) => {
  const draft = kind === 'graph' ? draftOf(from) : undefined;
  if (!draft) return;
  setDraft(from, null);
  setDraft(to, draft);
});
onUiEvent('docRemoved', ({ kind, name, external }) => {
  if (kind === 'graph' && !external) setDraft(name, null);
});

/** Test helper. */
export function resetSourceDraftsForTests(): void {
  useSourceDrafts.setState({ drafts: new Map() });
}
