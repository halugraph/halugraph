/**
 * halugraph AI's usage store (spec §13.17 Metering; §13.1's outbox, the events of §13.17 Audit and the journal): atomic
 * reservations, durable writes, settling, restarts, damage, the UTC roll, retention, used-up marks, write failures, the
 * event outbox and closing. Real files in a temp folder, a manual clock, an injected writer where a test needs to hold
 * or fail a write. Cloud mode is Linux-only (spec §13): file modes and the broker's state folder are POSIX.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { formatUsd, type AiTokens } from '../../shared/halugraphAi';
import { writeFileAtomic } from '../auth/files';
import { manualClock, type ManualClock } from '../testing/serviceFakes';
import { AI_MAX_ACK, parseControlRequest, type AiEvent } from './protocol';
import { AI_USAGE_CLOSE_MS, AI_USAGE_KEEP_DAYS, AI_USAGE_SCHEMA, openAiUsage, type AiReservation, type AiUsageStore } from './usage';

const WIN = process.platform === 'win32';
const DAY_MS = 86_400_000;
const T0 = Date.parse('2026-10-11T12:00:00.000Z');
const DAY = '2026-10-11';
const NEXT = '2026-10-12';
const USD = 1_000_000;
const MIN = 123_072; // minReserveMicroUsd at 2026's prices with 32 000 output tokens
const TOKENS: AiTokens = { prompt: 100_000, cached: 40_000, candidates: 1_500, thoughts: 500, toolPrompt: 0, audioPrompt: 0, audioCached: 0 };

type WriteFn = (file: string, data: string) => Promise<void>;
const realWrite: WriteFn = (file, data) => writeFileAtomic(file, data, { mode: 0o600 });

let tmp: string;
const stores: AiUsageStore[] = [];
beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ai usage ü-'));
});
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close().catch(() => undefined);
  await fsp.rm(tmp, { recursive: true, force: true });
});

interface Opened {
  store: AiUsageStore;
  dir: string;
  clock: ManualClock;
  logs: string[];
}
async function open(o: { dir?: string; clock?: ManualClock; total?: number; writeFile?: WriteFn; keepDays?: number; closeMs?: number; logs?: string[] } = {}): Promise<Opened> {
  const dir = o.dir ?? path.join(tmp, 'state');
  const clock = o.clock ?? manualClock(T0);
  const logs = o.logs ?? [];
  const total = o.total ?? 15 * USD;
  const store = await openAiUsage({ dir, clock, log: (l) => logs.push(l), totalBudget: () => total, keepDays: o.keepDays, tickMs: 0, closeMs: o.closeMs, writeFile: o.writeFile });
  stores.push(store);
  return { store, dir, clock, logs };
}
const fileOf = (dir: string, day: string) => path.join(dir, `usage-${day}.json`);
const readDay = (dir: string, day: string) => JSON.parse(fs.readFileSync(fileOf(dir, day), 'utf8')) as Record<string, any>;
function reserve(store: AiUsageStore, userId: number, micro: number, o: { user?: number; total?: number; min?: number; input?: number } = {}): AiReservation {
  const r = store.tryReserve(userId, micro, o.input ?? 1000, o.user ?? 5 * USD, o.total ?? 15 * USD, o.min ?? MIN);
  if (!r.ok) throw new Error(`refused: ${r.code}`);
  return r.reservation;
}
const events = (store: AiUsageStore, type?: AiEvent['type']) => store.drainEvents(0).filter((e) => type === undefined || e.type === type);
const fsError = (code: string) => Object.assign(new Error(`${code}: fake`), { code });

/** A writer that can hold writes at a gate and records every call. */
function gatedWriter() {
  const calls: { file: string; data: string }[] = [];
  const gates: (() => void)[] = [];
  const state = { hold: false, fail: null as null | ((file: string) => Error | null) };
  const writeFile: WriteFn = async (file, data) => {
    calls.push({ file, data });
    if (state.hold) await new Promise<void>((r) => gates.push(r));
    const e = state.fail?.(file);
    if (e) throw e;
    await realWrite(file, data);
  };
  return { calls, writeFile, state, gates, dayCalls: (day: string) => calls.filter((c) => path.basename(c.file) === `usage-${day}.json`) };
}

