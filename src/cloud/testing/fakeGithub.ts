/**
 * A fake GitHub for cloud tests (spec §13.11): one local HTTP server that is both the web base (`/login/oauth/…`)
 * and the API base (`/user`, `/app`, …) — set `github.web_url`, `api_url` and `git_url` to its `url`.
 *
 * * `GET /login/oauth/authorize` — a consent page with one button per configured user, or straight to the
 *   callback with `?login=<login>` (unit tests); `?deny=1` answers `error=access_denied`. Checks the client id,
 *   `redirect_uri` (equal to `callbackUrl` when given) and requires PKCE `S256`.
 * * `POST /login/oauth/access_token` — checks client id + secret, the one-time code (10 min), `redirect_uri` and
 *   the PKCE verifier; answers like GitHub (200 with `{error}` on failure). User tokens `ghu_…` expire after
 *   `userTokenTtlSec` (8 h) on the injected clock.
 * * `GET /user`, `GET /user/installations`, `GET /user/installations/<id>/repositories` (paginated; only
 *   installations the user can access; `permissions.push` per user; `default_branch` is `FakeRepo.defaultBranch`,
 *   else `main`).
 * * `GET /app` and `POST /app/installations/<id>/access_tokens` with an RS256 App JWT checked against
 *   `appPublicKeyPem` (iss = app id, at most 10 min, not expired); installation tokens `ghs_…` are limited to the
 *   `repository_ids` asked for (`tokenRepo(token)` tells the git handler which repository a token may use);
 *   `DELETE /installation/token` revokes one; `GET /installation/repositories`.
 * * `GET /repos/<owner>/<repo>` for a user or installation token that can see it.
 * * Anything under `/<owner>/<repo>.git/` goes to `gitHandler` (e.g. `createFakeGitHttp`), settable later.
 * * Controls: `renameUser`, `addUser`, `revokeInstallation`, `setPush`, `expireUserTokens`, `issueUserToken`, and
 *   `requests` (every request, recorded before it is answered).
 *
 * Test-only: never imported by product code.
 */
import { createHash, createPublicKey, randomBytes, verify as verifySignature, type KeyObject } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Clock } from '../contracts';

export interface FakeGithubUser {
  id: number;
  login: string;
  name?: string;
  avatarUrl?: string;
}

export interface FakeRepo {
  id: number;
  name: string;
  private?: boolean;
  defaultBranch?: string;
}

export interface FakeInstallation {
  id: number;
  /** The account the app is installed on (owner of the repositories). */
  account: string;
  repos: FakeRepo[];
  /** Users who can see this installation, and whether they may push to its repositories. */
  users: { id: number; push: boolean }[];
}

export type GitHandler = (req: IncomingMessage, res: ServerResponse) => boolean;

export interface FakeGithubOptions {
  users: FakeGithubUser[];
  clientId: string;
  clientSecret: string;
  appId: number;
  appSlug?: string;
  /** The App's public key (SPKI or PKCS#1 PEM); without it `/app…` answers 401. */
  appPublicKeyPem?: string;
  installations?: FakeInstallation[];
  gitHandler?: GitHandler;
  /** When set, `redirect_uri` must equal it (GitHub's registered callback URL). */
  callbackUrl?: string;
  clock?: Clock;
  userTokenTtlSec?: number;
  /** Host name in `url` (the server always listens on 127.0.0.1), e.g. "github.localhost". */
  host?: string;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body?: string;
}

export interface FakeGithub {
  url: string;
  port: number;
  requests: RecordedRequest[];
  close(): Promise<void>;
  renameUser(id: number, login: string): void;
  addUser(u: FakeGithubUser): void;
  revokeInstallation(id: number): void;
  setPush(installationId: number, userId: number, push: boolean): void;
  /** Expire the user tokens of one user (or everyone). */
  expireUserTokens(userId?: number): void;
  /** A user token without the OAuth dance. */
  issueUserToken(userId: number): string;
  /** "owner/repo" an installation token may use, or null (unknown, revoked, expired). */
  tokenRepo(token: string): string | null;
  installationTokens(): { token: string; installationId: number; repoIds: number[]; permissions: Record<string, string>; revoked: boolean; expiresAt: number }[];
  setGitHandler(h: GitHandler | undefined): void;
}

interface CodeRecord {
  userId: number;
  redirectUri: string;
  codeChallenge: string;
  expiresAt: number;
  used: boolean;
}

