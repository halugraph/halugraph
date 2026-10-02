/**
 * Preview access, the pure part (spec §13.7 Preview access): a preview host serves only with the gateway's **access
 * cookie**, which a **hand-off** sets — the preview host's start (a signed **state cookie**), the main site's owner check
 * and a single-use **token**, the preview host's callback. This module holds the parts that need no I/O; the answers
 * are built in previewHost.ts. Everything is injected: the wall clock (cookies, states), a monotonic clock (tokens, burned
 * nonces, liveness freshness), the session key, the boot id, the HMAC and the session store.
 *
 *   - **Keys**: `K_token`, `K_cookie`, `K_state` = HMAC-SHA-256(session-key, "halugraph preview token v1" / "… cookie v1"
 *     / "… state v1"), derived once (`derivePreviewKeys`): a MAC of one kind never verifies as another, nor as an
 *     audit-chain MAC (which uses the raw key).
 *   - **Signed values** (`signValue`): `"1." base64url(UTF-8 JSON) "." base64url(HMAC-SHA-256(key, "1." payload))`. A
 *     value is checked for length (≤ 512) and shape before any HMAC (the MAC's canonical spelling only, so no second
 *     spelling of the same bytes verifies), its MAC (constant time) before anything is parsed, then a strict schema
 *     (exact keys and types).
 *   - **Tokens** `{p, u, s, h, n, b, e}` (preview id, user, session public id, state hash, 16-byte nonce, the 8-byte boot
 *     id of this gateway start, expiry = mint + 60 s on the monotonic clock). `redeemToken` checks length, shape, MAC,
 *     schema, boot id and expiry, then **burns the nonce** (kept until `e` + 5 s), then `p` against the Host's id: a token
 *     is single use from its first presentation, whatever happens next.
 *   - **State cookie** `{p, x, i, d?}` (`newState`: x 16 random bytes, i issue time); its hash `h` =
 *     base64url(SHA-256(the whole value)). `stateMatches` wants a value with a valid signature, not a done marker, `p` the
 *     Host's id, at most 600 s old, and the hash `h` (constant time). `doneMarker` (`d: 1`) replaces it after a successful
 *     callback and counts for 30 s (`freshDoneMarker`, the loop guard).
 *   - **Access cookie** `{p, u, s, i, e}` (`issueCookie`: e = min(now + 12 h, the session's expiresAt)); `openCookie`
 *     checks length, shape, MAC, schema, `p` and `e` > now — a value whose MAC and schema checked out is remembered (at
 *     most `VERIFIED_COOKIES`, by its exact text), so the requests of a running app cost one HMAC per cookie value, not
 *     per request; `needsRenewal` once less than 6 h are left.
 *   - **Liveness**: publicId → {userId, expiresAt, checkedAt, ended}. A warm entry (not ended, its user, now < expiresAt,
 *     checked < 60 s ago) passes with no store read (and no promise); otherwise one `SessionStore.peek` (the user's `list` for a store
 *     without it), at most one in flight per session — concurrent requests wait for it. `onEnded` marks an entry ended
 *     at once, also while its read is in flight (the end wins). Entries unused for 15 min are dropped.
 *   - `safePreviewPath`, `singleParams`, the Fetch Metadata predicates (`isNavigation`, `isTopLevelNavigation`,
 *     `isServiceWorkerScript`), `previewCookieValues` (more than 4 → none) and `RETIRING_WORKER`.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { isValidPreviewId } from '../../shared/cloudNames';
import { readCookies } from '../auth/cookies';
import type { Clock, SessionRecord, SessionStore } from '../contracts';
import { decodeUnreserved, proxyPathProblem } from './policy';

const HOUR = 3_600_000;
/** A token lives this long on the monotonic clock. */
export const PREVIEW_TOKEN_TTL_MS = 60_000;
/** A burned nonce is kept until its token's `e` plus this. */
export const PREVIEW_BURN_KEEP_MS = 5_000;
/** A state cookie is good for a hand-off this long (time for a sign-in on the way). */
export const PREVIEW_STATE_MAX_AGE_MS = 600_000;
/** A done marker counts for the loop guard this long. */
export const PREVIEW_DONE_MARKER_MS = 30_000;
/** An access cookie lives at most this long… */
export const PREVIEW_COOKIE_LIFETIME_MS = 12 * HOUR;
/** …and is re-issued on any answer once it has less than this left. */
export const PREVIEW_COOKIE_RENEW_MS = 6 * HOUR;
/** A liveness entry is trusted this long without a store read. */
export const PREVIEW_LIVENESS_FRESH_MS = 60_000;
/** A liveness entry unused this long is dropped. */
export const PREVIEW_LIVENESS_DROP_MS = 15 * 60_000;
/** Tokens, access cookies and state values longer than this are refused before any HMAC. */
export const MAX_PREVIEW_SIGNED_LENGTH = 512;
/** At most this many access cookies are tried; more count as none. */
export const MAX_PREVIEW_COOKIES = 4;
/** `r` is at most this long (the encoded hand-off then stays ≤ 1887 characters, under `safeReturnPath`'s 2048). */
export const MAX_PREVIEW_PATH = 600;
/** Access cookie values remembered as verified (`openCookie`). */
export const VERIFIED_COOKIES = 4096;

