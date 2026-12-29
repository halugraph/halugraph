import fs from 'node:fs';
import path from 'node:path';
import type { CloudSessionsResponse } from '../../shared/cloudApi';
import { CLOUD_ROUTES, type PasswordSignInRequest, type PasswordSignInResponse } from '../../shared/cloudApi';
import type { AuditLog, GatewayDeps } from '../contracts';
import { aggregateLoginStarts } from './loginStartAudit';
import { createPasswordChecker, hashPasswordSync, PASSWORD_ID_BASE, PASSWORD_MAX_BYTES, scryptMemoryBytes, type Derive, type PasswordAdmission, type PasswordChecker } from './passwords';
import { requestRevocation, startRevocation } from './revoke';
import { createAuthRoutes } from './routes';
import { startAuthGateway, type AuthGateway } from './testAuthGateway';
import { testConfig } from './testConfig';
import { manualTimers } from './testTimers';
import { scryptSync } from 'node:crypto';

const LINUX_ONLY = process.platform === 'win32';
/** Cheap hashes (N 2^14) for the tests. */
const FAST = { n: 16384 };
const ALICE_PW = 'alice-demo';
const BOB_PW = 'bob-demo';
const ALICE_HASH = hashPasswordSync(ALICE_PW, FAST);
const BOB_HASH = hashPasswordSync(BOB_PW, FAST);
const ACL = `version: 1
users:
  - login: alice
    password: ${ALICE_HASH}
    role: admin
  - login: bob
    password: ${BOB_HASH}
    quota_gb: 20
  - login: carol
`;
const PASSWORD = { auth: 'password' as const };
const ALICE_ID = PASSWORD_ID_BASE + 1;

/** A checker whose derivations the test counts (and can hold, or make reject: `ctl.fail`). */
function countingChecker(o: { hold?: boolean; fail?: boolean; concurrency?: number; queue?: number } = {}) {
  const calls: { stored: string | null; like?: { n: number; r: number; p: number }; params?: { n: number; r: number; p: number } }[] = [];
  const held: (() => void)[] = [];
  const ctl = { hold: o.hold ?? false, fail: o.fail ?? false };
  const derive: Derive = (password, salt, keylen, params) => {
    calls[calls.length - 1].params = params;
    if (ctl.fail) return Promise.reject(new Error('the derivation failed (test)'));
    const run = () => scryptSync(password, salt, keylen, { N: params.n, r: params.r, p: params.p, maxmem: scryptMemoryBytes(params) });
    if (!ctl.hold) return Promise.resolve(run());
    return new Promise((resolve) => held.push(() => resolve(run())));
  };
  const inner = createPasswordChecker({ derive, ...(o.concurrency !== undefined ? { concurrency: o.concurrency } : {}), ...(o.queue !== undefined ? { queue: o.queue } : {}) });
  const counted = (a: PasswordAdmission): PasswordAdmission => ({
    check(stored, password, like) {
      calls.push({ stored, ...(like ? { like } : {}) });
      return a.check(stored, password, like);
    },
    hash: (password) => a.hash(password),
    release: () => a.release(),
  });
  const checker: PasswordChecker = {
    check(stored, password, like) {
      calls.push({ stored, ...(like ? { like } : {}) });
      return inner.check(stored, password, like);
    },
    admit() {
      const a = inner.admit();
      return a && counted(a);
    },
    stats: () => inner.stats(),
  };
  /** Stop holding: release every held derivation, and run later ones at once. */
  const releaseAll = () => {
    ctl.hold = false;
    for (const r of held.splice(0)) r();
  };
  return { checker, calls, held, releaseAll, ctl };
}

