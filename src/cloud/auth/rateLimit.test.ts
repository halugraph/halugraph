import fs from 'node:fs';
import path from 'node:path';
import { cpuMs, makeRng } from '../../shared/testHelpers';
import type { RateBucket } from '../contracts';
import { createRateLimiter, ipHierarchy, ipRateKey, LOGIN_PREFIX_RULES, RATE_RULES, takeLevels } from './rateLimit';
import { fakeClock } from './testTimers';

describe('rate limits (spec §13.3)', () => {
  it('has the numbers of the spec', () => {
    const perWindow = (b: RateBucket, windowSec: number) => RATE_RULES[b].refillPerSec * windowSec;
    expect(RATE_RULES.login.capacity).toBe(20);
    expect(perWindow('login', 600)).toBeCloseTo(20);
    // no global login bucket (round 4): the name stays in the contract, nothing takes from it
    for (const f of ['routes.ts', 'loginRecords.ts', 'loginStartAudit.ts']) expect(fs.readFileSync(path.join(__dirname, f), 'utf8')).not.toContain(`'login-global'`);
    expect(RATE_RULES['login-refused'].capacity).toBe(5);
    expect(perWindow('login-refused', 600)).toBeCloseTo(5);
    expect(RATE_RULES.api).toMatchObject({ capacity: 200, refillPerSec: 50 });
    expect(RATE_RULES['not-found'].capacity).toBe(120);
    expect(perWindow('not-found', 60)).toBeCloseTo(120);
    expect(RATE_RULES.preview.capacity).toBe(600);
    expect(perWindow('preview', 60)).toBeCloseTo(600);
    expect(RATE_RULES.ws.capacity).toBe(32);
  });

  it('allows a burst up to the capacity, then answers with Retry-After', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    for (let i = 0; i < 20; i++) expect(rl.take('login', '203.0.113.7')).toEqual({ ok: true });
    const r = rl.take('login', '203.0.113.7');
    expect(r.ok).toBe(false);
    // one token every 30 s
    expect(r.ok === false && r.retryAfterSec).toBe(30);
    clock.advance(29_000);
    expect(rl.take('login', '203.0.113.7').ok).toBe(false);
    clock.advance(1_000);
    expect(rl.take('login', '203.0.113.7').ok).toBe(true);
    expect(rl.take('login', '203.0.113.7').ok).toBe(false);
  });

  it('keeps keys and buckets apart', () => {
    const rl = createRateLimiter(fakeClock());
    for (let i = 0; i < 5; i++) expect(rl.take('login-refused', '1').ok).toBe(true);
    expect(rl.take('login-refused', '1').ok).toBe(false);
    expect(rl.take('login-refused', '2').ok).toBe(true);
    expect(rl.take('login', '1').ok).toBe(true);
  });

  it('refills fully after the window and never above the capacity', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    for (let i = 0; i < 5; i++) rl.take('login-refused', 'x');
    clock.advance(10 * 60_000 * 10);
    let n = 0;
    while (rl.take('login-refused', 'x').ok) n++;
    expect(n).toBe(5);
  });

  it('a clock that goes backwards never adds tokens', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    for (let i = 0; i < 5; i++) rl.take('login-refused', 'x');
    clock.advance(-3_600_000);
    expect(rl.take('login-refused', 'x').ok).toBe(false);
  });

  it('api: 50 per second with a burst of 200', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    let n = 0;
    while (rl.take('api', 's').ok) n++;
    expect(n).toBe(200);
    clock.advance(1000);
    n = 0;
    while (rl.take('api', 's').ok) n++;
    expect(n).toBe(50);
  });

  it('stays bounded in memory under many keys (seeded)', () => {
    const seed = 7101;
    const rng = makeRng(seed);
    const clock = fakeClock();
    const rl = createRateLimiter(clock, { maxKeys: 1000 });
    for (let i = 0; i < 20_000; i++) {
      rl.take('not-found', `10.${rng.int(256)}.${rng.int(256)}.${rng.int(256)}`);
      if (i % 100 === 0) clock.advance(rng.int(5000));
    }
    expect(rl.size(), `seed ${seed}`).toBeLessThanOrEqual(1000);
  });

  it('caps the key length so a huge key cannot grow memory', () => {
    const rl = createRateLimiter(fakeClock());
    const long = 'k'.repeat(10_000);
    for (let i = 0; i < 120; i++) rl.take('not-found', long);
    expect(rl.take('not-found', long + 'different-suffix').ok).toBe(false);
  });

  it('at the key cap a new key costs O(1), not a pass over every bucket (finding #29)', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock, { maxKeys: 50_000 });
    // 50 000 buckets that are not full (each took a token): nothing can be dropped as idle
    for (let i = 0; i < 50_000; i++) rl.take('not-found', `k${i}`);
    expect(rl.size()).toBe(50_000);
    let n = 0;
    const { ms } = cpuMs(() => {
      for (let i = 0; i < 100; i++) rl.take('not-found', `new${n++}`);
    });
    expect(rl.size()).toBeLessThanOrEqual(50_000);
    // a full pass over 50 000 buckets per new key is ~0.5 ms each (≥ 50 ms per 100 keys); O(1) is microseconds
    expect(ms, `${ms} ms per 100 new keys`).toBeLessThan(5);
  });

  it('at the key cap the least recently used bucket goes first (an attacker cannot evict an active client)', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock, { maxKeys: 100 });
    for (let i = 0; i < 20; i++) rl.take('login', 'victim');
    expect(rl.take('login', 'victim').ok).toBe(false);
    for (let i = 0; i < 99; i++) rl.take('login', `a${i}`);
    rl.take('login', 'victim'); // used again: now the newest
    for (let i = 0; i < 50; i++) rl.take('login', `b${i}`);
    expect(rl.take('login', 'victim').ok).toBe(false);
  });
});

