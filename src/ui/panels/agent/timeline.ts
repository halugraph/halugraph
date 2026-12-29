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
 *
 * *(background tasks, spec §6.6)* A task without a compile is one **task card** holding the log lines with its
 * `taskId`: while open it stands after every ended or ordinary item (by its start) and before the live compile cards,
 * ended it is anchored at `finishedAt`. A task with a compile has no card of its own: the compile's card carries it
 * while it is open. Lines of a task the server no longer lists are ordinary lines.
 *
 * *(graphs by default, spec §7.5)* A line with a `changeId` is the **change card** of that graph change while the server lists
 * it, else an ordinary line.
 *
 * *(chat first, spec §7.5)* {@link chatItems}: what of it the plain chat shows.
 *
 * *(tracked prompts, spec §6.7)* Entries of the stored conversation become the ordinary items with `restored: true`, unless
 * their id is live; they never count as new.
 */
import type { ConversationEntry } from '../../../shared/conversation';
import type { AgentTask, CompileRecord, DialogEntry, GraphChange, LogEntry, NotificationEntry } from '../../../shared/types';
import { isNoAgentWarning } from '../../state/ui';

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
  /** *(background tasks)* The open task that builds this compile. */
  task?: AgentTask;
}

/** *(background tasks)* One task without a compile and its updates (spec §7.5 "task card"). */
export interface TaskItem {
  kind: 'task';
  id: `task:${string}`;
  /** Open: when it started. Ended: `finishedAt`. */
  at: number;
  task: AgentTask;
  /** The task is running or blocked. */
  live: boolean;
  /** Oldest first. */
  entries: LogEntry[];
}

export type TimelineItem =
  | { kind: 'log'; id: string; at: number; entry: LogEntry; restored?: true }
  | { kind: 'notification'; id: string; at: number; entry: NotificationEntry; restored?: true }
  | { kind: 'dialog'; id: string; at: number; dialog: DialogEntry; restored?: true }
  | { kind: 'change'; id: string; at: number; change: GraphChange }
  | CompileItem
  | TaskItem;

/** What the page loaded of the stored conversation, and the dialogs that are shown elsewhere (open, or just closed). */
export interface StoredEntries {
  entries: readonly ConversationEntry[];
  dialogs: readonly string[];
}

/** A server log line within this window of a notification with the same text is a duplicate. */
const DUPLICATE_WINDOW_MS = 5000;

function time(iso: string | undefined): number {
  if (!iso) return -Infinity;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? -Infinity : t;
}

const isOpen = (task: AgentTask) => task.state === 'running' || task.state === 'blocked';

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
 * `tasks`: the server's background tasks (absent from an older server). `stored`: see {@link StoredEntries}. `changes`:
 * the graph changes the server lists.
 */
