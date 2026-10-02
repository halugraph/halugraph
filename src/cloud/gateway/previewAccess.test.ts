/**
 * Preview access, the pure part (spec §13.7 Preview access): tokens, the access and state cookies, `safePreviewPath`,
 * the navigation predicates, liveness, the loop guard's inputs and the retiring worker. Injected wall and monotonic
 * clocks, keys, boot id, HMAC and session store — no I/O. The handler's budget and the answers built from these parts are
 * in previewHost.test.ts.
 */
import { createHash, createHmac } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { makeRng } from '../../shared/testHelpers';
import type { SessionEndReason, SessionRecord, SessionStore } from '../contracts';
import {
  createPreviewAccess,
  derivePreviewKeys,
  isNavigation,
  isServiceWorkerScript,
  isTopLevelNavigation,
  MAX_PREVIEW_COOKIES,
  previewCookieValues,
  PREVIEW_COOKIE_LIFETIME_MS,
  PREVIEW_TOKEN_TTL_MS,
  RETIRING_WORKER,
  safePreviewPath,
  signValue,
  singleParams,
  stateHash,
  type PreviewAccess,
} from './previewAccess';

const KEY = new Uint8Array(32).fill(7);
const P = 'abcdefghijklmnop';
const Q = 'qqqqqqqqqqqqqqqq';
const HOUR = 3_600_000;
const H43 = 'h'.repeat(43);
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