describe.skipIf(WIN)('tryReserve is one synchronous step (spec §13.17 The bound and admission) — cloud mode is Linux-only (spec §13)', () => {
  it('16 calls in one tick with room for exactly 2 (the user): exactly 2 are reserved, the rest are busy', async () => {
    const { store } = await open();
    const results = Array.from({ length: 16 }, () => store.tryReserve(7, 1 * USD, 1000, 2 * USD, 15 * USD, MIN));
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? '' : r.code))).toEqual(new Array(14).fill('busy'));
    expect(store.userToday(7)).toEqual({ usedMicroUsd: 0, reservedMicroUsd: 2 * USD, requests: 0 });
    expect(store.totalToday()).toMatchObject({ usedMicroUsd: 0, reservedMicroUsd: 2 * USD, requests: 0 });
  });

  it('room for exactly 2 in the total, 16 users: exactly 2 reserved', async () => {
    const { store } = await open();
    const results = Array.from({ length: 16 }, (_, k) => store.tryReserve(100 + k, 5 * USD, 1000, 50 * USD, 10 * USD, MIN));
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(new Set(results.filter((r) => !r.ok).map((r) => (r.ok ? '' : r.code)))).toEqual(new Set(['busy']));
  });

  it('the admission codes: budget-user, budget-request, busy; the user before the total; refusals before busy', async () => {
    const { store } = await open();
    // settled $4.00 of $5.00
    store.settle(reserve(store, 7, 4 * USD), 4 * USD, null);
    // fits: $0.50
    const half = store.tryReserve(7, 500_000, 1000, 5 * USD, 15 * USD, MIN);
    expect(half.ok).toBe(true);
    // $1.10 > $1.00 left: this request does not fit at all
    expect(store.tryReserve(7, 1_100_000, 1000, 5 * USD, 15 * USD, MIN)).toEqual({ ok: false, code: 'budget-request', of: 'user' });
    // $0.60 fits the settled budget but not with the $0.50 in flight
    expect(store.tryReserve(7, 600_000, 1000, 5 * USD, 15 * USD, MIN)).toEqual({ ok: false, code: 'busy' });
    // settled up to $4.90: not even the smallest reservation fits
    store.settle(reserve(store, 7, 400_000), 900_000, null);
    if (half.ok) store.release(half.reservation);
    expect(store.userToday(7).usedMicroUsd).toBe(4_900_000);
    expect(store.tryReserve(7, 1, 1000, 5 * USD, 15 * USD, MIN)).toEqual({ ok: false, code: 'budget-user' });
    // the total: used up → budget-total, also for another user; the user's own refusal comes first
    expect(store.tryReserve(8, 1 * USD, 1000, 5 * USD, 4_950_000, MIN)).toEqual({ ok: false, code: 'budget-total' });
    expect(store.tryReserve(7, 1 * USD, 1000, 5 * USD, 4_950_000, MIN)).toEqual({ ok: false, code: 'budget-user' });
    // one request that does not fit what is left of the total: budget-request too, naming whose budget
    expect(store.tryReserve(8, 2 * USD, 1000, 5 * USD, 6 * USD, MIN)).toEqual({ ok: false, code: 'budget-request', of: 'total' });
  });

  it('the edges of admission: a request that reaches a budget exactly fits; one micro-USD more does not', async () => {
    const a = await open();
    // the user's smallest reservation: settled $5 − MIN, then exactly MIN fits ($5.00 = the budget)
    a.store.settle(reserve(a.store, 7, 1 * USD), 5 * USD - MIN, null);
    expect(a.store.tryReserve(7, MIN, 1000, 5 * USD, 15 * USD, MIN).ok).toBe(true);
    // the user's request: settled $1, then $4 with a $5 budget fits; $4.000001 does not
    a.store.settle(reserve(a.store, 8, 1 * USD), 1 * USD, null);
    expect(a.store.tryReserve(8, 4 * USD + 1, 1000, 5 * USD, 15 * USD, MIN)).toEqual({ ok: false, code: 'budget-request', of: 'user' });
    expect(a.store.tryReserve(8, 4 * USD, 1000, 5 * USD, 15 * USD, MIN).ok).toBe(true);
    // the total's request: settled $1 of a $15 total, then $14 fits; $14.000001 does not
    const b = await open({ dir: path.join(tmp, 'b') });
    b.store.settle(reserve(b.store, 9, 1 * USD, { user: 20 * USD }), 1 * USD, null);
    expect(b.store.tryReserve(10, 14 * USD + 1, 1000, 20 * USD, 15 * USD, MIN)).toEqual({ ok: false, code: 'budget-request', of: 'total' });
    expect(b.store.tryReserve(10, 14 * USD, 1000, 20 * USD, 15 * USD, MIN).ok).toBe(true);
    // the total's smallest reservation: settled $15 − MIN, then exactly MIN fits for another user
    const c = await open({ dir: path.join(tmp, 'c') });
    c.store.settle(reserve(c.store, 11, 1 * USD, { user: 20 * USD }), 15 * USD - MIN, null);
    expect(c.store.tryReserve(12, MIN, 1000, 5 * USD, 15 * USD, MIN).ok).toBe(true);
  });

  it('input it cannot read is refused busy, never admitted: a cost or budget that is NaN, infinite or negative (one log line)', async () => {
    const { store, logs } = await open();
    const cases: [number, number, number, number, number][] = [
      [Number.NaN, 1000, 5 * USD, 15 * USD, MIN],
      [Number.POSITIVE_INFINITY, 1000, 5 * USD, 15 * USD, MIN],
      [-1, 1000, 5 * USD, 15 * USD, MIN],
      [1 * USD, Number.NaN, 5 * USD, 15 * USD, MIN],
      [1 * USD, 1000, Number.NaN, 15 * USD, MIN],
      [1 * USD, 1000, Number.POSITIVE_INFINITY, 15 * USD, MIN],
      [1 * USD, 1000, 5.5, 15 * USD, MIN],
      [1 * USD, 1000, 5 * USD, Number.NaN, MIN],
      [1 * USD, 1000, 5 * USD, -15, MIN],
      [1 * USD, 1000, 5 * USD, 15 * USD, Number.NaN],
    ];
    for (const [cost, input, user, total, min] of cases) {
      expect(store.tryReserve(7, cost, input, user, total, min), String([cost, input, user, total, min])).toEqual({ ok: false, code: 'busy' });
    }
    expect(store.userToday(7)).toEqual({ usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0 });
    expect(store.totalToday().reservedMicroUsd).toBe(0);
    expect(logs.filter((l) => /cannot read/.test(l))).toHaveLength(1);
    // the store still works
    expect(store.tryReserve(7, 1 * USD, 1000, 5 * USD, 15 * USD, MIN).ok).toBe(true);
  });

  it('a definite refusal of the total wins over the user’s busy', async () => {
    const { store } = await open();
    reserve(store, 7, 3 * USD, { user: 5 * USD, total: 100 * USD });
    store.settle(reserve(store, 8, 9_900_000, { user: 10 * USD, total: 100 * USD }), 9_900_000, null);
    // user 7: $3 in flight, a $3 request would be busy for the user; the total is used up ($9.90 + min > $10)
    expect(store.tryReserve(7, 3 * USD, 1000, 5 * USD, 10 * USD, MIN)).toEqual({ ok: false, code: 'budget-total' });
  });

  it('a budget of 0 refuses everything; a cost of 0 fits while the minimum does', async () => {
    const { store } = await open();
    expect(store.tryReserve(7, 0, 0, 0, 15 * USD, MIN)).toEqual({ ok: false, code: 'budget-user' });
    expect(store.tryReserve(7, 0, 0, 5 * USD, 15 * USD, MIN).ok).toBe(true);
  });
});

describe.skipIf(WIN)('durable (spec §13.17 Metering) — cloud mode is Linux-only (spec §13)', () => {
  it('resolves only after a write that holds the reservation; the file then holds it', async () => {
    const w = gatedWriter();
    const { store, dir } = await open({ writeFile: w.writeFile });
    const before = w.dayCalls(DAY).length;
    w.state.hold = true;
    const r = reserve(store, 7, 250_000);
    let done = false;
    const p = store.durable(r).then(() => {
      done = true;
    });
    await vi.waitFor(() => expect(w.dayCalls(DAY).length).toBe(before + 1));
    expect(JSON.parse(w.dayCalls(DAY).at(-1)!.data).users['7'].reservedMicroUsd).toBe(250_000);
    await new Promise((res) => setImmediate(res));
    expect(done).toBe(false);
    w.gates.shift()!();
    await p;
    expect(readDay(dir, DAY).users['7'].reservedMicroUsd).toBe(250_000);
    expect(readDay(dir, DAY).total.reservedMicroUsd).toBe(250_000);
  });

  it('two reserves during one write: one more write, not two', async () => {
    const w = gatedWriter();
    const { store, dir } = await open({ writeFile: w.writeFile });
    const before = w.dayCalls(DAY).length;
    w.state.hold = true;
    const a = reserve(store, 7, 100);
    const pa = store.durable(a);
    await vi.waitFor(() => expect(w.dayCalls(DAY).length).toBe(before + 1));
    const b = reserve(store, 8, 200);
    const c = reserve(store, 9, 300);
    let bDone = false;
    const pb = store.durable(b).then(() => (bDone = true));
    const pc = store.durable(c);
    w.gates.shift()!();
    await pa;
    expect(bDone).toBe(false);
    await vi.waitFor(() => expect(w.dayCalls(DAY).length).toBe(before + 2));
    w.state.hold = false;
    w.gates.shift()!();
    await Promise.all([pb, pc]);
    expect(w.dayCalls(DAY).length).toBe(before + 2);
    const f = readDay(dir, DAY);
    expect([f.users['7'].reservedMicroUsd, f.users['8'].reservedMicroUsd, f.users['9'].reservedMicroUsd]).toEqual([100, 200, 300]);
  });

  it('a reservation already written resolves without another write', async () => {
    const w = gatedWriter();
    const { store } = await open({ writeFile: w.writeFile });
    const r = reserve(store, 7, 100);
    await store.durable(r);
    const n = w.dayCalls(DAY).length;
    await store.durable(r);
    expect(w.dayCalls(DAY).length).toBe(n);
  });
});