/** The fixed worker every service-worker script request on a preview host gets: it removes itself. */
export const RETIRING_WORKER =
  "self.addEventListener('install', () => self.skipWaiting());\nself.addEventListener('activate', (e) => e.waitUntil(self.registration.unregister()));\n";

export interface PreviewKeys {
  token: Buffer;
  cookie: Buffer;
  state: Buffer;
}

export type Hmac = (key: Uint8Array, data: string) => Buffer;
const realHmac: Hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/** The three keys of preview access, derived from `session-key` (spec §13.9). */
export function derivePreviewKeys(sessionKey: Uint8Array): PreviewKeys {
  return {
    token: realHmac(sessionKey, 'halugraph preview token v1'),
    cookie: realHmac(sessionKey, 'halugraph preview cookie v1'),
    state: realHmac(sessionKey, 'halugraph preview state v1'),
  };
}

/** `"1." base64url(payloadJson) "." base64url(HMAC-SHA-256(key, "1." payload))`. */
export function signValue(key: Uint8Array, payloadJson: string, hmac: Hmac = realHmac): string {
  const head = `1.${Buffer.from(payloadJson, 'utf8').toString('base64url')}`;
  return `${head}.${hmac(key, head).toString('base64url')}`;
}

/** base64url(SHA-256(value)): the `h` of a state cookie. */
export function stateHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

