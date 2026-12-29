import fs from 'node:fs';
import path from 'node:path';
import { cpuMs, makeRng } from '../../shared/testHelpers';
import type { RateBucket } from '../contracts';
import {
  createFailureLimiter,
  createRateLimiter,
  createSuccessLimiter,
  failureNetwork,
  ipHierarchy,
  ipRateKey,
  LOGIN_PREFIX_RULES,
  PASSWORD_FAILURE_LOGIN_RULE,
  PASSWORD_FAILURE_RULE,
  PASSWORD_SUCCESS_RULE,
  RATE_RULES,
  refundLevels,
  SITE_BYTES_PREFIX_RULES,
  SITE_PREFIX_RULES,
  takeLevels,
} from './rateLimit';
import { fakeClock } from './testTimers';

describe('rate limits (spec §13.3)', () => {
  it('has the numbers of the spec', () => {
    const perWindow = (b: RateBucket, windowSec: number) => RATE_RULES[b].refillPerSec * windowSec;
    expect(RATE_RULES.login.capacity).toBe(20);
    expect(perWindow('login', 600)).toBeCloseTo(20);
    // no global login bucket (round 4): the name stays in the contract, nothing takes from it
    for (const f of ['routes.ts', 'loginRecords.ts', 'loginStartAudit.ts']) expect(fs.readFileSync(path.join(__dirname, f), 'utf8')).not.toContain(`'login-global'`);
    expect(RATE_RULES['login-refused'].capacity).toBe(5);
    expect(RATE_RULES['signup-key'].capacity).toBe(20);
    expect(perWindow('signup-key', 3600)).toBeCloseTo(20);
    expect(perWindow('login-refused', 600)).toBeCloseTo(5);
    expect(RATE_RULES.api).toMatchObject({ capacity: 200, refillPerSec: 50 });
    expect(RATE_RULES['not-found'].capacity).toBe(120);
    expect(perWindow('not-found', 60)).toBeCloseTo(120);
    expect(RATE_RULES.preview.capacity).toBe(600);
    expect(perWindow('preview', 60)).toBeCloseTo(600);
    expect(RATE_RULES.ws.capacity).toBe(32);
    // preview hand-offs and completions (spec §13.7 Preview access): 30 a minute per session, burst 30
    expect(RATE_RULES['preview-handoff'].capacity).toBe(30);
    expect(perWindow('preview-handoff', 60)).toBeCloseTo(30);
  });

  it('assistants (spec §13.19): the numbers, and networks counted by their /64 with wider groups above', () => {
    const rate = (b: RateBucket, windowSec: number) => [RATE_RULES[b].capacity, Math.round(RATE_RULES[b].refillPerSec * windowSec)];
    expect(rate('assistant-authorize', 600)).toEqual([60, 60]);
    expect(rate('assistant-register', 600)).toEqual([60, 60]);
    expect(rate('assistant-unknown', 600)).toEqual([300, 300]);
    expect(rate('assistant-refresh', 600)).toEqual([30, 30]);
    expect(rate('assistant-call', 60)).toEqual([60, 60]);
    expect(rate('assistant-user', 60)).toEqual([120, 120]);
    const rl = createRateLimiter(fakeClock());
    for (let i = 0; i < 300; i++) expect(rl.take('assistant-unknown', `2001:db8::${i.toString(16)}`).ok).toBe(true);
    expect(rl.take('assistant-unknown', '2001:db8::ffff').ok).toBe(false);
    expect(rl.take('assistant-unknown', '2001:db8:0:1::1').ok).toBe(true);
    // a connection id is a key as it is
    for (let i = 0; i < 60; i++) expect(rl.take('assistant-call', '2001:db8::1').ok).toBe(true);
    expect(rl.take('assistant-call', '2001:db8::2').ok).toBe(true);
  });

  it('preview-handoff is keyed by the session as given (not an IP bucket) and shared by everything that takes it', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    for (let i = 0; i < 30; i++) expect(rl.take('preview-handoff', 'sess-a').ok).toBe(true);
    const r = rl.take('preview-handoff', 'sess-a');
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.retryAfterSec).toBe(2);
    expect(rl.take('preview-handoff', 'sess-b').ok).toBe(true);
    expect(rl.take('preview', 'sess-a').ok).toBe(true);
    clock.advance(2_000);
    expect(rl.take('preview-handoff', 'sess-a').ok).toBe(true);
    // keys that would share a /64 as client IPs stay apart: a session id is never cut to a network
    for (let i = 0; i < 30; i++) expect(rl.take('preview-handoff', '2001:db8::1').ok).toBe(true);
    expect(rl.take('preview-handoff', '2001:db8::2').ok).toBe(true);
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

describe('published sites (spec §13.13): the site, site-bytes and publish buckets, and take with a cost', () => {
  it('has the numbers of the spec', () => {
    expect(RATE_RULES.site).toEqual({ capacity: 1200, refillPerSec: 20 });
    expect(RATE_RULES['site-bytes']).toEqual({ capacity: 512, refillPerSec: 2 });
    expect(RATE_RULES.publish.capacity).toBe(3);
    expect(1 / RATE_RULES.publish.refillPerSec).toBeCloseTo(360);
  });

  it('site and site-bytes are keyed by client IP (an IPv6 client by its /64); publish by the key as given', () => {
    const rl = createRateLimiter(fakeClock());
    for (let i = 0; i < 1200; i++) expect(rl.take('site', `2001:db8:5:5::${(i + 1).toString(16)}`).ok).toBe(true);
    expect(rl.take('site', '2001:db8:5:5::ffff').ok).toBe(false);
    expect(rl.take('site', '2001:db8:5:6::1').ok).toBe(true);
    expect(rl.take('site-bytes', '2001:db8:6:6::1', 512).ok).toBe(true);
    expect(rl.take('site-bytes', '2001:db8:6:6::2', 1).ok).toBe(false);
    for (let i = 0; i < 3; i++) expect(rl.take('publish', `2001:db8::${i + 1}`).ok).toBe(true);
    expect(rl.take('publish', '2001:db8::99').ok).toBe(true);
  });

  it('publish: 3 at once, then one per 6 minutes', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    for (let i = 0; i < 3; i++) expect(rl.take('publish', '42').ok).toBe(true);
    const r = rl.take('publish', '42');
    expect(r).toEqual({ ok: false, retryAfterSec: 360 });
    clock.advance(359_000);
    expect(rl.take('publish', '42').ok).toBe(false);
    clock.advance(1_000);
    expect(rl.take('publish', '42').ok).toBe(true);
    expect(rl.take('publish', '42').ok).toBe(false);
  });

  it('a cost is taken whole; fractions work; cost 1 is the default', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    expect(rl.take('site-bytes', '198.51.100.1', 500.5).ok).toBe(true);
    expect(rl.take('site-bytes', '198.51.100.1', 11.5).ok).toBe(true); // 0 left
    expect(rl.take('site-bytes', '198.51.100.1', 0.001)).toEqual({ ok: false, retryAfterSec: 1 });
    clock.advance(1_000); // +2
    expect(rl.take('site-bytes', '198.51.100.1', 2.5).ok).toBe(false);
    expect(rl.take('site-bytes', '198.51.100.1', 2).ok).toBe(true);
    expect(rl.take('site-bytes', '198.51.100.1').ok).toBe(false);
    clock.advance(500);
    expect(rl.take('site-bytes', '198.51.100.1').ok).toBe(true);
  });

  it('a cost above the capacity passes once the bucket is full and leaves a debt the refill pays first', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    const ip = '203.0.113.9';
    expect(rl.take('site-bytes', ip, 1024).ok).toBe(true); // a 1 GiB file from a full bucket: 512 − 1024 = −512
    const r = rl.take('site-bytes', ip, 1);
    expect(r).toEqual({ ok: false, retryAfterSec: 257 }); // (1 + 512) / 2 per second
    clock.advance(256_000);
    expect(rl.take('site-bytes', ip, 1).ok).toBe(false);
    clock.advance(1_000);
    expect(rl.take('site-bytes', ip, 1).ok).toBe(true);
    // another big one waits until the bucket is full again
    expect(rl.take('site-bytes', ip, 1024)).toEqual({ ok: false, retryAfterSec: 256 });
  });

  it('a refused take costs nothing; cost 0 passes unless the bucket is in debt', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    expect(rl.take('site-bytes', '198.51.100.2', 600).ok).toBe(true);
    expect(rl.take('site-bytes', '198.51.100.2', 0).ok).toBe(false);
    clock.advance(44_000); // −88 + 88 = 0
    expect(rl.take('site-bytes', '198.51.100.2', 0).ok).toBe(true);
    expect(rl.take('site-bytes', '198.51.100.2', 1).ok).toBe(false);
    expect(rl.take('site-bytes', '198.51.100.3', 0).ok).toBe(true);
  });

  it('refuses a cost that is not a finite number ≥ 0 (a programming error)', () => {
    const rl = createRateLimiter(fakeClock());
    for (const cost of [-1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => rl.take('site-bytes', '198.51.100.4', cost)).toThrow(RangeError);
  });
});

