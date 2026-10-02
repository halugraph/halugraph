/**
 * Which compile cards of the Agent timeline the user expanded (**Show details**), per card, for this page
 * session (not stored). A card is collapsed unless the user expanded it — so a live card that ends collapses
 * to its outcome, unless the user had opened it.
 */
import { create } from 'zustand';

interface CompileGroupsState {
  /** Compile id → expanded. */
  expanded: Record<string, boolean>;
}

export const useCompileGroups = create<CompileGroupsState>()(() => ({ expanded: {} }));

/** Expand or collapse one card. */
export function setCompileGroupExpanded(compileId: string, expanded: boolean): void {
  useCompileGroups.setState((s) => ({ expanded: { ...s.expanded, [compileId]: expanded } }));
}

/** Test helper. */
export function resetCompileGroupsForTests(): void {
  useCompileGroups.setState({ expanded: {} }, true);
}
