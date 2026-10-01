import { makeRng } from '../../shared/testHelpers';
import type { RateBucket } from '../contracts';
import { createRateLimiter, RATE_RULES } from './rateLimit';
import { fakeClock } from './testTimers';

describe('rate limits (spec §13.3)', () => {
  it('has the numbers of the spec', () => {
    const perWindow = (b: RateBucket, windowSec: number) => RATE_RULES[b].refillPerSec * windowSec;
    expect(RATE_RULES.login.capacity).toBe(20);
    expect(perWindow('login', 600)).toBeCloseTo(20);
    expect(RATE_RULES['login-global'].capacity).toBe(200);
    expect(perWindow('login-global', 600)).toBeCloseTo(200);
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
});
