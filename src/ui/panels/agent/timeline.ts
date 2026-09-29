/**
 * Agent panel timeline (pure): the server's agent log (agent / server / user entries), notifications
 * and dialogs the user closed, merged oldest first. Plus the composer's quick prompts.
 */
import type { DialogEntry, LogEntry, NotificationEntry } from '../../../shared/types';

/** A dialog that is no longer open (answered or cancelled), as remembered by the panel. */
export interface ClosedDialog {
  dialog: DialogEntry;
  closedAt: string;
}

export type TimelineItem =
  | { kind: 'log'; id: string; at: number; entry: LogEntry }
  | { kind: 'notification'; id: string; at: number; entry: NotificationEntry }
  | { kind: 'dialog'; id: string; at: number; dialog: DialogEntry };

/** A server log line within this window of a notification with the same text is a duplicate. */
const DUPLICATE_WINDOW_MS = 5000;

function time(iso: string): number {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? -Infinity : t;
}

/** Merge everything into one list, oldest first (stable for equal times). */
export function buildTimeline(log: LogEntry[], notifications: NotificationEntry[], closed: ClosedDialog[]): TimelineItem[] {
  const notes = notifications.map((n) => ({ text: n.message.trim(), at: time(n.createdAt) }));
  const items: TimelineItem[] = [];
  for (const entry of log) {
    const at = time(entry.createdAt);
    if (entry.source === 'server') {
      const text = entry.text.trim();
      if (notes.some((n) => n.text === text && Math.abs(n.at - at) <= DUPLICATE_WINDOW_MS)) continue;
    }
    items.push({ kind: 'log', id: `log:${entry.id}`, at, entry });
  }
  for (const entry of notifications) items.push({ kind: 'notification', id: `notification:${entry.id}`, at: time(entry.createdAt), entry });
  for (const c of closed) items.push({ kind: 'dialog', id: `dialog:${c.dialog.id}`, at: time(c.closedAt), dialog: c.dialog });
  return items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => a.item.at - b.item.at || a.i - b.i)
    .map((x) => x.item);
}

/**
 * How many entries of `next` were not in `prev` (entry ids). Old entries dropping out of the front
 * (the server keeps only the newest 500 log lines) do not count, and neither does the list length:
 * at the server's cap every new line replaces an old one.
 */
export function countNewEntries(prev: readonly string[], next: readonly string[]): number {
  const seen = new Set(prev);
  let n = 0;
  for (const id of next) if (!seen.has(id)) n++;
  return n;
}

export interface QuickPrompt {
  label: string;
  text: string;
}

/** Composer quick prompts; they fill the message box (the user can edit before sending). */
export function quickPrompts(ctx: { activeGraph: string | null; main: string | undefined }): QuickPrompt[] {
  const main = ctx.main || 'main';
  const graph = ctx.activeGraph ?? main;
  return [
    // Never "compile …": the agent must not start compiles (AGENTS.md) — the user presses Compile / F5.
    {
      label: 'Check before I compile',
      text: `Check the main graph \`${main}\` before I compile it: is anything missing, unwired or unclear? Don't change any files yet.`,
    },
    { label: 'Explain this graph', text: `Explain what the graph \`${graph}\` does, node by node, in plain language.` },
    {
      label: 'Suggest improvements',
      text: `Suggest improvements for the graph \`${graph}\`: missing pieces, unclear actions, better wiring. Don't change any files yet.`,
    },
  ];
}