describe('published sites: site and site-bytes have network aggregates like login (an IPv6 /48 is not 65 536 budgets)', () => {
  it('has the aggregate numbers: ×4 a client per IPv6 /56, ×10 per /48 and per IPv4 /24', () => {
    expect(SITE_PREFIX_RULES).toEqual({ 'v6/56': { capacity: 4800, refillPerSec: 80 }, 'v6/48': { capacity: 12_000, refillPerSec: 200 }, 'v4/24': { capacity: 12_000, refillPerSec: 200 } });
    expect(SITE_BYTES_PREFIX_RULES).toEqual({ 'v6/56': { capacity: 2048, refillPerSec: 8 }, 'v6/48': { capacity: 5120, refillPerSec: 20 }, 'v4/24': { capacity: 5120, refillPerSec: 20 } });
  });

  it('one /48 rotating 200 of its /64s (in many /56s) at one instant gets its /48 budget, not 200 budgets (requests and MiB)', () => {
    const rl = createRateLimiter(fakeClock());
    let mib = 0;
    let req = 0;
    for (let i = 0; i < 200; i++) {
      const ip = `2001:db8:1234:${(i * 320).toString(16)}::1`;
      for (let k = 0; k < 4; k++) if (rl.take('site-bytes', ip, 100).ok) mib += 100;
      for (let k = 0; k < 1300; k++) if (rl.take('site', ip).ok) req++;
    }
    expect(mib).toBe(5100); // 51 takes of 100 MiB fit in the /48's 5120
    expect(req).toBe(12_000);
    // one /64 alone still gets its own budget, and a /48 next door is not touched
    const one = createRateLimiter(fakeClock());
    let single = 0;
    for (let k = 0; k < 40; k++) if (one.take('site-bytes', '2001:db8:1234:1::1', 100).ok) single += 100;
    expect(single).toBe(500); // 512 MiB: five takes of 100, as before the aggregates
    expect(rl.take('site', '2001:db8:1235:1::1').ok).toBe(true);
    expect(rl.take('site-bytes', '2001:db8:1235:1::1', 100).ok).toBe(true);
  });

  it('IPv4: the addresses of one /24 share its budget; another /24 is not touched; a refused take costs no level anything', () => {
    const rl = createRateLimiter(fakeClock());
    let ok = 0;
    for (let a = 1; a <= 20; a++) for (let i = 0; i < 1200; i++) if (rl.take('site', `198.51.100.${a}`).ok) ok++;
    expect(ok).toBe(12_000);
    expect(rl.take('site', '198.51.101.1').ok).toBe(true);
    // a spent address hammering on: its /24 stays as it was (here: empty), its neighbours in other /24s are whole
    const r2 = createRateLimiter(fakeClock());
    for (let i = 0; i < 1200; i++) r2.take('site', '203.0.113.1');
    for (let i = 0; i < 5000; i++) expect(r2.take('site', '203.0.113.1').ok).toBe(false);
    let left = 0;
    for (let a = 2; a <= 20; a++) for (let i = 0; i < 1200; i++) if (r2.take('site', `203.0.113.${a}`).ok) left++;
    expect(left).toBe(12_000 - 1200);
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

  it('not-found and preview have no aggregates: they stay per /64 or address', () => {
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

describe('refundLevels: a successful password sign-in gives its login tokens back (a workshop behind one NAT)', () => {
  it('gives back one token at every level taken, never above the capacity', () => {
    const rl = createRateLimiter(fakeClock());
    // 100 sign-ins from one address, each given back: never limited
    for (let i = 0; i < 100; i++) {
      expect(rl.take('login', '192.0.2.1').ok, `sign-in ${i}`).toBe(true);
      refundLevels(rl, 'login', '192.0.2.1', 'all');
    }
    // … nor the /24: 400 from 40 addresses of it
    for (let i = 0; i < 400; i++) {
      expect(rl.take('login', `192.0.2.${i % 40}`).ok, `sign-in ${i}`).toBe(true);
      refundLevels(rl, 'login', `192.0.2.${i % 40}`, 'all');
    }
    // refunds without takes never add more than the capacity
    for (let i = 0; i < 50; i++) refundLevels(rl, 'login', '192.0.2.2', 'all');
    for (let i = 0; i < 20; i++) expect(rl.take('login', '192.0.2.2').ok).toBe(true);
    expect(rl.take('login', '192.0.2.2').ok).toBe(false);
    // IPv6: the /64, /56 and /48
    for (let i = 0; i < 1500; i++) {
      expect(rl.take('login', `2001:db8:7:${(i % 300).toString(16)}::1`).ok, `v6 sign-in ${i}`).toBe(true);
      refundLevels(rl, 'login', `2001:db8:7:${(i % 300).toString(16)}::1`, 'all');
    }
  });

  it('only the levels named; a limiter without levels (a test fake) gets nothing back', () => {
    const rl = createRateLimiter(fakeClock());
    for (let i = 0; i < 20; i++) rl.take('login', '198.51.100.1');
    refundLevels(rl, 'login', '198.51.100.1', 'networks');
    expect(rl.take('login', '198.51.100.1').ok).toBe(false);
    refundLevels(rl, 'login', '198.51.100.1', 'own');
    expect(rl.take('login', '198.51.100.1').ok).toBe(true);
    const plain = { take: () => ({ ok: true as const }) };
    expect(() => refundLevels(plain, 'login', '198.51.100.1', 'all')).not.toThrow();
  });
});

describe('failed password sign-ins: 10 per login and network, 100 per login, per 10 minutes (spec §13.3 Password sign-in)', () => {
  const A = '192.0.2.10';
  it('has the numbers of the spec; the network is an IPv6 /56 or an IPv4 /24', () => {
    expect(PASSWORD_FAILURE_RULE.capacity).toBe(10);
    expect(PASSWORD_FAILURE_RULE.refillPerSec * 600).toBeCloseTo(10);
    expect(PASSWORD_FAILURE_LOGIN_RULE.capacity).toBe(100);
    expect(PASSWORD_FAILURE_LOGIN_RULE.refillPerSec * 600).toBeCloseTo(100);
    expect(failureNetwork('192.0.2.77')).toBe('192.0.2.0/24');
    expect(failureNetwork('::ffff:192.0.2.77')).toBe('192.0.2.0/24');
    expect(failureNetwork('2001:db8:1:2a5::1')).toBe('2001:db8:1:200::/56');
    expect(failureNetwork('2001:db8:1:2ff:abcd::9')).toBe('2001:db8:1:200::/56');
    expect(failureNetwork('unknown')).toBe('unknown');
  });

  it('an attempt reserves one failure of the login from its network; a success gives it back; the 11th failure from one network is refused with Retry-After', () => {
    const clock = fakeClock();
    const f = createFailureLimiter(clock);
    for (let i = 0; i < 10; i++) expect(f.reserve('alice', `192.0.2.${i}`).ok, `attempt ${i + 1}`).toBe(true);
    expect(f.reserve('alice', '192.0.2.200')).toEqual({ ok: false, retryAfterSec: 60, scope: 'network' });
    // other logins are not affected, nor the same login from another network
    expect(f.reserve('bob', A).ok).toBe(true);
    expect(f.reserve('alice', '198.51.100.1').ok).toBe(true);
    clock.advance(60_000);
    const one = f.reserve('alice', A);
    expect(one.ok).toBe(true);
    expect(f.reserve('alice', A).ok).toBe(false);
    // a success gives its reservation back
    if (one.ok) one.refund();
    const two = f.reserve('alice', A);
    expect(two.ok).toBe(true);
    if (two.ok) {
      two.refund();
      two.refund(); // a second refund of the same reservation changes nothing
    }
    expect(f.reserve('alice', A).ok).toBe(true);
    expect(f.reserve('alice', A).ok).toBe(false);
  });

  it('one address can lock a login only for its own network (IPv6: its /56): the user elsewhere still signs in', () => {
    const f = createFailureLimiter(fakeClock());
    // an attacker spreads over the /64s of one /56: one network
    for (let i = 0; i < 10; i++) expect(f.reserve('alice', `2001:db8:1:2${i.toString(16).padStart(2, '0')}::1`).ok).toBe(true);
    expect(f.reserve('alice', '2001:db8:1:2ff::1')).toMatchObject({ ok: false, scope: 'network' });
    // the next /56 and any IPv4 network are not locked
    expect(f.reserve('alice', '2001:db8:1:300::1').ok).toBe(true);
    expect(f.reserve('alice', '203.0.113.5').ok).toBe(true);
  });

  it('at most 100 failures of one login from all networks together: then refused everywhere (scope login)', () => {
    const clock = fakeClock();
    const f = createFailureLimiter(clock);
    for (let n = 0; n < 10; n++) for (let i = 0; i < 10; i++) expect(f.reserve('alice', `10.0.${n}.${i}`).ok).toBe(true);
    expect(f.reserve('alice', '198.51.100.1')).toEqual({ ok: false, retryAfterSec: 6, scope: 'login' });
    // a refused reservation takes nothing: 198.51.100.0/24 keeps its 10 for when the login has room again
    clock.advance(6_000);
    expect(f.reserve('alice', '198.51.100.1').ok).toBe(true);
    expect(f.reserve('alice', '198.51.100.1').ok).toBe(false);
    // a refusal at the network level takes nothing from the login's 100 either
    const g = createFailureLimiter(fakeClock());
    for (let i = 0; i < 10; i++) g.reserve('bob', A);
    for (let i = 0; i < 500; i++) expect(g.reserve('bob', A).ok).toBe(false);
    for (let n = 0; n < 9; n++) for (let i = 0; i < 10; i++) expect(g.reserve('bob', `10.1.${n}.1`).ok).toBe(true);
    expect(g.reserve('bob', '10.2.0.1')).toMatchObject({ ok: false, scope: 'login' });
  });

  it('concurrent attempts cannot get past the limit: each one reserves before its (slow) check', () => {
    const f = createFailureLimiter(fakeClock());
    const held = Array.from({ length: 32 }, () => f.reserve('carol', A));
    expect(held.filter((r) => r.ok)).toHaveLength(10);
  });

  it('refunds give back both levels, never more than the capacity, and a clock that goes back adds nothing', () => {
    const clock = fakeClock();
    const f = createFailureLimiter(clock);
    const rs = Array.from({ length: 10 }, () => f.reserve('dave', A));
    for (const r of rs) if (r.ok) r.refund();
    for (const r of rs) if (r.ok) r.refund();
    for (let i = 0; i < 10; i++) expect(f.reserve('dave', A).ok).toBe(true);
    expect(f.reserve('dave', A).ok).toBe(false);
    clock.advance(-3_600_000);
    expect(f.reserve('dave', A).ok).toBe(false);
    // the login level gets its token back too: 100 successes in a row from many networks never lock the login
    const g = createFailureLimiter(fakeClock());
    for (let i = 0; i < 300; i++) {
      const r = g.reserve('erin', `10.3.${i % 200}.1`);
      expect(r.ok, `success ${i}`).toBe(true);
      if (r.ok) r.refund();
    }
  });

  it('keys are case-insensitive by the caller’s choice, cut to 128 characters, and bounded in number (least recently used goes)', () => {
    const clock = fakeClock();
    const f = createFailureLimiter(clock, { maxKeys: 3 });
    for (let i = 0; i < 10; i++) f.reserve('x'.repeat(200), A);
    expect(f.reserve('x'.repeat(128) + 'different tail', A).ok).toBe(false);
    for (const k of ['a', 'b', 'c', 'd']) f.reserve(k, A);
    expect(f.size()).toBeLessThanOrEqual(6);
  });

  it('a reservation is O(1): 100 000 over 50 000 keys and 65 536 networks stay fast (cpuMs, ~4x headroom: ~22 ms measured)', () => {
    const f = createFailureLimiter(fakeClock());
    let i = 0;
    const { ms } = cpuMs(() => {
      for (let j = 0; j < 10_000; j++) f.reserve(`login-${i++ % 50_000}`, `10.${(i >> 8) & 0xff}.${i & 0xff}.1`);
    }, { runs: 3 });
    expect(ms, `${ms} ms per 10 000 reservations`).toBeLessThan(90);
  });
});

describe('successful password sign-ins: 20 per login per 10 minutes (spec §13.3 Limits — the address refund stays bounded)', () => {
  it('has the numbers of the spec', () => {
    expect(PASSWORD_SUCCESS_RULE.capacity).toBe(20);
    expect(PASSWORD_SUCCESS_RULE.refillPerSec * 600).toBeCloseTo(20);
  });

  it('an attempt reserves one sign-in of the login before its check; a failure gives it back; the 21st success in 10 minutes is refused with Retry-After', () => {
    const clock = fakeClock();
    const s = createSuccessLimiter(clock);
    for (let i = 0; i < 20; i++) expect(s.reserve('alice').ok, `sign-in ${i + 1}`).toBe(true);
    expect(s.reserve('alice')).toEqual({ ok: false, retryAfterSec: 30 });
    // another login is its own
    expect(s.reserve('bob').ok).toBe(true);
    // half a minute later: one more
    clock.advance(30_000);
    const one = s.reserve('alice');
    expect(one.ok).toBe(true);
    expect(s.reserve('alice').ok).toBe(false);
    // a failed check gives its reservation back (once)
    if (one.ok) {
      one.refund();
      one.refund();
    }
    expect(s.reserve('alice').ok).toBe(true);
    expect(s.reserve('alice').ok).toBe(false);
    // a refused reservation takes nothing; a clock that goes back adds nothing
    for (let i = 0; i < 100; i++) expect(s.reserve('alice').ok).toBe(false);
    clock.advance(30_000);
    expect(s.reserve('alice').ok).toBe(true);
    clock.advance(-3_600_000);
    expect(s.reserve('alice').ok).toBe(false);
  });

  it('wrong passwords never use it up: 300 failed checks in a row leave all 20', () => {
    const s = createSuccessLimiter(fakeClock());
    for (let i = 0; i < 300; i++) {
      const r = s.reserve('carol');
      expect(r.ok, `attempt ${i}`).toBe(true);
      if (r.ok) r.refund();
    }
    for (let i = 0; i < 20; i++) expect(s.reserve('carol').ok).toBe(true);
    expect(s.reserve('carol').ok).toBe(false);
  });

  it('concurrent attempts cannot get past it (each reserves before its slow check); keys are cut to 128 characters and bounded in number', () => {
    const s = createSuccessLimiter(fakeClock(), { maxKeys: 3 });
    expect(Array.from({ length: 34 }, () => s.reserve('dave')).filter((r) => r.ok)).toHaveLength(20);
    for (let i = 0; i < 20; i++) s.reserve('x'.repeat(200));
    expect(s.reserve('x'.repeat(128) + 'other tail').ok).toBe(false);
    for (const k of ['a', 'b', 'c', 'd']) s.reserve(k);
    expect(s.size()).toBeLessThanOrEqual(3);
  });
});

describe('project archives (spec §13.15 Slots and budget): download, download-bytes and upload, peek and charge', () => {
  const MIB_MB = (2 ** 20) / 1e6;

  it('has the numbers of the spec: 20 downloads an hour, 10 GB a day in MB, 10 uploads an hour', () => {
    expect(RATE_RULES.download.capacity).toBe(20);
    expect(RATE_RULES.download.refillPerSec * 3600).toBeCloseTo(20);
    expect(RATE_RULES['download-bytes'].capacity).toBe(10_000);
    expect(RATE_RULES['download-bytes'].refillPerSec * 86_400).toBeCloseTo(10_000);
    expect(RATE_RULES.upload.capacity).toBe(10);
    expect(RATE_RULES.upload.refillPerSec * 3600).toBeCloseTo(10);
  });

  it('the three are keyed by the user id as given (not client IPs)', () => {
    const rl = createRateLimiter(fakeClock());
    for (let i = 0; i < 20; i++) expect(rl.take('download', '7').ok).toBe(true);
    expect(rl.take('download', '7')).toEqual({ ok: false, retryAfterSec: 180 });
    expect(rl.take('download', '8').ok).toBe(true);
    for (let i = 0; i < 10; i++) expect(rl.take('upload', '7').ok).toBe(true);
    expect(rl.take('upload', '7').ok).toBe(false);
  });

  it('the gateway sets download-bytes from download_gb_per_day through rules', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock, { rules: { 'download-bytes': { capacity: 1000, refillPerSec: 1000 / 86_400 } } });
    expect(rl.peek!('download-bytes', '7', 1000)).toEqual({ ok: true });
    expect(rl.peek!('download-bytes', '7', 1000.5)).toEqual({ ok: true }); // a cost above the capacity: the bucket is full
    rl.charge!('download-bytes', '7', 1);
    expect(rl.peek!('download-bytes', '7', 1000).ok).toBe(false);
  });

  it('peek never changes a bucket and agrees with take, before and after (seeded costs and clock steps)', () => {
    const rng = makeRng(0x7a1b);
    const clock = fakeClock();
    const a = createRateLimiter(clock);
    const b = createRateLimiter(clock);
    for (let i = 0; i < 400; i++) {
      const cost = rng.int(4000) + (rng.chance(0.3) ? 0.5 : 0);
      clock.advance(rng.int(60_000));
      // the same answers from a limiter that is only peeked many times and one that never is
      const p1 = a.peek!('download-bytes', 'u', cost);
      const p2 = a.peek!('download-bytes', 'u', cost);
      expect(p2, `seed 0x7a1b step ${i}`).toEqual(p1);
      const ta = a.take('download-bytes', 'u', cost);
      const tb = b.take('download-bytes', 'u', cost);
      expect(ta, `seed 0x7a1b step ${i}`).toEqual(p1);
      expect(tb, `seed 0x7a1b step ${i}`).toEqual(ta);
    }
  });

  it('peek of a key never seen creates nothing; take after many peeks still finds a full bucket', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    for (let i = 0; i < 1000; i++) expect(rl.peek!('download-bytes', `u${i}`, 10_000).ok).toBe(true);
    expect(rl.size()).toBe(0);
    for (let i = 0; i < 20; i++) expect(rl.take('download', 'x').ok).toBe(true);
    expect(rl.peek!('download', 'x')).toEqual({ ok: false, retryAfterSec: 180 });
    expect(rl.peek!('download', 'x', 0)).toEqual({ ok: true });
  });

  it('charge always takes, returns what is left, may go below zero; the refill pays the debt first', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock, { rules: { 'download-bytes': { capacity: 1000, refillPerSec: 1 } } });
    const chunk = 64 * MIB_MB; // 67.108864 MB
    let left = 1000;
    for (let i = 0; i < 14; i++) {
      const r = rl.charge!('download-bytes', '7', chunk);
      left -= chunk;
      expect(r.left).toBeCloseTo(left, 6);
    }
    expect(left).toBeLessThan(80);
    const below = rl.charge!('download-bytes', '7', chunk);
    expect(below.left).toBeCloseTo(left - chunk, 6);
    expect(below.left).toBeLessThan(0);
    // charging goes on whatever is left (a download already sent those bytes)
    expect(rl.charge!('download-bytes', '7', 500).left).toBeCloseTo(left - chunk - 500, 6);
    expect(rl.take('download-bytes', '7', 0).ok).toBe(false);
    expect(rl.peek!('download-bytes', '7', 1).ok).toBe(false);
    // the debt is paid back before anything passes again
    const debt = -(left - chunk - 500);
    clock.advance(Math.floor(debt * 1000) - 1000);
    expect(rl.peek!('download-bytes', '7', 0).ok).toBe(false);
    clock.advance(2_000);
    expect(rl.peek!('download-bytes', '7', 0).ok).toBe(true);
    clock.advance(1_000);
    expect(rl.peek!('download-bytes', '7', 1).ok).toBe(true);
    // never above the capacity, a charge of 0 changes nothing
    clock.advance(10_000_000);
    expect(rl.charge!('download-bytes', '7', 0).left).toBe(1000);
  });

  it('charge refuses a cost that is not a finite number ≥ 0 (a programming error)', () => {
    const rl = createRateLimiter(fakeClock());
    for (const cost of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => rl.charge!('download-bytes', '7', cost)).toThrow(RangeError);
      expect(() => rl.peek!('download-bytes', '7', cost)).toThrow(RangeError);
    }
  });

  it('peek and charge work at every level of a hierarchical bucket, like take', () => {
    const clock = fakeClock();
    const rl = createRateLimiter(clock);
    // two clients of one IPv4 /24: their /24 aggregate holds 10 × 512 MiB of site-bytes
    expect(rl.charge!('site-bytes', '198.51.100.1', 512).left).toBe(0);
    expect(rl.peek!('site-bytes', '198.51.100.1', 1).ok).toBe(false);
    expect(rl.peek!('site-bytes', '198.51.100.2', 512).ok).toBe(true);
    // the aggregate went down by 512 too: nine more full clients spend it
    for (let i = 3; i < 12; i++) rl.charge!('site-bytes', `198.51.100.${i}`, 512);
    const agg = rl.peek!('site-bytes', '198.51.100.200', 1);
    expect(agg.ok).toBe(false);
    // left is the lowest level after the charge (what the next take would see): here the /24, not the address's own 502
    expect(rl.charge!('site-bytes', '198.51.100.201', 10).left).toBe(-10);
  });

  it('a limiter without peek and charge (a test fake) is allowed by the contract: the caller treats peek as passing', () => {
    const fake: Pick<ReturnType<typeof createRateLimiter>, 'take'> & { peek?: unknown; charge?: unknown } = { take: () => ({ ok: true }) };
    expect(fake.peek).toBeUndefined();
    expect(fake.charge).toBeUndefined();
  });
});

