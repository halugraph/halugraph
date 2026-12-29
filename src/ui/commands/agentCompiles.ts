/**
 * *(agent compiles, spec §7.6)* The toasts of a compile the agent requested, and **Save and compile again**.
 *
 * The store emits `agentCompileRequested` (state/events.ts) once per agent compile new to this tab; this module
 * shows one toast for it — never for a compile the artist requested:
 *
 * - no unsaved edits (`isDirty()` false): an info toast — `The agent requested a compile of "<graph>"`, the reason
 *   and the compile id (or `Compile <id> is queued.`), the first line of the artist's message (`For: “…”`) — with
 *   **Cancel compile** (at once, like Run › Cancel compile). After a resync a clean tab shows nothing.
 * - unsaved edits: a warning that stays (`persist`) — `Compile <id> leaves out your unsaved changes`, what is left
 *   out (`unsavedChanges`: graphs — the compiled one first —, node types, project settings; a doc in conflict says
 *   the compile has the version on disk; at most three, then `and <n> more`) — with **Save and compile again** and
 *   **Keep it**.
 *
 * *(chat first)* While the conversation is on screen as the plain chat, the info toast goes only to the bell: the compile
 * card shows the same, with **Cancel compile**.
 *
 * One toast per graph per tab: a newer agent compile of the graph replaces the older toast (R4; newer toasts push out
 * the ones that are not lasting first, and a sixth shows above five lasting warnings: `trimToasts`). When the compile
 * ends the toast changes in place (`updateToast`, never with `progress`, so a closed toast stays closed): succeeded →
 * the warning reads `… was built without your unsaved changes`, failed → `… failed; it did not include your unsaved
 * changes`, both with **Save and compile**; the info toast loses **Cancel compile**; cancelled or deleted → it closes.
 *
 * **Save and compile again** (`recompileAfterAgent`) is F5's path for the graph: apply typed text, Overwrite / Cancel
 * for docs in conflict, save (one commit), cancel the agent's compile while it is still queued or running, compile
 * the graph (an artist compile, `compileGraph`). A cancelled confirmation or a failed save changes nothing — and the
 * warning comes back, since it was not used.
 */
import type { CompileRecord } from '../../shared/types';
import { COMPILE_STATE_META, isActiveCompile } from '../panels/compiles/model';
import { onUiEvent, type UiEvents } from '../state/events';
import { useStore, type Store } from '../state/store';
import { notify, updateToast, useUi, type ToastAction } from '../state/ui';
import { compileGraph, confirmOverwrite } from './builtin';
import { reportError } from './registry';

/** The toasts' action labels (spec §7.6, T7; quoted by docs/user — `panels/docs/agentCompile.test.ts`). */
export const AGENT_COMPILE_LABELS = {
  cancel: 'Cancel compile',
  again: 'Save and compile again',
  afterEnd: 'Save and compile',
  keep: 'Keep it',
} as const;

/** How a doc in conflict is listed: the compile has the version on disk, not the artist's. */
const CONFLICT_NOTE = ' (your version — the compile has the one on disk)';
/** How many unsaved changes the warning names before `and <n> more`. */
const LISTED = 3;

/** The info toast of a clean tab. */
export function agentCompileInfo(rec: CompileRecord): { title: string; message: string } {
  const head = rec.requestReason ? `${rec.requestReason} — compile ${rec.id}` : `Compile ${rec.id} is queued.`;
  return {
    title: `The agent requested a compile of "${rec.graph}"`,
    message: rec.requestMessage ? `${head}\nFor: “${rec.requestMessage}”` : head,
  };
}

/** How an agent compile the toast follows ended: built (`succeeded`) or `failed`. */
export type AgentCompileEnd = 'succeeded' | 'failed';

