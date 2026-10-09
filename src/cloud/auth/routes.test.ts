import fs from 'node:fs';
import path from 'node:path';
import type { CloudSessionsResponse } from '../../shared/cloudApi';
import type { AuditLog, GatewayDeps } from '../contracts';
import { LOGIN_TTL_MS, safeReturnPath } from './loginRecords';
import { aggregateLoginStarts } from './loginStartAudit';
import { requestRevocation, startRevocation } from './revoke';
import { startAuthGateway } from './testAuthGateway';
import { testConfig } from './testConfig';
import { manualTimers } from './testTimers';
import { createUserStore } from './users';

const LINUX_ONLY = process.platform === 'win32';

type Gw = Awaited<ReturnType<typeof startAuthGateway>>;
const ACL = 'version: 1\nusers:\n  - github: skmp\n    id: 1\n    role: admin\n  - github: artist\n';
const USERS = [
  { id: 1, login: 'SKMP' },
  { id: 2, login: 'artist' },
  { id: 3, login: 'stranger' },
];

describe.skipIf(LINUX_ONLY)('auth routes: the store budget (spec §13.5) — cloud mode is Linux-only (spec §13)', () => {
  it('refuses a first login that would exceed store.budget_gb (cloud-store-full); known users still get in', async () => {
    const gw = await startAuthGateway({ aclText: ACL, users: USERS, config: { store: { ...testConfig().store, preallocate: true, budgetGb: 99 } } });
    try {
      expect((await gw.signIn('skmp', { jar: new Map() })).res.status).toBe(302);
      const full = await gw.signIn('artist', { jar: new Map() });
      expect(full.res.status).toBe(503);
      expect(await full.res.text()).toContain('127.0.0.1 is full');
      expect(await gw.deps.users.get(2)).toBeNull();
      expect((await gw.auditEvents()).find((e) => e.event === 'login-refused')).toMatchObject({ actor: { id: 2 }, reason: expect.stringMatching(/^cloud-store-full/) });
      expect((await gw.signIn('skmp', { jar: new Map() })).res.status).toBe(302);
    } finally {
      await gw.close();
    }
  });
});

describe.skipIf(LINUX_ONLY)('auth routes: a damaged profile (round 4, decision d) — cloud mode is Linux-only (spec §13)', () => {
  const ACL3 = 'version: 1\nusers:\n  - github: skmp\n    id: 1\n    role: admin\n  - github: artist\n  - github: stranger\n';
  const profileFile = (gw: Gw, id: number) => path.join(gw.dataDir, 'users', String(id), 'profile.json');

  it('while a profile has no readable login, a first login is refused with 503 "sign-in is paused", logged and audited', async () => {
    const gw = await startAuthGateway({ aclText: ACL3, users: USERS });
    try {
      expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(302);
      fs.writeFileSync(profileFile(gw, 2), '');
      const r = (await gw.signIn('stranger', { jar: new Map() })).res;
      expect(r.status).toBe(503);
      expect(await r.text()).toContain('Sign-in is paused');
      expect(fs.existsSync(path.join(gw.dataDir, 'users', '3'))).toBe(false);
      expect(gw.logs.some((l) => /sign-in of stranger \(3\) is paused/.test(l) && l.includes(profileFile(gw, 2)))).toBe(true);
      expect((await gw.auditEvents()).find((e) => e.event === 'login-refused')).toMatchObject({ actor: { id: 3, login: 'stranger' }, reason: expect.stringMatching(/^cloud-profile-damaged: /) });
      // the user whose own profile is damaged is told the same (never a 500)
      expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(503);
    } finally {
      await gw.close();
    }
  });

  it('the store budget counts a profile it cannot use (its user keeps an image)', async () => {
    const gw = await startAuthGateway({ aclText: ACL3, users: USERS, config: { store: { ...testConfig().store, preallocate: true, budgetGb: 120 } } });
    try {
      expect((await gw.signIn('skmp', { jar: new Map() })).res.status).toBe(302);
      expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(302);
      // artist's profile is now a newer schema (its login is readable: no pause), still 50 GiB on the store
      const p = JSON.parse(fs.readFileSync(profileFile(gw, 2), 'utf8'));
      fs.writeFileSync(profileFile(gw, 2), JSON.stringify({ ...p, schema: 2 }));
      const r = (await gw.signIn('stranger', { jar: new Map() })).res;
      expect(r.status).toBe(503);
      expect(await r.text()).toContain('is full');
    } finally {
      await gw.close();
    }
  });
});