describe('halugraph AI (spec §13.17 One request steps 1 and 11, Refinement): ai, ai-bytes and ai-count', () => {
  it('has the numbers of spec §13.17: 120 requests, 2 a second; 512 MiB a minute; 10 countTokens, one per 6 s', () => {
    expect(RATE_RULES.ai).toEqual({ capacity: 120, refillPerSec: 2 });
    expect(RATE_RULES['ai-bytes']).toEqual({ capacity: 512, refillPerSec: 512 / 60 });
    expect(RATE_RULES['ai-count']).toEqual({ capacity: 10, refillPerSec: 1 / 6 });
  });

  it('the three are keyed by the user as given (not client IPs)', () => {
    const rl = createRateLimiter(fakeClock());
    for (let i = 0; i < 120; i++) expect(rl.take('ai', '101').ok).toBe(true);
    expect(rl.take('ai', '101')).toEqual({ ok: false, retryAfterSec: 1 });
    expect(rl.take('ai', '102').ok).toBe(true);
    // an address-looking key is still one key: no /64 or /24 folding
    for (let i = 0; i < 10; i++) expect(rl.take('ai-count', '198.51.100.1').ok).toBe(true);
    expect(rl.take('ai-count', '198.51.100.1').ok).toBe(false);
    expect(rl.take('ai-count', '198.51.100.2').ok).toBe(true);
    expect(rl.take('ai-bytes', '101', 512).ok).toBe(true);
    expect(rl.take('ai-bytes', '101', 1).ok).toBe(false);
  });
});
