/**
 * What the broker's two routes share (spec §13.17 One request, The local model): reading a body and some of an answer within limits, and
 * the memory of refusals. Each route has a refusal log of its own, so that a flood on one hides nothing of the other's.
 *
 * `createRefusalLog`: **the journal** (spec §13.17 Audit and the journal) gets the first refusal per user and minute as a line, the rest as one
 * summary at the minute's end, at most 60 refusal lines a minute; `event` (the Gemini route's audit events) at most one a minute per user
 * plus an aggregate; **`lastErrorOf`** is the latest refusal that stops OpenCode, or a retried one after six in a row within 3 minutes, for 24 h.
 */
import type http from 'node:http';
import { cleanAiText, type AiRefusalCode } from '../../shared/halugraphAi';
import type { Clock } from '../contracts';
import { AI_MAX_TEXT, type AiLastError } from './protocol';

/** What is read of an upstream's non-2xx answer. */
export const ERROR_BODY_MAX = 64 * 1024;
export const MINUTE_MS = 60_000;
/** `readBody` copies smaller pieces into blocks of `BLOCK_BYTES`: a piece kept by itself costs far more than one byte. */
const SMALL_PIECE = 4096;
const BLOCK_BYTES = 64 * 1024;
const REFUSAL_LINES_PER_MINUTE = 60;
const LAST_ERROR_MS = 24 * 3_600_000;
const STREAK_MS = 3 * 60_000;
const STREAK_COUNT = 6;

/**
 * The broker's own `request` sentences (spec §13.17 One request, steps 3, 4, 5, 7). Like every refusal text they match
 * none of OpenCode's retry or overflow patterns (broker.test.ts checks them against the fixture's copy).
 */
export const AI_BROKER_TEXTS = Object.freeze({
  host: 'halugraph AI answers requests to 127.0.0.1 or localhost only.',
  origin: 'halugraph AI does not answer browsers.',
  queryKey: 'halugraph AI takes its key in the x-goog-api-key header only.',
  contentType: 'halugraph AI takes application/json only.',
  pieces: 'halugraph AI takes a request in larger pieces only.',
});
export const JSON_TYPE_RE = /^application\/json\s*(?:;\s*charset\s*=\s*"?utf-8"?\s*)?$/i;

/** Codes whose refusals are `ai-refused` audit events (spec §13.17 Audit and the journal). */
const EVENT_CODES: ReadonlySet<AiRefusalCode> = new Set<AiRefusalCode>(['key', 'request', 'route', 'model', 'too-big', 'not-allowed']);
/** Refusals that stop OpenCode at once (spec §13.17 Mapping Google's answers: `lastError`). */
const STOPPING_CODES: ReadonlySet<AiRefusalCode> = new Set<AiRefusalCode>(['budget-user', 'budget-total', 'budget-request', 'not-allowed', 'off', 'key', 'request', 'model', 'too-big', 'upstream-quota', 'upstream-refused', 'upstream-invalid']);
/** Refusals OpenCode retries: six in a row within 3 minutes stop it too. */
const RETRIED_CODES: ReadonlySet<AiRefusalCode> = new Set<AiRefusalCode>(['busy', 'upstream-rate', 'upstream-busy']);

export interface Answer {
  status: number;
  code: AiRefusalCode;
  message?: string;
  retryAfter?: number;
  close?: boolean;
  allow?: string;
}
export type BodyResult = { ok: true; raw: Buffer } | { ok: false; why: 'too-big' | 'slow' | 'aborted' | 'busy' };

/** Read a request body of at most `cap` bytes within `ms`. `take` sees the size of each piece first; false ends it as `busy`. */
export function readBody(req: http.IncomingMessage, length: number | null, cap: number, ms: number, take: (n: number) => boolean): Promise<BodyResult> {
  return new Promise<BodyResult>((resolve) => {
    // chunks as they arrive (`take` counts each into the global bytes in flight first: memory follows what was sent,
    // never what was promised), joined once at the end
    const parts: Buffer[] = [];
    let block: Buffer | null = null;
    let used = 0;
    const endBlock = () => {
      if (block) parts.push(block.subarray(0, used));
      block = null;
      used = 0;
    };
    let n = 0;
    let done = false;
    const finish = (r: BodyResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('close', onClose);
      if (!r.ok) req.pause();
      resolve(r);
    };
    const onData = (c: Buffer) => {
      if (n + c.length > cap || (length !== null && n + c.length > length)) return finish({ ok: false, why: 'too-big' });
      if (!take(c.length)) return finish({ ok: false, why: 'busy' });
      n += c.length;
      if (c.length >= SMALL_PIECE) {
        endBlock();
        parts.push(c);
        return;
      }
      if (used + c.length > BLOCK_BYTES) endBlock();
      block ??= Buffer.allocUnsafeSlow(BLOCK_BYTES);
      used += c.copy(block, used);
    };
    const onEnd = () => {
      endBlock();
      finish({ ok: true, raw: Buffer.concat(parts, n) });
    };
    const onClose = () => finish({ ok: false, why: 'aborted' });
    const timer = setTimeout(() => finish({ ok: false, why: 'slow' }), Math.max(0, ms));
    timer.unref?.();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', onClose);
  });
}

