/**
 * `request-refused` audit lines, bounded (spec §13.10, round 5). An Origin / Fetch Metadata refusal needs no session
 * and meets no rate limit, and every audit line is written and synced one at a time: one host sending refused
 * requests from fresh interface ids of its /64 (or from many networks) used to queue a line per request — the log
 * grew by ~77 MB an hour and the queue of unwritten lines grew the gateway's memory until it crashed.
 * `createRefusalAudit(audit)` decides which refusals become lines:
 *
 * * **Per client**: at most one line a minute per session, or, signed out, per IPv6 /64 or IPv4 address (the
 *   narrowest level of `ipHierarchy`, the keys of the login buckets). A client's further refusals in its minute are
 *   neither written nor counted (as before).
 * * **Per network**: at most `REFUSAL_LINES_PER_NETWORK` lines a minute per IPv6 /56 (3) and /48 (5) and per IPv4
 *   /24 (5). Past that a refusal is counted, and the network's minute ends in **one summary line**:
 *   `request-refused`, `ip` = the /48 or /24, reason `aggregated: <n> more refused request(s) from <network> in the
 *   minute from <iso time>`.
 * * **In all**: at most `REFUSAL_LINES_PER_MINUTE` (60) lines of signed-out clients a minute (summaries aside). Past
 *   that a refusal is counted into **the global line**: `request-refused`, no `ip`, reason `aggregated: <n> more
 *   refused request(s) since <iso time>`, written once its minute is over.
 * * **Signed in** (round 6): a session's line stays out of the 60 a minute and of the network caps — it is bounded
 *   at one a minute per session already, and sessions are capped per user — and has its own `maxInFlight` slots,
 *   which neither strangers' lines in flight nor the audit log's backlog take: an anonymous flood never turns the
 *   line that records an attack on a real user (its actor, target, IP) into an anonymous count.
 * * **The queue**: at most `maxInFlight` (16) of the strangers' lines and summaries wait to be written, and none is
 *   queued while the audit log has more than `maxBacklog` (64) lines waiting (`auditBacklog`) — its room is kept for
 *   the lines whose failure refuses an action (a login start), which past the log's own bound fail and refuse
 *   (audit.ts). A refusal that finds no room, a line whose write fails, and a summary that finds no room are counted
 *   into the global line (the last free slot is kept for it): never an unbounded chain of promises, never a count
 *   lost. While the log stays stuck the count is just a number.
 * * **Memory**: the minutes of clients and networks live in one map of at most `maxKeys` (10 000) keys, the least
 *   recently used dropped first — O(1): a linked list, never an iteration over a `Map` full of deleted slots. Every
 *   refusal of a network touches its /48 or /24, so a flood of fresh /64s pushes out old /64s, never the hot
 *   network; a network's counted refusals live on in its summary even when its key is dropped. At most ≈ 60 / 3
 *   networks a minute can reach a cap, so the waiting summaries stay few.
 *
 * Summaries are written by the next refusal of anyone after their minute, by one unref'd timer (never one per
 * refusal), by `flush()`, and all at once by `close()` (the gateway's shutdown). `close()` first waits for the lines in
 * flight (at most `waitMs`, never more than 2 s — the gateway passes what is left of its close budget), so the room
 * they free takes the summaries and the global line; only what still finds no room goes to the journal, and a
 * refusal counted after `close()` goes there at once. A clock that goes backwards keeps the current minutes.
 * Throttling or counting a refusal is O(1) and synchronous.
 *
 * **Other events** (round 6): the same limiter bounds the `login-refused` lines of callbacks without a GitHub
 * identity (`../auth/loginStartAudit.ts`): `event`, the summaries' `noun` and a `reasonPrefix` (the reason keeps its
 * code: `cloud-login-state: aggregated: …`), and `perClient: false` — no per-client minute, every refusal meets the
 * network caps, so one address's repeats are counted into its network's summary.
 */