const CODE_TTL_MS = 10 * 60 * 1000;
const INSTALLATION_TOKEN_TTL_MS = 60 * 60 * 1000;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rand = (n: number) => randomBytes(n).toString('base64url').replace(/[-_]/g, 'x');

export async function startFakeGithub(o: FakeGithubOptions): Promise<FakeGithub> {
  // A test double: the real clock unless a test injects one.
  const clock: Clock = o.clock ?? { now: () => Date.now() };
  const users = new Map<number, FakeGithubUser>(o.users.map((u) => [u.id, { ...u }]));
  const installations = new Map<number, FakeInstallation & { revoked: boolean }>(
    (o.installations ?? []).map((i) => [i.id, { ...i, repos: i.repos.map((r) => ({ ...r })), users: i.users.map((u) => ({ ...u })), revoked: false }]),
  );
  const codes = new Map<string, CodeRecord>();
  const userTokens = new Map<string, { userId: number; expiresAt: number }>();
  const instTokens = new Map<string, { installationId: number; repoIds: number[]; permissions: Record<string, string>; revoked: boolean; expiresAt: number }>();
  const requests: RecordedRequest[] = [];
  let gitHandler = o.gitHandler;
  let appKey: KeyObject | null = null;
  if (o.appPublicKeyPem) appKey = createPublicKey(o.appPublicKeyPem);
  const ttlMs = (o.userTokenTtlSec ?? 8 * 3600) * 1000;

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)), ...headers });
    res.end(text);
  };
  const html = (res: ServerResponse, status: number, body: string) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Fake GitHub</title>${body}`);
  };
  const notFound = (res: ServerResponse) => json(res, 404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest' });
  const badCredentials = (res: ServerResponse) => json(res, 401, { message: 'Bad credentials', documentation_url: 'https://docs.github.com/rest' });

  function bearer(req: IncomingMessage): string | null {
    const m = /^(?:bearer|token)\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''));
    return m ? m[1] : null;
  }

  function userOf(req: IncomingMessage): FakeGithubUser | null {
    const t = bearer(req);
    const rec = t ? userTokens.get(t) : undefined;
    if (!rec || clock.now() >= rec.expiresAt) return null;
    return users.get(rec.userId) ?? null;
  }

  function installationTokenOf(req: IncomingMessage) {
    const t = bearer(req);
    const rec = t ? instTokens.get(t) : undefined;
    if (!rec || rec.revoked || clock.now() >= rec.expiresAt) return null;
    const inst = installations.get(rec.installationId);
    if (!inst || inst.revoked) return null;
    return { token: t!, rec, inst };
  }

  function jwtOk(req: IncomingMessage): boolean {
    if (!appKey) return false;
    const t = bearer(req);
    if (!t) return false;
    const parts = t.split('.');
    if (parts.length !== 3) return false;
    try {
      const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as { alg?: unknown };
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { iat?: unknown; exp?: unknown; iss?: unknown };
      if (header.alg !== 'RS256') return false;
      if (!verifySignature('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), appKey, Buffer.from(parts[2], 'base64url'))) return false;
      const now = Math.floor(clock.now() / 1000);
      if (typeof claims.iat !== 'number' || typeof claims.exp !== 'number') return false;
      if (String(claims.iss) !== String(o.appId)) return false;
      if (claims.exp <= now || claims.iat > now + 60 || claims.exp - claims.iat > 600) return false;
      return true;
    } catch {
      return false;
    }
  }

  const fullName = (inst: FakeInstallation, r: FakeRepo) => `${inst.account}/${r.name}`;
  function repoJson(inst: FakeInstallation, r: FakeRepo, push?: boolean) {
    const base = {
      id: r.id,
      name: r.name,
      full_name: fullName(inst, r),
      owner: { login: inst.account },
      private: r.private ?? true,
      html_url: `${url}/${fullName(inst, r)}`,
      default_branch: r.defaultBranch ?? 'main',
    };
    return push === undefined ? base : { ...base, permissions: { admin: false, push, pull: true } };
  }

  function page<T>(req: IncomingMessage, all: T[], res: ServerResponse, wrap: (items: T[]) => object) {
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const perPage = Math.max(1, Math.min(100, Number(q.get('per_page') ?? 30) || 30));
    const p = Math.max(1, Number(q.get('page') ?? 1) || 1);
    const items = all.slice((p - 1) * perPage, p * perPage);
    const headers: Record<string, string> = {};
    if (p * perPage < all.length) headers.link = `<${url}${new URL(req.url ?? '/', 'http://x').pathname}?per_page=${perPage}&page=${p + 1}>; rel="next"`;
    json(res, 200, { total_count: all.length, ...wrap(items) }, headers);
  }

  async function readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > 1024 * 1024) throw new Error('body too large');
      chunks.push(c);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  function params(req: IncomingMessage, body: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of new URL(req.url ?? '/', 'http://x').searchParams) out[k] = v;
    if (body === '') return out;
    if (String(req.headers['content-type'] ?? '').includes('application/json')) {
      try {
        const j = JSON.parse(body) as Record<string, unknown>;
        for (const [k, v] of Object.entries(j)) if (typeof v === 'string' || typeof v === 'number') out[k] = String(v);
      } catch {
        // ignored: GitHub answers with an error below
      }
    } else for (const [k, v] of new URLSearchParams(body)) out[k] = v;
    return out;
  }

  function authorize(req: IncomingMessage, res: ServerResponse, q: URLSearchParams): void {
    if (q.get('client_id') !== o.clientId) return html(res, 400, '<h1>The client_id is not valid</h1>');
    const redirectUri = q.get('redirect_uri') ?? '';
    let target: URL;
    try {
      target = new URL(redirectUri);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('scheme');
    } catch {
      return html(res, 400, '<h1>The redirect_uri is not valid</h1>');
    }
    if (o.callbackUrl !== undefined && redirectUri !== o.callbackUrl) return html(res, 400, '<h1>The redirect_uri does not match the registered callback URL</h1>');
    const challenge = q.get('code_challenge') ?? '';
    if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return html(res, 400, '<h1>PKCE with S256 is required</h1>');
    const state = q.get('state');
    const back = (p: Record<string, string>) => {
      for (const [k, v] of Object.entries(p)) target.searchParams.set(k, v);
      if (state !== null) target.searchParams.set('state', state);
      res.writeHead(302, { location: target.href });
      res.end();
    };
    if (q.get('deny') === '1') return back({ error: 'access_denied', error_description: 'The user has denied your application access.' });
    const login = q.get('login');
    if (login === null) {
      const hidden = [...q].map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
      const buttons = [...users.values()]
        .map((u) => `<form method="get" action="/login/oauth/authorize">${hidden}<input type="hidden" name="login" value="${esc(u.login)}"><button type="submit" data-login="${esc(u.login)}">Authorize as ${esc(u.login)}</button></form>`)
        .join('');
      return html(
        res,
        200,
        `<h1>Authorize ${esc(o.appSlug ?? 'halugraph')}</h1>${buttons}<form method="get" action="/login/oauth/authorize">${hidden}<input type="hidden" name="deny" value="1"><button type="submit">Cancel</button></form>`,
      );
    }
    const user = [...users.values()].find((u) => u.login.toLowerCase() === login.toLowerCase());
    if (!user) return html(res, 404, `<h1>No fake user ${esc(login)}</h1>`);
    const code = randomBytes(10).toString('hex');
    codes.set(code, { userId: user.id, redirectUri, codeChallenge: challenge, expiresAt: clock.now() + CODE_TTL_MS, used: false });
    back({ code });
  }

  function accessToken(req: IncomingMessage, res: ServerResponse, p: Record<string, string>): void {
    const answer = (body: Record<string, unknown>) => {
      if (String(req.headers.accept ?? '').includes('application/json')) return json(res, 200, body);
      const text = new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString();
      res.writeHead(200, { 'content-type': 'application/x-www-form-urlencoded' });
      res.end(text);
    };
    const fail = (error: string, description: string) => answer({ error, error_description: description, error_uri: 'https://docs.github.com' });
    if (p.client_id !== o.clientId || p.client_secret !== o.clientSecret) return fail('incorrect_client_credentials', 'The client_id and/or client_secret passed are incorrect.');
    const rec = p.code ? codes.get(p.code) : undefined;
    if (!rec || rec.used || clock.now() >= rec.expiresAt) {
      if (rec) rec.used = true;
      return fail('bad_verification_code', 'The code passed is incorrect or expired.');
    }
    rec.used = true;
    if (p.redirect_uri !== undefined && p.redirect_uri !== rec.redirectUri) return fail('redirect_uri_mismatch', 'The redirect_uri MUST match the registered callback URL for this application.');
    const verifier = p.code_verifier ?? '';
    if (createHash('sha256').update(verifier).digest('base64url') !== rec.codeChallenge) return fail('bad_verification_code', 'The code_verifier does not match the code_challenge.');
    const token = issueUserToken(rec.userId);
    answer({ access_token: token, expires_in: Math.floor(ttlMs / 1000), refresh_token: `ghr_${rand(54)}`, refresh_token_expires_in: 15897600, token_type: 'bearer', scope: '' });
  }

  function issueUserToken(userId: number): string {
    const token = `ghu_${rand(27).slice(0, 36)}`;
    userTokens.set(token, { userId, expiresAt: clock.now() + ttlMs });
    return token;
  }

  function visibleInstallations(user: FakeGithubUser) {
    return [...installations.values()].filter((i) => !i.revoked && i.users.some((u) => u.id === user.id)).sort((a, b) => a.id - b.id);
  }

  async function mintToken(req: IncomingMessage, res: ServerResponse, installationId: number, body: string): Promise<void> {
    const inst = installations.get(installationId);
    if (!inst || inst.revoked) return notFound(res);
    let j: { repository_ids?: unknown; permissions?: unknown } = {};
    if (body !== '') {
      try {
        j = JSON.parse(body) as typeof j;
      } catch {
        return json(res, 400, { message: 'Problems parsing JSON' });
      }
    }
    let repoIds = inst.repos.map((r) => r.id);
    if (j.repository_ids !== undefined) {
      if (!Array.isArray(j.repository_ids) || j.repository_ids.some((id) => !inst.repos.some((r) => r.id === id)))
        return json(res, 422, { message: 'There is at least one repository that does not exist or is not accessible to the parent installation.' });
      repoIds = j.repository_ids as number[];
    }
    const permissions: Record<string, string> = { contents: 'write', metadata: 'read' };
    if (j.permissions !== undefined) {
      if (!j.permissions || typeof j.permissions !== 'object') return json(res, 422, { message: 'Invalid permissions' });
      for (const k of Object.keys(permissions)) delete permissions[k];
      for (const [k, v] of Object.entries(j.permissions as Record<string, unknown>)) {
        if (!['contents', 'metadata'].includes(k) || (v !== 'read' && v !== 'write')) return json(res, 422, { message: `The permissions requested are not granted to this installation: ${k}` });
        permissions[k] = v;
      }
    }
    const token = `ghs_${rand(27).slice(0, 36)}`;
    const expiresAt = clock.now() + INSTALLATION_TOKEN_TTL_MS;
    instTokens.set(token, { installationId, repoIds, permissions, revoked: false, expiresAt });
    json(res, 201, {
      token,
      expires_at: new Date(expiresAt).toISOString(),
      permissions,
      repository_selection: 'selected',
      repositories: inst.repos.filter((r) => repoIds.includes(r.id)).map((r) => repoJson(inst, r)),
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const u = new URL(req.url ?? '/', 'http://x');
    const p = u.pathname;
    const method = req.method ?? 'GET';
    const rec: RecordedRequest = {
      method,
      path: p,
      query: Object.fromEntries(u.searchParams),
      headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v ?? '')])),
    };
    requests.push(rec);
    if (/^\/[^/]+\/[^/]+\.git\//.test(p)) {
      if (gitHandler?.(req, res)) return;
      return notFound(res);
    }
    const body = method === 'GET' || method === 'HEAD' ? '' : await readBody(req);
    if (body !== '') rec.body = body;

    if (method === 'GET' && p === '/login/oauth/authorize') return authorize(req, res, u.searchParams);
    if (method === 'POST' && p === '/login/oauth/access_token') return accessToken(req, res, params(req, body));

    if (method === 'GET' && p === '/user') {
      if (installationTokenOf(req)) return json(res, 403, { message: 'Resource not accessible by integration' });
      const user = userOf(req);
      if (!user) return badCredentials(res);
      return json(res, 200, { login: user.login, id: user.id, node_id: `U_${user.id}`, avatar_url: user.avatarUrl ?? `${url}/avatars/${user.id}`, name: user.name ?? null, type: 'User' });
    }
    if (method === 'GET' && p === '/user/installations') {
      const user = userOf(req);
      if (!user) return badCredentials(res);
      return page(req, visibleInstallations(user), res, (items) => ({
        installations: items.map((i) => ({
          id: i.id,
          app_id: o.appId,
          app_slug: o.appSlug ?? 'halugraph',
          account: { login: i.account },
          target_type: 'User',
          repository_selection: 'selected',
          permissions: { contents: 'write', metadata: 'read' },
        })),
      }));
    }
    let m = /^\/user\/installations\/(\d+)\/repositories$/.exec(p);
    if (method === 'GET' && m) {
      const user = userOf(req);
      if (!user) return badCredentials(res);
      const inst = visibleInstallations(user).find((i) => i.id === Number(m![1]));
      if (!inst) return notFound(res);
      const push = inst.users.find((x) => x.id === user.id)?.push ?? false;
      return page(req, inst.repos, res, (items) => ({ repository_selection: 'selected', repositories: items.map((r) => repoJson(inst, r, push)) }));
    }
    if (method === 'GET' && p === '/app') {
      if (!jwtOk(req)) return json(res, 401, { message: 'A JSON web token could not be decoded' });
      return json(res, 200, { id: o.appId, slug: o.appSlug ?? 'halugraph', name: o.appSlug ?? 'halugraph', owner: { login: 'operator' }, html_url: `${url}/apps/${o.appSlug ?? 'halugraph'}` });
    }
    m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p);
    if (method === 'POST' && m) {
      if (!jwtOk(req)) return json(res, 401, { message: 'A JSON web token could not be decoded' });
      return mintToken(req, res, Number(m[1]), body);
    }
    if (method === 'DELETE' && p === '/installation/token') {
      const t = installationTokenOf(req);
      if (!t) return badCredentials(res);
      t.rec.revoked = true;
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'GET' && p === '/installation/repositories') {
      const t = installationTokenOf(req);
      if (!t) return badCredentials(res);
      return page(req, t.inst.repos.filter((r) => t.rec.repoIds.includes(r.id)), res, (items) => ({ repositories: items.map((r) => repoJson(t.inst, r)) }));
    }
    m = /^\/repos\/([^/]+)\/([^/]+)$/.exec(p);
    if (method === 'GET' && m) {
      const want = `${m[1]}/${m[2]}`.toLowerCase();
      const t = installationTokenOf(req);
      if (t) {
        const r = t.inst.repos.find((x) => t.rec.repoIds.includes(x.id) && fullName(t.inst, x).toLowerCase() === want);
        return r ? json(res, 200, repoJson(t.inst, r)) : notFound(res);
      }
      const user = userOf(req);
      if (!user) return bearer(req) ? badCredentials(res) : notFound(res);
      for (const inst of visibleInstallations(user)) {
        const r = inst.repos.find((x) => fullName(inst, x).toLowerCase() === want);
        if (r) return json(res, 200, repoJson(inst, r, inst.users.find((x) => x.id === user.id)?.push ?? false));
      }
      return notFound(res);
    }
    notFound(res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: Error) => {
      if (!res.headersSent) json(res, 500, { message: e.message });
      else res.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const url = `http://${o.host ?? '127.0.0.1'}:${port}`;

  return {
    url,
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    renameUser(id, login) {
      const u = users.get(id);
      if (!u) throw new Error(`no fake user ${id}`);
      u.login = login;
    },
    addUser(u) {
      users.set(u.id, { ...u });
    },
    revokeInstallation(id) {
      const i = installations.get(id);
      if (!i) throw new Error(`no fake installation ${id}`);
      i.revoked = true;
    },
    setPush(installationId, userId, push) {
      const i = installations.get(installationId);
      const x = i?.users.find((u) => u.id === userId);
      if (!x) throw new Error(`user ${userId} has no access to installation ${installationId}`);
      x.push = push;
    },
    expireUserTokens(userId) {
      for (const [t, r] of userTokens) if (userId === undefined || r.userId === userId) userTokens.set(t, { ...r, expiresAt: clock.now() });
    },
    issueUserToken,
    tokenRepo(token) {
      const r = instTokens.get(token);
      if (!r || r.revoked || clock.now() >= r.expiresAt) return null;
      const inst = installations.get(r.installationId);
      if (!inst || inst.revoked) return null;
      const repo = inst.repos.find((x) => x.id === r.repoIds[0]);
      return repo ? fullName(inst, repo) : null;
    },
    installationTokens: () => [...instTokens].map(([token, r]) => ({ token, ...r, repoIds: [...r.repoIds], permissions: { ...r.permissions } })),
    setGitHandler(h) {
      gitHandler = h;
    },
  };
}
