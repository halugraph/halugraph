/**
 * halugraph AI's usage store (spec §13.17 Metering; the outbox of §13.1, the events of §13.17 Audit and the journal).
 * The broker's meter: what each user and all users together spent per UTC day, the reservations of requests in flight,
 * the used-up marks, and the events the gateway writes to the audit log. Money is micro-USD, integers everywhere.
 *
 * Files, in the broker's state folder (0700; `/var/lib/halugraph-ai`), each 0600 and written atomically:
 *
 *   usage-YYYY-MM-DD.json   one per UTC day (schema 1):
 *                           {"schema":1,"day":…,"total":{"microUsd","reservedMicroUsd","requests",
 *                            "chargedAsReserved":{"requests","microUsd"},"estimateBelowActual"},
 *                            "users":{"<id>":{"microUsd","reservedMicroUsd","requests","inputTokens","cachedTokens",
 *                            "outputTokens","chargedAsReserved"}},"models":{…},"usedUp":{"total","users":[…]},"summarized","damaged"}
 *                           `models` (optional): {"<model>":{"microUsd","requests","inputTokens","cachedTokens",
 *                           "outputTokens","chargedAsReserved"}}, at most 16. For the operator only: no budget reads it, so a
 *                           malformed one is logged and starts empty instead of damaging the day. It can sum to less than
 *                           the total (reservations spent after a crash name no model)
 *   usage-<day>.damaged-<n>.json   a damaged day file, kept for the operator
 *   outbox.json             {"schema":1,"nextSeq","dropped","events":[AiEvent…]} — ≤ 500 events, none older than 7 days;
 *                           numbered 1 … AI_MAX_ACK (2^50) and never past it: every seq is one the control protocol
 *                           can acknowledge — an event that would need a larger number is dropped (counted, logged once)
 *
 * **Reservations** (spec §13.17 The bound and admission): `tryReserve` decides and reserves in one synchronous step, so
 * concurrent requests never both take the last room. `durable(r)` resolves once a write that holds the reservation has
 * finished — writes are coalesced (one in flight, one more with the latest state); a failure rejects with `code: 'off'`
 * (ENOSPC / EROFS: `state()` reports it until a write succeeds) or `'busy'`, and the broker `release`s the reservation.
 * `settle` moves the reservation to the spent amount and schedules a write without waiting for it: a crash before it
 * leaves the reservation counted as spent (the next open counts every reservation on disk as spent).
 *
 * **Days**: a request is charged to the UTC day it started; today and yesterday are kept in memory. At the roll (a
 * request or `tick` sees a new day) the old day is summarised once its requests have settled — at the latest 20
 * minutes after midnight (the 15-minute request cap and a margin; a later settle is logged and dropped): reservations
 * left count as spent, one `ai-usage` event per user, `summarized: true`. Opening the store does the same for every
 * unsummarised day of the last 35, then counts today's reservations as spent.
 *
 * **Damage**: a day file that does not parse or does not have the shape above is copied to
 * `usage-<day>.damaged-<n>.json` first, then replaced by a fail-closed day (`total.microUsd` = the total budget,
 * `damaged: true`): halugraph AI is closed for everyone until 00:00 UTC, `state()` says why. When the copy cannot be
 * written the file is left as it is (and the day is closed in memory). A file of a newer schema is never written;
 * `state()` names it. Today's file removed by the operator while a damaged copy exists → `ai-usage-reset`.
 *
 * **Used-up marks**: the first time a user's (or the total's) spent amount plus the smallest reservation passes the
 * budget on a day → one `ai-budget-used-up` event (the mark is persisted, so a restart never repeats it).
 *
 * **Retention**: at open and at each roll, day files and damaged copies older than 35 days, and temp files older than
 * a day. Nothing else in the folder is touched.
 *
 * Library code: a `Clock`, never `Date.now`; the store's own 60-second `tick` timer is unref'd.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { cleanAiText, formatUsd, isAiModel, isIsoInstant, isUtcDay, utcDay, type AiTokens } from '../../shared/halugraphAi';
import { writeFileAtomic } from '../auth/files';
import type { Clock } from '../contracts';
import { AI_EVENT_TYPES, AI_MAX_ACK, AI_MAX_EVENTS, AI_MAX_MODEL_ROWS, AI_MAX_TEXT, type AiEvent } from './protocol';

export const AI_USAGE_SCHEMA = 1;
/** Day files kept (spec §13.17 Metering). */
export const AI_USAGE_KEEP_DAYS = 35;
/** `close()` waits this long for the last writes. */
export const AI_USAGE_CLOSE_MS = 2000;
/** The store's own roll / retention timer. */
export const AI_USAGE_TICK_MS = 60_000;
/** How long after midnight the old day waits for its requests (`AI_REQUEST_MAX_MS` = 15 minutes, and 5 more). */
export const AI_USAGE_SUMMARY_GRACE_MS = 20 * 60_000;
/** Events the gateway has not collected for this long are dropped. */
export const AI_OUTBOX_MAX_AGE_MS = 7 * 86_400_000;

const DAY_MS = 86_400_000;
const TEMP_MAX_AGE_MS = DAY_MS;
const DROP_LOG_MS = 60_000;
const OUTBOX = 'outbox.json';
const DAY_FILE_RE = /^usage-(\d{4}-\d{2}-\d{2})\.json$/;
const DAMAGED_FILE_RE = /^usage-(\d{4}-\d{2}-\d{2})\.damaged-(\d+)\.json$/;
const TEMP_FILE_RE = /^\.(?:usage-\d{4}-\d{2}-\d{2}|outbox)\.json\..+\.tmp$/;

export interface AiReservation {
  /** The UTC day the request started (it is charged to it). */
  day: string;
  userId: number;
  microUsd: number;
  inputTokens: number;
  /** The model it is for (the use per model); absent: it counts in the totals only. */
  model?: string;
}

export type AiReserveResult =
  | { ok: true; reservation: AiReservation }
  | { ok: false; code: 'budget-user' | 'budget-total' | 'busy' }
  | { ok: false; code: 'budget-request'; of: 'user' | 'total' };

