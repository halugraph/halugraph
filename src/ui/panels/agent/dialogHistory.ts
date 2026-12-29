/**
 * Remembers agent dialogs that stopped being open (answered here, in another window, or cancelled by
 * the agent) so the Agent panel timeline can show "You answered …". The server state only lists open
 * dialogs; the final state (with the answer) is fetched from `GET /api/dialogs/:id`, which keeps
 * closed dialogs for a while.
 */
import { create } from 'zustand';
import type { DialogEntry } from '../../../shared/types';
import { api } from '../../api/client';
import { useStore, type AppStore } from '../../state/store';
import type { ClosedDialog } from './timeline';

export const MAX_CLOSED_DIALOGS = 100;

export const useDialogHistory = create<{
  closed: ClosedDialog[];
  /** Dialogs that just closed; their final state is being fetched. */
  closing: readonly string[];
}>()(() => ({ closed: [], closing: [] }));

function add(entry: ClosedDialog) {
  useDialogHistory.setState((s) => {
    if (s.closed.some((c) => c.dialog.id === entry.dialog.id)) return s;
    return { closed: [...s.closed, entry].slice(-MAX_CLOSED_DIALOGS) };
  });
}

const defaultFetch = async (id: string): Promise<DialogEntry> => (await api.getDialog(id)).dialog;

/**
 * Watch `store` for dialogs leaving `server.dialogs` and record them. Returns an unsubscribe function.
 * A missing server state (disconnected / reloading) is not treated as "closed".
 */
export function trackDialogs(store: AppStore, fetchDialog: (id: string) => Promise<DialogEntry> = defaultFetch): () => void {
  const known = new Map<string, DialogEntry>();
  const recorded = new Set<string>(useDialogHistory.getState().closed.map((c) => c.dialog.id));
  let active = true;
  const remember = (dialogs: DialogEntry[] | undefined) => {
    for (const d of dialogs ?? []) if (d.state === 'open') known.set(d.id, d);
  };
  remember(store.getState().server?.dialogs);

  const onGone = async (last: DialogEntry) => {
    if (recorded.has(last.id)) return;
    recorded.add(last.id);
    useDialogHistory.setState((s) => ({ closing: [...s.closing, last.id] }));
    let final: DialogEntry | null = null;
    try {
      final = await fetchDialog(last.id);
    } catch {
      final = null;
    }
    if (!active) return;
    if (final && final.state === 'open') recorded.delete(last.id); // still open (e.g. a stale state push): not closed after all
    else {
      const dialog = final ?? last;
      add({ dialog, closedAt: dialog.answer?.answeredAt ?? new Date().toISOString() });
    }
    useDialogHistory.setState((s) => ({ closing: s.closing.filter((id) => id !== last.id) }));
  };

  const unsub = store.subscribe((s, prev) => {
    const cur = s.server?.dialogs;
    if (cur === prev.server?.dialogs) return;
    if (!s.server) return;
    const open = new Set(cur?.filter((d) => d.state === 'open').map((d) => d.id));
    for (const [id, last] of [...known]) {
      if (open.has(id)) continue;
      known.delete(id);
      void onGone(last);
    }
    remember(cur);
  });
  return () => {
    active = false;
    unsub();
  };
}

let installed: (() => void) | null = null;

/** Start tracking the app store once (idempotent; the Agent and Welcome panels call it on mount). */
export function ensureDialogTracking(): void {
  if (!installed) installed = trackDialogs(useStore);
}

/** Test helper: stop the app-store tracker and forget everything. */
export function resetDialogHistoryForTests(): void {
  installed?.();
  installed = null;
  useDialogHistory.setState({ closed: [], closing: [] });
}