/** The MAC is 32 bytes: its 43rd character carries 4 bits and two zero bits — only the canonical spelling is accepted. */
const SIGNED_RE = /^1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/;
const B64_43_RE = /^[A-Za-z0-9_-]{43}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
const BOOT_RE = /^[A-Za-z0-9_-]{11}$/;
const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Length, shape and MAC (in that order), then JSON: the parsed object, or null. */
function openSigned(key: Uint8Array, value: unknown, hmac: Hmac): Record<string, unknown> | 'malformed' | 'bad-mac' | 'bad-payload' {
  if (typeof value !== 'string' || value.length > MAX_PREVIEW_SIGNED_LENGTH) return 'malformed';
  const m = SIGNED_RE.exec(value);
  if (!m) return 'malformed';
  const expected = hmac(key, `1.${m[1]}`);
  const given = Buffer.from(m[2], 'base64url');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return 'bad-mac';
  let raw: unknown;
  try {
    // every field the schemas accept is ASCII: latin1 decoding is exact for them (and refuses nothing a schema accepts)
    raw = JSON.parse(Buffer.from(m[1], 'base64url').toString('latin1'));
  } catch {
    return 'bad-payload';
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'bad-payload';
  return raw as Record<string, unknown>;
}

function exactKeys(o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(o);
  for (const k of required) if (!(k in o)) return false;
  for (const k of keys) if (!required.includes(k) && !optional.includes(k)) return false;
  return true;
}

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isUserId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const isPublicId = (v: unknown): v is string => typeof v === 'string' && PUBLIC_ID_RE.test(v);
const isPreviewId = (v: unknown): v is string => typeof v === 'string' && isValidPreviewId(v);

// ---------------------------------------------------------------------------------------------------------------
// r, parameters and Fetch Metadata

/**
 * The path to land on (`r`), as read back with `URLSearchParams.get()`: accepted when it starts with `/` (not `//`),
 * has no `\`, only `\x21`–`\x7e` (no CR or LF can reach a Location), no path problem (dot segments, encoded slashes —
 * the preview host would refuse it anyway), and is not `/_` or under `/_/` after decoding unreserved escapes; at most
 * 600 characters — longer, the path without its query when that fits. Anything else is `/`.
 */
export function safePreviewPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  if (/[^\x21-\x7e]/.test(raw)) return '/';
  const cut = raw.search(/[?#]/);
  const path = cut < 0 ? raw : raw.slice(0, cut);
  if (proxyPathProblem(path) !== null) return '/';
  const decoded = decodeUnreserved(path);
  if (decoded === '/_' || decoded.startsWith('/_/')) return '/';
  if (raw.length <= MAX_PREVIEW_PATH) return raw;
  return path.length <= MAX_PREVIEW_PATH ? path : '/';
}

/** Each of `names` exactly once (others are ignored), or null. */
export function singleParams<K extends string>(params: URLSearchParams, names: readonly K[]): Record<K, string> | null {
  const out = {} as Record<K, string>;
  for (const name of names) {
    const all = params.getAll(name);
    if (all.length !== 1) return null;
    out[name] = all[0];
  }
  return out;
}

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name];
  if (v === undefined) return undefined;
  return (Array.isArray(v) ? v.join(', ') : v).trim().toLowerCase();
}

/** A speculative load (prefetch, prerender): `Sec-Purpose`, or the older `Purpose`. */
export function isSpeculative(headers: IncomingHttpHeaders): boolean {
  return headers['sec-purpose'] !== undefined || headers.purpose !== undefined;
}

const NAVIGATION_DESTS = new Set(['document', 'iframe', 'frame']);

/** A navigation: GET, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest` document, iframe or frame, no `Sec-Purpose`. */
export function isNavigation(method: string | undefined, headers: IncomingHttpHeaders): boolean {
  if (method !== 'GET' || isSpeculative(headers)) return false;
  return header(headers, 'sec-fetch-mode') === 'navigate' && NAVIGATION_DESTS.has(header(headers, 'sec-fetch-dest') ?? '');
}

/** Top level: `Sec-Fetch-Dest: document`, or no Fetch Metadata at all (an old browser) — never a frame, never speculative. */
export function isTopLevelNavigation(headers: IncomingHttpHeaders): boolean {
  if (isSpeculative(headers)) return false;
  const dest = header(headers, 'sec-fetch-dest');
  if (dest === undefined) return header(headers, 'sec-fetch-mode') === undefined || header(headers, 'sec-fetch-mode') === 'navigate';
  return dest === 'document';
}

/** A service-worker script request: `Service-Worker: script`, or `Sec-Fetch-Dest: serviceworker`. */
export function isServiceWorkerScript(headers: IncomingHttpHeaders): boolean {
  return header(headers, 'service-worker') === 'script' || header(headers, 'sec-fetch-dest') === 'serviceworker';
}

/** The values of the access cookie, in order; more than `MAX_PREVIEW_COOKIES` count as none (`tooMany`). */
export function previewCookieValues(req: Pick<IncomingMessage, 'headers'>, name: string): { values: string[]; tooMany: boolean } {
  const values = readCookies(req, name);
  return values.length > MAX_PREVIEW_COOKIES ? { values: [], tooMany: true } : { values, tooMany: false };
}

