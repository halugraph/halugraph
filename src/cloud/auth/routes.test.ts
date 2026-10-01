import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { CloudSessionsResponse } from '../../shared/cloudApi';
import type { AuditLog, CloudConfig, GatewayDeps, GatewayRoute, RouteContext } from '../contracts';
import { HttpError, readJsonBody, sendError, sendHttpError } from '../gateway/respond';
import { startFakeGithub, type FakeGithub } from '../testing/fakeGithub';
import { createAclSource } from './acl';
import { createAuditLog } from './audit';
import { readCookie, sessionCookieName } from './cookies';
import { createGithubUserApi } from './github';
import { LOGIN_TTL_MS } from './loginRecords';
import { createRateLimiter } from './rateLimit';
import { requestRevocation, startRevocation } from './revoke';
import { authRoutes } from './routes';
import { createSessionStore } from './sessions';
import { testConfig } from './testConfig';
import { manualTimers } from './testTimers';
import { createTokenVault } from './tokens';
import { createUserStore } from './users';

const LINUX_ONLY = process.platform === 'win32';
const KEY = new Uint8Array(32).fill(9);

/** A stand-in for the gateway core: routing, session lookup, JSON bodies, errors (the real one is gateway/server.ts). */
async function startAuthGateway(o: { aclText: string; users: { id: number; login: string }[]; config?: Partial<CloudConfig> }) {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg auth routes-'));
  const timers = manualTimers();
  const clock = timers.clock;
  const aclPath = path.join(dataDir, 'acl.yaml');
  fs.writeFileSync(aclPath, o.aclText, { mode: 0o640 });
  let routes: GatewayRoute[] = [];
  let deps!: GatewayDeps;
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', deps.config.publicUrl);
      const rest = url.pathname.startsWith('/_/') ? url.pathname.slice(2) : null;
      const match = routes
        .map((r) => {
          if (rest === null || r.method !== req.method) return null;
          const want = r.path.split('/');
          const got = rest.split('/');
          if (want.length !== got.length) return null;
          const params: Record<string, string> = {};
          for (let i = 0; i < want.length; i++) {
            if (want[i].startsWith(':')) params[want[i].slice(1)] = decodeURIComponent(got[i]);
            else if (want[i] !== got[i]) return null;
          }
          return { r, params };
        })
        .find(Boolean);
      if (!match) return sendError(res, 404, 'not found');
      const cookie = readCookie(req, sessionCookieName(deps.config));
      const session = cookie ? await deps.sessions.get(cookie) : null;
      const user = session ? await deps.users.get(session.userId) : null;
      if (match.r.auth !== 'none' && !session) return sendError(res, 401, 'signed out');
      const c: RouteContext = {
        req,
        res,
        url,
        requestId: 'req-1',
        clientIp: String(req.headers['x-halugraph-client-ip'] ?? 'unknown'),
        session,
        user,
        params: match.params,
      };
      if (req.method !== 'GET' && req.method !== 'HEAD') c.body = await readJsonBody(req);
      await match.r.handle(c);
    })().catch((e) => {
      if (e instanceof HttpError) sendHttpError(res, e);
      else sendError(res, 500, (e as Error).message);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const publicUrl = `http://127.0.0.1:${port}`;
  const github = await startFakeGithub({
    users: o.users,
    clientId: 'Iv23test',
    clientSecret: 'secret',
    appId: 4242,
    callbackUrl: `${publicUrl}/_/auth/callback`,
    clock,
  });
  const config = testConfig({ publicUrl, dataDir, aclPath, github: { ...testConfig().github, apiUrl: github.url, webUrl: github.url, gitUrl: github.url }, ...o.config });
  const audit = createAuditLog({ dataDir, key: KEY, clock });
  const logs: string[] = [];
  deps = {
    config,
    secrets: { githubClientSecret: 'secret', sessionKey: KEY },
    clock,
    acl: createAclSource({ path: aclPath, config, clock, log: (l) => logs.push(l), timers }),
    users: createUserStore({ dataDir, clock }),
    sessions: createSessionStore({ dataDir, clock, config }),
    tokens: createTokenVault(clock),
    github: createGithubUserApi({ config, secrets: { githubClientSecret: 'secret' } }),
    audit,
    rate: createRateLimiter(clock),
    wsd: {} as GatewayDeps['wsd'],
    workspaces: {} as GatewayDeps['workspaces'],
    operations: {} as GatewayDeps['operations'],
    log: (l) => logs.push(l),
  };
  routes = authRoutes(deps);

  const jar = new Map<string, string>();
  const keep = (r: Response, j: Map<string, string>) => {
    for (const sc of r.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (/Max-Age=0/.test(sc)) j.delete(name);
      else j.set(name, value);
    }
  };
  const cookieHeader = (j: Map<string, string>) => [...j].map(([k, v]) => `${k}=${v}`).join('; ');
  async function get(p: string, o2: { jar?: Map<string, string>; ip?: string } = {}) {
    const j = o2.jar ?? jar;
    const r = await fetch(new URL(p, publicUrl), { redirect: 'manual', headers: { cookie: cookieHeader(j), 'x-halugraph-client-ip': o2.ip ?? '203.0.113.1', 'user-agent': 'TestBrowser/1.0' } });
    keep(r, j);
    return r;
  }
  async function send(method: string, p: string, o2: { jar?: Map<string, string>; body?: unknown } = {}) {
    const j = o2.jar ?? jar;
    const r = await fetch(new URL(p, publicUrl), {
      method,
      redirect: 'manual',
      headers: { cookie: cookieHeader(j), 'content-type': 'application/json', origin: publicUrl },
      body: JSON.stringify(o2.body ?? {}),
    });
    keep(r, j);
    return r;
  }
  /** The whole browser dance; returns the callback's answer. */
  async function signIn(login: string, o2: { jar?: Map<string, string>; ret?: string; ip?: string; deny?: boolean } = {}) {
    const j = o2.jar ?? jar;
    const start = await get(`/_/auth/login${o2.ret !== undefined ? `?return=${encodeURIComponent(o2.ret)}` : ''}`, { jar: j, ip: o2.ip });
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get('location')!);
    authorize.searchParams.set(o2.deny ? 'deny' : 'login', o2.deny ? '1' : login);
    const gh = await fetch(authorize, { redirect: 'manual' });
    expect(gh.status).toBe(302);
    const back = new URL(gh.headers.get('location')!);
    return { res: await get(back.pathname + back.search, { jar: j, ip: o2.ip }), callback: back.pathname + back.search };
  }
  const editAcl = (text: string) => {
    fs.writeFileSync(aclPath + '.new', text, { mode: 0o640 });
    fs.renameSync(aclPath + '.new', aclPath);
  };
  const auditEvents = async () => (await audit.read(undefined, 500)).entries.reverse();
  return {
    deps,
    github,
    clock,
    jar,
    get,
    send,
    signIn,
    editAcl,
    auditEvents,
    logs,
    publicUrl,
    dataDir,
    async close() {
      deps.acl.close();
      await github.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await fsp.rm(dataDir, { recursive: true, force: true });
    },
  };
}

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
      expect((await gw.auditEvents()).find((e) => e.event === 'login refused')).toMatchObject({ actor: { id: 2 }, reason: expect.stringMatching(/^cloud-store-full/) });
      expect((await gw.signIn('skmp', { jar: new Map() })).res.status).toBe(302);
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
    expect(events).toEqual(['login started:ok', 'login succeeded:ok']);
    const text = fs.readdirSync(path.join(gw.dataDir, 'gateway', 'audit')).map((f) => fs.readFileSync(path.join(gw.dataDir, 'gateway', 'audit', f), 'utf8')).join('');
    expect(text).not.toContain(gw.jar.get('hlg_session')!);
    expect(text).not.toMatch(/ghu_/);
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
    expect(events.filter((e) => e.event === 'login refused').every((e) => e.reason?.startsWith('cloud-login-state'))).toBe(true);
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
    expect((await gw.auditEvents()).find((e) => e.event === 'login refused')).toMatchObject({ actor: { id: 3, login: 'stranger' }, reason: expect.stringMatching(/^cloud-acl-denied/) });
  });

  it('an invalid ACL denies every login (cloud-acl-invalid), and an ACL edit takes effect without a restart', async () => {
    gw.editAcl('version: 1\nusers:\n  - github: skmp\n    role: admin\n');
    const { res } = await gw.signIn('skmp', { jar: new Map() });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('Sign-in is paused');
    const refused = (await gw.auditEvents()).find((e) => e.event === 'login refused')!;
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
    expect((await gw.auditEvents()).filter((e) => e.event === 'login refused').pop()?.reason).toMatch(/^cloud-acl-id-mismatch/);
  });

  it('a login bound to another id is refused (cloud-login-rebound) until users rebind', async () => {
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(302);
    // the artist renames on GitHub; somebody else takes the name
    gw.github.renameUser(2, 'artist-old');
    gw.github.addUser({ id: 5, login: 'artist' });
    const taken = await gw.signIn('artist', { jar: new Map() });
    expect(taken.res.status).toBe(403);
    expect(await taken.res.text()).toContain('halugraph-cloud users rebind artist');
    expect((await gw.auditEvents()).filter((e) => e.event === 'login refused').pop()?.reason).toMatch(/^cloud-login-rebound/);
    await (gw.deps.users as ReturnType<typeof createUserStore>).releaseLogin('artist');
    const after = await gw.signIn('artist', { jar: new Map() });
    expect(after.res.status).toBe(302);
    expect(await gw.deps.users.get(5)).toMatchObject({ login: 'artist', seq: 2 });
  });

  it('a users revoke blocks logins until the ACL file changes', async () => {
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(302);
    await requestRevocation(gw.dataDir, { id: 2, login: 'artist', kind: 'revoke' }, gw.clock);
    // pending (the gateway has not applied it yet): blocked
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(403);
    const stops: number[] = [];
    const workspaces = { status: () => ({ status: 'running', since: '' }), stop: async (id: number) => void stops.push(id) } as unknown as GatewayDeps['workspaces'];
    const stop = startRevocation({ ...gw.deps, workspaces, timers: manualTimers() });
    await stop.sweepNow();
    await stop.idle();
    stop();
    expect(stops).toEqual([2]);
    expect(await gw.deps.sessions.list(2)).toEqual([]);
    // applied: blocked against the same ACL file …
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(403);
    // … until the operator changes it
    gw.editAcl(ACL + '  - github: someone-else\n');
    expect((await gw.signIn('artist', { jar: new Map() })).res.status).toBe(302);
  });

  it('rate limits refused logins: 5 per 10 minutes per GitHub id, then 429 without audit', async () => {
    for (let i = 0; i < 5; i++) expect((await gw.signIn('stranger', { jar: new Map(), ip: `198.51.100.${i}` })).res.status).toBe(403);
    const sixth = (await gw.signIn('stranger', { jar: new Map(), ip: '198.51.100.99' })).res;
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await gw.auditEvents()).filter((e) => e.event === 'login refused')).toHaveLength(5);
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
  });

  it('a failed audit write refuses the login and leaves no session behind', async () => {
    const real = gw.deps.audit;
    let fail = false;
    const flaky: AuditLog = { ...real, write: async (e) => (fail && e.event === 'login succeeded' ? Promise.reject(new Error('disk full')) : real.write(e)) };
    gw.deps.audit = flaky;
    fail = true;
    const { res } = await gw.signIn('skmp', { jar: new Map() });
    expect(res.status).toBe(503);
    expect(await gw.deps.sessions.list(1)).toEqual([]);
    gw.deps.audit = real;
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
