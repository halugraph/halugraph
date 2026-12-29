/**
 * `login-started` audit lines, bounded per network and in all (spec §13.10, rounds 4 and 6), and the `login-refused`
 * lines of strangers' callbacks, bounded the same way (round 6). A login start writes and syncs a line, and a network
 * with many addresses (one IPv6 /48 holds 65 536 /64s) — or a client with many networks — could otherwise grow the
 * 12-month audit log by ~100 MB an hour, bury the real events, and fill the audit log's queue (2000 lines,
 * `AUDIT_MAX_QUEUED`) so that every write that must refuse its action fails. `aggregateLoginStarts(audit)` wraps the
 * gateway's audit log:
 *
 * * **Per network**: the first `LOGIN_STARTS_PER_MINUTE` (5) start lines of a network in a minute are written one
 *   line each, with the client's IP and request id. The network is the widest level of `ipHierarchy`: an IPv6 /48, an
 *   IPv4 /24, else the key itself (`unknown`). Further starts of that minute are counted, and the minute ends in **one
 *   summary line**: `login-started`, `ip` = the network, reason `aggregated: <n> more login start(s) from <network>
 *   in the minute from <iso time>`.
 * * **In all** (round 6): at most `LOGIN_START_LINES_PER_MINUTE` (60) start lines a minute (summaries aside). Past
 *   that a start is counted into **the global line**: `login-started`, no `ip`, reason `aggregated: <n> more login
 *   start(s) since <iso time>`, written once its minute is over. A network reaches its 5 only with lines written, so
 *   at most 60 / 5 networks a minute end in a summary — many networks never buy one summary each.
 * * **The backlog** (round 6): while the audit log has more than `maxBacklog` (64) lines waiting (`auditBacklog`), a
 *   start is counted instead of written, and a summary that finds no room — or whose write fails — is counted into
 *   the global line; the queue's room is kept for the lines that must be written.
 * * **A broken log still refuses** (spec §13.10 "a failed audit write refuses a login start"): a start whose own line
 *   cannot be written is refused, and while the last write failed, every start is written (and its failure throws)
 *   instead of counted. A busy log (`AuditBusyError`: the queue is full) refuses that one start but is no failure of
 *   the log: it never turns the counting off (round 6), so a flood cannot keep the queue full through it.
 * * **Strangers' callbacks** (round 6): a `login-refused` line without an actor — a callback that failed the state
 *   check (`cloud-login-state: …`) or that GitHub refused or could not answer (`github: …`) — is best effort: the
 *   callback's answer never waits for it. Each kind goes through its own `createRefusalAudit` (`../gateway/refusalAudit.ts`,
 *   `perClient: false`): at most 3 lines a minute per IPv6 /56, 5 per /48 and 5 per IPv4 /24, 60 a minute in all, 16
 *   in flight, none queued while the log has more than 64 waiting; the rest are counted into summary lines whose
 *   reason keeps the kind (`cloud-login-state: aggregated: <n> more callback(s) from <network> in the minute from
 *   <time>`, `github: aggregated: <n> more callback(s) since <time>`). A refusal with an actor (a known GitHub id) is
 *   written as it is: it is rate limited per id (routes.ts).
 * * **Strangers' password sign-ins** (`auth: password`): the `login-refused` lines without an actor of
 *   `POST /_/auth/password` — a wrong login or password (`cloud-password-wrong: …`), a login locked by its failures
 *   (`cloud-rate-limited: …`), an invalid ACL (`cloud-acl-invalid: …`), an accounts file that cannot be used
 *   (`cloud-accounts-unavailable: …`), `PASSWORD_REFUSAL_KINDS` — are bounded the
 *   same way, each kind on its own, summaries counting `sign-in attempt(s)`. The route never waits for them, so every
 *   failure answers after the same work whether or not the login exists.
 * * **Strangers' sign-ups** *(spec §13.3 Sign-up with a CD-Key)*: the `signup-refused` lines whose reason needs no unused CD-Key
 *   (`SIGNUP_REFUSAL_KINDS`) are bounded the same way, summaries counting `sign-up attempt(s)`. A refusal after a valid key
 *   is written as it is: a key allows 20 attempts an hour (rateLimit.ts).
 * * Summaries are written by the next start of anyone after the minute, by a timer (one at a time, not one per
 *   start), by `flush()` and at `close()` (the gateway's shutdown; the callbacks' limiters first wait for their lines
 *   in flight, ≤ 2 s). After `close()` every line is written as it comes.
 * * Bounded: at most `maxNetworks` (10 000) networks are counted at once — past that the oldest is summed up early.
 *   Counting a start is O(1) and synchronous.
 *
 * Every other event, `read`, `verify`, `pending` (the audit log's backlog, `auditBacklog`) and `idle` (`auditIdle`)
 * pass through unchanged.
 */
