import type { AuditEntry } from '../../shared/cloudApi';
import { cpuMs, makeRng } from '../../shared/testHelpers';
import { fakeClock } from '../auth/testTimers';
import type { AuditLog } from '../contracts';
import { createRefusalAudit, REFUSAL_LINES_PER_MINUTE, REFUSAL_LINES_PER_NETWORK, type RefusalAuditOptions } from './refusalAudit';

type Written = Omit<AuditEntry, 'prev' | 'ts'>;

/** An audit log in memory: `stuck` writes never settle (a hung disk), `fail` writes throw, `backlog` its queue. */
function memory() {
  const lines: Written[] = [];
  const stuck: { release: () => void; fail: () => void }[] = [];
  const state = { fail: false, stuck: false, backlog: 0, calls: 0 };
  const audit: AuditLog & { pending(): number } = {
    write(e) {
      state.calls++;
      if (state.fail) return Promise.reject(new Error('EIO'));
      if (state.stuck)
        return new Promise<void>((resolve, reject) =>
          stuck.push({
            release: () => {
              lines.push(structuredClone(e));
              resolve();
            },
            fail: () => reject(new Error('EIO')),
          }),
        );
      lines.push(structuredClone(e));
      return Promise.resolve();
    },
    read: async () => ({ entries: [] }),
    verify: async () => ({ ok: true, lines: lines.length }),
    pending: () => state.backlog,
  };
  return {
    audit,
    lines,
    state,
    unstick: () => stuck.splice(0).forEach((s) => s.release()),
    failStuck: () => stuck.splice(0).forEach((s) => s.fail()),
    stuckCount: () => stuck.length,
  };
}