describe.skipIf(WIN)('settle (spec §13.17 Metering) — cloud mode is Linux-only (spec §13)', () => {
  it('moves reserved → used, adds tokens, requests and flags; writes lazily', async () => {
    const w = gatedWriter();
    const { store, dir } = await open({ writeFile: w.writeFile });
    const r = reserve(store, 7, 500_000);
    await store.durable(r);
    const n = w.dayCalls(DAY).length;
    store.settle(r, 123_456, TOKENS, { chargedAsReserved: true, belowActual: true });
    expect(store.userToday(7)).toEqual({ usedMicroUsd: 123_456, reservedMicroUsd: 0, requests: 1 });
    expect(store.totalToday()).toEqual({
      usedMicroUsd: 123_456,
      reservedMicroUsd: 0,
      requests: 1,
      users: 1,
      chargedAsReserved: { requests: 1, microUsd: 123_456 },
      estimateBelowActual: 1,
    });
    expect(store.rows()).toEqual([{ userId: 7, usedMicroUsd: 123_456, requests: 1 }]);
    // the write is scheduled, not awaited
    await vi.waitFor(() => expect(w.dayCalls(DAY).length).toBe(n + 1));
    await vi.waitFor(() => expect(readDay(dir, DAY).users['7']).toMatchObject({ microUsd: 123_456, reservedMicroUsd: 0, requests: 1, inputTokens: 100_000, cachedTokens: 40_000, outputTokens: 2_000 }));
    expect(readDay(dir, DAY).total).toEqual({ microUsd: 123_456, reservedMicroUsd: 0, requests: 1, chargedAsReserved: { requests: 1, microUsd: 123_456 }, estimateBelowActual: 1 });
  });

  it('without tokens or flags: money and the request only; rows are sorted by user', async () => {
    const { store } = await open();
    store.settle(reserve(store, 9, 10), 10, null);
    store.settle(reserve(store, 2, 20), 0, null);
    store.settle(reserve(store, 30, 30), 30, TOKENS, {});
    expect(store.rows()).toEqual([
      { userId: 2, usedMicroUsd: 0, requests: 1 },
      { userId: 9, usedMicroUsd: 10, requests: 1 },
      { userId: 30, usedMicroUsd: 30, requests: 1 },
    ]);
    expect(store.totalToday()).toMatchObject({ usedMicroUsd: 40, requests: 3, users: 3, chargedAsReserved: { requests: 0, microUsd: 0 }, estimateBelowActual: 0 });
  });

  it('release takes a reservation back without a request', async () => {
    const { store } = await open();
    const r = reserve(store, 7, 1000);
    store.release(r);
    expect(store.userToday(7)).toEqual({ usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0 });
    expect(store.totalToday().reservedMicroUsd).toBe(0);
  });

  it('a user nobody has seen today has zeros', async () => {
    const { store } = await open();
    expect(store.userToday(12345)).toEqual({ usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0 });
    expect(store.rows()).toEqual([]);
  });
});

describe.skipIf(WIN)('a restart (spec §13.17 Metering) — cloud mode is Linux-only (spec §13)', () => {
  it('reopening over reservations counts them as spent', async () => {
    const a = await open();
    const r = reserve(a.store, 7, 700_000);
    await a.store.durable(r);
    await a.store.close();
    const b = await open({ dir: a.dir, clock: a.clock });
    expect(b.store.userToday(7)).toEqual({ usedMicroUsd: 700_000, reservedMicroUsd: 0, requests: 0 });
    expect(b.store.totalToday()).toMatchObject({ usedMicroUsd: 700_000, reservedMicroUsd: 0 });
    expect(readDay(a.dir, DAY).users['7']).toMatchObject({ microUsd: 700_000, reservedMicroUsd: 0 });
    expect(b.store.state()).toBe('ok');
  });

  it('the file has the documented shape (schema 1)', async () => {
    const a = await open();
    a.store.settle(reserve(a.store, 7, 10), 10, TOKENS);
    await a.store.close();
    expect(AI_USAGE_SCHEMA).toBe(1);
    expect(readDay(a.dir, DAY)).toEqual({
      schema: 1,
      day: DAY,
      total: { microUsd: 10, reservedMicroUsd: 0, requests: 1, chargedAsReserved: { requests: 0, microUsd: 0 }, estimateBelowActual: 0 },
      users: { '7': { microUsd: 10, reservedMicroUsd: 0, requests: 1, inputTokens: 100_000, cachedTokens: 40_000, outputTokens: 2_000, chargedAsReserved: 0 } },
      usedUp: { total: false, users: [] },
      summarized: false,
      damaged: false,
    });
  });
});