import type { AuditLog, Clock } from '../contracts';
import { createRefusalAudit, type RefusalAudit, type RefusalAuditOptions } from '../gateway/refusalAudit';
import { auditBacklog, auditIdle } from './audit';
import { ipHierarchy } from './rateLimit';

export const LOGIN_STARTS_PER_MINUTE = 5;
/** Login-started lines a minute in all (summaries aside); the rest are counted into one line. */
export const LOGIN_START_LINES_PER_MINUTE = 60;
const WINDOW_MS = 60_000;
const MAX_NETWORKS = 10_000;
const MAX_BACKLOG = 64;

export interface LoginStartAuditOptions {
  clock: Clock;
  /** The journal (a failed summary write goes there). */
  log: (line: string) => void;
  perMinute?: number;
  /** Login-started lines a minute in all (default `LOGIN_START_LINES_PER_MINUTE`). */
  linesPerMinute?: number;
  /** Lines the audit log may have waiting before a start is counted instead of written (default 64). */
  maxBacklog?: number;
  maxNetworks?: number;
  /** One-shot timer → cancel (default: an unref'd setTimeout). */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** Options for the limiters of strangers' `login-refused` lines (tests). */
  callbacks?: Partial<RefusalAuditOptions>;
}

export type AggregatingAuditLog = AuditLog & {
  /** Write the summaries of the minutes that are over. */
  flush(): Promise<void>;
  /**
   * Write every summary now and stop the timers (the callbacks' limiters first wait for their lines in flight, at
   * most `waitMs`, ≤ 2 s); later lines are written one each.
   */
  close(o?: { waitMs?: number }): Promise<void>;
  /** Networks counted right now (tests). */
  networks(): number;
  /** Lines the wrapped audit log has waiting to be written (`auditBacklog`). */
  pending(): number;
  /** Settles when the wrapped audit log has nothing waiting or being written (`auditIdle`). */
  idle(): Promise<void>;
};

interface Window {
  start: number;
  /** Lines written. */
  n: number;
  /** Starts counted into this network's summary. */
  extra: number;
}

const realSchedule = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  t.unref();
  return () => clearTimeout(t);
};

const iso = (ms: number) => new Date(ms).toISOString();
/** The audit log's queue is full (audit.ts): that write is refused, but the log is not broken. */
const isBusy = (e: unknown) => (e as Error | undefined)?.name === 'AuditBusyError';

/** The prefixes of the `login-refused` reasons of strangers' callbacks, each with its own limiter (and summaries). */
export const CALLBACK_KINDS = ['cloud-login-state: ', 'github: '] as const;
/** The same for the password sign-in's refusals without an actor (auth: password). */
export const PASSWORD_REFUSAL_KINDS = ['cloud-password-wrong: ', 'cloud-rate-limited: ', 'cloud-acl-invalid: ', 'cloud-accounts-unavailable: '] as const;
/** *(spec §13.3 Sign-up with a CD-Key)* The `signup-refused` reasons that need no unused CD-Key. */
export const SIGNUP_REFUSAL_KINDS = [
  'cloud-signup-closed: ',
  'cloud-cdkey-format: ',
  'cloud-cdkey-unknown: ',
  'cloud-cdkey-used: ',
  'cloud-cdkey-ended: ',
  'cloud-rate-limited: ',
  'cloud-accounts-unavailable: ',
] as const;
type StrangerEvent = 'login-refused' | 'signup-refused';
const STRANGER_KINDS: readonly { event: StrangerEvent; prefix: string; noun: string }[] = [
  ...CALLBACK_KINDS.map((prefix) => ({ event: 'login-refused' as const, prefix, noun: 'callback(s)' })),
  ...PASSWORD_REFUSAL_KINDS.map((prefix) => ({ event: 'login-refused' as const, prefix, noun: 'sign-in attempt(s)' })),
  ...SIGNUP_REFUSAL_KINDS.map((prefix) => ({ event: 'signup-refused' as const, prefix, noun: 'sign-up attempt(s)' })),
];
const kindKey = (event: string, prefix: string) => `${event} ${prefix}`;

