/**
 * Token buckets for the rate limits of spec §13.3 (429 with `Retry-After`):
 *
 * | bucket | key | limit |
 * |---|---|---|
 * | `login` | client IP | login starts + callbacks: 20 per 10 min |
 * | `login-global` | `*` | 200 per 10 min overall |
 * | `login-refused` | GitHub id | refused logins: 5 per 10 min |
 * | `api` | session public id | 50 per second, burst 200 |
 * | `ws` | session public id | WebSocket upgrades: burst 32, then 32 per minute (the cap of 32 *open* sockets per session is counted by the core) |
 * | `not-found` | client IP | unauthenticated 404s: 120 per minute |
 * | `preview` | client IP | 600 preview requests per minute |
 *
 * Memory stays bounded: keys are cut to 128 characters, and past `maxKeys` per bucket the full (idle) buckets are
 * dropped first, then the oldest. A clock that goes backwards never adds tokens.
 */
import type { Clock, RateBucket, RateLimiter } from '../contracts';

export interface RateRule {
  capacity: number;
  refillPerSec: number;
}

export const RATE_RULES: Readonly<Record<RateBucket, RateRule>> = {
  login: { capacity: 20, refillPerSec: 20 / 600 },
  'login-global': { capacity: 200, refillPerSec: 200 / 600 },
  'login-refused': { capacity: 5, refillPerSec: 5 / 600 },
  api: { capacity: 200, refillPerSec: 50 },
  ws: { capacity: 32, refillPerSec: 32 / 60 },
  'not-found': { capacity: 120, refillPerSec: 2 },
  preview: { capacity: 600, refillPerSec: 10 },
};

const MAX_KEY_LENGTH = 128;

interface Bucket {
  tokens: number;
  at: number;
}

export interface RateLimiterOptions {
  rules?: Partial<Record<RateBucket, RateRule>>;
  /** Keys kept per bucket (default 50 000). */
  maxKeys?: number;
}

export function createRateLimiter(clock: Clock, o: RateLimiterOptions = {}): RateLimiter & { size(): number } {
  const rules: Record<RateBucket, RateRule> = { ...RATE_RULES, ...o.rules };
  const maxKeys = o.maxKeys ?? 50_000;
  const maps = new Map<RateBucket, Map<string, Bucket>>();

  function refill(b: Bucket, rule: RateRule, now: number): number {
    const elapsed = Math.max(0, now - b.at) / 1000;
    return Math.min(rule.capacity, b.tokens + elapsed * rule.refillPerSec);
  }

  function prune(map: Map<string, Bucket>, rule: RateRule, now: number): void {
    for (const [k, b] of map) if (refill(b, rule, now) >= rule.capacity) map.delete(k);
    for (const k of map.keys()) {
      if (map.size < maxKeys) break;
      map.delete(k);
    }
  }

  return {
    take(bucket, rawKey) {
      const rule = rules[bucket];
      if (!rule) throw new Error(`unknown rate bucket ${bucket}`);
      const key = rawKey.slice(0, MAX_KEY_LENGTH);
      const now = clock.now();
      let map = maps.get(bucket);
      if (!map) maps.set(bucket, (map = new Map()));
      let b = map.get(key);
      if (!b) {
        if (map.size >= maxKeys) prune(map, rule, now);
        b = { tokens: rule.capacity, at: now };
        map.set(key, b);
      }
      const tokens = refill(b, rule, now);
      b.at = Math.max(b.at, now);
      if (tokens >= 1) {
        b.tokens = tokens - 1;
        return { ok: true };
      }
      b.tokens = tokens;
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((1 - tokens) / rule.refillPerSec - 1e-9)) };
    },
    size() {
      let n = 0;
      for (const m of maps.values()) n += m.size;
      return n;
    },
  };
}