describe.skipIf(WIN)('a damaged usage file (spec §13.17 Metering) — cloud mode is Linux-only (spec §13)', () => {
  it('is kept as usage-<day>.damaged-1.json; today is used up for everyone (fail closed); one log line; state() says why', async () => {
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    fs.writeFileSync(fileOf(dir, DAY), '{"schema":1,"day":"2026-10-11","total":{"microUs');
    const { store, logs } = await open({ dir, total: 15 * USD });
    expect(fs.readFileSync(path.join(dir, `usage-${DAY}.damaged-1.json`), 'utf8')).toBe('{"schema":1,"day":"2026-10-11","total":{"microUs');
    const f = readDay(dir, DAY);
    expect(f).toMatchObject({ schema: 1, day: DAY, damaged: true, total: { microUsd: 15 * USD } });
    expect(logs.filter((l) => /damaged/.test(l))).toHaveLength(1);
    expect(store.state()).toBe(`the usage file of ${DAY} was damaged: halugraph AI is closed until 00:00 UTC (runbook: A damaged usage file)`);
    expect(store.tryReserve(7, 1, 0, 5 * USD, 15 * USD, MIN)).toEqual({ ok: false, code: 'budget-total' });
    expect(store.totalToday().usedMicroUsd).toBe(15 * USD);
    // no used-up event for a damaged day
    expect(events(store, 'ai-budget-used-up')).toEqual([]);
  });

  it.each([
    ['not JSON', 'garbage'],
    ['another day', JSON.stringify({ schema: 1, day: '2026-10-10', total: {}, users: {}, usedUp: { total: false, users: [] }, summarized: false, damaged: false })],
    ['a negative amount', '{"schema":1,"day":"2026-10-11","total":{"microUsd":-1,"reservedMicroUsd":0,"requests":0,"chargedAsReserved":{"requests":0,"microUsd":0},"estimateBelowActual":0},"users":{},"usedUp":{"total":false,"users":[]},"summarized":false,"damaged":false}'],
    ['a bad user id', '{"schema":1,"day":"2026-10-11","total":{"microUsd":0,"reservedMicroUsd":0,"requests":0,"chargedAsReserved":{"requests":0,"microUsd":0},"estimateBelowActual":0},"users":{"x":{}},"usedUp":{"total":false,"users":[]},"summarized":false,"damaged":false}'],
    ['schema 0', '{"schema":0}'],
    ['an array', '[]'],
    ['empty', ''],
  ])('%s → damaged', async (_name, text) => {
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    fs.writeFileSync(fileOf(dir, DAY), text);
    const { store } = await open({ dir });
    expect(store.state()).toMatch(/was damaged/);
    expect(fs.existsSync(path.join(dir, `usage-${DAY}.damaged-1.json`))).toBe(true);
  });

  it('a reopen keeps the closed day (no second copy); another damage is .damaged-2', async () => {
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    fs.writeFileSync(fileOf(dir, DAY), 'x');
    const a = await open({ dir });
    await a.store.close();
    const b = await open({ dir });
    expect(b.store.state()).toMatch(/was damaged/);
    expect(fs.readdirSync(dir).filter((n) => n.includes('.damaged-'))).toEqual([`usage-${DAY}.damaged-1.json`]);
    await b.store.close();
    fs.writeFileSync(fileOf(dir, DAY), 'y');
    const c = await open({ dir });
    expect(c.store.state()).toMatch(/was damaged/);
    expect(fs.readdirSync(dir).filter((n) => n.includes('.damaged-')).sort()).toEqual([`usage-${DAY}.damaged-1.json`, `usage-${DAY}.damaged-2.json`]);
  });

  it('the copy is made before today’s file is replaced: a failed copy leaves the damaged file and the day closed', async () => {
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    fs.writeFileSync(fileOf(dir, DAY), 'x');
    const w = gatedWriter();
    w.state.fail = (file) => (file.includes('.damaged-') ? fsError('EIO') : null);
    const { store } = await open({ dir, writeFile: w.writeFile });
    expect(fs.readFileSync(fileOf(dir, DAY), 'utf8')).toBe('x');
    expect(store.state()).toMatch(/was damaged/);
    expect(store.tryReserve(7, 1, 0, 5 * USD, 15 * USD, MIN)).toEqual({ ok: false, code: 'budget-total' });
  });

  it.skipIf(process.getuid?.() === 0)('a damaged past day in a folder that cannot be written (EACCES; a folder mode does not stop root): the store opens, the file is left, the day is not summarised', async () => {
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    fs.writeFileSync(fileOf(dir, '2026-10-10'), 'garbage');
    await fsp.chmod(dir, 0o500);
    try {
      const logs: string[] = [];
      const { store } = await open({ dir, logs });
      expect(fs.readFileSync(fileOf(dir, '2026-10-10'), 'utf8')).toBe('garbage');
      expect(logs.some((l) => l.includes('usage-2026-10-10.json was damaged') && /cannot be set aside \(EACCES\)/.test(l))).toBe(true);
      expect(events(store, 'ai-usage')).toEqual([]);
      // today cannot be written either: its reservations are never made durable (refused, as any write failure)
      const r = store.tryReserve(7, 1, 0, 5 * USD, 15 * USD, MIN);
      if (r.ok) await expect(store.durable(r.reservation)).rejects.toMatchObject({ code: 'busy' });
    } finally {
      await fsp.chmod(dir, 0o700);
    }
  });

  it('a newer schema: state() names it, the file is never written', async () => {
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    const text = '{"schema":2,"day":"2026-10-11","whatever":true}';
    fs.writeFileSync(fileOf(dir, DAY), text);
    const { store } = await open({ dir });
    expect(store.state()).toBe(`usage-${DAY}.json is from a newer halugraph (schema 2): this halugraph AI broker does not change it`);
    expect(store.tryReserve(7, 1, 0, 5 * USD, 15 * USD, MIN)).toEqual({ ok: false, code: 'budget-total' });
    await store.tick();
    await store.close();
    expect(fs.readFileSync(fileOf(dir, DAY), 'utf8')).toBe(text);
    expect(fs.readdirSync(dir).filter((n) => n.includes('.damaged-'))).toEqual([]);
  });

  it('reset: today’s file removed while a damaged copy exists → ai-usage-reset once', async () => {
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    fs.writeFileSync(fileOf(dir, DAY), 'x');
    const a = await open({ dir });
    expect(events(a.store, 'ai-usage-reset')).toEqual([]);
    await a.store.close();
    fs.unlinkSync(fileOf(dir, DAY));
    const b = await open({ dir });
    expect(b.store.state()).toBe('ok');
    const reset = events(b.store, 'ai-usage-reset');
    expect(reset).toHaveLength(1);
    expect(reset[0]).toMatchObject({ type: 'ai-usage-reset', userId: null, reason: `usage of ${DAY} restarted at $0.00 after a damaged file (operator)` });
    expect(b.store.tryReserve(7, 1, 0, 5 * USD, 15 * USD, MIN).ok).toBe(true);
    await b.store.close();
    const c = await open({ dir });
    expect(events(c.store, 'ai-usage-reset')).toHaveLength(1);
  });
});

describe.skipIf(WIN)('the UTC roll (spec §13.17 Metering) — cloud mode is Linux-only (spec §13)', () => {
  it('reserved at 23:59:59.900, settled at 00:00:00.100: charged to the day it started; ai-usage once per user', async () => {
    const clock = manualClock(Date.parse(`${DAY}T23:59:59.900Z`));
    const { store, dir } = await open({ clock });
    const r = reserve(store, 7, 900_000);
    expect(r.day).toBe(DAY);
    store.settle(reserve(store, 8, 10), 10, TOKENS);
    clock.set(Date.parse(`${NEXT}T00:00:00.100Z`));
    expect(store.userToday(7)).toEqual({ usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0 });
    // in flight: the old day is not summarised yet
    await store.tick();
    expect(events(store, 'ai-usage')).toEqual([]);
    store.settle(r, 400_000, TOKENS);
    const n = reserve(store, 7, 5);
    expect(n.day).toBe(NEXT);
    await store.tick();
    const usage = events(store, 'ai-usage');
    expect(usage.map((e) => e.userId).sort()).toEqual([7, 8]);
    expect(usage.find((e) => e.userId === 7)!.reason).toBe(`${DAY}: 1 request, ${formatUsd(400_000)} (in 100k tokens, cached 40k, out 2k)`);
    expect(readDay(dir, DAY)).toMatchObject({ summarized: true, users: { '7': { microUsd: 400_000, reservedMicroUsd: 0, requests: 1 } } });
    expect(store.userToday(7)).toEqual({ usedMicroUsd: 0, reservedMicroUsd: 5, requests: 0 });
    await store.tick();
    expect(events(store, 'ai-usage')).toHaveLength(2);
  });

  it('a reservation never settled: 20 minutes after midnight the day is summarised with it as spent; a late settle is dropped', async () => {
    const clock = manualClock(Date.parse(`${DAY}T23:59:00.000Z`));
    const { store, dir, logs } = await open({ clock });
    const r = reserve(store, 7, 300_000);
    clock.set(Date.parse(`${NEXT}T00:19:59.000Z`));
    await store.tick();
    expect(events(store, 'ai-usage')).toEqual([]);
    clock.set(Date.parse(`${NEXT}T00:20:00.000Z`));
    await store.tick();
    expect(events(store, 'ai-usage')).toHaveLength(1);
    expect(readDay(dir, DAY)).toMatchObject({ summarized: true, users: { '7': { microUsd: 300_000, reservedMicroUsd: 0 } } });
    store.settle(r, 1, null);
    expect(logs.some((l) => /settle/.test(l) && l.includes(DAY))).toBe(true);
    await store.close();
    expect(readDay(dir, DAY).users['7'].microUsd).toBe(300_000);
  });

  it('the new day starts at $0 and gets its own file; the total is the new day’s', async () => {
    const clock = manualClock(Date.parse(`${DAY}T23:00:00.000Z`));
    const { store, dir } = await open({ clock });
    store.settle(reserve(store, 7, 4 * USD), 4 * USD, null);
    clock.set(Date.parse(`${NEXT}T01:00:00.000Z`));
    expect(store.tryReserve(7, 4 * USD, 0, 5 * USD, 15 * USD, MIN).ok).toBe(true);
    await store.tick();
    expect(fs.existsSync(fileOf(dir, NEXT))).toBe(true);
    expect(store.totalToday().reservedMicroUsd).toBe(4 * USD);
  });

  it('releasing yesterday’s last reservation summarises yesterday at once (no tick needed)', async () => {
    const clock = manualClock(Date.parse(`${DAY}T23:59:59.000Z`));
    const { store, dir } = await open({ clock });
    store.settle(reserve(store, 8, 10), 10, null);
    const r = reserve(store, 7, 300_000);
    clock.set(Date.parse(`${NEXT}T00:00:05.000Z`));
    expect(reserve(store, 9, 1).day).toBe(NEXT);
    expect(events(store, 'ai-usage')).toEqual([]);
    store.release(r);
    expect(events(store, 'ai-usage').map((e) => e.userId)).toEqual([8]);
    await store.close();
    expect(readDay(dir, DAY)).toMatchObject({ summarized: true });
  });

  it('a clock that steps back after the roll does not close the old day early', async () => {
    const clock = manualClock(Date.parse(`${DAY}T23:59:00.000Z`));
    const { store } = await open({ clock });
    const r = reserve(store, 7, 300_000);
    clock.set(Date.parse(`${NEXT}T00:00:30.000Z`));
    await store.tick();
    clock.set(Date.parse(`${DAY}T23:59:50.000Z`));
    await store.tick();
    expect(events(store, 'ai-usage')).toEqual([]);
    store.settle(r, 100_000, null);
    await store.tick();
    expect(events(store, 'ai-usage')).toEqual([expect.objectContaining({ userId: 7, reason: `${DAY}: 1 request, $0.10 (in 0 tokens, cached 0, out 0)` })]);
  });

  it('a clock that goes back keeps the day it has', async () => {
    const clock = manualClock(Date.parse(`${NEXT}T00:00:05.000Z`));
    const { store } = await open({ clock });
    clock.set(Date.parse(`${DAY}T23:59:59.000Z`));
    expect(reserve(store, 7, 1).day).toBe(NEXT);
  });
});

