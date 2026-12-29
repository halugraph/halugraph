import type { AuditEntry } from '../../shared/cloudApi';
import { cpuMs } from '../../shared/testHelpers';
import type { AuditLog } from '../contracts';
import { AuditBusyError, auditBacklog, auditIdle } from './audit';
import { aggregateLoginStarts, LOGIN_START_LINES_PER_MINUTE, LOGIN_STARTS_PER_MINUTE, PASSWORD_REFUSAL_KINDS, SIGNUP_REFUSAL_KINDS } from './loginStartAudit';
import { fakeClock } from './testTimers';

type Written = Omit<AuditEntry, 'prev' | 'ts'>;

function memory(fail: () => boolean = () => false) {
  const lines: Written[] = [];
  const audit: AuditLog = {
    async write(e) {
      if (fail()) throw new Error('EIO');
      lines.push(structuredClone(e));
    },
    read: async () => ({ entries: [] }),
    verify: async () => ({ ok: true, lines: lines.length }),
  };
  return { audit, lines };
}

function scheduler() {
  const pending: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  return {
    pending,
    schedule(fn: () => void, ms: number) {
      const t = { fn, ms, cancelled: false };
      pending.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    /** Run every timer that is still pending. */
    runAll() {
      for (const t of pending.splice(0)) if (!t.cancelled) t.fn();
    },
    active: () => pending.filter((t) => !t.cancelled).length,
  };
}

/** An audit log in memory with a backlog (`pending`), writes that fail with `failWith`, and writes that hang (`stuck`). */
function controlled() {
  const lines: Written[] = [];
  const stuck: (() => void)[] = [];
  const state = { backlog: 0, failWith: null as Error | null, stuck: false, calls: 0 };
  const audit: AuditLog & { pending(): number } = {
    write(e) {
      state.calls++;
      if (state.failWith) return Promise.reject(state.failWith);
      if (state.stuck)
        return new Promise<void>((resolve) =>
          stuck.push(() => {
            lines.push(structuredClone(e));
            resolve();
          }),
        );
      lines.push(structuredClone(e));
      return Promise.resolve();
    },
    read: async () => ({ entries: [] }),
    verify: async () => ({ ok: true, lines: lines.length }),
    pending: () => state.backlog + stuck.length,
  };
  return { audit, lines, state, unstick: () => stuck.splice(0).forEach((f) => f()) };
}

const countIn = (l: Written) => Number(/aggregated: (\d+) more/.exec(l.reason ?? '')?.[1] ?? NaN);

const start = (ip: string, requestId = 'r') => ({ event: 'login-started' as const, actor: null, ip, requestId, result: 'ok' as const });
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('login-started lines are aggregated per network above a threshold (round 4, decision a)', () => {
  it('below the threshold every start is its own line, with its IP and request id', async () => {
    const m = memory();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    for (let i = 0; i < LOGIN_STARTS_PER_MINUTE; i++) await a.write(start(`2001:db8:1:${i}::1`, `req-${i}`));
    expect(m.lines).toHaveLength(LOGIN_STARTS_PER_MINUTE);
    expect(m.lines[0]).toMatchObject({ event: 'login-started', ip: '2001:db8:1:0::1', requestId: 'req-0' });
    expect(LOGIN_STARTS_PER_MINUTE).toBe(5);
  });

  it('10 000 starts from one /48 in a minute write 5 lines, then one summary line with the count', async () => {
    const clock = fakeClock();
    const m = memory();
    const s = scheduler();
    const a = aggregateLoginStarts(m.audit, { clock, log: () => undefined, schedule: s.schedule });
    for (let i = 0; i < 10_000; i++) await a.write(start(`2001:db8:1:${(i % 65536).toString(16)}::${(i % 7) + 1}`));
    expect(m.lines).toHaveLength(5);
    // one timer for the summary, not one per start
    expect(s.active()).toBe(1);
    clock.advance(60_000);
    s.runAll();
    await settle();
    await a.flush();
    expect(m.lines).toHaveLength(6);
    expect(m.lines[5]).toMatchObject({
      event: 'login-started',
      actor: null,
      ip: '2001:db8:1::/48',
      result: 'ok',
      reason: expect.stringMatching(/^aggregated: 9995 more login start\(s\) from 2001:db8:1::\/48 in the minute from 2026-10-01T12:00:00\.000Z$/),
    });
    // the next minute starts again with single lines
    await a.write(start('2001:db8:1:5::1', 'next'));
    expect(m.lines[6]).toMatchObject({ ip: '2001:db8:1:5::1', requestId: 'next' });
  });

  it('the summary of a minute is also written by the next start once the minute is over', async () => {
    const clock = fakeClock();
    const m = memory();
    const a = aggregateLoginStarts(m.audit, { clock, log: () => undefined, schedule: scheduler().schedule });
    for (let i = 0; i < 8; i++) await a.write(start('198.51.100.7'));
    clock.advance(61_000);
    await a.write(start('203.0.113.1'));
    expect(m.lines.map((l) => l.reason ?? l.ip)).toEqual([
      '198.51.100.7',
      '198.51.100.7',
      '198.51.100.7',
      '198.51.100.7',
      '198.51.100.7',
      expect.stringMatching(/^aggregated: 3 more login start\(s\) from 198\.51\.100\.0\/24/),
      '203.0.113.1',
    ]);
  });

  it('every network has its own threshold: IPv6 by /48, IPv4 by /24, anything else by itself', async () => {
    const m = memory();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    for (const ip of ['2001:db8:1::1', '2001:db8:2::1', '192.0.2.1', '192.0.3.1', 'unknown']) for (let i = 0; i < 7; i++) await a.write(start(ip));
    expect(m.lines).toHaveLength(25);
    await a.close();
    expect(m.lines.slice(25).map((l) => [l.ip, l.reason?.replace(/ in the minute.*/, '')])).toEqual([
      ['2001:db8:1::/48', 'aggregated: 2 more login start(s) from 2001:db8:1::/48'],
      ['2001:db8:2::/48', 'aggregated: 2 more login start(s) from 2001:db8:2::/48'],
      ['192.0.2.0/24', 'aggregated: 2 more login start(s) from 192.0.2.0/24'],
      ['192.0.3.0/24', 'aggregated: 2 more login start(s) from 192.0.3.0/24'],
      ['unknown', 'aggregated: 2 more login start(s) from unknown'],
    ]);
  });

  it('close() writes what is counted and cancels its timer; nothing is written after it', async () => {
    const m = memory();
    const s = scheduler();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: s.schedule });
    for (let i = 0; i < 6; i++) await a.write(start('192.0.2.1'));
    await a.close();
    expect(m.lines).toHaveLength(6);
    expect(s.active()).toBe(0);
    s.runAll();
    await settle();
    expect(m.lines).toHaveLength(6);
  });

  it('a log that cannot be written refuses: once a write failed, counted starts are written (and refused) until one works', async () => {
    let failing = false;
    const m = memory(() => failing);
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    for (let i = 0; i < 5; i++) await a.write(start('192.0.2.1'));
    failing = true;
    // the last write worked: counted
    await a.write(start('192.0.2.1'));
    // another network's first start is written: it fails and refuses
    await expect(a.write(start('192.0.3.1'))).rejects.toThrow('EIO');
    // over the threshold, but the log is known broken: written, so its failure refuses the start
    await expect(a.write(start('192.0.2.2'))).rejects.toThrow('EIO');
    failing = false;
    await a.write(start('192.0.2.3'));
    expect(m.lines.at(-1)).toMatchObject({ ip: '192.0.2.3' });
    // the log works again: counted again
    await a.write(start('192.0.2.4'));
    expect(m.lines.at(-1)).toMatchObject({ ip: '192.0.2.3' });
  });

  it('other events pass through unchanged, read and verify too', async () => {
    const m = memory();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    for (let i = 0; i < 20; i++) await a.write({ event: 'login-refused', actor: null, ip: '192.0.2.1', result: 'refused', reason: 'x' });
    expect(m.lines).toHaveLength(20);
    expect(await a.verify()).toEqual({ ok: true, lines: 20 });
    expect(await a.read()).toEqual({ entries: [] });
  });

  it('stays bounded: past maxNetworks the oldest network is summed up and forgotten', async () => {
    const m = memory();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule, maxNetworks: 3 });
    for (let i = 0; i < 6; i++) await a.write(start('192.0.2.1'));
    for (const ip of ['192.0.3.1', '192.0.4.1', '192.0.5.1']) await a.write(start(ip));
    expect(m.lines.find((l) => l.reason !== undefined)).toMatchObject({ ip: '192.0.2.0/24', reason: expect.stringMatching(/^aggregated: 1 more/) });
    expect(a.networks()).toBeLessThanOrEqual(3);
  });

  it('passes the audit log\'s backlog through (pending), so best-effort lines can back off behind the wrapper (round 5)', async () => {
    const m = memory();
    let backlog = 7;
    const inner = Object.assign(m.audit, { pending: () => backlog });
    const a = aggregateLoginStarts(inner, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    expect(auditBacklog(a)).toBe(7);
    backlog = 0;
    expect(auditBacklog(a)).toBe(0);
    expect(auditBacklog(aggregateLoginStarts(memory().audit, { clock: fakeClock(), log: () => undefined }))).toBe(0);
  });

  it('passes the audit log\'s idle() through (the gateway\'s close() waits for the lines in flight behind the wrapper)', async () => {
    const m = memory();
    const order: string[] = [];
    let open!: () => void;
    const held = new Promise<void>((r) => (open = r));
    const inner = Object.assign(m.audit, {
      idle: async () => {
        order.push('asked');
        await held;
      },
    });
    const a = aggregateLoginStarts(inner, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    const idle = auditIdle(a).then(() => order.push('idle'));
    await Promise.resolve();
    expect(order).toEqual(['asked']);
    order.push('released');
    open();
    await idle;
    expect(order).toEqual(['asked', 'released', 'idle']);
    await auditIdle(aggregateLoginStarts(memory().audit, { clock: fakeClock(), log: () => undefined })); // a log without idle(): at once
  });

  it('a counted start costs O(1) (a flood is cheap to count)', async () => {
    const m = memory();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    for (let i = 0; i < 256 * 5; i++) await a.write(start(`10.0.${i & 0xff}.${(i >> 8) + 1}`));
    const before = m.lines.length;
    let n = 0;
    // the counting is synchronous (the promise of a counted start is already settled)
    const { ms } = cpuMs(() => {
      for (let i = 0; i < 1000; i++) void a.write(start(`10.0.${n++ & 0xff}.9`));
    });
    await settle();
    expect(m.lines.length).toBe(before);
    expect(ms, `${ms} ms per 1000 counted starts`).toBeLessThan(10);
  });
});