export function aggregateLoginStarts(audit: AuditLog, o: LoginStartAuditOptions): AggregatingAuditLog {
  const perMinute = o.perMinute ?? LOGIN_STARTS_PER_MINUTE;
  const linesPerMinute = o.linesPerMinute ?? LOGIN_START_LINES_PER_MINUTE;
  const maxBacklog = o.maxBacklog ?? MAX_BACKLOG;
  const maxNetworks = o.maxNetworks ?? MAX_NETWORKS;
  const schedule = o.schedule ?? realSchedule;
  /** By network, in the order their minutes started (the first is the oldest). */
  const windows = new Map<string, Window>();
  /** This minute's start lines, of every network. */
  let all = { start: Number.NEGATIVE_INFINITY, n: 0 };
  /** The global line's count, and the start of its oldest start. */
  let unwritten = { n: 0, since: 0 };
  let healthy = true;
  let closed = false;
  let cancelTimer: (() => void) | null = null;
  const callbacks = new Map<string, RefusalAudit>(
    STRANGER_KINDS.map(({ event, prefix, noun }) => [
      kindKey(event, prefix),
      createRefusalAudit(audit, {
        clock: o.clock,
        log: o.log,
        ...(o.schedule ? { schedule: o.schedule } : {}),
        ...o.callbacks,
        event,
        noun,
        reasonPrefix: prefix,
        perClient: false,
      }),
    ]),
  );

  const room = () => auditBacklog(audit) <= maxBacklog;

  function countGlobal(at: number, n: number): void {
    if (n <= 0) return;
    unwritten.since = unwritten.n === 0 ? at : Math.min(unwritten.since, at);
    unwritten.n += n;
  }

  /** A network's summary; no room (unless `force`) or a failed write → counted into the global line. */
  async function summary(net: string, w: Window, force: boolean): Promise<void> {
    if (w.extra === 0) return;
    if (!force && !room()) return countGlobal(w.start, w.extra);
    try {
      await audit.write({
        event: 'login-started',
        actor: null,
        ip: net,
        result: 'ok',
        reason: `aggregated: ${w.extra} more login start(s) from ${net} in the minute from ${iso(w.start)}`,
      });
      healthy = true;
    } catch (e) {
      if (!isBusy(e)) healthy = false;
      countGlobal(w.start, w.extra);
      o.log(`auth: the summary of ${w.extra} login start(s) from ${net} could not be audited (counted into the next summary): ${(e as Error).message}`);
    }
  }

  /** The global line, once its minute is over (at once with `force`); no room → it waits, unless `force`. */
  async function globalLine(force: boolean): Promise<void> {
    if (unwritten.n === 0 || (!force && (o.clock.now() - unwritten.since < WINDOW_MS || !room()))) return;
    const { n, since } = unwritten;
    unwritten = { n: 0, since: 0 };
    try {
      await audit.write({ event: 'login-started', actor: null, result: 'ok', reason: `aggregated: ${n} more login start(s) since ${iso(since)}` });
      healthy = true;
    } catch (e) {
      if (!isBusy(e)) healthy = false;
      if (force) o.log(`auth: ${n} login start(s) since ${iso(since)} could not be audited: ${(e as Error).message}`);
      else {
        countGlobal(since, n);
        o.log(`auth: the summary of ${n} login start(s) could not be audited (counted into the next one): ${(e as Error).message}`);
      }
    }
  }

  /** Take the windows that are over (all of them with `all`) out of the map, in order. */
  function takeDue(everything: boolean): [string, Window][] {
    const now = o.clock.now();
    const due: [string, Window][] = [];
    for (const [net, w] of windows) {
      if (!everything && now - w.start < WINDOW_MS) break;
      windows.delete(net);
      due.push([net, w]);
    }
    return due;
  }

  async function writeAll(due: [string, Window][], force = false): Promise<void> {
    for (const [net, w] of due) await summary(net, w, force);
    await globalLine(force);
  }

  function arm(): void {
    if (cancelTimer || closed) return;
    let next = unwritten.n > 0 ? unwritten.since + WINDOW_MS : Number.POSITIVE_INFINITY;
    for (const w of windows.values())
      if (w.extra > 0) {
        next = Math.min(next, w.start + WINDOW_MS);
        break;
      }
    if (next === Number.POSITIVE_INFINITY) return;
    cancelTimer = schedule(() => {
      cancelTimer = null;
      void writeAll(takeDue(false)).then(arm);
    }, Math.max(1000, next - o.clock.now()));
  }

  async function started(entry: Parameters<AuditLog['write']>[0]): Promise<void> {
    const due = takeDue(false);
    const now = o.clock.now();
    const net = ipHierarchy(typeof entry.ip === 'string' ? entry.ip : 'unknown')[0].key;
    let w = windows.get(net);
    if (w && now - w.start >= WINDOW_MS) {
      // a clock that went backwards kept it in place: over anyway
      windows.delete(net);
      due.push([net, w]);
      w = undefined;
    }
    if (now - all.start >= WINDOW_MS) all = { start: now, n: 0 };
    // closed, or the last write failed: written, so a failure refuses the start
    const force = closed || !healthy;
    let counted = false;
    if (!force && w && w.n >= perMinute) {
      w.extra++;
      counted = true;
    } else if (!force && (all.n >= linesPerMinute || !room())) {
      countGlobal(now, 1);
      counted = true;
    } else {
      if (!w) {
        w = { start: now, n: 0, extra: 0 };
        windows.set(net, w);
        while (windows.size > maxNetworks) {
          const [oldNet, oldW] = windows.entries().next().value as [string, Window];
          windows.delete(oldNet);
          due.push([oldNet, oldW]);
        }
      }
      w.n++;
      all.n++;
    }
    if (counted) arm();
    if (due.length > 0 || (unwritten.n > 0 && now - unwritten.since >= WINDOW_MS)) await writeAll(due);
    if (counted) return;
    try {
      await audit.write(entry);
      healthy = true;
    } catch (e) {
      if (!isBusy(e)) healthy = false;
      throw e;
    }
  }

  return {
    write(entry) {
      if ((entry.event === 'login-refused' || entry.event === 'signup-refused') && entry.actor === null && !closed) {
        const reason = entry.reason ?? '';
        const kind = STRANGER_KINDS.find((k) => k.event === entry.event && reason.startsWith(k.prefix));
        if (kind) {
          callbacks.get(kindKey(kind.event, kind.prefix))!.refused({
            session: null,
            ip: typeof entry.ip === 'string' ? entry.ip : 'unknown',
            requestId: entry.requestId,
            target: entry.target,
            reason,
            result: entry.result === 'failed' ? 'failed' : 'refused',
          });
          return Promise.resolve();
        }
      }
      if (entry.event !== 'login-started' || entry.reason !== undefined) return audit.write(entry);
      return started(entry);
    },
    read: (before, limit) => audit.read(before, limit),
    verify: () => audit.verify(),
    pending: () => auditBacklog(audit),
    idle: () => auditIdle(audit),
    async flush() {
      await Promise.all([writeAll(takeDue(false)), ...[...callbacks.values()].map((c) => c.flush())]);
      arm();
    },
    async close(c) {
      closed = true;
      cancelTimer?.();
      cancelTimer = null;
      await Promise.all([writeAll(takeDue(true), true), ...[...callbacks.values()].map((l) => l.close(c))]);
    },
    networks: () => windows.size,
  };
}
