/**
 * Token buckets for the rate limits of spec §13.3 (429 with `Retry-After`):
 *
 * | bucket | key | limit |
 * |---|---|---|
 * | `login` | client IP | login starts + callbacks: 20 per 10 min per /64 or IPv4 address, and **also** per aggregate: 200 per IPv6 /56, 1000 per /48, 200 per IPv4 /24 (`LOGIN_PREFIX_RULES`) — a callback with a valid login record and `state` takes its own level only (round 5) |
 * | `login-global` | — | not used (the bucket name stays in the contract): no global bucket that strangers could drain |
 * | `login-refused` | GitHub id | refused logins: 5 per 10 min |
 * | `api` | session public id | 50 per second, burst 200 |
 * | `ws` | session public id | WebSocket upgrades: burst 32, then 32 per minute (the cap of 32 *open* sockets per session is counted by the core) |
 * | `not-found` | client IP | unauthenticated 404s: 120 per minute |
 * | `preview` | client IP | 600 preview requests per minute |
 *
 * The buckets keyed by client IP (`login`, `not-found`, `preview`) key an IPv6 client by its /64 (`ipRateKey`): one
 * host usually holds a whole /64, so a new interface id per request must not buy a fresh bucket. `login` is
 * **hierarchical** (`ipHierarchy`): a request needs a token at every level — the /64 (or IPv4 address) and its /56
 * and /48 (or IPv4 /24) — and takes one from each only when all have one, so a refused request costs nothing and
 * one spent /64 hammering cannot drain its neighbours' aggregates. The aggregates are sized well above one household
 * (a /56 is one customer's, a /48 one site's), so a network can neither get around the per-/64 limit by using many
 * /64s nor lock out anyone outside it. There is deliberately no global login bucket: any bucket every stranger
 * shares, they can drain (D10, round 4).
 *
 * **Levels** (round 5, neighbour lockout): `takeLevels(bucket, key, 'own' | 'networks')` takes only the narrowest
 * level (the /64 or IPv4 address) or only the aggregates. A login callback whose record and `state` are valid takes
 * only its own token — single-use records already bound callbacks, and their start took every level — so a user who
 * got a start through can always finish, however much of the /24, /56 or /48 its neighbours used; a callback that
 * fails the state check takes the aggregates too (routes.ts). `take` is `'all'`. The free function
 * `takeLevels(limiter, …)` falls back to a limiter without levels (a test fake): `own` → its `take`, `networks` →
 * nothing.
 *
 * Memory stays bounded: keys are cut to 128 characters, and past `maxKeys` per bucket and level the least recently
 * used bucket is dropped (O(1): a `Map` kept in use order). An evicted spent bucket comes back full, but the levels
 * above it stay hot (every request of the network uses them), so cycling through fresh /64s gains nothing. A clock
 * that goes backwards never adds tokens.
 */
import net from 'node:net';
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

/** Login starts and callbacks per network (on top of `login`'s per-/64 or per-address rule). */
export const LOGIN_PREFIX_RULES: Readonly<Partial<Record<IpLevel, RateRule>>> = {
  'v6/56': { capacity: 200, refillPerSec: 200 / 600 },
  'v6/48': { capacity: 1000, refillPerSec: 1000 / 600 },
  'v4/24': { capacity: 200, refillPerSec: 200 / 600 },
};

const MAX_KEY_LENGTH = 128;
const IP_BUCKETS: ReadonlySet<RateBucket> = new Set<RateBucket>(['login', 'not-found', 'preview']);

/** The 8 hextets of an IPv6 address (zone id dropped), or null. */
function ipv6Hextets(ip: string): number[] | null {
  const v = ip.replace(/%.*$/, '');
  if (!net.isIPv6(v)) return null;
  let head = v;
  let tail: number[] = [];
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (v4) {
    const b = v4.slice(1, 5).map(Number);
    tail = [(b[0] << 8) | b[1], (b[2] << 8) | b[3]];
    head = v.slice(0, v4.index);
    if (head.endsWith(':') && !head.endsWith('::')) head = head.slice(0, -1);
  }
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((h) => parseInt(h, 16)));
  const gap = head.indexOf('::');
  let words: number[];
  if (gap >= 0) {
    const left = parse(head.slice(0, gap));
    const right = [...parse(head.slice(gap + 2)), ...tail];
    words = [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
  } else words = [...parse(head), ...tail];
  return words.length === 8 && words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? words : null;
}

/** A level of `ipHierarchy`: an IPv6 /48, /56 or /64, an IPv4 /24 or address, or a key that is no address. */
export type IpLevel = 'v6/48' | 'v6/56' | 'v6/64' | 'v4/24' | 'v4' | 'other';

export interface IpPrefix {
  level: IpLevel;
  key: string;
}

/**
 * The networks of a client address, widest first, each in one spelling: IPv6 → its /48, /56 and /64; IPv4 (also
 * IPv4-mapped IPv6) → its /24 and the address; anything else → itself (`other`).
 */
export function ipHierarchy(ip: string): IpPrefix[] {
  const v4 = (a: number, b: number, c: number, d: number): IpPrefix[] => [
    { level: 'v4/24', key: `${a}.${b}.${c}.0/24` },
    { level: 'v4', key: `${a}.${b}.${c}.${d}` },
  ];
  if (net.isIPv4(ip)) {
    const [a, b, c, d] = ip.split('.').map(Number);
    return v4(a, b, c, d);
  }
  const h = ipv6Hextets(ip);
  if (!h) return [{ level: 'other', key: ip }];
  if (h.slice(0, 5).every((w) => w === 0) && h[5] === 0xffff) return v4(h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff);
  const hex = (ws: number[]) => ws.map((w) => w.toString(16)).join(':');
  return [
    { level: 'v6/48', key: `${hex(h.slice(0, 3))}::/48` },
    { level: 'v6/56', key: `${hex([...h.slice(0, 3), h[3] & 0xff00])}::/56` },
    { level: 'v6/64', key: `${hex(h.slice(0, 4))}::/64` },
  ];
}