describe('per-IP buckets key IPv6 clients by their /64 (D10, finding #2)', () => {
  it('ipRateKey: IPv4 as is, IPv6 cut to its /64 in one spelling, IPv4-mapped as IPv4, anything else as is', () => {
    expect(ipRateKey('198.51.100.7')).toBe('198.51.100.7');
    expect(ipRateKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(ipRateKey('2001:DB8:1:2:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(ipRateKey('2001:0db8:0001:0002:0000:0000:0000:00dc')).toBe('2001:db8:1:2::/64');
    expect(ipRateKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipRateKey('::1')).toBe('0:0:0:0::/64');
    expect(ipRateKey('::')).toBe('0:0:0:0::/64');
    expect(ipRateKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(ipRateKey('64:ff9b:1:2::192.0.2.1')).toBe('64:ff9b:1:2::/64');
    expect(ipRateKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(ipRateKey('unknown')).toBe('unknown');
    expect(ipRateKey('')).toBe('');
    expect(ipRateKey('2001:db8::1::2')).toBe('2001:db8::1::2');
  });

  it('200 login starts from one /64 (a new interface id each time) share one bucket and leave other clients alone', () => {
    const rl = createRateLimiter(fakeClock());
    let ok = 0;
    for (let i = 1; i <= 220; i++) if (rl.take('login', `2001:db8:1:2::${i.toString(16)}`).ok) ok++;
    expect(ok).toBe(20);
    expect(rl.take('login', '2001:db8:1:3::1').ok).toBe(true);
    expect(rl.take('login', '198.51.100.7').ok).toBe(true);
  });

  it('not-found and preview are keyed by /64 too; buckets keyed by session or GitHub id are not touched', () => {
    const rl = createRateLimiter(fakeClock());
    for (let i = 0; i < 120; i++) expect(rl.take('not-found', `2001:db8:9:9::${i + 1}`).ok).toBe(true);
    expect(rl.take('not-found', '2001:db8:9:9::ffff').ok).toBe(false);
    for (let i = 0; i < 600; i++) rl.take('preview', `2001:db8:7:7:${i.toString(16)}::1`);
    expect(rl.take('preview', '2001:db8:7:7::abcd').ok).toBe(false);
    // ws / api / login-refused keys are opaque (a session id may contain colons only by accident)
    for (let i = 0; i < 5; i++) expect(rl.take('login-refused', `2001:db8::${i + 1}`).ok).toBe(true);
    expect(rl.take('login-refused', '2001:db8::99').ok).toBe(true);
  });
});


describe('login buckets are hierarchical: /64 → /56 → /48, IPv4 → /24, no global bucket (round 4, decision a)', () => {
  it('ipHierarchy: the prefixes of an address, widest first, in one spelling', () => {
    expect(ipHierarchy('2001:DB8:1:2ff::1')).toEqual([
      { level: 'v6/48', key: '2001:db8:1::/48' },
      { level: 'v6/56', key: '2001:db8:1:200::/56' },
      { level: 'v6/64', key: '2001:db8:1:2ff::/64' },
    ]);
    expect(ipHierarchy('2001:0db8:0001:0002:0000:0000:0000:00dc').map((p) => p.key)).toEqual(['2001:db8:1::/48', '2001:db8:1:0::/56', '2001:db8:1:2::/64']);
    expect(ipHierarchy('198.51.100.7')).toEqual([
      { level: 'v4/24', key: '198.51.100.0/24' },
      { level: 'v4', key: '198.51.100.7' },
    ]);
    expect(ipHierarchy('::ffff:198.51.100.7').map((p) => p.key)).toEqual(['198.51.100.0/24', '198.51.100.7']);
    expect(ipHierarchy('unknown')).toEqual([{ level: 'other', key: 'unknown' }]);
    // the narrowest key is the one ipRateKey gives
    for (const ip of ['2001:db8:1:2::1', '198.51.100.7', 'fe80::1%eth0', 'unknown']) expect(ipHierarchy(ip).at(-1)!.key).toBe(ipRateKey(ip));
  });

  it('has the aggregate numbers: /56 200 and /48 1000 per 10 min, IPv4 /24 200 per 10 min', () => {
    expect(LOGIN_PREFIX_RULES['v6/56']).toMatchObject({ capacity: 200 });
    expect(LOGIN_PREFIX_RULES['v6/48']).toMatchObject({ capacity: 1000 });
    expect(LOGIN_PREFIX_RULES['v4/24']).toMatchObject({ capacity: 200 });
    for (const r of Object.values(LOGIN_PREFIX_RULES)) expect(r!.refillPerSec * 600).toBeCloseTo(r!.capacity);
  });

  it('21 /64s of one /56 get 200 together; the /56 next door and other networks are not touched', () => {
    const rl = createRateLimiter(fakeClock());
    let ok = 0;
    for (let n = 0; n < 21; n++) for (let i = 0; i < 20; i++) if (rl.take('login', `2001:db8:1:1${n.toString(16).padStart(2, '0')}::${i + 1}`).ok) ok++;
    expect(ok).toBe(200);
    expect(rl.take('login', '2001:db8:1:1ff::1').ok).toBe(false);
    expect(rl.take('login', '2001:db8:1:200::1').ok).toBe(true);
    expect(rl.take('login', '2001:db8:2:100::1').ok).toBe(true);
    expect(rl.take('login', '198.51.100.7').ok).toBe(true);
  });

  it('a /48 gets 1000 per 10 min however many /56s it uses', () => {
    const rl = createRateLimiter(fakeClock());
    let ok = 0;
    for (let s = 0; s < 256; s++) for (let i = 0; i < 10; i++) if (rl.take('login', `2001:db8:5:${(s << 8).toString(16)}::${i + 1}`).ok) ok++;
    expect(ok).toBe(1000);
    expect(rl.take('login', '2001:db8:6::1').ok).toBe(true);
  });

  it('11 addresses of one IPv4 /24 get 200 together; another /24 is not touched', () => {
    const rl = createRateLimiter(fakeClock());
    let ok = 0;
    for (let a = 1; a <= 11; a++) for (let i = 0; i < 20; i++) if (rl.take('login', `192.0.2.${a}`).ok) ok++;
    expect(ok).toBe(200);
    expect(rl.take('login', '192.0.3.1').ok).toBe(true);
  });

  it('a refused request takes nothing from the aggregates: one spent /64 hammering cannot drain its /56 or /48', () => {
    const rl = createRateLimiter(fakeClock());
    for (let i = 0; i < 10_000; i++) rl.take('login', '2001:db8:1:100::1');
    let ok = 0;
    for (let n = 1; n < 10; n++) for (let i = 0; i < 20; i++) if (rl.take('login', `2001:db8:1:1${n.toString(16).padStart(2, '0')}::1`).ok) ok++;
    expect(ok).toBe(180);
  });

  it('answers the longest wait of the buckets that refused', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    for (let n = 0; n < 10; n++) for (let i = 0; i < 20; i++) rl.take('login', `2001:db8:1:1${n.toString(16).padStart(2, '0')}::1`);
    // the /56 is spent (200), a fresh /64 in it still has 20: the /56 refuses — one token every 3 s
    const r = rl.take('login', '2001:db8:1:1aa::1');
    expect(r).toEqual({ ok: false, retryAfterSec: 3 });
    clock.advance(3000);
    expect(rl.take('login', '2001:db8:1:1aa::1').ok).toBe(true);
  });

  it('an attacker cycling /64s past the key cap (spent buckets evicted, back full) still gets no more than its /48 allows', () => {
    const rl = createRateLimiter(fakeClock(), { maxKeys: 64 });
    let ok = 0;
    for (let round = 0; round < 3; round++)
      for (let s = 0; s < 256; s++) for (let i = 0; i < 20; i++) if (rl.take('login', `2001:db8:7:${((s << 8) | round).toString(16)}::1`).ok) ok++;
    expect(ok).toBe(1000);
    expect(rl.size()).toBeLessThanOrEqual(3 * 64);
  });

  it('only login has aggregates: not-found and preview stay per /64 or address', () => {
    const rl = createRateLimiter(fakeClock());
    let ok = 0;
    for (let a = 1; a <= 3; a++) for (let i = 0; i < 120; i++) if (rl.take('not-found', `192.0.2.${a}`).ok) ok++;
    expect(ok).toBe(360);
  });

  it('the old global bucket is gone from the login path: no rule outside the per-prefix ones refuses 1 000 networks', () => {
    const rl = createRateLimiter(fakeClock());
    let ok = 0;
    for (let n = 0; n < 1000; n++) for (let i = 0; i < 2; i++) if (rl.take('login', `10.${n >> 8}.${n & 0xff}.1`).ok) ok++;
    expect(ok).toBe(2000);
  });
});

describe('a callback with a valid login record takes only its own token (round 5, neighbour lockout)', () => {
  it("'own' takes the /64 or IPv4 address only; 'networks' takes the aggregates only; together they are one 'all'", () => {
    const rl = createRateLimiter(fakeClock());
    // drain the /24 with 11 addresses (200 tokens)
    for (let a = 1; a <= 11; a++) for (let i = 0; i < 20; i++) rl.take('login', `192.0.2.${a}`);
    expect(rl.take('login', '192.0.2.250').ok).toBe(false);
    expect(rl.takeLevels('login', '192.0.2.250', 'networks').ok).toBe(false);
    // a neighbour's own address still has its 20
    for (let i = 0; i < 20; i++) expect(rl.takeLevels('login', '192.0.2.250', 'own').ok, `own ${i}`).toBe(true);
    expect(rl.takeLevels('login', '192.0.2.250', 'own')).toEqual({ ok: false, retryAfterSec: 30 });
    // 'own' never touches the aggregates: another /64 of a /56 keeps the whole /56
    const v6 = createRateLimiter(fakeClock());
    for (let n = 0; n < 50; n++) for (let i = 0; i < 20; i++) v6.takeLevels('login', `2001:db8:1:1${n.toString(16).padStart(2, '0')}::1`, 'own');
    let ok = 0;
    for (let n = 0; n < 10; n++) for (let i = 0; i < 20; i++) if (v6.take('login', `2001:db8:1:1${(n + 100).toString(16)}::1`).ok) ok++;
    expect(ok).toBe(200);
    // 'networks' takes from the /56 and /48, never from the /64
    const v6b = createRateLimiter(fakeClock());
    for (let i = 0; i < 200; i++) expect(v6b.takeLevels('login', '2001:db8:2:100::1', 'networks').ok).toBe(true);
    expect(v6b.takeLevels('login', '2001:db8:2:100::1', 'networks').ok).toBe(false);
    expect(v6b.takeLevels('login', '2001:db8:2:100::1', 'own').ok).toBe(true);
    expect(v6b.take('login', '2001:db8:2:100::1').ok).toBe(false);
    // 'networks' of a key that has no aggregate (unknown, a non-IP bucket) takes nothing
    expect(v6b.takeLevels('login', 'unknown', 'networks').ok).toBe(true);
    expect(v6b.takeLevels('api', 'p'.repeat(22), 'networks').ok).toBe(true);
  });

  it('takeLevels(limiter, …) falls back to a limiter without levels: own → its take, networks → nothing', () => {
    const calls: string[] = [];
    const plain = { take: (b: RateBucket, k: string) => (calls.push(`${b} ${k}`), { ok: true as const }) };
    expect(takeLevels(plain, 'login', '192.0.2.1', 'own').ok).toBe(true);
    expect(takeLevels(plain, 'login', '192.0.2.1', 'networks').ok).toBe(true);
    expect(calls).toEqual(['login 192.0.2.1']);
    const rl = createRateLimiter(fakeClock());
    for (let i = 0; i < 20; i++) takeLevels(rl, 'login', '192.0.2.9', 'own');
    expect(takeLevels(rl, 'login', '192.0.2.9', 'own').ok).toBe(false);
    expect(takeLevels(rl, 'login', '192.0.2.10', 'own').ok).toBe(true);
  });
});