/** The warning of a tab with unsaved edits (`ended`: how the compile finished; absent while it is queued / running). */
export function agentCompileWarning(id: string, list: string, ended?: AgentCompileEnd): { title: string; message: string } {
  const title =
    ended === 'succeeded'
      ? `Compile ${id} was built without your unsaved changes`
      : ended === 'failed'
        ? `Compile ${id} failed; it did not include your unsaved changes`
        : `Compile ${id} leaves out your unsaved changes`;
  return { title, message: `Compile ${id} uses the files on disk — your unsaved changes to ${list} are not in it.` };
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * What a save would write, as the warning names it: graphs (`first` — the compiled graph — first, then by name),
 * node types, `project settings`. Edited docs (a doc in conflict with CONFLICT_NOTE), deleted ones and both names of
 * a rename (the new doc, the old one's delete). Empty when nothing is unsaved.
 */
export function unsavedChanges(s: Pick<Store, 'graphs' | 'nodeTypes' | 'pendingDeletes' | 'hlgDirty'>, first?: string): string[] {
  const docs = (kind: 'graph' | 'node type', all: Record<string, { dirty: boolean; conflict: boolean }>, deleted: readonly string[]) => {
    const names = [...new Set([...Object.keys(all).filter((n) => all[n].dirty), ...deleted])].sort(byName);
    if (first !== undefined && kind === 'graph' && names.includes(first)) names.splice(0, names.length, first, ...names.filter((n) => n !== first));
    return names.map((n) => `${kind} "${n}"${all[n]?.conflict ? CONFLICT_NOTE : ''}`);
  };
  return [...docs('graph', s.graphs, s.pendingDeletes.graphs), ...docs('node type', s.nodeTypes, s.pendingDeletes.nodes), ...(s.hlgDirty ? ['project settings'] : [])];
}

/** `a`, `a and b`, `a, b and c`, `a, b, c and <n> more`. */
export function formatChangeList(items: readonly string[]): string {
  if (items.length > LISTED) return `${items.slice(0, LISTED).join(', ')} and ${items.length - LISTED} more`;
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const findCompile = (id: string) => useStore.getState().server?.compiles.find((c) => c.id === id);

/** The info toast's **Cancel compile**: cancel at once (no question), like Run › Cancel compile. */
export async function cancelAgentCompile(id: string): Promise<void> {
  const now = findCompile(id);
  if (now && !isActiveCompile(now)) {
    notify(`Compile ${id} already finished (${COMPILE_STATE_META[now.state].label.toLowerCase()}) — nothing to cancel.`, 'info');
    return;
  }
  try {
    await useStore.getState().cancelCompile(id);
    notify(`Compile ${id} cancelled`, 'info');
  } catch (e) {
    reportError(e, 'Could not cancel the compile');
  }
}

/** What **Save and compile again** did: requested the compile; changed nothing; or failed after the cancel. */
export type RecompileOutcome = 'compiled' | 'unchanged' | 'failed';

/**
 * **Save and compile again** — F5's path for `graph` after the agent's compile `id` left out unsaved edits: apply
 * typed text, Overwrite / Cancel for docs in conflict, save (one commit), cancel `id` while it is still queued or
 * running, compile `graph` (an artist compile). A cancelled confirmation, a failed save or a refused cancel of a
 * compile still running changes nothing more (`unchanged`; errors are toasts). Never throws.
 */
export async function recompileAfterAgent(id: string, graph: string): Promise<RecompileOutcome> {
  try {
    useStore.getState().flushPendingEdits();
    if (!(await confirmOverwrite())) return 'unchanged';
    if (useStore.getState().isDirty()) await useStore.getState().save();
  } catch (e) {
    reportError(e, 'Save failed');
    return 'unchanged';
  }
  const rec = findCompile(id);
  if (rec && isActiveCompile(rec)) {
    try {
      await useStore.getState().cancelCompile(id);
    } catch (e) {
      // it finished meanwhile (the server refuses to cancel it): compile anyway; still running → stop here
      const now = findCompile(id);
      if (!now || isActiveCompile(now)) {
        reportError(e, 'Could not cancel the compile');
        return 'unchanged';
      }
    }
  }
  return (await compileGraph(graph)) ? 'compiled' : 'failed';
}

/** The toast this tab shows for a graph's latest agent compile. */
interface Shown {
  graph: string;
  compileId: string;
  kind: 'info' | 'warning';
  toastId: string;
  /** The warning's message (what was left out when it was shown; kept when it is relabelled or shown again). */
  message: string;
  /** The record was in `server.compiles` (its absence later means it was deleted). */
  present: boolean;
  /** How it finished (succeeded / failed) once the toast was updated; absent before. */
  ended?: AgentCompileEnd;
}

const shown = new Map<string, Shown>();

function warningActions(entry: Shown): ToastAction[] {
  return [
    { label: entry.ended ? AGENT_COMPILE_LABELS.afterEnd : AGENT_COMPILE_LABELS.again, run: () => void saveAndCompileAgain(entry) },
    { label: AGENT_COMPILE_LABELS.keep, run: () => {} },
  ];
}

function showWarning(entry: Shown): void {
  const { title } = agentCompileWarning(entry.compileId, '', entry.ended);
  entry.toastId = notify(entry.message, 'warning', { title, actions: warningActions(entry), persist: true });
}

async function saveAndCompileAgain(entry: Shown): Promise<void> {
  const outcome = await recompileAfterAgent(entry.compileId, entry.graph);
  // not used after all (Cancel, a failed save): the warning stays until it is closed or used
  if (outcome === 'unchanged' && shown.get(entry.graph) === entry) showWarning(entry);
}

function close(entry: Shown): void {
  useUi.getState().dismissToast(entry.toastId);
  if (shown.get(entry.graph) === entry) shown.delete(entry.graph);
}

/** Show the toast for an agent compile (the `agentCompileRequested` handler). */
export function showAgentCompileToast({ record, resync }: UiEvents['agentCompileRequested']): void {
  if (record.requestedBy !== 'agent') return;
  const s = useStore.getState();
  const dirty = s.isDirty();
  if (resync && !dirty) return;
  const old = shown.get(record.graph);
  if (old?.compileId === record.id) return;
  if (old) close(old);
  const entry: Shown = {
    graph: record.graph,
    compileId: record.id,
    kind: dirty ? 'warning' : 'info',
    toastId: '',
    message: '',
    present: s.server?.compiles.some((c) => c.id === record.id) ?? false,
  };
  if (dirty) {
    entry.message = agentCompileWarning(record.id, formatChangeList(unsavedChanges(s, record.graph))).message;
    showWarning(entry);
  } else {
    const { title, message } = agentCompileInfo(record);
    entry.toastId = notify(message, 'info', { title, inChat: true, actions: [{ label: AGENT_COMPILE_LABELS.cancel, run: () => void cancelAgentCompile(record.id) }] });
  }
  shown.set(record.graph, entry);
}

/** Follow the compiles of the toasts shown: update them when the compile ends, close them when it is cancelled / deleted. */
function onCompilesChanged(): void {
  const list = useStore.getState().server?.compiles;
  if (!list) return;
  for (const entry of [...shown.values()]) {
    const rec = list.find((c) => c.id === entry.compileId);
    if (!rec) {
      if (entry.present) close(entry); // deleted
      continue;
    }
    entry.present = true;
    if (rec.state === 'cancelled') close(entry);
    else if ((rec.state === 'succeeded' || rec.state === 'failed') && !entry.ended) {
      entry.ended = rec.state;
      // no `progress` in the patch: a toast the artist closed is not shown again
      if (entry.kind === 'warning') updateToast(entry.toastId, { title: agentCompileWarning(entry.compileId, '', rec.state).title, actions: warningActions(entry) });
      else updateToast(entry.toastId, { actions: [] });
    }
  }
}

/** Install the listener (bootstrap): the toasts of agent compiles, followed until they end. Returns the uninstall. */
export function installAgentCompileToasts(): () => void {
  const offEvent = onUiEvent('agentCompileRequested', showAgentCompileToast);
  const offStore = useStore.subscribe((s, prev) => {
    if (s.server !== prev.server) onCompilesChanged();
  });
  return () => {
    offEvent();
    offStore();
    shown.clear();
  };
}

/** Test helper: forget the toasts shown. */
export function resetAgentCompileToastsForTests(): void {
  shown.clear();
}