import { auditBacklog } from '../auth/audit';
import { ipHierarchy, type IpLevel } from '../auth/rateLimit';
import type { AuditLog, Clock } from '../contracts';

/** Lines of signed-out clients a minute in all (summaries aside). */
export const REFUSAL_LINES_PER_MINUTE = 60;
/** Lines a minute per network level (the /64 or IPv4 address itself: one a minute per client). */
export const REFUSAL_LINES_PER_NETWORK: Readonly<Partial<Record<IpLevel, number>>> = { 'v6/56': 3, 'v6/48': 5, 'v4/24': 5 };
/** The longest `close()` waits for the lines in flight. */
export const REFUSAL_CLOSE_WAIT_MS = 2_000;
const WINDOW_MS = 60_000;
const MAX_KEYS = 10_000;
const MAX_IN_FLIGHT = 16;
const MAX_BACKLOG = 64;
/** What the lines are unless told: the gateway's Origin / Fetch Metadata refusals. */
const DEFAULT_LINES = { event: 'request-refused', noun: 'refused request(s)' } as const;
/** A defensive bound on the summaries waiting for their minute to end (≈ 2 × 60 / 3 in practice). */
const MAX_WAITING_SUMMARIES = 1_000;

export interface RefusalAuditOptions {
  clock: Clock;
  /** The journal (a failed write goes there). */
  log: (line: string) => void;
  /** The lines' event (default `request-refused`). */
  event?: string;
  /** What the summaries count (default `refused request(s)`). */
  noun?: string;
  /** Put before each summary's reason (default none; `login-refused`: `cloud-login-state: ` or `github: `). */
  reasonPrefix?: string;
  /**
   * One line a minute per client — its session, else its IPv6 /64 or IPv4 address — whose repeats are neither
   * written nor counted (default true, `request-refused`). false: no client minute; every refusal meets the network
   * caps and the ceiling, and is counted when over them.
   */
  perClient?: boolean;
  perMinute?: number;
  perNetwork?: Partial<Record<IpLevel, number>>;
  maxKeys?: number;
  /** Lines in flight: the strangers' lines and summaries, and separately the signed-in lines (default 16 each). */
  maxInFlight?: number;
  /** Lines the audit log may have waiting before these lines back off. */
  maxBacklog?: number;
  /** One-shot timer → cancel (default: an unref'd setTimeout). */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** How long `close()` waits for the lines in flight unless told (default and at most `REFUSAL_CLOSE_WAIT_MS`). */
  closeWaitMs?: number;
}

/** One refused request: its session (signed in) or null, the client's IP, and what the line records. */
export interface Refusal {
  session: { publicId: string; actor: { id: number; login: string } } | null;
  ip: string;
  requestId?: string;
  target?: string;
  reason: string;
  /** The line's result (default `refused`; a `login-refused` line GitHub could not answer: `failed`). */
  result?: 'refused' | 'failed';
}

export interface RefusalAuditStats {
  /** Keys of clients and networks kept (≤ maxKeys). */
  keys: number;
  /** Network summaries waiting for their minute to end. */
  summaries: number;
  /** Lines handed to the audit log and not yet written (the strangers' and the signed-in ones). */
  inFlight: number;
  /** Refusals counted and not yet written in a summary. */
  counted: number;
}

export interface RefusalAudit {
  refused(r: Refusal): void;
  /** Write the summaries whose minute is over. */
  flush(): Promise<void>;
  /**
   * Stop the timer, wait for the lines in flight (at most `waitMs`, never more than 2 s), then write every summary
   * and the global line; what still finds no room goes to the journal.
   */
  close(o?: { waitMs?: number }): Promise<void>;
  stats(): RefusalAuditStats;
}

interface Minute {
  start: number;
  /** Lines written (a client: 1 once its refusal was written or counted). */
  n: number;
  /** Refusals counted into this network's summary. */
  extra: number;
  /** Taken out for its summary: never counted into again. */
  done: boolean;
}