/** The rate-limit key of a client address: IPv4 as is, IPv6 as its /64 (IPv4-mapped: the IPv4), else unchanged. */
export function ipRateKey(ip: string): string {
  const levels = ipHierarchy(ip);
  return levels[levels.length - 1].key;
}

interface Bucket {
  tokens: number;
  at: number;
}

/** Which levels a take uses: every one (`take`), the narrowest only, or the aggregates only. */
export type RateLevels = 'all' | 'own' | 'networks';

export type RateResult = ReturnType<RateLimiter['take']>;

/** A rate limiter that can take one part of a key's levels (`createRateLimiter`). */
export interface LevelledRateLimiter extends RateLimiter {
  takeLevels(bucket: RateBucket, key: string, levels: RateLevels): RateResult;
}

/**
 * Take `levels` of `key` from `limiter`; a limiter without levels (a test fake) is one rule taken once per request:
 * `own` (and `all`) → its `take`, `networks` → nothing.
 */
export function takeLevels(limiter: RateLimiter, bucket: RateBucket, key: string, levels: RateLevels): RateResult {
  const levelled = (limiter as Partial<LevelledRateLimiter>).takeLevels;
  if (typeof levelled === 'function') return levelled.call(limiter, bucket, key, levels);
  return levels === 'networks' ? { ok: true } : limiter.take(bucket, key);
}

export interface RateLimiterOptions {
  rules?: Partial<Record<RateBucket, RateRule>>;
  /** The aggregate levels of `login` (default `LOGIN_PREFIX_RULES`). */
  loginPrefixRules?: Partial<Record<IpLevel, RateRule>>;
  /** Keys kept per bucket (default 50 000). */
  maxKeys?: number;
}

export function createRateLimiter(clock: Clock, o: RateLimiterOptions = {}): LevelledRateLimiter & { size(): number } {
  const rules: Record<RateBucket, RateRule> = { ...RATE_RULES, ...o.rules };
  const prefixRules: Partial<Record<RateBucket, Partial<Record<IpLevel, RateRule>>>> = { login: o.loginPrefixRules ?? LOGIN_PREFIX_RULES };
  const maxKeys = o.maxKeys ?? 50_000;
  /** One map per bucket and level (`<bucket>` for the narrowest, `<bucket> <level>` for an aggregate). */
  const maps = new Map<string, Map<string, Bucket>>();

  function refill(b: Bucket, rule: RateRule, now: number): number {
    const elapsed = Math.max(0, now - b.at) / 1000;
    return Math.min(rule.capacity, b.tokens + elapsed * rule.refillPerSec);
  }

  /** The bucket of `key` in `mapName`, moved to the most recently used end (created full when new). */
  function bucketOf(mapName: string, key: string, rule: RateRule, now: number): Bucket {
    let map = maps.get(mapName);
    if (!map) maps.set(mapName, (map = new Map()));
    let b = map.get(key);
    if (b) {
      // keep the map in use order: the first key is the least recently used
      map.delete(key);
      map.set(key, b);
    } else {
      while (map.size >= maxKeys) map.delete(map.keys().next().value as string);
      b = { tokens: rule.capacity, at: now };
      map.set(key, b);
    }
    return b;
  }

  function takeAt(bucket: RateBucket, rawKey: string, which: RateLevels): RateResult {
    const rule = rules[bucket];
    if (!rule) throw new Error(`unknown rate bucket ${bucket}`);
    const now = clock.now();
    const levels: { b: Bucket; rule: RateRule; tokens: number }[] = [];
    if (IP_BUCKETS.has(bucket)) {
      const hierarchy = ipHierarchy(rawKey);
      const aggregates = prefixRules[bucket];
      for (const [i, p] of hierarchy.entries()) {
        const narrowest = i === hierarchy.length - 1;
        if ((which === 'own' && !narrowest) || (which === 'networks' && narrowest)) continue;
        const r = narrowest ? rule : aggregates?.[p.level];
        if (!r) continue;
        const b = bucketOf(narrowest ? bucket : `${bucket} ${p.level}`, p.key.slice(0, MAX_KEY_LENGTH), r, now);
        levels.push({ b, rule: r, tokens: refill(b, r, now) });
      }
    } else if (which !== 'networks') {
      const b = bucketOf(bucket, rawKey.slice(0, MAX_KEY_LENGTH), rule, now);
      levels.push({ b, rule, tokens: refill(b, rule, now) });
    }
    const ok = levels.every((l) => l.tokens >= 1);
    let wait = 0;
    for (const l of levels) {
      l.b.at = Math.max(l.b.at, now);
      // a refused request takes nothing from any level (its neighbours' aggregates stay whole)
      l.b.tokens = ok ? l.tokens - 1 : l.tokens;
      if (!ok && l.tokens < 1) wait = Math.max(wait, Math.ceil((1 - l.tokens) / l.rule.refillPerSec - 1e-9));
    }
    return ok ? { ok: true } : { ok: false, retryAfterSec: Math.max(1, wait) };
  }

  return {
    take: (bucket, rawKey) => takeAt(bucket, rawKey, 'all'),
    takeLevels: (bucket, rawKey, which) => takeAt(bucket, rawKey, which),
    size() {
      let n = 0;
      for (const m of maps.values()) n += m.size;
      return n;
    },
  };
}
