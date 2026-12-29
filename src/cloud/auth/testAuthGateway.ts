/**
 * Test-only: a stand-in for the gateway core around `authRoutes` (routing, session lookup, JSON bodies, errors — the
 * real one is gateway/server.ts), with a fake clock, a real ACL file, user / session stores and an audit log in a
 * temp folder. `auth: 'github'` (the default) also starts the fake GitHub and drives the whole browser dance
 * (`signIn`); `auth: 'password'` has no GitHub at all (`deps.github` throws) and signs in with `passwordSignIn`.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../server/testSpawn';
import type { CloudConfig, GatewayDeps, GatewayModule, GatewayRoute, GithubUserApi, RouteContext } from '../contracts';
import { HttpError, readJsonBody, sendError, sendHttpError } from '../gateway/respond';
import { startFakeGithub, type FakeGithub } from '../testing/fakeGithub';
import { createAclSource } from './acl';
import { createAccountsReader } from './signupStore';
import { createAuditLog } from './audit';
import { readCookie, sessionCookieName } from './cookies';
import { createGithubUserApi } from './github';
import { createRateLimiter } from './rateLimit';
import { authRoutes } from './routes';
import { createSessionStore } from './sessions';
import { testConfig } from './testConfig';
import { manualTimers } from './testTimers';
import { createTokenVault } from './tokens';
import { createUserStore } from './users';

export const TEST_AUDIT_KEY = new Uint8Array(32).fill(9);

/** A GitHub that is not there (auth: password): every call fails loudly. */
export function noGithub(): GithubUserApi {
  const no = (): never => {
    throw new Error('GitHub is not used with auth: password');
  };
  return { authorizeUrl: no, exchangeCode: no, user: no, pushableRepos: no } as unknown as GithubUserApi;
}

export interface AuthGatewayOptions {
  aclText: string;
  /** The fake GitHub's accounts (auth: github). */
  users?: { id: number; login: string }[];
  config?: Partial<CloudConfig>;
  /** The route module (default `authRoutes`; `createAuthRoutes({…})` to inject a password checker). */
  routes?: GatewayModule;
}

export async function startAuthGateway(o: AuthGatewayOptions) {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg auth routes-'));
  const timers = manualTimers();
  const clock = timers.clock;
  const aclPath = path.join(dataDir, 'acl.yaml');
  fs.writeFileSync(aclPath, o.aclText, { mode: 0o640 });
  const passwordMode = o.config?.auth === 'password';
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
  const github: FakeGithub | null = passwordMode
    ? null
    : await startFakeGithub({
        users: o.users ?? [],
        clientId: 'Iv23test',
        clientSecret: 'secret',
        appId: 4242,
        callbackUrl: `${publicUrl}/_/auth/callback`,
        clock,
      });
  const ghUrls = github ? { apiUrl: github.url, webUrl: github.url, gitUrl: github.url } : {};
  const config = testConfig({ publicUrl, dataDir, aclPath, ...o.config, github: { ...testConfig().github, ...ghUrls, ...o.config?.github } });
  const audit = createAuditLog({ dataDir, key: TEST_AUDIT_KEY, clock });
  const logs: string[] = [];
  deps = {
    config,
    secrets: passwordMode ? { sessionKey: TEST_AUDIT_KEY } : { githubClientSecret: 'secret', sessionKey: TEST_AUDIT_KEY },
    clock,
    acl: createAclSource({ path: aclPath, config, clock, log: (l) => logs.push(l), timers, accounts: createAccountsReader(dataDir) }),
    users: createUserStore({ dataDir, clock }),
    sessions: createSessionStore({ dataDir, clock, config }),
    tokens: createTokenVault(clock),
    github: passwordMode ? noGithub() : createGithubUserApi({ config, secrets: { githubClientSecret: 'secret' } }),
    audit,
    rate: createRateLimiter(clock),
    wsd: {} as GatewayDeps['wsd'],
    workspaces: {} as GatewayDeps['workspaces'],
    operations: {} as GatewayDeps['operations'],
    log: (l) => logs.push(l),
  };
  routes = (o.routes ?? authRoutes)(deps);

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
  async function send(method: string, p: string, o2: { jar?: Map<string, string>; body?: unknown; ip?: string; rawBody?: string } = {}) {
    const j = o2.jar ?? jar;
    const r = await fetch(new URL(p, publicUrl), {
      method,
      redirect: 'manual',
      headers: {
        cookie: cookieHeader(j),
        'content-type': 'application/json',
        origin: publicUrl,
        'x-halugraph-client-ip': o2.ip ?? '203.0.113.1',
        'user-agent': 'TestBrowser/1.0',
      },
      body: o2.rawBody ?? JSON.stringify(o2.body ?? {}),
    });
    keep(r, j);
    return r;
  }
  /** The whole browser dance; returns the callback's answer (auth: github). */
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
  /** `POST /_/auth/password` (auth: password) → the answer and its JSON. */
  async function passwordSignIn(login: unknown, password: unknown, o2: { jar?: Map<string, string>; ret?: unknown; ip?: string } = {}) {
    const body: Record<string, unknown> = { login, password };
    if (o2.ret !== undefined) body.return = o2.ret;
    const res = await send('POST', '/_/auth/password', { jar: o2.jar, body, ip: o2.ip });
    const json = (await res.json()) as { redirect?: string; error?: string; hint?: string; code?: string };
    return { res, json };
  }
  const editAcl = (text: string) => {
    fs.writeFileSync(aclPath + '.new', text, { mode: 0o640 });
    fs.renameSync(aclPath + '.new', aclPath);
  };
  const auditEvents = async () => (await audit.read(undefined, 500)).entries.reverse();
  return {
    deps,
    github: github as FakeGithub,
    clock,
    jar,
    get,
    send,
    signIn,
    passwordSignIn,
    editAcl,
    auditEvents,
    logs,
    publicUrl,
    dataDir,
    audit,
    async close() {
      deps.acl.close();
      await github?.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      // audit lines still being written (a session that ended by expiry in the test's last moment) would race the
      // removal (ENOTEMPTY): wait for them (bounded), then remove with the repo's retrying removeTree
      for (let i = 0; i < 100 && audit.pending() > 0; i++) await new Promise((r) => setTimeout(r, 10));
      await removeTree(dataDir);
    },
  };
}

export type AuthGateway = Awaited<ReturnType<typeof startAuthGateway>>;