/** A map of at most `max` keys in use order, the least recently used dropped first — O(1) without iterating a `Map`. */
class Lru<V> {
  private readonly map = new Map<string, LruNode<V>>();
  /** The least recently used. */
  private head: LruNode<V> | null = null;
  private tail: LruNode<V> | null = null;
  constructor(private readonly max: number) {}
  get size(): number {
    return this.map.size;
  }
  /** The value of `key`, now the most recently used. */
  get(key: string): V | undefined {
    const node = this.map.get(key);
    if (!node) return undefined;
    if (node !== this.tail) {
      this.unlink(node);
      this.append(node);
    }
    return node.value;
  }
  set(key: string, value: V): void {
    const node = this.map.get(key);
    if (node) {
      node.value = value;
      this.get(key);
      return;
    }
    while (this.map.size >= this.max && this.head) {
      const old = this.head;
      this.unlink(old);
      this.map.delete(old.key);
    }
    const added: LruNode<V> = { key, value, prev: null, next: null };
    this.map.set(key, added);
    this.append(added);
  }
  private unlink(n: LruNode<V>): void {
    if (n.prev) n.prev.next = n.next;
    else this.head = n.next;
    if (n.next) n.next.prev = n.prev;
    else this.tail = n.prev;
    n.prev = n.next = null;
  }
  private append(n: LruNode<V>): void {
    n.prev = this.tail;
    if (this.tail) this.tail.next = n;
    else this.head = n;
    this.tail = n;
  }
}

interface LruNode<V> {
  key: string;
  value: V;
  prev: LruNode<V> | null;
  next: LruNode<V> | null;
}

const realSchedule = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  t.unref();
  return () => clearTimeout(t);
};

const iso = (ms: number) => new Date(ms).toISOString();