describe.skipIf(LINUX_ONLY)('password sign-in (auth: password, spec §13.3) — cloud mode is Linux-only (spec §13)', () => {
  let gw: AuthGateway;
  afterEach(async () => {
    await gw?.close();
  });
  const start = async (o: { aclText?: string; routes?: ReturnType<typeof createAuthRoutes>; config?: Parameters<typeof startAuthGateway>[0]['config'] } = {}) => {
    gw = await startAuthGateway({ aclText: o.aclText ?? ACL, config: { ...PASSWORD, ...o.config }, ...(o.routes ? { routes: o.routes } : {}) });
    return gw;
  };

  it('the route is the contract’s', () => {
    expect(CLOUD_ROUTES.passwordSignIn).toBe('POST /_/auth/password');
    const body: PasswordSignInRequest = { login: 'a', password: 'b', return: '/' };
    const answer: PasswordSignInResponse = { redirect: '/' };
    expect([body, answer]).toBeTruthy();
  });

  it('GET /_/auth/login → 302 /_/signin with the validated return path; no login record, no GitHub', async () => {
    await start();
    const r = await gw.get('/_/auth/login?return=%2Falice%2Fsynth%2F%3Fx%3D1');
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('/_/signin?return=%2Falice%2Fsynth%2F%3Fx%3D1');
    expect(r.headers.getSetCookie()).toEqual([]);
    expect(r.headers.get('cache-control')).toBe('no-store');
    for (const bad of ['//evil.example/', '/\\evil', 'javascript:alert(1)', 'https://evil.example/', '/_/auth/login', '/_/signin?return=/x', '/a\u0000b'])
      expect((await gw.get(`/_/auth/login?return=${encodeURIComponent(bad)}`)).headers.get('location'), bad).toBe('/_/signin');
    expect((await gw.get('/_/auth/login')).headers.get('location')).toBe('/_/signin');
    expect(fs.existsSync(path.join(gw.dataDir, 'gateway', 'login'))).toBe(false);
    // the GitHub callback does not exist here
    expect((await gw.get('/_/auth/callback?code=x&state=y')).status).toBe(404);
  });

  it('signed in (a session the ACL admits): GET /_/auth/login → 302 to the account — the validated return, / → /<login>/, as a completed sign-in; nothing is signed in or audited', async () => {
    await start();
    expect((await gw.passwordSignIn('alice', ALICE_PW)).res.status).toBe(200);
    const before = (await gw.auditEvents()).length;
    const real = gw.deps.rate;
    const taken: string[] = [];
    gw.deps.rate = { take: (bucket) => (taken.push(bucket), { ok: true }) };
    try {
      const cases: [string, string][] = [
        ['/_/auth/login', '/alice/'],
        ['/_/auth/login?return=%2F', '/alice/'],
        ['/_/auth/login?return=%2Falice%2Fsynth%2F%3Fx%3D1', '/alice/synth/?x=1'],
        ['/_/auth/login?return=%2F_%2Fadmin%2F', '/_/admin/'],
        ['/_/auth/login?return=%2F%2Fevil.example%2F', '/alice/'],
        ['/_/auth/login?return=%2F_%2Fsignin%3Freturn%3D%2Fx', '/alice/'],
      ];
      for (const [p, location] of cases) {
        const r = await gw.get(p);
        expect([p, r.status, r.headers.get('location')]).toEqual([p, 302, location]);
        expect(r.headers.getSetCookie(), p).toEqual([]);
        expect(r.headers.get('cache-control'), p).toBe('no-store');
        expect(r.headers.get('referrer-policy'), p).toBe('no-referrer');
        expect(r.headers.get('x-content-type-options'), p).toBe('nosniff');
      }
      expect(taken).toEqual([]);
    } finally {
      gw.deps.rate = real;
    }
    expect((await gw.auditEvents()).length).toBe(before);
    expect(await gw.deps.sessions.list(ALICE_ID)).toHaveLength(1);
  });

  it('a session the ACL no longer admits, or a cookie of no session: GET /_/auth/login → /_/signin as signed out', async () => {
    await start();
    const jar = new Map<string, string>();
    expect((await gw.passwordSignIn('bob', BOB_PW, { jar })).res.status).toBe(200);
    gw.editAcl(ACL.replace(/  - login: bob\n.*\n.*\n/, ''));
    await gw.deps.acl.reload();
    const bob = (await gw.deps.users.byLogin('bob'))!;
    expect(gw.deps.acl.decide({ id: bob.id, login: bob.login }).allowed).toBe(false);
    expect(await gw.deps.sessions.list(bob.id)).toHaveLength(1); // no revocation sweep in this harness: the session is there
    expect((await gw.get('/_/auth/login?return=%2Fbob%2F', { jar })).headers.get('location')).toBe('/_/signin?return=%2Fbob%2F');
    expect((await gw.get('/_/auth/login', { jar: new Map([['hlg_session', 'x'.repeat(43)]]) })).headers.get('location')).toBe('/_/signin');
  });

  it('with auth: github there is no password route (404)', async () => {
    gw = await startAuthGateway({ aclText: 'version: 1\nusers: []\n', users: [] });
    expect((await gw.passwordSignIn('alice', ALICE_PW)).res.status).toBe(404);
    expect((await gw.get('/_/auth/login')).headers.get('location')).toMatch(/\/login\/oauth\/authorize\?/);
  });

  it('the right password: a NEW session (cookie), {redirect} to /<login>/, a password profile (2^50 + n), audited', async () => {
    await start();
    const { res, json } = await gw.passwordSignIn('Alice', ALICE_PW);
    expect(res.status).toBe(200);
    expect(json).toEqual({ redirect: '/alice/' });
    const [cookie] = res.headers.getSetCookie();
    expect(cookie).toMatch(/^hlg_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=1209600; HttpOnly; SameSite=Lax$/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const profile = await gw.deps.users.get(ALICE_ID);
    expect(profile).toMatchObject({ login: 'alice', seq: 1, source: 'password' });
    // the session works
    const sessions = (await (await gw.get('/_/api/sessions')).json()) as CloudSessionsResponse;
    expect(sessions.sessions).toHaveLength(1);
    expect((await gw.auditEvents()).filter((e) => e.event === 'login-succeeded')).toEqual([
      expect.objectContaining({ actor: { id: ALICE_ID, login: 'alice' }, result: 'ok', reason: 'admin, first login, password', ip: '203.0.113.1' }),
    ]);
    // every sign-in makes a new session; at the same browser it replaces the old one
    const again = await gw.passwordSignIn('alice', ALICE_PW);
    expect(again.res.headers.getSetCookie()[0]).not.toBe(cookie);
    expect(await gw.deps.sessions.list(ALICE_ID)).toHaveLength(1);
    expect((await gw.auditEvents()).find((e) => e.event === 'session-ended')).toMatchObject({ reason: 'logout: replaced by a new sign-in at this browser' });
    // another browser keeps its own
    await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map() });
    expect(await gw.deps.sessions.list(ALICE_ID)).toHaveLength(2);
  });

  it('goes back to a safe return path, else to /<login>/', async () => {
    await start();
    expect((await gw.passwordSignIn('bob', BOB_PW, { jar: new Map(), ret: '/bob/first-app/?x=1' })).json).toEqual({ redirect: '/bob/first-app/?x=1' });
    for (const bad of ['//evil.example/', '/\\evil', 'javascript:alert(1)', 'https://evil.example', '/_/auth/password', '/_/signin', '', 'x'])
      expect((await gw.passwordSignIn('bob', BOB_PW, { jar: new Map(), ret: bad, ip: '198.51.100.9' })).json, bad).toEqual({ redirect: '/bob/' });
  });

  it('an unknown login, a wrong password and an entry without a hash get the same 401 after the same work (a dummy hash)', async () => {
    const counted = countingChecker();
    await start({ routes: createAuthRoutes({ passwordChecker: counted.checker }) });
    const answers = [];
    for (const [login, pw] of [
      ['nobody', ALICE_PW],
      ['alice', 'wrong password'],
      ['carol', 'anything at all'],
      ['ALICE', ''],
    ]) {
      const { res, json } = await gw.passwordSignIn(login, pw, { ip: `192.0.2.${answers.length + 1}` });
      answers.push({ status: res.status, json, cookies: res.headers.getSetCookie(), length: res.headers.get('content-length') });
    }
    for (const a of answers) expect(a).toEqual({ status: 401, json: { error: 'Wrong login or password', code: 'cloud-password-wrong' }, cookies: [], length: answers[0].length });
    // one derivation each, with the parameters of the real hashes (N 16384), also for the unknown login and carol
    expect(counted.calls.map((c) => [c.stored === null ? 'dummy' : 'hash', c.params])).toEqual([
      ['dummy', { n: 16384, r: 8, p: 1 }],
      ['hash', { n: 16384, r: 8, p: 1 }],
      ['dummy', { n: 16384, r: 8, p: 1 }],
      ['hash', { n: 16384, r: 8, p: 1 }],
    ]);
    expect(await gw.deps.users.list()).toEqual([]);
    const refused = (await gw.auditEvents()).filter((e) => e.event === 'login-refused');
    expect(refused.map((e) => [e.actor, e.reason])).toEqual([
      [null, 'cloud-password-wrong: an unknown login'],
      [null, 'cloud-password-wrong: alice'],
      [null, 'cloud-password-wrong: carol'],
      [null, 'cloud-password-wrong: alice'],
    ]);
  });

  it('checks the body: strings, a login of at most 100 characters, a password of at most 1024 bytes (400)', async () => {
    await start();
    const bad = async (body: unknown) => {
      const r = await gw.send('POST', '/_/auth/password', { jar: new Map(), body });
      return { status: r.status, json: (await r.json()) as { error: string } };
    };
    for (const body of [null, [], 'alice', {}, { login: 'alice' }, { password: 'x' }, { login: 5, password: 'x' }, { login: 'alice', password: ['x'] }, { login: 'alice', password: 'x', return: 5 }])
      expect((await bad(body)).status, JSON.stringify(body)).toBe(400);
    expect((await bad({ login: 'a'.repeat(101), password: 'x' })).json.error).toMatch(/login is too long/);
    expect((await bad({ login: 'alice', password: 'ä'.repeat(513) })).json.error).toMatch(/password is too long/);
    // exactly the limits: checked like any other (401)
    expect((await gw.passwordSignIn('a'.repeat(100), 'x', { ip: '192.0.2.50' })).res.status).toBe(401);
    expect((await gw.passwordSignIn('alice', 'p'.repeat(PASSWORD_MAX_BYTES), { ip: '192.0.2.51' })).res.status).toBe(401);
    expect(await gw.deps.users.list()).toEqual([]);
  });

  it('at most 10 failed attempts per login and network per 10 minutes: then 429 there even with the right password — the user elsewhere still gets in; known and unknown logins alike', async () => {
    await start();
    for (let i = 0; i < 10; i++) expect((await gw.passwordSignIn('alice', `wrong ${i}`, { ip: `192.0.2.${i}` })).res.status).toBe(401);
    const locked = await gw.passwordSignIn('alice', ALICE_PW, { ip: '192.0.2.200' });
    expect(locked.res.status).toBe(429);
    expect(locked.json).toMatchObject({ code: 'cloud-rate-limited' });
    expect(Number(locked.res.headers.get('retry-after'))).toBe(60);
    expect(locked.res.headers.getSetCookie()).toEqual([]);
    // alice from her own network is not locked out, nor is bob
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '198.51.100.1' })).res.status).toBe(200);
    expect((await gw.passwordSignIn('bob', BOB_PW, { ip: '192.0.2.201' })).res.status).toBe(200);
    // an unknown login locks the same way (no difference to probe)
    for (let i = 0; i < 10; i++) expect((await gw.passwordSignIn('nobody', `wrong ${i}`, { ip: `192.0.3.${i}` })).res.status).toBe(401);
    expect((await gw.passwordSignIn('nobody', 'x', { ip: '192.0.3.100' })).res.status).toBe(429);
    // a minute later one more attempt from the locked network
    gw.clock.set(gw.clock.now() + 60_000);
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '192.0.2.202' })).res.status).toBe(200);
    const reasons = (await gw.auditEvents()).filter((e) => e.event === 'login-refused').map((e) => e.reason);
    expect(reasons).toContain('cloud-rate-limited: too many failed sign-ins for alice from this network');
    expect(reasons).toContain('cloud-rate-limited: too many failed sign-ins for an unknown login from this network');
  });

  it('one address guessing a known login once a minute for hours never locks the user out from her own network (only itself)', async () => {
    await start();
    for (let i = 0; i < 10; i++) expect((await gw.passwordSignIn('alice', `wrong ${i}`, { ip: '198.51.100.66' })).res.status).toBe(401);
    for (let minute = 0; minute < 120; minute++) {
      gw.clock.set(gw.clock.now() + 60_000);
      expect((await gw.passwordSignIn('alice', `guess ${minute}`, { ip: '198.51.100.66' })).res.status, `minute ${minute}`).toBe(401);
      if (minute % 10 === 0) expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '203.0.113.5' })).res.status, `alice at minute ${minute}`).toBe(200);
    }
  });

  it('at most 100 failed attempts per login from all networks together per 10 minutes: then 429 everywhere', async () => {
    await start();
    for (let n = 0; n < 10; n++) for (let i = 0; i < 10; i++) expect((await gw.passwordSignIn('alice', 'wrong', { ip: `10.${n}.0.${i}` })).res.status).toBe(401);
    const everywhere = await gw.passwordSignIn('alice', ALICE_PW, { ip: '203.0.113.5' });
    expect(everywhere.res.status).toBe(429);
    expect(Number(everywhere.res.headers.get('retry-after'))).toBe(6);
    expect((await gw.auditEvents()).filter((e) => e.event === 'login-refused').map((e) => e.reason)).toContain('cloud-rate-limited: too many failed sign-ins for alice from all networks');
    expect((await gw.passwordSignIn('bob', BOB_PW, { ip: '203.0.113.5' })).res.status).toBe(200);
  });

  it('a workshop behind one NAT: successful sign-ins give their address and network tokens back; failures still count per address', async () => {
    await start();
    for (let i = 0; i < 40; i++) {
      const who = i % 2 === 0 ? (['alice', ALICE_PW] as const) : (['bob', BOB_PW] as const);
      expect((await gw.passwordSignIn(who[0], who[1], { jar: new Map(), ip: '203.0.113.50' })).res.status, `sign-in ${i}`).toBe(200);
    }
    for (let i = 0; i < 20; i++) expect((await gw.passwordSignIn(`typo${i}`, 'x', { ip: '203.0.113.50' })).res.status).toBe(401);
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '203.0.113.50' })).res.status).toBe(429);
  });

  it('successful sign-ins are limited too: 20 per login per 10 minutes, taken before the check — 300 right-password sign-ins from one address stay bounded (checks, sessions, audit lines)', async () => {
    const counted = countingChecker();
    await start({ routes: createAuthRoutes({ passwordChecker: counted.checker }) });
    const statuses: number[] = [];
    for (let i = 0; i < 300; i++) statuses.push((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '203.0.113.60' })).res.status);
    expect(statuses.slice(0, 20)).toEqual(new Array(20).fill(200));
    expect(statuses.slice(20).filter((s) => s !== 429)).toEqual([]);
    // the checker ran for the 20 sign-ins only: a spent login is refused before its check
    expect(counted.calls).toHaveLength(20);
    expect(await gw.deps.sessions.list(ALICE_ID)).toHaveLength(20);
    const events = await gw.auditEvents();
    expect(events.filter((e) => e.event === 'login-succeeded')).toHaveLength(20);
    // the refusals past the 20 are audited without an actor while the address has tokens, then not at all (its 20)
    const refused = events.filter((e) => e.event === 'login-refused');
    expect(refused.map((e) => [e.actor, e.reason])).toEqual(new Array(20).fill([null, 'cloud-rate-limited: too many sign-ins for alice']));
    expect(events.length).toBeLessThanOrEqual(45);
    // the answer is the usual 429 with Retry-After (one sign-in of the login comes back every 30 s)
    const spent = await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '198.51.100.60' });
    expect(spent.res.status).toBe(429);
    expect(spent.json).toMatchObject({ code: 'cloud-rate-limited', error: 'Too many sign-in attempts' });
    expect(Number(spent.res.headers.get('retry-after'))).toBe(30);
    // other users behind the same NAT still sign in (alice's spent sign-ins took only her own and a few address tokens)
    for (let i = 0; i < 5; i++) expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '203.0.113.61' })).res.status).toBe(429);
    for (let i = 0; i < 15; i++) expect((await gw.passwordSignIn('bob', BOB_PW, { jar: new Map(), ip: '203.0.113.61' })).res.status, `bob ${i}`).toBe(200);
    // 30 s later alice gets one more
    gw.clock.set(gw.clock.now() + 30_000);
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '198.51.100.61' })).res.status).toBe(200);
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '198.51.100.61' })).res.status).toBe(429);
  });

  it('a failed check gives its sign-in back: wrong passwords never use up the 20 sign-ins of a login', async () => {
    await start();
    for (let n = 0; n < 2; n++) for (let i = 0; i < 10; i++) expect((await gw.passwordSignIn('alice', `wrong ${i}`, { ip: `10.${n}.0.${i}` })).res.status).toBe(401);
    for (let i = 0; i < 20; i++) expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: `192.0.2.${i}` })).res.status, `sign-in ${i}`).toBe(200);
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '192.0.2.99' })).res.status).toBe(429);
  });

  it('a check that throws gives its sign-in back: 25 thrown checks (500), then alice still has all 20 sign-ins of the 10 minutes', async () => {
    const counted = countingChecker({ fail: true });
    await start({ routes: createAuthRoutes({ passwordChecker: counted.checker }) });
    // the right password each time, each from its own /24 (no address or network limit is near)
    for (let i = 0; i < 25; i++) {
      const r = await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: `10.${i}.0.1` });
      expect(r.res.status, `thrown check ${i}`).toBe(500);
      expect(r.res.headers.getSetCookie()).toEqual([]);
    }
    expect(counted.calls).toHaveLength(25);
    expect(counted.checker.stats()).toEqual({ running: 0, waiting: 0 });
    expect(await gw.deps.sessions.list(ALICE_ID)).toEqual([]);
    // the checker works again: every one of the 20 sign-ins is still there, and the limit still holds after them
    counted.ctl.fail = false;
    for (let i = 0; i < 20; i++) expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: `192.0.2.${i}` })).res.status, `sign-in ${i}`).toBe(200);
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '192.0.2.99' })).res.status).toBe(429);
  });

  it('an invalid ACL gives its failure back: 12 attempts from one /24 while the ACL is invalid (503), then that network still has all 10 failures of alice', async () => {
    await start({ aclText: 'version: 1\nusers:\n  - github: skmp\n    id: 1\n' });
    // even the right password: an operator's broken file is not alice's failure (one address each: the login limit)
    for (let i = 0; i < 12; i++) {
      const r = await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: `192.0.2.${i}` });
      expect(r.res.status, `invalid ${i}`).toBe(503);
      expect(r.json).toMatchObject({ code: 'cloud-acl-invalid' });
    }
    gw.editAcl(ACL);
    for (let i = 0; i < 10; i++) expect((await gw.passwordSignIn('alice', `wrong ${i}`, { ip: `192.0.2.${100 + i}` })).res.status, `failure ${i + 1}`).toBe(401);
    const locked = await gw.passwordSignIn('alice', 'wrong again', { ip: '192.0.2.200' });
    expect(locked.res.status).toBe(429);
    expect(locked.json).toMatchObject({ code: 'cloud-rate-limited' });
    expect(Number(locked.res.headers.get('retry-after'))).toBe(60);
  });

  it('successes do not count against the login', async () => {
    await start();
    for (let i = 0; i < 15; i++) expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: `192.0.2.${i}` })).res.status).toBe(200);
  });

  it('the login rate limits of §13.3 per address and network: the 21st attempt from one address is 429 (not audited)', async () => {
    await start();
    for (let i = 0; i < 20; i++) expect((await gw.passwordSignIn(`u${i}`, 'x', { ip: '203.0.113.77' })).res.status).toBe(401);
    const r = await gw.passwordSignIn('alice', ALICE_PW, { ip: '203.0.113.77' });
    expect(r.res.status).toBe(429);
    expect(r.json.code).toBe('cloud-rate-limited');
    expect((await gw.auditEvents()).filter((e) => e.reason?.startsWith('cloud-rate-limited'))).toEqual([]);
    // another network is fine
    expect((await gw.passwordSignIn('alice', ALICE_PW, { ip: '203.0.114.1' })).res.status).toBe(200);
  });

  it('at most 2 checks at a time and 32 waiting: then 503 busy with Retry-After (nothing counted against the login)', async () => {
    const counted = countingChecker({ hold: true, concurrency: 1, queue: 0 });
    await start({ routes: createAuthRoutes({ passwordChecker: counted.checker }) });
    const first = gw.passwordSignIn('alice', ALICE_PW, { ip: '192.0.2.1' });
    for (let i = 0; i < 100 && counted.held.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const busy = await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '192.0.2.2' });
    expect(busy.res.status).toBe(503);
    expect(busy.json).toMatchObject({ code: 'busy' });
    expect(Number(busy.res.headers.get('retry-after'))).toBeGreaterThan(0);
    counted.releaseAll();
    expect((await first).res.status).toBe(200);
    // the default checker has the numbers of the spec
    const c = createPasswordChecker({ derive: () => new Promise(() => undefined) });
    for (let i = 0; i < 34; i++) void c.check(null, 'x');
    expect(c.stats()).toEqual({ running: 2, waiting: 32 });
    await expect(c.check(null, 'x')).rejects.toThrow(/busy/);
    // and nothing counted against alice: 10 failures still go through as 401
    for (let i = 0; i < 10; i++) expect((await gw.passwordSignIn('alice', 'wrong', { ip: `192.0.4.${i}` })).res.status).not.toBe(429);
  });

  it('every early answer gives its checker place back (a locked login 429, a spent login 429, an invalid ACL 503): a small checker still checks after many of them', async () => {
    const counted = countingChecker({ concurrency: 1, queue: 1 });
    await start({ routes: createAuthRoutes({ passwordChecker: counted.checker }) });
    const idle = () => expect(counted.checker.stats()).toEqual({ running: 0, waiting: 0 });
    // alice locked for one network: 10 failures, then 429 there (before the check)
    for (let i = 0; i < 10; i++) expect((await gw.passwordSignIn('alice', `wrong ${i}`, { ip: `192.0.2.${i}` })).res.status).toBe(401);
    for (let i = 0; i < 6; i++) expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: `192.0.2.${20 + i}` })).res.status, `locked ${i}`).toBe(429);
    idle();
    // bob's 20 sign-ins spent: 429 before the check
    for (let i = 0; i < 20; i++) expect((await gw.passwordSignIn('bob', BOB_PW, { jar: new Map(), ip: `198.51.100.${i}` })).res.status).toBe(200);
    for (let i = 0; i < 6; i++) expect((await gw.passwordSignIn('bob', BOB_PW, { jar: new Map(), ip: `198.51.100.${40 + i}` })).res.status, `spent ${i}`).toBe(429);
    idle();
    // an invalid ACL: 503 cloud-acl-invalid, no check
    gw.editAcl('version: 1\nusers:\n  - github: skmp\n    id: 1\n');
    for (let i = 0; i < 6; i++) {
      const r = await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: `203.0.113.${10 + i}` });
      expect(r.res.status, `invalid ${i}`).toBe(503);
      expect(r.json).toMatchObject({ code: 'cloud-acl-invalid' });
    }
    idle();
    // and the checker still has both places: the right password from alice's own network gets in
    gw.editAcl(ACL);
    const calls = counted.calls.length;
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '203.0.113.200' })).res.status).toBe(200);
    expect(counted.calls.length).toBe(calls + 1);
    idle();
  });

  it('a burst is turned away at the door: with every place of the checker taken, an attempt gets 503 busy at once — before the ACL is read or a failure is counted', async () => {
    const counted = countingChecker({ hold: true, concurrency: 1, queue: 1 });
    await start({ routes: createAuthRoutes({ passwordChecker: counted.checker }) });
    let reloads = 0;
    const acl = gw.deps.acl;
    const realReload = acl.reload.bind(acl);
    acl.reload = () => {
      reloads++;
      return realReload();
    };
    // two attempts take the two places: one checks (held), one waits for the run slot
    const inFlight = [gw.passwordSignIn('alice', 'wrong 1', { jar: new Map(), ip: '192.0.2.1' }), gw.passwordSignIn('alice', 'wrong 2', { jar: new Map(), ip: '192.0.2.2' })];
    for (let i = 0; i < 200 && !(counted.held.length === 1 && counted.calls.length === 2); i++) await new Promise((r) => setTimeout(r, 5));
    expect(counted.checker.stats()).toEqual({ running: 1, waiting: 1 });
    expect(reloads).toBe(2);
    // the burst (each from its own address, inside every rate limit) and alice herself — 24 more of her attempts from
    // the network of the two in flight, right and wrong: busy at once, no ACL read
    const junk = Array.from({ length: 20 }, (_, i) => gw.passwordSignIn(`x${i}`, 'junk', { jar: new Map(), ip: `198.51.${100 + i}.1` }));
    const hers = Array.from({ length: 24 }, (_, i) => gw.passwordSignIn('alice', i % 2 ? ALICE_PW : `guess ${i}`, { jar: new Map(), ip: `192.0.2.${10 + i}` }));
    const burst = await Promise.all([...junk, ...hers]);
    for (const b of burst) {
      expect(b.res.status).toBe(503);
      expect(b.json).toMatchObject({ code: 'busy' });
    }
    expect(reloads).toBe(2);
    counted.releaseAll();
    expect((await Promise.all(inFlight)).map((r) => r.res.status)).toEqual([401, 401]);
    expect(counted.checker.stats()).toEqual({ running: 0, waiting: 0 });
    // no failure was counted for the busy answers: from that same network alice has exactly her 8 more failures
    // (10 less the 2 that were checked), then 429
    for (let i = 0; i < 8; i++) expect((await gw.passwordSignIn('alice', `wrong ${i}`, { ip: '192.0.2.1' })).res.status, `failure ${i + 3}`).toBe(401);
    expect((await gw.passwordSignIn('alice', 'wrong again', { ip: '192.0.2.1' })).res.status).toBe(429);
    // nor a sign-in: her right password works 20 times from elsewhere
    for (let i = 0; i < 20; i++) expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: `203.0.113.${i}` })).res.status, `sign-in ${i}`).toBe(200);
  });

  it('an invalid ACL answers 503 cloud-acl-invalid (never allow); an edit takes effect at the next sign-in', async () => {
    await start({ aclText: 'version: 1\nusers:\n  - github: skmp\n    id: 1\n' });
    const r = await gw.passwordSignIn('alice', ALICE_PW);
    expect(r.res.status).toBe(503);
    expect(r.json).toMatchObject({ code: 'cloud-acl-invalid' });
    expect((await gw.auditEvents()).find((e) => e.event === 'login-refused')?.reason).toMatch(/^cloud-acl-invalid: /);
    gw.editAcl(ACL);
    expect((await gw.passwordSignIn('alice', ALICE_PW)).res.status).toBe(200);
    // a valid ACL that turns invalid: sign-ins decide against the fresh load, never the last valid one
    gw.editAcl(ACL.replace('role: admin', 'role: root'));
    const again = await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map() });
    expect(again.res.status).toBe(503);
    expect(again.json).toMatchObject({ code: 'cloud-acl-invalid' });
    // the journal names the file's SHA-256, never its contents
    expect(gw.logs.join('\n')).not.toContain(ALICE_HASH.split('$')[5]);
  });

  it('a users revoke stands until her own entry changes (another user’s acl passwd never lifts it): 403 cloud-acl-denied, audited with the actor, the profile untouched', async () => {
    await start();
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map() })).res.status).toBe(200);
    const before = await gw.deps.users.get(ALICE_ID);
    await gw.deps.acl.reload();
    await requestRevocation(gw.dataDir, { id: ALICE_ID, login: 'alice', kind: 'revoke' }, gw.clock);
    gw.clock.set(gw.clock.now() + 60_000);
    // pending (the gateway has not applied it yet): blocked
    const r = await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map() });
    expect(r.res.status).toBe(403);
    expect(r.json).toMatchObject({ code: 'cloud-acl-denied' });
    expect(await gw.deps.users.get(ALICE_ID)).toEqual(before);
    expect((await gw.auditEvents()).filter((e) => e.event === 'login-refused').at(-1)).toMatchObject({ actor: { id: ALICE_ID, login: 'alice' }, reason: expect.stringMatching(/^cloud-acl-denied: .*revoke/) });
    // applied by the sweep: her sessions end, her workspace stops, and she stays blocked against the same file …
    const stops: number[] = [];
    const workspaces = {
      status: (id: number) => ({ status: stops.includes(id) ? 'stopped' : 'running', since: '' }),
      stop: async (id: number) => void stops.push(id),
    } as unknown as GatewayDeps['workspaces'];
    const sweep = startRevocation({ ...gw.deps, workspaces, timers: manualTimers() });
    await sweep.sweepNow();
    await sweep.idle();
    sweep();
    expect(stops).toEqual([ALICE_ID]);
    expect(await gw.deps.sessions.list(ALICE_ID)).toEqual([]);
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map() })).res.status).toBe(403);
    // … also after edits of other entries: a new user, bob's new password (acl passwd bob)
    gw.editAcl(ACL + '  - login: dave\n');
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map() })).res.status).toBe(403);
    gw.editAcl(ACL.replace(BOB_HASH, hashPasswordSync('bobs-new-password', FAST)));
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map() })).res.status).toBe(403);
    // … until the operator changes her own entry (here: her quota)
    gw.editAcl(ACL.replace('    role: admin\n', '    role: admin\n    quota_gb: 5\n'));
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map() })).res.status).toBe(200);
  });

  it('changing a password ends the sessions made with the old one (the revocation sweep): the old cookie gets 401', async () => {
    await start();
    expect((await gw.passwordSignIn('alice', ALICE_PW)).res.status).toBe(200);
    expect((await gw.get('/_/api/sessions')).status).toBe(200);
    const sweep = startRevocation({ ...gw.deps, workspaces: { status: () => ({ status: 'stopped', since: '' }), stop: async () => undefined } as unknown as GatewayDeps['workspaces'], timers: manualTimers() });
    await sweep.idle();
    gw.clock.set(gw.clock.now() + 1);
    const NEW_PW = 'alice-new-password';
    gw.editAcl(ACL.replace(ALICE_HASH, hashPasswordSync(NEW_PW, FAST)));
    await gw.deps.acl.reload();
    await sweep.sweepNow();
    await sweep.idle();
    expect((await gw.get('/_/api/sessions')).status).toBe(401);
    // the old password no longer works; the new one does, and its session stays through the next sweeps
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '192.0.2.80' })).res.status).toBe(401);
    expect((await gw.passwordSignIn('alice', NEW_PW)).res.status).toBe(200);
    await sweep.sweepNow();
    await sweep.idle();
    expect((await gw.get('/_/api/sessions')).status).toBe(200);
    sweep();
    expect((await gw.auditEvents()).filter((e) => e.event === 'session-ended').map((e) => e.reason)).toContain('password-changed: 1 session(s) ended');
  });

  it('a sign-in whose password changed while it was being checked gets no session (401): the ACL is looked at again after the session is made', async () => {
    const counted = countingChecker({ hold: true });
    await start({ routes: createAuthRoutes({ passwordChecker: counted.checker }) });
    const signingIn = gw.passwordSignIn('alice', ALICE_PW);
    for (let i = 0; i < 200 && counted.held.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    // the operator sets a new password while the old one is being checked; the gateway reads the file meanwhile
    gw.editAcl(ACL.replace(ALICE_HASH, hashPasswordSync('alice-new-password', FAST)));
    await gw.deps.acl.reload();
    counted.releaseAll();
    const r = await signingIn;
    expect(r.res.status).toBe(401);
    expect(r.json).toMatchObject({ code: 'cloud-password-wrong' });
    expect(r.res.headers.getSetCookie()).toEqual([]);
    expect(await gw.deps.sessions.list(ALICE_ID)).toEqual([]);
    expect((await gw.auditEvents()).filter((e) => e.event === 'login-refused').at(-1)).toMatchObject({ actor: { id: ALICE_ID, login: 'alice' }, reason: 'cloud-password-wrong: the password changed while it was being checked' });
  });

  it('removed from the ACL and added again: the same profile and id (their workspace back)', async () => {
    await start();
    expect((await gw.passwordSignIn('bob', BOB_PW, { jar: new Map() })).res.status).toBe(200);
    const bob = (await gw.deps.users.byLogin('bob'))!;
    gw.editAcl(ACL.replace(/  - login: bob\n.*\n.*\n/, ''));
    expect((await gw.passwordSignIn('bob', BOB_PW, { jar: new Map() })).res.status).toBe(401);
    gw.editAcl(ACL);
    expect((await gw.passwordSignIn('bob', BOB_PW, { jar: new Map() })).res.status).toBe(200);
    expect((await gw.deps.users.byLogin('bob'))?.id).toBe(bob.id);
  });

  it('a login bound to a GitHub profile is refused (403 cloud-login-rebound); a damaged profile pauses (503 cloud-profile-damaged)', async () => {
    await start();
    await gw.deps.users.upsertOnLogin({ id: 7, login: 'alice' });
    const r = await gw.passwordSignIn('alice', ALICE_PW);
    expect(r.res.status).toBe(403);
    expect(r.json).toMatchObject({ code: 'cloud-login-rebound' });
    expect(r.json.hint).toContain('halugraph-cloud users rebind alice');
    // bob's profile is damaged: his sign-in pauses
    expect((await gw.passwordSignIn('bob', BOB_PW, { jar: new Map() })).res.status).toBe(200);
    const bob = (await gw.deps.users.byLogin('bob'))!;
    fs.writeFileSync(path.join(gw.dataDir, 'users', String(bob.id), 'profile.json'), '{"schema": 2, "login": "bob"}');
    const p = await gw.passwordSignIn('bob', BOB_PW, { jar: new Map() });
    expect(p.res.status).toBe(503);
    expect(p.json).toMatchObject({ code: 'cloud-profile-damaged' });
    expect(gw.logs.some((l) => /sign-in of bob is paused/.test(l))).toBe(true);
  });

  it('a first sign-in the store budget cannot hold is refused (503 cloud-store-full); known users still get in', async () => {
    await start({ config: { store: { ...testConfig().store, preallocate: true, budgetGb: 60 } } });
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map() })).res.status).toBe(200);
    const full = await gw.passwordSignIn('bob', BOB_PW, { jar: new Map() });
    expect(full.res.status).toBe(503);
    expect(full.json).toMatchObject({ code: 'cloud-store-full' });
    expect(await gw.deps.users.byLogin('bob')).toBeNull();
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map() })).res.status).toBe(200);
  });

  it('a sign-in at a browser that holds another user’s session ends it first (audited as logout)', async () => {
    await start();
    const jar = new Map<string, string>();
    expect((await gw.passwordSignIn('bob', BOB_PW, { jar })).res.status).toBe(200);
    const bobId = (await gw.deps.users.byLogin('bob'))!.id;
    expect((await gw.passwordSignIn('alice', ALICE_PW, { jar })).res.status).toBe(200);
    expect(await gw.deps.sessions.list(bobId)).toEqual([]);
    expect((await gw.auditEvents()).find((e) => e.event === 'logout')).toMatchObject({ reason: 'another account signed in at this browser (alice)' });
  });

  it('a failed audit write refuses the sign-in (503) and leaves no session behind', async () => {
    await start();
    const real = gw.deps.audit;
    const flaky: AuditLog = { ...real, write: async (e) => (e.event === 'login-succeeded' ? Promise.reject(new Error('disk full')) : real.write(e)) };
    gw.deps.audit = flaky;
    const r = await gw.passwordSignIn('alice', ALICE_PW);
    expect(r.res.status).toBe(503);
    expect(r.res.headers.getSetCookie()).toEqual([]);
    expect(await gw.deps.sessions.list(ALICE_ID)).toEqual([]);
    gw.deps.audit = real;
  });

  it('refused sign-ins of strangers are bounded in the audit log (5 per /24 a minute, then a summary)', async () => {
    await start();
    const wrapped = aggregateLoginStarts(gw.deps.audit, { clock: gw.clock, log: () => undefined });
    gw.deps.audit = wrapped;
    for (let i = 0; i < 12; i++) expect((await gw.passwordSignIn(`x${i}`, 'wrong', { ip: `192.0.2.${i}` })).res.status).toBe(401);
    await wrapped.close();
    const lines = (await gw.auditEvents()).filter((e) => e.event === 'login-refused');
    expect(lines.filter((e) => e.reason === 'cloud-password-wrong: an unknown login')).toHaveLength(5);
    expect(lines.map((e) => e.reason)).toContain(`cloud-password-wrong: aggregated: 7 more sign-in attempt(s) from 192.0.2.0/24 in the minute from ${new Date(gw.clock.now()).toISOString()}`);
  });

  it('never logs or audits a password or a hash', async () => {
    await start();
    await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map() });
    await gw.passwordSignIn('alice', 'my-secret-guess', { jar: new Map(), ip: '192.0.2.70' });
    await gw.passwordSignIn('my-password-typed-as-login', 'x', { jar: new Map(), ip: '192.0.2.71' });
    gw.editAcl('version: 1\nusers:\n  - login: alice\n    password: hunter2-in-the-file\n');
    await gw.passwordSignIn('alice', ALICE_PW, { jar: new Map(), ip: '192.0.2.72' });
    const auditText = fs
      .readdirSync(path.join(gw.dataDir, 'gateway', 'audit'))
      .map((f) => fs.readFileSync(path.join(gw.dataDir, 'gateway', 'audit', f), 'utf8'))
      .join('\n');
    const everything = auditText + '\n' + gw.logs.join('\n');
    for (const secret of [ALICE_PW, 'my-secret-guess', 'my-password-typed-as-login', 'hunter2', ALICE_HASH.split('$')[4], ALICE_HASH.split('$')[5], BOB_HASH.split('$')[5]])
      expect(everything, secret).not.toContain(secret);
  });
});