/** Read at most `max` bytes of an answer (the rest is dropped), within `ms` between chunks. */
export function readSome(res: http.IncomingMessage, max: number, ms: number): Promise<string> {
  return new Promise<string>((resolve) => {
    const parts: Buffer[] = [];
    let n = 0;
    let done = false;
    let timer: NodeJS.Timeout;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(Buffer.concat(parts).toString('utf8'));
      res.destroy();
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(finish, ms);
      timer.unref?.();
    };
    arm();
    res.on('data', (c: Buffer) => {
      arm();
      const take = Math.min(c.length, max - n);
      if (take > 0) parts.push(c.subarray(0, take));
      n += take;
      if (n >= max) finish();
    });
    res.on('end', finish);
    res.on('close', finish);
  });
}

interface Win {
  minute: number;
  login: string;
  seq: number;
  logged: boolean;
  more: Map<string, number>;
  evFirst: boolean;
  evMore: Map<string, number>;
}

export interface RefusalLog {
  /** A refusal was answered with `text`. */
  record(who: { userId: number; login: string; seq: number }, a: Answer, text: string): void;
  /** Close the minutes that ended before `now`. */
  flush(now: number): void;
  /** An answer went well: the retried refusals in a row end. */
  succeeded(userId: number): void;
  lastErrorOf(userId: number): AiLastError | null;
}

export function createRefusalLog(o: { clock: Clock; log: (line: string) => void; /** Before "refused" in a line. */ route?: 'local'; event?: (userId: number, reason: string) => void }): RefusalLog {
  const { clock, log } = o;
  const route = o.route ? `${o.route} ` : '';
  const iso = (ms: number) => new Date(ms).toISOString();
  const wins = new Map<number, Win>();
  let lineMinute = -1;
  let lines = 0;
  let leftOut = 0;

  /** One more refusal line this minute, or false (counted, summarized at the minute's end). */
  const lineAllowed = (): boolean => {
    if (lines >= REFUSAL_LINES_PER_MINUTE) {
      leftOut++;
      return false;
    }
    lines++;
    return true;
  };
  const counts = (m: Map<string, number>) => [...m].map(([c, k]) => `${c}×${k}`).join(', ');
  const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);

  /** Close the minutes that ended: the summaries, the left-out count, the aggregated events. */
  function flush(now: number): void {
    const minute = Math.floor(now / MINUTE_MS);
    if (minute !== lineMinute) {
      if (leftOut > 0) log(`ai: ${leftOut} ${route}refusal line(s) left out in the last minute (at most ${REFUSAL_LINES_PER_MINUTE} a minute)`);
      lineMinute = minute;
      lines = 0;
      leftOut = 0;
    }
    for (const [userId, w] of wins) {
      if (w.minute >= minute) continue;
      wins.delete(userId);
      if (w.more.size && lineAllowed()) log(`ai: ${w.login} #${w.seq} ${route}refused ${sum(w.more)} more in the last minute (${counts(w.more)})`);
      if (w.evMore.size) o.event?.(userId, `aggregated: ${sum(w.evMore)} refusal(s) in the minute from ${iso(w.minute * MINUTE_MS)} (${counts(w.evMore)})`);
    }
  }

  const lastErrors = new Map<number, { code: AiRefusalCode; text: string; at: number }>();
  const streaks = new Map<number, { count: number; first: number }>();

  function record(ctx: { userId: number; login: string; seq: number }, a: Answer, text: string): void {
    const now = clock.now();
    flush(now);
    let w = wins.get(ctx.userId);
    if (!w) wins.set(ctx.userId, (w = { minute: Math.floor(now / MINUTE_MS), login: ctx.login, seq: ctx.seq, logged: false, more: new Map(), evFirst: false, evMore: new Map() }));
    if (!w.logged && lineAllowed()) {
      w.logged = true;
      log(`ai: ${ctx.login} #${ctx.seq} ${route}refused ${a.code} (${a.status})`);
    } else {
      w.logged = true;
      w.more.set(a.code, (w.more.get(a.code) ?? 0) + 1);
    }
    if (EVENT_CODES.has(a.code)) {
      if (!w.evFirst) {
        w.evFirst = true;
        o.event?.(ctx.userId, a.code);
      } else w.evMore.set(a.code, (w.evMore.get(a.code) ?? 0) + 1);
    }
    if (STOPPING_CODES.has(a.code)) {
      lastErrors.set(ctx.userId, { code: a.code, text: text.slice(0, AI_MAX_TEXT), at: now });
      streaks.delete(ctx.userId);
    } else if (RETRIED_CODES.has(a.code)) {
      let s = streaks.get(ctx.userId);
      if (!s || now - s.first > STREAK_MS) streaks.set(ctx.userId, (s = { count: 0, first: now }));
      s.count++;
      if (s.count >= STREAK_COUNT) lastErrors.set(ctx.userId, { code: a.code, text: text.slice(0, AI_MAX_TEXT), at: now });
    }
  }

  return {
    record,
    flush,
    succeeded: (userId) => void streaks.delete(userId),
    lastErrorOf(userId) {
      const e = lastErrors.get(userId);
      return e && clock.now() - e.at <= LAST_ERROR_MS ? { code: e.code, text: e.text, at: iso(e.at) } : null;
    },
  };
}
