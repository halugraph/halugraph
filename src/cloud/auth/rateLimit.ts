/**
 * Token buckets for the rate limits of spec §13.3 (429 with `Retry-After`):
 *
 * | bucket | key | limit |
 * |---|---|---|
 * | `login` | client IP | login starts + callbacks: 20 per 10 min per /64 or IPv4 address, and **also** per aggregate: 200 per IPv6 /56, 1000 per /48, 200 per IPv4 /24 (`LOGIN_PREFIX_RULES`) — a callback with a valid login record and `state` takes its own level only (round 5) |
 * | `login-global` | — | not used (the bucket name stays in the contract): no global bucket that strangers could drain |
 * | `login-refused` | GitHub id | refused logins: 5 per 10 min |
 * | `signup-key` | SHA-256 of a CD-Key | *(spec §13.3 Sign-up with a CD-Key)* attempts with one unused key: 20, refilled 20 per hour |
 * | `api` | session public id | 50 per second, burst 200 |
 * | `ws` | session public id | WebSocket upgrades: burst 32, then 32 per minute (the cap of 32 *open* sockets per session is counted by the core) |
 * | `not-found` | client IP | unauthenticated 404s: 120 per minute |
 * | `preview` | client IP | 600 preview requests per minute |
 * | `preview-handoff` | session public id | preview hand-offs and completions together: 30 per minute, burst 30 (spec §13.7 Preview access) |
 * | `site` | client IP | published-site requests (spec §13.13 Serving): 1200 per minute, burst 1200 per /64 or IPv4 address, and **also** per aggregate (`SITE_PREFIX_RULES`): ×4 per IPv6 /56, ×10 per /48 and per IPv4 /24 |
 * | `site-bytes` | client IP | published-site answer bodies in MiB, taken with a `cost`: 512, refilled at 2 per second, per /64 or IPv4 address, and per aggregate like `site` (`SITE_BYTES_PREFIX_RULES`) |
 * | `publish` | user id | publishes (spec §13.13 Concurrency): 3, then one per 6 minutes |
 * | `download` | user id | *(M7, zip; spec §13.15)* Download .zip mints: 20, refilled 20 per hour |
 * | `download-bytes` | user id | *(M7, zip)* downloaded MB: `download_gb_per_day` × 1000 (default 10 000), refilled evenly over 24 hours (the gateway sets it from the configuration through `rules`); checked at the mint, charged as the stream sends |
 * | `upload` | user id | *(M7, zip)* New project from a `.zip`: 10, refilled 10 per hour |
 * | `ai` | user id | *(halugraph AI, spec §13.17)* requests to the broker: 120, refilled 2 per second — taken first, before any other check (the broker's own limiter) |
 * | `ai-bytes` | user id | *(halugraph AI)* request body MiB, taken with a `cost`: 512, refilled 512 per minute |
 * | `ai-count` | user id | *(halugraph AI)* the broker's own countTokens refinements: 10, refilled one per 6 s |
 * | `assistant-authorize` | client IP | *(assistants, spec §13.19)* authorize requests: 60 per 10 min |
 * | `assistant-register` | client IP | *(assistants)* registrations that match no known assistant: 60 per 10 min |
 * | `assistant-refresh` | connection id | *(assistants)* refreshes with a token that may be used: 30 per 10 min |
 * | `assistant-unknown` | client IP | *(assistants)* tokens and codes nobody was given: 300 per 10 min; a known one never takes from it |
 * | `assistant-call` | connection id | *(assistants)* calls: 60 per minute |
 * | `assistant-user` | user id | *(assistants)* calls of all the user's connections: 120 per minute |
 * | `assistant-send` | user id | *(assistants)* messages and answers passed on: 6 per minute |
 * | `assistant-send-day` | user id | *(assistants)* the same: 100, refilled 100 per day |
 * | `assistant-open` | user id | *(assistants)* projects opened: 10, refilled 10 per day |
 *
 * **Costs** (`take(bucket, key, cost)`, default 1; a finite number ≥ 0, fractions too): a take succeeds when every
 * level holds at least `min(cost, capacity)` tokens and then takes the whole cost, so a bucket may go below zero — a
 * debt the refill pays back before the next take passes. A cost above the capacity (a file larger than `site-bytes`'
 * 512 MiB) passes once the bucket is full; the long-run rate stays the refill rate. With cost 1 this is the plain
 * token bucket every other caller uses.
 *
 * The buckets keyed by client IP (`login`, `not-found`, `preview`, `site`, `site-bytes`, three `assistant-` ones) key an IPv6 client by its /64 (`ipRateKey`): one
 * host usually holds a whole /64, so a new interface id per request must not buy a fresh bucket. `login`, `site`,
 * `site-bytes` and the assistants' are **hierarchical** (`ipHierarchy`; a free tunnel broker hands out a /48, which would otherwise be
 * 65 536 budgets of public, uncached site traffic): a request needs a token at every level — the /64 (or IPv4 address) and its /56
 * and /48 (or IPv4 /24) — and takes one from each only when all have one, so a refused request costs nothing and
 * one spent /64 hammering cannot drain its neighbours' aggregates. The aggregates are sized well above one household
 * (a /56 is one customer's, a /48 one site's), so a network can neither get around the per-/64 limit by using many
 * /64s nor lock out anyone outside it. There is deliberately no global login bucket: any bucket every stranger
 * shares, they can drain (D10, round 4).
 *
 * **Peek and charge** *(M7, zip; spec §13.15 Slots and budget)*: `peek(bucket, key, cost)` answers what `take` would
 * answer now and takes nothing (a key never seen is a full bucket, and is not created); `charge(bucket, key, cost)`
 * takes `cost` at every level **unconditionally** — the stream of a download charges `download-bytes` with the bytes it
 * already sent, every 64 MiB — and returns `left`, the lowest level afterwards (below zero: a debt the refill pays back
 * before the next take or peek passes). A limiter without them (a test fake) is allowed by the contract: the gateway
 * then treats `peek` as passing and charges nothing.
 *
 * **Levels** (round 5, neighbour lockout): `takeLevels(bucket, key, 'own' | 'networks')` takes only the narrowest
 * level (the /64 or IPv4 address) or only the aggregates. A login callback whose record and `state` are valid takes
 * only its own token — single-use records already bound callbacks, and their start took every level — so a user who
 * got a start through can always finish, however much of the /24, /56 or /48 its neighbours used; a callback that
 * fails the state check takes the aggregates too (routes.ts). `take` is `'all'`. The free function
 * `takeLevels(limiter, …)` falls back to a limiter without levels (a test fake): `own` → its `take`, `networks` →
 * nothing.
 *
 * **Refunds** (`refundLevels`): a successful password sign-in gives back the `login` tokens it took at every level, so
 * a room of people behind one NAT (a workshop on the venue's Wi-Fi) is limited by its failures, not by its sign-ins.
 * A limiter without levels (a test fake) gets nothing back.
 *
 * **Successful password sign-ins** (`createSuccessLimiter`, spec §13.3 Limits): at most 20 per login per 10 min
 * (`PASSWORD_SUCCESS_RULE`), so the refund above never makes right-password sign-ins unlimited — one user with a valid
 * password looping sign-ins would hold the password checker (~100 ms of CPU each) and write two audit lines a time.
 * An attempt **reserves** one before its check (concurrent sign-ins cannot exceed it; a refused reservation takes
 * nothing) and a failed check — or one that never ran — gives it back (`refund`, once), so wrong passwords never use
 * it up: only right passwords, and attempts still in flight, count. Keyed like the failures, by the login as typed.
 *
 * **Failed password sign-ins** (`auth: password`, spec §13.3): `createFailureLimiter` allows at most 10 failed
 * attempts per login **and network** (`failureNetwork`: the client's IPv6 /56 or IPv4 /24; `PASSWORD_FAILURE_RULE`)
 * and 100 per login from all networks together (`PASSWORD_FAILURE_LOGIN_RULE`), per 10 min. So one address — or one
 * customer's whole /56 — can lock a login only for itself: the user elsewhere still signs in, and only guessing from
 * ten networks at once locks the login for everyone. An attempt **reserves** one at both levels before its check (so
 * 32 concurrent guesses cannot all pass a check-then-count; a refused reservation takes nothing from either) and a
 * success gives both back (`refund`, once), so only failures — and attempts still in flight — count. It is keyed by
 * whatever login was typed, known or not (a lockout that only known logins reach would tell which logins exist).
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
  'signup-key': { capacity: 20, refillPerSec: 20 / 3600 },
  api: { capacity: 200, refillPerSec: 50 },
  ws: { capacity: 32, refillPerSec: 32 / 60 },
  'not-found': { capacity: 120, refillPerSec: 2 },
  preview: { capacity: 600, refillPerSec: 10 },
  'preview-handoff': { capacity: 30, refillPerSec: 30 / 60 },
  site: { capacity: 1200, refillPerSec: 20 },
  'site-bytes': { capacity: 512, refillPerSec: 2 },
  publish: { capacity: 3, refillPerSec: 1 / 360 },
  // (M7, zip; spec §13.15) download-bytes in MB, for the default 10 GB a day; the gateway passes the configured rule
  download: { capacity: 20, refillPerSec: 20 / 3600 },
  'download-bytes': { capacity: 10_000, refillPerSec: 10_000 / 86_400 },
  upload: { capacity: 10, refillPerSec: 10 / 3600 },
  // (halugraph AI, spec §13.17 One request steps 1 and 11, Refinement) the broker's own limiter, keyed by the user id
  ai: { capacity: 120, refillPerSec: 2 },
  'ai-bytes': { capacity: 512, refillPerSec: 512 / 60 },
  'ai-count': { capacity: 10, refillPerSec: 1 / 6 },
  // (assistants, spec §13.19 Limits)
  'assistant-authorize': { capacity: 60, refillPerSec: 60 / 600 },
  'assistant-register': { capacity: 60, refillPerSec: 60 / 600 },
  'assistant-refresh': { capacity: 30, refillPerSec: 30 / 600 },
  'assistant-unknown': { capacity: 300, refillPerSec: 300 / 600 },
  'assistant-call': { capacity: 60, refillPerSec: 1 },
  'assistant-user': { capacity: 120, refillPerSec: 2 },
  'assistant-send': { capacity: 6, refillPerSec: 6 / 60 },
  'assistant-send-day': { capacity: 100, refillPerSec: 100 / 86_400 },
  'assistant-open': { capacity: 10, refillPerSec: 10 / 86_400 },
};

/** Login starts and callbacks per network (on top of `login`'s per-/64 or per-address rule). */
export const LOGIN_PREFIX_RULES: Readonly<Partial<Record<IpLevel, RateRule>>> = {
  'v6/56': { capacity: 200, refillPerSec: 200 / 600 },
  'v6/48': { capacity: 1000, refillPerSec: 1000 / 600 },
  'v4/24': { capacity: 200, refillPerSec: 200 / 600 },
};

