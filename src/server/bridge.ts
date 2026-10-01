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
 *
 * Events: `'change'` (no payload) on every state change — the server coalesces these into WebSocket
 * state broadcasts; `'notification'` (NotificationEntry) for each new notification.
 */
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import type { DialogRequest, LogRequest, NotifyRequest, StatusRequest } from '../shared/api';
import type {
  AgentEvent,
  AgentPresence,
  AnswerEvent,
  Diagnostic,
  DiagnosticInput,
  DiagnosticSource,
  DialogEntry,
  DialogInputSpec,
  LogEntry,
  LogLevel,
  NotificationEntry,
  NotificationLevel,
  ServerState,
  Severity,
  StatusEntry,
  StatusState,
} from '../shared/types';
import { answerInstructions, shutdownInstructions, timeoutInstructions } from './instructions';
import { StoreError } from './paths';

export const PRESENCE_WINDOW_MS = 90_000;
export const PRESENCE_INTERVAL_MS = 10_000;
export const MAX_NOTIFICATIONS = 50;
export const MAX_LOG = 500;
export const MAX_DIAGNOSTICS = 1000;
/** Closed (answered / cancelled) dialogs remembered for GET /api/dialogs/:id. */
export const MAX_CLOSED_DIALOGS = 200;
/** A touch() that changes nothing else is broadcast at most this often (lastSeen freshness). */
const LAST_SEEN_BROADCAST_MS = 10_000;

const STATUS_STATES: readonly StatusState[] = ['idle', 'busy', 'done', 'error'];
const NOTIFICATION_LEVELS: readonly NotificationLevel[] = ['info', 'success', 'warning', 'error'];
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warning', 'error'];
const SEVERITIES: readonly Severity[] = ['error', 'warning', 'info'];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An event as passed to `enqueue` (the bridge assigns `id` and `createdAt`). */
export type NewAgentEvent = DistributiveOmit<AgentEvent, 'id' | 'createdAt'>;
/** The part of ServerState the bridge owns. */
export type BridgeState = Pick<ServerState, 'agent' | 'statuses' | 'diagnostics' | 'dialogs' | 'notifications' | 'log' | 'pendingEvents'>;

export interface BridgeOptions {
  /** Project root, used in instruction texts (e.g. how to restart vibegraph). */
  root?: string;
  /** An agent request within this many ms counts as connected (default 90 000). */
  presenceWindowMs?: number;
  /** Presence re-evaluation interval (default 10 000). */
  presenceIntervalMs?: number;
}

/** A pending long-poll. `cancel()` withdraws it (connection closed); a no-op once it settled. */
export interface Waiter<T> {
  promise: Promise<T>;
  cancel(): void;
}

export interface WaitOptions {
  /** Consulted at delivery time: false → the waiter is dropped and the value goes elsewhere. */
  alive?: () => boolean;
}

interface PendingWaiter<T> {
  resolve: (value: T) => void;
  timer: NodeJS.Timeout | null;
  alive: () => boolean;
  done: boolean;
}