/** Sessions with `peek` (counted, optionally held), `list` and `onEnded`. */
function fakeSessions() {
  const records = new Map<string, SessionRecord>();
  const listeners = new Set<(r: SessionRecord, why: SessionEndReason) => void>();
  let hold: Promise<void> | null = null;
  const s = {
    records,
    peeks: 0,
    lists: 0,
    hold(p: Promise<void> | null) {
      hold = p;
    },
    add(publicId: string, userId: number, expiresAt = Date.UTC(2026, 9, 5)) {
      const r: SessionRecord = { publicId, userId, createdAt: 0, lastUsedAt: 0, expiresAt };
      records.set(publicId, r);
      return r;
    },
    end(publicId: string, why: SessionEndReason = 'logout') {
      const r = records.get(publicId);
      records.delete(publicId);
      if (r) for (const l of listeners) l(r, why);
    },
    async peek(publicId: string) {
      s.peeks++;
      if (hold) await hold;
      return records.get(publicId) ?? null;
    },
    async list(userId: number) {
      s.lists++;
      return [...records.values()].filter((r) => r.userId === userId);
    },
    onEnded(cb: (r: SessionRecord, why: SessionEndReason) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    listeners,
  };
  return s;
}

function setup(o: { bootId?: string; sessions?: ReturnType<typeof fakeSessions>; hmac?: (key: Uint8Array, data: string) => Buffer } = {}) {
  let wall = Date.UTC(2026, 9, 2, 12);
  let mono = 5_000_000;
  const sessions = o.sessions ?? fakeSessions();
  const access = createPreviewAccess({
    sessionKey: KEY,
    clock: { now: () => wall },
    monotonic: () => mono,
    sessions: sessions as unknown as Pick<SessionStore, 'peek' | 'list' | 'onEnded'>,
    ...(o.bootId ? { bootId: o.bootId } : {}),
    ...(o.hmac ? { hmac: o.hmac } : {}),
  });
  return {
    access,
    sessions,
    wall: () => wall,
    mono: () => mono,
    advanceWall: (ms: number) => void (wall += ms),
    advanceMono: (ms: number) => void (mono += ms),
  };
}

const claims = (over: Partial<{ p: string; u: number; s: string; h: string }> = {}) => ({ p: P, u: 7, s: 'session-public-id-1', h: H43, ...over });

describe('tokens (spec §13.7 Preview access, Tokens)', () => {
  it('round-trip: "1." payload "." mac with the seven keys; a token is single use', () => {
    const { access, mono } = setup({ bootId: 'Ym9vdGlkLTE' });
    const t = access.mintToken(claims());
    expect(t).toMatch(/^1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(t.length).toBeLessThanOrEqual(512);
    const payload = JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8'));
    expect(Object.keys(payload).sort()).toEqual(['b', 'e', 'h', 'n', 'p', 's', 'u']);
    expect(payload).toMatchObject({ p: P, u: 7, s: 'session-public-id-1', h: H43, b: 'Ym9vdGlkLTE', e: mono() + PREVIEW_TOKEN_TTL_MS });
    expect(payload.n).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const r = access.redeemToken(t, P);
    expect(r).toEqual({ ok: true, token: payload });
    expect(access.redeemToken(t, P)).toEqual({ ok: false, reason: 'used' });
    // two tokens of the same claims differ (their nonces)
    expect(access.mintToken(claims())).not.toBe(access.mintToken(claims()));
  });

  it('a random byte flip, truncation or extension of a token, an access cookie or a state cookie never verifies (seeded property test)', () => {
    const seed = 0x5eed_0713;
    const rng = makeRng(seed);
    const { access, wall } = setup();
    const mutate = (v: string): string => {
      for (;;) {
        let m: string;
        const kind = rng.int(3);
        if (kind === 0) {
          const i = rng.int(v.length);
          const c = v.charCodeAt(i) ^ (1 << rng.int(7));
          m = v.slice(0, i) + String.fromCharCode(c) + v.slice(i + 1);
        } else if (kind === 1) m = v.slice(0, rng.int(v.length));
        else {
          const alphabet = 'AQgw_-.=0aZz9+/ ';
          let extra = '';
          for (let k = 0, n = 1 + rng.int(4); k < n; k++) extra += rng.pick([...alphabet]);
          m = v + extra;
        }
        if (m !== v) return m;
      }
    };
    for (let i = 0; i < 1000; i++) {
      const t = access.mintToken(claims());
      const mt = mutate(t);
      expect(access.redeemToken(mt, P).ok, `seed ${seed}, case ${i}: token ${JSON.stringify(mt)}`).toBe(false);
      const cookie = access.issueCookie({ p: P, u: 7, s: 'session-public-id-1' }, wall() + 24 * HOUR).value;
      expect(access.openCookie(cookie, P)).not.toBeNull(); // remembered as verified: a near copy must not ride on it
      const mc = mutate(cookie);
      expect(access.openCookie(mc, P), `seed ${seed}, case ${i}: cookie ${JSON.stringify(mc)}`).toBeNull();
      const state = access.newState(P).value;
      const ms = mutate(state);
      expect(access.stateMatches([ms], P, stateHash(ms)), `seed ${seed}, case ${i}: state ${JSON.stringify(ms)}`).toBe(false);
      const done = access.doneMarker(P);
      expect(access.freshDoneMarker([mutate(done)], P), `seed ${seed}, case ${i}: done marker`).toBe(false);
    }
    // the originals still verify (the property is not vacuous)
    const t = access.mintToken(claims());
    expect(access.redeemToken(t, P).ok).toBe(true);
  });

  it('domain separation: a MAC under K_cookie, K_state or the raw session-key never verifies as a token — and likewise for the others', () => {
    const { access, wall, mono } = setup({ bootId: 'Ym9vdGlkLTE' });
    const keys = derivePreviewKeys(KEY);
    const all = [keys.token, keys.cookie, keys.state, Buffer.from(KEY)];
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) expect(Buffer.compare(all[i], all[j])).not.toBe(0);
    expect(keys.token).toEqual(createHmac('sha256', KEY).update('halugraph preview token v1').digest());
    expect(keys.cookie).toEqual(createHmac('sha256', KEY).update('halugraph preview cookie v1').digest());
    expect(keys.state).toEqual(createHmac('sha256', KEY).update('halugraph preview state v1').digest());
    const token = JSON.stringify({ p: P, u: 7, s: 'session-public-id-1', h: H43, n: 'n'.repeat(22), b: 'Ym9vdGlkLTE', e: mono() + 1000 });
    const cookie = JSON.stringify({ p: P, u: 7, s: 'session-public-id-1', i: wall(), e: wall() + HOUR });
    const state = JSON.stringify({ p: P, x: 'x'.repeat(22), i: wall() });
    // the right key verifies (so each refusal below is the key's doing)
    expect(access.redeemToken(signValue(keys.token, token), P).ok).toBe(true);
    expect(access.openCookie(signValue(keys.cookie, cookie), P)).not.toBeNull();
    const goodState = signValue(keys.state, state);
    expect(access.stateMatches([goodState], P, stateHash(goodState))).toBe(true);
    for (const k of [keys.cookie, keys.state, KEY]) {
      const n = JSON.stringify({ ...JSON.parse(token), n: createHash('sha256').update(String(k[0]) + Buffer.from(k).toString('hex')).digest('base64url').slice(0, 22) });
      expect(access.redeemToken(signValue(k, n), P)).toEqual({ ok: false, reason: 'bad-mac' });
    }
    for (const k of [keys.token, keys.state, KEY]) expect(access.openCookie(signValue(k, cookie), P)).toBeNull();
    for (const k of [keys.token, keys.cookie, KEY]) {
      const v = signValue(k, state);
      expect(access.stateMatches([v], P, stateHash(v))).toBe(false);
    }
  });

  it('only the canonical spelling of a MAC verifies: the last character\'s two spare bits must be zero', () => {
    const { access, wall } = setup();
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    /** The spellings of the same 32 MAC bytes: the last character with other spare bits. */
    const siblings = (v: string) => {
      const last = B64.indexOf(v[v.length - 1]);
      expect(last % 4).toBe(0);
      return [1, 2, 3].map((d) => v.slice(0, -1) + B64[last + d]);
    };
    const t = access.mintToken(claims());
    for (const x of siblings(t)) {
      expect(Buffer.from(x.split('.')[2], 'base64url')).toEqual(Buffer.from(t.split('.')[2], 'base64url'));
      expect(access.redeemToken(x, P)).toEqual({ ok: false, reason: 'malformed' });
    }
    expect(access.redeemToken(t, P).ok).toBe(true);
    const c = access.issueCookie({ p: P, u: 7, s: 'x' }, wall() + HOUR).value;
    for (const x of siblings(c)) expect(access.openCookie(x, P)).toBeNull();
    expect(access.openCookie(c, P)).not.toBeNull();
    for (const x of siblings(c)) expect(access.openCookie(x, P)).toBeNull(); // also once the right one is remembered
    const st = access.newState(P);
    for (const x of siblings(st.value)) expect(access.stateMatches([x], P, stateHash(x))).toBe(false);
  });

  it('expiry on the monotonic clock: e − 1 is accepted, e refused; a wall-clock jump of +1 h changes nothing', () => {
    const t1 = setup();
    const a = t1.access.mintToken(claims());
    t1.advanceWall(HOUR);
    t1.advanceMono(PREVIEW_TOKEN_TTL_MS - 1);
    expect(t1.access.redeemToken(a, P).ok).toBe(true);
    const t2 = setup();
    const b = t2.access.mintToken(claims());
    t2.advanceWall(-HOUR);
    t2.advanceMono(PREVIEW_TOKEN_TTL_MS);
    expect(t2.access.redeemToken(b, P)).toEqual({ ok: false, reason: 'expired' });
  });

  it('burned on presentation: a token that met the wrong state is refused when it comes again with the right one; the burned set empties after e + 5 s', () => {
    const { access, advanceMono } = setup();
    const right = access.newState(P);
    const wrong = access.newState(P);
    const t = access.mintToken(claims({ h: right.hash }));
    const first = access.redeemToken(t, P);
    expect(first.ok).toBe(true);
    expect(access.stateMatches([wrong.value], P, first.ok ? first.token.h : '')).toBe(false);
    expect(access.redeemToken(t, P)).toEqual({ ok: false, reason: 'used' });
    expect(access.stats().burned).toBe(1);
    // another preview's host also burns it (p is checked after the burn)
    const other = access.mintToken(claims());
    expect(access.redeemToken(other, Q)).toEqual({ ok: false, reason: 'other-preview' });
    expect(access.redeemToken(other, P)).toEqual({ ok: false, reason: 'used' });
    expect(access.stats().burned).toBe(2);
    advanceMono(PREVIEW_TOKEN_TTL_MS + 5_000 - 1);
    expect(access.stats().burned).toBe(2);
    advanceMono(1);
    expect(access.stats().burned).toBe(0);
  });

  it('boot id: another instance with the same key refuses this one\'s tokens, but takes its access cookies after exactly one peek', async () => {
    const sessions = fakeSessions();
    sessions.add('session-public-id-1', 7);
    const one = setup({ sessions });
    const two = setup({ sessions });
    expect(one.access.bootId).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(one.access.bootId).not.toBe(two.access.bootId);
    const t = one.access.mintToken(claims());
    expect(two.access.redeemToken(t, P)).toEqual({ ok: false, reason: 'other-boot' });
    expect(one.access.redeemToken(t, P).ok).toBe(true); // the other instance did not burn it
    const c = one.access.issueCookie({ p: P, u: 7, s: 'session-public-id-1' }, one.wall() + 24 * HOUR);
    const opened = two.access.openCookie(c.value, P);
    expect(opened).toMatchObject({ p: P, u: 7, s: 'session-public-id-1' });
    sessions.peeks = 0;
    for (let i = 0; i < 5; i++) expect((await two.access.liveness('session-public-id-1', 7)).ok).toBe(true);
    expect(sessions.peeks).toBe(1);
  });

  it('state binding: refused without a state cookie, with another state, a done marker, an unsigned or forged value, another preview\'s state, or one older than 600 s', () => {
    const { access, advanceWall } = setup();
    const keys = derivePreviewKeys(KEY);
    const s = access.newState(P);
    expect(s.value).toMatch(/^1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(s.hash).toBe(createHash('sha256').update(s.value).digest('base64url'));
    expect(access.stateMatches([s.value], P, s.hash)).toBe(true);
    expect(access.stateMatches([], P, s.hash)).toBe(false);
    expect(access.stateMatches([access.newState(P).value], P, s.hash)).toBe(false);
    // the right one among others (a partitioned and an unpartitioned value)
    expect(access.stateMatches(['junk', access.newState(P).value, s.value], P, s.hash)).toBe(true);
    const done = access.doneMarker(P);
    expect(access.stateMatches([done], P, stateHash(done))).toBe(false);
    // as a script would write it: unsigned, or signed with nothing it knows
    const raw = b64(JSON.stringify({ p: P, x: 'x'.repeat(22), i: Date.UTC(2026, 9, 2, 12) }));
    for (const forged of [raw, `1.${raw}`, `1.${raw}.`, `1.${raw}.${'A'.repeat(43)}`, `1.${raw}.${createHmac('sha256', 'guess').update(`1.${raw}`).digest('base64url')}`]) {
      expect(access.stateMatches([forged], P, stateHash(forged)), forged).toBe(false);
    }
    const otherPreview = access.newState(Q);
    expect(access.stateMatches([otherPreview.value], P, otherPreview.hash)).toBe(false);
    // a hand-signed one with extra keys or a done flag that is not 1
    for (const bad of [{ p: P, x: 'x'.repeat(22), i: Date.UTC(2026, 9, 2, 12), z: 1 }, { p: P, x: 'x'.repeat(22), i: Date.UTC(2026, 9, 2, 12), d: 2 }, { p: P, x: 1, i: 0 }]) {
      const v = signValue(keys.state, JSON.stringify(bad));
      expect(access.stateMatches([v], P, stateHash(v)), JSON.stringify(bad)).toBe(false);
    }
    advanceWall(600_000);
    expect(access.stateMatches([s.value], P, s.hash)).toBe(true);
    advanceWall(1);
    expect(access.stateMatches([s.value], P, s.hash)).toBe(false);
  });

  it('refused before any HMAC: a 513-character token; refused after the MAC: bad base64url, bad JSON, an extra or missing key, wrong types', () => {
    let hmacs = 0;
    const counting = (key: Uint8Array, data: string) => {
      hmacs++;
      return createHmac('sha256', key).update(data).digest();
    };
    const { access, mono } = setup({ hmac: counting, bootId: 'Ym9vdGlkLTE' });
    hmacs = 0;
    const long = `1.${'A'.repeat(513 - 46)}.${'A'.repeat(43)}`;
    expect(long).toHaveLength(513);
    for (const t of [long, 'x'.repeat(10_000), '', null, undefined, '2.abc.' + 'A'.repeat(43), '1.abc', '1..' + 'A'.repeat(43), '1.a b.' + 'A'.repeat(43), '1.abc.' + 'A'.repeat(42)]) {
      expect(access.redeemToken(t as string, P), String(t).slice(0, 40)).toEqual({ ok: false, reason: 'malformed' });
    }
    expect(hmacs).toBe(0);
    const keys = derivePreviewKeys(KEY);
    const good = { p: P, u: 7, s: 'session-public-id-1', h: H43, n: 'n'.repeat(22), b: 'Ym9vdGlkLTE', e: mono() + 1000 };
    const signedRaw = (payload: string) => `1.${payload}.${createHmac('sha256', keys.token).update(`1.${payload}`).digest('base64url')}`;
    const bad: [string, string][] = [
      ['bad base64url', signedRaw('%%%%')],
      ['bad JSON', signValue(keys.token, '{"p":')],
      ['not an object', signValue(keys.token, '[1,2]')],
      ['an extra key', signValue(keys.token, JSON.stringify({ ...good, x: 1 }))],
      ['a missing key', signValue(keys.token, JSON.stringify({ ...good, n: undefined }))],
      ['u a string', signValue(keys.token, JSON.stringify({ ...good, u: '7' }))],
      ['u 0', signValue(keys.token, JSON.stringify({ ...good, u: 0 }))],
      ['p not a preview id', signValue(keys.token, JSON.stringify({ ...good, p: 'ABCDEFGHIJKLMNOP' }))],
      ['h short', signValue(keys.token, JSON.stringify({ ...good, h: 'h'.repeat(42) }))],
      ['e a string', signValue(keys.token, JSON.stringify({ ...good, e: String(good.e) }))],
      ['e fractional', signValue(keys.token, JSON.stringify({ ...good, e: good.e + 0.5 }))],
      ['s empty', signValue(keys.token, JSON.stringify({ ...good, s: '' }))],
      ['n wrong', signValue(keys.token, JSON.stringify({ ...good, n: 'n'.repeat(21) }))],
    ];
    for (const [what, t] of bad) expect(access.redeemToken(t, P).ok, what).toBe(false);
    expect(access.redeemToken(signValue(keys.token, JSON.stringify(good)), P).ok).toBe(true);
    // none of the bad ones burned anything
    expect(access.stats().burned).toBe(1);
  });
});

describe('the access cookie (spec §13.7 Preview access)', () => {
  it('"1." payload "." mac over {p, u, s, i, e}; about 200 bytes; e = min(now + 12 h, the session\'s expiresAt), Max-Age to match', () => {
    const { access, wall } = setup();
    const c = access.issueCookie({ p: P, u: 7, s: 'Ab3_-Ab3_-Ab3_-Ab3_-Ab' }, wall() + 48 * HOUR);
    expect(c.value).toMatch(/^1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(c.value.length).toBeLessThan(260);
    expect(c.e).toBe(wall() + PREVIEW_COOKIE_LIFETIME_MS);
    expect(c.maxAgeSec).toBe(12 * 3600);
    expect(access.openCookie(c.value, P)).toEqual({ p: P, u: 7, s: 'Ab3_-Ab3_-Ab3_-Ab3_-Ab', i: wall(), e: c.e });
    const short = access.issueCookie({ p: P, u: 7, s: 'x' }, wall() + 5 * HOUR + 1);
    expect(short.e).toBe(wall() + 5 * HOUR + 1);
    expect(short.maxAgeSec).toBe(5 * 3600 + 1); // rounded up
  });
  it('refused: another preview\'s host, expired (e ≤ now), longer than 512, another key', () => {
    const { access, wall, advanceWall } = setup();
    const c = access.issueCookie({ p: P, u: 7, s: 'x' }, wall() + 2 * HOUR);
    expect(access.openCookie(c.value, Q)).toBeNull();
    expect(access.openCookie('x'.repeat(513), P)).toBeNull();
    advanceWall(2 * HOUR - 1);
    expect(access.openCookie(c.value, P)).not.toBeNull();
    advanceWall(1);
    expect(access.openCookie(c.value, P)).toBeNull();
    const other = createPreviewAccess({ sessionKey: new Uint8Array(32).fill(8), clock: { now: () => wall() - HOUR }, sessions: fakeSessions() as never });
    expect(access.openCookie(other.issueCookie({ p: P, u: 7, s: 'x' }, wall() + HOUR).value, P)).toBeNull();
  });
  it('sliding: renewed once less than 6 h are left', () => {
    const { access, wall } = setup();
    const opened = (e: number) => ({ p: P, u: 7, s: 'x', i: wall(), e });
    expect(access.needsRenewal(opened(wall() + 6 * HOUR - 60_000))).toBe(true);
    expect(access.needsRenewal(opened(wall() + 6 * HOUR + 60_000))).toBe(false);
  });
});

describe('the state cookie and its done marker (spec §13.7 Preview access, Loop guard)', () => {
  it('a done marker counts for 30 s, only for its own preview; a state is never a done marker', () => {
    const { access, advanceWall } = setup();
    const done = access.doneMarker(P);
    expect(access.freshDoneMarker([done], P)).toBe(true);
    expect(access.freshDoneMarker([done], Q)).toBe(false);
    expect(access.freshDoneMarker([access.newState(P).value], P)).toBe(false);
    expect(access.freshDoneMarker(['junk', done], P)).toBe(true);
    advanceWall(29_000);
    expect(access.freshDoneMarker([done], P)).toBe(true);
    advanceWall(1_001);
    expect(access.freshDoneMarker([done], P)).toBe(false);
  });
});

describe('safePreviewPath (spec §13.7 Preview access: r)', () => {
  it.each([
    ['/', '/'],
    ['/preview/x/?a=b', '/preview/x/?a=b'],
    ['/preview/latest/index.html?q=%0d%0a&x=1', '/preview/latest/index.html?q=%0d%0a&x=1'],
    ['/a%20b/', '/a%20b/'],
    ['/preview/x/#frag', '/preview/x/#frag'],
  ])('%j → %j', (raw, want) => expect(safePreviewPath(raw)).toBe(want));
  it.each([
    null,
    undefined,
    '',
    'preview/',
    '//evil.example/',
    '//',
    '/\\evil.example',
    '/a\\b',
    '/a\r\nSet-Cookie: x=1',
    '/a\tb',
    '/a b',
    '/ünï/',
    '/_',
    '/_/',
    '/_/preview-auth',
    '/_/preview-auth?t=x',
    '/_/preview-denied?r=/',
    '/%5F/preview-auth',
    '/%5f/x',
    '/_?x',
    '/a/../_/preview-auth',
    '/a/%2e%2e/b',
    '/a%2fb',
    'https://evil.example/',
    'javascript:alert(1)',
  ])('%j → /', (raw) => expect(safePreviewPath(raw as string)).toBe('/'));
  it('keeps no CR or LF, whatever URLSearchParams gives back (it stays literal text)', () => {
    const q = new URLSearchParams({ r: '/x?y=%0d%0a' });
    expect(safePreviewPath(new URLSearchParams(q.toString()).get('r'))).toBe('/x?y=%0d%0a');
    const crlf = new URLSearchParams('r=%2Fx%0D%0Ay');
    expect(crlf.get('r')).toBe('/x\r\ny');
    expect(safePreviewPath(crlf.get('r'))).toBe('/');
  });
  it('at most 600 characters: longer → the path without its query when it fits, else /', () => {
    const path = '/preview/' + 'a'.repeat(100) + '/';
    expect(safePreviewPath(path + '?' + 'q'.repeat(600 - path.length - 1))).toHaveLength(600);
    expect(safePreviewPath(path + '?' + 'q'.repeat(600 - path.length))).toBe(path);
    expect(safePreviewPath('/' + 'p'.repeat(600))).toBe('/');
    expect(safePreviewPath('/' + 'p'.repeat(599))).toHaveLength(600);
  });
});

describe('request parameters (spec §13.7 Preview access)', () => {
  it('each named parameter exactly once; a missing or repeated one → null (others are ignored)', () => {
    expect(singleParams(new URLSearchParams('id=a&h=b&r=%2F'), ['id', 'h', 'r'])).toEqual({ id: 'a', h: 'b', r: '/' });
    expect(singleParams(new URLSearchParams('id=a&h=b&r=%2F&x=1&x=2'), ['id', 'h', 'r'])).toEqual({ id: 'a', h: 'b', r: '/' });
    for (const q of ['id=a&h=b', 'id=a&id=a&h=b&r=/', 'id=a&h=b&r=/&r=/x', 'r=/&t=1&t=1']) expect(singleParams(new URLSearchParams(q), ['id', 'h', 'r']), q).toBeNull();
    expect(singleParams(new URLSearchParams('t=1&r=/&r=/'), ['t', 'r'])).toBeNull();
  });
});

describe('navigation predicates (Fetch Metadata)', () => {
  const nav = (dest: string, extra: IncomingHttpHeaders = {}): IncomingHttpHeaders => ({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': dest, ...extra });
  it('a navigation is a GET with mode navigate, dest document / iframe / frame, and no Sec-Purpose', () => {
    for (const dest of ['document', 'iframe', 'frame', 'Document', ' iframe ']) expect(isNavigation('GET', nav(dest)), dest).toBe(true);
    for (const dest of ['object', 'embed', 'image', 'script', 'empty', 'serviceworker']) expect(isNavigation('GET', nav(dest)), dest).toBe(false);
    expect(isNavigation('HEAD', nav('document'))).toBe(false);
    expect(isNavigation('POST', nav('document'))).toBe(false);
    expect(isNavigation('GET', { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).toBe(false);
    expect(isNavigation('GET', {})).toBe(false);
    for (const purpose of ['prefetch', 'prefetch;prerender', 'prefetch;anonymous-client-ip']) expect(isNavigation('GET', nav('document', { 'sec-purpose': purpose })), purpose).toBe(false);
    expect(isNavigation('GET', nav('document', { purpose: 'prefetch' }))).toBe(false);
  });
  it('top level: dest document, or no Fetch Metadata at all; never a frame or a speculative load', () => {
    expect(isTopLevelNavigation(nav('document'))).toBe(true);
    expect(isTopLevelNavigation({})).toBe(true);
    expect(isTopLevelNavigation(nav('iframe'))).toBe(false);
    expect(isTopLevelNavigation(nav('frame'))).toBe(false);
    expect(isTopLevelNavigation(nav('document', { 'sec-purpose': 'prefetch;prerender' }))).toBe(false);
  });
  it('a service-worker script request: Service-Worker: script, or Sec-Fetch-Dest: serviceworker', () => {
    expect(isServiceWorkerScript({ 'service-worker': 'script' })).toBe(true);
    expect(isServiceWorkerScript({ 'service-worker': ' Script ' })).toBe(true);
    expect(isServiceWorkerScript({ 'sec-fetch-dest': 'serviceworker' })).toBe(true);
    expect(isServiceWorkerScript({ 'sec-fetch-dest': 'worker' })).toBe(false);
    expect(isServiceWorkerScript({})).toBe(false);
  });
  it('the retiring worker is the spec\'s two lines', () => {
    expect(RETIRING_WORKER).toBe(
      "self.addEventListener('install', () => self.skipWaiting());\nself.addEventListener('activate', (e) => e.waitUntil(self.registration.unregister()));\n",
    );
  });
});

describe('reading the access cookie', () => {
  const req = (cookie: string) => ({ headers: { cookie } }) as unknown as IncomingMessage;
  it('every value of the name; more than 4 → none, and says so', () => {
    expect(previewCookieValues(req('hlg_preview=a; x=1; hlg_preview=b'), 'hlg_preview')).toEqual({ values: ['a', 'b'], tooMany: false });
    const four = Array.from({ length: MAX_PREVIEW_COOKIES }, (_, i) => `hlg_preview=v${i}`).join('; ');
    expect(previewCookieValues(req(four), 'hlg_preview').values).toHaveLength(4);
    expect(previewCookieValues(req(`${four}; hlg_preview=v4`), 'hlg_preview')).toEqual({ values: [], tooMany: true });
    expect(previewCookieValues(req('x=1'), 'hlg_preview')).toEqual({ values: [], tooMany: false });
  });
});

describe('liveness (spec §13.7 Preview access, Liveness)', () => {
  const SID = 'session-public-id-1';
  function live() {
    const t = setup();
    t.sessions.add(SID, 7);
    return t;
  }
  it('a warm entry costs no store read; a cold one exactly one peek; 200 concurrent cold requests one peek; after 60 s one more', async () => {
    const t = live();
    let release!: () => void;
    t.sessions.hold(new Promise<void>((r) => (release = r)));
    const all = Array.from({ length: 200 }, () => t.access.liveness(SID, 7));
    await Promise.resolve();
    release();
    t.sessions.hold(null);
    for (const r of await Promise.all(all)) expect(r).toEqual({ ok: true, expiresAt: Date.UTC(2026, 9, 5) });
    expect(t.sessions.peeks).toBe(1);
    for (let i = 0; i < 50; i++) expect((await t.access.liveness(SID, 7)).ok).toBe(true);
    expect(t.sessions.peeks).toBe(1);
    t.advanceMono(59_999);
    await t.access.liveness(SID, 7);
    expect(t.sessions.peeks).toBe(1);
    t.advanceMono(1);
    await t.access.liveness(SID, 7);
    await t.access.liveness(SID, 7);
    expect(t.sessions.peeks).toBe(2);
  });
  it('onEnded → refused with no read; an end during a peek in flight wins', async () => {
    const t = live();
    expect((await t.access.liveness(SID, 7)).ok).toBe(true);
    t.sessions.peeks = 0;
    t.sessions.end(SID);
    expect(await t.access.liveness(SID, 7)).toEqual({ ok: false });
    expect(t.sessions.peeks).toBe(0);
    // in flight: the store still has it when the read starts, the end arrives before the read returns
    t.sessions.add('session-public-id-2', 7);
    let release!: () => void;
    t.sessions.hold(new Promise<void>((r) => (release = r)));
    const pending = t.access.liveness('session-public-id-2', 7);
    await Promise.resolve();
    const record = t.sessions.records.get('session-public-id-2')!;
    for (const l of t.sessions.listeners) l(record, 'logout'); // the end is heard, the fake store still answers with it
    release();
    expect(await pending).toEqual({ ok: false });
    t.sessions.hold(null);
    t.advanceMono(120_000);
    expect(await t.access.liveness('session-public-id-2', 7)).toEqual({ ok: false });
    expect(t.sessions.peeks).toBe(1);
  });
  it('another user\'s cookie for the session → refused; a cached expiresAt that passed → a new peek, not a refusal; a null peek → ended, later requests read nothing', async () => {
    const t = live();
    expect((await t.access.liveness(SID, 7)).ok).toBe(true);
    expect(await t.access.liveness(SID, 8)).toEqual({ ok: false });
    // the session lived on (the main site touched it): the cached expiresAt passes, the store says later
    t.sessions.records.get(SID)!.expiresAt = Date.UTC(2026, 9, 9);
    t.advanceWall(Date.UTC(2026, 9, 5) - t.wall());
    t.sessions.peeks = 0;
    expect(await t.access.liveness(SID, 7)).toEqual({ ok: true, expiresAt: Date.UTC(2026, 9, 9) });
    expect(t.sessions.peeks).toBe(1);
    t.sessions.records.delete(SID); // a file removed behind the gateway's back
    t.advanceMono(60_000);
    expect(await t.access.liveness(SID, 7)).toEqual({ ok: false });
    t.advanceMono(5 * 60_000);
    expect(await t.access.liveness(SID, 7)).toEqual({ ok: false });
    expect(t.sessions.peeks).toBe(2);
  });
  it('entries unused for 15 min are dropped (the map holds only sessions that recently used a preview)', async () => {
    const t = live();
    t.sessions.add('session-public-id-2', 8);
    await t.access.liveness(SID, 7);
    await t.access.liveness('session-public-id-2', 8);
    expect(t.access.stats().liveness).toBe(2);
    t.advanceMono(10 * 60_000);
    await t.access.liveness(SID, 7);
    t.advanceMono(5 * 60_000 + 1);
    await t.access.liveness(SID, 7);
    expect(t.access.stats().liveness).toBe(1);
  });
  it('a store without peek: the user\'s session list (one read per 60 s too)', async () => {
    const sessions = fakeSessions();
    sessions.add(SID, 7);
    const noPeek = { list: sessions.list, onEnded: sessions.onEnded } as unknown as Pick<SessionStore, 'peek' | 'list' | 'onEnded'>;
    const access: PreviewAccess = createPreviewAccess({ sessionKey: KEY, clock: { now: () => Date.UTC(2026, 9, 2, 12) }, monotonic: () => 0, sessions: noPeek });
    expect(await access.liveness(SID, 7)).toEqual({ ok: true, expiresAt: Date.UTC(2026, 9, 5) });
    expect(await access.liveness(SID, 7)).toEqual({ ok: true, expiresAt: Date.UTC(2026, 9, 5) });
    expect(sessions.lists).toBe(1);
    expect(await access.liveness('session-public-id-9', 7)).toEqual({ ok: false });
  });
  it('close() stops listening to session ends', () => {
    const t = live();
    expect(t.sessions.listeners.size).toBe(1);
    t.access.close();
    expect(t.sessions.listeners.size).toBe(0);
  });
});
