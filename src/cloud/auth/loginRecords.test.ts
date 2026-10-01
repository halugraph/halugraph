import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLoginRecordStore, LOGIN_TTL_MS, safeReturnPath, stateMatches } from './loginRecords';
import { fakeClock } from './testTimers';

const WIN = process.platform === 'win32';
let dataDir: string;
beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-login-'));
});
afterEach(async () => {
  await fsp.rm(dataDir, { recursive: true, force: true });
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
