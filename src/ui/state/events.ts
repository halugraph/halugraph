/**
 * Tiny typed event bus for cross-cutting UI signals that are not state:
 * - `revealNode`: the graph editor should center + highlight a node (workbench.revealNode).
 * - `docRenamed` / `docRemoved`: open editor tabs follow renames / close for removed docs.
 * - `saved` / `compileRequested`: hooks for the tutorial and other observers.
 */
export interface UiEvents {
  revealNode: { graph: string; nodeId: string };
  docRenamed: { kind: 'graph' | 'node'; from: string; to: string };
  docRemoved: { kind: 'graph' | 'node'; name: string };
  saved: { commit: string | null; message: string };
  compileRequested: { id: string; graph: string };
}

type Handler<K extends keyof UiEvents> = (payload: UiEvents[K]) => void;

const handlers: { [K in keyof UiEvents]?: Set<Handler<K>> } = {};

/** Subscribe; returns an unsubscribe function. */
export function onUiEvent<K extends keyof UiEvents>(type: K, handler: Handler<K>): () => void {
  let set = handlers[type] as Set<Handler<K>> | undefined;
  if (!set) {
    set = new Set();
    // Mapped-type index writes need a widened view; the key/handler types match by construction.
    (handlers as Record<string, unknown>)[type] = set;
  }
  set.add(handler);
  return () => {
    set.delete(handler);
  };
}

/** Emit synchronously; a throwing handler is logged and does not stop the others. */
export function emitUiEvent<K extends keyof UiEvents>(type: K, payload: UiEvents[K]): void {
  const set = handlers[type] as Set<Handler<K>> | undefined;
  if (!set) return;
  for (const h of [...set]) {
    try {
      h(payload);
    } catch (e) {
      console.error(`vibegraph: ${type} handler failed`, e);
    }
  }
}
