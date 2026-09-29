/**
 * "Show me that compile": other panels (a Problems row's compile chip, the Welcome page's recent
 * compiles) ask the Compiles panel to bring one record into view. The panel clears a state filter that
 * hides it, scrolls to it and highlights it for a moment. A request made before the panel is mounted
 * is picked up when it mounts.
 */
import { create } from 'zustand';
import { workbench } from '../../state/workbench';

/** How long the requested row stays highlighted. */
export const COMPILE_FOCUS_MS = 2000;

export interface CompileFocusState {
  /** The compile last asked for (null: none). */
  id: string | null;
  /** Bumped by every request, so asking twice for the same compile highlights it again. */
  seq: number;
  /** A request the Compiles panel has not handled yet (it consumes it, so a remount does not replay it). */
  pending: boolean;
}

export const useCompileFocus = create<CompileFocusState>()(() => ({ id: null, seq: 0, pending: false }));

/** Bring the Compiles panel to front at compile `id`. */
export function showCompile(id: string): void {
  useCompileFocus.setState((s) => ({ id, seq: s.seq + 1, pending: true }));
  workbench.showPanel('compiles');
}

/** The Compiles panel took the request. */
export function consumeCompileFocus(): void {
  useCompileFocus.setState({ pending: false });
}

/** Test helper. */
export function resetCompileFocusForTests(): void {
  useCompileFocus.setState({ id: null, seq: 0, pending: false });
}
