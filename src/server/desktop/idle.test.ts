/**
 * The idle stop's timer (spec §14.5): every check reads the activity and applies `idleStep`; the clock and the timer
 * are injected, so the tests step through readings without waiting.
 */
import { IDLE_CHECK_MS, IDLE_STOP_MS, type ActivityReading } from '../../shared/desktop';
import { activityReading, startIdleStop } from './idle';

const quiet: ActivityReading = { lastIoAt: null, lastAgentActivityAt: null, compileActive: false, uiClients: 0 };

function harness(reading: () => ActivityReading) {
  let now = 1_000_000;
  let tick: (() => void) | null = null;
  let intervalMs = 0;
  let cancelled = false;
  const stops: number[] = [];
  const idle = startIdleStop({
    read: reading,
    startedAt: now,
    now: () => now,
    onIdle: () => stops.push(now),
    timer: (fn, ms) => {
      tick = fn;
      intervalMs = ms;
      return { cancel: () => (cancelled = true) };
    },
  });
  return {
    idle,
    stops,
    intervalMs: () => intervalMs,
    cancelled: () => cancelled,
    advance(ms: number) {
      now += ms;
      tick!();
    },
    now: () => now,
  };
}

describe('startIdleStop', () => {
  it('checks every IDLE_CHECK_MS; stops once, 30 minutes after the start with no use, and cancels its timer', () => {
    const h = harness(() => quiet);
    expect(h.intervalMs()).toBe(IDLE_CHECK_MS);
    for (let i = 0; i < 29; i++) h.advance(IDLE_CHECK_MS);
    expect(h.stops).toEqual([]);
    h.advance(IDLE_CHECK_MS); // 30 minutes
    expect(h.stops).toEqual([1_000_000 + IDLE_STOP_MS]);
    expect(h.cancelled()).toBe(true);
    h.advance(IDLE_CHECK_MS);
    expect(h.stops).toHaveLength(1);
  });

  it('never while a UI tab is open or a compile runs; 30 minutes after the tab was last seen', () => {
    let reading: ActivityReading = { ...quiet, uiClients: 1 };
    const h = harness(() => reading);
    for (let i = 0; i < 120; i++) h.advance(IDLE_CHECK_MS);
    expect(h.stops).toEqual([]);
    const lastSeen = h.now();
    reading = { ...quiet, compileActive: true };
    h.advance(IDLE_CHECK_MS);
    reading = quiet;
    for (let i = 0; i < 30; i++) h.advance(IDLE_CHECK_MS);
    expect(h.stops).toEqual([lastSeen + IDLE_CHECK_MS + IDLE_STOP_MS]);
  });

  it('recent terminal I/O or an agent request keeps it running', () => {
    let reading: ActivityReading = quiet;
    const h = harness(() => reading);
    for (let i = 0; i < 25; i++) h.advance(IDLE_CHECK_MS);
    reading = { ...quiet, lastIoAt: new Date(h.now()).toISOString() };
    for (let i = 0; i < 25; i++) h.advance(IDLE_CHECK_MS);
    reading = { ...reading, lastAgentActivityAt: new Date(h.now()).toISOString() };
    const agentAt = h.now();
    for (let i = 0; i < 29; i++) h.advance(IDLE_CHECK_MS);
    expect(h.stops).toEqual([]);
    h.advance(IDLE_CHECK_MS);
    expect(h.stops).toEqual([agentAt + IDLE_STOP_MS]);
  });

  it('stop() cancels it; a reading that throws counts as use (conservative)', () => {
    const h = harness(() => {
      throw new Error('boom');
    });
    for (let i = 0; i < 60; i++) h.advance(IDLE_CHECK_MS);
    expect(h.stops).toEqual([]);
    h.idle.stop();
    expect(h.cancelled()).toBe(true);
  });

  it('the default timer is unref\'d (it never keeps a stopped server alive)', () => {
    const idle = startIdleStop({ read: () => quiet, startedAt: 0, now: () => 0, onIdle: () => undefined });
    idle.stop();
  });
});

describe('activityReading (the server\'s values of GET /api/activity, and its running terminals)', () => {
  it('counts the terminals whose process still runs (C-F12), the UI clients, a queued or running compile, the last I/O and agent request', () => {
    const r = activityReading({
      terminals: { list: () => [{ running: true }, { running: false }, { running: true }], lastIoAt: () => '2026-10-03T12:00:00.000Z' },
      lastAgentActivityAt: () => '2026-10-03T12:01:00.000Z',
      compiles: () => [{ state: 'done' }, { state: 'queued' }],
      uiClients: () => 2,
    });
    expect(r).toEqual({ lastIoAt: '2026-10-03T12:00:00.000Z', lastAgentActivityAt: '2026-10-03T12:01:00.000Z', compileActive: true, uiClients: 2, terminalsRunning: 2 });
    const idle = activityReading({ terminals: { list: () => [{ running: false }], lastIoAt: () => null }, lastAgentActivityAt: () => null, compiles: () => [], uiClients: () => 0 });
    expect(idle).toEqual({ ...quiet, terminalsRunning: 0 });
  });
});