// ---------------------------------------------------------------------------------------------------------------
// the stateful part

export interface TokenClaims {
  /** The preview id. */
  p: string;
  /** The user id. */
  u: number;
  /** The session's public id. */
  s: string;
  /** The state hash of the hand-off. */
  h: string;
}

export interface TokenPayload extends TokenClaims {
  n: string;
  b: string;
  e: number;
}

export interface AccessCookie {
  p: string;
  u: number;
  s: string;
  i: number;
  e: number;
}

/** Why a token was refused (the journal's `cloud-preview-token: <reason>`; never shown to the browser). */
export type TokenRefusal = 'malformed' | 'bad-mac' | 'bad-payload' | 'other-boot' | 'expired' | 'used' | 'other-preview';

export type Liveness = { ok: true; expiresAt: number } | { ok: false };

export interface PreviewAccessOptions {
  sessionKey: Uint8Array;
  /** The wall clock (cookie and state times). */
  clock: Clock;
  /** A monotonic clock in ms (token expiry, burned nonces, liveness freshness); default `performance.now()`. */
  monotonic?: () => number;
  /** 8 random bytes, base64url (default: new ones — each gateway start has its own). */
  bootId?: string;
  random?: (bytes: number) => Buffer;
  hmac?: Hmac;
  sessions: Pick<SessionStore, 'peek' | 'list' | 'onEnded'>;
}

export interface PreviewAccess {
  readonly bootId: string;
  mintToken(c: TokenClaims): string;
  /** Verification steps 1–8 (spec §13.7 Tokens): a token whose MAC, schema, boot id and expiry check out is burned. */
  redeemToken(t: string | null | undefined, hostId: string): { ok: true; token: TokenPayload } | { ok: false; reason: TokenRefusal };
  newState(p: string): { value: string; hash: string };
  doneMarker(p: string): string;
  /** Whether one of `values` is a valid, unexpired state of preview `p` whose hash is `h`. */
  stateMatches(values: readonly string[], p: string, h: string): boolean;
  /** Whether one of `values` is a done marker of preview `p` less than 30 s old (the loop guard). */
  freshDoneMarker(values: readonly string[], p: string): boolean;
  issueCookie(c: Pick<AccessCookie, 'p' | 'u' | 's'>, sessionExpiresAt: number): { value: string; maxAgeSec: number; e: number };
  /** Format, MAC, schema, `p` = the Host's id and `e` > now — or null. */
  openCookie(value: string, hostId: string): AccessCookie | null;
  needsRenewal(c: AccessCookie): boolean;
  /** Is session `publicId` alive, and user `userId`'s? A warm entry answers synchronously, a store read with a promise. */
  liveness(publicId: string, userId: number): Liveness | Promise<Liveness>;
  /** For tests: the burned nonces and liveness entries held. */
  stats(): { burned: number; liveness: number };
  close(): void;
}

interface LiveEntry {
  userId: number;
  expiresAt: number;
  checkedAt: number;
  usedAt: number;
  ended: boolean;
}

interface Flight {
  ended: boolean;
  done: Promise<void>;
}

const NOT_ALIVE: Liveness = { ok: false };