/** Published-site requests per network (spec §13.13 Serving): 4 clients' worth per IPv6 /56, 10 per /48 and IPv4 /24. */
export const SITE_PREFIX_RULES: Readonly<Partial<Record<IpLevel, RateRule>>> = {
  'v6/56': { capacity: 4 * 1200, refillPerSec: 4 * 20 },
  'v6/48': { capacity: 10 * 1200, refillPerSec: 10 * 20 },
  'v4/24': { capacity: 10 * 1200, refillPerSec: 10 * 20 },
};

/** Published-site answer MiB per network, sized like `SITE_PREFIX_RULES`. */
export const SITE_BYTES_PREFIX_RULES: Readonly<Partial<Record<IpLevel, RateRule>>> = {
  'v6/56': { capacity: 4 * 512, refillPerSec: 4 * 2 },
  'v6/48': { capacity: 10 * 512, refillPerSec: 10 * 2 },
  'v4/24': { capacity: 10 * 512, refillPerSec: 10 * 2 },
};

/** *(assistants)* A network bucket's aggregates: 4 clients' worth per IPv6 /56, 10 per /48 and IPv4 /24. */
const networkRules = (bucket: RateBucket): Partial<Record<IpLevel, RateRule>> => {
  const times = (n: number): RateRule => ({ capacity: n * RATE_RULES[bucket].capacity, refillPerSec: n * RATE_RULES[bucket].refillPerSec });
  return { 'v6/56': times(4), 'v6/48': times(10), 'v4/24': times(10) };
};