describe('login-started lines have a global ceiling, and strangers\' callbacks are bounded too (round 6)', () => {
  it('at most 60 login-started lines a minute in all: the rest are counted into one line (no ip), never refused', async () => {
    const clock = fakeClock();
    const m = controlled();
    const s = scheduler();
    const a = aggregateLoginStarts(m.audit, { clock, log: () => undefined, schedule: s.schedule });
    expect(LOGIN_START_LINES_PER_MINUTE).toBe(60);
    // 1000 starts, each from its own /48 (a /38 of a tunnel broker), 6 from each of 4 /24s of them first
    for (let n = 0; n < 4; n++) for (let i = 0; i < 6; i++) await a.write(start(`192.0.${n}.${i}`));
    for (let i = 0; i < 1000; i++) await a.write(start(`2001:db8:${(0x1000 + i).toString(16)}::1`));
    const plain = () => m.lines.filter((l) => l.reason === undefined);
    expect(plain()).toHaveLength(LOGIN_START_LINES_PER_MINUTE);
    clock.advance(60_000);
    s.runAll();
    await settle();
    await a.flush();
    const summaries = m.lines.filter((l) => l.reason !== undefined);
    expect(summaries.map((l) => [l.ip ?? null, countIn(l)])).toEqual([
      ['192.0.0.0/24', 1],
      ['192.0.1.0/24', 1],
      ['192.0.2.0/24', 1],
      ['192.0.3.0/24', 1],
      [null, 1000 - (60 - 20)],
    ]);
    expect(summaries.at(-1)).toEqual({ event: 'login-started', actor: null, result: 'ok', reason: 'aggregated: 960 more login start(s) since 2026-10-01T12:00:00.000Z' });
    // every start is a line or in a count
    expect(plain().length + summaries.reduce((n, l) => n + countIn(l), 0)).toBe(1024);
  });

  it('network summaries stay bounded: a network only reaches its 5 with lines written, so many networks cannot buy one summary each', async () => {
    const clock = fakeClock();
    const m = controlled();
    const a = aggregateLoginStarts(m.audit, { clock, log: () => undefined, schedule: scheduler().schedule });
    for (let i = 0; i < 1000; i++) for (let k = 0; k < 6; k++) await a.write(start(`2001:db8:${(0x1000 + i).toString(16)}::${k + 1}`));
    clock.advance(60_000);
    await a.flush();
    const summaries = m.lines.filter((l) => l.reason !== undefined);
    // 60 lines: 10 networks of 6 starts reach their 5 → at most 12 summaries, and one global line
    expect(summaries.length).toBeLessThanOrEqual(LOGIN_START_LINES_PER_MINUTE / LOGIN_STARTS_PER_MINUTE + 1);
    expect(m.lines.filter((l) => l.reason === undefined).length + summaries.reduce((n, l) => n + countIn(l), 0)).toBe(6000);
  });

  it('backs off while the audit log has a backlog: a start is counted (not refused), a summary without room is folded into the global line', async () => {
    const clock = fakeClock();
    const m = controlled();
    const a = aggregateLoginStarts(m.audit, { clock, log: () => undefined, schedule: scheduler().schedule });
    for (let i = 0; i < 7; i++) await a.write(start('192.0.2.1'));
    m.state.backlog = 65;
    await a.write(start('198.51.100.1'));
    expect(m.lines).toHaveLength(5);
    clock.advance(60_000);
    await a.flush();
    expect(m.lines).toHaveLength(5);
    m.state.backlog = 0;
    clock.advance(60_000);
    await a.flush();
    expect(m.lines.slice(5).map((l) => [l.ip ?? null, countIn(l)])).toEqual([[null, 3]]);
  });

  it('a busy audit log (AuditBusyError) refuses that start but does not turn the counting off; a failed write does', async () => {
    const m = controlled();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    for (let i = 0; i < 5; i++) await a.write(start('192.0.2.1'));
    m.state.failWith = new AuditBusyError('audit: 2000 lines are waiting to be written; this one is refused');
    await expect(a.write(start('192.0.3.1'))).rejects.toThrow(AuditBusyError);
    // still counted while the log is only busy: over its network's 5, no write is even tried
    const calls = m.state.calls;
    for (let i = 0; i < 100; i++) await a.write(start('192.0.2.9'));
    expect(m.state.calls).toBe(calls);
    // a real failure: a start over the threshold is written (and refused) until a write works again
    m.state.failWith = new Error('EIO');
    await expect(a.write(start('192.0.4.1'))).rejects.toThrow('EIO');
    await expect(a.write(start('192.0.2.9'))).rejects.toThrow('EIO');
    expect(m.state.calls).toBe(calls + 2);
  });

  it('strangers\' refused callbacks (login-refused, no actor) are bounded per network and in all, counted into summaries that keep their code', async () => {
    const clock = fakeClock();
    const m = controlled();
    const s = scheduler();
    const a = aggregateLoginStarts(m.audit, { clock, log: () => undefined, schedule: s.schedule });
    const bogus = (ip: string, why = 'no login cookie') => ({ event: 'login-refused' as const, actor: null, ip, requestId: 'cb', result: 'refused' as const, reason: `cloud-login-state: ${why}` });
    // 3 IPv6 /48s, 1000 bogus callbacks each, from fresh /64s
    for (let n = 0; n < 3; n++)
      for (let i = 0; i < 1000; i++) {
        await a.write(bogus(`2001:db8:${n + 1}:${i.toString(16)}::1`));
        if (i % 8 === 0) await settle();
      }
    // a GitHub error (a valid state): a line of its own kind
    await a.write({ event: 'login-refused', actor: null, ip: '203.0.113.5', requestId: 'gh', result: 'refused', reason: 'github: access_denied' });
    // a refusal with an identity is not a stranger's: written as it is
    for (let i = 0; i < 20; i++) await a.write({ event: 'login-refused', actor: { id: 9, login: 'mallory' }, ip: '192.0.2.1', result: 'refused', reason: 'cloud-acl-denied: not listed' });
    await settle();
    const state = m.lines.filter((l) => (l.reason ?? '').startsWith('cloud-login-state: no login cookie'));
    // 3 a minute per /56 (all 1000 /64s of a /48 here share its first /56s): 5 per /48 at most
    expect(state.length).toBeLessThanOrEqual(15);
    expect(m.lines.filter((l) => l.reason === 'github: access_denied')).toHaveLength(1);
    expect(m.lines.filter((l) => l.actor?.login === 'mallory')).toHaveLength(20);
    clock.advance(60_000);
    await a.flush();
    s.runAll();
    await settle();
    const summaries = m.lines.filter((l) => (l.reason ?? '').startsWith('cloud-login-state: aggregated: '));
    expect(summaries.map((l) => l.ip)).toEqual(['2001:db8:1::/48', '2001:db8:2::/48', '2001:db8:3::/48']);
    expect(summaries[0]).toMatchObject({ event: 'login-refused', actor: null, result: 'refused', reason: expect.stringMatching(/^cloud-login-state: aggregated: \d+ more callback\(s\) from 2001:db8:1::\/48 in the minute from 2026-10-01T12:00:00\.000Z$/) });
    expect(state.length + summaries.reduce((n, l) => n + countIn(l), 0)).toBe(3000);
  });

  it('a flood of strangers\' callbacks on a stuck log keeps at most 16 of their lines waiting; a start of a real user still gets its line', async () => {
    const m = controlled();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    m.state.stuck = true;
    for (let i = 0; i < 3000; i++) void a.write({ event: 'login-refused', actor: null, ip: `2001:db8:${(i % 3) + 1}:${(i * 7).toString(16)}::1`, result: 'refused', reason: 'cloud-login-state: no login cookie' });
    for (let i = 0; i < 3000; i++) void a.write({ event: 'login-refused', actor: null, ip: `10.${i & 0xff}.${i >> 8}.1`, result: 'refused', reason: 'github: access_denied' });
    expect(auditBacklog(a)).toBeLessThanOrEqual(32);
    const user = a.write(start('198.51.100.7', 'user'));
    m.state.stuck = false;
    m.unstick();
    await user;
    expect(m.lines.filter((l) => l.event === 'login-started')).toEqual([expect.objectContaining({ ip: '198.51.100.7', requestId: 'user' })]);
  });

  // ~5 ms measured where the budget was set; on a 2012 Xeon E5-2670 (2-way SMT) 15–17 ms, ~21 ms while its SMT
  // siblings are busy (a full parallel run): the budget holds there only on a quiet machine
  it('a counted start or stranger\'s callback costs O(1) (a flood is cheap to count; cpuMs after a JIT warm-up, ~4x headroom: ~5 ms measured)', async () => {
    /** An aggregator past its line limits (100 networks written), and a flood: 500 starts and 500 callbacks of new networks a call. */
    const flooded = async () => {
      const m = controlled();
      const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
      for (let i = 0; i < 100; i++) {
        await a.write(start(`2001:db8:${(0x1000 + i).toString(16)}::1`));
        await a.write({ event: 'login-refused', actor: null, ip: `2001:db8:${(0x1000 + i).toString(16)}::1`, result: 'refused', reason: 'cloud-login-state: no login cookie' });
        await settle();
      }
      let n = 0;
      const flood = () => {
        for (let i = 0; i < 500; i++) {
          n++;
          const ip = `2001:db8:${(0x2000 + (n & 0xfff)).toString(16)}:${(n >> 12).toString(16)}::1`;
          void a.write(start(ip));
          void a.write({ event: 'login-refused', actor: null, ip, result: 'refused', reason: 'cloud-login-state: no login cookie' });
        }
      };
      return { m, flood };
    };
    // the JIT warm-up, on an aggregator of its own (the measured one keeps counting new networks): this path takes
    // ~5–10 calls to reach its steady state, more than cpuMs's one warm-up call, and on a loaded machine V8's
    // background compiler is starved — the best of 5 would then still count the tier-up (measured on that Xeon:
    // 18 ms cold against 15–17 warm, under load 24 against 21)
    const warm = await flooded();
    for (let i = 0; i < 20; i++) warm.flood();
    const { m, flood } = await flooded();
    const before = m.lines.length;
    const { ms } = cpuMs(flood);
    await settle();
    expect(m.lines.length).toBe(before);
    expect(ms, `${ms} ms per 500 counted starts and 500 counted callbacks`).toBeLessThan(20);
  });

  it('close() writes the callbacks\' summaries too, and later lines are written one each', async () => {
    const m = controlled();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    for (let i = 0; i < 9; i++) {
      await a.write({ event: 'login-refused', actor: null, ip: `192.0.2.${i}`, result: 'refused', reason: 'cloud-login-state: state does not match' });
      await settle();
    }
    await a.close();
    expect(m.lines.map((l) => l.reason)).toEqual([
      ...Array.from({ length: 5 }, () => 'cloud-login-state: state does not match'),
      'cloud-login-state: aggregated: 4 more callback(s) from 192.0.2.0/24 in the minute from 2026-10-01T12:00:00.000Z',
    ]);
    await a.write({ event: 'login-refused', actor: null, ip: '192.0.2.77', result: 'refused', reason: 'cloud-login-state: no login cookie' });
    expect(m.lines.at(-1)).toMatchObject({ ip: '192.0.2.77', reason: 'cloud-login-state: no login cookie' });
  });
});