export function createPreviewAccess(o: PreviewAccessOptions): PreviewAccess {
  const keys = derivePreviewKeys(o.sessionKey);
  const hmac = o.hmac ?? realHmac;
  const random = o.random ?? randomBytes;
  const mono = o.monotonic ?? (() => performance.now());
  const wall = () => o.clock.now();
  const bootId = o.bootId ?? random(8).toString('base64url');
  if (!BOOT_RE.test(bootId)) throw new Error('the boot id must be 8 bytes, base64url');

  /** nonce → when it may be forgotten (monotonic). */
  const burned = new Map<string, number>();
  /**
   * Access cookies whose MAC and schema checked out, by their exact value (the oldest dropped past `VERIFIED_COOKIES`):
   * a running app's requests carry the same cookie, so only its first costs an HMAC. `p` and `e` are checked every time.
   */
  const verified = new Map<string, AccessCookie>();
  const pruneBurned = (now: number, all: boolean) => {
    for (const [n, until] of burned) {
      if (until <= now) burned.delete(n);
      else if (!all) break;
    }
  };

  const entries = new Map<string, LiveEntry>();
  const flights = new Map<string, Flight>();
  let lastSweep = mono();
  const sweep = (now: number) => {
    if (now - lastSweep < 60_000) return;
    lastSweep = now;
    for (const [id, e] of entries) if (now - e.usedAt >= PREVIEW_LIVENESS_DROP_MS) entries.delete(id);
  };
  const unsubscribe = o.sessions.onEnded((record) => {
    const e = entries.get(record.publicId);
    if (e) e.ended = true;
    const f = flights.get(record.publicId);
    if (f) f.ended = true;
  });

  const peek = async (publicId: string, userId: number): Promise<SessionRecord | null> => {
    if (typeof o.sessions.peek === 'function') return o.sessions.peek(publicId);
    return (await o.sessions.list(userId)).find((r) => r.publicId === publicId) ?? null;
  };

  const readSession = (publicId: string, userId: number): Flight => {
    const flight: Flight = { ended: false, done: Promise.resolve() };
    flight.done = (async () => {
      try {
        const r = await peek(publicId, userId);
        const now = mono();
        if (!r || flight.ended) entries.set(publicId, { userId: r?.userId ?? userId, expiresAt: 0, checkedAt: now, usedAt: now, ended: true });
        else entries.set(publicId, { userId: r.userId, expiresAt: r.expiresAt, checkedAt: now, usedAt: now, ended: false });
      } finally {
        flights.delete(publicId);
      }
    })();
    flights.set(publicId, flight);
    return flight;
  };

  const verdict = (e: LiveEntry | undefined, userId: number): Liveness | null => {
    if (!e) return null;
    if (e.ended || e.userId !== userId) return NOT_ALIVE;
    if (wall() < e.expiresAt && mono() - e.checkedAt < PREVIEW_LIVENESS_FRESH_MS) return { ok: true, expiresAt: e.expiresAt };
    return null;
  };

  return {
    bootId,

    mintToken(c) {
      const payload: TokenPayload = { p: c.p, u: c.u, s: c.s, h: c.h, n: random(16).toString('base64url'), b: bootId, e: Math.floor(mono()) + PREVIEW_TOKEN_TTL_MS };
      return signValue(keys.token, JSON.stringify(payload), hmac);
    },

    redeemToken(t, hostId) {
      const raw = openSigned(keys.token, t, hmac);
      if (typeof raw === 'string') return { ok: false, reason: raw };
      if (!exactKeys(raw, ['p', 'u', 's', 'h', 'n', 'b', 'e'])) return { ok: false, reason: 'bad-payload' };
      const { p, u, s, h, n, b, e } = raw;
      if (!isPreviewId(p) || !isUserId(u) || !isPublicId(s) || typeof h !== 'string' || !B64_43_RE.test(h)) return { ok: false, reason: 'bad-payload' };
      if (typeof n !== 'string' || !NONCE_RE.test(n) || typeof b !== 'string' || !BOOT_RE.test(b) || !isTime(e)) return { ok: false, reason: 'bad-payload' };
      if (b !== bootId) return { ok: false, reason: 'other-boot' };
      const now = mono();
      if (!(now < e)) return { ok: false, reason: 'expired' };
      pruneBurned(now, false);
      if (burned.has(n)) return { ok: false, reason: 'used' };
      burned.set(n, e + PREVIEW_BURN_KEEP_MS);
      if (p !== hostId) return { ok: false, reason: 'other-preview' };
      return { ok: true, token: { p, u, s, h, n, b, e } };
    },

    newState(p) {
      const value = signValue(keys.state, JSON.stringify({ p, x: random(16).toString('base64url'), i: wall() }), hmac);
      return { value, hash: stateHash(value) };
    },

    doneMarker(p) {
      return signValue(keys.state, JSON.stringify({ p, x: random(16).toString('base64url'), i: wall(), d: 1 }), hmac);
    },

    stateMatches(values, p, h) {
      if (typeof h !== 'string' || !B64_43_RE.test(h)) return false;
      const want = Buffer.from(h, 'latin1');
      let found = false;
      for (const v of values.slice(0, MAX_PREVIEW_COOKIES)) {
        const raw = openSigned(keys.state, v, hmac);
        if (typeof raw === 'string' || !exactKeys(raw, ['p', 'x', 'i'])) continue;
        if (raw.p !== p || typeof raw.x !== 'string' || !NONCE_RE.test(raw.x) || !isTime(raw.i)) continue;
        const age = wall() - raw.i;
        if (age > PREVIEW_STATE_MAX_AGE_MS || age < -PREVIEW_TOKEN_TTL_MS) continue;
        const got = Buffer.from(stateHash(v), 'latin1');
        if (got.length === want.length && timingSafeEqual(got, want)) found = true;
      }
      return found;
    },

    freshDoneMarker(values, p) {
      for (const v of values.slice(0, MAX_PREVIEW_COOKIES)) {
        const raw = openSigned(keys.state, v, hmac);
        if (typeof raw === 'string' || !exactKeys(raw, ['p', 'x', 'i', 'd']) || raw.d !== 1) continue;
        if (raw.p !== p || typeof raw.x !== 'string' || !NONCE_RE.test(raw.x) || !isTime(raw.i)) continue;
        const age = wall() - raw.i;
        if (age < PREVIEW_DONE_MARKER_MS && age > -PREVIEW_TOKEN_TTL_MS) return true;
      }
      return false;
    },

    issueCookie(c, sessionExpiresAt) {
      const i = wall();
      const e = Math.min(i + PREVIEW_COOKIE_LIFETIME_MS, Math.floor(sessionExpiresAt));
      const value = signValue(keys.cookie, JSON.stringify({ p: c.p, u: c.u, s: c.s, i, e }), hmac);
      return { value, maxAgeSec: Math.max(0, Math.ceil((e - i) / 1000)), e };
    },

    openCookie(value, hostId) {
      let c = verified.get(value);
      if (c === undefined) {
        const raw = openSigned(keys.cookie, value, hmac);
        if (typeof raw === 'string' || !exactKeys(raw, ['p', 'u', 's', 'i', 'e'])) return null;
        const { p, u, s, i, e } = raw;
        if (!isPreviewId(p) || !isUserId(u) || !isPublicId(s) || !isTime(i) || !isTime(e)) return null;
        c = Object.freeze({ p, u, s, i, e });
        verified.set(value, c);
        if (verified.size > VERIFIED_COOKIES) verified.delete(verified.keys().next().value as string);
      }
      if (c.p !== hostId || !(wall() < c.e)) return null;
      return c;
    },

    needsRenewal(c) {
      return c.e - wall() < PREVIEW_COOKIE_RENEW_MS;
    },

    liveness(publicId, userId) {
      const now = mono();
      sweep(now);
      const e = entries.get(publicId);
      if (e) e.usedAt = now;
      // a warm entry answers at once (no promise): the path of every request of a running app
      const known = verdict(e, userId);
      if (known) return known;
      const flight = flights.get(publicId) ?? readSession(publicId, userId);
      return flight.done.then(() => {
        // the entry the read left (fresh, whatever the clocks did meanwhile)
        const after = entries.get(publicId);
        if (!after || after.ended || after.userId !== userId || !(wall() < after.expiresAt)) return NOT_ALIVE;
        after.usedAt = mono();
        return { ok: true, expiresAt: after.expiresAt };
      });
    },

    stats() {
      pruneBurned(mono(), true);
      return { burned: burned.size, liveness: entries.size };
    },

    close() {
      unsubscribe();
    },
  };
}