interface DialogRecord {
  entry: DialogEntry;
  waiters: PendingWaiter<DialogEntry>[];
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

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string, fallback: T): T {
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
  private lastSeenMs?: number;
  /** A hello or a wait happened in this server run (before that, agent requests are not presence). */
  private greeted = false;
  private lastBroadcastPresence = '';
  private lastSeenBroadcastMs = 0;
  private readonly presenceTimer: NodeJS.Timeout;
  private isClosed = false;

  constructor(opts: BridgeOptions = {}) {
    super();
    this.root = opts.root;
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
  enqueue(event: NewAgentEvent): AgentEvent {
    const full = { ...copy(event), id: newId('ev'), createdAt: nowIso() } as AgentEvent;
    this.queue.push(full);
    this.dispatch();
    this.changed();
    return copy(full);
  }

  /** Put an event that could not be delivered back at the front of the queue. */
  requeue(event: AgentEvent): void {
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
    if (removed.length) this.changed();
    return removed;
  }

  /** Queued events, oldest first (copies; nothing is consumed). */
  peek(): AgentEvent[] {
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
   * Long-poll for the next event: the oldest queued one at once, else block up to `timeoutMs`
   * (→ timeout event). After shutdown → a shutdown event at once.
   */
  wait(timeoutMs: number, opts: WaitOptions = {}): Waiter<AgentEvent> {
    if (this.isClosed) return settled(this.systemEvent('shutdown'));
    // waiting for events is the agent loop: it counts like a hello (an agent resuming after a restart)
    this.greeted = true;
    this.lastSeenMs = Date.now();
    const next = this.queue.shift();
    if (next) {
      this.presenceMaybeChanged(true);
      return settled(next);
    }
    const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
    if (ms === 0) {
      this.presenceMaybeChanged(false);
      return settled(this.systemEvent('timeout'));
    }
    let resolve!: (e: AgentEvent) => void;
    const promise = new Promise<AgentEvent>((r) => (resolve = r));
    const waiter: PendingWaiter<AgentEvent> = { resolve, timer: null, alive: opts.alive ?? (() => true), done: false };
    waiter.timer = setTimeout(() => this.finishWaiter(waiter, this.systemEvent('timeout')), ms);
    this.waiters.push(waiter);
    this.presenceMaybeChanged(true);
    return {
      promise,
      cancel: () => {
        if (waiter.done) return;
        this.removeWaiter(waiter);
      },
    };
  }

  // -------------------------------------------------------------------------
  // presence
  // -------------------------------------------------------------------------

  /** `hello`: mark the agent connected and remember its name (blank names keep the previous one). */
  hello(name?: string): void {
    if (typeof name === 'string' && name.trim()) this.agentName = name.trim();
    this.greeted = true;
    this.lastSeenMs = Date.now();
    this.presenceMaybeChanged(true);
  }

  /** Any agent request: refresh lastSeen — once the agent said hello or waited (§6.4); ignored before. */
  touch(): void {
    if (!this.greeted) return;
    this.lastSeenMs = Date.now();
    this.presenceMaybeChanged(false);
  }

  presence(): AgentPresence {
    const waiting = this.waiters.length > 0;
    const recent = this.lastSeenMs !== undefined && Date.now() - this.lastSeenMs <= this.presenceWindowMs;
    const p: AgentPresence = { connected: waiting || recent, waiting };
    if (this.agentName !== undefined) p.name = this.agentName;
    if (this.lastSeenMs !== undefined) p.lastSeen = new Date(this.lastSeenMs).toISOString();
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
  notify(input: NotifyRequest & { source?: NotificationEntry['source'] }): NotificationEntry {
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
    this.notifications.push(entry);
    if (this.notifications.length > MAX_NOTIFICATIONS) this.notifications.splice(0, this.notifications.length - MAX_NOTIFICATIONS);
    this.emit('notification', copy(entry));
    this.changed();
    return copy(entry);
  }

  /** Append to the agent log; keeps the newest 500. */
  log(input: LogRequest & { source?: LogEntry['source'] }): LogEntry {
    if (!isPlainObject(input)) throw bad('log entry must be an object { text, level? }', 'Send {"text": "…"}.');
    const text = nonEmptyString(input.text, 'text', 'Send the log line as "text".');
    const source: LogEntry['source'] = input.source === 'server' || input.source === 'user' ? input.source : 'agent';
    const entry: LogEntry = { id: newId('log'), level: oneOf(input.level, LOG_LEVELS, 'level', 'info'), text, source, createdAt: nowIso() };
    this.logEntries.push(entry);
    if (this.logEntries.length > MAX_LOG) this.logEntries.splice(0, this.logEntries.length - MAX_LOG);
    this.changed();
    return copy(entry);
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

  /** Create an open dialog (actions default to ["OK"], duplicates dropped). */
  createDialog(input: Omit<DialogRequest, 'wait'> & { wait?: unknown }, source: DialogEntry['source'] = 'agent'): DialogEntry {
    if (!isPlainObject(input)) throw bad('dialog must be an object { title, markdown, actions?, input? }', 'Send {"title": "…", "markdown": "…"}.');
    const title = nonEmptyString(input.title, 'title', 'Give the dialog a short title.');
    if (input.markdown !== undefined && typeof input.markdown !== 'string') throw bad('"markdown" must be a string', 'Send the dialog body as markdown text.');
    const actions = this.dialogActions(input.actions);
    const entry: DialogEntry = {
      id: newId('dlg'),
      title,
      markdown: input.markdown ?? '',
      actions,
      input: this.dialogInput(input.input),
      source,
      createdAt: nowIso(),
      state: 'open',
    };
    this.dialogs.set(entry.id, { entry, waiters: [] });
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
    if (record.entry.state !== 'open' || ms === 0 || this.isClosed) return settled(copy(record.entry));
    let resolve!: (d: DialogEntry) => void;
    const promise = new Promise<DialogEntry>((r) => (resolve = r));
    const waiter: PendingWaiter<DialogEntry> = { resolve, timer: null, alive: opts.alive ?? (() => true), done: false };
    const remove = () => {
      waiter.done = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      const i = record.waiters.indexOf(waiter);
      if (i >= 0) record.waiters.splice(i, 1);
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
   * Blocked waiters receive the dialog; without a live waiter an `answer` event is queued.
   */
  answerDialog(id: string, action: string, text?: string): DialogEntry {
    const record = this.requireDialog(id);
    const entry = record.entry;
    if (entry.state !== 'open') {
      throw new StoreError(409, `dialog ${id} is not open (it was ${entry.state})`, 'Only open dialogs can be answered.');
    }
    if (typeof action !== 'string' || !entry.actions.includes(action)) {
      throw bad(`"${String(action)}" is not an action of dialog ${id}`, `Choose one of: ${entry.actions.map((a) => JSON.stringify(a)).join(', ')}.`);
    }
    if (text !== undefined && text !== null && typeof text !== 'string') throw bad('"text" must be a string', 'Send the text field value as a string.');
    entry.state = 'answered';
    entry.answer = { action, answeredAt: nowIso() };
    if (typeof text === 'string') entry.answer.text = text;
    const live = this.releaseDialogWaiters(record);
    if (live === 0) {
      const event: Omit<AnswerEvent, 'id' | 'createdAt'> = {
        type: 'answer',
        dialogId: id,
        title: entry.title,
        action,
        instructions: answerInstructions({ dialogId: id, title: entry.title, action, text: entry.answer.text }),
      };
      if (entry.answer.text !== undefined) event.text = entry.answer.text;
      this.enqueue(event);
    }
    this.pruneClosedDialogs();
    this.changed();
    return copy(entry);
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

  private systemEvent(type: 'timeout' | 'shutdown'): AgentEvent {
    const instructions = type === 'timeout' ? timeoutInstructions(this.agentName) : shutdownInstructions({ root: this.root });
    return { id: newId('ev'), type, createdAt: nowIso(), instructions };
  }

  /** Hand queued events to live waiters, oldest first on both sides. */
  private dispatch(): void {
    while (this.queue.length && this.waiters.length) {
      const waiter = this.waiters[0];
      if (!waiter.alive()) {
        this.removeWaiter(waiter);
        continue;
      }
      this.finishWaiter(waiter, this.queue.shift()!);
    }
  }

  private finishWaiter(waiter: PendingWaiter<AgentEvent>, event: AgentEvent): void {
    this.removeWaiter(waiter);
    waiter.resolve(event);
  }

  private removeWaiter(waiter: PendingWaiter<AgentEvent>): void {
    waiter.done = true;
    if (waiter.timer) clearTimeout(waiter.timer);
    const i = this.waiters.indexOf(waiter);
    if (i >= 0) this.waiters.splice(i, 1);
    // the end of a wait is agent activity: no connected→disconnected flicker between two waits
    this.lastSeenMs = Date.now();
    this.presenceMaybeChanged(true);
  }

  private releaseDialogWaiters(record: DialogRecord): number {
    let live = 0;
    for (const w of record.waiters.splice(0)) {
      w.done = true;
      if (w.timer) clearTimeout(w.timer);
      if (!w.alive()) continue;
      live++;
      w.resolve(copy(record.entry));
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
    return `${p.connected}|${p.waiting}|${p.name ?? ''}`;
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