const MAX_KEY_LENGTH = 128;
const IP_BUCKETS: ReadonlySet<RateBucket> = new Set<RateBucket>(['login', 'not-found', 'preview', 'site', 'site-bytes', 'assistant-authorize', 'assistant-register', 'assistant-unknown']);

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
  peek(bucket: RateBucket, key: string, cost?: number): RateResult;
  charge(bucket: RateBucket, key: string, cost: number): { left: number };
  takeLevels(bucket: RateBucket, key: string, levels: RateLevels): RateResult;
  /** Give back one token at `levels` of `key` (a take that turned out not to count), never above the capacity. */
  refundLevels(bucket: RateBucket, key: string, levels: RateLevels): void;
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

/** Give back what `takeLevels(limiter, bucket, key, levels)` took; a limiter without levels (a test fake): nothing. */
export function refundLevels(limiter: RateLimiter, bucket: RateBucket, key: string, levels: RateLevels): void {
  const refund = (limiter as Partial<LevelledRateLimiter>).refundLevels;
  if (typeof refund === 'function') refund.call(limiter, bucket, key, levels);
}

export interface RateLimiterOptions {
  rules?: Partial<Record<RateBucket, RateRule>>;
  /** The aggregate levels of `login` (default `LOGIN_PREFIX_RULES`). */
  loginPrefixRules?: Partial<Record<IpLevel, RateRule>>;
  /** The aggregate levels of other buckets (default: `site` → `SITE_PREFIX_RULES`, `site-bytes` → `SITE_BYTES_PREFIX_RULES`). */
  prefixRules?: Partial<Record<RateBucket, Partial<Record<IpLevel, RateRule>>>>;
  /** Keys kept per bucket (default 50 000). */
  maxKeys?: number;
}