describe.skipIf(LINUX_ONLY)('auth routes (spec §13.3) — cloud mode is Linux-only (spec §13)', () => {
  let gw: Gw;
  beforeEach(async () => {
    gw = await startAuthGateway({ aclText: ACL, users: USERS });
  });
  afterEach(async () => {
    await gw.close();
  });

  it('GET /_/auth/login: a login cookie and a redirect to GitHub with state, PKCE S256 and the constant redirect_uri', async () => {
    const r = await gw.get('/_/auth/login?return=%2Fskmp%2Fsynth%2F');
    expect(r.status).toBe(302);
    const u = new URL(r.headers.get('location')!);
    expect(u.origin).toBe(gw.github.url);
    expect(u.pathname).toBe('/login/oauth/authorize');
    expect(u.searchParams.get('client_id')).toBe('Iv23test');
    expect(u.searchParams.get('redirect_uri')).toBe(`${gw.publicUrl}/_/auth/callback`);
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(u.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(u.searchParams.get('allow_signup')).toBe('false');
    const sc = r.headers.getSetCookie();
    expect(sc).toHaveLength(1);
    expect(sc[0]).toMatch(/^hlg_login=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax$/);
    expect(r.headers.get('cache-control')).toBe('no-store');
    // a Host header never changes the redirect_uri
    const spoofed = await fetch(`${gw.publicUrl}/_/auth/login`, { redirect: 'manual', headers: { host: 'evil.test' } });
    expect(new URL(spoofed.headers.get('location')!).searchParams.get('redirect_uri')).toBe(`${gw.publicUrl}/_/auth/callback`);
  });

  it('a full login: a new session, the token in memory, audit, back to the return path', async () => {
    const { res } = await gw.signIn('skmp', { ret: '/skmp/synth/' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/skmp/synth/');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(gw.jar.get('hlg_session')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(gw.jar.has('hlg_login')).toBe(false);
    const sc = res.headers.getSetCookie().find((c) => c.startsWith('hlg_session='))!;
    expect(sc).toMatch(/; Path=\/; Max-Age=1209600; HttpOnly; SameSite=Lax$/);
    const list = (await (await gw.get('/_/api/sessions')).json()) as CloudSessionsResponse;
    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0]).toMatchObject({ current: true, ip: '203.0.113.1', userAgent: 'TestBrowser/1.0' });
    expect(gw.deps.tokens.get(list.sessions[0].id)).toMatch(/^ghu_/);
    expect(await gw.deps.users.get(1)).toMatchObject({ login: 'skmp', seq: 1 });
    const events = (await gw.auditEvents()).map((e) => `${e.event}:${e.result}`);
    expect(events).toEqual(['login-started:ok', 'login-succeeded:ok']);
    const text = fs.readdirSync(path.join(gw.dataDir, 'gateway', 'audit')).map((f) => fs.readFileSync(path.join(gw.dataDir, 'gateway', 'audit', f), 'utf8')).join('');
    expect(text).not.toContain(gw.jar.get('hlg_session')!);
    expect(text).not.toMatch(/ghu_/);
  });

  it('the callback answers the return the login start kept, unchanged — also one whose percent-encoding passes 2048 characters (validated once, at the start)', async () => {
    const ret = `/skmp/synth/?q=${'ü'.repeat(400)}`;
    const kept = safeReturnPath(ret);
    expect(kept.length).toBeGreaterThan(2048); // the encoding grew it past the input limit
    const { res } = await gw.signIn('skmp', { ret });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(kept);
  });

  it('without a return path the user lands on /<login>/ (lower case)', async () => {
    const { res } = await gw.signIn('skmp');
    expect(res.headers.get('location')).toBe('/skmp/');
  });

  it('refuses unsafe return paths (//evil, /\\evil, javascript:) and lands on /<login>/', async () => {
    for (const ret of ['//evil.com', '/\\evil.com', 'javascript:alert(1)', 'https://evil.com/', '/.//evil.com']) {
      const jar = new Map<string, string>();
      const { res } = await gw.signIn('skmp', { ret, jar });
      expect(res.headers.get('location'), ret).toBe('/skmp/');
    }
  });

  it('the state is single use: replaying the callback fails with cloud-login-state', async () => {
    const { res, callback } = await gw.signIn('skmp');
    expect(res.status).toBe(302);
    const jar = new Map([['hlg_login', 'x'.repeat(43)]]);
    const replay = await gw.get(callback, { jar });
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain('This sign-in link expired');
  });

  it('refuses a callback without the login cookie, with another state, after 10 minutes, or with a code from another login', async () => {
    // no cookie
    const start = await gw.get('/_/auth/login');
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const noCookie = await gw.get(`/_/auth/callback?code=abc&state=${state}`, { jar: new Map() });
    expect(noCookie.status).toBe(400);
    // wrong state (and the record is gone afterwards: single use)
    const wrong = await gw.get(`/_/auth/callback?code=abc&state=${'A'.repeat(43)}`);
    expect(wrong.status).toBe(400);
    const again = await gw.get(`/_/auth/callback?code=abc&state=${state}`);
    expect(again.status).toBe(400);
    // expired
    const s2 = await gw.get('/_/auth/login');
    const u2 = new URL(s2.headers.get('location')!);
    u2.searchParams.set('login', 'skmp');
    const back = new URL((await fetch(u2, { redirect: 'manual' })).headers.get('location')!);
    gw.clock.set(gw.clock.now() + LOGIN_TTL_MS);
    expect((await gw.get(back.pathname + back.search)).status).toBe(400);
    const events = await gw.auditEvents();
    expect(events.filter((e) => e.event === 'login-refused').every((e) => e.reason?.startsWith('cloud-login-state'))).toBe(true);
    expect(gw.jar.has('hlg_session')).toBe(false);
  });

  it('an error parameter from GitHub (the user cancelled) never signs in', async () => {
    const { res } = await gw.signIn('skmp', { deny: true });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('Sign-in cancelled');
    expect(gw.jar.has('hlg_session')).toBe(false);
  });

  it('an account that is not in the ACL is refused (cloud-acl-denied) and gets no profile', async () => {
    const { res } = await gw.signIn('stranger');
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain('Not invited yet');
    expect(html).not.toContain('artist'); // never shows the ACL
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await gw.deps.users.get(3)).toBeNull();
    expect((await gw.auditEvents()).find((e) => e.event === 'login-refused')).toMatchObject({ actor: { id: 3, login: 'stranger' }, reason: expect.stringMatching(/^cloud-acl-denied/) });
  });

  it('an invalid ACL denies every login (cloud-acl-invalid), and an ACL edit takes effect without a restart', async () => {
    gw.editAcl('version: 1\nusers:\n  - github: skmp\n    role: admin\n');
    const { res } = await gw.signIn('skmp', { jar: new Map() });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('Sign-in is paused');
    const refused = (await gw.auditEvents()).find((e) => e.event === 'login-refused')!;
    expect(refused.reason).toMatch(/^cloud-acl-invalid: the ACL is invalid \(sha256 [0-9a-f]{64}\): .*acl\.yaml:3:5: the admin "skmp" needs an id/);
    gw.editAcl('version: 1\nusers:\n  - github: stranger\n');
    expect((await gw.signIn('stranger', { jar: new Map() })).res.status).toBe(302);
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(403);
  });

  it('an id-pinned entry refuses its login under another id (cloud-acl-id-mismatch) and follows a rename', async () => {
    gw.github.renameUser(1, 'skmp-renamed');
    const renamed = await gw.signIn('skmp-renamed', { jar: new Map() });
    expect(renamed.res.status).toBe(302);
    expect(renamed.res.headers.get('location')).toBe('/skmp-renamed/');
    expect((await gw.deps.users.get(1))?.login).toBe('skmp-renamed');
    gw.github.addUser({ id: 4, login: 'skmp' });
    const impostor = await gw.signIn('skmp', { jar: new Map() });
    expect(impostor.res.status).toBe(403);
    expect((await gw.auditEvents()).filter((e) => e.event === 'login-refused').pop()?.reason).toMatch(/^cloud-acl-id-mismatch/);
  });

  it('a login bound to another id is refused (cloud-login-rebound) until users rebind', async () => {
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(302);
    // the artist renames on GitHub; somebody else takes the name
    gw.github.renameUser(2, 'artist-old');
    gw.github.addUser({ id: 5, login: 'artist' });
    const taken = await gw.signIn('artist', { jar: new Map() });
    expect(taken.res.status).toBe(403);
    expect(await taken.res.text()).toContain('halugraph-cloud users rebind artist');
    expect((await gw.auditEvents()).filter((e) => e.event === 'login-refused').pop()?.reason).toMatch(/^cloud-login-rebound/);
    await (gw.deps.users as ReturnType<typeof createUserStore>).releaseLogin('artist');
    const after = await gw.signIn('artist', { jar: new Map() });
    expect(after.res.status).toBe(302);
    expect(await gw.deps.users.get(5)).toMatchObject({ login: 'artist', seq: 2 });
  });

  it('a users revoke blocks logins until the user’s own ACL entry changes — never by an edit of anyone else’s', async () => {
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(302);
    await requestRevocation(gw.dataDir, { id: 2, login: 'artist', kind: 'revoke' }, gw.clock);
    // pending (the gateway has not applied it yet): blocked
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(403);
    const stops: number[] = [];
    const stopped = new Set<number>();
    const workspaces = {
      status: (id: number) => ({ status: stopped.has(id) ? 'stopped' : 'running', since: '' }),
      stop: async (id: number) => {
        stops.push(id);
        stopped.add(id);
      },
    } as unknown as GatewayDeps['workspaces'];
    const stop = startRevocation({ ...gw.deps, workspaces, timers: manualTimers() });
    await stop.sweepNow();
    await stop.idle();
    stop();
    expect(stops).toEqual([2]);
    expect(await gw.deps.sessions.list(2)).toEqual([]);
    // applied: blocked against the same ACL file …
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(403);
    // … and through edits of other entries (a new user, another user's role) …
    gw.editAcl(ACL + '  - github: someone-else\n');
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(403);
    gw.editAcl(ACL.replace('    role: admin\n', '    role: user\n'));
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(403);
    // … until the operator changes artist's own entry
    gw.editAcl(ACL.replace('  - github: artist\n', '  - github: artist\n    quota_gb: 5\n'));
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(302);
  });

  it('rate limits refused logins: 5 per 10 minutes per GitHub id, then 429 without audit', async () => {
    for (let i = 0; i < 5; i++) expect((await gw.signIn('stranger', { jar: new Map(), ip: `198.51.100.${i}` })).res.status).toBe(403);
    const sixth = (await gw.signIn('stranger', { jar: new Map(), ip: '198.51.100.99' })).res;
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await gw.auditEvents()).filter((e) => e.event === 'login-refused')).toHaveLength(5);
    // an invited user is not affected
    expect((await gw.signIn('artist', { jar: new Map(), ip: '198.51.100.98' })).res.status).toBe(302);
  });

  it('rate limits login starts and callbacks per IP (20 per 10 minutes)', async () => {
    for (let i = 0; i < 20; i++) expect((await gw.get('/_/auth/login', { ip: '192.0.2.9', jar: new Map() })).status).toBe(302);
    const r = await gw.get('/_/auth/login', { ip: '192.0.2.9', jar: new Map() });
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('30');
    expect((await gw.get('/_/auth/login', { ip: '192.0.2.10', jar: new Map() })).status).toBe(302);
  });

  it('200 login starts from one IPv6 /64 (a new interface id each time) lock nobody else out (D10, finding #2)', async () => {
    for (let i = 1; i <= 220; i++) await gw.get('/_/auth/login', { ip: `2001:db8:1:2::${i.toString(16)}`, jar: new Map() });
    expect((await gw.get('/_/auth/login', { ip: '2001:db8:1:2::ffff', jar: new Map() })).status).toBe(429);
    expect((await gw.signIn('skmp', { jar: new Map(), ip: '198.51.100.7' })).res.status).toBe(302);
    expect((await gw.signIn('artist', { jar: new Map(), ip: '2001:db8:1:3::1' })).res.status).toBe(302);
  }, 30_000);

  it('login starts have no global bucket: 250 starts from 25 networks all go to GitHub, and a user still signs in (D10)', async () => {
    for (let a = 0; a < 25; a++)
      for (let i = 0; i < 10; i++) expect((await gw.get('/_/auth/login', { ip: `192.0.${a + 1}.1`, jar: new Map() })).status).toBe(302);
    expect((await gw.signIn('skmp', { jar: new Map(), ip: '198.51.100.7' })).res.status).toBe(302);
  }, 30_000);

  it('no global bucket: 25 networks each running start + their own state with a junk code lock nobody out (round 4, decision a)', async () => {
    // the attack of the verifier: a valid cookie and state from its own start, any well-formed code
    const junk = async (ip: string) => {
      const j = new Map<string, string>();
      const start = await gw.get('/_/auth/login', { jar: j, ip });
      if (start.status !== 302) return start.status;
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
      return (await gw.get(`/_/auth/callback?code=junk-${ip.replace(/[^0-9a-f]/g, '')}&state=${state}`, { jar: j, ip })).status;
    };
    const answers: number[] = [];
    for (let n = 0; n < 25; n++) for (let i = 0; i < 10; i++) answers.push(await junk(n < 13 ? `2001:db8:1:1${n.toString(16).padStart(2, '0')}::${i + 1}` : `192.0.${n}.${i + 1}`));
    // GitHub refused every junk code (502); nothing refused the networks beyond their own limits
    expect(answers.filter((a) => a === 502).length).toBeGreaterThanOrEqual(200);
    // users elsewhere still sign in — the GitHub authorization they completed is not wasted on a 429
    expect((await gw.signIn('skmp', { jar: new Map(), ip: '198.51.100.7' })).res.status).toBe(302);
    expect((await gw.signIn('artist', { jar: new Map(), ip: '2001:db8:2:1::1' })).res.status).toBe(302);
  }, 60_000);

  it('a user who got a start through can always finish: neighbours using up the /24 never 429 its callback (round 5, neighbour lockout)', async () => {
    // the user is half-way: started at 192.0.2.250 and authorized at GitHub
    const victim = new Map<string, string>();
    const start = await gw.get('/_/auth/login', { jar: victim, ip: '192.0.2.250' });
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get('location')!);
    authorize.searchParams.set('login', 'skmp');
    const back = new URL((await fetch(authorize, { redirect: 'manual' })).headers.get('location')!);
    // 20 neighbours of the /24 each run start + a junk code against their own state, 10 times
    const answers: number[] = [];
    for (let a = 1; a <= 20; a++)
      for (let i = 0; i < 10; i++) {
        const ip = `192.0.2.${a}`;
        const j = new Map<string, string>();
        const s = await gw.get('/_/auth/login', { jar: j, ip });
        answers.push(s.status);
        if (s.status !== 302) continue;
        const state = new URL(s.headers.get('location')!).searchParams.get('state')!;
        answers.push((await gw.get(`/_/auth/callback?code=junk-${a}-${i}&state=${state}`, { jar: j, ip })).status);
      }
    // the /24's starts are used up: a new start in it waits (documented), and so does a callback without a record
    expect(answers.filter((s) => s === 429).length).toBeGreaterThan(0);
    expect((await gw.get('/_/auth/login', { ip: '192.0.2.251', jar: new Map() })).status).toBe(429);
    expect((await gw.get('/_/auth/callback?code=x&state=y', { ip: '192.0.2.252', jar: new Map() })).status).toBe(429);
    // the user comes back from GitHub: its valid record and state take only its own token
    const done = await gw.get(back.pathname + back.search, { jar: victim, ip: '192.0.2.250' });
    expect(done.status).toBe(302);
    expect(done.headers.get('location')).toBe('/skmp/');
  }, 60_000);

  it('a callback that fails the state check takes every level: bogus callbacks use up their /24 like starts do (round 5)', async () => {
    let refused = 0;
    let firstRefusal = -1;
    for (let n = 0; n < 220; n++) {
      // no login cookie, or a cookie for no record, or a record with the wrong state
      const jar = n % 3 === 0 ? new Map<string, string>() : new Map([['hlg_login', 'A'.repeat(43)]]);
      if (n % 3 === 2) {
        expect((await gw.get('/_/auth/login', { jar, ip: `198.51.100.${n % 250}` })).status).toBe(302);
      }
      const r = await gw.get(`/_/auth/callback?code=c&state=${'s'.repeat(43)}`, { jar, ip: `192.0.2.${1 + (n % 11)}` });
      if (r.status === 429) {
        refused++;
        if (firstRefusal < 0) firstRefusal = n;
      } else expect(r.status).toBe(400);
    }
    // 200 per 10 min for the /24: past that, every bogus callback waits (and is not audited)
    expect(firstRefusal).toBe(200);
    expect(refused).toBe(20);
    expect((await gw.auditEvents()).filter((e) => e.event === 'login-refused' && e.reason?.startsWith('cloud-login-state'))).toHaveLength(200);
    expect((await gw.get('/_/auth/login', { ip: '192.0.2.99', jar: new Map() })).status).toBe(429);
  }, 60_000);

  it('login starts and callbacks are limited per /56 and /48 too: 21 /64s of one /56 cannot get around the per-/64 limit (round 4)', async () => {
    let ok = 0;
    for (let n = 0; n < 21; n++)
      for (let i = 0; i < 20; i++) if ((await gw.get('/_/auth/login', { ip: `2001:db8:1:1${n.toString(16).padStart(2, '0')}::${i + 1}`, jar: new Map() })).status === 302) ok++;
    expect(ok).toBe(200);
    const r = await gw.get('/_/auth/login', { ip: '2001:db8:1:1ff::1', jar: new Map() });
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    // the /56 next door signs in
    expect((await gw.signIn('skmp', { jar: new Map(), ip: '2001:db8:1:200::1' })).res.status).toBe(302);
  }, 60_000);

  it('a flood of login starts from one /48 writes a bounded number of audit lines and leaves a pending sign-in alone (round 4)', async () => {
    const wrapped = aggregateLoginStarts(gw.deps.audit, { clock: gw.clock, log: () => undefined });
    gw.deps.audit = wrapped;
    // a user's sign-in is half-way: at GitHub
    const jar = new Map<string, string>();
    const start = await gw.get('/_/auth/login', { jar, ip: '198.51.100.7' });
    // the record keeps the client's network for the per-network caps (loginRecords.ts)
    const loginDir = path.join(gw.dataDir, 'gateway', 'login');
    expect(fs.readdirSync(loginDir).map((n) => JSON.parse(fs.readFileSync(path.join(loginDir, n), 'utf8')).client)).toEqual(['198.51.100.7']);
    const authorize = new URL(start.headers.get('location')!);
    authorize.searchParams.set('login', 'skmp');
    const back = new URL((await fetch(authorize, { redirect: 'manual' })).headers.get('location')!);
    let accepted = 0;
    for (let i = 0; i < 300; i++) if ((await gw.get('/_/auth/login', { jar: new Map(), ip: `2001:db8:1:${((i * 263) & 0xffff).toString(16)}::1` })).status === 302) accepted++;
    expect(accepted).toBe(300);
    // the user comes back from GitHub: the record is still there
    expect((await gw.get(back.pathname + back.search, { jar, ip: '198.51.100.7' })).status).toBe(302);
    await wrapped.close();
    const started = (await gw.auditEvents()).filter((e) => e.event === 'login-started');
    expect(started.filter((e) => e.ip?.startsWith('2001:db8:1:') && e.reason === undefined)).toHaveLength(5);
    expect(started.filter((e) => e.reason !== undefined)).toEqual([
      expect.objectContaining({ ip: '2001:db8:1::/48', reason: expect.stringMatching(/^aggregated: 295 more login start\(s\) from 2001:db8:1::\/48/) }),
    ]);
    expect((await gw.deps.audit.verify()).ok).toBe(true);
  }, 60_000);

  it('a flood of bogus callbacks from several /48s keeps the audit log\'s queue well below its bound while a stranger signs in; every callback is a line or in a count (round 6)', async () => {
    const wrapped = aggregateLoginStarts(gw.deps.audit, { clock: gw.clock, log: () => undefined });
    gw.deps.audit = wrapped;
    let maxPending = 0;
    const watch = setInterval(() => (maxPending = Math.max(maxPending, wrapped.pending())), 1);
    const hex = (n: number) => n.toString(16);
    const answers: number[] = [];
    try {
      // 3 /48s, 600 callbacks each without a login cookie, from fresh /64s, 300 at a time
      const ips = Array.from({ length: 1800 }, (_, i) => `2001:db8:${hex(0x10 + (i % 3))}:${hex(Math.floor(i / 3))}::1`);
      const flood = (async () => {
        for (let i = 0; i < ips.length; i += 300)
          answers.push(...(await Promise.all(ips.slice(i, i + 300).map(async (ip) => (await gw.get(`/_/auth/callback?code=c&state=${'s'.repeat(43)}`, { jar: new Map(), ip })).status))));
      })();
      // meanwhile a stranger's sign-in (the ACL decides later; its start is written and its callback goes through)
      const user = gw.signIn('skmp', { jar: new Map(), ip: '198.51.100.7' });
      await flood;
      expect((await user).res.status).toBe(302);
    } finally {
      clearInterval(watch);
    }
    maxPending = Math.max(maxPending, wrapped.pending());
    // strangers' lines back off at 64 waiting, and at most 16 of each kind are in flight: far from the 2000
    expect(maxPending).toBeLessThanOrEqual(64);
    expect(answers.filter((s) => s !== 400 && s !== 429)).toEqual([]);
    await wrapped.close();
    const state = (await gw.auditEvents()).filter((e) => e.event === 'login-refused' && (e.reason ?? '').startsWith('cloud-login-state: '));
    const plain = state.filter((e) => !e.reason!.startsWith('cloud-login-state: aggregated: '));
    const counted = state.filter((e) => e.reason!.startsWith('cloud-login-state: aggregated: ')).reduce((n, e) => n + Number(/aggregated: (\d+) more/.exec(e.reason!)![1]), 0);
    expect(plain.length).toBeLessThanOrEqual(15);
    expect(plain.length + counted).toBe(answers.filter((s) => s === 400).length);
    expect((await gw.auditEvents()).filter((e) => e.event === 'login-succeeded')).toHaveLength(1);
    expect((await gw.deps.audit.verify()).ok).toBe(true);
  }, 120_000);

  it('a new sign-in of the same user at the same browser (the re-authorization: it names its return) replaces its session (finding #31)', async () => {
    const jar = new Map<string, string>();
    await gw.signIn('skmp', { jar });
    const first = ((await (await gw.get('/_/api/sessions', { jar })).json()) as CloudSessionsResponse).sessions[0].id;
    expect(gw.deps.tokens.get(first)).not.toBeNull();
    expect((await gw.signIn('skmp', { jar, ret: '/skmp/?target=synth' })).res.status).toBe(302);
    const now = await gw.deps.sessions.list(1);
    expect(now).toHaveLength(1);
    expect(now[0].publicId).not.toBe(first);
    expect(gw.deps.tokens.get(first)).toBeNull();
    expect((await gw.auditEvents()).filter((e) => e.event === 'session-ended')).toEqual([
      expect.objectContaining({ actor: { id: 1, login: 'skmp' }, target: `session ${first}`, result: 'ok', reason: expect.stringContaining('new sign-in') }),
    ]);
    // another browser of the same user keeps its session
    const other = new Map<string, string>();
    await gw.signIn('skmp', { jar: other });
    expect(await gw.deps.sessions.list(1)).toHaveLength(2);
  });

  it('signed in (a session the ACL admits), "Sign in" goes to the account: GET /_/auth/login with no return or return / → 302 /<login>/ — no login record, no cookie, no audit line, no login token', async () => {
    const jar = new Map<string, string>();
    await gw.signIn('skmp', { jar });
    const sessions = await gw.deps.sessions.list(1);
    const records = () => fs.readdirSync(path.join(gw.dataDir, 'gateway', 'login')).length;
    const before = { audit: (await gw.auditEvents()).length, records: records() };
    const real = gw.deps.rate;
    const taken: string[] = [];
    // a limiter without levels: every take (takeLevels included) comes through `take`
    gw.deps.rate = { take: (bucket) => (taken.push(bucket), { ok: true }) };
    try {
      // the landing page's button (return=%2F), the refusal pages' "Sign in again" (none), an empty return (none either)
      for (const p of ['/_/auth/login', '/_/auth/login?return=%2F', '/_/auth/login?return=']) {
        const r = await gw.get(p, { jar });
        expect([p, r.status, r.headers.get('location')]).toEqual([p, 302, '/skmp/']);
        expect(r.headers.getSetCookie(), p).toEqual([]);
        expect(r.headers.get('cache-control'), p).toBe('no-store');
        expect(r.headers.get('referrer-policy'), p).toBe('no-referrer');
        expect(r.headers.get('x-content-type-options'), p).toBe('nosniff');
      }
      expect(taken).toEqual([]);
    } finally {
      gw.deps.rate = real;
    }
    expect((await gw.auditEvents()).length).toBe(before.audit);
    expect(records()).toBe(before.records);
    // the session is untouched: the same one, its GitHub token kept
    expect(await gw.deps.sessions.list(1)).toEqual(sessions);
    expect(gw.deps.tokens.get(sessions[0].publicId)).not.toBeNull();
  });

  it('signed in, any other return starts the GitHub login as before (the one-click re-authorization names its return) — one the return rule refuses too', async () => {
    const jar = new Map<string, string>();
    await gw.signIn('skmp', { jar });
    for (const ret of ['/skmp/', '/skmp/?target=synth', '/skmp/synth/', '//evil.example/', '/_/auth/login', '/./', `/skmp/${'x'.repeat(2100)}/`]) {
      const r = await gw.get(`/_/auth/login?return=${encodeURIComponent(ret)}`, { jar });
      expect(r.status, ret).toBe(302);
      expect(new URL(r.headers.get('location')!, gw.publicUrl).origin, ret).toBe(gw.github.url);
    }
  });

  it('a session the ACL no longer admits, or a cookie of no session: /_/auth/login starts the GitHub login as signed out', async () => {
    const jar = new Map<string, string>();
    await gw.signIn('artist', { jar });
    gw.editAcl('version: 1\nusers:\n  - github: skmp\n    id: 1\n    role: admin\n');
    await gw.deps.acl.reload();
    expect(await gw.deps.sessions.list(2)).toHaveLength(1); // no revocation sweep in this harness: the session is there
    const removed = await gw.get('/_/auth/login?return=%2F', { jar });
    expect(removed.status).toBe(302);
    expect(new URL(removed.headers.get('location')!).origin).toBe(gw.github.url);
    const forged = await gw.get('/_/auth/login', { jar: new Map([['hlg_session', 'x'.repeat(43)]]) });
    expect(new URL(forged.headers.get('location')!).origin).toBe(gw.github.url);
  });

  it('every login makes a new session; logout ends one with Clear-Site-Data and drops its token', async () => {
    const jarA = new Map<string, string>();
    const jarB = new Map<string, string>();
    await gw.signIn('skmp', { jar: jarA });
    await gw.signIn('skmp', { jar: jarB });
    expect(jarA.get('hlg_session')).not.toBe(jarB.get('hlg_session'));
    const list = (await (await gw.get('/_/api/sessions', { jar: jarA })).json()) as CloudSessionsResponse;
    expect(list.sessions).toHaveLength(2);
    const current = list.sessions.find((s) => s.current)!;
    const out = await gw.send('POST', '/_/api/logout', { jar: jarA });
    expect(out.status).toBe(200);
    expect(out.headers.get('clear-site-data')).toBe('"cache", "storage"');
    expect(jarA.has('hlg_session')).toBe(false);
    expect(gw.deps.tokens.get(current.id)).toBeNull();
    expect((await gw.get('/_/api/sessions', { jar: new Map([['hlg_session', jarA.get('hlg_session') ?? 'gone'.repeat(11)]]) })).status).toBe(401);
    expect((await gw.get('/_/api/sessions', { jar: jarB })).status).toBe(200);
    expect((await gw.auditEvents()).map((e) => e.event)).toContain('logout');
    // logout without a session is harmless
    expect((await gw.send('POST', '/_/api/logout', { jar: new Map() })).status).toBe(200);
  });

  it('DELETE /_/api/sessions/:id ends only the user’s own sessions', async () => {
    const jarA = new Map<string, string>();
    const jarA2 = new Map<string, string>();
    const jarB = new Map<string, string>();
    await gw.signIn('skmp', { jar: jarA });
    await gw.signIn('skmp', { jar: jarA2 });
    await gw.signIn('artist', { jar: jarB });
    const theirs = ((await (await gw.get('/_/api/sessions', { jar: jarB })).json()) as CloudSessionsResponse).sessions[0].id;
    expect((await gw.send('DELETE', `/_/api/sessions/${theirs}`, { jar: jarA })).status).toBe(404);
    expect((await gw.get('/_/api/sessions', { jar: jarB })).status).toBe(200);
    expect((await gw.send('DELETE', '/_/api/sessions/..%2F..%2Fetc', { jar: jarA })).status).toBe(404);
    const mine = (await (await gw.get('/_/api/sessions', { jar: jarA })).json()) as CloudSessionsResponse;
    const other = mine.sessions.find((s) => !s.current)!;
    const r = await gw.send('DELETE', `/_/api/sessions/${other.id}`, { jar: jarA });
    expect(r.status).toBe(200);
    expect(((await r.json()) as CloudSessionsResponse).sessions.map((s) => s.id)).toEqual([mine.sessions.find((s) => s.current)!.id]);
    expect(r.headers.get('clear-site-data')).toBeNull();
    expect((await gw.get('/_/api/sessions', { jar: jarA2 })).status).toBe(401);
    expect((await gw.auditEvents()).filter((e) => e.event === 'session-ended')).toEqual([
      expect.objectContaining({ actor: { id: 1, login: 'skmp' }, target: `session ${other.id}`, result: 'ok', reason: expect.stringMatching(/^logout/) }),
    ]);
  });

  it('POST /_/api/sessions/end-all signs the user out everywhere', async () => {
    const jarA = new Map<string, string>();
    const jarA2 = new Map<string, string>();
    const jarB = new Map<string, string>();
    await gw.signIn('skmp', { jar: jarA });
    await gw.signIn('skmp', { jar: jarA2 });
    await gw.signIn('artist', { jar: jarB });
    const r = await gw.send('POST', '/_/api/sessions/end-all', { jar: jarA });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ sessions: [] });
    expect(r.headers.get('clear-site-data')).toBe('"cache", "storage"');
    expect((await gw.get('/_/api/sessions', { jar: jarA2 })).status).toBe(401);
    expect((await gw.get('/_/api/sessions', { jar: jarB })).status).toBe(200);
    expect((await gw.auditEvents()).filter((e) => e.event === 'session-ended')).toEqual([
      expect.objectContaining({ actor: { id: 1, login: 'skmp' }, result: 'ok', reason: 'end-all: 2 session(s)' }),
    ]);
  });

  it('audits sessions that end by expiry or by the per-user cap as session-ended (spec §13.10)', async () => {
    const jarA = new Map<string, string>();
    await gw.signIn('skmp', { jar: jarA });
    const first = ((await (await gw.get('/_/api/sessions', { jar: jarA })).json()) as CloudSessionsResponse).sessions[0].id;
    gw.clock.set(gw.clock.now() + 73 * 3_600_000); // idle expiry: 72 h
    expect((await gw.get('/_/api/sessions', { jar: jarA })).status).toBe(401);
    await vi.waitFor(async () => {
      expect((await gw.auditEvents()).filter((e) => e.event === 'session-ended')).toEqual([
        expect.objectContaining({ actor: { id: 1, login: 'skmp' }, target: `session ${first}`, result: 'ok', reason: 'expired' }),
      ]);
    }, { timeout: 10_000 });
    // the cap: a 21st session ends the oldest
    const jars = Array.from({ length: 21 }, () => new Map<string, string>());
    for (const [i, j] of jars.entries()) {
      gw.clock.set(gw.clock.now() + 1000); // the oldest is well defined
      await gw.signIn('artist', { jar: j, ip: `198.51.100.${i}` });
    }
    expect((await gw.get('/_/api/sessions', { jar: jars[0] })).status).toBe(401);
    await vi.waitFor(async () => {
      expect((await gw.auditEvents()).filter((e) => e.event === 'session-ended' && e.reason === 'cap')).toEqual([
        expect.objectContaining({ actor: { id: 2, login: 'artist' }, result: 'ok', reason: 'cap' }),
      ]);
    }, { timeout: 10_000 });
  });

  it('a login from a browser that holds another user’s session (a link that names its return) ends that session first, audited as logout', async () => {
    const jar = new Map<string, string>();
    await gw.signIn('artist', { jar });
    const theirs = ((await (await gw.get('/_/api/sessions', { jar })).json()) as CloudSessionsResponse).sessions[0].id;
    expect((await gw.signIn('skmp', { jar, ret: '/skmp/' })).res.status).toBe(302);
    expect(await gw.deps.sessions.list(2)).toEqual([]);
    expect((await gw.auditEvents()).filter((e) => e.event === 'logout')).toEqual([
      expect.objectContaining({ actor: { id: 2, login: 'artist' }, target: `session ${theirs}`, result: 'ok', reason: expect.stringContaining('another account signed in') }),
    ]);
  });

  it('a failed audit write refuses the login and leaves no session behind', async () => {
    const real = gw.deps.audit;
    let fail = false;
    const flaky: AuditLog = { ...real, write: async (e) => (fail && e.event === 'login-succeeded' ? Promise.reject(new Error('disk full')) : real.write(e)) };
    gw.deps.audit = flaky;
    fail = true;
    const { res } = await gw.signIn('skmp', { jar: new Map() });
    expect(res.status).toBe(503);
    expect(await gw.deps.sessions.list(1)).toEqual([]);
    gw.deps.audit = real;
  });

  it('a failing audit log refuses login starts and callbacks with 503 but never refuses ending access (spec §13.3, §13.10)', async () => {
    const real = gw.deps.audit;
    let failing = false;
    const writes: string[] = [];
    gw.deps.audit = {
      ...real,
      write: async (e) => {
        writes.push(e.event);
        return failing ? Promise.reject(new Error('EIO: the audit disk failed')) : real.write(e);
      },
    };
    try {
      // sessions to end later, made while the log works
      const jarA = new Map<string, string>();
      const jarA2 = new Map<string, string>();
      const jarA3 = new Map<string, string>();
      for (const j of [jarA, jarA2, jarA3]) expect((await gw.signIn('skmp', { jar: j })).res.status).toBe(302);
      const jarB = new Map<string, string>();
      expect((await gw.signIn('artist', { jar: jarB })).res.status).toBe(302);
      // a login started while the log worked, finished while it fails
      const pending = new Map<string, string>();
      const start = await gw.get('/_/auth/login', { jar: pending });
      const authorize = new URL(start.headers.get('location')!);
      authorize.searchParams.set('login', 'skmp');
      const back = new URL((await fetch(authorize, { redirect: 'manual' })).headers.get('location')!);
      const before = (await gw.deps.sessions.list(1)).length;

      failing = true;
      writes.length = 0;
      // a login start: 503, no login cookie, no way to GitHub
      const refusedStart = await gw.get('/_/auth/login', { jar: new Map() });
      expect(refusedStart.status).toBe(503);
      expect(refusedStart.headers.get('location')).toBeNull();
      expect(refusedStart.headers.getSetCookie().some((c) => c.startsWith('hlg_login='))).toBe(false);
      expect(await refusedStart.text()).toContain('cannot write its audit log');
      // a callback: 503, no session
      const refusedCallback = await gw.get(back.pathname + back.search, { jar: pending });
      expect(refusedCallback.status).toBe(503);
      expect(pending.has('hlg_session')).toBe(false);
      expect((await gw.deps.sessions.list(1)).length).toBe(before);
      expect(writes).toEqual(['login-started', 'login-succeeded']);

      // ending access goes ahead: one session, everywhere, logout
      const mine = ((await (await gw.get('/_/api/sessions', { jar: jarA })).json()) as CloudSessionsResponse).sessions;
      const a2 = mine.find((x) => !x.current)!.id;
      expect((await gw.send('DELETE', `/_/api/sessions/${a2}`, { jar: jarA })).status).toBe(200);
      expect((await gw.deps.sessions.list(1)).some((x) => x.publicId === a2)).toBe(false);
      expect((await gw.send('POST', '/_/api/sessions/end-all', { jar: jarA })).status).toBe(200);
      expect(await gw.deps.sessions.list(1)).toEqual([]);
      const out = await gw.send('POST', '/_/api/logout', { jar: jarB });
      expect(out.status).toBe(200);
      expect(out.headers.get('clear-site-data')).toBe('"cache", "storage"');
      expect(await gw.deps.sessions.list(2)).toEqual([]);
      expect(writes).toEqual(['login-started', 'login-succeeded', 'session-ended', 'session-ended', 'logout']);
      expect(gw.logs.filter((l) => /audit write failed: EIO/.test(l)).length).toBeGreaterThanOrEqual(5);
      // nothing of the refused attempts reached the log
      expect((await gw.auditEvents()).filter((e) => e.event === 'session-ended' || e.event === 'logout')).toEqual([]);
    } finally {
      gw.deps.audit = real;
    }
  });

  it('a GitHub that fails the exchange gives a 502 page that leaks nothing', async () => {
    const start = await gw.get('/_/auth/login', { jar: new Map() });
    const jar = new Map<string, string>();
    for (const sc of start.headers.getSetCookie()) jar.set(sc.split('=')[0], sc.split(';')[0].split('=').slice(1).join('='));
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const r = await gw.get(`/_/auth/callback?code=deadbeef00&state=${state}`, { jar });
    expect(r.status).toBe(502);
    const html = await r.text();
    expect(html).toContain('bad_verification_code');
    expect(html).not.toContain('secret');
  });
});