function scheduler() {
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  return {
    schedule(fn: () => void, ms: number) {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    runAll() {
      for (const t of timers.splice(0)) if (!t.cancelled) t.fn();
    },
    active: () => timers.filter((t) => !t.cancelled).length,
    pendingMs: () => timers.filter((t) => !t.cancelled).map((t) => t.ms),
  };
}

const settle = () => new Promise((r) => setImmediate(r));
const hex = (n: number) => n.toString(16);

function setup(extra: Partial<RefusalAuditOptions> = {}) {
  const clock = fakeClock();
  const m = memory();
  const s = scheduler();
  const journal: string[] = [];
  const r = createRefusalAudit(m.audit, { clock, log: (l) => journal.push(l), schedule: s.schedule, ...extra });
  const refuse = (ip: string, reason = 'origin-mismatch', session: { publicId: string; actor: { id: number; login: string } } | null = null) =>
    r.refused({ session, ip, requestId: 'req', target: '/_/api/logout', reason });
  const plain = () => m.lines.filter((l) => !(l.reason ?? '').startsWith('aggregated:'));
  const summaries = () => m.lines.filter((l) => (l.reason ?? '').startsWith('aggregated:'));
  const countIn = (l: Written) => Number(/^aggregated: (\d+) more/.exec(l.reason ?? '')?.[1] ?? NaN);
  return { clock, m, s, r, journal, refuse, plain, summaries, countIn };
}

describe('request-refused lines are bounded (spec §13.10, round 5)', () => {
  it('the limits', () => {
    expect(REFUSAL_LINES_PER_MINUTE).toBe(60);
    expect(REFUSAL_LINES_PER_NETWORK).toEqual({ 'v6/56': 3, 'v6/48': 5, 'v4/24': 5 });
  });

  it('one line a minute per session, or per IPv6 /64 or IPv4 address when signed out — fresh interface ids buy nothing', async () => {
    const t = setup();
    const rng = makeRng(5101);
    for (let i = 0; i < 5000; i++) t.refuse(`2001:db8:1:2:${hex(rng.int(0x10000))}:${hex(rng.int(0x10000))}:${hex(rng.int(0x10000))}:${hex(i & 0xffff)}`);
    await settle();
    expect(t.m.lines).toHaveLength(1);
    expect(t.m.lines[0]).toMatchObject({ event: 'request-refused', actor: null, requestId: 'req', target: '/_/api/logout', result: 'refused', reason: 'origin-mismatch' });
    expect(t.m.lines[0].ip).toMatch(/^2001:db8:1:2:/);
    // the /64, its /56 and its /48: three keys, whatever the interface ids
    expect(t.r.stats()).toMatchObject({ keys: 3, summaries: 0, inFlight: 0, counted: 0 });
    // a client's repeats in its minute are neither written nor counted (as before), so no summary follows
    t.clock.advance(60_000);
    await t.r.flush();
    expect(t.m.lines).toHaveLength(1);
    t.refuse('2001:db8:1:2::9');
    t.refuse('198.51.100.7');
    t.refuse('198.51.100.7');
    const skmp = { publicId: 'p'.repeat(22), actor: { id: 1, login: 'skmp' } };
    t.refuse('2001:db8:9::1', 'origin-missing', skmp);
    t.refuse('2001:db8:a::1', 'origin-missing', skmp);
    await settle();
    expect(t.m.lines.map((l) => [l.actor?.login ?? null, l.ip])).toEqual([
      [null, expect.stringMatching(/^2001:db8:1:2:/)],
      [null, '2001:db8:1:2::9'],
      [null, '198.51.100.7'],
      ['skmp', '2001:db8:9::1'],
    ]);
  });

  it('one IPv6 /48: at most 3 lines a minute from one /56 and 5 from the /48; the rest end the minute in one summary line', async () => {
    const t = setup({ maxKeys: 300 });
    const rng = makeRng(5102);
    // 5000 different /64s of 2001:db8:77::/48 (hextet 4 = i), each with a random interface id
    for (let i = 0; i < 5000; i++) t.refuse(`2001:db8:77:${hex(i)}:${hex(rng.int(0x10000))}::${hex(1 + rng.int(0xfffe))}`);
    await settle();
    // /64s 0…ff share the /56 2001:db8:77::/56: 3 lines from it, then 2 more from the next /56s of the /48
    expect(t.plain().map((l) => l.ip?.split(':').slice(0, 4).join(':'))).toEqual(['2001:db8:77:0', '2001:db8:77:1', '2001:db8:77:2', '2001:db8:77:100', '2001:db8:77:101']);
    expect(t.summaries()).toEqual([]);
    expect(t.r.stats()).toMatchObject({ summaries: 1, counted: 4995 });
    // memory stays bounded: the LRU keeps at most maxKeys keys, and the /48 stays hot (its count is not lost)
    expect(t.r.stats().keys).toBeLessThanOrEqual(300);
    t.clock.advance(60_000);
    t.refuse('203.0.113.5'); // the next refusal of anyone after the minute writes the summary
    await settle();
    expect(t.summaries()).toEqual([
      {
        event: 'request-refused',
        actor: null,
        ip: '2001:db8:77::/48',
        result: 'refused',
        reason: 'aggregated: 4995 more refused request(s) from 2001:db8:77::/48 in the minute from 2026-10-01T12:00:00.000Z',
      },
    ]);
    expect(t.r.stats()).toMatchObject({ summaries: 0, counted: 0 });
  });

  it('one IPv4 /24: 5 lines a minute, the rest in its summary; the timer writes it when nobody else is refused', async () => {
    const t = setup();
    for (let i = 0; i < 256; i++) t.refuse(`192.0.2.${i}`);
    await settle();
    expect(t.plain()).toHaveLength(5);
    expect(t.s.active()).toBe(1);
    t.clock.advance(60_000);
    t.s.runAll();
    await settle();
    expect(t.summaries().map((l) => [l.ip, t.countIn(l)])).toEqual([['192.0.2.0/24', 251]]);
    expect(t.s.active()).toBe(0);
  });

  it('every network at once: at most 60 lines a minute in all, the rest counted into one line', async () => {
    const t = setup({ maxKeys: 1000 });
    // 20 000 refusals, each from its own /48 (a /32 of a tunnel broker) and IPv4 /24
    for (let i = 0; i < 10_000; i++) {
      t.refuse(`2001:db8:${hex(i)}::1`);
      t.refuse(`10.${i >> 8}.${i & 0xff}.1`);
      if (i % 4 === 0) await settle(); // requests arrive over time (a burst meets the 16 lines in flight)
    }
    await settle();
    expect(t.plain()).toHaveLength(REFUSAL_LINES_PER_MINUTE);
    expect(t.r.stats()).toMatchObject({ summaries: 0, counted: 20_000 - REFUSAL_LINES_PER_MINUTE });
    expect(t.r.stats().keys).toBeLessThanOrEqual(1000);
    t.clock.advance(60_000);
    await t.r.flush();
    expect(t.summaries().map((l) => [l.ip, l.reason])).toEqual([[undefined, 'aggregated: 19940 more refused request(s) since 2026-10-01T12:00:00.000Z']]);
    // the next minute has its own 60
    for (let i = 0; i < 100; i++) {
      t.refuse(`2001:db8:${hex(20_000 + i)}::1`);
      await settle();
    }
    expect(t.plain()).toHaveLength(2 * REFUSAL_LINES_PER_MINUTE);
  });

  it('thousands of refusals for minutes: lines per minute, keys, waiting summaries and in-flight writes stay bounded (seeded)', async () => {
    const t = setup({ maxKeys: 500 });
    const rng = makeRng(5103);
    let refusals = 0;
    for (let minute = 0; minute < 10; minute++) {
      const before = t.m.lines.length;
      for (let i = 0; i < 3000; i++) {
        const kind = rng.int(4);
        const ip =
          kind === 0
            ? `2001:db8:1:2:${hex(rng.int(0x10000))}::${hex(1 + rng.int(0xfffe))}` // one /64
            : kind === 1
              ? `2001:db8:2:${hex(rng.int(0x10000))}::1` // one /48
              : kind === 2
                ? `2001:db8:${hex(0x100 + rng.int(0xff00))}:${hex(rng.int(0x10000))}::1` // many /48s
                : `10.${rng.int(256)}.${rng.int(256)}.${rng.int(256)}`; // many /24s
        t.refuse(ip);
        refusals++;
        if (i % 500 === 0) t.clock.advance(rng.int(10_000));
        const st = t.r.stats();
        expect(st.keys, `seed 5103, minute ${minute}`).toBeLessThanOrEqual(500);
        expect(st.summaries, `seed 5103, minute ${minute}`).toBeLessThanOrEqual(2 * Math.ceil(REFUSAL_LINES_PER_MINUTE / 3) + 2);
        expect(st.inFlight).toBeLessThanOrEqual(16);
      }
      await settle();
      // ≤ 60 lines + the summaries of the networks that reached their cap (each needs ≥ 3 lines) + one global line
      expect(t.m.lines.length - before, `seed 5103, minute ${minute}`).toBeLessThanOrEqual(REFUSAL_LINES_PER_MINUTE * 2 + 2 * Math.ceil(REFUSAL_LINES_PER_MINUTE / 3) + 2);
      t.clock.advance(60_000);
    }
    expect(refusals).toBe(30_000);
    expect(t.m.lines.length).toBeLessThan(1500);
  });

  it('a stuck audit log: at most 16 lines wait, every other refusal is counted — never an unbounded chain of promises', async () => {
    const t = setup();
    t.m.state.stuck = true;
    for (let i = 0; i < 10_000; i++) t.refuse(`2001:db8:${hex(i)}::1`);
    await settle();
    expect(t.m.state.calls).toBe(16);
    expect(t.r.stats()).toMatchObject({ inFlight: 16, counted: 10_000 - 16 });
    // minutes pass: the summary cannot be written either; it stays a count
    for (let minute = 0; minute < 5; minute++) {
      t.clock.advance(60_000);
      for (let i = 0; i < 1000; i++) t.refuse(`2001:db8:${hex(20_000 + minute * 1000 + i)}::1`);
      await t.r.flush();
    }
    expect(t.m.state.calls).toBe(16);
    expect(t.r.stats()).toMatchObject({ inFlight: 16, counted: 15_000 - 16 });
    expect(t.r.stats().keys).toBeLessThanOrEqual(10_000);
    // the disk comes back: the lines that waited are written, then one line counts the rest
    t.m.state.stuck = false;
    t.m.unstick();
    await settle();
    expect(t.r.stats().inFlight).toBe(0);
    await t.r.flush();
    expect(t.summaries().map((l) => l.reason)).toEqual(['aggregated: 14984 more refused request(s) since 2026-10-01T12:00:00.000Z']);
    expect(t.r.stats()).toMatchObject({ inFlight: 0, counted: 0 });
  });

  it('backs off while the audit log has a backlog (its room is kept for lines that must be written)', async () => {
    const t = setup({ maxBacklog: 64 });
    t.m.state.backlog = 65;
    for (let i = 0; i < 100; i++) t.refuse(`2001:db8:${hex(i)}::1`);
    await settle();
    expect(t.m.state.calls).toBe(0);
    expect(t.r.stats().counted).toBe(100);
    t.m.state.backlog = 0;
    t.clock.advance(60_000);
    await t.r.flush();
    expect(t.summaries().map((l) => t.countIn(l))).toEqual([100]);
  });

  it('a write that fails is counted into the next summary (and goes to the journal)', async () => {
    const t = setup();
    t.m.state.fail = true;
    t.refuse('198.51.100.7');
    t.refuse('198.51.100.8');
    await settle();
    expect(t.m.lines).toEqual([]);
    expect(t.r.stats().counted).toBe(2);
    expect(t.journal.some((l) => /request-refused.*EIO/.test(l))).toBe(true);
    t.m.state.fail = false;
    t.clock.advance(60_000);
    await t.r.flush();
    expect(t.summaries().map((l) => t.countIn(l))).toEqual([2]);
  });

  it('a summary that finds no room is folded into the global line, never lost', async () => {
    const t = setup();
    for (let i = 0; i < 20; i++) t.refuse(`192.0.2.${i}`);
    await settle();
    expect(t.r.stats()).toMatchObject({ summaries: 1, counted: 15 });
    t.m.state.backlog = 1000;
    t.clock.advance(60_000);
    await t.r.flush();
    expect(t.r.stats()).toMatchObject({ summaries: 0, counted: 15 });
    t.m.state.backlog = 0;
    t.clock.advance(60_000);
    await t.r.flush();
    expect(t.summaries().map((l) => [l.ip, t.countIn(l)])).toEqual([[undefined, 15]]);
  });

  it('close() writes every summary at once and stops the timer', async () => {
    const t = setup();
    for (let i = 0; i < 10; i++) t.refuse(`192.0.2.${i}`);
    for (let i = 0; i < 100; i++) {
      t.refuse(`2001:db8:${hex(i)}::1`);
      await settle();
    }
    expect(t.s.active()).toBe(1);
    await t.r.close();
    expect(t.s.active()).toBe(0);
    expect(t.summaries().map((l) => [l.ip ?? null, t.countIn(l)])).toEqual([
      ['192.0.2.0/24', 5],
      [null, 100 - (REFUSAL_LINES_PER_MINUTE - 5)],
    ]);
    expect(t.r.stats()).toMatchObject({ summaries: 0, counted: 0 });
  });

  it('a clock that goes backwards keeps the minute (no second line, nothing lost)', async () => {
    const t = setup();
    for (let i = 0; i < 6; i++) t.refuse(`192.0.2.${i}`);
    t.clock.advance(-30_000);
    t.refuse('192.0.2.1');
    for (let i = 6; i < 8; i++) t.refuse(`192.0.2.${i}`);
    await settle();
    expect(t.plain()).toHaveLength(5);
    expect(t.r.stats().counted).toBe(3);
  });

  describe('signed-in refusals stay out of the 60 a minute (round 6)', () => {
    const victim = { publicId: 'v'.repeat(22), actor: { id: 7, login: 'victim' } };
    /** 12 attacker /48s, 6 refusals each from different /56s: 5 lines per /48 — the minute's 60. */
    const useUpTheMinute = async (t: ReturnType<typeof setup>) => {
      for (let n = 0; n < 12; n++) {
        for (let i = 0; i < 6; i++) t.refuse(`2001:db8:${hex(0x100 + n)}:${hex(i * 0x100)}::1`);
        await settle(); // requests arrive over time (a burst meets the 16 lines in flight)
      }
    };

    it('an anonymous flood that uses up the ceiling never turns a signed-in refusal into an anonymous count', async () => {
      const t = setup({ maxKeys: 1000 });
      await useUpTheMinute(t);
      expect(t.plain()).toHaveLength(REFUSAL_LINES_PER_MINUTE);
      // the minute is used up: strangers are counted
      for (let i = 0; i < 1000; i++) t.refuse(`2001:db8:${hex(0x1000 + i)}::1`);
      await settle();
      expect(t.plain()).toHaveLength(REFUSAL_LINES_PER_MINUTE);
      t.clock.advance(30_000);
      t.r.refused({ session: victim, ip: '2001:db8:aaaa::7', requestId: 'victim-req', target: '/victim/proj/api/delete', reason: 'fetch-site-same-site' });
      await settle();
      expect(t.plain().at(-1)).toEqual({
        event: 'request-refused',
        actor: { id: 7, login: 'victim' },
        ip: '2001:db8:aaaa::7',
        requestId: 'victim-req',
        target: '/victim/proj/api/delete',
        result: 'refused',
        reason: 'fetch-site-same-site',
      });
      // the global line counts the strangers only (12 refusals over their /48's 5 and 1000 over the ceiling)
      t.clock.advance(60_000);
      await t.r.flush();
      expect(t.summaries().map((l) => [l.ip ?? null, t.countIn(l)])).toEqual(
        expect.arrayContaining([[null, 1000]]),
      );
      expect(t.summaries().reduce((n, l) => n + t.countIn(l), 0)).toBe(1012);
    });

    it('a signed-in line does not use up the strangers\' minute either, and a session still gets one line a minute', async () => {
      const t = setup({ maxKeys: 1000 });
      for (let i = 0; i < 100; i++) {
        t.refuse(`2001:db8:${hex(i)}::1`, 'origin-missing', { publicId: `s${i}`.padEnd(22, 'x'), actor: { id: 100 + i, login: `u${i}` } });
        if (i % 10 === 9) await settle();
      }
      t.refuse(`2001:db8:1::1`, 'origin-missing', { publicId: 's1'.padEnd(22, 'x'), actor: { id: 101, login: 'u1' } }); // a repeat: neither written nor counted
      await settle();
      expect(t.plain()).toHaveLength(100);
      await useUpTheMinute(t);
      expect(t.plain().filter((l) => l.actor === null)).toHaveLength(REFUSAL_LINES_PER_MINUTE);
      expect(t.r.stats().counted).toBe(12);
    });

    it('signed-in lines have their own room: strangers\' lines stuck in flight or a backlog do not hold them back (bounded at 16 in flight)', async () => {
      const t = setup({ maxKeys: 1000 });
      t.m.state.stuck = true;
      for (let i = 0; i < 1000; i++) t.refuse(`2001:db8:${hex(i)}::1`);
      await settle();
      expect(t.r.stats()).toMatchObject({ inFlight: 16, counted: 1000 - 16 });
      t.m.state.backlog = 1000;
      t.r.refused({ session: victim, ip: '2001:db8:aaaa::7', requestId: 'victim-req', target: '/victim/x', reason: 'origin-mismatch' });
      expect(t.r.stats()).toMatchObject({ inFlight: 17, counted: 1000 - 16 });
      // still bounded: 16 signed-in lines in flight at most, the rest counted
      for (let i = 0; i < 40; i++) t.refuse('2001:db8:bbbb::1', 'origin-missing', { publicId: `w${i}`.padEnd(22, 'x'), actor: { id: 200 + i, login: `w${i}` } });
      expect(t.r.stats()).toMatchObject({ inFlight: 32, counted: 1000 - 16 + 25 });
      t.m.state.stuck = false;
      t.m.unstick();
      await settle();
      expect(t.plain().filter((l) => l.actor !== null).map((l) => l.actor!.login)).toEqual(['victim', ...Array.from({ length: 15 }, (_, i) => `w${i}`)]);
    });
  });

  describe('close() waits for its lines in flight (round 6)', () => {
    it('16 stuck writes released during close: then the summaries and the global line are written, nothing goes to the journal', async () => {
      const t = setup({ maxKeys: 1000 });
      for (let i = 0; i < 8; i++) t.refuse(`192.0.2.${i}`); // 5 lines, 3 counted for 192.0.2.0/24
      await settle();
      t.m.state.stuck = true;
      for (let i = 0; i < 1000; i++) t.refuse(`2001:db8:${hex(i)}::1`);
      await settle();
      expect(t.r.stats()).toMatchObject({ inFlight: 16, summaries: 1, counted: 3 + 1000 - 16 });
      let closed = false;
      const closing = t.r.close().then(() => {
        closed = true;
      });
      await settle();
      expect(closed).toBe(false);
      expect(t.summaries()).toEqual([]);
      t.m.state.stuck = false;
      t.m.unstick();
      await closing;
      expect(t.summaries().map((l) => [l.ip ?? null, t.countIn(l)])).toEqual([
        ['192.0.2.0/24', 3],
        [null, 1000 - 16],
      ]);
      expect(t.journal.filter((l) => /could not be audited/.test(l))).toEqual([]);
      expect(t.r.stats()).toMatchObject({ inFlight: 0, summaries: 0, counted: 0 });
      expect(t.s.active()).toBe(0);
    });

    it('a write that fails while close() waits is counted into the global line', async () => {
      const t = setup();
      t.m.state.stuck = true;
      for (let i = 0; i < 20; i++) t.refuse(`2001:db8:${hex(i)}::1`);
      await settle();
      const closing = t.r.close();
      await settle();
      t.m.state.stuck = false;
      // the stuck writes fail now (the disk gave up on them)
      expect(t.m.stuckCount()).toBe(16);
      t.m.failStuck();
      await closing;
      expect(t.summaries().map((l) => t.countIn(l))).toEqual([20]);
      expect(t.journal.filter((l) => /could not be audited/.test(l))).toEqual([]);
    });

    it('waits at most its budget (never more than 2 s): what still has no room goes to the journal', async () => {
      const t = setup();
      t.m.state.stuck = true;
      for (let i = 0; i < 100; i++) t.refuse(`2001:db8:${hex(i)}::1`);
      await settle();
      const closing = t.r.close({ waitMs: 10_000 });
      await settle();
      // one timer: the wait, capped at 2 s
      expect(t.s.pendingMs()).toEqual([2_000]);
      t.s.runAll();
      await closing;
      expect(t.summaries()).toEqual([]);
      expect(t.journal.filter((l) => /could not be audited/.test(l))).toEqual([
        'gateway: 84 refused request(s) since 2026-10-01T12:00:00.000Z could not be audited (request-refused; the audit log was busy)',
      ]);
      expect(t.r.stats().counted).toBe(0);
      // a refusal counted after close goes to the journal at once (no line, no timer will write it)
      t.refuse('203.0.113.9');
      expect(t.journal.at(-1)).toMatch(/^gateway: 1 refused request\(s\) at .* could not be audited \(request-refused; the gateway is closed\)$/);
      expect(t.s.active()).toBe(0);
    });

    it('keeps a slot for the global line: summaries that do not fit are folded into it, never left to the journal', async () => {
      const t = setup({ perMinute: 1000, maxKeys: 1000 });
      // 20 IPv4 /24s, 6 refusals each: 20 summaries of 1 waiting
      for (let n = 0; n < 20; n++) {
        for (let i = 0; i < 6; i++) t.refuse(`10.0.${n}.${i}`);
        await settle();
      }
      t.m.state.stuck = true;
      for (let i = 0; i < 3; i++) t.refuse(`2001:db8:${hex(i)}::1`); // 3 lines stuck in flight
      await settle();
      expect(t.r.stats()).toMatchObject({ summaries: 20, inFlight: 3 });
      t.m.state.stuck = false;
      const closing = t.r.close({ waitMs: 1 });
      t.s.runAll(); // the wait ends with 3 lines still in flight: 13 slots left
      await closing;
      t.m.unstick();
      await settle();
      const s = t.summaries();
      expect(s.filter((l) => l.ip !== undefined)).toHaveLength(12);
      expect(s.filter((l) => l.ip === undefined).map((l) => t.countIn(l))).toEqual([8]);
      expect(t.journal.filter((l) => /could not be audited/.test(l))).toEqual([]);
    });
  });

  describe('other events (round 6): login-refused lines of strangers', () => {
    it('event, summary noun and reason prefix; perClient false: every refusal meets the network caps', async () => {
      const t = setup({ event: 'login-refused', noun: 'callback(s)', reasonPrefix: 'cloud-login-state: ', perClient: false });
      for (let i = 0; i < 1000; i++) t.r.refused({ session: null, ip: '192.0.2.7', reason: 'cloud-login-state: no login cookie' });
      await settle();
      expect(t.m.lines).toEqual(Array.from({ length: 5 }, () => ({ event: 'login-refused', actor: null, ip: '192.0.2.7', result: 'refused', reason: 'cloud-login-state: no login cookie' })));
      t.r.refused({ session: null, ip: '2001:db8:5::1', reason: 'github: access_denied', result: 'failed' });
      await settle();
      expect(t.m.lines.at(-1)).toEqual({ event: 'login-refused', actor: null, ip: '2001:db8:5::1', result: 'failed', reason: 'github: access_denied' });
      t.clock.advance(60_000);
      await t.r.flush();
      expect(t.m.lines.at(-1)).toEqual({
        event: 'login-refused',
        actor: null,
        ip: '192.0.2.0/24',
        result: 'refused',
        reason: 'cloud-login-state: aggregated: 995 more callback(s) from 192.0.2.0/24 in the minute from 2026-10-01T12:00:00.000Z',
      });
    });
  });

  it('a refusal costs O(1) to throttle or count (a flood is cheap)', () => {
    const t = setup({ maxKeys: 10_000 });
    for (let i = 0; i < 100; i++) t.refuse(`2001:db8:${hex(i)}::1`);
    let n = 0;
    const { ms } = cpuMs(() => {
      for (let i = 0; i < 1000; i++) {
        n++;
        t.refuse(`2001:db8:${hex(n & 0xffff)}:${hex(n >> 16)}::1`);
      }
    });
    expect(ms, `${ms} ms per 1000 refusals`).toBeLessThan(40); // ~7 ms alone, ~17 ms in a full parallel run; an O(n) eviction of 10 000 keys costs far more
  });
});