export function createRateLimiter(clock: Clock, o: RateLimiterOptions = {}): LevelledRateLimiter & { size(): number } {
  const rules: Record<RateBucket, RateRule> = { ...RATE_RULES, ...o.rules };
  const prefixRules: Partial<Record<RateBucket, Partial<Record<IpLevel, RateRule>>>> = {
    site: SITE_PREFIX_RULES,
    'site-bytes': SITE_BYTES_PREFIX_RULES,
    'assistant-authorize': networkRules('assistant-authorize'),
    'assistant-register': networkRules('assistant-register'),
    'assistant-unknown': networkRules('assistant-unknown'),
    ...o.prefixRules,
    login: o.loginPrefixRules ?? o.prefixRules?.login ?? LOGIN_PREFIX_RULES,
  };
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

  /** The (map, key, rule) of each level of `rawKey` that `which` names. */
  function levelsOf(bucket: RateBucket, rawKey: string, which: RateLevels): { map: string; key: string; rule: RateRule }[] {
    const rule = rules[bucket];
    if (!rule) throw new Error(`unknown rate bucket ${bucket}`);
    const out: { map: string; key: string; rule: RateRule }[] = [];
    if (IP_BUCKETS.has(bucket)) {
      const hierarchy = ipHierarchy(rawKey);
      const aggregates = prefixRules[bucket];
      for (const [i, p] of hierarchy.entries()) {
        const narrowest = i === hierarchy.length - 1;
        if ((which === 'own' && !narrowest) || (which === 'networks' && narrowest)) continue;
        const r = narrowest ? rule : aggregates?.[p.level];
        if (!r) continue;
        out.push({ map: narrowest ? bucket : `${bucket} ${p.level}`, key: p.key.slice(0, MAX_KEY_LENGTH), rule: r });
      }
    } else if (which !== 'networks') out.push({ map: bucket, key: rawKey.slice(0, MAX_KEY_LENGTH), rule });
    return out;
  }

  function takeAt(bucket: RateBucket, rawKey: string, which: RateLevels, cost = 1): RateResult {
    if (!(Number.isFinite(cost) && cost >= 0)) throw new RangeError(`rate limit cost must be a finite number ≥ 0, not ${cost}`);
    const now = clock.now();
    const levels = levelsOf(bucket, rawKey, which).map((l) => {
      const b = bucketOf(l.map, l.key, l.rule, now);
      // what must be there (a cost above the capacity needs a full bucket) — see the module header, Costs
      return { b, rule: l.rule, tokens: refill(b, l.rule, now), need: Math.min(cost, l.rule.capacity) };
    });
    const ok = levels.every((l) => l.tokens >= l.need);
    let wait = 0;
    for (const l of levels) {
      l.b.at = Math.max(l.b.at, now);
      // a refused request takes nothing from any level (its neighbours' aggregates stay whole)
      l.b.tokens = ok ? l.tokens - cost : l.tokens;
      if (!ok && l.tokens < l.need) wait = Math.max(wait, Math.ceil((l.need - l.tokens) / l.rule.refillPerSec - 1e-9));
    }
    return ok ? { ok: true } : { ok: false, retryAfterSec: Math.max(1, wait) };
  }

  /**
   * *(spec §13.15)* `take`'s answer without taking anything: buckets are read, never created, moved or changed (a key
   * never seen is a full bucket).
   */
  function peekAt(bucket: RateBucket, rawKey: string, cost = 1): RateResult {
    if (!(Number.isFinite(cost) && cost >= 0)) throw new RangeError(`rate limit cost must be a finite number ≥ 0, not ${cost}`);
    const now = clock.now();
    let ok = true;
    let wait = 0;
    for (const l of levelsOf(bucket, rawKey, 'all')) {
      const b = maps.get(l.map)?.get(l.key);
      const tokens = b ? refill(b, l.rule, now) : l.rule.capacity;
      const need = Math.min(cost, l.rule.capacity);
      if (tokens < need) {
        ok = false;
        wait = Math.max(wait, Math.ceil((need - tokens) / l.rule.refillPerSec - 1e-9));
      }
    }
    return ok ? { ok: true } : { ok: false, retryAfterSec: Math.max(1, wait) };
  }

  /**
   * *(spec §13.15)* Take `cost` at every level unconditionally (a debt the refill pays back first); `left` is the lowest
   * level afterwards — what the next take sees —, below zero in debt.
   */
  function chargeAt(bucket: RateBucket, rawKey: string, cost: number): { left: number } {
    if (!(Number.isFinite(cost) && cost >= 0)) throw new RangeError(`rate limit cost must be a finite number ≥ 0, not ${cost}`);
    const now = clock.now();
    let left = Number.POSITIVE_INFINITY;
    for (const l of levelsOf(bucket, rawKey, 'all')) {
      const b = bucketOf(l.map, l.key, l.rule, now);
      b.tokens = refill(b, l.rule, now) - cost;
      b.at = Math.max(b.at, now);
      left = Math.min(left, b.tokens);
    }
    return { left: Number.isFinite(left) ? left : 0 };
  }

  /** One token back at each level that still has its bucket (an evicted one comes back full anyway). */
  function refundAt(bucket: RateBucket, rawKey: string, which: RateLevels): void {
    const now = clock.now();
    for (const l of levelsOf(bucket, rawKey, which)) {
      const b = maps.get(l.map)?.get(l.key);
      if (!b) continue;
      b.tokens = Math.min(l.rule.capacity, refill(b, l.rule, now) + 1);
      b.at = Math.max(b.at, now);
    }
  }

  return {
    take: (bucket, rawKey, cost) => takeAt(bucket, rawKey, 'all', cost),
    peek: (bucket, rawKey, cost) => peekAt(bucket, rawKey, cost),
    charge: (bucket, rawKey, cost) => chargeAt(bucket, rawKey, cost),
    takeLevels: (bucket, rawKey, which) => takeAt(bucket, rawKey, which),
    refundLevels: (bucket, rawKey, which) => refundAt(bucket, rawKey, which),
    size() {
      let n = 0;
      for (const m of maps.values()) n += m.size;
      return n;
    },
  };
}

