/**
 * Pure undo/redo bookkeeping for one document. The store keeps one UndoState per graph.
 * Edits sharing a `coalesce` key within COALESCE_WINDOW_MS of the previous such edit merge into a
 * single undo step (sliding window, so continuous typing / dragging stays one step).
 */
export const COALESCE_WINDOW_MS = 500;
export const MAX_UNDO = 200;

export interface UndoState<T> {
  /** Older versions, oldest first. */
  past: T[];
  /** Undone versions, next redo first. */
  future: T[];
  lastEdit: { key: string; at: number } | null;
}

export interface EditOptions {
  /** Record an undo step (default true). */
  history?: boolean;
  coalesce?: string;
}

/** Record that `previous` is being replaced by a new version at time `now`. */
export function recordEdit<T>(state: UndoState<T>, previous: T, opts: EditOptions, now: number): UndoState<T> {
  if (opts.history === false) return { past: state.past, future: [], lastEdit: state.lastEdit };
  const key = opts.coalesce;
  const last = state.lastEdit;
  if (key !== undefined && last && last.key === key && now - last.at <= COALESCE_WINDOW_MS) {
    return { past: state.past, future: [], lastEdit: { key, at: now } };
  }
  const past = [...state.past, previous];
  return {
    past: past.length > MAX_UNDO ? past.slice(past.length - MAX_UNDO) : past,
    future: [],
    lastEdit: key !== undefined ? { key, at: now } : null,
  };
}

/** Undo: the version to restore and the new stacks, or null when there is nothing to undo. */
export function undoStep<T>(state: UndoState<T>, current: T): { doc: T; state: UndoState<T> } | null {
  if (state.past.length === 0) return null;
  const doc = state.past[state.past.length - 1];
  return { doc, state: { past: state.past.slice(0, -1), future: [current, ...state.future], lastEdit: null } };
}

/** Redo: the version to restore and the new stacks, or null when there is nothing to redo. */
export function redoStep<T>(state: UndoState<T>, current: T): { doc: T; state: UndoState<T> } | null {
  if (state.future.length === 0) return null;
  const doc = state.future[0];
  return { doc, state: { past: [...state.past, current], future: state.future.slice(1), lastEdit: null } };
}
