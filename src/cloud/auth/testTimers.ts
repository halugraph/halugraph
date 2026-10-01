/**
 * Test-only: a fake clock plus a manual interval scheduler. `advance(ms)` moves the clock and runs every interval
 * that came due, in time order, awaiting each callback (they do real file I/O), so "within 15 s" is a statement
 * about the fake clock, never about the machine's speed. Never imported by library code.
 */
import type { Clock } from '../contracts';
import type { IntervalHandle, Timers } from './timers';

interface Entry {
  fn: () => void | Promise<void>;
  ms: number;
  next: number;
  active: boolean;
}

export interface ManualTimers extends Timers {
  clock: Clock & { set(ms: number): void };
  /** Move the clock by `ms`, running due intervals (awaited) in order. */
  advance(ms: number): Promise<void>;
  /** Number of active intervals. */
  active(): number;
}

export function manualTimers(start = Date.UTC(2026, 9, 1, 12, 0, 0)): ManualTimers {
  let now = start;
  const entries: Entry[] = [];
  const clock = {
    now: () => now,
    set: (ms: number) => {
      now = ms;
    },
  };
  return {
    clock,
    setInterval(fn, ms) {
      const e: Entry = { fn, ms, next: now + ms, active: true };
      entries.push(e);
      return e as unknown as IntervalHandle;
    },
    clearInterval(handle) {
      (handle as unknown as Entry).active = false;
    },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = entries.filter((e) => e.active && e.next <= target).sort((a, b) => a.next - b.next)[0];
        if (!due) break;
        now = Math.max(now, due.next);
        due.next += due.ms;
        await due.fn();
      }
      now = target;
    },
    active: () => entries.filter((e) => e.active).length,
  };
}

/** A clock that only moves when told to. */
export function fakeClock(start = Date.UTC(2026, 9, 1, 12, 0, 0)): Clock & { advance(ms: number): void; set(ms: number): void } {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
    set: (ms) => {
      now = ms;
    },
  };
}