/** Failed password sign-ins per login and network: 10 per 10 min (spec §13.3 Password sign-in). */
export const PASSWORD_FAILURE_RULE: Readonly<RateRule> = { capacity: 10, refillPerSec: 10 / 600 };
/** Failed password sign-ins per login from all networks together: 100 per 10 min. */
export const PASSWORD_FAILURE_LOGIN_RULE: Readonly<RateRule> = { capacity: 100, refillPerSec: 100 / 600 };

/** The network a failed sign-in counts against: an IPv6 client's /56, an IPv4 client's /24, else the key itself. */
export function failureNetwork(ip: string): string {
  const levels = ipHierarchy(ip);
  return (levels.find((l) => l.level === 'v6/56' || l.level === 'v4/24') ?? levels[levels.length - 1]).key;
}

export type FailureReservation =
  | { ok: true; refund(): void }
  /** `scope`: which limit is spent — the login from this network, or the login from all networks. */
  | { ok: false; retryAfterSec: number; scope: 'network' | 'login' };

export interface FailureLimiter {
  /** Reserve one failure of `login` from the client's network before a check (a refused reservation takes nothing). */
  reserve(login: string, clientIp: string): FailureReservation;
  /** Keys kept, both levels (tests). */
  size(): number;
}

/**
 * The bucket of `key` in `map` (kept in use order: moved to the most recently used end; past `maxKeys` the least
 * recently used goes), refilled up to `now` — a clock that goes back adds nothing.
 */