export function buildTimeline(log: LogEntry[], notifications: NotificationEntry[], closed: ClosedDialog[], compiles?: readonly CompileRecord[], tasks: readonly AgentTask[] = [], stored?: StoredEntries, changes: readonly GraphChange[] = []): TimelineItem[] {
  const changeOf = new Map(changes.map((c) => [c.id, c]));
  const notes = notifications.map((n) => ({ id: n.id, text: n.message.trim(), at: time(n.createdAt) }));
  const nearNote = (text: string, at: number) => notes.find((n) => n.text === text && Math.abs(n.at - at) <= DUPLICATE_WINDOW_MS);
  const records = new Map((compiles ?? []).map((r) => [r.id, r]));
  const folded = new Set<string>();
  const cards = new Map<string, CompileItem>();
  const taskCards = new Map<string, TaskItem>();
  const taskOfCompile = new Map<string, AgentTask>();
  for (const task of tasks) {
    if (!task.compileId) {
      const live = isOpen(task);
      taskCards.set(task.id, { kind: 'task', id: `task:${task.id}`, at: time(live ? task.startedAt : (task.finishedAt ?? task.updatedAt)), task, live, entries: [] });
    } else if (isOpen(task)) taskOfCompile.set(task.compileId, task);
  }
  // [item, input index, is a card] — cards sort after other items of the same time (they left the live slot then)
  const items: { item: TimelineItem; i: number; card: boolean }[] = [];
  for (const entry of log) {
    const at = time(entry.createdAt);
    const compileId = entry.source !== 'user' && typeof entry.compileId === 'string' && entry.compileId !== '' ? entry.compileId : undefined;
    if (compileId !== undefined) {
      let card = cards.get(compileId);
      if (!card) {
        card = { kind: 'compile', id: `compile:${compileId}`, at, compileId, live: compiles ? isLive(records.get(compileId)) : false, entries: [], record: records.get(compileId) };
        const task = taskOfCompile.get(compileId);
        if (task) card.task = task;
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
    const taskCard = entry.source !== 'user' && entry.taskId ? taskCards.get(entry.taskId) : undefined;
    if (taskCard) {
      taskCard.entries.push(entry);
      continue;
    }
    const change = entry.changeId === undefined ? undefined : changeOf.get(entry.changeId);
    if (change) {
      items.push({ item: { kind: 'change', id: `change:${change.id}`, at, change }, i: items.length, card: false });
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

  if (stored) {
    const live = new Set([...log, ...notifications, ...tasks, ...closed.map((c) => c.dialog)].map((x) => x.id).concat(stored.dialogs));
    for (const item of restoredItems(stored.entries.filter((e) => !live.has(e.id)))) items.push({ item, i: items.length, card: false });
  }

  const openCards = [...taskCards.values()].filter((c) => c.live).sort((a, b) => a.at - b.at);
  for (const card of taskCards.values()) if (!card.live) items.push({ item: card, i: items.length, card: true });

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
  return [...rest.map((x) => x.item), ...openCards, ...live.sort(liveOrder)];
}

/**
 * *(chat first)* The items of the plain chat: without the server's own `info` / `debug` lines ("halugraph 0.1.0 started
 * at …"). Its warnings and errors stay, and so does a line with a `changeId`: that is a change of the user's graphs.
 * Also without the server's warning that a compile has no agent: the chat offers the launcher instead.
 */
export function chatItems(items: TimelineItem[]): TimelineItem[] {
  return items.filter((i) => (i.kind === 'notification' ? !isNoAgentWarning(i.entry) : i.kind !== 'log' || i.entry.source !== 'server' || i.entry.changeId !== undefined || i.entry.level === 'warning' || i.entry.level === 'error'));
}

/** Stored entries as ordinary items; a question and its answer are one dialog item. */
function restoredItems(entries: readonly ConversationEntry[]): TimelineItem[] {
  const out: TimelineItem[] = [];
  const dialogs = new Map<string, Extract<TimelineItem, { kind: 'dialog' }>>();
  const dialogOf = (e: ConversationEntry) => {
    let item = dialogs.get(e.id);
    if (!item) {
      const dialog: DialogEntry = { id: e.id, title: e.title ?? '', markdown: '', actions: [], input: null, source: 'agent', createdAt: e.at, state: 'open' };
      item = { kind: 'dialog', id: `dialog:${e.id}`, at: time(e.at), dialog, restored: true };
      dialogs.set(e.id, item);
      out.push(item);
    }
    return item;
  };
  for (const e of entries) {
    const at = time(e.at);
    const base = { id: e.id, level: 'info' as const, createdAt: e.at };
    switch (e.from) {
      case 'user':
        out.push({ kind: 'log', id: `log:${e.id}`, at, entry: { ...base, text: e.text, source: 'user', ...(e.via ? { via: e.via } : {}) }, restored: true });
        break;
      case 'agent':
        out.push({
          kind: 'notification',
          id: `notification:${e.id}`,
          at,
          entry: { ...base, level: e.level ?? 'info', message: e.text, source: 'agent', ...(e.title ? { title: e.title } : {}) },
          restored: true,
        });
        break;
      case 'task':
        out.push({
          kind: 'log',
          id: `log:${e.id}`,
          at,
          entry: { ...base, level: e.state === 'failed' ? 'error' : 'info', text: `${e.title ?? ''}: ${e.state === 'failed' ? 'failed' : 'done'}.${e.text ? ` ${e.text}` : ''}`, source: 'agent' },
          restored: true,
        });
        break;
      case 'question': {
        const { dialog } = dialogOf(e);
        Object.assign(dialog, { markdown: e.text, actions: e.choices ?? [], createdAt: e.at }, e.title ? { title: e.title } : {}, e.kind ? { kind: e.kind } : {});
        break;
      }
      case 'answer': {
        const item = dialogOf(e);
        item.at = at;
        item.dialog.state = 'answered';
        item.dialog.answer = { action: e.action ?? '', answeredAt: e.at, ...(e.text ? { text: e.text } : {}), ...(e.via ? { via: e.via } : {}) };
        break;
      }
    }
  }
  return out;
}

/**
 * The ids that tell the timeline "something new arrived" (stick-to-bottom, "N new"): every item, plus the
 * lines of live cards (`compile:<id>/<entry id>`, `task:<id>/<entry id>`). A line added to an ended card is not new — it is not at the
 * bottom — and a card that ends keeps its id. Restored items are never new.
 */
export function timelineEntryIds(items: readonly TimelineItem[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if ('restored' in item && item.restored) continue;
    out.push(item.id);
    if ((item.kind === 'compile' || item.kind === 'task') && item.live) for (const e of item.entries) out.push(`${item.id}/${e.id}`);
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
      text: 'Help me plan this app. Ask me one question at a time, and draw what we decide as graphs and subgraphs while we talk.',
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
