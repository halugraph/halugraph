/**
 * AgentBridge — the server's side of the agent protocol (spec §6): the event queue with long-poll
 * waiters, agent presence, statuses, notifications, the agent log, agent/server diagnostics and dialogs.
 *
 * Pure in-memory state (nothing persists across restarts). Input validation lives here, so the HTTP
 * layer stays thin: invalid input → StoreError 400, unknown ids → 404, wrong state → 409 (with hints).
 *
 * Queue semantics:
 *  - `enqueue` hands the event to the oldest *live* waiter, else appends it to the queue (FIFO).
 *  - `wait` returns the oldest queued event at once, else blocks until one arrives or the timeout
 *    elapses (→ a `timeout` event). A waiter whose connection closed is removed with `cancel()`; an
 *    event is then never handed to it (it stays queued). Waiters also carry an `alive()` check that is
 *    consulted at delivery time, for connections that closed without the close being noticed yet.
 *  - `shutdown()` resolves every waiter with a `shutdown` event; later waits return one immediately.
 *
 * Presence (§6.4): connected = an agent request within 90 s or a wait in progress; waiting = a wait in
 * progress. Only an agent that introduced itself counts: requests before the first `hello` or `wait` of
 * this server run (a user's stray `ping` / `list`) are ignored. Re-evaluated on every agent request
 * (`touch`) and by an unref'd 10 s timer.
 * *(M6, spec §6.5)* `transport` = how the last `hello` / `wait` arrived (`cli`: HTTP, `mcp`: the MCP
 * endpoint). An MCP session that greeted holds the presence (`holdPresence()`): connected while its pipe
 * is open. A wait withdrawn because its pipe closed (`cancel({ activity: false })`) is no activity. When the
 * last greeted pipe closes and the transport is still `mcp` (no CLI hello / wait came after it), the agent
 * is gone: disconnected at once, not after the 90 s window — until its next request (`touch`, `hello`,
 * `wait`, the end of a wait) connects it again.
 *
 * *(M6)* Event texts per dialect: `enqueue(event, { mcpInstructions })` keeps the instructions written for
 * MCP agents next to the event (bounded, by event id); `inDialect(event, 'mcp')` returns the event as an
 * MCP agent reads it (timeout / shutdown events are written on the fly, answer events get both texts).
 *
 * Events: `'change'` (no payload) on every state change — the server coalesces these into WebSocket
 * state broadcasts; `'notification'` (NotificationEntry) for each new notification; *(M6)* `'log'`
 * (LogEntry) for each new log entry (the MCP sessions forward them as `notifications/message`).
 *
 * *(compile updates, spec §6.4)* The bridge keeps the compile the agent is working on, and an agent log line gets
 * its id (`LogEntry.compileId` — a **compile update**). Set to X when a wait hands over a `compile` event of X
 * (both paths: queued, and dispatched to a blocked waiter; the event's id is remembered) and by
 * `setAgentCompile(X)` (http.ts `createAgentOps`: a successful compile start / progress). Cleared when X ends —
 * `compileEnded(X)`: `compile done`, a cancel; a `cancel` event ties nothing, its compile has ended — so the
 * agent's lines after that are ordinary lines, not hidden in an ended card; also when a `wait` begins (a poll too,
 * on either transport), on `hello`, and by `requeue` of the very event that set it (the agent never got it).
 * Server lines carry the id only when the caller passes it; `user` lines never do; an agent cannot set it (the
 * routes build the input field by field, and `log` ignores it for agent lines).
 *
 * *(agent compiles, spec §5.6 “Compiles the agent requests”)* **Turns per consumer.** A *consumer* is one MCP session
 * (`mcp:<n>`, mcp/session.ts) or every command-line agent together (`cli`, the default of `wait` / `hello` /
 * `createDialog` / `setAgentCompile`). Each consumer has, tied to the same delivery points as the compile tie above:
 *  - its **turn**: the `message` event a wait last handed to it (`turn(consumer)`: id, `origin` of a generated message,
 *    the first line, the compiles the agent requested in it, the artist's compiles requested while it was open). Every
 *    delivery to that consumer replaces it (a message opens one, anything else none), and it ends when that consumer
 *    begins a wait (a poll too), says `hello`, or the event that opened it is requeued. A dialog the consumer opens
 *    during its turn belongs to the turn; that dialog's later `answer` event reopens it for whichever consumer receives
 *    it — the same record, so the same count. Turn records are kept by message id (the newest `MAX_TURNS`).
 *  - **working on a compile** (`workingOn(consumer)`): the compile of the last event a wait handed to it, or the one it
 *    called `compile start` / `progress` on since (`setAgentCompile(id, consumer)`); cleared like the turn (a wait, a
 *    hello, a requeue of that event) — not by `compileEnded`: its last event is still that compile.
 *  - `reserveTurnRequest(messageId)` holds one of the turn's `MAX_TURN_REQUESTS` requests while a request is in flight;
 *    its finisher records the compile (or gives the slot back for a refused request).
 *  - `noteUserCompile(id)` records an artist's compile in every open turn; `compileDelivered(id)`: a compile event of
 *    that compile was handed over (and not requeued since).
 *
 * *(background tasks, spec §6.6)* The bridge owns the TaskBoard (tasks.ts) and turns its transitions into `task` events:
 *  - each transition is one synchronous step: change the state, withdraw the task's queued event, queue the new one,
 *    hand out events. A `task` event goes before the first queued `compile` event (`enqueue` `beforeCompiles`).
 *  - **the hold** (`takeNext`): while a task with a compile is open, `compile` events are skipped, never moved.
 *  - a task without a compile started during a turn belongs to it; its `task` event reopens that turn, like an answer.
 *  - a worker's updates become log lines with the ids of its task (`log`'s second argument, which no route passes).
 *  - `releaseCompile(id)`: the lead handed that compile over, so nobody "works on" it any more.
 *
 * *(tracked prompts, spec §6.7)* **The stored conversation.** The bridge has no file access: `BridgeOptions.record` gets an
 * entry for each user line, agent notification, agent dialog (when it opens), answer and result of a task without a
 * compile, and says whether it took it; `stored` is set from that before anything is emitted.
 *  - **Left out**: `keep: false` on a message or an answer, and what follows from it. A consumer is `leftOut` from the
 *    delivery of such an event (`eventLeftOut`), from an answer handed to its blocked call, or from reading one (`peek`,
 *    `waitDialog` with a consumer), until its next wait or hello, or the requeue of that event. One agent can use both
 *    transports, so while **any** consumer is left out (`anyLeftOut`), a new dialog, a new task, a notification and the end
 *    of a task are; a dialog and a notification also while a left-out task is open. A session that closed in such a turn
 *    counts until the next wait or hello of anyone: its agent may go on over a new connection.
 *  - **A command-line agent that is gone** never waits again, so `cli` also stops counting (`counts`) when its terminal
 *    ended (`terminalEnded`), or when another agent that said hello took a later message that is not left out, `cli` made
 *    no request for the presence limit and nothing says that it still works (a blocked call, an open task, the compile it
 *    works on). It counts again with its next request (`touch`). An MCP session is gone when its connection is.
 *  - `unquote(id)` and `forget(id)`: the user deleted that entry. A message's first line is no longer given to compiles;
 *    then the entry leaves the state, and a later answer to it is not stored. `enqueue`'s `quote: false`: a message
 *    compiles never quote; `quote: 'unless-stored'` is only passed on, as the turn's `unlessStored`.
 *
 * *(assistants, spec §13.19)* **What belongs to which message**, for the user's own assistant (brief.ts):
 *  - `messageId` on notifications, dialogs and tasks (`aboutMessage`): the consumer's turn; while it works on a compile, the
 *    message that compile was requested for, if any; else the last message it took itself since its hello. A consumer that took
 *    none gets the last one anybody took, unless both it and another one run a loop (waited or said hello): two agents.
 *  - the newest `MAX_SENT` messages with how far each is (`SentMessage`, `messageState`): `open` from its delivery, or that of
 *    an answer, a task or a compile of it, until every consumer that got one of these (`holders`) waits again. A hello before
 *    that means that the agent was started anew: `lost`.
 *  - **Its session closed** (`closed`): the relay opens a new one within seconds, so the next wait or hello of a consumer that
 *    came later decides, never one of an agent that was there already; `lost` when none came for the presence limit.
 *  - **Its command-line agent is gone** (`holderGone`), by the rule of `counts`: its terminal ended, or another agent said hello
 *    since and `cli` is silent. The message is `lost` while that holds; a request of that agent takes it back.
 *  - `via` of a message or an answer is only stored and passed on. A `pageOnly` dialog refuses an answer with `via`, and one
 *    that does not come from the user's side (`fromAgent`).
 */
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import type { DialogRequest, LogRequest, NotifyRequest, StatusRequest } from '../shared/api';
import { takePageOnly } from '../shared/assistants';
import type { ConversationEntry } from '../shared/conversation';
import type {
  AgentEvent,
  AgentPresence,
  AgentTask,
  MessageEvent,
  MessageOrigin,
  AnswerEvent,
  Diagnostic,
  DiagnosticInput,
  DiagnosticSource,
  DialogEntry,
  DialogInputSpec,
  DialogKind,
  LogEntry,
  LogLevel,
  NotificationEntry,
  NotificationLevel,
  ServerState,
  Severity,
  StatusEntry,
  StatusState,
  TaskEvent,
  Via,
} from '../shared/types';
import type { UndoneChange } from './graphChanges';
import { LEFT_OUT_NOTE, answerHint, answerInstructions, shutdownInstructions, taskInstructions, timeoutInstructions, withUndone, type Dialect } from './instructions';
import { StoreError } from './paths';
import { TaskBoard, isOpenTask, type EndState, type TaskChange } from './tasks';
import { say } from './siteWords';

export const PRESENCE_WINDOW_MS = 90_000;
export const PRESENCE_INTERVAL_MS = 10_000;
export const MAX_NOTIFICATIONS = 50;
export const MAX_LOG = 500;
export const MAX_DIAGNOSTICS = 1000;
/** Closed (answered / cancelled) dialogs remembered for GET /api/dialogs/:id. */
export const MAX_CLOSED_DIALOGS = 200;
/** Ended terminals the bridge remembers. */
const MAX_ENDED_TERMINALS = 200;
/** A touch() that changes nothing else is broadcast at most this often (lastSeen freshness). */
const LAST_SEEN_BROADCAST_MS = 10_000;
/** *(M6)* MCP texts of events kept at most (the oldest are forgotten first; such an event falls back to its CLI text). */
export const MAX_DIALECT_TEXTS = 1000;

/** *(agent compiles)* The consumer of every command-line agent (HTTP); an MCP session is `mcp:<n>`. */
export const CLI_CONSUMER = 'cli';
/** *(agent compiles)* Compile requests per turn at most (spec §5.6 “Limit”). */
export const MAX_TURN_REQUESTS = 4;
/** *(agent compiles)* Turn records kept (the oldest are forgotten first; a dialog of a forgotten turn reopens nothing). */
export const MAX_TURNS = 200;
/** *(agent compiles)* Delivered compile ids remembered (the oldest are forgotten first). */
export const MAX_DELIVERED_COMPILES = 1000;
/** *(agent compiles)* The first line of a turn's message is cut to this many characters (spec §5.6 `requestMessage`). */
export const MAX_FIRST_LINE = 120;
/** *(tracked prompts)* The seeded manual sends this notification at each start: not part of the conversation. */
const READY_MESSAGE = 'Agent ready';