describe.skipIf(WIN)('a restart across midnight — cloud mode is Linux-only (spec §13)', () => {
  it('closed at 23:50 with a reservation in flight, reopened at 00:10: yesterday summarised (the reservation counted), events, retention', async () => {
    const clock = manualClock(Date.parse(`${DAY}T23:50:00.000Z`));
    const a = await open({ clock });
    a.store.settle(reserve(a.store, 8, 100), 100, TOKENS);
    const r = reserve(a.store, 7, 600_000);
    await a.store.durable(r);
    await a.store.close();
    const old = fileOf(a.dir, '2026-09-01');
    fs.writeFileSync(old, '{}');
    clock.set(Date.parse(`${NEXT}T00:10:00.000Z`));
    const b = await open({ dir: a.dir, clock });
    expect(readDay(a.dir, DAY)).toMatchObject({ summarized: true, users: { '7': { microUsd: 600_000, reservedMicroUsd: 0 }, '8': { microUsd: 100 } } });
    expect(readDay(a.dir, DAY).total).toMatchObject({ microUsd: 600_100, reservedMicroUsd: 0 });
    const usage = events(b.store, 'ai-usage');
    expect(usage.map((e) => e.userId).sort()).toEqual([7, 8]);
    expect(usage.find((e) => e.userId === 7)!.reason).toBe(`${DAY}: 0 requests, ${formatUsd(600_000)} (in 0 tokens, cached 0, out 0)`);
    expect(fs.existsSync(old)).toBe(false);
    expect(b.store.userToday(7)).toEqual({ usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0 });
    expect(fs.existsSync(fileOf(a.dir, NEXT))).toBe(true);
    await b.store.close();
    const c = await open({ dir: a.dir, clock });
    expect(events(c.store, 'ai-usage')).toHaveLength(2);
  });

  it('every unsummarised day within 35 days, oldest first; a damaged past day is set aside', async () => {
    const dir = path.join(tmp, 'state');
    const clock = manualClock(Date.parse('2026-10-05T10:00:00.000Z'));
    const a = await open({ dir, clock });
    a.store.settle(reserve(a.store, 7, 5), 5, null);
    await a.store.close();
    clock.set(Date.parse('2026-10-08T10:00:00.000Z'));
    const b = await open({ dir, clock });
    b.store.settle(reserve(b.store, 7, 6), 6, null);
    await b.store.close();
    // 10-08 was not summarised by 10-08 itself; 10-05 was summarised when 10-08 opened
    fs.writeFileSync(fileOf(dir, '2026-10-09'), 'damaged');
    clock.set(T0);
    const c = await open({ dir, clock });
    const reasons = events(c.store, 'ai-usage').map((e) => e.reason);
    expect(reasons).toEqual([`2026-10-05: 1 request, ${formatUsd(5)} (in 0 tokens, cached 0, out 0)`, `2026-10-08: 1 request, ${formatUsd(6)} (in 0 tokens, cached 0, out 0)`]);
    expect(fs.existsSync(path.join(dir, 'usage-2026-10-09.damaged-1.json'))).toBe(true);
    expect(fs.existsSync(fileOf(dir, '2026-10-09'))).toBe(false);
    expect(c.store.state()).toBe('ok');
  });
});

describe.skipIf(WIN)('retention (spec §13.17 Metering) — cloud mode is Linux-only (spec §13)', () => {
  it('usage files and damaged copies older than 35 days, temp files older than a day; nothing else', async () => {
    expect(AI_USAGE_KEEP_DAYS).toBe(35);
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    const summarised = (day: string) => JSON.stringify({ schema: 1, day, total: { microUsd: 0, reservedMicroUsd: 0, requests: 0, chargedAsReserved: { requests: 0, microUsd: 0 }, estimateBelowActual: 0 }, users: {}, usedUp: { total: false, users: [] }, summarized: true, damaged: false });
    const names = {
      gone: ['usage-2026-09-05.json', 'usage-2026-08-01.json', 'usage-2026-09-05.damaged-1.json', 'usage-2025-01-01.damaged-7.json'],
      kept: ['usage-2026-09-06.json', 'usage-2026-09-06.damaged-1.json', 'usage-2026-10-10.json', 'safety-salt', 'attachments.json', 'notes.txt', 'usage-x.json', '.attachments.json.abc.tmp'],
    };
    for (const n of [...names.gone, ...names.kept]) {
      const m = /^usage-(\d{4}-\d{2}-\d{2})\.json$/.exec(n);
      fs.writeFileSync(path.join(dir, n), m ? summarised(m[1]) : 'x');
    }
    const oldTmp = path.join(dir, `.usage-${DAY}.json.0a1b2c.tmp`);
    const newTmp = path.join(dir, `.usage-${DAY}.json.3d4e5f.tmp`);
    const oldOutboxTmp = path.join(dir, '.outbox.json.010203.tmp');
    for (const f of [oldTmp, newTmp, oldOutboxTmp]) fs.writeFileSync(f, 'partial');
    const past = (T0 - DAY_MS - 60_000) / 1000;
    fs.utimesSync(oldTmp, past, past);
    fs.utimesSync(oldOutboxTmp, past, past);
    // another module's old temp file is not the store's to remove
    fs.utimesSync(path.join(dir, '.attachments.json.abc.tmp'), past, past);
    const recent = (T0 - 3_600_000) / 1000;
    fs.utimesSync(newTmp, recent, recent);
    await open({ dir });
    const left = new Set(fs.readdirSync(dir));
    for (const n of names.gone) expect(left.has(n), n).toBe(false);
    for (const n of names.kept) expect(left.has(n), n).toBe(true);
    expect(left.has(path.basename(oldTmp))).toBe(false);
    expect(left.has(path.basename(oldOutboxTmp))).toBe(false);
    expect(left.has(path.basename(newTmp))).toBe(true);
  });

  it('runs again at the roll', async () => {
    const clock = manualClock(Date.parse(`${DAY}T23:00:00.000Z`));
    const { store, dir } = await open({ clock });
    const old = fileOf(dir, '2026-09-06');
    fs.writeFileSync(old, '{}');
    clock.set(Date.parse(`${NEXT}T00:00:01.000Z`));
    await store.tick();
    expect(fs.existsSync(old)).toBe(false);
  });

  it('keepDays is an option', async () => {
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    fs.writeFileSync(fileOf(dir, '2026-10-01'), '{}');
    await open({ dir, keepDays: 7 });
    expect(fs.existsSync(fileOf(dir, '2026-10-01'))).toBe(false);
  });
});

