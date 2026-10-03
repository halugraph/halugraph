/**
 * The idle stop of a server started from the desktop (spec §14.5; installers): every `IDLE_CHECK_MS` it reads the
 * server's own activity — the values of `GET /api/activity` and its running terminals (`activityReading`) — and
 * applies `idleStep` (`src/shared/desktop.ts`); once
 * the last use is `IDLE_STOP_MS` (30 minutes) before a reading, `onIdle` runs once (the server logs `idleStop` and
 * shuts down as `POST /api/shutdown` does). The clock and the timer are injected (tests step through readings). A
 * reading that fails counts as use. Servers started from a terminal never get one.
 */
import { IDLE_CHECK_MS, idleStep, type ActivityReading } from '../../shared/desktop';

/** Where a server's activity comes from (`activityReading`). */
export interface ActivitySources {
  terminals: { list(): readonly { running: boolean }[]; lastIoAt(): string | null };
  lastAgentActivityAt(): string | null;
  compiles(): readonly { state: string }[];
  uiClients(): number;
}

/**
 * The server's activity now: the values of `GET /api/activity` (the last terminal I/O, the last agent request, a
 * compile queued or running, the open UI WebSockets) and the terminals whose process still runs (C-F12).
 */
export function activityReading(src: ActivitySources): ActivityReading {
  return {
    lastIoAt: src.terminals.lastIoAt(),
    lastAgentActivityAt: src.lastAgentActivityAt(),
    compileActive: src.compiles().some((r) => r.state === 'queued' || r.state === 'running'),
    uiClients: src.uiClients(),
    terminalsRunning: src.terminals.list().filter((t) => t.running).length,
  };
}

export interface IdleStopOptions {
  /** The server's activity now. */
  read(): ActivityReading;
  /** When the server started (ms since the epoch): the first "last use". */
  startedAt: number;
  now(): number;
  /** Runs once, when the server has been idle long enough. */
  onIdle(): void;
  /** Runs `fn` every `ms` (default: an unref'd `setInterval`). */
  timer?: (fn: () => void, ms: number) => { cancel(): void };
  /** Default `IDLE_CHECK_MS`. */
  checkMs?: number;
}

export interface IdleStop {
  /** No more checks. */
  stop(): void;
  /** The last use so far (ms since the epoch). */
  lastUseAt(): number;
}

function defaultTimer(fn: () => void, ms: number): { cancel(): void } {
  const t = setInterval(fn, ms);
  t.unref();
  return { cancel: () => clearInterval(t) };
}

export function startIdleStop(opts: IdleStopOptions): IdleStop {
  let lastUse = opts.startedAt;
  let stopped = false;
  let handle: { cancel(): void } | null = null;
  const stop = (): void => {
    stopped = true;
    handle?.cancel();
  };
  handle = (opts.timer ?? defaultTimer)(() => {
    if (stopped) return;
    const now = opts.now();
    let reading: ActivityReading;
    try {
      reading = opts.read();
    } catch {
      lastUse = Math.max(lastUse, now);
      return;
    }
    const step = idleStep(lastUse, reading, now);
    lastUse = step.lastUseAt;
    if (step.stop) {
      stop();
      opts.onIdle();
    }
  }, opts.checkMs ?? IDLE_CHECK_MS);
  return { stop, lastUseAt: () => lastUse };
}