/** *(assistants)* Messages whose state is known (the oldest are forgotten first). */
export const MAX_SENT = 50;

/** *(assistants, spec §13.19)* How far a message of the user is. */
export type MessageProgress = 'queued' | 'working' | 'needs-you' | 'done' | 'lost';

interface SentMessage {
  id: string;
  at: string;
  via?: Via;
  phase: 'queued' | 'open' | 'over' | 'lost';
  /** The consumers that got it, or an event of it, and have not waited since. */
  holders: Set<string>;
  /** The session of its last holder closed: when (ms), and the other agents of then. */
  closed?: { at: number; known: Set<string> };
  /** Of a command-line holder: its terminal when known, whether that ended, and whether another agent said hello since. */
  terminal?: string;
  ended?: boolean;
  successor?: boolean;
}

/** *(assistants)* What brief.ts reads: references into the bridge's state, never to be changed. */
export interface BriefSource {
  agent: AgentPresence;
  /** The agent has a message or a compile and has not gone back to its loop. */
  busy: boolean;
  /** A call of the agent waits for the user's answer. */
  asking: boolean;
  messages: { id: string; at: string; via?: Via; state: MessageProgress }[];
  notifications: readonly NotificationEntry[];
  /** Open and closed ones, oldest first. */
  dialogs: readonly DialogEntry[];
}

/** *(agent compiles)* A consumer's turn as `turn()` returns it (a copy). */
export interface AgentTurn {
  /** The `message` event of the turn. */
  messageId: string;
  /** Set when halugraph generated the message (the server refuses requests during it). */
  origin?: MessageOrigin;
  /** The message's first non-blank line, one line, at most `MAX_FIRST_LINE` characters. */
  firstLine: string;
  /** The compiles the agent requested in this turn, oldest first. */
  requested: string[];
  /** The artist's compiles requested while this turn was open, oldest first. */
  userCompiles: string[];
  /** *(tracked prompts)* Left out of the stored conversation: a compile requested now must not quote it. */
  leftOut?: true;
  /** *(tracked prompts)* Sent before the user chose whether to store: a compile may quote it only until they store. */
  unlessStored?: true;
}

interface TurnRecord {
  messageId: string;
  origin?: MessageOrigin;
  firstLine: string;
  requested: string[];
  userCompiles: string[];
  /** Requests in flight (reserved, not finished). */
  inFlight: number;
  leftOut?: boolean;
  unlessStored?: boolean;
}

/** *(tracked prompts)* A consumer read something the user left out. */
interface LeftOut {
  /** The event that brought it (absent: a dialog's answer, a peek). */
  fromEvent?: string;
  /** The halugraph terminal its agent runs in; absent: not known, or agents in more than one read it. */
  terminal?: string;
  /** The last sign of its agent (ms). */
  seenMs: number;
  /** Its terminal ended, and it made no request since. */
  ended?: boolean;
  /** The later message, not left out, that another agent took. */
  successor?: string;
}

interface ConsumerState {
  /** The open turn and the event whose delivery opened it (a message, or an answer that reopened it). */
  turn: { id: string; fromEvent: string } | null;
  /** The compile it works on and the event whose delivery set it (absent: compile start / progress). */
  working: { id: string; fromEvent?: string; ended?: boolean } | null;
  /** *(tracked prompts)* See `counts`. */
  leftOut: LeftOut | null;
  /** *(tracked prompts)* It said hello. */
  greeted?: boolean;
  /** *(assistants)* It waited for events. */
  waited?: boolean;
  /** The name it gave itself, for its own `timeout` texts: another agent at the same time may have renamed the presence. */
  name?: string;
  /** *(assistants)* Its last sign (ms). */
  seenMs?: number;
  /** *(assistants)* The last message it took since its hello, and the one before. */
  last?: { id: string; before?: string };
}

/**
 * *(agent compiles)* One line of text the artist reads: control characters (other than whitespace) removed, runs of
 * whitespace (newlines too) as one space, trimmed; longer than `max` characters (code points) → the first `max - 1`
 * and `…`. Empty → ''.
 */