export function createRefusalAudit(audit: AuditLog, o: RefusalAuditOptions): RefusalAudit {
  const event = o.event ?? DEFAULT_LINES.event;
  const noun = o.noun ?? DEFAULT_LINES.noun;
  const prefix = o.reasonPrefix ?? '';
  const perClient = o.perClient ?? true;
  const perMinute = o.perMinute ?? REFUSAL_LINES_PER_MINUTE;
  const perNetwork = o.perNetwork ?? REFUSAL_LINES_PER_NETWORK;
  const maxKeys = Math.max(4, o.maxKeys ?? MAX_KEYS);
  const maxInFlight = Math.max(1, o.maxInFlight ?? MAX_IN_FLIGHT);
  const maxBacklog = o.maxBacklog ?? MAX_BACKLOG;
  const schedule = o.schedule ?? realSchedule;
  const closeWait = (ms: number | undefined) => Math.min(REFUSAL_CLOSE_WAIT_MS, Math.max(0, ms ?? REFUSAL_CLOSE_WAIT_MS));
  const defaultCloseWaitMs = closeWait(o.closeWaitMs);
  /** Clients and networks, in use order (the first is the least recently used). */
  const keys = new Lru<Minute>(maxKeys);
  /** Networks with counted refusals, in the order they were first counted. */
  let waiting: { net: string; m: Minute }[] = [];
  /** When the first of `waiting` is due (so a refusal checks them in O(1)). */
  let nextDue = Number.POSITIVE_INFINITY;
  let all: Minute | null = null;
  /** The global line's count, and the start of its oldest refusal. */
  let unwritten = { n: 0, since: 0 };
  /** The strangers' lines and the summaries in flight. */
  let inFlight = 0;
  /** The signed-in lines in flight (their own room). */
  let signedInFlight = 0;
  /** Called once nothing is in flight (`close()` waits for it). */
  let onDrained: (() => void)[] = [];
  let cancelTimer: (() => void) | null = null;
  let closed = false;
  /** `close()` is over: a count can no longer reach a line, so it goes to the journal at once. */
  let finished = false;
  let closing: Promise<void> | null = null;

  const over = (m: Minute, now: number) => m.done || now - m.start >= WINDOW_MS;

  /** The current minute of `key`, moved to the most recently used end (a new one when there is none or it is over). */
  function minuteOf(key: string, now: number): Minute {
    const m = keys.get(key);
    if (m && !over(m, now)) return m;
    const fresh: Minute = { start: now, n: 0, extra: 0, done: false };
    keys.set(key, fresh);
    return fresh;
  }

  function count(at: number, n: number): void {
    if (n <= 0) return;
    if (finished) {
      o.log(`gateway: ${n} ${noun} at ${iso(at)} could not be audited (${event}; the gateway is closed)`);
      return;
    }
    unwritten.since = unwritten.n === 0 ? at : Math.min(unwritten.since, at);
    unwritten.n += n;
  }

  /** Free places for the strangers' lines and summaries (in flight, and in the audit log's backlog). */
  const slots = () => Math.min(maxInFlight - inFlight, maxBacklog + 1 - auditBacklog(audit));
  const room = () => slots() > 0;

  /** Hand a line to the audit log; a failure counts `n` refusals from `at` into the global line. */
  function send(entry: Parameters<AuditLog['write']>[0], at: number, n: number, signedIn = false): Promise<void> {
    if (signedIn) signedInFlight++;
    else inFlight++;
    const settled = () => {
      if (signedIn) signedInFlight--;
      else inFlight--;
      if (inFlight + signedInFlight === 0 && onDrained.length > 0) for (const f of onDrained.splice(0)) f();
    };
    let p: Promise<void>;
    try {
      p = audit.write(entry);
    } catch (e) {
      p = Promise.reject(e);
    }
    return p.then(settled, (e: unknown) => {
      count(at, n);
      o.log(`gateway: audit failed (${event}, ${n} refusal(s) counted into the next summary): ${(e as Error)?.message ?? String(e)}`);
      settled();
    });
  }

  /** The global line is to be written now. */
  const globalDue = (now: number, everything: boolean) => unwritten.n > 0 && (everything || now - unwritten.since >= WINDOW_MS);

  /**
   * Write the summaries whose minute is over (every one with `everything`) and the global line when it is due. A
   * summary that finds no room is counted into the global line, and the last free slot is kept for that line.
   */
  function writeDue(now: number, everything: boolean): Promise<void>[] {
    const writes: Promise<void>[] = [];
    if (waiting.length > 0 && (everything || now >= nextDue)) {
      const due = everything ? waiting : waiting.filter((w) => over(w.m, now));
      waiting = everything ? [] : waiting.filter((w) => !over(w.m, now));
      nextDue = Math.min(Number.POSITIVE_INFINITY, ...waiting.map((w) => w.m.start + WINDOW_MS));
      due.forEach(({ net, m }, i) => {
        m.done = true;
        const last = i === due.length - 1 && !globalDue(now, everything);
        if (slots() < (last ? 1 : 2)) {
          count(m.start, m.extra);
          return;
        }
        const reason = `${prefix}aggregated: ${m.extra} more ${noun} from ${net} in the minute from ${iso(m.start)}`;
        writes.push(send({ event, actor: null, ip: net, result: 'refused', reason }, m.start, m.extra));
      });
    }
    if (globalDue(now, everything) && room()) {
      const { n, since } = unwritten;
      unwritten = { n: 0, since: 0 };
      writes.push(send({ event, actor: null, result: 'refused', reason: `${prefix}aggregated: ${n} more ${noun} since ${iso(since)}` }, since, n));
    }
    return writes;
  }

  function arm(): void {
    if (cancelTimer || closed) return;
    let next = Number.POSITIVE_INFINITY;
    for (const w of waiting) next = Math.min(next, w.m.start + WINDOW_MS);
    if (unwritten.n > 0) next = Math.min(next, unwritten.since + WINDOW_MS);
    if (next === Number.POSITIVE_INFINITY) return;
    cancelTimer = schedule(() => {
      cancelTimer = null;
      void Promise.all(writeDue(o.clock.now(), false)).then(arm);
    }, Math.max(1000, next - o.clock.now()));
  }

  /** Resolves once nothing is in flight, or after `ms`. */
  function drained(ms: number): Promise<void> {
    if (inFlight + signedInFlight === 0 || ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let cancel: (() => void) | null = null;
      const done = () => {
        cancel?.();
        onDrained = onDrained.filter((f) => f !== done);
        resolve();
      };
      onDrained.push(done);
      cancel = schedule(done, ms);
    });
  }

  async function shutdown(waitMs: number): Promise<void> {
    closed = true;
    cancelTimer?.();
    cancelTimer = null;
    // the lines in flight first: the room they free takes the summaries and the global line (round 6)
    await drained(waitMs);
    await Promise.all(writeDue(o.clock.now(), true));
    if (unwritten.n > 0) o.log(`gateway: ${unwritten.n} ${noun} since ${iso(unwritten.since)} could not be audited (${event}; the audit log was busy)`);
    unwritten = { n: 0, since: 0 };
    finished = true;
  }

  return {
    refused(r) {
      const now = o.clock.now();
      if (waiting.length > 0 || unwritten.n > 0) writeDue(now, false);
      const levels = r.session ? [] : ipHierarchy(r.ip);
      if (r.session || perClient) {
        const own = levels[levels.length - 1];
        const client = minuteOf(r.session ? `session ${r.session.publicId}` : `${own.level} ${own.key}`, now);
        if (client.n > 0) return; // this client's minute already has its line (or its count)
        client.n = 1;
      }
      const entry: Parameters<AuditLog['write']>[0] = { event, actor: r.session ? r.session.actor : null, ip: r.ip, result: r.result ?? 'refused', reason: r.reason };
      if (r.requestId !== undefined) entry.requestId = r.requestId;
      if (r.target !== undefined) entry.target = r.target;
      if (r.session) {
        // out of the ceiling and the network caps, with its own room (round 6): one a minute per session already
        if (signedInFlight >= maxInFlight) {
          count(now, 1);
          arm();
          return;
        }
        void send(entry, now, 1, true).then(arm);
        return;
      }
      const nets: { net: string; m: Minute; cap: number }[] = [];
      for (const p of perClient ? levels.slice(0, -1) : levels) {
        const cap = perNetwork[p.level];
        if (cap !== undefined) nets.push({ net: p.key, m: minuteOf(`${p.level} ${p.key}`, now), cap });
      }
      if (!all || over(all, now)) all = { start: now, n: 0, extra: 0, done: false };
      if (nets.some((x) => x.m.n >= x.cap)) {
        // a network over its lines: counted into the summary of its widest level (the /48 or /24)
        const widest = nets[0].m;
        if (widest.extra++ === 0) {
          waiting.push({ net: nets[0].net, m: widest });
          nextDue = Math.min(nextDue, widest.start + WINDOW_MS);
          if (waiting.length > MAX_WAITING_SUMMARIES) {
            const oldest = waiting.shift()!;
            oldest.m.done = true;
            count(oldest.m.start, oldest.m.extra);
          }
        }
        arm();
        return;
      }
      if (all.n >= perMinute || !room()) {
        count(now, 1);
        arm();
        return;
      }
      for (const x of nets) x.m.n++;
      all.n++;
      void send(entry, now, 1).then(arm);
    },
    async flush() {
      await Promise.all(writeDue(o.clock.now(), false));
      arm();
    },
    close(c) {
      closing ??= shutdown(c?.waitMs === undefined ? defaultCloseWaitMs : closeWait(c.waitMs));
      return closing;
    },
    stats() {
      let counted = unwritten.n;
      for (const w of waiting) counted += w.m.extra;
      return { keys: keys.size, summaries: waiting.length, inFlight: inFlight + signedInFlight, counted };
    },
  };
}