describe.skipIf(WIN)('used-up marks (spec §13.17 Metering, Audit and the journal) — cloud mode is Linux-only (spec §13)', () => {
  it('the first crossing queues ai-budget-used-up once per day (user, total); a restart does not repeat it', async () => {
    const a = await open({ total: 15 * USD });
    a.store.settle(reserve(a.store, 7, 4 * USD), 4_800_000, null);
    expect(events(a.store, 'ai-budget-used-up')).toEqual([]);
    a.store.settle(reserve(a.store, 7, 100_000), 100_000, null);
    const u = events(a.store, 'ai-budget-used-up');
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({ type: 'ai-budget-used-up', userId: 7, reason: `user: $5.00 on ${DAY}` });
    // a refused reserve does not repeat it
    expect(a.store.tryReserve(7, 1, 0, 5 * USD, 15 * USD, MIN)).toEqual({ ok: false, code: 'budget-user' });
    expect(events(a.store, 'ai-budget-used-up')).toHaveLength(1);
    // the total
    a.store.settle(reserve(a.store, 8, 5 * USD, { user: 20 * USD }), 10 * USD, null);
    const t = events(a.store, 'ai-budget-used-up').filter((e) => e.userId === null);
    expect(t).toEqual([expect.objectContaining({ userId: null, reason: `total: $15.00 on ${DAY}` })]);
    await a.store.close();
    expect(readDay(a.dir, DAY).usedUp).toEqual({ total: true, users: [7] });
    const b = await open({ dir: a.dir, clock: a.clock, total: 15 * USD });
    b.store.ack(b.store.drainEvents(0).at(-1)!.seq);
    b.store.tryReserve(7, 1, 0, 5 * USD, 15 * USD, MIN);
    b.store.tryReserve(9, 1, 0, 5 * USD, 15 * USD, MIN);
    expect(events(b.store, 'ai-budget-used-up')).toEqual([]);
  });

  it('the edge: spent + the smallest reservation = the budget is not used up; one micro-USD more is', async () => {
    const { store } = await open({ total: 15 * USD });
    store.settle(reserve(store, 7, 1 * USD), 5 * USD - MIN, null);
    store.settle(reserve(store, 8, 1 * USD, { user: 20 * USD }), 10 * USD, null);
    expect(store.totalToday().usedMicroUsd).toBe(15 * USD - MIN);
    expect(events(store, 'ai-budget-used-up')).toEqual([]);
    store.settle(reserve(store, 9, 1), 1, null);
    expect(events(store, 'ai-budget-used-up').map((e) => e.userId)).toEqual([null]);
    store.settle(reserve(store, 7, 1, { total: 20 * USD }), 1, null);
    expect(events(store, 'ai-budget-used-up').map((e) => e.userId)).toEqual([null, 7]);
  });

  it('a lowered budget is noticed at the next reserve', async () => {
    const { store } = await open();
    store.settle(reserve(store, 7, 2 * USD), 2 * USD, null);
    expect(store.tryReserve(7, 1, 0, 2 * USD, 15 * USD, MIN)).toEqual({ ok: false, code: 'budget-user' });
    expect(events(store, 'ai-budget-used-up')).toEqual([expect.objectContaining({ userId: 7, reason: `user: $2.00 on ${DAY}` })]);
  });
});

describe.skipIf(WIN)('write failures (spec §13.17 One request, step 17; Metering) — cloud mode is Linux-only (spec §13)', () => {
  it.each([
    ['ENOSPC', 'the usage store cannot be written: the disk is full'],
    ['EROFS', 'the usage store cannot be written: the file system is read-only'],
  ])('%s → durable rejects with code off, state() reports it; release takes the reservation back; a later write clears it', async (code, reason) => {
    const w = gatedWriter();
    const { store } = await open({ writeFile: w.writeFile });
    w.state.fail = () => fsError(code);
    const r = reserve(store, 7, 1000);
    await expect(store.durable(r)).rejects.toMatchObject({ code: 'off' });
    expect(store.state()).toBe(reason);
    store.release(r);
    expect(store.userToday(7).reservedMicroUsd).toBe(0);
    w.state.fail = null;
    await store.tick();
    expect(store.state()).toBe('ok');
  });

  it('another error → code busy; state() stays ok', async () => {
    const w = gatedWriter();
    const { store } = await open({ writeFile: w.writeFile });
    w.state.fail = () => fsError('EIO');
    const r = reserve(store, 7, 1000);
    await expect(store.durable(r)).rejects.toMatchObject({ code: 'busy' });
    expect(store.state()).toBe('ok');
    store.release(r);
    expect(store.totalToday().reservedMicroUsd).toBe(0);
  });

  it('a failed settle write is logged and retried with the next write', async () => {
    const w = gatedWriter();
    const { store, dir, logs } = await open({ writeFile: w.writeFile });
    w.state.fail = (f) => (f.endsWith(`usage-${DAY}.json`) ? fsError('EIO') : null);
    store.settle(reserve(store, 7, 10), 10, null);
    await vi.waitFor(() => expect(logs.some((l) => l.includes('EIO'))).toBe(true));
    w.state.fail = null;
    await store.durable(reserve(store, 8, 1));
    expect(readDay(dir, DAY).users['7'].microUsd).toBe(10);
  });
});