export function shortLine(text: string, max: number): string {
  const line = text
    .replace(/(?![\t\n\v\f\r])\p{Cc}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  const chars = [...line];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : line;
}

/** *(agent compiles)* The first non-blank line of a message, as `shortLine` (spec §5.6 `requestMessage`). */
export function firstLineOf(text: string): string {
  for (const line of text.split(/\r\n|\r|\n/)) {
    const short = shortLine(line, MAX_FIRST_LINE);
    if (short) return short;
  }
  return '';
}

/** *(M6)* How the agent talks to halugraph (AgentPresence.transport). */
export type AgentTransport = NonNullable<AgentPresence['transport']>;

const STATUS_STATES: readonly StatusState[] = ['idle', 'busy', 'done', 'error'];
const NOTIFICATION_LEVELS: readonly NotificationLevel[] = ['info', 'success', 'warning', 'error'];
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warning', 'error'];
const SEVERITIES: readonly Severity[] = ['error', 'warning', 'info'];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An event as passed to `enqueue` (the bridge assigns `id` and `createdAt`). */
export type NewAgentEvent = DistributiveOmit<AgentEvent, 'id' | 'createdAt'>;
/** The part of ServerState the bridge owns. */
export type BridgeState = Pick<ServerState, 'agent' | 'statuses' | 'diagnostics' | 'dialogs' | 'notifications' | 'log' | 'pendingEvents' | 'tasks'>;

export interface BridgeOptions {
  /** Project root, used in instruction texts (e.g. how to restart halugraph). */
  root?: string;
  /** An agent request within this many ms counts as connected (default 90 000). */
  presenceWindowMs?: number;
  /** Presence re-evaluation interval (default 10 000). */
  presenceIntervalMs?: number;
  /** *(tracked prompts, spec §6.7)* Takes an entry of the conversation; true: it is stored. Synchronous, never throws. */
  record?: (e: ConversationEntry) => boolean;
  /** *(graphs by default, spec §6.2)* The agent's changes the user undid and no message named yet: asked when it gets one. */
  undone?: () => readonly UndoneChange[];
}

/**
 * A pending long-poll. `cancel()` withdraws it (connection closed); a no-op once it settled. Its promise
 * never settles after a cancel. *(M6)* `activity: false` — the pipe closed: the end of this wait is not
 * agent activity (presence falls back to the last real request).
 */
export interface Waiter<T> {
  promise: Promise<T>;
  cancel(opts?: { activity?: boolean }): void;
  /** *(auto start)* An event wait: from now on it lasts at most this long (0: it times out at once). */
  endIn?(ms: number): void;
}

export interface WaitOptions {
  /** Consulted at delivery time: false → the waiter is dropped and the value goes elsewhere. */
  alive?: () => boolean;
  /** *(M6)* The transport the wait came over (presence; default `cli`). */
  transport?: AgentTransport;
  /** *(M6)* The agent's name when it has none yet (an MCP client that waits without a hello: its clientInfo). */
  name?: string;
  /** `name` is a known program's (its clientInfo): it also replaces the name the agent has. */
  known?: boolean;
  /**
   * *(agent compiles)* Who waits: an MCP session's `mcp:<n>`; default `cli` (`mcp` for an MCP wait without a key). Its
   * turn ends when the wait begins; the event the wait hands over sets the next one. *(tracked prompts)* `waitDialog`: the
   * agent that reads the answer; absent for the UI.
   */
  consumer?: string;
  /** *(tracked prompts)* The running halugraph terminal the agent is in, when known. */
  terminal?: string;
}

/** *(M6)* Options of `enqueue`. */
export interface EnqueueOptions {
  /** The event's instructions written for MCP agents (instructions.ts dialect `mcp`). */
  mcpInstructions?: string;
  /** *(background tasks)* Place it before the first queued `compile` event (else at the end). */
  beforeCompiles?: boolean;
  /**
   * *(tracked prompts)* false: a message whose first line no compile may quote (storing was off when it was sent);
   * `unless-stored`: none once the user stores (they had not chosen yet).
   */
  quote?: false | 'unless-stored';
}

interface PendingWaiter<T> {
  resolve: (value: T) => void;
  timer: NodeJS.Timeout | null;
  alive: () => boolean;
  done: boolean;
  /** *(agent compiles)* The consumer of an event wait; *(tracked prompts)* the agent of a dialog wait. */
  consumer?: string;
  terminal?: string;
}

interface DialogRecord {
  entry: DialogEntry;
  /** *(agent compiles)* The turn (message id) its consumer was in when it opened the dialog. */
  turnId?: string;
  /** *(tracked prompts)* Who opened it (absent once that session closed). */
  consumer?: string;
  terminal?: string;
  /** *(tracked prompts)* The question, or its answer, is left out of the stored conversation. */
  leftOut?: boolean;
  /** *(tracked prompts)* The user deleted the stored question: its answer is not stored. */
  forgotten?: boolean;
  waiters: PendingWaiter<DialogEntry>[];
  /**
   * *(M6)* Live waiters the answer was handed to that have not reported a failed delivery
   * (`answerUndelivered`). 0: the answer went into an `answer` event, or every such waiter failed.
   */
  deliveries: number;
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bad(message: string, hint: string): StoreError {
  return new StoreError(400, message, hint);
}

function nonEmptyString(value: unknown, field: string, hint: string): string {
  if (typeof value !== 'string' || !value.trim()) throw bad(`"${field}" must be a non-empty string`, hint);
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw bad(`"${field}" must be a string`, `Pass ${field} as text.`);
  return value;
}

/** One of `allowed` (absent: `fallback`), else 400. */
export function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string, fallback: T): T {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw bad(`"${field}" must be one of ${allowed.join(', ')} (got ${JSON.stringify(value)})`, `Use one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

function positiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw bad(`"${field}" must be a whole number >= 1`, `Pass ${field} as a 1-based number.`);
  return value;
}

export class AgentBridge extends EventEmitter {
  private readonly root?: string;
  private readonly presenceWindowMs: number;
  private readonly queue: AgentEvent[] = [];
  private readonly waiters: PendingWaiter<AgentEvent>[] = [];
  private readonly statusMap = new Map<string, StatusEntry>();
  private readonly notifications: NotificationEntry[] = [];
  private readonly logEntries: LogEntry[] = [];
  private diagnosticList: Diagnostic[] = [];
  private readonly dialogs = new Map<string, DialogRecord>();
  private agentName?: string;
  private transport?: AgentTransport;
  /** Open MCP pipes whose agent greeted (each keeps the agent connected). */
  private holds = 0;
  /** Event id → its MCP text (insertion order = age). */
  private readonly mcpTexts = new Map<string, string>();
  private lastSeenMs?: number;
  /** A hello or a wait happened in this server run (before that, agent requests are not presence). */
  private greeted = false;
  /** *(M6)* The last greeted MCP pipe closed: the 90 s window does not count until the agent's next request. */
  private gone = false;
  /**
   * *(compile updates, spec §6.4)* The compile the agent is working on (its log lines carry the id), and the
   * event whose delivery set it (absent when `setAgentCompile` did).
   */
  private agentCompile: { id: string; fromEvent?: string } | null = null;
  /** *(agent compiles)* Turns and compile work per consumer (see the module header). */
  private readonly consumers = new Map<string, ConsumerState>();
  /** *(agent compiles)* Turn records by message id (insertion order = age). */
  private readonly turns = new Map<string, TurnRecord>();
  /** *(agent compiles)* Compiles whose compile event was handed over (insertion order = age). */
  private readonly deliveredCompiles = new Set<string>();
  /** *(background tasks)* see the module header. */
  private readonly board = new TaskBoard();
  private readonly record?: (e: ConversationEntry) => boolean;
  private readonly undone?: () => readonly UndoneChange[];
  /** *(tracked prompts)* Compiles requested in a left-out turn (insertion order = age). */
  private readonly leftOutCompiles = new Set<string>();
  /** *(graphs by default)* The last message the agent got, and the one it had before (`requeue`: it never got this one). */
  private lastMessage: { id: string; before: { id: string; before: null } | null } | null = null;
  /** *(tracked prompts)* A session closed while it was left out. */
  private leftOutGone = false;
  /** Halugraph terminals that ended with an agent in them, and have made no request since (the newest). */
  private readonly endedTerminals = new Set<string>();
  /** *(tracked prompts)* Stored user line → its `message` event and first line, as long as that event waits or has a turn. */
  private readonly storedMessages = new Map<string, { eventId: string; firstLine: string }>();
  /** *(tracked prompts)* Messages not delivered yet that no compile may quote: deleted, or sent while storing was off. */
  private readonly unquoted = new Set<string>();
  /** *(tracked prompts)* Messages not delivered yet that no compile may quote once the user stores. */
  private readonly unlessStored = new Set<string>();
  /** *(assistants)* The newest messages, by id (insertion order = age). */
  private readonly sent = new Map<string, SentMessage>();
  /** *(assistants)* An agent took a message since the last hello. */
  private hasMessage = false;
  /** *(assistants)* The halugraph terminal of the last command-line request, and whether it ended since. */
  private lastTerminal: { id: string; ended: boolean } | null = null;
  private lastBroadcastPresence = '';
  private lastSeenBroadcastMs = 0;
  private readonly presenceTimer: NodeJS.Timeout;
  private isClosed = false;

  constructor(opts: BridgeOptions = {}) {
    super();
    this.root = opts.root;
    this.record = opts.record;
    this.undone = opts.undone;
    this.presenceWindowMs = opts.presenceWindowMs ?? PRESENCE_WINDOW_MS;
    this.lastBroadcastPresence = this.presenceKey();
    this.presenceTimer = setInterval(() => this.reevaluatePresence(), opts.presenceIntervalMs ?? PRESENCE_INTERVAL_MS);
    this.presenceTimer.unref();
  }

  /** True after shutdown(). */
  get closed(): boolean {
    return this.isClosed;
  }

  // -------------------------------------------------------------------------
  // events
  // -------------------------------------------------------------------------

  /** Queue an event (or hand it to the oldest live waiter). Returns the stored event. */
  enqueue(event: NewAgentEvent, opts: EnqueueOptions = {}): AgentEvent {
    const full = { ...copy(event), id: newId('ev'), createdAt: nowIso() } as AgentEvent;
    if (typeof opts.mcpInstructions === 'string') this.rememberMcpText(full.id, opts.mcpInstructions);
    if (this.eventLeftOut(full)) this.noteLeftOut(full);
    if (opts.quote === false) this.unquoted.add(full.id);
    if (opts.quote === 'unless-stored') this.unlessStored.add(full.id);
    if (full.type === 'message') {
      this.sent.set(full.id, { id: full.id, at: full.createdAt, ...(full.via ? { via: full.via } : {}), phase: 'queued', holders: new Set() });
      while (this.sent.size > MAX_SENT) this.sent.delete(this.sent.keys().next().value as string);
    }
    const compile = opts.beforeCompiles ? this.queue.findIndex((e) => e.type === 'compile') : -1;
    if (compile >= 0) this.queue.splice(compile, 0, full);
    else this.queue.push(full);
    this.dispatch();
    this.changed();
    this.emit('enqueued');
    return copy(full);
  }

  /**
   * Put an event that could not be delivered back at the front of the queue. *(compile updates)* When its
   * delivery set the agent's compile, that is cleared: the agent never got it. *(agent compiles)* `drop`: only undo
   * what its delivery set and forget it (its MCP text too) — the caller decided it is stale (http.ts
   * `requeueUndelivered`: a compile event of a compile no longer queued; the bridge does not know compile states).
   */
  requeue(event: AgentEvent, opts: { drop?: boolean } = {}): void {
    if (this.agentCompile?.fromEvent !== undefined && this.agentCompile.fromEvent === event.id) this.agentCompile = null;
    // *(agent compiles)* the consumer never got it: the turn / the compile work its delivery set ends
    const sent = this.sent.get((event.type === 'message' ? event.id : this.messageOfEvent(event)) ?? '');
    for (const [id, c] of this.consumers) {
      if (c.turn?.fromEvent === event.id || c.working?.fromEvent === event.id) sent?.holders.delete(id);
      if (c.last?.id === event.id) c.last = c.last.before === undefined ? undefined : { id: c.last.before };
      if (c.turn?.fromEvent === event.id) c.turn = null;
      if (c.working?.fromEvent !== undefined && c.working.fromEvent === event.id) c.working = null;
      if (c.leftOut?.fromEvent !== undefined && c.leftOut.fromEvent === event.id) c.leftOut = null;
      if (c.leftOut?.successor === event.id) delete c.leftOut.successor;
    }
    if (event.type === 'compile') this.deliveredCompiles.delete(event.compileId);
    if (sent && sent.holders.size === 0) {
      sent.phase = event.type === 'message' ? 'queued' : 'over';
      delete sent.closed;
    }
    if (this.lastMessage?.id === event.id) this.lastMessage = this.lastMessage.before;
    if (opts.drop) {
      this.mcpTexts.delete(event.id);
      this.changed();
      return;
    }
    this.queue.unshift(copy(event));
    this.dispatch();
    this.changed();
  }

  /** Remove queued events matching `predicate`; returns them. */
  removeEvents(predicate: (event: AgentEvent) => boolean): AgentEvent[] {
    const removed: AgentEvent[] = [];
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (predicate(this.queue[i])) removed.unshift(...this.queue.splice(i, 1));
    }
    for (const e of removed) this.mcpTexts.delete(e.id);
    if (removed.length) this.changed();
    return removed;
  }

  /**
   * *(M6)* The event as an agent of `dialect` reads it (a copy): `mcp` → the MCP text given to `enqueue`
   * (timeout / shutdown events: written now), else the event's own (CLI) text.
   */
  inDialect(event: AgentEvent, dialect: Dialect): AgentEvent {
    const out = copy(event);
    if (dialect !== 'mcp') return out;
    if (event.type === 'timeout') out.instructions = timeoutInstructions(this.agentName, { dialect });
    else if (event.type === 'shutdown') out.instructions = shutdownInstructions({ root: this.root, dialect });
    else {
      const text = this.mcpTexts.get(event.id);
      if (text !== undefined) out.instructions = text;
    }
    return out;
  }

  /**
   * *(M6)* What a wait that ends without an event returns: a fresh `timeout` event (`shutdown` once the
   * bridge shut down). Takes nothing from the queue and changes no presence — the answer of an MCP call
   * superseded by a newer call on its connection (spec §6.5).
   */
  noEvent(): AgentEvent {
    return this.systemEvent(this.isClosed ? 'shutdown' : 'timeout');
  }

  /**
   * Queued events, oldest first (copies; nothing is consumed). *(tracked prompts)* `consumer`: the agent that reads them
   * (absent: the UI) — it now knows a left-out one.
   */
  peek(opts: { consumer?: string; terminal?: string } = {}): AgentEvent[] {
    if (opts.consumer !== undefined && this.queue.some((e) => this.eventLeftOut(e))) this.markLeftOut(opts.consumer, opts.terminal);
    return this.queue.map(copy);
  }

  get pendingEvents(): number {
    return this.queue.length;
  }

  /** Number of waits in progress. */
  get waiting(): number {
    return this.waiters.length;
  }

  /**
   * Long-poll for the next event: the oldest queued one (`takeNext`) at once, else block up to `timeoutMs`
   * (→ timeout event). After shutdown → a shutdown event at once.
   */
  wait(timeoutMs: number, opts: WaitOptions = {}): Waiter<AgentEvent> {
    // *(compile updates)* the agent is back in its loop: its lines no longer belong to a compile
    this.agentCompile = null;
    // *(agent compiles)* … and that consumer's turn ends
    const consumer = opts.consumer ?? (opts.transport === 'mcp' ? 'mcp' : CLI_CONSUMER);
    this.noteConsumer(consumer, opts.terminal);
    this.endTurn(consumer);
    this.messagesOver(consumer, 'over');
    this.consumerState(consumer).waited = true;
    if (this.isClosed) return settled(this.systemEvent('shutdown'));
    // waiting for events is the agent loop: it counts like a hello (an agent resuming after a restart)
    this.greeted = true;
    this.transport = opts.transport ?? 'cli';
    const given = opts.name?.trim() || undefined;
    const state = this.consumerState(consumer);
    if (opts.known && given !== undefined) state.name = given;
    // the presence is about the agent that waited last, its name like its transport
    this.agentName = state.name ?? this.agentName ?? given;
    this.lastSeenMs = Date.now();
    this.gone = false;
    const next = this.takeNext();
    if (next) {
      this.delivered(next, consumer, opts.terminal);
      this.presenceMaybeChanged(true);
      return settled(next);
    }
    const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
    if (ms === 0) {
      this.presenceMaybeChanged(false);
      return settled(this.systemEvent('timeout', consumer));
    }
    let resolve!: (e: AgentEvent) => void;
    const promise = new Promise<AgentEvent>((r) => (resolve = r));
    const waiter: PendingWaiter<AgentEvent> = { resolve, timer: null, alive: opts.alive ?? (() => true), done: false, consumer, terminal: opts.terminal };
    waiter.timer = setTimeout(() => this.finishWaiter(waiter, this.systemEvent('timeout', consumer)), ms);
    this.waiters.push(waiter);
    this.presenceMaybeChanged(true);
    return {
      promise,
      cancel: (cancelOpts) => {
        if (waiter.done) return;
        this.removeWaiter(waiter, cancelOpts?.activity !== false);
      },
      endIn: (left) => {
        if (waiter.done) return;
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.timer = setTimeout(() => this.finishWaiter(waiter, this.systemEvent('timeout', consumer)), left);
      },
    };
  }

  // -------------------------------------------------------------------------
  // presence
  // -------------------------------------------------------------------------

  /**
   * `hello`: mark the agent connected and remember its name (blank names keep the previous one) and
   * *(M6)* the transport it came over (default `cli`).
   */
  hello(name?: string, transport: AgentTransport = 'cli', consumer?: string): void {
    if (typeof name === 'string' && name.trim()) this.agentName = name.trim();
    this.agentCompile = null; // *(compile updates)* a (re)starting agent works on no compile yet
    const who = consumer ?? (transport === 'mcp' ? 'mcp' : CLI_CONSUMER);
    this.noteConsumer(who);
    this.endTurn(who); // *(agent compiles)* … and is in no turn
    this.messagesOver(who, 'lost');
    if (who !== CLI_CONSUMER) for (const m of this.sent.values()) if (m.holders.has(CLI_CONSUMER)) m.successor = true;
    this.hasMessage = false;
    const state = this.consumerState(who);
    if (name?.trim()) state.name = name.trim();
    state.greeted = true;
    delete state.last;
    this.transport = transport;
    this.greeted = true;
    this.lastSeenMs = Date.now();
    this.gone = false;
    this.presenceMaybeChanged(true);
  }

  /**
   * Any agent request: refresh lastSeen — once the agent said hello or waited (§6.4); ignored before. *(tracked prompts)*
   * `from`: who made it, and the running halugraph terminal it came from.
   */
  touch(from: { consumer?: string; terminal?: string } = {}): void {
    if (!this.greeted) return;
    if (from.consumer !== undefined) {
      this.seen(from.consumer, from.terminal);
      this.noteConsumer(from.consumer, from.terminal);
    }
    this.lastTerminal = from.terminal === undefined ? null : { id: from.terminal, ended: false };
    this.lastSeenMs = Date.now();
    this.gone = false;
    this.presenceMaybeChanged(false);
  }

  /**
   * *(M6)* An MCP pipe whose agent greeted: the agent counts as connected while it is open (spec §6.5).
   * Returns the release (idempotent). Releasing the last hold while the transport is `mcp` disconnects the
   * agent at once (its pipe closed: it quit); after a CLI hello / wait the 90 s rule applies instead.
   */
  holdPresence(): () => void {
    this.holds++;
    this.presenceMaybeChanged(false);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      if (this.holds === 0 && this.transport === 'mcp') this.gone = true;
      this.presenceMaybeChanged(false);
    };
  }

  presence(): AgentPresence {
    const waiting = this.waiters.length > 0;
    const recent = !this.gone && this.lastSeenMs !== undefined && Date.now() - this.lastSeenMs <= this.presenceWindowMs;
    const p: AgentPresence = { connected: waiting || recent || this.holds > 0, waiting };
    if (this.agentName !== undefined) p.name = this.agentName;
    if (this.lastSeenMs !== undefined) p.lastSeen = new Date(this.lastSeenMs).toISOString();
    if (this.transport !== undefined) p.transport = this.transport;
    return p;
  }

  // -------------------------------------------------------------------------
  // statuses
  // -------------------------------------------------------------------------

  /** Upsert a status by key (state defaults to busy, progress clamped to 0..1). */
  setStatus(input: StatusRequest): StatusEntry {
    if (!isPlainObject(input)) throw bad('status must be an object { key, text, state?, progress? }', 'Send {"key": "build", "text": "Bundling…"}.');
    const key = nonEmptyString(input.key, 'key', 'Give the status a short key such as "build" or "agent".');
    if (typeof input.text !== 'string') throw bad('"text" must be a string', 'Send the status line as "text".');
    const state = oneOf(input.state, STATUS_STATES, 'state', 'busy');
    const entry: StatusEntry = { key, text: input.text, state, updatedAt: nowIso() };
    if (input.progress !== undefined && input.progress !== null) {
      if (typeof input.progress !== 'number' || !Number.isFinite(input.progress)) throw bad('"progress" must be a number between 0 and 1', 'Pass progress as a fraction, e.g. 0.5.');
      entry.progress = Math.min(1, Math.max(0, input.progress));
    }
    this.statusMap.set(key, entry);
    this.changed();
    return copy(entry);
  }

  /** Remove a status; false when there was none. */
  removeStatus(key: string): boolean {
    const removed = this.statusMap.delete(key);
    if (removed) this.changed();
    return removed;
  }

  /** Current status for `key`. */
  status(key: string): StatusEntry | undefined {
    const s = this.statusMap.get(key);
    return s && copy(s);
  }

  // -------------------------------------------------------------------------
  // notifications & log
  // -------------------------------------------------------------------------

  /** Add a notification (toast); keeps the newest 50. Emits 'notification' and 'change'. */
  notify(input: NotifyRequest & { source?: NotificationEntry['source'] }, opts: { consumer?: string } = {}): NotificationEntry {
    if (!isPlainObject(input)) throw bad('notification must be an object { message, level?, title? }', 'Send {"message": "…"}.');
    const message = nonEmptyString(input.message, 'message', 'Send the notification text as "message".');
    const entry: NotificationEntry = {
      id: newId('n'),
      level: oneOf(input.level, NOTIFICATION_LEVELS, 'level', 'info'),
      message,
      source: input.source === 'server' ? 'server' : 'agent',
      createdAt: nowIso(),
    };
    const title = optionalString(input.title, 'title');
    if (title !== undefined) entry.title = title;
    if (entry.source === 'agent' && message !== READY_MESSAGE) {
      this.setMessageId(entry, opts.consumer);
      this.keep(entry, this.anyLeftOut() || this.openLeftOutTask(), {
        id: entry.id,
        from: 'agent',
        at: entry.createdAt,
        text: message,
        ...(title !== undefined ? { title } : {}),
        ...(entry.level !== 'info' ? { level: entry.level } : {}),
      });
    }
    this.notifications.push(entry);
    if (this.notifications.length > MAX_NOTIFICATIONS) this.notifications.splice(0, this.notifications.length - MAX_NOTIFICATIONS);
    this.emit('notification', copy(entry));
    this.changed();
    return copy(entry);
  }

  /**
   * Append to the agent log; keeps the newest 500. *(compile updates, spec §6.4)* An agent line carries the
   * compile the agent is working on (`compileId`; an id in the input is ignored), a server line the `compileId`
   * its caller passes, a user line none. *(background tasks)* `task`: the ids of a worker's update, from its task.
   * *(tracked prompts)* A user line's `context`, `origin` and `keep` go into the stored entry only; `eventId` is its event.
   * *(graphs by default)* A server line may carry the graph change it reports (`changeId`).
   */
  log(input: LogRequest & { source?: LogEntry['source']; compileId?: string; context?: MessageEvent['context']; origin?: MessageOrigin; keep?: false; eventId?: string; changeId?: string; via?: Via }, task?: Pick<AgentTask, 'id' | 'compileId'>): LogEntry {
    if (!isPlainObject(input)) throw bad('log entry must be an object { text, level? }', 'Send {"text": "…"}.');
    const text = nonEmptyString(input.text, 'text', 'Send the log line as "text".');
    const source: LogEntry['source'] = input.source === 'server' || input.source === 'user' ? input.source : 'agent';
    const entry: LogEntry = { id: newId('log'), level: oneOf(input.level, LOG_LEVELS, 'level', 'info'), text, source, createdAt: nowIso() };
    const compileId = task ? task.compileId : source === 'agent' ? this.agentCompile?.id : source === 'server' && typeof input.compileId === 'string' && input.compileId ? input.compileId : undefined;
    if (compileId !== undefined) entry.compileId = compileId;
    if (task) entry.taskId = task.id;
    if (source === 'server' && input.changeId !== undefined) entry.changeId = input.changeId;
    if (source === 'user') {
      const { context, origin, via } = input;
      if (via) entry.via = { ...via };
      this.keep(entry, input.keep === false, { id: entry.id, from: 'user', at: entry.createdAt, text, ...(context ? { context } : {}), ...(origin ? { origin } : {}), ...(via ? { via } : {}) });
      if (entry.stored && input.eventId !== undefined) this.storedMessages.set(entry.id, { eventId: input.eventId, firstLine: firstLineOf(text) });
    }
    this.logEntries.push(entry);
    if (this.logEntries.length > MAX_LOG) this.logEntries.splice(0, this.logEntries.length - MAX_LOG);
    this.emit('log', copy(entry));
    this.changed();
    return copy(entry);
  }

  /**
   * *(compile updates, spec §6.4)* The agent works on compile `id` now (a successful compile start / progress,
   * over either transport): its log lines carry the id until the compile ends, or its next `wait` or `hello`.
   */
  setAgentCompile(id: string, consumer: string = CLI_CONSUMER): void {
    this.agentCompile = { id };
    const c = this.consumerState(consumer);
    c.working = { id }; // *(agent compiles)* that consumer works on a compile
    // *(assistants)* one that never waits (tools used beside another transport) would hold the message for good
    const sent = this.sent.get(this.messageOfCompile(id) ?? '');
    if (sent && sent.holders.size === 0 && (c.waited || c.greeted)) this.hold(sent, consumer);
  }

  // -------------------------------------------------------------------------
  // *(agent compiles)* turns (see the module header)
  // -------------------------------------------------------------------------

  /** The consumer's open turn (a copy), or null. */
  turn(consumer: string = CLI_CONSUMER): AgentTurn | null {
    const open = this.consumers.get(consumer)?.turn;
    return open ? this.turnById(open.id) : null;
  }

  /** The turn of message `messageId` (a copy) — open or not —, or null when unknown / forgotten. */
  turnById(messageId: string): AgentTurn | null {
    const record = this.turns.get(messageId);
    if (!record) return null;
    const t: AgentTurn = { messageId: record.messageId, firstLine: record.firstLine, requested: [...record.requested], userCompiles: [...record.userCompiles] };
    if (record.origin !== undefined) t.origin = record.origin;
    if (record.leftOut) t.leftOut = true;
    if (record.unlessStored) t.unlessStored = true;
    return t;
  }

  /** The compile the consumer works on (its last event, or compile start / progress since its last wait), or null. */
  workingOn(consumer: string = CLI_CONSUMER): string | null {
    return this.consumers.get(consumer)?.working?.id ?? null;
  }

  /**
   * Hold one of turn `messageId`'s requests while a request is in flight: null when `MAX_TURN_REQUESTS` are requested
   * or in flight (or the turn is unknown). The finisher (once) records the compile, or with null gives the slot back.
   */
  reserveTurnRequest(messageId: string): ((compileId: string | null) => void) | null {
    const record = this.turns.get(messageId);
    if (!record || record.requested.length + record.inFlight >= MAX_TURN_REQUESTS) return null;
    record.inFlight++;
    let finished = false;
    return (compileId) => {
      if (finished) return;
      finished = true;
      record.inFlight--;
      if (compileId !== null) record.requested.push(compileId);
    };
  }

  /** The artist requested compile `id`: recorded in every open turn (spec §5.6 “Replacing”). */
  noteUserCompile(id: string): void {
    for (const c of this.consumers.values()) {
      const record = c.turn ? this.turns.get(c.turn.id) : undefined;
      if (record && !record.userCompiles.includes(id)) record.userCompiles.push(id);
    }
  }

  /** True when a compile event of compile `id` was handed over (and not requeued since). */
  compileDelivered(id: string): boolean {
    return this.deliveredCompiles.has(id);
  }

  /** A consumer that is gone (a closed MCP session): its state is dropped (turn records stay for dialogs' answers). */
  forgetConsumer(consumer: string): void {
    if (this.consumers.get(consumer)?.leftOut) this.leftOutGone = true;
    for (const d of this.dialogs.values()) if (d.consumer === consumer) delete d.consumer;
    this.consumers.delete(consumer);
    const at = Date.now();
    for (const m of this.sent.values()) {
      if (m.holders.delete(consumer) && m.holders.size === 0) {
        m.closed = { at, known: new Set([...this.consumers.keys()].filter((id) => id !== CLI_CONSUMER || !this.cliSilent())) };
      } else if (m.closed && !m.closed.known.has(consumer)) {
        m.closed.at = at;
      }
    }
  }

  // -------------------------------------------------------------------------
  // *(assistants, spec §13.19)* messages and what belongs to them (see the module header)
  // -------------------------------------------------------------------------

  /** The message for which compile `id` was requested. */
  messageOfCompile(id: string): string | undefined {
    for (const t of this.turns.values()) if (t.requested.includes(id)) return t.messageId;
    return undefined;
  }

  /** What brief.ts reads. `isActive`: is this compile queued or running? */
  briefSource(isActive: (compileId: string) => boolean): BriefSource {
    this.settleClosed();
    const agent = this.presence();
    if (this.lastTerminal?.ended && !agent.waiting && this.holds === 0) agent.connected = false;
    return {
      agent,
      busy: !this.gone && !this.lastTerminal?.ended && [...this.consumers.values()].some((c) => c.turn !== null || (c.working !== null && !c.working.ended)),
      asking: [...this.dialogs.values()].some((d) => d.waiters.some((w) => w.consumer !== undefined && w.alive())),
      messages: [...this.sent.values()].map((m) => ({ id: m.id, at: m.at, ...(m.via ? { via: m.via } : {}), state: this.messageState(m, isActive) })),
      notifications: this.notifications,
      dialogs: [...this.dialogs.values()].map((d) => d.entry),
    };
  }

  /** A sign of `consumer`, or its session opened (mcp/session.ts): who is there when another one's session closes. */
  noteConsumer(consumer: string, terminal?: string): void {
    this.settleClosed();
    this.consumerState(consumer).seenMs = Date.now();
    if (consumer !== CLI_CONSUMER) return;
    for (const m of this.sent.values()) {
      if (!m.ended || !m.holders.has(consumer)) continue;
      if (terminal === undefined || terminal === m.terminal) delete m.ended; // it outlived its terminal (tmux)
      else {
        m.holders.delete(consumer);
        if (m.holders.size === 0) m.phase = 'lost';
      }
    }
  }

  /** `consumer` got the message, or an event of it. */
  private hold(m: SentMessage, consumer: string, terminal?: string): void {
    m.phase = 'open';
    m.holders.add(consumer);
    delete m.closed;
    if (consumer !== CLI_CONSUMER) return;
    delete m.ended;
    delete m.successor;
    if (terminal === undefined) delete m.terminal;
    else m.terminal = terminal;
  }

  /** Messages of a closed session are lost when no new consumer is there and the presence limit passed. */
  private settleClosed(): void {
    for (const m of this.sent.values()) {
      const { closed } = m;
      if (!closed || Date.now() - closed.at <= this.presenceWindowMs) continue;
      if ([...this.consumers.keys()].some((id) => !closed.known.has(id) && (id !== CLI_CONSUMER || !this.cliSilent()))) continue;
      m.phase = 'lost';
      delete m.closed;
    }
  }

  /** Only a command-line agent has it, and that one is known to be gone (module header). */
  private holderGone(m: SentMessage): boolean {
    return m.holders.size === 1 && m.holders.has(CLI_CONSUMER) && (m.ended === true || (m.successor === true && this.cliSilent()));
  }

  /** No command-line agent made a request for the presence limit (since `seenMs`), and nothing says that one still works. */
  private cliSilent(seenMs = this.consumers.get(CLI_CONSUMER)?.seenMs ?? 0): boolean {
    if (Date.now() - seenMs <= this.presenceWindowMs) return false;
    const blocked = (w: PendingWaiter<never>): boolean => w.consumer === CLI_CONSUMER;
    const working = this.consumers.get(CLI_CONSUMER)?.working ?? null;
    return !(
      this.waiters.some(blocked) ||
      [...this.dialogs.values()].some((d) => d.waiters.some(blocked)) ||
      (working !== null && !working.ended) ||
      this.board.list().some(isOpenTask)
    );
  }

  private messageState(m: SentMessage, isActive: (compileId: string) => boolean): MessageProgress {
    if (m.phase === 'queued') return 'queued';
    if ([...this.dialogs.values()].some(({ entry: e }) => e.state === 'open' && e.source === 'agent' && e.kind !== 'say' && e.messageId === m.id)) return 'needs-you';
    if (
      (m.phase === 'open' && !this.holderGone(m)) ||
      this.queue.some((e) => this.turnOfEvent(e) === m.id) ||
      this.board.list().some((t) => t.messageId === m.id && isOpenTask(t)) ||
      this.turns.get(m.id)?.requested.some(isActive)
    ) {
      return 'working';
    }
    return m.phase === 'over' ? 'done' : 'lost';
  }

  /** `consumer` waits or says hello: what only it had, and what a session that closed before it came left, is over. */
  private messagesOver(consumer: string, phase: 'over' | 'lost'): void {
    for (const m of this.sent.values()) {
      const had = m.holders.delete(consumer) && m.holders.size === 0;
      if (!had && !(m.closed && !m.closed.known.has(consumer))) continue;
      m.phase = phase;
      delete m.closed;
    }
  }

  /** The message whose turn an `answer` or `task` event reopens. */
  private turnOfEvent(event: AgentEvent): string | undefined {
    if (event.type === 'answer') return this.dialogs.get(event.dialogId)?.turnId;
    return event.type === 'task' ? this.board.record(event.taskId)?.turnId : undefined;
  }

  /** The message an `answer`, a `task` or a `compile` event belongs to. */
  private messageOfEvent(event: AgentEvent): string | undefined {
    return event.type === 'compile' ? this.messageOfCompile(event.compileId) : this.turnOfEvent(event);
  }

  /** The message that what `consumer` does now belongs to (module header). */
  private aboutMessage(consumer: string = CLI_CONSUMER): string | undefined {
    const c = this.consumers.get(consumer);
    if (c?.turn) return c.turn.id;
    if (c?.working) return this.messageOfCompile(c.working.id);
    if (c?.last) return c.last.id;
    const loops = (s: ConsumerState | undefined): boolean => s?.waited === true || s?.greeted === true;
    if (!loops(c)) {
      // a new session goes on with what a closed one left
      const left = [...this.sent.values()].findLast((m) => m.closed && !m.closed.known.has(consumer));
      if (left) return left.id;
    } else if ([...this.consumers].some(([id, other]) => id !== consumer && loops(other))) return undefined;
    return this.hasMessage ? this.lastMessage?.id : undefined;
  }

  private setMessageId(target: { messageId?: string }, consumer: string | undefined): void {
    const id = this.aboutMessage(consumer);
    if (id !== undefined) target.messageId = id;
  }

  // -------------------------------------------------------------------------
  // *(tracked prompts, spec §6.7)* the stored conversation (see the module header)
  // -------------------------------------------------------------------------

  /** Does any consumer know something the user left out? (One agent can use the client and MCP side by side.) */
  anyLeftOut(): boolean {
    return this.leftOutGone || [...this.consumers].some(([id, c]) => this.counts(id, c));
  }

  /** *(graphs by default, spec §5.5)* What a graph change made now belongs to: the user's last message the agent has. */
  changeContext(): { messageId?: string; leftOut: boolean } {
    return { ...(this.lastMessage ? { messageId: this.lastMessage.id } : {}), leftOut: this.anyLeftOut() || this.openLeftOutTask() };
  }

  /** The halugraph terminal session `id` ended, and what ran in it. */
  terminalEnded(id: string): void {
    this.endedTerminals.add(id);
    while (this.endedTerminals.size > MAX_ENDED_TERMINALS) this.endedTerminals.delete(this.endedTerminals.values().next().value as string);
    for (const c of this.consumers.values()) if (c.leftOut?.terminal === id) c.leftOut.ended = true;
    if (this.lastTerminal?.id === id) this.lastTerminal.ended = true;
    for (const m of this.sent.values()) if (m.terminal === id && m.holders.has(CLI_CONSUMER)) m.ended = true;
  }

  /** Is this consumer left out, and its agent not known to be gone (module header)? */
  private counts(id: string, c: ConsumerState): boolean {
    const l = c.leftOut;
    if (!l) return false;
    if (id !== CLI_CONSUMER) return true;
    if (l.ended) return false;
    return l.successor === undefined || !this.cliSilent(l.seenMs);
  }

  /** The consumer read something left out. */
  private markLeftOut(consumer: string, terminal: string | undefined, fromEvent?: string): void {
    const c = this.consumerState(consumer);
    const known = c.leftOut === null || c.leftOut.terminal === terminal ? terminal : undefined;
    c.leftOut = { seenMs: Date.now(), ...(known !== undefined ? { terminal: known } : {}), ...(fromEvent !== undefined ? { fromEvent } : {}) };
  }

  /** A sign of an agent of `consumer`: of the left-out one, unless it is known to come from another terminal. */
  private seen(consumer: string, terminal: string | undefined): void {
    if (terminal !== undefined) this.endedTerminals.delete(terminal); // it outlived its terminal (tmux)
    const l = this.consumers.get(consumer)?.leftOut;
    if (!l || (terminal !== undefined && l.terminal !== undefined && terminal !== l.terminal)) return;
    l.seenMs = Date.now();
    delete l.ended;
  }

  /** A blocked call of `consumer` is over: a sign of life until now, but no new request, so an ended terminal stays ended. */
  private waitOver(consumer: string, terminal: string | undefined): void {
    const c = this.consumers.get(consumer);
    if (c) c.seenMs = Date.now();
    const l = c?.leftOut;
    if (l && !l.ended && (terminal === undefined || l.terminal === undefined || terminal === l.terminal)) l.seenMs = Date.now();
  }

  /** Is a left-out task open whose agent is not known to be gone with its terminal? */
  private openLeftOutTask(): boolean {
    return this.board.hasOpenLeftOut((terminal) => this.endedTerminals.has(terminal));
  }

  /** Compile `id` was requested in a left-out turn: its event and its task are left out. */
  leaveOutCompile(id: string): void {
    this.leftOutCompiles.add(id);
    while (this.leftOutCompiles.size > MAX_DELIVERED_COMPILES) this.leftOutCompiles.delete(this.leftOutCompiles.values().next().value as string);
  }

  /** Tells the agent that reads this answer in a call what an `answer` event would say beside it. */
  answerHint(dialog: DialogEntry): string | undefined {
    return answerHint(dialog, this.dialogLeftOut(dialog.id));
  }

  /** Is this dialog, or its answer, left out? */
  dialogLeftOut(id: string): boolean {
    return this.dialogs.get(id)?.leftOut === true;
  }

  /** Is this task left out? */
  taskLeftOut(id: string): boolean {
    return this.board.record(id)?.leftOut === true;
  }

  /** The stored entries of this run that the state still holds. */
  storedIds(): string[] {
    const dialogs = [...this.dialogs.values()].map((r) => r.entry);
    return [...this.logEntries, ...this.notifications, ...dialogs, ...this.board.list()].filter((e) => e.stored === true).map((e) => e.id);
  }

  /**
   * The user deletes stored entry `id`: when it is a message, no compile requested from now on quotes it. Returns its first
   * line, as earlier compiles quote it. Can be repeated until `forget`.
   */
  unquote(id: string): string | undefined {
    const message = this.storedMessages.get(id);
    if (!message) return undefined;
    const turn = this.turns.get(message.eventId);
    if (turn) turn.firstLine = '';
    else this.unquoted.add(message.eventId);
    return message.firstLine;
  }

  /**
   * The user deleted stored entry `id`: a line, a notification and an ended task leave the state, a question stays without
   * its record. `firstLine`: of a deleted message, as compiles quote it. Not found: unknown, or not stored.
   */
  forget(id: string): { found: boolean; firstLine?: string } {
    const isIt = (e: { id: string; stored?: boolean }): boolean => e.id === id && e.stored === true;
    const line = this.logEntries.findIndex(isIt);
    const notification = this.notifications.findIndex(isIt);
    const dialog = this.dialogs.get(id);
    const task = this.board.record(id);
    const firstLine = this.unquote(id);
    const out: { found: boolean; firstLine?: string } = { found: true, ...(firstLine === undefined ? {} : { firstLine }) };
    if (line >= 0 || this.storedMessages.has(id)) {
      if (line >= 0) this.logEntries.splice(line, 1);
      this.storedMessages.delete(id);
    } else if (notification >= 0) {
      this.notifications.splice(notification, 1);
    } else if (dialog?.entry.stored === true) {
      dialog.entry.stored = false;
      dialog.forgotten = true;
    } else if (task?.task.stored === true && !task.forgotten) {
      task.forgotten = true;
    } else {
      return { found: false };
    }
    this.changed();
    return out;
  }

  /** Give an entry to the store and mark its source, or mark it left out. */
  private keep(target: { stored?: boolean }, leftOut: boolean, entry: ConversationEntry): void {
    if (leftOut) target.stored = false;
    else if (this.record?.(entry)) target.stored = true;
  }

  private turnLeftOut(turnId: string | undefined): boolean {
    return turnId !== undefined && this.turns.get(turnId)?.leftOut === true;
  }

  private leaveOutTurn(turnId: string | undefined): void {
    const turn = turnId === undefined ? undefined : this.turns.get(turnId);
    if (!turn) return;
    turn.leftOut = true;
    this.board.leaveOut({ turnId: turn.messageId });
  }

  /** Does `event` carry something left out, or follow from it? */
  private eventLeftOut(event: AgentEvent): boolean {
    if (event.type === 'message') return event.keep === false;
    if (event.type === 'compile') return this.leftOutCompiles.has(event.compileId);
    if (event.type === 'answer') {
      const dialog = this.dialogs.get(event.dialogId);
      return event.keep === false || dialog?.leftOut === true || this.turnLeftOut(dialog?.turnId);
    }
    if (event.type === 'task') {
      const task = this.board.record(event.taskId);
      return task?.leftOut === true || this.turnLeftOut(task?.turnId);
    }
    return false;
  }

  /** Both texts of a message say what the user undid since the last one, also what they undid after they wrote it. */
  private noteUndone(event: AgentEvent): void {
    const undone = this.undone?.() ?? [];
    if (undone.length === 0) return;
    event.instructions = withUndone(event.instructions, undone);
    const mcp = this.mcpTexts.get(event.id);
    if (mcp !== undefined) this.mcpTexts.set(event.id, withUndone(mcp, undone));
  }

  /** Both texts of a left-out event end with the note, once. */
  private noteLeftOut(event: AgentEvent): void {
    const noted = (text: string): string => (text.endsWith(LEFT_OUT_NOTE) ? text : `${text}\n${LEFT_OUT_NOTE}`);
    event.instructions = noted(event.instructions);
    const mcp = this.mcpTexts.get(event.id);
    if (mcp !== undefined) this.mcpTexts.set(event.id, noted(mcp));
  }

  /**
   * *(compile updates, spec §6.4)* Compile `id` ended (`compile done`, a cancel): the agent's lines no longer
   * belong to it — they would only be hidden inside its ended card. Another compile's tie stays.
   */
  compileEnded(id: string): void {
    if (this.agentCompile?.id === id) this.agentCompile = null;
    for (const c of this.consumers.values()) if (c.working?.id === id) c.working.ended = true;
  }

  // -------------------------------------------------------------------------
  // *(background tasks, spec §6.6)* see the module header
  // -------------------------------------------------------------------------

  /** Every open task and the ones that ended last, oldest first (copies). */
  tasks(): AgentTask[] {
    return this.board.list();
  }

  /** One task (a copy), or 404. */
  task(id: string): AgentTask {
    return copy(this.board.require(id).task);
  }

  /** The open task that builds compile `compileId` (a copy). */
  openTaskOf(compileId: string): AgentTask | undefined {
    const task = this.board.openCompileTask();
    return task?.compileId === compileId ? task : undefined;
  }

  /** Open a task. Without a compile it belongs to the consumer's open turn. */
  startTask(input: { title?: unknown; kind?: unknown; compileId?: unknown }, opts: { consumer?: string } = {}): AgentTask {
    const consumer = opts.consumer ?? CLI_CONSUMER;
    const task = this.board.start(input, this.consumers.get(consumer)?.turn?.id);
    const about = task.compileId === undefined ? this.aboutMessage(consumer) : this.messageOfCompile(task.compileId);
    if (about !== undefined) this.board.require(task.id).task.messageId = about;
    if (this.anyLeftOut() || (task.compileId !== undefined && this.leftOutCompiles.has(task.compileId))) this.board.leaveOut({ id: task.id, terminal: this.consumers.get(consumer)?.leftOut?.terminal });
    this.changed();
    return this.task(task.id);
  }

  /** The start of a task failed: forget it, without an event. */
  dropTask(id: string): void {
    this.board.drop(id);
    this.dispatch();
    this.changed();
  }

  /** Check an update without making it (throws the refusal `updateTask` would). */
  checkTaskUpdate(id: string, input: { text?: unknown; state?: unknown; progress?: unknown }): TaskChange {
    return this.board.check(id, input);
  }

  /** An agent's update: the state, the log line of a running / blocked one, the event of a blocked / done / failed one. */
  updateTask(id: string, input: { text?: unknown; state?: unknown; progress?: unknown }): AgentTask {
    const wasBlocked = this.board.record(id)?.task.state === 'blocked';
    const { task, changed } = this.board.update(id, input);
    if (!changed) return task;
    this.withdrawTaskEvent(id);
    // *(tracked prompts)* it goes on with a decision that may be the left-out answer
    if (wasBlocked && task.state === 'running' && this.anyLeftOut()) this.board.leaveOut({ id });
    if ((task.state === 'done' || task.state === 'failed') && task.compileId === undefined) {
      const record = this.board.require(id);
      const entry: ConversationEntry = { id, from: 'task', at: task.finishedAt ?? task.updatedAt, text: task.text ?? '', title: task.title, state: task.state };
      this.keep(record.task, record.leftOut === true || this.anyLeftOut(), entry);
    }
    if (task.state === 'running' || task.state === 'blocked') {
      this.log({ text: task.text ?? '', level: task.state === 'blocked' ? 'warning' : 'info' }, task);
    }
    // the agent's own `cancelled` tells the lead nothing it does not know
    if (task.state !== 'running' && task.state !== 'cancelled') this.queueTaskEvent(task);
    this.changed();
    return this.task(id);
  }

  /** End an open task (its compile ended, or the user cancelled it); a no-op when it has ended. */
  endTask(id: string, state: EndState, text: string | undefined, opts: { event: boolean }): void {
    if (!this.board.end(id, state, text)) return;
    this.withdrawTaskEvent(id);
    if (opts.event) this.queueTaskEvent(this.task(id));
    this.dispatch(); // compile events were held for a compile task
    this.changed();
  }

  /** The user cancels a task without a compile: false when it has ended; 409 for an open one with a compile. */
  cancelTask(id: string): boolean {
    this.board.assertCancellable(id);
    const open = this.board.require(id).task.finishedAt === undefined;
    this.endTask(id, 'cancelled', undefined, { event: true });
    return open;
  }

  /** Compile `compileId` was handed to a background task: no consumer works on it, no agent line belongs to it. */
  releaseCompile(compileId: string): void {
    if (this.agentCompile?.id === compileId) this.agentCompile = null;
    for (const c of this.consumers.values()) if (c.working?.id === compileId) c.working = null;
  }

  /** Is `event` still the newest event of its task? (Else it is stale and must not go back to the queue.) */
  isCurrentTaskEvent(event: TaskEvent): boolean {
    return this.board.record(event.taskId)?.eventId === event.id;
  }

  private withdrawTaskEvent(id: string): void {
    const record = this.board.record(id);
    if (record?.eventId === undefined) return;
    const eventId = record.eventId;
    delete record.eventId;
    this.removeEvents((e) => e.id === eventId);
  }

  private queueTaskEvent(task: AgentTask): void {
    const event: Omit<TaskEvent, 'id' | 'createdAt'> = { type: 'task', taskId: task.id, title: task.title, state: task.state as TaskEvent['state'], instructions: taskInstructions(task) };
    if (task.text !== undefined) event.text = task.text;
    if (task.compileId !== undefined) event.compileId = task.compileId;
    const queued = this.enqueue(event, { mcpInstructions: taskInstructions(task, { dialect: 'mcp' }), beforeCompiles: true });
    const record = this.board.record(task.id);
    if (record) record.eventId = queued.id;
  }

  // -------------------------------------------------------------------------
  // diagnostics
  // -------------------------------------------------------------------------

  /**
   * Add agent (or server) diagnostics. All inputs are validated first (400, nothing added). A port given
   * only by name gets `index: -1` (unknown) unless the caller resolved it.
   */
  addDiagnostics(inputs: DiagnosticInput[], source: Extract<DiagnosticSource, 'agent' | 'server'> = 'agent'): Diagnostic[] {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw bad('"diagnostics" must be a non-empty list', 'Send {"diagnostics": [{"message": "…", "graph": "main", "node": "osc1"}]}.');
    }
    const created = inputs.map((input, i) => this.toDiagnostic(input, i, source));
    this.diagnosticList.push(...created);
    if (this.diagnosticList.length > MAX_DIAGNOSTICS) this.diagnosticList.splice(0, this.diagnosticList.length - MAX_DIAGNOSTICS);
    this.changed();
    return created.map(copy);
  }

  /** Agent / server diagnostics, oldest first. */
  diagnostics(): Diagnostic[] {
    return this.diagnosticList.map(copy);
  }

  /** Remove all diagnostics, or only those of one compile; returns the removed ones. */
  clearDiagnostics(compileId?: string): Diagnostic[] {
    const removed = this.diagnosticList.filter((d) => compileId === undefined || d.compileId === compileId);
    if (removed.length === 0) return [];
    this.diagnosticList = this.diagnosticList.filter((d) => !removed.includes(d));
    this.changed();
    return removed.map(copy);
  }

  /** Remove one diagnostic; false when unknown. */
  dismissDiagnostic(id: string): boolean {
    const before = this.diagnosticList.length;
    this.diagnosticList = this.diagnosticList.filter((d) => d.id !== id);
    const removed = this.diagnosticList.length !== before;
    if (removed) this.changed();
    return removed;
  }

  // -------------------------------------------------------------------------
  // dialogs
  // -------------------------------------------------------------------------

  /**
   * Create an open dialog (actions default to ["OK"], duplicates dropped). *(Agent says)* `kind` is `ask` or `say`;
   * without one, a dialog the artist can only acknowledge (one action, no text field) is a `say` (spec §6.3).
   */
  createDialog(input: Omit<DialogRequest, 'wait'> & { wait?: unknown }, source: DialogEntry['source'] = 'agent', opts: { consumer?: string; terminal?: string } = {}): DialogEntry {
    if (!isPlainObject(input)) throw bad('dialog must be an object { title, markdown, actions?, input?, kind? }', 'Send {"title": "…", "markdown": "…"}.');
    const title = nonEmptyString(input.title, 'title', 'Give the dialog a short title.');
    if (input.markdown !== undefined && typeof input.markdown !== 'string') throw bad('"markdown" must be a string', 'Send the dialog body as markdown text.');
    const actions = this.dialogActions(input.actions);
    const spec = this.dialogInput(input.input);
    const { pageOnly, ...texts } = takePageOnly(title, input.markdown ?? '');
    const entry: DialogEntry = {
      id: newId('dlg'),
      ...texts,
      actions,
      input: spec,
      kind: this.dialogKind(input.kind, actions, spec),
      source,
      createdAt: nowIso(),
      state: 'open',
    };
    const consumer = opts.consumer ?? CLI_CONSUMER;
    const record: DialogRecord = { entry, consumer, terminal: opts.terminal, waiters: [], deliveries: 0 };
    // *(agent compiles)* a dialog opened during a turn belongs to it: its answer event reopens the turn
    const turn = this.consumers.get(consumer)?.turn;
    if (turn) record.turnId = turn.id;
    if (pageOnly) entry.pageOnly = true;
    if (source === 'agent') {
      this.setMessageId(entry, consumer);
      // *(tracked prompts)* a worker of a left-out task may ask, too
      if (this.anyLeftOut() || this.openLeftOutTask()) record.leftOut = true;
      this.keep(entry, record.leftOut === true, { id: entry.id, from: 'question', at: entry.createdAt, text: entry.markdown, title: entry.title, kind: entry.kind, choices: [...actions] });
    }
    this.dialogs.set(entry.id, record);
    this.changed();
    return copy(entry);
  }

  /** One dialog (open or closed), or undefined. */
  dialog(id: string): DialogEntry | undefined {
    const r = this.dialogs.get(id);
    return r && copy(r.entry);
  }

  /** Open dialogs, oldest first. */
  openDialogs(): DialogEntry[] {
    return [...this.dialogs.values()].filter((r) => r.entry.state === 'open').map((r) => copy(r.entry));
  }

  /**
   * Block until the dialog is answered / cancelled, the timeout elapses (→ the still-open dialog) or the
   * bridge shuts down. A closed dialog (or timeout 0) resolves at once. Unknown id → 404.
   */
  waitDialog(id: string, timeoutMs: number, opts: WaitOptions = {}): Waiter<DialogEntry> {
    const record = this.requireDialog(id);
    const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
    if (record.entry.state !== 'open' || ms === 0 || this.isClosed) {
      if (record.entry.state === 'answered' && record.leftOut && opts.consumer !== undefined) this.markLeftOut(opts.consumer, opts.terminal);
      return settled(copy(record.entry));
    }
    let resolve!: (d: DialogEntry) => void;
    const promise = new Promise<DialogEntry>((r) => (resolve = r));
    const waiter: PendingWaiter<DialogEntry> = { resolve, timer: null, alive: opts.alive ?? (() => true), done: false, consumer: opts.consumer, terminal: opts.terminal };
    const remove = () => {
      waiter.done = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      const i = record.waiters.indexOf(waiter);
      if (i >= 0) record.waiters.splice(i, 1);
      if (waiter.consumer !== undefined) this.waitOver(waiter.consumer, waiter.terminal);
    };
    waiter.timer = setTimeout(() => {
      remove();
      resolve(copy(record.entry));
    }, ms);
    record.waiters.push(waiter);
    return { promise, cancel: () => (waiter.done ? undefined : remove()) };
  }

  /**
   * The user answers a dialog. `action` must be one of its actions (400); the dialog must be open (409).
   * Blocked waiters receive the dialog; without a live waiter an `answer` event is queued. *(tracked prompts)* `keep:
   * false`: the user leaves the answer out of the stored conversation. *(assistants)* `via`: it came through the user's
   * assistant; `fromAgent`: it did not come from the user's side. A page-only dialog takes neither (403 `page-only`).
   */
  answerDialog(id: string, action: string, text?: string, opts: { keep?: false; via?: Via; fromAgent?: boolean } = {}): DialogEntry {
    const record = this.requireDialog(id);
    const entry = record.entry;
    if (entry.state !== 'open') {
      throw new StoreError(409, `dialog ${id} is not open (it was ${entry.state})`, 'Only open dialogs can be answered.');
    }
    if (entry.pageOnly && (opts.via || opts.fromAgent)) {
      throw new StoreError(403, 'only the project window can answer this question', say('The user answers it in the halugraph window.'), 'page-only');
    }
    if (typeof action !== 'string' || !entry.actions.includes(action)) {
      throw bad(`"${String(action)}" is not an action of dialog ${id}`, `Choose one of: ${entry.actions.map((a) => JSON.stringify(a)).join(', ')}.`);
    }
    if (text !== undefined && text !== null && typeof text !== 'string') throw bad('"text" must be a string', 'Send the text field value as a string.');
    entry.state = 'answered';
    entry.answer = { action, answeredAt: nowIso() };
    if (typeof text === 'string') entry.answer.text = text;
    if (opts.via) entry.answer.via = { ...opts.via };
    if (opts.keep === false) record.leftOut = true;
    // *(tracked prompts)* without the title of a question that is not stored: it was asked before the user agreed
    if (entry.source === 'agent' && !record.leftOut && !record.forgotten && (entry.kind !== 'say' || text?.trim())) {
      this.record?.({ id, from: 'answer', at: entry.answer.answeredAt, text: text ?? '', ...(entry.stored ? { title: entry.title } : {}), action, ...(opts.via ? { via: opts.via } : {}) });
    }
    const live = this.releaseDialogWaiters(record);
    record.deliveries = live;
    if (live === 0) this.queueAnswer(entry, entry.answer, record.leftOut);
    this.pruneClosedDialogs();
    this.changed();
    return copy(entry);
  }

  /**
   * *(M6)* The answer of dialog `id` reached a waiter that could not deliver it (an MCP call cancelled or
   * closed on its way out): when no other waiter that got the answer is left, queue the `answer` event
   * the agent would have got without a waiter. Exactly once: nothing when the answer already went into an
   * event (a read of a dialog answered earlier is no delivery), nothing while another waiter delivered it,
   * nothing for a dialog that is not answered. Returns whether an event was queued.
   */
  answerUndelivered(id: string): boolean {
    const record = this.dialogs.get(id);
    const answer = record?.entry.state === 'answered' ? record.entry.answer : undefined;
    if (!record || !answer || record.deliveries <= 0) return false;
    record.deliveries--;
    if (record.deliveries > 0) return false;
    if (this.queue.some((e) => e.type === 'answer' && e.dialogId === id)) return false;
    this.queueAnswer(record.entry, answer, record.leftOut);
    return true;
  }

  /** Cancel an open dialog (waiters get it, nothing is queued). A closed dialog is returned unchanged. */
  cancelDialog(id: string): DialogEntry {
    const record = this.requireDialog(id);
    if (record.entry.state === 'open') {
      record.entry.state = 'cancelled';
      this.releaseDialogWaiters(record);
      this.pruneClosedDialogs();
      this.changed();
    }
    return copy(record.entry);
  }

  // -------------------------------------------------------------------------
  // state & lifecycle
  // -------------------------------------------------------------------------

  getState(): BridgeState {
    return {
      agent: this.presence(),
      statuses: [...this.statusMap.values()].map(copy),
      diagnostics: this.diagnostics(),
      dialogs: this.openDialogs(),
      notifications: this.notifications.map(copy),
      log: this.logEntries.map(copy),
      pendingEvents: this.queue.length,
      tasks: this.tasks(),
    };
  }

  /** Resolve every waiter (events → shutdown event, dialogs → as they are); later waits return at once. */
  shutdown(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    clearInterval(this.presenceTimer);
    for (const w of [...this.waiters]) this.finishWaiter(w, this.systemEvent('shutdown'));
    for (const record of this.dialogs.values()) {
      for (const w of record.waiters.splice(0)) {
        w.done = true;
        if (w.timer) clearTimeout(w.timer);
        w.resolve(copy(record.entry));
      }
    }
    this.changed();
  }

  /** shutdown() + stop timers. */
  dispose(): void {
    this.shutdown();
    clearInterval(this.presenceTimer);
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  private systemEvent(type: 'timeout' | 'shutdown', consumer?: string): AgentEvent {
    const name = (consumer === undefined ? undefined : this.consumers.get(consumer)?.name) ?? this.agentName;
    const instructions = type === 'timeout' ? timeoutInstructions(name) : shutdownInstructions({ root: this.root });
    return { id: newId('ev'), type, createdAt: nowIso(), instructions };
  }

  /** Take the oldest queued event, or while a background task builds a compile the oldest that is not a `compile` event. */
  private takeNext(): AgentEvent | undefined {
    const held = this.board.openCompileTask() !== undefined;
    const i = held ? this.queue.findIndex((e) => e.type !== 'compile') : 0;
    return i < 0 || i >= this.queue.length ? undefined : this.queue.splice(i, 1)[0];
  }

  /** Hand queued events to live waiters, oldest first on both sides (the waiter is checked first: none is taken for a dead one). */
  private dispatch(): void {
    while (this.queue.length && this.waiters.length) {
      const waiter = this.waiters[0];
      if (!waiter.alive()) {
        this.removeWaiter(waiter);
        continue;
      }
      const next = this.takeNext();
      if (!next) return;
      this.finishWaiter(waiter, next);
    }
  }

  private finishWaiter(waiter: PendingWaiter<AgentEvent>, event: AgentEvent): void {
    this.removeWaiter(waiter);
    this.delivered(event, waiter.consumer ?? CLI_CONSUMER, waiter.terminal);
    waiter.resolve(event);
  }

  /**
   * *(compile updates)* A wait hands `event` over: a `compile` event ties the agent's lines to its compile (a
   * `cancel` event does not: that compile has ended, the acknowledgement is an ordinary line).
   * *(agent compiles)* For `consumer` it is the last event now: a `message` opens its turn, an `answer` to a dialog of a
   * turn (*(background tasks)* a `task` event of a task of a turn) reopens that turn, a `compile` event is the compile it works on; anything else leaves neither.
   */
  private delivered(event: AgentEvent, consumer: string, terminal?: string): void {
    if (event.type === 'compile') this.agentCompile = { id: event.compileId, fromEvent: event.id };
    const c = this.consumerState(consumer);
    c.turn = null;
    c.working = null;
    if (event.type === 'compile') {
      c.working = { id: event.compileId, fromEvent: event.id };
      this.deliveredCompiles.delete(event.compileId);
      this.deliveredCompiles.add(event.compileId);
      while (this.deliveredCompiles.size > MAX_DELIVERED_COMPILES) this.deliveredCompiles.delete(this.deliveredCompiles.values().next().value as string);
    } else if (event.type === 'message') {
      this.noteUndone(event);
      this.lastMessage = { id: event.id, before: this.lastMessage && { id: this.lastMessage.id, before: null } };
      if (!this.turns.has(event.id)) {
        const firstLine = this.unquoted.delete(event.id) ? '' : firstLineOf(event.text);
        const record: TurnRecord = { messageId: event.id, firstLine, requested: [], userCompiles: [], inFlight: 0 };
        if (this.unlessStored.delete(event.id)) record.unlessStored = true;
        if (event.origin === 'problems' || event.origin === 'review') record.origin = event.origin;
        this.turns.set(event.id, record);
        while (this.turns.size > MAX_TURNS) this.forgetTurn(this.turns.keys().next().value as string);
      }
      c.turn = { id: event.id, fromEvent: event.id };
      c.last = { id: event.id, ...(c.last ? { before: c.last.id } : {}) };
      this.hasMessage = true;
    } else if (event.type === 'answer' || event.type === 'task') {
      const turnId = this.turnOfEvent(event);
      if (turnId !== undefined && this.turns.has(turnId)) c.turn = { id: turnId, fromEvent: event.id };
    }
    const sent = this.sent.get((c.turn ? c.turn.id : this.messageOfEvent(event)) ?? '');
    if (sent) this.hold(sent, consumer, terminal);
    // *(tracked prompts)* never cleared here: an answer handed to a call beside this wait may have set it
    if (this.eventLeftOut(event)) {
      this.markLeftOut(consumer, terminal, event.id);
      this.leaveOutTurn(c.turn?.id);
      this.noteLeftOut(event);
    } else if (event.type === 'message' && c.greeted) {
      for (const [id, other] of this.consumers) if (id !== consumer && other.leftOut) other.leftOut.successor ??= event.id;
    }
  }

  private forgetTurn(messageId: string): void {
    this.turns.delete(messageId);
    for (const [line, { eventId }] of this.storedMessages) if (eventId === messageId) this.storedMessages.delete(line);
  }

  /** *(agent compiles)* The consumer begins a wait or says hello: its turn and its compile work end. */
  private endTurn(consumer: string): void {
    this.leftOutGone = false;
    const c = this.consumers.get(consumer);
    if (!c) return;
    c.turn = null;
    c.working = null;
    c.leftOut = null;
  }

  private consumerState(consumer: string): ConsumerState {
    let c = this.consumers.get(consumer);
    if (!c) {
      c = { turn: null, working: null, leftOut: null };
      this.consumers.set(consumer, c);
    }
    return c;
  }

  private removeWaiter(waiter: PendingWaiter<AgentEvent>, activity = true): void {
    waiter.done = true;
    if (waiter.timer) clearTimeout(waiter.timer);
    const i = this.waiters.indexOf(waiter);
    if (i >= 0) this.waiters.splice(i, 1);
    if (waiter.consumer !== undefined) this.waitOver(waiter.consumer, waiter.terminal);
    // the end of a wait is agent activity: no connected→disconnected flicker between two waits
    // (*(M6)* except a wait whose MCP pipe closed: that agent is gone)
    if (activity) {
      this.lastSeenMs = Date.now();
      this.gone = false;
    }
    this.presenceMaybeChanged(true);
  }

  /** Queue the `answer` event of an answered dialog (both dialects). */
  private queueAnswer(entry: DialogEntry, { action, text, via }: NonNullable<DialogEntry['answer']>, leftOut = false): void {
    // *(graphs by default)* a question of a left-out turn counts as left out too, although its event does not say so
    const keep = leftOut || this.turnLeftOut(this.dialogs.get(entry.id)?.turnId) ? (false as const) : undefined;
    const fields = { dialogId: entry.id, title: entry.title, action, text, kind: entry.kind, keep, via };
    const event: Omit<AnswerEvent, 'id' | 'createdAt'> = { type: 'answer', dialogId: entry.id, title: entry.title, action, instructions: answerInstructions(fields) };
    if (text !== undefined) event.text = text;
    if (entry.kind) event.kind = entry.kind;
    if (leftOut) event.keep = false;
    if (via) event.via = { ...via };
    this.enqueue(event, { mcpInstructions: answerInstructions(fields, { dialect: 'mcp' }) });
  }

  private rememberMcpText(id: string, text: string): void {
    this.mcpTexts.set(id, text);
    while (this.mcpTexts.size > MAX_DIALECT_TEXTS) this.mcpTexts.delete(this.mcpTexts.keys().next().value as string);
  }

  private releaseDialogWaiters(record: DialogRecord): number {
    let live = 0;
    for (const w of record.waiters.splice(0)) {
      w.done = true;
      if (w.timer) clearTimeout(w.timer);
      if (w.consumer !== undefined) this.waitOver(w.consumer, w.terminal);
      if (!w.alive()) continue;
      live++;
      if (record.leftOut && record.entry.state === 'answered' && w.consumer !== undefined) this.markLeftOut(w.consumer, w.terminal);
      w.resolve(copy(record.entry));
    }
    if (live > 0 && record.leftOut && record.entry.state === 'answered') {
      if (record.consumer !== undefined) this.markLeftOut(record.consumer, record.terminal);
      this.leaveOutTurn(record.turnId);
    }
    return live;
  }

  private requireDialog(id: string): DialogRecord {
    const record = typeof id === 'string' ? this.dialogs.get(id) : undefined;
    if (!record) throw new StoreError(404, `unknown dialog ${JSON.stringify(id)}`, 'The dialog id comes from the ask / dialog response (dialogId).');
    return record;
  }

  private pruneClosedDialogs(): void {
    const closed = [...this.dialogs.values()].filter((r) => r.entry.state !== 'open');
    for (const r of closed.slice(0, Math.max(0, closed.length - MAX_CLOSED_DIALOGS))) this.dialogs.delete(r.entry.id);
  }

  private dialogActions(value: unknown): string[] {
    if (value === undefined || value === null) return ['OK'];
    if (!Array.isArray(value) || value.length === 0 || value.some((a) => typeof a !== 'string' || !a.trim())) {
      throw bad('"actions" must be a non-empty list of button labels', 'Send e.g. {"actions": ["Yes", "No"]}, or leave it out for a single "OK".');
    }
    return [...new Set(value as string[])];
  }

  /** *(Agent says)* The dialog's kind: as sent, else `say` when the artist can only acknowledge it (spec §6.3). */
  private dialogKind(value: unknown, actions: string[], input: DialogInputSpec | null): DialogKind {
    if (value === undefined || value === null) return actions.length === 1 && input === null ? 'say' : 'ask';
    if (value !== 'ask' && value !== 'say') {
      throw bad('"kind" must be "ask" or "say"', 'Send "kind": "say" for a message the user must read, "ask" for a question — or leave it out.');
    }
    return value;
  }

  private dialogInput(value: unknown): DialogInputSpec | null {
    if (value === undefined || value === null) return null;
    if (!isPlainObject(value)) throw bad('"input" must be an object { placeholder?, multiline?, default? } or null', 'Send {"input": {}} for a text field.');
    const spec: DialogInputSpec = {};
    if (value.placeholder !== undefined) {
      if (typeof value.placeholder !== 'string') throw bad('"input.placeholder" must be a string', 'Send the placeholder as text.');
      spec.placeholder = value.placeholder;
    }
    if (value.multiline !== undefined) {
      if (typeof value.multiline !== 'boolean') throw bad('"input.multiline" must be true or false', 'Send a boolean.');
      spec.multiline = value.multiline;
    }
    if (value.default !== undefined) {
      if (typeof value.default !== 'string') throw bad('"input.default" must be a string', 'Send the default text as a string.');
      spec.default = value.default;
    }
    return spec;
  }

  private toDiagnostic(input: DiagnosticInput, index: number, source: 'agent' | 'server'): Diagnostic {
    const where = `diagnostics[${index}]`;
    if (!isPlainObject(input)) throw bad(`${where} must be an object`, 'Each diagnostic needs at least a "message".');
    const message = nonEmptyString(input.message, 'message', 'Describe the problem in "message".');
    const d: Diagnostic = {
      id: `${source}:${randomBytes(6).toString('hex')}`,
      severity: oneOf(input.severity, SEVERITIES, 'severity', 'error' as Severity),
      code: input.code === undefined || input.code === null ? `${source}-report` : nonEmptyString(input.code, 'code', 'Use a short kebab-case code such as "bad-cutoff".'),
      message,
      source,
      createdAt: nowIso(),
    };
    for (const field of ['graph', 'node', 'nodeType', 'file', 'compileId'] as const) {
      const v = optionalString(input[field], field);
      if (v !== undefined) d[field] = v;
    }
    const line = positiveInt(input.line, 'line');
    if (line !== undefined) d.line = line;
    const column = positiveInt(input.column, 'column');
    if (column !== undefined) d.column = column;
    if (input.port !== undefined && input.port !== null) d.port = this.toPort(input.port);
    return d;
  }

  private toPort(value: unknown): NonNullable<Diagnostic['port']> {
    const hint = 'Send "port": {"side": "input" | "output", "name": "<port name>"} (or "index": <0-based number>).';
    if (!isPlainObject(value)) throw bad('"port" must be an object', hint);
    const side = value.side === undefined ? 'input' : value.side;
    if (side !== 'input' && side !== 'output') throw bad('"port.side" must be "input" or "output"', hint);
    const hasIndex = value.index !== undefined && value.index !== null;
    const name = value.name === undefined || value.name === null ? undefined : value.name;
    if (hasIndex && (typeof value.index !== 'number' || !Number.isInteger(value.index) || value.index < 0)) throw bad('"port.index" must be a whole number >= 0', hint);
    if (name !== undefined && typeof name !== 'string') throw bad('"port.name" must be a string', hint);
    if (!hasIndex && !name) throw bad('"port" needs a name or an index', hint);
    const port: NonNullable<Diagnostic['port']> = { side, index: hasIndex ? (value.index as number) : -1 };
    if (name) port.name = name;
    return port;
  }

  private presenceKey(): string {
    const p = this.presence();
    return `${p.connected}|${p.waiting}|${p.name ?? ''}|${p.transport ?? ''}`;
  }

  /** Emit change when presence flags changed (or `force`), or lastSeen has not been broadcast for a while. */
  private presenceMaybeChanged(force: boolean): void {
    const key = this.presenceKey();
    const now = Date.now();
    if (force || key !== this.lastBroadcastPresence || now - this.lastSeenBroadcastMs >= LAST_SEEN_BROADCAST_MS) {
      this.lastBroadcastPresence = key;
      this.lastSeenBroadcastMs = now;
      this.emit('change');
    }
  }

  private reevaluatePresence(): void {
    const key = this.presenceKey();
    if (key !== this.lastBroadcastPresence) {
      this.lastBroadcastPresence = key;
      this.emit('change');
    }
  }

  private changed(): void {
    this.emit('change');
  }
}

function settled<T>(value: T): Waiter<T> {
  return { promise: Promise.resolve(value), cancel: () => undefined };
}