export interface AiUsageStore {
  /**
   * Admission (spec §13.17 The bound and admission) in one synchronous step: the user's checks first, a definite
   * refusal before `busy`. `minReserve` is the smallest reservation of any offered model: "used up" means that not even that fits.
   * `of`: whose budget a `budget-request` does not fit.
   */
  tryReserve(
    userId: number,
    microUsd: number,
    inputTokens: number,
    userBudget: number,
    totalBudget: number,
    minReserve: number,
    model?: string,
  ): AiReserveResult;
  /** Resolves once a write holding `r` finished; rejects with `Error & {code: 'off' | 'busy'}`. */
  durable(r: AiReservation): Promise<void>;
  /** Takes back a reservation whose `durable()` failed (no request is counted). */
  release(r: AiReservation): void;
  /** Charges `microUsd` for the request of `r` (spec §13.17 Metering); the write is scheduled, not awaited. */
  settle(r: AiReservation, microUsd: number, tokens: AiTokens | null, flags?: { chargedAsReserved?: boolean; belowActual?: boolean }): void;
  userToday(userId: number): { usedMicroUsd: number; reservedMicroUsd: number; requests: number };
  totalToday(): {
    usedMicroUsd: number;
    reservedMicroUsd: number;
    requests: number;
    users: number;
    chargedAsReserved: { requests: number; microUsd: number };
    estimateBelowActual: number;
  };
  /** Today's users with requests or spending, by id. */
  rows(): { userId: number; usedMicroUsd: number; requests: number }[];
  /** Today's use per model, by name. */
  models(): { model: string; microUsd: number; requests: number }[];
  /** `ok`, or why the store cannot meter today (`aiState`'s store reason: a newer schema, a damaged day, a full disk). */
  state(): 'ok' | string;
  /** The outbox's events with `seq > after` (≤ 500). */
  drainEvents(after: number): AiEvent[];
  /** The gateway wrote events up to `upTo`: drop them. */
  ack(upTo: number): void;
  queueEvent(e: Omit<AiEvent, 'seq'>): void;
  /** The roll, a summary that is due, old events, retention, a write retry after a failure. */
  tick(): Promise<void>;
  /** Flushes within `AI_USAGE_CLOSE_MS`; later calls reject. */
  close(): Promise<void>;
}

export interface AiUsageOptions {
  dir: string;
  clock: Clock;
  log: (l: string) => void;
  /** cloud.yaml `daily_usd_total` in micro-USD (the fail-closed amount of a damaged day, the total's used-up mark). */
  totalBudget: () => number;
  keepDays?: number;
  /** The store's own `tick` timer (default 60 s; 0 = none: tests call `tick()`). */
  tickMs?: number;
  /** Tests: how long `close()` waits (default 2 s). */
  closeMs?: number;
  /** Tests: the atomic 0600 write (default `writeFileAtomic`). */
  writeFile?: (file: string, data: string) => Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------
// Coalesced writes of one file
// ---------------------------------------------------------------------------------------------------------------

type WriteFn = (file: string, data: string) => Promise<void>;

/** Writes the latest state of one file: one write in flight, at most one more queued with the then-latest state. */
class Writer {
  private running: Promise<void> | null = null;
  private again = false;
  /** The highest version a finished write held. */
  written = 0;
  private waiters: { v: number; resolve: () => void; reject: (e: unknown) => void }[] = [];

  constructor(
    readonly file: string,
    private readonly snapshot: () => { version: number; data: string },
    private readonly write: WriteFn,
    private readonly done: (file: string, e: unknown) => void,
  ) {}

  request(): void {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.loop();
  }

