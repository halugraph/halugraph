import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLoginRecordStore, LOGIN_TTL_MS, PENDING_PER_NETWORK, safeReturnPath, signedInLocation, stateMatches } from './loginRecords';
import { fakeClock } from './testTimers';

const WIN = process.platform === 'win32';
let dataDir: string;
beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-login-'));
});
afterEach(async () => {
  await fsp.rm(dataDir, { recursive: true, force: true });
});

describe('signedInLocation (spec §13.3: where a signed-in user goes — a completed sign-in, "Sign in" when already signed in)', () => {
  it('the validated return; / (none, empty, or one the return rule refuses) → the user\'s dashboard', () => {
    for (const ret of [null, undefined, '', '/', '//evil.com', 'https://evil.com/', '/_/auth/login?return=/x', '/_/signin', '/a/..//evil.com'])
      expect(signedInLocation(ret, 'skmp'), JSON.stringify(ret)).toBe('/skmp/');
    expect(signedInLocation('/skmp/synth/?x=1', 'skmp')).toBe('/skmp/synth/?x=1');
    expect(signedInLocation('/_/admin/', 'skmp')).toBe('/_/admin/');
    expect(signedInLocation('/anna/', 'skmp')).toBe('/anna/');
    expect(signedInLocation('/skmp/ünï/', 'skmp')).toBe('/skmp/%C3%BCn%C3%AF/');
  });
  it('is safeReturnPath\'s rule: a short validated path comes back unchanged', () => {
    for (const p of ['/skmp/%C3%BCn%C3%AF/', '/skmp/?target=my-synth', '/_/preview-handoff?id=abcdefghijklmnop&r=%2F'])
      expect(signedInLocation(safeReturnPath(p), 'skmp')).toBe(safeReturnPath(p));
  });
  it('safeReturnPath limits its input, not its output: a second pass may refuse what the first kept (so the callback answers its record\'s return as kept, never signedInLocation of it)', () => {
    const kept = safeReturnPath(`/skmp/?q=${'ü'.repeat(400)}`);
    expect(kept.length).toBeGreaterThan(2048);
    expect(safeReturnPath(kept)).toBe('/');
  });
});

describe('safeReturnPath (spec §13.3: only a path; never //, /\\, control characters)', () => {
  it('keeps plain paths and queries', () => {
    expect(safeReturnPath('/skmp/my-synth/')).toBe('/skmp/my-synth/');
    expect(safeReturnPath('/skmp/?tab=sessions')).toBe('/skmp/?tab=sessions');
    expect(safeReturnPath('/_/admin/')).toBe('/_/admin/');
    expect(safeReturnPath('/skmp/ünï/')).toBe('/skmp/%C3%BCn%C3%AF/');
  });
  it('falls back to / for anything that could leave the site', () => {
    for (const bad of [
      null,
      '',
      'skmp/',
      '//evil.com',
      '//evil.com/x',
      '/\\evil.com',
      '\\\\evil.com',
      '/x\\..\\..\\evil',
      'javascript:alert(1)',
      'https://evil.com/',
      ' /skmp/',
      '/\t/evil.com',
      '/\n/evil.com',
      '/skmp/\u0000',
      '/skmp/\u007f',
      '/.//evil.com',
      '/a/..//evil.com',
      '/%2e%2e//evil.com',
      '/x'.repeat(2000),
    ])
      expect(safeReturnPath(bad), JSON.stringify(bad)).toBe('/');
  });
  it('never returns into the login itself (no loops)', () => {
    expect(safeReturnPath('/_/auth/login?return=/x')).toBe('/');
    expect(safeReturnPath('/_/auth/callback?code=1')).toBe('/');
    expect(safeReturnPath('/_/AUTH/login')).toBe('/');
    // the password sign-in page (auth: password) and its route
    expect(safeReturnPath('/_/signin')).toBe('/');
    expect(safeReturnPath('/_/signin?return=/x')).toBe('/');
    expect(safeReturnPath('/_/signup')).toBe('/');
    expect(safeReturnPath('/_/SignUp?return=/x')).toBe('/');
    expect(safeReturnPath('/_/signups')).toBe('/_/signups');
    expect(safeReturnPath('/_/SignIn/')).toBe('/');
    expect(safeReturnPath('/_/auth/password')).toBe('/');
    expect(safeReturnPath('/_/signing-off/')).toBe('/_/signing-off/');
  });
  it('keeps the longest preview hand-off whole (spec §13.7 Preview access: r of 600 characters, every one encoded)', () => {
    // every character of r but the first is one URLSearchParams encodes (%25): the encoded hand-off is the longest
    const r = '/' + '%'.repeat(599);
    const handoff = `/_/preview-handoff?${new URLSearchParams({ id: 'abcdefghijklmnop', h: 'H'.repeat(43), r })}`;
    expect(handoff).toHaveLength(1887);
    expect(safeReturnPath(handoff)).toBe(handoff);
    // what the sign-in reads back from its own return parameter
    expect(safeReturnPath(new URLSearchParams(`return=${encodeURIComponent(handoff)}`).get('return'))).toBe(handoff);
    expect(new URLSearchParams(handoff.split('?')[1]).get('r')).toBe(r);
  });
  it('resolves dot segments before the checks', () => {
    expect(safeReturnPath('/skmp/a/../b/')).toBe('/skmp/b/');
    expect(safeReturnPath('/x/../_/auth/login')).toBe('/');
  });
});

