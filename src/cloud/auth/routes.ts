/**
 * The identity routes of the gateway (spec §13.2, §13.3), a `GatewayModule`:
 *
 *   GET    /_/auth/login[?return=<path>]   a login record (state, PKCE S256, return), the login cookie, 302 to GitHub
 *   GET    /_/auth/callback                 checks, code exchange, /user, ACL, profile, a NEW session, 302 back
 *   POST   /_/api/logout                    ends the session; Clear-Site-Data: "cache", "storage"
 *   GET    /_/api/sessions                  CloudSessionsResponse (the user's sessions, `current` marked)
 *   DELETE /_/api/sessions/:id              ends one of the user's sessions
 *   POST   /_/api/sessions/end-all          "Sign out everywhere"
 *
 * The callback requires the login cookie, an unexpired unused record (single use: it is removed whatever happens
 * next), a constant-time `state` match and no `error` parameter (else `cloud-login-state`). Then it exchanges the
 * code with the verifier, reads `GET /user`, re-reads the ACL (`acl.reload()` — every login attempt) and decides
 * against that fresh load (an invalid ACL denies: `cloud-acl-invalid`), checks a pending `users revoke`, refuses a
 * first login the store budget cannot hold (`cloud-store-full`, spec §13.5), binds the profile (`cloud-login-rebound`), creates a new session, keeps the GitHub token in memory only (≤ 8 h),
 * audits, and redirects to the return path or `/<login>/`.
 *
 * Rate limits: login starts and callbacks per IP (`login`) and overall (`login-global`); refused logins per GitHub
 * id (`login-refused`: past it, a refusal is answered 429 and no longer audited). A failed audit write refuses a
 * login (spec §13.10); ending a session is never refused (the failure is logged).
 *
 * Pages run no script (`plainPageHeaders`); the callback's answers carry `Referrer-Policy: no-referrer`, so the
 * `code` and `state` in its URL never leave in a Referer.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { escapeHtml } from '../../server/html';
import type { CloudSessionInfo, CloudSessionsResponse } from '../../shared/cloudApi';
import type { AclRefusal, GatewayDeps, GatewayModule, GatewayRoute, GithubIdentity, RateBucket, RouteContext, SessionRecord } from '../contracts';
import { plainPageHeaders } from '../gateway/csp';
import { HttpError, sendJson } from '../gateway/respond';
import { clearCookie, cookieAttrs, loginCookieName, readCookie, serializeCookie, sessionCookieName } from './cookies';
import { firstLoginFits } from './allocation';
import { callbackUrl, GithubError } from './github';
import { createLoginRecordStore, LOGIN_TTL_MS, stateMatches } from './loginRecords';
import { revocationBlocksLogin } from './revoke';
import { USER_TOKEN_MAX_MS } from './tokens';

export type LoginRefusal = AclRefusal | 'cloud-login-rebound' | 'cloud-login-state' | 'cloud-rate-limited' | 'cloud-store-full';

const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const CLEAR_SITE_DATA = '"cache", "storage"';

function page(deps: GatewayDeps, res: ServerResponse, status: number, title: string, bodyHtml: string, headers: Record<string, string | string[]> = {}): void {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark light; --bg: #1e1e1e; --fg: #ddd; --strong: #fff; --link: #4daafc; --btn: #3794ff; }
  @media (prefers-color-scheme: light) { :root { --bg: #fafafa; --fg: #333; --strong: #111; --link: #0066b8; --btn: #0066b8; } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 15px/1.5 system-ui, sans-serif; background: var(--bg); color: var(--fg); }
  main { max-width: 34rem; width: 100%; box-sizing: border-box; padding: 2rem 1rem; overflow-wrap: anywhere; }
  h1 { font-size: 1.3rem; margin: 0 0 .5rem; color: var(--strong); }
  a { color: var(--link); }
  a.button { display: inline-block; margin: .75rem 0; padding: .5rem 1rem; border-radius: 6px; background: var(--btn); color: #fff; text-decoration: none; font-weight: 600; }
</style></head>
<body><main><h1>${escapeHtml(title)}</h1>${bodyHtml}</main></body></html>
`;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    ...plainPageHeaders({ publicUrl: deps.config.publicUrl }),
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(Buffer.byteLength(html)),
    ...headers,
  });
  res.end(html);
}

const signInAgain = '<p><a class="button" href="/_/auth/login">Sign in again</a></p>';

/** The page a refused login sees (no ACL contents, no other user's data). */
function refusalHtml(code: LoginRefusal, login: string | null, retryAfterSec?: number, host = 'halugraph'): { status: number; title: string; body: string } {
  const who = login ? `<b>${escapeHtml(login)}</b>` : 'This GitHub account';
  switch (code) {
    case 'cloud-acl-denied':
      return { status: 403, title: 'Not invited yet', body: `<p>${who} is not on the invitation list of this halugraph. Ask the administrator to add it.</p>` };
    case 'cloud-acl-id-mismatch':
      return {
        status: 403,
        title: 'Sign-in refused',
        body: `<p>The invitation for ${who} belongs to another GitHub account. Ask the administrator to check the invitation list.</p>`,
      };
    case 'cloud-acl-invalid':
      return { status: 503, title: 'Sign-in is paused', body: '<p>The administrator’s invitation list has an error, so nobody can sign in right now. Try again later.</p>' };
    case 'cloud-login-rebound':
      return {
        status: 403,
        title: 'Sign-in refused',
        body: `<p>The name ${who} belonged to another GitHub account here. Ask the administrator to run <code>halugraph-cloud users rebind ${login ? escapeHtml(login.toLowerCase()) : '&lt;login&gt;'}</code>.</p>`,
      };
    case 'cloud-login-state':
      return { status: 400, title: 'This sign-in link expired', body: `<p>The sign-in took too long, was already used, or was started in another browser.</p>${signInAgain}` };
    case 'cloud-store-full':
      return { status: 503, title: `${host} is full`, body: `<p>${escapeHtml(host)} has no room for a new workspace right now — the administrator has been told.</p>` };
    case 'cloud-rate-limited':
      return {
        status: 429,
        title: 'Too many sign-in attempts',
        body: `<p>Try again in ${Math.max(1, Math.ceil((retryAfterSec ?? 60) / 60))} minute(s).</p>`,
      };
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

export const authRoutes: GatewayModule = (deps) => {
  const logins = createLoginRecordStore({ dataDir: deps.config.dataDir, clock: deps.clock });
  const loginCookie = loginCookieName(deps.config);
  const sessionCookie = sessionCookieName(deps.config);
  const redirectUri = callbackUrl(deps.config);

  // A session's GitHub token never outlives the session.
  deps.sessions.onEnded((r) => deps.tokens.delete(r.publicId));

  const limited = (bucket: RateBucket, key: string): number | null => {
    const r = deps.rate.take(bucket, key);
    return r.ok ? null : r.retryAfterSec;
  };
  const loginLimit = (ip: string): number | null => limited('login', ip) ?? limited('login-global', '*');

  function refuse(c: RouteContext, code: LoginRefusal, identity: GithubIdentity | null, retryAfterSec?: number, extra: Record<string, string | string[]> = {}): void {
    const r = refusalHtml(code, identity?.login ?? null, retryAfterSec, new URL(deps.config.publicUrl).hostname);
    page(deps, c.res, r.status, r.title, r.body, { ...(retryAfterSec !== undefined ? { 'retry-after': String(retryAfterSec) } : {}), ...extra });
  }

  async function audit(c: RouteContext, entry: Omit<Parameters<GatewayDeps['audit']['write']>[0], 'ip' | 'requestId'>): Promise<boolean> {
    try {
      await deps.audit.write({ ...entry, ip: c.clientIp, requestId: c.requestId });
      return true;
    } catch (e) {
      deps.log(`auth: audit write failed: ${(e as Error).message}`);
      return false;
    }
  }

  const clearLogin = clearCookie(deps.config, loginCookie);

  /** A refused login with a known GitHub identity: rate limited per id, audited. */
  async function refuseIdentity(c: RouteContext, identity: GithubIdentity, code: LoginRefusal, reason: string): Promise<void> {
    const wait = limited('login-refused', String(identity.id));
    if (wait !== null) {
      deps.log(`auth: refused logins of GitHub id ${identity.id} are rate limited`);
      return refuse(c, 'cloud-rate-limited', identity, wait, { 'set-cookie': clearLogin });
    }
    await audit(c, { event: 'login refused', actor: { id: identity.id, login: identity.login }, result: 'refused', reason: `${code}: ${reason}` });
    refuse(c, code, identity, undefined, { 'set-cookie': clearLogin });
  }

  const login: GatewayRoute = {
    method: 'GET',
    path: '/auth/login',
    scope: 'gateway',
    auth: 'none',
    body: 'none',
    async handle(c) {
      const wait = loginLimit(c.clientIp);
      if (wait !== null) return refuse(c, 'cloud-rate-limited', null, wait);
      const rec = await logins.create(c.url.searchParams.get('return') ?? '/');
      if (!(await audit(c, { event: 'login started', actor: null, result: 'ok' }))) {
        return page(deps, c.res, 503, 'Sign-in is unavailable', '<p>halugraph cannot write its audit log right now, so it cannot sign anyone in. Try again later.</p>');
      }
      const location = deps.github.authorizeUrl({ state: rec.state, codeChallenge: rec.codeChallenge, redirectUri });
      c.res.writeHead(302, {
        location,
        'set-cookie': serializeCookie(loginCookie, rec.cookieValue, cookieAttrs(deps.config, Math.floor(LOGIN_TTL_MS / 1000))),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      });
      c.res.end();
    },
  };

  const callback: GatewayRoute = {
    method: 'GET',
    path: '/auth/callback',
    scope: 'gateway',
    auth: 'none',
    body: 'none',
    async handle(c) {
      const wait = loginLimit(c.clientIp);
      if (wait !== null) return refuse(c, 'cloud-rate-limited', null, wait);
      const q = c.url.searchParams;
      const cookie = readCookie(c.req, loginCookie);
      const rec = cookie ? await logins.consume(cookie) : null;
      const stateRefusal = async (why: string) => {
        await audit(c, { event: 'login refused', actor: null, result: 'refused', reason: `cloud-login-state: ${why}` });
        refuse(c, 'cloud-login-state', null, undefined, { 'set-cookie': clearLogin });
      };
      if (!rec) return stateRefusal(cookie ? 'unknown, used or expired login record' : 'no login cookie');
      if (!stateMatches(q.get('state'), rec.stateHash)) return stateRefusal('state does not match');
      const ghError = q.get('error');
      if (ghError !== null) {
        const code = /^[a-z_]{1,64}$/.test(ghError) ? ghError : 'unknown_error';
        await audit(c, { event: 'login refused', actor: null, result: 'refused', reason: `github: ${code}` });
        return page(
          deps,
          c.res,
          403,
          code === 'access_denied' ? 'Sign-in cancelled' : 'GitHub did not sign you in',
          `<p>GitHub answered <code>${escapeHtml(code)}</code>.</p>${signInAgain}`,
          { 'set-cookie': clearLogin },
        );
      }
      const code = q.get('code');
      if (code === null || !/^[A-Za-z0-9_.-]{1,256}$/.test(code)) return stateRefusal('no valid code');

      let identity: GithubIdentity;
      let token: { accessToken: string; expiresInSec: number | null };
      try {
        token = await deps.github.exchangeCode({ code, codeVerifier: rec.codeVerifier, redirectUri });
        identity = await deps.github.user(token.accessToken);
      } catch (e) {
        const msg = e instanceof GithubError ? e.message : 'GitHub could not be reached';
        await audit(c, { event: 'login refused', actor: null, result: 'failed', reason: `github: ${msg}` });
        return page(deps, c.res, 502, 'GitHub did not answer', `<p>${escapeHtml(msg)}.</p>${signInAgain}`, { 'set-cookie': clearLogin });
      }

      const load = await deps.acl.reload();
      const decision = deps.acl.decide(identity, load);
      if (!decision.allowed) {
        const reason = load.ok ? decision.reason : `the ACL is invalid (sha256 ${load.sha256 ?? 'none'}): ${load.error}`;
        return refuseIdentity(c, identity, decision.code, reason);
      }
      if (await revocationBlocksLogin(deps.config.dataDir, identity.id, load.sha256)) {
        return refuseIdentity(c, identity, 'cloud-acl-denied', 'revoked with halugraph-cloud users revoke (until the ACL changes)');
      }
      if (!(await deps.users.get(identity.id)) && !firstLoginFits(deps.config, load.ok ? load.acl : null, await deps.users.list(), decision.limits.quotaBytes)) {
        deps.log(`auth: the store is full; the first login of ${identity.login} (${identity.id}) was refused`);
        return refuseIdentity(c, identity, 'cloud-store-full', `a new ${Math.round(decision.limits.quotaBytes / 1024 ** 3)} GiB volume would exceed store.budget_gb`);
      }
      const bound = await deps.users.upsertOnLogin(identity);
      if (!bound.ok) return refuseIdentity(c, identity, 'cloud-login-rebound', `the login is bound to the GitHub id ${bound.boundTo}`);
      const profile = bound.profile;

      // A browser that held another user's session (a shared computer) leaves it behind.
      if (c.session && c.session.userId !== profile.id) await deps.sessions.end(c.session.publicId, 'logout').catch(() => undefined);
      const { cookieValue, record } = await deps.sessions.create(profile.id, {
        ip: c.clientIp,
        country: header(c.req, 'cf-ipcountry'),
        userAgent: header(c.req, 'user-agent'),
      });
      const ok = await audit(c, {
        event: 'login succeeded',
        actor: { id: profile.id, login: profile.login },
        target: `session ${record.publicId}`,
        result: 'ok',
        reason: `${decision.role}${bound.created ? ', first login' : ''}`,
      });
      if (!ok) {
        await deps.sessions.end(record.publicId, 'logout').catch(() => undefined);
        return page(deps, c.res, 503, 'Sign-in is unavailable', '<p>halugraph cannot write its audit log right now, so it cannot sign anyone in. Try again later.</p>', {
          'set-cookie': clearLogin,
        });
      }
      const lifetime = Math.min((token.expiresInSec ?? USER_TOKEN_MAX_MS / 1000) * 1000, USER_TOKEN_MAX_MS);
      deps.tokens.set(record.publicId, token.accessToken, deps.clock.now() + lifetime);
      const maxAge = deps.config.sessions.absoluteDays * 24 * 3600;
      c.res.writeHead(302, {
        location: rec.returnTo === '/' ? `/${profile.login}/` : rec.returnTo,
        'set-cookie': [serializeCookie(sessionCookie, cookieValue, cookieAttrs(deps.config, maxAge)), clearLogin],
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      });
      c.res.end();
    },
  };

  const endedHeaders = (): Record<string, string> => ({ 'clear-site-data': CLEAR_SITE_DATA, 'set-cookie': clearCookie(deps.config, sessionCookie) });

  async function auditEnd(c: RouteContext, event: string, target: string, reason: string): Promise<void> {
    await audit(c, { event, actor: c.user ? { id: c.user.id, login: c.user.login } : null, target, result: 'ok', reason });
  }

  const info = (r: SessionRecord, current: SessionRecord | null): CloudSessionInfo => {
    const s: CloudSessionInfo = {
      id: r.publicId,
      createdAt: new Date(r.createdAt).toISOString(),
      lastUsedAt: new Date(r.lastUsedAt).toISOString(),
      expiresAt: new Date(r.expiresAt).toISOString(),
      current: current?.publicId === r.publicId,
    };
    if (r.ip !== undefined) s.ip = r.ip;
    if (r.country !== undefined) s.country = r.country;
    if (r.userAgent !== undefined) s.userAgent = r.userAgent;
    return s;
  };

  const requireUser = (c: RouteContext) => {
    if (!c.session || !c.user || c.session.userId !== c.user.id) throw new HttpError(401, 'signed out', 'Sign in again.');
    return { session: c.session, user: c.user };
  };

  const logout: GatewayRoute = {
    method: 'POST',
    path: '/api/logout',
    scope: 'gateway',
    auth: 'none',
    async handle(c) {
      if (c.session) {
        await deps.sessions.end(c.session.publicId, 'logout');
        await auditEnd(c, 'logout', `session ${c.session.publicId}`, 'logout');
      }
      sendJson(c.res, 200, { ok: true }, endedHeaders());
    },
  };

  const listSessions: GatewayRoute = {
    method: 'GET',
    path: '/api/sessions',
    scope: 'gateway',
    auth: 'user',
    body: 'none',
    async handle(c) {
      const { session, user } = requireUser(c);
      const body: CloudSessionsResponse = { sessions: (await deps.sessions.list(user.id)).map((r) => info(r, session)) };
      sendJson(c.res, 200, body);
    },
  };

  const endSession: GatewayRoute = {
    method: 'DELETE',
    path: '/api/sessions/:id',
    scope: 'gateway',
    auth: 'user',
    async handle(c) {
      const { session, user } = requireUser(c);
      const id = c.params.id ?? '';
      const mine = PUBLIC_ID_RE.test(id) ? (await deps.sessions.list(user.id)).find((r) => r.publicId === id) : undefined;
      if (!mine) throw new HttpError(404, 'no such session');
      await deps.sessions.end(id, 'logout');
      await auditEnd(c, 'session ended', `session ${id}`, 'ended by its user');
      const body: CloudSessionsResponse = { sessions: (await deps.sessions.list(user.id)).map((r) => info(r, session)) };
      sendJson(c.res, 200, body, id === session.publicId ? endedHeaders() : {});
    },
  };

  const endAll: GatewayRoute = {
    method: 'POST',
    path: '/api/sessions/end-all',
    scope: 'gateway',
    auth: 'user',
    async handle(c) {
      const { user } = requireUser(c);
      const n = await deps.sessions.endAllFor(user.id, 'end-all');
      await auditEnd(c, 'session ended', `all sessions of ${user.login}`, `end-all: ${n} session(s)`);
      const body: CloudSessionsResponse = { sessions: [] };
      sendJson(c.res, 200, body, endedHeaders());
    },
  };

  return [login, callback, logout, listSessions, endSession, endAll];
};
