/**
 * Agent panel timeline (pure): the server's agent log (agent / server / user entries), notifications
 * and dialogs the user closed, merged oldest first. Plus the composer's quick prompts.
 *
 * *(compile updates, spec §6.4 / §7.5)* Log lines tagged with a `compileId` (the agent's updates and the
 * server's lines about that compile) are grouped into one **compile card** per compile. While its compile is
 * queued or running a card is **live**: it sorts after every other item (queued cards first, oldest first, the
 * running one last), so its newest update is where the timeline follows new entries. An ended card is anchored
 * at the record's `finishedAt` — the moment it left the live slot, so it never visibly moves — and a card
 * without a record (a deleted compile) at its newest line. The compile's done notification is folded into the
 * card (the reverse of the 5 s rule for untagged server lines). `timelineEntryIds` lists what counts as "new"
 * for stick-to-bottom: every item, plus the lines of live cards.
 */
import type { CompileRecord, DialogEntry, LogEntry, NotificationEntry } from '../../../shared/types';

/** A dialog that is no longer open (answered or cancelled), as remembered by the panel. */
export interface ClosedDialog {
  dialog: DialogEntry;
  closedAt: string;
}

/** One compile's lines, grouped (spec §7.5 "compile card"). */
export interface CompileItem {
  kind: 'compile';
  id: `compile:${string}`;
  /** Live: the end of the list. Ended: `record.finishedAt`, else its newest line. */
  at: number;
  compileId: string;
  /** The compile is queued or running. */
  live: boolean;
  /** Oldest first. */
  entries: LogEntry[];
  /** Undefined for a deleted compile (records are never pruned otherwise). */
  record?: CompileRecord;
  /** The server's `Build <id> ready / failed` line, which the card's outcome shows instead of a row. */
  doneId?: string;
}

export type TimelineItem =
  | { kind: 'log'; id: string; at: number; entry: LogEntry }
  | { kind: 'notification'; id: string; at: number; entry: NotificationEntry }
  | { kind: 'dialog'; id: string; at: number; dialog: DialogEntry }
  | CompileItem;

/** A server log line within this window of a notification with the same text is a duplicate. */
const DUPLICATE_WINDOW_MS = 5000;

function time(iso: string | undefined): number {
  if (!iso) return -Infinity;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? -Infinity : t;
}

function isLive(record: CompileRecord | undefined): boolean {
  return record?.state === 'queued' || record?.state === 'running';
}

/** `Build <id> ready…` / `Build <id> failed…` — the server's done line (spec §5.6), also without its notification. */
function isDoneText(text: string, id: string): boolean {
  const head = `Build ${id} `;
  return text.startsWith(`${head}ready`) || text.startsWith(`${head}failed`);
}

/** Live cards: queued ones first (oldest request first), then running ones (oldest start first). */
function liveOrder(a: CompileItem, b: CompileItem): number {
  const rank = (c: CompileItem) => (c.record?.state === 'running' ? 1 : 0);
  const key = (c: CompileItem) => (c.record?.state === 'running' ? time(c.record.startedAt ?? c.record.requestedAt) : time(c.record?.requestedAt));
  return rank(a) - rank(b) || key(a) - key(b);
}

/**
 * Merge everything into one list, oldest first (stable for equal times). With `compiles` (the server's
 * records), compile cards of queued / running compiles are live and come last; without it nothing is live.
 */
export function buildTimeline(log: LogEntry[], notifications: NotificationEntry[], closed: ClosedDialog[], compiles?: readonly CompileRecord[]): TimelineItem[] {
  const notes = notifications.map((n) => ({ id: n.id, text: n.message.trim(), at: time(n.createdAt) }));
  const nearNote = (text: string, at: number) => notes.find((n) => n.text === text && Math.abs(n.at - at) <= DUPLICATE_WINDOW_MS);
  const records = new Map((compiles ?? []).map((r) => [r.id, r]));
  const folded = new Set<string>();
  const cards = new Map<string, CompileItem>();
  // [item, input index, is a card] — cards sort after other items of the same time (they left the live slot then)
  const items: { item: TimelineItem; i: number; card: boolean }[] = [];
  for (const entry of log) {
    const at = time(entry.createdAt);
    const compileId = entry.source !== 'user' && typeof entry.compileId === 'string' && entry.compileId !== '' ? entry.compileId : undefined;
    if (compileId !== undefined) {
      let card = cards.get(compileId);
      if (!card) {
        card = { kind: 'compile', id: `compile:${compileId}`, at, compileId, live: compiles ? isLive(records.get(compileId)) : false, entries: [], record: records.get(compileId) };
        cards.set(compileId, card);
        items.push({ item: card, i: items.length, card: true });
      }
      card.entries.push(entry);
      if (entry.source === 'server') {
        const text = entry.text.trim();
        const note = nearNote(text, at);
        if (note) {
          folded.add(note.id);
          card.doneId = entry.id;
        } else if (isDoneText(text, compileId)) card.doneId = entry.id;
      }
      continue;
    }
    if (entry.source === 'server' && nearNote(entry.text.trim(), at)) continue;
    items.push({ item: { kind: 'log', id: `log:${entry.id}`, at, entry }, i: items.length, card: false });
  }
  for (const entry of notifications) {
    if (folded.has(entry.id)) continue;
    items.push({ item: { kind: 'notification', id: `notification:${entry.id}`, at: time(entry.createdAt), entry }, i: items.length, card: false });
  }
  for (const c of closed) items.push({ item: { kind: 'dialog', id: `dialog:${c.dialog.id}`, at: time(c.closedAt), dialog: c.dialog }, i: items.length, card: false });

  const live: CompileItem[] = [];
  const rest: typeof items = [];
  for (const x of items) {
    if (x.item.kind === 'compile') {
      const card = x.item;
      const newest = Math.max(...card.entries.map((e) => time(e.createdAt)));
      if (card.live) {
        card.at = newest;
        live.push(card);
        continue;
      }
      const finished = time(card.record?.finishedAt);
      card.at = card.record && finished !== -Infinity ? finished : newest;
    }
    rest.push(x);
  }
  rest.sort((a, b) => a.item.at - b.item.at || Number(a.card) - Number(b.card) || a.i - b.i);
  return [...rest.map((x) => x.item), ...live.sort(liveOrder)];
}

/**
 * The ids that tell the timeline "something new arrived" (stick-to-bottom, "N new"): every item, plus the
 * lines of live cards (`compile:<id>/<entry id>`). A line added to an ended card is not new — it is not at the
 * bottom — and a card that ends keeps its id.
 */
export function timelineEntryIds(items: readonly TimelineItem[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    out.push(item.id);
    if (item.kind === 'compile' && item.live) for (const e of item.entries) out.push(`${item.id}/${e.id}`);
  }
  return out;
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
    {
      label: 'Plan it with me',
      text: 'Help me plan this app. Ask me one question at a time, then suggest the graphs and subgraphs it needs. Don\'t change any files yet.',
    },
    // Never "compile …": the agent compiles only when the artist's message asks for a compile (spec §5.6), and a
    // chip's text never does, so a quick prompt never leads to an agent compile ("before I compile": the artist's F5).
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