describe.skipIf(WIN)('login records (state + PKCE, single use, 10 minutes) — cloud mode is Linux-only (spec §13)', () => {
  it('creates a record with a 32-byte state and a 64-byte S256 verifier; the cookie value is its only key', async () => {
    const clock = fakeClock();
    const store = createLoginRecordStore({ dataDir, clock });
    const r = await store.create('/skmp/');
    expect(r.cookieValue).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rec = await store.consume(r.cookieValue);
    expect(rec).toMatchObject({ returnTo: '/skmp/', expiresAt: clock.now() + LOGIN_TTL_MS });
    expect(rec!.codeVerifier).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(createHash('sha256').update(rec!.codeVerifier).digest('base64url')).toBe(r.codeChallenge);
    expect(stateMatches(r.state, rec!.stateHash)).toBe(true);
  });

  it('stores records 0600 without the cookie value or the raw state', async () => {
    const store = createLoginRecordStore({ dataDir, clock: fakeClock() });
    const r = await store.create('/');
    const dir = path.join(dataDir, 'gateway', 'login');
    const [f] = fs.readdirSync(dir);
    expect(fs.statSync(path.join(dir, f)).mode & 0o777).toBe(0o600);
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    expect(text).not.toContain(r.cookieValue);
    expect(text).not.toContain(r.state);
  });

  it('is single use, also under concurrency', async () => {
    const store = createLoginRecordStore({ dataDir, clock: fakeClock() });
    const r = await store.create('/');
    const got = await Promise.all(Array.from({ length: 8 }, () => store.consume(r.cookieValue)));
    expect(got.filter(Boolean)).toHaveLength(1);
    expect(await store.consume(r.cookieValue)).toBeNull();
  });

  it('expires after 10 minutes (and is gone afterwards)', async () => {
    const clock = fakeClock();
    const store = createLoginRecordStore({ dataDir, clock });
    const r = await store.create('/');
    clock.advance(LOGIN_TTL_MS);
    expect(await store.consume(r.cookieValue)).toBeNull();
    expect(fs.readdirSync(path.join(dataDir, 'gateway', 'login'))).toEqual([]);
  });

  it('answers null for malformed cookie values', async () => {
    const store = createLoginRecordStore({ dataDir, clock: fakeClock() });
    for (const v of ['', 'x', '../../etc/passwd', 'A'.repeat(44)]) expect(await store.consume(v)).toBeNull();
  });

  it('sweeps expired records when new ones are made', async () => {
    const clock = fakeClock();
    const store = createLoginRecordStore({ dataDir, clock });
    for (let i = 0; i < 5; i++) await store.create('/');
    clock.advance(LOGIN_TTL_MS + 60_001);
    await store.create('/');
    expect(fs.readdirSync(path.join(dataDir, 'gateway', 'login'))).toHaveLength(1);
  });

  it('caps the pending records: past maxPending the oldest is evicted (login starts have no global rate limit, D10)', async () => {
    const clock = fakeClock();
    const store = createLoginRecordStore({ dataDir, clock, maxPending: 5 });
    const made = [];
    for (let i = 0; i < 8; i++) {
      made.push(await store.create(`/${i}/`));
      clock.advance(1);
    }
    expect(fs.readdirSync(path.join(dataDir, 'gateway', 'login'))).toHaveLength(5);
    for (const r of made.slice(0, 3)) expect(await store.consume(r.cookieValue)).toBeNull();
    for (const [i, r] of made.slice(3).entries()) expect(await store.consume(r.cookieValue)).toMatchObject({ returnTo: `/${i + 3}/` });
  });

  it('counts the records an earlier gateway left behind (oldest first) and forgets consumed ones', async () => {
    const clock = fakeClock();
    const before = createLoginRecordStore({ dataDir, clock });
    const old = [];
    for (let i = 0; i < 3; i++) {
      old.push(await before.create('/old/'));
      clock.advance(1000);
    }
    const store = createLoginRecordStore({ dataDir, clock, maxPending: 4 });
    const a = await store.create('/a/');
    expect(await store.consume(a.cookieValue)).not.toBeNull();
    const b = await store.create('/b/');
    const c = await store.create('/c/');
    // 3 old + b + c = 5 > 4: the oldest old one goes, the consumed one is not counted
    expect(await store.consume(old[0].cookieValue)).toBeNull();
    expect(await store.consume(old[1].cookieValue)).not.toBeNull();
    expect(await store.consume(b.cookieValue)).not.toBeNull();
    expect(await store.consume(c.cookieValue)).not.toBeNull();
  });

  it('stateMatches compares in constant time and refuses anything malformed', () => {
    const s = 'a'.repeat(43);
    const h = createHash('sha256').update(s).digest('hex');
    expect(stateMatches(s, h)).toBe(true);
    expect(stateMatches('b'.repeat(43), h)).toBe(false);
    expect(stateMatches('', h)).toBe(false);
    expect(stateMatches(s, 'zz')).toBe(false);
    expect(stateMatches(null, h)).toBe(false);
  });
});