function refilledBucket(map: Map<string, Bucket>, rule: RateRule, key: string, now: number, maxKeys: number): Bucket {
  let b = map.get(key);
  if (b) {
    map.delete(key);
    map.set(key, b);
  } else {
    while (map.size >= maxKeys) map.delete(map.keys().next().value as string);
    b = { tokens: rule.capacity, at: now };
    map.set(key, b);
  }
  b.tokens = Math.min(rule.capacity, b.tokens + (Math.max(0, now - b.at) / 1000) * rule.refillPerSec);
  b.at = Math.max(b.at, now);
  return b;
}
const waitFor = (b: Bucket, rule: RateRule) => Math.max(1, Math.ceil((1 - b.tokens) / rule.refillPerSec - 1e-9));

/** See the module header ("Failed password sign-ins"). */
export function createFailureLimiter(clock: Clock, o: { rule?: RateRule; loginRule?: RateRule; maxKeys?: number } = {}): FailureLimiter {
  const networkRule = o.rule ?? PASSWORD_FAILURE_RULE;
  const loginRule = o.loginRule ?? PASSWORD_FAILURE_LOGIN_RULE;
  const maxKeys = o.maxKeys ?? 50_000;
  const perNetwork = new Map<string, Bucket>();
  const perLogin = new Map<string, Bucket>();

  return {
    reserve(rawLogin, clientIp) {
      const login = rawLogin.slice(0, MAX_KEY_LENGTH);
      const netKey = `${failureNetwork(clientIp).slice(0, MAX_KEY_LENGTH)} ${login}`;
      const now = clock.now();
      const n = refilledBucket(perNetwork, networkRule, netKey, now, maxKeys);
      const l = refilledBucket(perLogin, loginRule, login, now, maxKeys);
      if (n.tokens < 1) return { ok: false, retryAfterSec: waitFor(n, networkRule), scope: 'network' };
      if (l.tokens < 1) return { ok: false, retryAfterSec: waitFor(l, loginRule), scope: 'login' };
      n.tokens -= 1;
      l.tokens -= 1;
      let refunded = false;
      return {
        ok: true,
        refund() {
          if (refunded) return;
          refunded = true;
          // a bucket may have been evicted meanwhile: then it comes back full anyway
          const cn = perNetwork.get(netKey);
          if (cn) cn.tokens = Math.min(networkRule.capacity, cn.tokens + 1);
          const cl = perLogin.get(login);
          if (cl) cl.tokens = Math.min(loginRule.capacity, cl.tokens + 1);
        },
      };
    },
    size: () => perNetwork.size + perLogin.size,
  };
}

/** Successful password sign-ins per login: 20 per 10 min (spec §13.3 Limits). */
export const PASSWORD_SUCCESS_RULE: Readonly<RateRule> = { capacity: 20, refillPerSec: 20 / 600 };

export type SuccessReservation = { ok: true; refund(): void } | { ok: false; retryAfterSec: number };

export interface SuccessLimiter {
  /** Reserve one sign-in of `login` before its check (a refused reservation takes nothing). */
  reserve(login: string): SuccessReservation;
  /** Keys kept (tests). */
  size(): number;
}

/** See the module header ("Successful password sign-ins"). */
export function createSuccessLimiter(clock: Clock, o: { rule?: RateRule; maxKeys?: number } = {}): SuccessLimiter {
  const rule = o.rule ?? PASSWORD_SUCCESS_RULE;
  const maxKeys = o.maxKeys ?? 50_000;
  const perLogin = new Map<string, Bucket>();
  return {
    reserve(rawLogin) {
      const login = rawLogin.slice(0, MAX_KEY_LENGTH);
      const b = refilledBucket(perLogin, rule, login, clock.now(), maxKeys);
      if (b.tokens < 1) return { ok: false, retryAfterSec: waitFor(b, rule) };
      b.tokens -= 1;
      let refunded = false;
      return {
        ok: true,
        refund() {
          if (refunded) return;
          refunded = true;
          // evicted meanwhile: it comes back full anyway
          const c = perLogin.get(login);
          if (c) c.tokens = Math.min(rule.capacity, c.tokens + 1);
        },
      };
    },
    size: () => perLogin.size,
  };
}