  /** Resolves when a write of version ≥ `v` has finished; rejects when the write that carried it failed. */
  until(v: number): Promise<void> {
    if (this.written >= v) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ v, resolve, reject });
      this.request();
    });
  }

  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private async loop(): Promise<void> {
    try {
      do {
        this.again = false;
        const snap = this.snapshot();
        let error: unknown = null;
        try {
          await this.write(this.file, snap.data);
          if (snap.version > this.written) this.written = snap.version;
        } catch (e) {
          error = e ?? new Error('write failed');
        }
        const keep: typeof this.waiters = [];
        for (const w of this.waiters) {
          if (w.v > snap.version) keep.push(w);
          else if (error === null) w.resolve();
          else w.reject(error);
        }
        this.waiters = keep;
        this.done(this.file, error);
      } while (this.again);
    } finally {
      this.running = null;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Days
// ---------------------------------------------------------------------------------------------------------------

interface UserDay {
  microUsd: number;
  reservedMicroUsd: number;
  requests: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** Requests charged as reserved (spec §13.17 Metering), for the `ai-usage` line. */
  chargedAsReserved: number;
}

type ModelDay = Omit<UserDay, 'reservedMicroUsd'>;

interface TotalDay {
  microUsd: number;
  reservedMicroUsd: number;
  requests: number;
  chargedAsReserved: { requests: number; microUsd: number };
  estimateBelowActual: number;
}

interface DayData {
  day: string;
  total: TotalDay;
  users: Map<number, UserDay>;
  models: Map<string, ModelDay>;
  usedUpTotal: boolean;
  usedUpUsers: Set<number>;
  summarized: boolean;
  damaged: boolean;
}

interface Day extends DayData {
  /** A newer schema's reason: the file is never written. */
  newer: string | null;
  /** Never written (a newer schema, or a damaged file that could not be set aside). */
  noWrite: boolean;
  /** Reservations in flight (memory only). */
  inflight: number;
  summarizing: boolean;
  version: number;
  writer: Writer;
}

const isWhole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isId = (v: unknown): v is number => isWhole(v) && v > 0;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** A non-negative whole amount (a caller's NaN, negative or fraction never corrupts the file). */
const whole = (v: number): number => (Number.isFinite(v) && v > 0 ? Math.min(Math.ceil(v), Number.MAX_SAFE_INTEGER) : 0);

const emptyTotal = (): TotalDay => ({ microUsd: 0, reservedMicroUsd: 0, requests: 0, chargedAsReserved: { requests: 0, microUsd: 0 }, estimateBelowActual: 0 });
const emptyUser = (): UserDay => ({ microUsd: 0, reservedMicroUsd: 0, requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, chargedAsReserved: 0 });
const emptyData = (day: string): DayData => ({ day, total: emptyTotal(), users: new Map(), models: new Map(), usedUpTotal: false, usedUpUsers: new Set(), summarized: false, damaged: false });

type Parsed = { kind: 'ok'; data: DayData; badModels: boolean } | { kind: 'newer'; schema: number } | { kind: 'damaged' };

const MODEL_FIELDS = ['microUsd', 'requests', 'inputTokens', 'cachedTokens', 'outputTokens', 'chargedAsReserved'] as const;

/** A day file's `models`; null when malformed. */
function parseModels(v: unknown): Map<string, ModelDay> | null {
  const out = new Map<string, ModelDay>();
  if (v === undefined) return out;
  if (!isObject(v)) return null;
  const entries = Object.entries(v);
  if (entries.length > AI_MAX_MODEL_ROWS) return null;
  for (const [name, m] of entries) {
    if (!isAiModel(name) || !isObject(m) || !MODEL_FIELDS.every((k) => isWhole(m[k]))) return null;
    out.set(name, Object.fromEntries(MODEL_FIELDS.map((k) => [k, m[k]])) as unknown as ModelDay);
  }
  return out;
}

/** A day file's text → its data; anything that is not exactly schema 1's shape (for `day`) is damaged. */
function parseDayFile(text: string, day: string): Parsed {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { kind: 'damaged' };
  }
  if (!isObject(v)) return { kind: 'damaged' };
  if (typeof v.schema === 'number' && Number.isSafeInteger(v.schema) && v.schema > AI_USAGE_SCHEMA) return { kind: 'newer', schema: v.schema };
  if (v.schema !== AI_USAGE_SCHEMA || v.day !== day) return { kind: 'damaged' };
  const t = v.total;
  if (!isObject(t) || !isObject(t.chargedAsReserved)) return { kind: 'damaged' };
  const c = t.chargedAsReserved;
  if (![t.microUsd, t.reservedMicroUsd, t.requests, c.requests, c.microUsd, t.estimateBelowActual].every(isWhole)) return { kind: 'damaged' };
  if (!isObject(v.users) || !isObject(v.usedUp) || typeof v.usedUp.total !== 'boolean' || !Array.isArray(v.usedUp.users)) return { kind: 'damaged' };
  if (typeof v.summarized !== 'boolean' || typeof v.damaged !== 'boolean') return { kind: 'damaged' };
  const users = new Map<number, UserDay>();
  for (const [key, u] of Object.entries(v.users)) {
    const id = /^[1-9]\d{0,15}$/.test(key) ? Number(key) : NaN;
    if (!isId(id) || !isObject(u)) return { kind: 'damaged' };
    if (![u.microUsd, u.reservedMicroUsd, u.requests, u.inputTokens, u.cachedTokens, u.outputTokens].every(isWhole)) return { kind: 'damaged' };
    if (u.chargedAsReserved !== undefined && !isWhole(u.chargedAsReserved)) return { kind: 'damaged' };
    users.set(id, {
      microUsd: u.microUsd as number,
      reservedMicroUsd: u.reservedMicroUsd as number,
      requests: u.requests as number,
      inputTokens: u.inputTokens as number,
      cachedTokens: u.cachedTokens as number,
      outputTokens: u.outputTokens as number,
      chargedAsReserved: (u.chargedAsReserved as number | undefined) ?? 0,
    });
  }
  if (!v.usedUp.users.every(isId)) return { kind: 'damaged' };
  const models = parseModels(v.models);
  return {
    kind: 'ok',
    badModels: models === null,
    data: {
      day,
      total: {
        microUsd: t.microUsd as number,
        reservedMicroUsd: t.reservedMicroUsd as number,
        requests: t.requests as number,
        chargedAsReserved: { requests: c.requests as number, microUsd: c.microUsd as number },
        estimateBelowActual: t.estimateBelowActual as number,
      },
      users,
      models: models ?? new Map(),
      usedUpTotal: v.usedUp.total,
      usedUpUsers: new Set(v.usedUp.users as number[]),
      summarized: v.summarized,
      damaged: v.damaged,
    },
  };
}

function serializeDay(d: DayData): string {
  const users: Record<string, UserDay> = {};
  for (const id of [...d.users.keys()].sort((a, b) => a - b)) users[String(id)] = { ...d.users.get(id)! };
  return `${JSON.stringify({
    schema: AI_USAGE_SCHEMA,
    day: d.day,
    total: d.total,
    users,
    ...(d.models.size > 0 ? { models: Object.fromEntries([...d.models].sort(([a], [b]) => (a < b ? -1 : 1))) } : {}),
    usedUp: { total: d.usedUpTotal, users: [...d.usedUpUsers].sort((a, b) => a - b) },
    summarized: d.summarized,
    damaged: d.damaged,
  })}\n`;
}

/** 230000 → `230k`, 4100000 → `4.1M` (the `ai-usage` line of spec §13.17 Audit and the journal). */
function tokensText(n: number): string {
  if (n < 1000) return String(n);
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/**
 * Spec §13.17 Audit and the journal:
 * `2026-10-11: 132 requests, $3.41 (in 4.1M tokens, cached 2.0M, out 230k; charged as reserved 2)`.
 */
function usageReason(day: string, u: UserDay): string {
  const charged = u.chargedAsReserved > 0 ? `; charged as reserved ${u.chargedAsReserved}` : '';
  return `${day}: ${u.requests} request${u.requests === 1 ? '' : 's'}, ${formatUsd(u.microUsd)} (in ${tokensText(u.inputTokens)} tokens, cached ${tokensText(u.cachedTokens)}, out ${tokensText(u.outputTokens)}${charged})`;
}

const errorCode = (e: unknown): string | undefined => (e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string' ? (e as { code: string }).code : undefined);

const WRITE_PROBLEMS: Record<string, string> = {
  ENOSPC: 'the usage store cannot be written: the disk is full',
  EROFS: 'the usage store cannot be written: the file system is read-only',
};

function storeError(code: 'off' | 'busy', message: string): Error & { code: 'off' | 'busy' } {
  return Object.assign(new Error(message), { code });
}

// ---------------------------------------------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------------------------------------------

class UsageStore implements AiUsageStore {
  private readonly dir: string;
  private readonly clock: Clock;
  private readonly log: (l: string) => void;
  private readonly totalBudget: () => number;
  private readonly keepDays: number;
  private readonly closeMs: number;
  private readonly write: WriteFn;

  private today!: Day;
  private yesterday: Day | null = null;
  private retentionDay = '';
  /** The budgets the broker passed last (for the used-up marks at a settle). */
  private readonly userBudgets = new Map<number, number>();
  private minReserve = 0;
  private writeProblem: string | null = null;
  private readonly loggedWriteErrors = new Set<string>();

  private events: AiEvent[] = [];
  private nextSeq = 1;
  private droppedEvents = 0;
  private lastDropLog = -Infinity;
  /** Whether `tryReserve` logged input it cannot read (once per store). */
  private saidBadInput = false;
  /** Whether `ack` logged an acknowledgement it cannot number after (once per store). */
  private saidBadAck = false;
  /** Whether an event was dropped because its number would pass `AI_MAX_ACK` (logged once per store). */
  private saidNoNumbers = false;
  private outboxVersion = 0;
  private readonly outbox: Writer;

  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private closing: Promise<void> | null = null;
  private loggedClosed = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(o: AiUsageOptions) {
    this.dir = o.dir;
    this.clock = o.clock;
    this.log = o.log;
    this.totalBudget = o.totalBudget;
    this.keepDays = o.keepDays ?? AI_USAGE_KEEP_DAYS;
    this.closeMs = o.closeMs ?? AI_USAGE_CLOSE_MS;
    this.write = o.writeFile ?? ((file, data) => writeFileAtomic(file, data, { mode: 0o600 }));
    this.outbox = new Writer(
      path.join(this.dir, OUTBOX),
      () => ({ version: this.outboxVersion, data: `${JSON.stringify({ schema: 1, nextSeq: this.nextSeq, dropped: this.droppedEvents, events: this.events })}\n` }),
      this.write,
      (file, e) => this.written(file, e),
    );
    const tickMs = o.tickMs ?? AI_USAGE_TICK_MS;
    if (tickMs > 0) {
      this.timer = setInterval(() => {
        this.tick().catch((e: unknown) => this.log(`ai: the usage store's tick failed: ${(e as Error)?.message ?? String(e)}`));
      }, tickMs);
      this.timer.unref?.();
    }
  }

  // --- open -----------------------------------------------------------------------------------------------------

  async init(): Promise<void> {
    await this.loadOutbox();
    const now = this.clock.now();
    const today = utcDay(now);
    await this.retention(now);
    this.retentionDay = today;
    const names = await fsp.readdir(this.dir);
    const cutoff = this.cutoffDay(now);
    const past = names
      .map((n) => DAY_FILE_RE.exec(n)?.[1])
      .filter((d): d is string => d !== undefined && isUtcDay(d) && d < today && d >= cutoff)
      .sort();
    for (const day of past) await this.closePastDay(day, names);
    this.today = await this.openToday(today, names);
    await this.outbox.idle();
  }

  private async closePastDay(day: string, names: string[]): Promise<void> {
    const file = this.dayFile(day);
    const text = await this.readText(file);
    if (text === null) return;
    const p = parseDayFile(text, day);
    if (p.kind === 'newer') {
      this.log(`ai: usage-${day}.json is from a newer halugraph (schema ${p.schema}): left as it is`);
      return;
    }
    if (p.kind === 'damaged') {
      const to = path.join(this.dir, `usage-${day}.damaged-${this.nextDamaged(day, names)}.json`);
      try {
        await fsp.rename(file, to);
      } catch (e) {
        // a folder that cannot be written (EACCES, EROFS): the file stays, the day is skipped — never a store that
        // cannot open (today then closes with its own reason, and recovers when writes do)
        this.log(`ai: usage-${day}.json was damaged and cannot be set aside (${errorCode(e) ?? 'error'}): left as it is (that day is not summarised)`);
        return;
      }
      names.push(path.basename(to));
      this.log(`ai: usage-${day}.json was damaged: set aside as ${path.basename(to)} (that day is not summarised)`);
      return;
    }
    if (p.data.summarized) return;
    if (p.badModels) this.logBadModels(day);
    const d = this.makeDay(p.data);
    this.summarizeMoney(d);
    await this.outbox.until(this.outboxVersion).catch(() => undefined);
    d.summarized = true;
    d.version++;
    await d.writer.until(d.version).catch(() => undefined);
  }

  private async openToday(day: string, names: string[]): Promise<Day> {
    const file = this.dayFile(day);
    const text = await this.readText(file);
    if (text === null) {
      const d = this.makeDay(emptyData(day));
      if (names.some((n) => DAMAGED_FILE_RE.exec(n)?.[1] === day)) {
        this.log(`ai: usage-${day}.json was removed after a damaged file: the day restarts at $0.00`);
        this.queueEvent({ at: this.iso(), type: 'ai-usage-reset', userId: null, reason: `usage of ${day} restarted at $0.00 after a damaged file (operator)` });
      }
      d.version++;
      await d.writer.until(d.version).catch(() => undefined);
      return d;
    }
    const p = parseDayFile(text, day);
    if (p.kind === 'newer') {
      const d = this.makeDay(this.failClosed(day));
      d.newer = `usage-${day}.json is from a newer halugraph (schema ${p.schema}): this halugraph AI broker does not change it`;
      d.noWrite = true;
      d.damaged = false;
      this.log(`ai: ${d.newer}`);
      return d;
    }
    if (p.kind === 'damaged') {
      const name = `usage-${day}.damaged-${this.nextDamaged(day, names)}.json`;
      const d = this.makeDay(this.failClosed(day));
      try {
        await this.write(path.join(this.dir, name), text);
      } catch (e) {
        d.noWrite = true;
        this.log(
          `ai: usage-${day}.json was damaged and could not be set aside (${errorCode(e) ?? (e as Error)?.message}): it is left as it is; halugraph AI is closed until 00:00 UTC (runbook: A damaged usage file)`,
        );
        return d;
      }
      this.log(`ai: usage-${day}.json was damaged: kept as ${name}; halugraph AI is closed until 00:00 UTC (runbook: A damaged usage file)`);
      d.version++;
      await d.writer.until(d.version).catch(() => undefined);
      return d;
    }
    if (p.badModels) this.logBadModels(day);
    const d = this.makeDay(p.data);
    if (d.total.reservedMicroUsd > 0 || [...d.users.values()].some((u) => u.reservedMicroUsd > 0)) {
      // a crash's reservations count as spent
      this.spendReservations(d);
      d.version++;
      await d.writer.until(d.version).catch(() => undefined);
    }
    return d;
  }

  private logBadModels(day: string): void {
    this.log(`ai: the use per model in usage-${day}.json was malformed: it starts empty (the totals and the budgets are not affected)`);
  }

  /** A day closed for everyone: spent = the total budget, `damaged: true`, marked used up (no event). */
  private failClosed(day: string): DayData {
    const data = emptyData(day);
    data.total.microUsd = whole(this.totalBudget());
    data.damaged = true;
    data.usedUpTotal = true;
    return data;
  }

  private makeDay(data: DayData): Day {
    const d: Day = { ...data, newer: null, noWrite: false, inflight: 0, summarizing: false, version: 0, writer: null as unknown as Writer };
    d.writer = new Writer(
      this.dayFile(data.day),
      () => ({ version: d.version, data: serializeDay(d) }),
      (file, text) => (d.noWrite ? Promise.reject(storeError('off', `usage-${d.day}.json is not written`)) : this.write(file, text)),
      (file, e) => this.written(file, e),
    );
    return d;
  }

  private nextDamaged(day: string, names: string[]): number {
    let n = 0;
    for (const name of names) {
      const m = DAMAGED_FILE_RE.exec(name);
      if (m && m[1] === day) n = Math.max(n, Number(m[2]));
    }
    return n + 1;
  }

  private dayFile(day: string): string {
    return path.join(this.dir, `usage-${day}.json`);
  }

  private async readText(file: string): Promise<string | null> {
    try {
      return await fsp.readFile(file, 'utf8');
    } catch (e) {
      if (errorCode(e) === 'ENOENT') return null;
      throw e;
    }
  }

  private async loadOutbox(): Promise<void> {
    const text = await this.readText(path.join(this.dir, OUTBOX));
    if (text === null) return;
    try {
      const v = JSON.parse(text) as unknown;
      // nextSeq − 1 is the last number given: never past AI_MAX_ACK (the events below it neither)
      if (!isObject(v) || v.schema !== 1 || !isId(v.nextSeq) || v.nextSeq > AI_MAX_ACK + 1 || !isWhole(v.dropped) || !Array.isArray(v.events)) throw new Error('shape');
      const events: AiEvent[] = [];
      let last = 0;
      for (const e of v.events) {
        if (!isObject(e) || !isId(e.seq) || e.seq <= last || e.seq >= v.nextSeq || !isIsoInstant(e.at)) throw new Error('event');
        if (!(AI_EVENT_TYPES as readonly unknown[]).includes(e.type) || (e.userId !== null && !isId(e.userId))) throw new Error('event');
        if (typeof e.reason !== 'string' || e.reason.length > AI_MAX_TEXT || cleanAiText(e.reason) !== e.reason) throw new Error('event');
        last = e.seq;
        events.push({ seq: e.seq, at: e.at, type: e.type as AiEvent['type'], userId: e.userId as number | null, reason: e.reason });
      }
      this.events = events.slice(-AI_MAX_EVENTS);
      this.nextSeq = v.nextSeq;
      this.droppedEvents = v.dropped;
    } catch {
      this.log(`ai: ${OUTBOX} was damaged: its events are lost; numbering starts again (the gateway's acknowledgements renumber them)`);
    }
  }

  // --- days, the roll, summaries ------------------------------------------------------------------------------

  /** Today, after the roll check (a clock that goes back keeps the day the store has). */
  private current(): Day {
    const d = utcDay(this.clock.now());
    if (d > this.today.day) this.roll(d);
    return this.today;
  }

  private roll(day: string): void {
    if (this.yesterday && !this.yesterday.summarized) this.summarize(this.yesterday, true);
    this.yesterday = this.today;
    this.today = this.makeDay(emptyData(day));
    this.today.version++;
    this.today.writer.request();
    if (this.retentionDay !== day) {
      this.retentionDay = day;
      const now = this.clock.now();
      this.chore(() => this.retention(now));
    }
    this.summarizeIfDue();
  }

  /** Yesterday is summarised once its requests settled, or after the grace whatever is in flight. */
  private summarizeIfDue(): void {
    const y = this.yesterday;
    if (!y || y.summarized || y.summarizing) return;
    // from the start of the store's day (a clock that went back never closes the old day early)
    const late = this.clock.now() - Date.parse(`${this.today.day}T00:00:00.000Z`) >= AI_USAGE_SUMMARY_GRACE_MS;
    if (y.inflight === 0 || late) this.summarize(y, y.inflight > 0);
  }

  private summarize(d: Day, forced: boolean): void {
    if (d.summarized || d.summarizing) return;
    d.summarizing = true;
    if (forced) this.log(`ai: ${d.day} closed with ${d.inflight} request(s) in flight: their reservations count as spent`);
    this.summarizeMoney(d);
    this.chore(async () => {
      await this.outbox.until(this.outboxVersion).catch(() => undefined);
      d.summarized = true;
      d.version++;
      await d.writer.until(d.version).catch(() => undefined);
    });
  }

  /** Reservations left count as spent; one `ai-usage` event per user with requests or spending. */
  private summarizeMoney(d: Day): void {
    this.spendReservations(d);
    d.version++;
    for (const id of [...d.users.keys()].sort((a, b) => a - b)) {
      const u = d.users.get(id)!;
      if (u.requests > 0 || u.microUsd > 0) this.queueEvent({ at: this.iso(), type: 'ai-usage', userId: id, reason: usageReason(d.day, u) });
    }
  }

  private spendReservations(d: DayData): void {
    for (const u of d.users.values()) {
      u.microUsd += u.reservedMicroUsd;
      u.reservedMicroUsd = 0;
    }
    d.total.microUsd += d.total.reservedMicroUsd;
    d.total.reservedMicroUsd = 0;
  }

  private dayOf(day: string): Day | null {
    if (this.today.day === day) return this.today;
    if (this.yesterday?.day === day) return this.yesterday;
    return null;
  }

  private userOf(d: Day, userId: number): UserDay {
    let u = d.users.get(userId);
    if (!u) {
      u = emptyUser();
      d.users.set(userId, u);
    }
    return u;
  }

  /** The day's counts of a model; null without a name, or when the day already has 16 others. */
  private modelOf(d: Day, model: string | undefined): ModelDay | null {
    if (model === undefined || !isAiModel(model)) return null;
    let m = d.models.get(model);
    if (!m) {
      if (d.models.size >= AI_MAX_MODEL_ROWS) return null;
      m = { microUsd: 0, requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, chargedAsReserved: 0 };
      d.models.set(model, m);
    }
    return m;
  }

  /** The first crossing of a budget on a day → one `ai-budget-used-up` (persisted with the day). */
  private checkUsedUp(d: Day, userId: number, userBudget: number | undefined, totalBudget: number): void {
    if (d.summarized || d.summarizing || d.damaged || d.noWrite) return;
    let changed = false;
    if (!d.usedUpTotal && totalBudget > 0 && d.total.microUsd + this.minReserve > totalBudget) {
      d.usedUpTotal = true;
      changed = true;
      this.queueEvent({ at: this.iso(), type: 'ai-budget-used-up', userId: null, reason: `total: ${formatUsd(totalBudget)} on ${d.day}` });
    }
    if (userBudget !== undefined && userBudget > 0 && !d.usedUpUsers.has(userId) && (d.users.get(userId)?.microUsd ?? 0) + this.minReserve > userBudget) {
      d.usedUpUsers.add(userId);
      changed = true;
      this.queueEvent({ at: this.iso(), type: 'ai-budget-used-up', userId, reason: `user: ${formatUsd(userBudget)} on ${d.day}` });
    }
    if (changed) {
      d.version++;
      d.writer.request();
    }
  }

  private chore(fn: () => Promise<void>): void {
    this.chain = this.chain.then(fn).catch((e: unknown) => this.log(`ai: the usage store: ${(e as Error)?.message ?? String(e)}`));
  }

  private iso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  /** A write finished (`e` null) or failed. */
  private written(file: string, e: unknown): void {
    if (e === null) {
      this.writeProblem = null;
      this.loggedWriteErrors.clear();
      return;
    }
    const code = errorCode(e);
    if (code !== undefined && WRITE_PROBLEMS[code]) this.writeProblem = WRITE_PROBLEMS[code];
    const key = `${path.basename(file)} ${code ?? ''}`;
    if (!this.loggedWriteErrors.has(key)) {
      this.loggedWriteErrors.add(key);
      this.log(`ai: cannot write ${path.basename(file)}: ${code ?? (e as Error)?.message ?? String(e)}`);
    }
  }

  // --- retention ------------------------------------------------------------------------------------------------

  private cutoffDay(now: number): string {
    return utcDay(Math.floor(now / DAY_MS) * DAY_MS - this.keepDays * DAY_MS);
  }

  private async retention(now: number): Promise<void> {
    const cutoff = this.cutoffDay(now);
    let names: string[];
    try {
      names = await fsp.readdir(this.dir);
    } catch (e) {
      this.log(`ai: retention: cannot list the usage folder: ${errorCode(e) ?? (e as Error)?.message}`);
      return;
    }
    for (const name of names) {
      const day = DAY_FILE_RE.exec(name)?.[1] ?? DAMAGED_FILE_RE.exec(name)?.[1];
      const file = path.join(this.dir, name);
      try {
        if (day !== undefined) {
          if (isUtcDay(day) && day < cutoff) await fsp.unlink(file);
        } else if (TEMP_FILE_RE.test(name)) {
          const st = await fsp.lstat(file);
          if (st.isFile() && st.mtimeMs < now - TEMP_MAX_AGE_MS) await fsp.unlink(file);
        }
      } catch (e) {
        if (errorCode(e) !== 'ENOENT') this.log(`ai: retention: cannot remove ${name}: ${errorCode(e) ?? (e as Error)?.message}`);
      }
    }
  }

  // --- the outbox -----------------------------------------------------------------------------------------------

  private outboxChanged(): void {
    this.outboxVersion++;
    this.outbox.request();
  }

  private pruneOld(now: number): void {
    const before = this.events.length;
    this.events = this.events.filter((e) => now - Date.parse(e.at) <= AI_OUTBOX_MAX_AGE_MS);
    const n = before - this.events.length;
    if (n > 0) {
      this.log(`ai: dropped ${n} event(s) older than 7 days from the outbox (the gateway did not collect them)`);
      this.outboxChanged();
    }
  }

  queueEvent(e: Omit<AiEvent, 'seq'>): void {
    if (this.closed) {
      this.log(`ai: an event after the usage store closed was dropped (${String(e.type)})`);
      return;
    }
    if (!(AI_EVENT_TYPES as readonly unknown[]).includes(e.type)) {
      this.log(`ai: an event of an unknown type ${JSON.stringify(String(e.type)).slice(0, 80)} was dropped`);
      return;
    }
    const now = this.clock.now();
    const at = isIsoInstant(e.at) ? e.at : new Date(now).toISOString();
    const userId = isId(e.userId) ? e.userId : null;
    const reason = cleanAiText(String(e.reason ?? '')).slice(0, AI_MAX_TEXT);
    if (this.nextSeq > AI_MAX_ACK) {
      this.noNumber(1);
      this.outboxChanged();
      return;
    }
    this.events.push({ seq: this.nextSeq++, at, type: e.type, userId, reason });
    while (this.events.length > AI_MAX_EVENTS) {
      this.events.shift();
      this.droppedEvents++;
      if (now - this.lastDropLog >= DROP_LOG_MS) {
        this.lastDropLog = now;
        this.log(`ai: the event outbox holds ${AI_MAX_EVENTS} events: dropped the oldest (${this.droppedEvents} dropped in all)`);
      }
    }
    this.pruneOld(now);
    this.outboxChanged();
  }

  /** `n` events dropped because their numbers would pass `AI_MAX_ACK` (the last the control protocol acknowledges). */
  private noNumber(n: number): void {
    this.droppedEvents += n;
    if (!this.saidNoNumbers) {
      this.log(
        `ai: the event outbox has given every number up to ${AI_MAX_ACK} (the most the gateway can acknowledge): events are dropped (${this.droppedEvents} dropped in all)`,
      );
    }
    this.saidNoNumbers = true;
  }

  drainEvents(after: number): AiEvent[] {
    this.pruneOld(this.clock.now());
    const out: AiEvent[] = [];
    for (const e of this.events) {
      if (e.seq > after) out.push({ ...e });
      if (out.length >= AI_MAX_EVENTS) break;
    }
    return out;
  }

  ack(upTo: number): void {
    if (!isWhole(upTo)) return;
    if (upTo > AI_MAX_ACK) {
      // numbering on after it could leave the safe integers (and every later answer would fail the gateway's check)
      if (!this.saidBadAck) this.log(`ai: the gateway acknowledged event ${upTo}: this outbox cannot number after it (at most ${AI_MAX_ACK}); ignored`);
      this.saidBadAck = true;
      return;
    }
    if (upTo >= this.nextSeq) {
      // the gateway acknowledges numbers this outbox never gave (it was lost or damaged): number on after them
      const was = this.nextSeq - 1;
      let seq = upTo + 1;
      for (const e of this.events) e.seq = seq++;
      this.log(`ai: the gateway acknowledged event ${upTo}, beyond this outbox's last (${was}): its events are numbered on from ${upTo + 1}`);
      // never a number the protocol could not acknowledge: what does not fit below the bound is dropped
      const fit = this.events.filter((e) => e.seq <= AI_MAX_ACK);
      if (fit.length < this.events.length) this.noNumber(this.events.length - fit.length);
      this.events = fit;
      this.nextSeq = Math.min(seq, AI_MAX_ACK + 1);
      this.outboxChanged();
      return;
    }
    const before = this.events.length;
    this.events = this.events.filter((e) => e.seq > upTo);
    if (this.events.length !== before) this.outboxChanged();
  }

  // --- the meter ------------------------------------------------------------------------------------------------

  tryReserve(
    userId: number,
    microUsd: number,
    inputTokens: number,
    userBudget: number,
    totalBudget: number,
    minReserve: number,
    model?: string,
  ): AiReserveResult {
    if (this.closed) return { ok: false, code: 'busy' };
    // a budget gate refuses what it cannot read (NaN compares false, `whole` makes NaN and Infinity 0): never admitted
    const readable = (v: number) => Number.isFinite(v) && v >= 0;
    if (!readable(microUsd) || !readable(inputTokens) || !readable(minReserve) || !Number.isSafeInteger(userBudget) || userBudget < 0 || !Number.isSafeInteger(totalBudget) || totalBudget < 0) {
      if (!this.saidBadInput) this.log(`ai: the usage store cannot read a reservation (cost ${microUsd}, input ${inputTokens}, budgets ${userBudget} / ${totalBudget}, minimum ${minReserve}): refused busy`);
      this.saidBadInput = true;
      return { ok: false, code: 'busy' };
    }
    const d = this.current();
    const cost = whole(microUsd);
    this.userBudgets.set(userId, userBudget);
    this.minReserve = whole(minReserve);
    // a day that is never written is closed for everyone
    if (d.noWrite || d.newer !== null) return { ok: false, code: 'budget-total' };
    const u = d.users.get(userId);
    const uSpent = u?.microUsd ?? 0;
    const uReserved = u?.reservedMicroUsd ?? 0;
    const tSpent = d.total.microUsd;
    const tReserved = d.total.reservedMicroUsd;
    const min = this.minReserve;
    let no: Exclude<AiReserveResult, { ok: true }> | null = null;
    if (uSpent + min > userBudget) no = { ok: false, code: 'budget-user' };
    else if (tSpent + min > totalBudget) no = { ok: false, code: 'budget-total' };
    else if (uSpent + cost > userBudget) no = { ok: false, code: 'budget-request', of: 'user' };
    else if (tSpent + cost > totalBudget) no = { ok: false, code: 'budget-request', of: 'total' };
    else if (uSpent + uReserved + cost > userBudget || tSpent + tReserved + cost > totalBudget) no = { ok: false, code: 'busy' };
    if (no !== null) {
      this.checkUsedUp(d, userId, userBudget, totalBudget);
      return no;
    }
    const user = this.userOf(d, userId);
    user.reservedMicroUsd += cost;
    d.total.reservedMicroUsd += cost;
    d.inflight++;
    d.version++;
    return { ok: true, reservation: { day: d.day, userId, microUsd: cost, inputTokens: whole(inputTokens), ...(model !== undefined ? { model } : {}) } };
  }

  durable(r: AiReservation): Promise<void> {
    if (this.closed) return Promise.reject(new Error('the usage store is closed'));
    const d = this.dayOf(r.day);
    if (!d) return Promise.reject(storeError('busy', `the usage of ${r.day} is no longer open`));
    if (d.noWrite || d.newer !== null) return Promise.reject(storeError('off', this.state()));
    return d.writer.until(d.version).catch((e: unknown) => {
      const code = errorCode(e);
      throw code !== undefined && WRITE_PROBLEMS[code] ? storeError('off', WRITE_PROBLEMS[code]) : storeError('busy', `the usage store cannot be written (${code ?? 'error'})`);
    });
  }

  release(r: AiReservation): void {
    const d = this.openDayFor(r, 'release');
    if (!d) return;
    const u = this.userOf(d, r.userId);
    u.reservedMicroUsd = Math.max(0, u.reservedMicroUsd - r.microUsd);
    d.total.reservedMicroUsd = Math.max(0, d.total.reservedMicroUsd - r.microUsd);
    d.inflight = Math.max(0, d.inflight - 1);
    d.version++;
    d.writer.request();
    if (d === this.yesterday) this.summarizeIfDue();
  }

  settle(r: AiReservation, microUsd: number, tokens: AiTokens | null, flags?: { chargedAsReserved?: boolean; belowActual?: boolean }): void {
    const d = this.openDayFor(r, 'settle');
    if (!d) return;
    const micro = whole(microUsd);
    const u = this.userOf(d, r.userId);
    u.reservedMicroUsd = Math.max(0, u.reservedMicroUsd - r.microUsd);
    d.total.reservedMicroUsd = Math.max(0, d.total.reservedMicroUsd - r.microUsd);
    u.microUsd += micro;
    d.total.microUsd += micro;
    u.requests++;
    d.total.requests++;
    const m = this.modelOf(d, r.model);
    if (m) {
      m.microUsd += micro;
      m.requests++;
    }
    if (tokens) {
      for (const t of m ? [u, m] : [u]) {
        t.inputTokens += whole(tokens.prompt);
        t.cachedTokens += whole(tokens.cached);
        t.outputTokens += whole(tokens.candidates) + whole(tokens.thoughts);
      }
    }
    if (flags?.chargedAsReserved) {
      u.chargedAsReserved++;
      if (m) m.chargedAsReserved++;
      d.total.chargedAsReserved.requests++;
      d.total.chargedAsReserved.microUsd += micro;
    }
    if (flags?.belowActual) d.total.estimateBelowActual++;
    d.inflight = Math.max(0, d.inflight - 1);
    d.version++;
    d.writer.request();
    this.checkUsedUp(d, r.userId, this.userBudgets.get(r.userId), this.totalBudget());
    if (d === this.yesterday) this.summarizeIfDue();
  }

  /** The open day of a reservation, or null (logged): the store closed, or the day was summarised already. */
  private openDayFor(r: AiReservation, what: string): Day | null {
    if (this.closed) {
      if (!this.loggedClosed) {
        this.loggedClosed = true;
        this.log(`ai: a ${what} after the usage store closed was dropped`);
      }
      return null;
    }
    this.current();
    const d = this.dayOf(r.day);
    if (!d || d.summarized || d.summarizing || d.noWrite || d.newer !== null) {
      this.log(`ai: a ${what} for ${r.day} (user ${r.userId}, ${formatUsd(r.microUsd)} reserved) came after that day was closed: dropped`);
      return null;
    }
    return d;
  }

  userToday(userId: number): { usedMicroUsd: number; reservedMicroUsd: number; requests: number } {
    const u = this.current().users.get(userId);
    return { usedMicroUsd: u?.microUsd ?? 0, reservedMicroUsd: u?.reservedMicroUsd ?? 0, requests: u?.requests ?? 0 };
  }

  totalToday(): ReturnType<AiUsageStore['totalToday']> {
    const d = this.current();
    let users = 0;
    for (const u of d.users.values()) if (u.requests > 0 || u.microUsd > 0 || u.reservedMicroUsd > 0) users++;
    return {
      usedMicroUsd: d.total.microUsd,
      reservedMicroUsd: d.total.reservedMicroUsd,
      requests: d.total.requests,
      users,
      chargedAsReserved: { ...d.total.chargedAsReserved },
      estimateBelowActual: d.total.estimateBelowActual,
    };
  }

  rows(): { userId: number; usedMicroUsd: number; requests: number }[] {
    const d = this.current();
    return [...d.users.entries()]
      .filter(([, u]) => u.requests > 0 || u.microUsd > 0)
      .sort((a, b) => a[0] - b[0])
      .map(([userId, u]) => ({ userId, usedMicroUsd: u.microUsd, requests: u.requests }));
  }

  models(): { model: string; microUsd: number; requests: number }[] {
    return [...this.current().models].sort(([a], [b]) => (a < b ? -1 : 1)).map(([model, m]) => ({ model, microUsd: m.microUsd, requests: m.requests }));
  }

  state(): 'ok' | string {
    const d = this.current();
    if (d.newer !== null) return d.newer;
    if (d.damaged) return `the usage file of ${d.day} was damaged: halugraph AI is closed until 00:00 UTC (runbook: A damaged usage file)`;
    return this.writeProblem ?? 'ok';
  }

  // --- tick and close -------------------------------------------------------------------------------------------

  async tick(): Promise<void> {
    if (this.closed) throw new Error('the usage store is closed');
    this.current();
    this.summarizeIfDue();
    this.pruneOld(this.clock.now());
    if (this.writeProblem !== null && !this.today.noWrite) this.today.writer.request();
    await this.chain;
    await Promise.all([this.today.writer.idle(), this.yesterday?.writer.idle(), this.outbox.idle()]);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    const flush = async (): Promise<void> => {
      await this.chain;
      // (`today` is unset when opening failed)
      const days = [this.today as Day | undefined, this.yesterday ?? undefined].filter((d): d is Day => d !== undefined);
      for (const d of days) if (!d.noWrite && d.writer.written < d.version) d.writer.request();
      if (this.outbox.written < this.outboxVersion) this.outbox.request();
      await Promise.all([...days.map((d) => d.writer.idle()), this.outbox.idle()]);
    };
    this.closing = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), this.closeMs);
      });
      const r = await Promise.race([flush().then(() => 'done' as const), timeout]);
      clearTimeout(timer);
      if (r === 'timeout') this.log(`ai: the usage store did not finish its writes within ${this.closeMs} ms at close`);
    })();
    return this.closing;
  }
}

/** Opens (and creates, 0700) the store in `dir`: summarises past days, opens today (spec §13.17 Metering). */
export async function openAiUsage(o: AiUsageOptions): Promise<AiUsageStore> {
  await fsp.mkdir(o.dir, { recursive: true, mode: 0o700 });
  const store = new UsageStore(o);
  try {
    await store.init();
  } catch (e) {
    await store.close();
    throw e;
  }
  return store;
}