describe.skipIf(WIN)('pending login records per network: a flood evicts only its own (round 4, decision a) — cloud mode is Linux-only (spec §13)', () => {
  const pendingFiles = () => fs.readdirSync(path.join(dataDir, 'gateway', 'login')).filter((n) => n.endsWith('.json')).length;

  it('caps each network well above what the login rate limit lets it start in 10 minutes', () => {
    // the rate limit lets a level start at most 2 × its capacity in a record's 10 minutes (capacity + refill)
    expect(PENDING_PER_NETWORK['v6/64']).toBeGreaterThan(40);
    expect(PENDING_PER_NETWORK['v4']).toBeGreaterThan(40);
    expect(PENDING_PER_NETWORK['v6/56']).toBeGreaterThan(400);
    expect(PENDING_PER_NETWORK['v4/24']).toBeGreaterThan(400);
    expect(PENDING_PER_NETWORK['v6/48']).toBeGreaterThan(2000);
    expect(PENDING_PER_NETWORK['v6/48'] * 2).toBeLessThanOrEqual(10_000);
  });

  it('one /64 past its cap loses its own oldest record, nobody else’s', async () => {
    const clock = fakeClock();
    const store = createLoginRecordStore({ dataDir, clock, perNetwork: { 'v6/64': 3 } });
    const victim = await store.create('/v/', '2001:db8:9:9::1');
    const mine = [];
    for (let i = 0; i < 5; i++) {
      mine.push(await store.create(`/${i}/`, `2001:db8:1:1::${i + 1}`));
      clock.advance(1);
    }
    expect(pendingFiles()).toBe(4);
    for (const r of mine.slice(0, 2)) expect(await store.consume(r.cookieValue)).toBeNull();
    for (const r of mine.slice(2)) expect(await store.consume(r.cookieValue)).not.toBeNull();
    expect(await store.consume(victim.cookieValue)).toMatchObject({ returnTo: '/v/' });
  });

  it('a flood from one /48 (many /64s and /56s) past the store’s cap never evicts another network’s record', async () => {
    const clock = fakeClock();
    const store = createLoginRecordStore({ dataDir, clock, maxPending: 40, perNetwork: { 'v6/48': 1000 } });
    const victims = [await store.create('/a/', '198.51.100.7'), await store.create('/b/', '2001:db8:2:1::1'), await store.create('/c/', 'unknown')];
    for (let i = 0; i < 300; i++) {
      await store.create('/x/', `2001:db8:1:${(i * 37).toString(16)}::1`);
      clock.advance(1);
    }
    expect(pendingFiles()).toBe(40);
    for (const v of victims) expect(await store.consume(v.cookieValue)).not.toBeNull();
  }, 30_000);

  it('inside a /48 the busiest /56 and /64 lose first: a neighbour with one record keeps it', async () => {
    const clock = fakeClock();
    const store = createLoginRecordStore({ dataDir, clock, perNetwork: { 'v6/48': 20, 'v6/56': 1000, 'v6/64': 1000 } });
    const neighbour = await store.create('/n/', '2001:db8:1:200::1');
    for (let i = 0; i < 60; i++) {
      await store.create('/x/', `2001:db8:1:1${(i % 4).toString(16)}::1`);
      clock.advance(1);
    }
    expect(pendingFiles()).toBe(20);
    expect(await store.consume(neighbour.cookieValue)).toMatchObject({ returnTo: '/n/' });
  });

  it('many flooding networks lose their own records first: a client with one record keeps it', async () => {
    const clock = fakeClock();
    const store = createLoginRecordStore({ dataDir, clock, maxPending: 30 });
    const victim = await store.create('/v/', '203.0.113.9');
    for (let i = 0; i < 120; i++) {
      await store.create('/x/', `192.0.${i % 6}.${(i % 50) + 1}`);
      clock.advance(1);
    }
    expect(pendingFiles()).toBe(30);
    expect(await store.consume(victim.cookieValue)).not.toBeNull();
  });

  it('the network survives a restart: a new gateway still evicts the flood, not the victim', async () => {
    const clock = fakeClock();
    const before = createLoginRecordStore({ dataDir, clock });
    const victim = await before.create('/v/', '203.0.113.9');
    clock.advance(1);
    for (let i = 0; i < 10; i++) await before.create('/x/', `192.0.2.${i + 1}`);
    const store = createLoginRecordStore({ dataDir, clock, maxPending: 8 });
    await store.create('/y/', '192.0.2.99');
    expect(pendingFiles()).toBe(8);
    expect(await store.consume(victim.cookieValue)).not.toBeNull();
    // the record keeps the network only (the /64 or the IPv4 address), never more
    const text = fs.readdirSync(path.join(dataDir, 'gateway', 'login')).map((n) => fs.readFileSync(path.join(dataDir, 'gateway', 'login', n), 'utf8'));
    expect(text.every((t) => /"client":"192\.0\.2\.\d+"/.test(t))).toBe(true);
  });
});