describe.skipIf(WIN)('the event outbox (spec §13.1) — cloud mode is Linux-only (spec §13)', () => {
  const ev = (reason: string, userId: number | null = 7): Omit<AiEvent, 'seq'> => ({ at: new Date(T0).toISOString(), type: 'ai-refused', userId, reason });

  it('drainEvents(after) gives seq > after; ack(upTo) drops them; persisted in outbox.json', async () => {
    const a = await open();
    a.store.queueEvent(ev('key'));
    a.store.queueEvent(ev('request'));
    a.store.queueEvent(ev('model', null));
    expect(a.store.drainEvents(0).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(a.store.drainEvents(2)).toEqual([{ seq: 3, at: '2026-10-11T12:00:00.000Z', type: 'ai-refused', userId: null, reason: 'model' }]);
    a.store.ack(2);
    expect(a.store.drainEvents(0).map((e) => e.seq)).toEqual([3]);
    await a.store.close();
    expect(JSON.parse(fs.readFileSync(path.join(a.dir, 'outbox.json'), 'utf8'))).toMatchObject({ schema: 1, nextSeq: 4, events: [{ seq: 3 }] });
    const b = await open({ dir: a.dir });
    expect(b.store.drainEvents(0).map((e) => e.seq)).toEqual([3]);
    b.store.queueEvent(ev('route'));
    expect(b.store.drainEvents(0).map((e) => e.seq)).toEqual([3, 4]);
  });

  it('texts are cleaned to the protocol’s rule; an invalid time becomes now', async () => {
    const { store } = await open();
    store.queueEvent({ at: 'yesterday', type: 'ai-refused', userId: 7, reason: `a\u0000b\nc${'x'.repeat(600)}` });
    const [e] = store.drainEvents(0);
    expect(e.at).toBe('2026-10-11T12:00:00.000Z');
    expect(e.reason.startsWith('ab c')).toBe(true);
    expect(e.reason.length).toBe(500);
  });

  it('at most 500 kept: the oldest are dropped, with a counter line', async () => {
    const { store, logs, clock } = await open();
    for (let k = 1; k <= 505; k++) store.queueEvent(ev(`e${k}`));
    const all = store.drainEvents(0);
    expect(all).toHaveLength(500);
    expect(all[0].seq).toBe(6);
    expect(all.at(-1)!.seq).toBe(505);
    expect(logs.filter((l) => /outbox/.test(l) && /dropped/.test(l))).toHaveLength(1);
    clock.advance(61_000);
    store.queueEvent(ev('more'));
    const lines = logs.filter((l) => /outbox/.test(l) && /dropped/.test(l));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/\b6\b/);
  });

  it('events older than 7 days are dropped', async () => {
    const { store, clock } = await open();
    store.queueEvent(ev('old'));
    clock.advance(7 * DAY_MS - 1);
    await store.tick();
    expect(store.drainEvents(0)).toHaveLength(1);
    clock.advance(2);
    store.queueEvent({ ...ev('new'), at: new Date(clock.now()).toISOString() });
    await store.tick();
    expect(store.drainEvents(0).map((e) => e.reason)).toEqual(['new']);
  });

  it('an ack beyond every seq (a gateway that remembers an older outbox) renumbers what is pending', async () => {
    const { store, logs } = await open();
    store.queueEvent(ev('a'));
    store.queueEvent(ev('b'));
    store.ack(37);
    expect(store.drainEvents(37).map((e) => [e.seq, e.reason])).toEqual([
      [38, 'a'],
      [39, 'b'],
    ]);
    store.queueEvent(ev('c'));
    expect(store.drainEvents(39).map((e) => e.seq)).toEqual([40]);
    expect(logs.some((l) => /outbox/.test(l))).toBe(true);
  });

  it('an ack the protocol refuses (beyond 2^50) is ignored and logged once: the events keep their numbers', async () => {
    const { store, logs } = await open();
    store.queueEvent(ev('a'));
    store.ack(Number.MAX_SAFE_INTEGER);
    store.ack(AI_MAX_ACK + 1);
    expect(store.drainEvents(0).map((e) => [e.seq, e.reason])).toEqual([[1, 'a']]);
    expect(logs.filter((l) => /cannot number/.test(l))).toHaveLength(1);
  });

  // the protocol takes ackEvents ≤ AI_MAX_ACK: an event numbered past it could never be acknowledged, and the gateway's
  // next sync (acking it) would be refused, and every one after it
  const acks = (seq: number) => parseControlRequest(JSON.stringify({ verb: 'sync', workspaces: [], ackEvents: seq })).ok;

  it('at the bound: the outbox numbers events up to AI_MAX_ACK and never past it (later ones dropped, counted, logged once)', async () => {
    const { store, logs, dir } = await open();
    expect([acks(AI_MAX_ACK), acks(AI_MAX_ACK + 1)]).toEqual([true, false]);
    store.queueEvent(ev('a'));
    store.ack(AI_MAX_ACK - 2); // beyond this outbox's last: a is numbered on after it
    store.queueEvent(ev('b')); // the last number the protocol acks
    expect(store.drainEvents(0).map((e) => [e.seq, e.reason])).toEqual([
      [AI_MAX_ACK - 1, 'a'],
      [AI_MAX_ACK, 'b'],
    ]);
    store.queueEvent(ev('c'));
    store.queueEvent(ev('d'));
    expect(store.drainEvents(0).map((e) => e.reason)).toEqual(['a', 'b']);
    for (const e of store.drainEvents(0)) expect(acks(e.seq), String(e.seq)).toBe(true);
    expect(logs.filter((l) => /every number/.test(l))).toHaveLength(1);
    store.ack(AI_MAX_ACK);
    expect(store.drainEvents(0)).toEqual([]);
    await store.close();
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'outbox.json'), 'utf8'))).toMatchObject({ nextSeq: AI_MAX_ACK + 1, dropped: 2, events: [] });
    // reopened at the bound: still nothing numbered past it
    const b = await open({ dir });
    b.store.queueEvent(ev('e'));
    expect(b.store.drainEvents(0)).toEqual([]);
  });

  it('a renumbering ack near the bound numbers what fits and drops the rest; an ack of exactly AI_MAX_ACK numbers nothing', async () => {
    const a = await open();
    a.store.queueEvent(ev('a'));
    a.store.queueEvent(ev('b'));
    a.store.queueEvent(ev('c'));
    a.store.ack(AI_MAX_ACK - 1);
    expect(a.store.drainEvents(0).map((e) => [e.seq, e.reason])).toEqual([[AI_MAX_ACK, 'a']]);
    expect(a.logs.filter((l) => /every number/.test(l))).toHaveLength(1);
    const b = await open({ dir: path.join(tmp, 'b') });
    b.store.queueEvent(ev('x'));
    b.store.ack(AI_MAX_ACK);
    expect(b.store.drainEvents(0)).toEqual([]);
    b.store.queueEvent(ev('y'));
    expect(b.store.drainEvents(0)).toEqual([]);
    expect(b.logs.filter((l) => /every number/.test(l))).toHaveLength(1);
    // what is persisted stays within the bound: a reopened store finds it whole
    for (const o of [a, b]) {
      await o.store.close();
      expect(JSON.parse(fs.readFileSync(path.join(o.dir, 'outbox.json'), 'utf8')).nextSeq).toBe(AI_MAX_ACK + 1);
      const again = await open({ dir: o.dir });
      expect(again.logs.some((l) => /damaged/.test(l))).toBe(false);
      expect(again.store.drainEvents(0).map((e) => e.seq)).toEqual(o === a ? [AI_MAX_ACK] : []);
      await again.store.close();
    }
  });

  it('an outbox.json numbered past the bound is damaged; nextSeq AI_MAX_ACK + 1 (every number given) is not', async () => {
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    const event = (seq: number) => ({ seq, at: '2026-10-11T11:00:00.000Z', type: 'ai-refused', userId: 7, reason: 'key' });
    fs.writeFileSync(path.join(dir, 'outbox.json'), JSON.stringify({ schema: 1, nextSeq: AI_MAX_ACK + 2, dropped: 0, events: [event(AI_MAX_ACK + 1)] }));
    const a = await open({ dir });
    expect(a.store.drainEvents(0)).toEqual([]);
    expect(a.logs.some((l) => /outbox\.json was damaged/.test(l))).toBe(true);
    await a.store.close();
    fs.writeFileSync(path.join(dir, 'outbox.json'), JSON.stringify({ schema: 1, nextSeq: AI_MAX_ACK + 1, dropped: 0, events: [event(AI_MAX_ACK)] }));
    const b = await open({ dir });
    expect(b.store.drainEvents(0).map((e) => e.seq)).toEqual([AI_MAX_ACK]);
    expect(b.logs.some((l) => /damaged/.test(l))).toBe(false);
  });

  it('an outbox.json whose event is numbered at or after nextSeq is damaged (a number could repeat)', async () => {
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    const event = { seq: 5, at: '2026-10-11T11:00:00.000Z', type: 'ai-refused', userId: 7, reason: 'key' };
    fs.writeFileSync(path.join(dir, 'outbox.json'), JSON.stringify({ schema: 1, nextSeq: 5, dropped: 0, events: [event] }));
    const { store, logs } = await open({ dir });
    expect(store.drainEvents(0)).toEqual([]);
    expect(logs.some((l) => /outbox\.json was damaged/.test(l))).toBe(true);
    // one below nextSeq is fine
    await store.close();
    fs.writeFileSync(path.join(dir, 'outbox.json'), JSON.stringify({ schema: 1, nextSeq: 6, dropped: 0, events: [event] }));
    const b = await open({ dir });
    expect(b.store.drainEvents(0).map((x) => x.seq)).toEqual([5]);
  });

  it('a damaged outbox.json starts empty (logged)', async () => {
    const dir = path.join(tmp, 'state');
    await fsp.mkdir(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'outbox.json'), '{"schema":1,"nextSeq":');
    const { store, logs } = await open({ dir });
    expect(store.drainEvents(0)).toEqual([]);
    expect(logs.some((l) => /outbox\.json/.test(l))).toBe(true);
    store.queueEvent(ev('x'));
    expect(store.drainEvents(0)).toHaveLength(1);
  });

  it('only five event types, ids or null', async () => {
    const { store, logs } = await open();
    store.queueEvent({ ...ev('x'), type: 'nonsense' as AiEvent['type'] });
    store.queueEvent({ ...ev('y'), userId: -3 });
    expect(store.drainEvents(0).map((e) => [e.type, e.userId])).toEqual([['ai-refused', null]]);
    expect(logs.some((l) => /nonsense/.test(l))).toBe(true);
  });
});