describe('strangers\' password sign-ins (auth: password, spec §13.3): bounded like strangers\' callbacks, each kind on its own', () => {
  const settle = () => new Promise((r) => setImmediate(r));

  it('cloud-password-wrong, cloud-rate-limited and cloud-acl-invalid lines without an actor: 5 per /24 a minute, then one summary that keeps the kind', async () => {
    expect([...PASSWORD_REFUSAL_KINDS]).toEqual(['cloud-password-wrong: ', 'cloud-rate-limited: ', 'cloud-acl-invalid: ', 'cloud-accounts-unavailable: ']);
    const m = memory();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    for (let i = 0; i < 9; i++) {
      await a.write({ event: 'login-refused', actor: null, ip: `192.0.2.${i}`, result: 'refused', reason: 'cloud-password-wrong: alice' });
      await a.write({ event: 'login-refused', actor: null, ip: `192.0.2.${i}`, result: 'refused', reason: 'cloud-rate-limited: too many failed sign-ins for alice' });
      await settle();
    }
    await a.write({ event: 'login-refused', actor: null, ip: '198.51.100.1', result: 'refused', reason: 'cloud-acl-invalid: the ACL is invalid' });
    await settle();
    await a.close();
    const reasons = m.lines.map((l) => l.reason);
    expect(reasons.filter((r) => r === 'cloud-password-wrong: alice')).toHaveLength(5);
    expect(reasons.filter((r) => r === 'cloud-rate-limited: too many failed sign-ins for alice')).toHaveLength(5);
    expect(reasons).toContain('cloud-password-wrong: aggregated: 4 more sign-in attempt(s) from 192.0.2.0/24 in the minute from 2026-10-01T12:00:00.000Z');
    expect(reasons).toContain('cloud-rate-limited: aggregated: 4 more sign-in attempt(s) from 192.0.2.0/24 in the minute from 2026-10-01T12:00:00.000Z');
    expect(reasons).toContain('cloud-acl-invalid: the ACL is invalid');
  });

  it("(sign-up) strangers' signup-refused lines are bounded per kind, apart from the sign-in's; a refusal after a valid key is written as it is", async () => {
    const m = memory();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    for (const kind of SIGNUP_REFUSAL_KINDS)
      for (let i = 0; i < 9; i++) {
        await a.write({ event: 'signup-refused', actor: null, ip: `192.0.2.${i}`, result: 'refused', reason: `${kind}x` });
        await settle();
      }
    for (let i = 0; i < 9; i++) await a.write({ event: 'signup-refused', actor: null, ip: '192.0.2.1', result: 'refused', reason: 'cloud-login-taken: CD-Key friends-1 #17' });
    await a.write({ event: 'login-refused', actor: null, ip: '192.0.2.1', result: 'refused', reason: 'cloud-rate-limited: alice' });
    await settle();
    await a.close();
    const of = (reason: string, event = 'signup-refused') => m.lines.filter((l) => l.event === event && l.reason === reason).length;
    for (const kind of SIGNUP_REFUSAL_KINDS) {
      expect(of(`${kind}x`), kind).toBe(5);
      expect(of(`${kind}aggregated: 4 more sign-up attempt(s) from 192.0.2.0/24 in the minute from 2026-10-01T12:00:00.000Z`), kind).toBe(1);
    }
    expect(of('cloud-login-taken: CD-Key friends-1 #17')).toBe(9);
    expect(of('cloud-rate-limited: alice', 'login-refused')).toBe(1);
  });

  it('a password refusal with an actor (a known user) is written as it is', async () => {
    const m = memory();
    const a = aggregateLoginStarts(m.audit, { clock: fakeClock(), log: () => undefined, schedule: scheduler().schedule });
    for (let i = 0; i < 9; i++) await a.write({ event: 'login-refused', actor: { id: 2 ** 50 + 1, login: 'alice' }, ip: '192.0.2.1', result: 'refused', reason: 'cloud-acl-denied: revoked' });
    expect(m.lines).toHaveLength(9);
    await a.close();
  });
});