describe.skipIf(WIN)('close and file modes — cloud mode is Linux-only (spec §13): POSIX modes', () => {
  it('close() flushes the last state; later calls reject', async () => {
    const a = await open();
    a.store.settle(reserve(a.store, 7, 10), 10, null);
    a.store.queueEvent({ at: new Date(T0).toISOString(), type: 'ai-refused', userId: 7, reason: 'key' });
    await a.store.close();
    expect(readDay(a.dir, DAY).users['7'].microUsd).toBe(10);
    expect(JSON.parse(fs.readFileSync(path.join(a.dir, 'outbox.json'), 'utf8')).events).toHaveLength(1);
    await expect(a.store.durable({ day: DAY, userId: 7, microUsd: 1, inputTokens: 1 })).rejects.toThrow(/closed/);
    await expect(a.store.tick()).rejects.toThrow(/closed/);
    expect(a.store.tryReserve(7, 1, 0, 5 * USD, 15 * USD, MIN)).toEqual({ ok: false, code: 'busy' });
    await a.store.close();
  });

  it('close() gives up after its time (2 s by default) when a write hangs', async () => {
    expect(AI_USAGE_CLOSE_MS).toBe(2000);
    const w = gatedWriter();
    const { store, logs } = await open({ writeFile: w.writeFile, closeMs: 150 });
    w.state.hold = true;
    store.settle(reserve(store, 7, 10), 10, null);
    const t = performance.now();
    await store.close();
    expect(performance.now() - t).toBeLessThan(2000);
    expect(logs.some((l) => /close/.test(l))).toBe(true);
    for (const g of w.gates.splice(0)) g();
  });

  it('the folder is made 0700, the files are 0600', async () => {
    const dir = path.join(tmp, 'new', 'state');
    const { store } = await open({ dir });
    store.queueEvent({ at: new Date(T0).toISOString(), type: 'ai-refused', userId: 7, reason: 'key' });
    await store.close();
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(fileOf(dir, DAY)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(dir, 'outbox.json')).mode & 0o777).toBe(0o600);
  });
});

describe.skipIf(WIN)('the use per model (spec §13.17 Metering) — cloud mode is Linux-only (spec §13)', () => {
  const tokens = { prompt: 1000, cached: 200, candidates: 30, thoughts: 12 } as never;
  const spend = (store: AiUsageStore, model: string | undefined, micro: number, t: never | null = tokens) => {
    const r = store.tryReserve(7, 1 * USD, 1000, 50 * USD, 50 * USD, MIN, model);
    if (!r.ok) throw new Error(r.code);
    store.settle(r.reservation, micro, t, t === null ? { chargedAsReserved: true } : undefined);
  };

  it('round trip: a reopened store has each model\'s counts; a reservation without a model is only in the totals', async () => {
    const a = await open();
    spend(a.store, 'gemini-helium', 300);
    spend(a.store, 'gemini-4-carbon', 500);
    spend(a.store, 'gemini-4-carbon', 1 * USD, null);
    spend(a.store, undefined, 11);
    const expected = [{ model: 'gemini-4-carbon', microUsd: 500 + 1 * USD, requests: 2 }, { model: 'gemini-helium', microUsd: 300, requests: 1 }];
    expect(a.store.models()).toEqual(expected);
    expect(a.store.totalToday().usedMicroUsd).toBe(811 + 1 * USD);
    await a.store.close();
    expect(readDay(a.dir, DAY).models).toEqual({
      'gemini-4-carbon': { microUsd: 500 + 1 * USD, requests: 2, inputTokens: 1000, cachedTokens: 200, outputTokens: 42, chargedAsReserved: 1 },
      'gemini-helium': { microUsd: 300, requests: 1, inputTokens: 1000, cachedTokens: 200, outputTokens: 42, chargedAsReserved: 0 },
    });
    const b = await open({ dir: a.dir });
    expect(b.store.models()).toEqual(expected);
  });

  it('a file without models opens as before; a malformed one starts empty with one line and damages nothing', async () => {
    const a = await open();
    spend(a.store, undefined, 700);
    await a.store.close();
    const file = readDay(a.dir, DAY);
    expect(file).not.toHaveProperty('models');
    const ok = { microUsd: 1, requests: 1, inputTokens: 1, cachedTokens: 0, outputTokens: 1, chargedAsReserved: 0 };
    for (const models of [undefined, [], 'x', { 'gemini-helium': 5 }, { 'claude-x': ok }, { 'gemini-helium': { ...ok, microUsd: -1 } }, Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`gemini-${i}`, ok]))]) {
      fs.writeFileSync(fileOf(a.dir, DAY), JSON.stringify({ ...file, models }));
      const b = await open({ dir: a.dir });
      expect(b.store.models(), JSON.stringify(models)).toEqual([]);
      expect(b.store.state()).toBe('ok');
      expect(b.store.totalToday().usedMicroUsd).toBe(700);
      expect(b.logs.filter((l) => /use per model .* malformed/.test(l))).toHaveLength(models === undefined ? 0 : 1);
      await b.store.close();
    }
  });

  it('at most 16 models a day: a 17th counts in the totals only', async () => {
    const { store } = await open();
    for (let i = 0; i < 17; i++) spend(store, `gemini-${i}`, 1);
    expect(store.models()).toHaveLength(16);
    expect(store.totalToday()).toMatchObject({ usedMicroUsd: 17, requests: 17 });
  });
});
