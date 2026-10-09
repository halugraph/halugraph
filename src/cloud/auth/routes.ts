/**
 * The identity routes of the gateway (spec §13.2, §13.3), a `GatewayModule`. With `auth: github` (the default):
 *
 *   GET    /_/auth/login[?return=<path>]   a login record (state, PKCE S256, return), the login cookie, 302 to GitHub;
 *                                           already signed in, with no return or return / → 302 /<login>/
 *   GET    /_/auth/callback                 checks, code exchange, /user, ACL, profile, a NEW session, 302 back
 *
 * With `auth: password` (spec §13.3 Password sign-in; the GitHub routes do not exist — 404):
 *
 *   GET    /_/auth/login[?return=<path>]   302 to /_/signin[?return=<validated path>] (the dashboard's sign-in page);
 *                                           already signed in → 302 to the account (the validated return, / → /<login>/)
 *   POST   /_/auth/password                 JSON {login, password, return?} → 200 {redirect} and a NEW session
 *
 * And in both:
 *
 *   POST   /_/api/logout                    ends the session; Clear-Site-Data: "cache", "storage"
 *   GET    /_/api/sessions                  CloudSessionsResponse (the user's sessions, `current` marked)
 *   DELETE /_/api/sessions/:id              ends one of the user's sessions
 *   POST   /_/api/sessions/end-all          "Sign out everywhere"
 *
 * The callback requires the login cookie, an unexpired unused record (single use: it is removed whatever happens
 * next), a constant-time `state` match and no `error` parameter (else `cloud-login-state`). Then it exchanges the
 * code with the verifier, reads `GET /user`, re-reads the ACL (`acl.reload()` — every login attempt) and decides
 * against that fresh load (an invalid ACL denies: `cloud-acl-invalid`), checks a pending `users revoke`, refuses a
 * first login the store budget cannot hold (`cloud-store-full`, spec §13.5; profiles this gateway cannot use count
 * too), binds the profile (`cloud-login-rebound`; a damaged profile this sign-in may concern pauses it:
 * `cloud-profile-damaged`, 503, logged — `users.ts`), creates a new session, keeps the GitHub token in memory only
 * (≤ 8 h), audits, and redirects to the return path or `/<login>/`.
 *
 * Rate limits: login starts and callbacks per network (`login`: per IPv6 /64 or IPv4 address, and per /56, /48 or
 * IPv4 /24 aggregate, `rateLimit.ts`). A callback with a valid login record and `state` takes only its own level
 * (round 5): its start took every level and the record is single use, so neighbours who use up the aggregates
 * never stop a user who got a start through from finishing; a callback that fails the state check takes every
 * level. There is no global bucket (round 4): any bucket strangers share they could
 * drain with their own `state` and junk codes, and every user's GitHub authorization would end in a 429. Pending
 * login records are capped per network (`loginRecords.ts`: a flood evicts its own), and `login-started` lines are
 * aggregated per network above 5 a minute (`loginStartAudit.ts`, wrapped around the gateway's audit log). Refused
 * logins per GitHub id (`login-refused`: past it, a refusal is answered 429 and no longer audited). A failed audit
 * write refuses a login start and a login with 503 (spec §13.10); ending a session (logout, one session, end-all) is
 * never refused — the failure goes to the journal.
 *
 * **Already signed in** (spec §13.3): "Sign in" at a browser whose session's user the ACL admits (`signedInUser`: the
 * decision the core's `resolveWho` makes) goes to that account — with `auth: password` for every return
 * (`signedInLocation`: the validated return, / → /<login>/, exactly where a completed sign-in goes; `/_/signin` does
 * the same in the core), with `auth: github` for no return or return / (the refusal pages' "Sign in again", the
 * landing page's button) → /<login>/; any other return starts the GitHub login, even one the return rule refuses: the
 * one-click re-authorization always names its return. The redirect comes before the rate limit (it starts no login),
 * writes no audit line (nothing is signed in) and carries `no-store`, `no-referrer` and nosniff; without a valid
 * session nobody reaches it. The callback answers the return its login record kept, as kept (validated once, at the
 * start: `safeReturnPath` limits its input, not its output).
 *
 * A login at a browser that still holds a session ends that session: another user's (a session the ACL no longer
 * admits, a sign-in link that names its return, a password form loaded before — audited as `logout`; another person
 * at a signed-in browser signs out first) or the same user's (a re-authorization: the new session replaces it, audited
 * as `session-ended`), so repeated sign-ins never pile up sessions that push the user's other browsers out through
 * the per-user cap.
 *
 * Audit events (spec §13.10): `login-started`, `login-succeeded`, `login-refused` (reason `<code>: …` with a code of
 * `LOGIN_REFUSALS`, or `github: …` when GitHub answered an error or failed), `logout` (also the other user's session
 * a login at a shared browser ends), `session-ended` (reason `logout: ended from the session list`, `logout: replaced
 * by a new sign-in at this browser`, `end-all: N session(s)`, and — through `SessionStore.onEnded` — `expired` and
 * `cap`).
 *
 * Pages run no script (`plainPageHeaders`); the callback's answers carry `Referrer-Policy: no-referrer`, so the
 * `code` and `state` in its URL never leave in a Referer.
 *
 * **Password sign-in** (`POST /_/auth/password`; the core's request checks — exact Origin, JSON only, Fetch Metadata —
 * apply as to every mutating request, so no other site can post it). The body is `{login, password, return?}`:
 * strings, a login of at most 100 characters and a password of at most 1024 bytes (else 400). Then, in order: the
 * `login` rate limits per address and network (429, not audited, like a callback's); a **place in the checker**
 * (`admit()`: 2 checking, 32 waiting; full → 503 `busy` with `Retry-After` at once — before the ACL is read or a
 * failure counted, so a burst is turned away at the door instead of queueing without a bound); the ACL is re-read
 * (single flight: callers during a read share the next one); one failure of the login from the client's network is
 * reserved (`createFailureLimiter`: 10 per login and IPv6 /56 or IPv4 /24, 100 per login in all, per 10 min; keyed
 * by the login as typed, known or not; spent → 429 `cloud-rate-limited`, so one address can lock a login only for
 * its own network); an invalid ACL → 503 `cloud-acl-invalid`; one sign-in of the login is reserved
 * (`createSuccessLimiter`: 20 per login per 10 min; spent → 429 `cloud-rate-limited`, audited without an actor "too many
 * sign-ins for …", before the check — given back when the check fails, so wrong passwords never use it up and the
 * address refund below never makes right-password sign-ins unlimited); the password is checked — against a
 * dummy hash with the ACL's usual parameters when the login is unknown or its entry has no hash, so **every failure
 * is the same 401 "Wrong login or password" (`cloud-password-wrong`) after the same work**, and their audit lines take
 * the same path (no actor, bounded per network by `loginStartAudit.ts`; an unknown login is not named, so a password
 * typed into the login field never reaches the log). A success gives the failure reservation back (it keeps its sign-in,
 * whatever comes next), then: a known password
 * profile is decided first (a standing `users revoke` → 403 `cloud-acl-denied`, the profile untouched), a first
 * sign-in must fit the store budget (`cloud-store-full`), the profile is bound (`users.upsertPasswordLogin`: 2^50 + n;
 * a GitHub profile holding the login → 403 `cloud-login-rebound`, a damaged one → 503 `cloud-profile-damaged`), the
 * ACL decides the profile (with its id: standing revocations), and a NEW session starts as after the callback (the
 * browser's session ends first) → `{redirect}`: the validated `return`, else `/<login>/`; the `login` tokens of the
 * address and its networks go back (a successful sign-in is not a guess: a workshop behind one NAT is limited by its
 * failures only). Refusals of a known user are audited with the actor and rate limited per id like the callback's.
 * Passwords and hashes are never logged or audited.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { escapeHtml } from '../../server/html';
import type { CloudSessionInfo, CloudSessionsResponse, PasswordSignInResponse } from '../../shared/cloudApi';
import type { AclEntry, AclLoad, AclRefusal, GatewayDeps, GatewayModule, GatewayRoute, GithubIdentity, RateBucket, RouteContext, SessionRecord, UserProfile } from '../contracts';
import { plainPageHeaders } from '../gateway/csp';
import { HttpError, sendError, sendJson } from '../gateway/respond';
import { clearCookie, cookieAttrs, loginCookieName, readCookie, serializeCookie, sessionCookieName } from './cookies';
import { firstLoginFits } from './allocation';
import type { IdentityAuditEntry } from './audit';
import { callbackUrl, GithubError } from './github';
import { effectiveLimits, entryLogin } from './acl';
import { createLoginRecordStore, LOGIN_TTL_MS, safeReturnPath, signedInLocation, stateMatches } from './loginRecords';
import { createPasswordChecker, PASSWORD_MAX_BYTES, typicalParams, type PasswordChecker, type PasswordParams } from './passwords';
import { createFailureLimiter, createSuccessLimiter, refundLevels, takeLevels, type FailureReservation, type RateLevels } from './rateLimit';
import { revocationBlocksLogin } from './revoke';
import { USER_TOKEN_MAX_MS } from './tokens';

export type LoginRefusal =
  | AclRefusal
  | 'cloud-login-rebound'
  | 'cloud-login-state'
  | 'cloud-password-wrong'
  | 'cloud-profile-damaged'
  | 'cloud-rate-limited'
  | 'cloud-store-full';

/** Every `LoginRefusal` (spec Appendix A.5; the audit's `login-refused` reasons start with one — auditEvents.test.ts). */
export const LOGIN_REFUSALS = [
  'cloud-acl-invalid',
  'cloud-acl-denied',
  'cloud-acl-id-mismatch',
  'cloud-login-rebound',
  'cloud-login-state',
  'cloud-password-wrong',
  'cloud-profile-damaged',
  'cloud-rate-limited',
  'cloud-store-full',
] as const satisfies readonly LoginRefusal[];
// a LoginRefusal missing from the list does not compile
const allLoginRefusals: [Exclude<LoginRefusal, (typeof LOGIN_REFUSALS)[number]>] extends [never] ? true : never = true;
void allLoginRefusals;

const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** The longest login the password sign-in reads (a login is at most 39 + a suffix; spec §13.3). */
export const PASSWORD_LOGIN_MAX_CHARS = 100;
/** `Retry-After` of a busy password checker (seconds). */
const BUSY_RETRY_SEC = 2;
const WRONG_PASSWORD = 'Wrong login or password';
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
    case 'cloud-profile-damaged':
      return {
        status: 503,
        title: 'Sign-in is paused',
        body: '<p>A user profile on this halugraph needs a repair by the administrator, so this sign-in cannot go ahead right now. Try again later.</p>',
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
    case 'cloud-password-wrong':
      return { status: 401, title: WRONG_PASSWORD, body: `<p>${WRONG_PASSWORD}.</p>${signInAgain}` };
  }
}

/** The JSON refusals of the password sign-in (the dashboard's sign-in screen shows `error` and `hint`). */
function passwordRefusal(code: LoginRefusal, login: string | null, retryAfterSec?: number, host = 'halugraph'): { status: number; error: string; hint?: string } {
  const who = login ?? 'This login';
  switch (code) {
    case 'cloud-password-wrong':
      return { status: 401, error: WRONG_PASSWORD };
    case 'cloud-rate-limited':
      return { status: 429, error: 'Too many sign-in attempts', hint: `Try again in ${Math.max(1, Math.ceil((retryAfterSec ?? 60) / 60))} minute(s).` };
    case 'cloud-acl-invalid':
      return { status: 503, error: 'Sign-in is paused', hint: 'The administrator’s user list has an error, so nobody can sign in right now. Try again later.' };
    case 'cloud-acl-denied':
    case 'cloud-acl-id-mismatch':
      return { status: 403, error: 'Sign-in refused', hint: `${who} may not sign in here right now. Ask the administrator.` };
    case 'cloud-login-rebound':
      return {
        status: 403,
        error: 'Sign-in refused',
        hint: `The name ${who} belongs to a GitHub account here. Ask the administrator to run halugraph-cloud users rebind ${login ?? '<login>'}.`,
      };
    case 'cloud-profile-damaged':
      return { status: 503, error: 'Sign-in is paused', hint: 'A user profile on this halugraph needs a repair by the administrator. Try again later.' };
    case 'cloud-store-full':
      return { status: 503, error: `${host} is full`, hint: `${host} has no room for a new workspace right now — the administrator has been told.` };
    case 'cloud-login-state':
      return { status: 400, error: 'Sign-in failed', hint: 'Reload the page and sign in again.' };
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

export interface AuthRoutesOptions {
  /** The password checks (auth: password; default `createPasswordChecker()`: 2 at a time, 32 waiting). */
  passwordChecker?: PasswordChecker;
}

/** The identity routes, with what tests inject (`authRoutes` is the default). */
export const createAuthRoutes = (o: AuthRoutesOptions = {}): GatewayModule => (deps) => {
  const passwordMode = deps.config.auth === 'password';
  const logins = createLoginRecordStore({ dataDir: deps.config.dataDir, clock: deps.clock });
  const loginCookie = loginCookieName(deps.config);
  const sessionCookie = sessionCookieName(deps.config);
  const redirectUri = callbackUrl(deps.config);

  // A session's GitHub token never outlives the session. Ends no route sees (expiry, the per-user cap) are audited
  // here; the others are audited where they happen, with the request's actor and IP.
  deps.sessions.onEnded((r, why) => {
    deps.tokens.delete(r.publicId);
    if (why === 'expired' || why === 'cap') void auditUnattendedEnd(r, why);
  });

  const limited = (bucket: RateBucket, key: string): number | null => {
    const r = deps.rate.take(bucket, key);
    return r.ok ? null : r.retryAfterSec;
  };
  /** The `login` bucket at `levels` of the client's networks (rateLimit.ts) → the wait, or null. */
  const loginLimit = (ip: string, levels: RateLevels = 'all'): number | null => {
    const r = takeLevels(deps.rate, 'login', ip, levels);
    return r.ok ? null : r.retryAfterSec;
  };

  function refuse(c: RouteContext, code: LoginRefusal, identity: GithubIdentity | null, retryAfterSec?: number, extra: Record<string, string | string[]> = {}): void {
    const r = refusalHtml(code, identity?.login ?? null, retryAfterSec, new URL(deps.config.publicUrl).hostname);
    page(deps, c.res, r.status, r.title, r.body, { ...(retryAfterSec !== undefined ? { 'retry-after': String(retryAfterSec) } : {}), ...extra });
  }

  async function auditUnattendedEnd(r: SessionRecord, why: 'expired' | 'cap'): Promise<void> {
    try {
      const login = (await deps.users.get(r.userId).catch(() => null))?.login ?? '';
      const entry: IdentityAuditEntry = { event: 'session-ended', actor: { id: r.userId, login }, target: `session ${r.publicId}`, result: 'ok', reason: why };
      await deps.audit.write(entry);
    } catch (e) {
      deps.log(`auth: audit write failed: ${(e as Error).message}`);
    }
  }

  async function audit(c: RouteContext, entry: Omit<IdentityAuditEntry, 'ip' | 'requestId'>): Promise<boolean> {
    try {
      await deps.audit.write({ ...entry, ip: c.clientIp, requestId: c.requestId });
      return true;
    } catch (e) {
      deps.log(`auth: audit write failed: ${(e as Error).message}`);
      return false;
    }
  }

  const clearLogin = clearCookie(deps.config, loginCookie);

  /**
   * The account of a browser that is already signed in (spec §13.3): its session's user when the ACL admits them (the
   * decision the core's `resolveWho` makes on every request), else null — no session, or a user no longer allowed,
   * signs in as a signed-out browser does.
   */
  const signedInUser = (c: RouteContext): UserProfile | null => {
    if (!c.session || !c.user || c.session.userId !== c.user.id) return null;
    return deps.acl.decide({ id: c.user.id, login: c.user.login }).allowed ? c.user : null;
  };
  /** "Sign in" at a signed-in browser: 302 to `location` (`signedInLocation`), the headers of the sign-in's redirects. */
  const toAccount = (c: RouteContext, location: string): void => {
    c.res.writeHead(302, { location, 'content-length': '0', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
    c.res.end();
  };

  /** Every profile for the store budget — the ones this gateway cannot use too (their users keep an image). */
  async function everyProfile(): Promise<{ id: number; login: string }[]> {
    const scan = (deps.users as { scan?: () => Promise<{ profiles: UserProfile[]; problems: { id: number; login?: string }[] }> }).scan;
    if (!scan) return deps.users.list();
    const { profiles, problems } = await scan.call(deps.users);
    return [...profiles, ...problems.map((p) => ({ id: p.id, login: p.login ?? '' }))];
  }

  /** A refused login with a known GitHub identity: rate limited per id, audited. */
  async function refuseIdentity(c: RouteContext, identity: GithubIdentity, code: LoginRefusal, reason: string): Promise<void> {
    const wait = limited('login-refused', String(identity.id));
    if (wait !== null) {
      deps.log(`auth: refused logins of GitHub id ${identity.id} are rate limited`);
      return refuse(c, 'cloud-rate-limited', identity, wait, { 'set-cookie': clearLogin });
    }
    await audit(c, { event: 'login-refused', actor: { id: identity.id, login: identity.login }, result: 'refused', reason: `${code}: ${reason}` });
    refuse(c, code, identity, undefined, { 'set-cookie': clearLogin });
  }

  /**
   * The new session of a sign-in (spec §13.3). A browser that held another user's session (a shared computer) leaves
   * it behind; the same user's session is replaced by the new one (a re-authorization never leaves the old one
   * alive). Audited `login-succeeded`; when that write fails the session is ended again → null (the caller answers
   * 503). `stale` (the password sign-in) is asked once the session exists: true → the session is ended again, not
   * audited as a success → 'stale'.
   */
  async function startSession(
    c: RouteContext,
    profile: UserProfile,
    reason: string,
    stale?: () => boolean,
  ): Promise<{ cookieValue: string; record: SessionRecord } | null | 'stale'> {
    if (c.session && c.session.userId !== profile.id) {
      const previous = c.session;
      await deps.sessions.end(previous.publicId, 'logout').catch(() => undefined);
      await audit(c, {
        event: 'logout',
        actor: c.user && c.user.id === previous.userId ? { id: c.user.id, login: c.user.login } : null,
        target: `session ${previous.publicId}`,
        result: 'ok',
        reason: `another account signed in at this browser (${profile.login})`,
      });
    } else if (c.session) {
      const previous = c.session;
      await deps.sessions.end(previous.publicId, 'logout').catch(() => undefined);
      await audit(c, {
        event: 'session-ended',
        actor: { id: profile.id, login: profile.login },
        target: `session ${previous.publicId}`,
        result: 'ok',
        reason: 'logout: replaced by a new sign-in at this browser',
      });
    }
    const { cookieValue, record } = await deps.sessions.create(profile.id, {
      ip: c.clientIp,
      country: header(c.req, 'cf-ipcountry'),
      userAgent: header(c.req, 'user-agent'),
    });
    if (stale?.()) {
      await deps.sessions.end(record.publicId, 'revoked').catch(() => undefined);
      return 'stale';
    }
    const ok = await audit(c, {
      event: 'login-succeeded',
      actor: { id: profile.id, login: profile.login },
      target: `session ${record.publicId}`,
      result: 'ok',
      reason,
    });
    if (!ok) {
      await deps.sessions.end(record.publicId, 'logout').catch(() => undefined);
      return null;
    }
    return { cookieValue, record };
  }

  const login: GatewayRoute = {
    method: 'GET',
    path: '/auth/login',
    scope: 'gateway',
    auth: 'none',
    body: 'none',
    async handle(c) {
      // already signed in: the landing page's "Sign in" (return /) and the refusal pages' "Sign in again" (no return) go
      // to the account — before the rate limit (it starts no login) and without an audit line (nothing is signed in).
      // Any other return starts the GitHub login as below: the dashboard's one-click re-authorization always names its
      // return (even one the return rule turns into / — it would land on /<login>/ after a fresh authorization anyway).
      const raw = c.url.searchParams.get('return');
      const account = signedInUser(c);
      if (account && (raw === null || raw === '' || raw === '/')) return toAccount(c, `/${account.login}/`);
      const wait = loginLimit(c.clientIp);
      if (wait !== null) return refuse(c, 'cloud-rate-limited', null, wait);
      const rec = await logins.create(raw ?? '/', c.clientIp);
      if (!(await audit(c, { event: 'login-started', actor: null, result: 'ok' }))) {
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
      const q = c.url.searchParams;
      const cookie = readCookie(c.req, loginCookie);
      // A callback with a valid login record and state takes only its own token (the /64 or IPv4 address; round 5):
      // single-use records already bound callbacks and their start took every level, so neighbours using up the
      // /24, /56 or /48 never stop a user who got a start through from finishing. One that fails the state check
      // takes the network levels too (without a cookie: every level at once, before anything is read).
      const wait = loginLimit(c.clientIp, cookie ? 'own' : 'all');
      if (wait !== null) return refuse(c, 'cloud-rate-limited', null, wait);
      const rec = cookie ? await logins.consume(cookie) : null;
      const stateRefusal = async (why: string) => {
        const networks = cookie ? loginLimit(c.clientIp, 'networks') : null;
        if (networks !== null) return refuse(c, 'cloud-rate-limited', null, networks, { 'set-cookie': clearLogin });
        await audit(c, { event: 'login-refused', actor: null, result: 'refused', reason: `cloud-login-state: ${why}` });
        refuse(c, 'cloud-login-state', null, undefined, { 'set-cookie': clearLogin });
      };
      if (!rec) return stateRefusal(cookie ? 'unknown, used or expired login record' : 'no login cookie');
      if (!stateMatches(q.get('state'), rec.stateHash)) return stateRefusal('state does not match');
      const ghError = q.get('error');
      if (ghError !== null) {
        const code = /^[a-z_]{1,64}$/.test(ghError) ? ghError : 'unknown_error';
        await audit(c, { event: 'login-refused', actor: null, result: 'refused', reason: `github: ${code}` });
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
      // no global bucket here (round 4): strangers could drain it with their own state and junk codes, and every
      // user's GitHub authorization would end in a 429 — the per-network buckets of `login` bound each network

      let identity: GithubIdentity;
      let token: { accessToken: string; expiresInSec: number | null };
      try {
        token = await deps.github.exchangeCode({ code, codeVerifier: rec.codeVerifier, redirectUri });
        identity = await deps.github.user(token.accessToken);
      } catch (e) {
        const msg = e instanceof GithubError ? e.message : 'GitHub could not be reached';
        await audit(c, { event: 'login-refused', actor: null, result: 'failed', reason: `github: ${msg}` });
        return page(deps, c.res, 502, 'GitHub did not answer', `<p>${escapeHtml(msg)}.</p>${signInAgain}`, { 'set-cookie': clearLogin });
      }

      const load = await deps.acl.reload();
      const decision = deps.acl.decide(identity, load);
      if (!decision.allowed) {
        const reason = load.ok ? decision.reason : `the ACL is invalid (sha256 ${load.sha256 ?? 'none'}): ${load.error}`;
        return refuseIdentity(c, identity, decision.code, reason);
      }
      if (await revocationBlocksLogin(deps.config.dataDir, identity, load)) {
        return refuseIdentity(c, identity, 'cloud-acl-denied', 'revoked with halugraph-cloud users revoke (until their ACL entry changes)');
      }
      let bound: Awaited<ReturnType<typeof deps.users.upsertOnLogin>>;
      try {
        if (!(await deps.users.get(identity.id)) && !firstLoginFits(deps.config, load.ok ? load.acl : null, await everyProfile(), decision.limits.quotaBytes)) {
          deps.log(`auth: the store is full; the first login of ${identity.login} (${identity.id}) was refused`);
          return refuseIdentity(c, identity, 'cloud-store-full', `a new ${Math.round(decision.limits.quotaBytes / 1024 ** 3)} GiB volume would exceed store.budget_gb`);
        }
        bound = await deps.users.upsertOnLogin(identity);
      } catch (e) {
        // a profile that cannot be used (users.ts): this sign-in may concern it — paused, never a guess (round 4)
        if ((e as Error)?.name !== 'ProfileError') throw e;
        deps.log(`auth: sign-in of ${identity.login} (${identity.id}) is paused: ${(e as Error).message}`);
        return refuseIdentity(c, identity, 'cloud-profile-damaged', (e as Error).message);
      }
      if (!bound.ok) return refuseIdentity(c, identity, 'cloud-login-rebound', `the login is bound to the GitHub id ${bound.boundTo}`);
      const profile = bound.profile;

      const started = await startSession(c, profile, `${decision.role}${bound.created ? ', first login' : ''}`);
      if (!started || started === 'stale') {
        return page(deps, c.res, 503, 'Sign-in is unavailable', '<p>halugraph cannot write its audit log right now, so it cannot sign anyone in. Try again later.</p>', {
          'set-cookie': clearLogin,
        });
      }
      const { cookieValue, record } = started;
      const lifetime = Math.min((token.expiresInSec ?? USER_TOKEN_MAX_MS / 1000) * 1000, USER_TOKEN_MAX_MS);
      deps.tokens.set(record.publicId, token.accessToken, deps.clock.now() + lifetime);
      const maxAge = deps.config.sessions.absoluteDays * 24 * 3600;
      c.res.writeHead(302, {
        // the return the start kept, as kept: validated once (safeReturnPath limits its input, not its output — a second
        // pass could refuse a long return whose percent-encoding passes 2048 characters)
        location: rec.returnTo === '/' ? `/${profile.login}/` : rec.returnTo,
        'set-cookie': [serializeCookie(sessionCookie, cookieValue, cookieAttrs(deps.config, maxAge)), clearLogin],
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      });
      c.res.end();
    },
  };

  // ------------------------------------------------------------------ auth: password (spec §13.3 Password sign-in)
  const checker = o.passwordChecker ?? createPasswordChecker();
  const failures = createFailureLimiter(deps.clock);
  const successes = createSuccessLimiter(deps.clock);
  /** The dummy hash's parameters for one ACL load (the ones most of its hashes use). */
  let typical: { sha: string | undefined; params: PasswordParams } | null = null;
  const dummyParams = (load: AclLoad & { ok: true }): PasswordParams => {
    if (!typical || typical.sha !== load.sha256) typical = { sha: load.sha256, params: typicalParams(load.acl.users.map((u) => u.password)) };
    return typical.params;
  };
  const noStore = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };

  function passwordAnswer(c: RouteContext, code: LoginRefusal | 'busy', login: string | null, retryAfterSec?: number): void {
    const retry: Record<string, string> = retryAfterSec !== undefined ? { 'retry-after': String(retryAfterSec) } : {};
    if (code === 'busy') return sendError(c.res, 503, 'Sign-in is busy', 'Too many sign-ins right now; try again in a moment.', 'busy', { ...noStore, ...retry });
    const r = passwordRefusal(code, login, retryAfterSec, new URL(deps.config.publicUrl).hostname);
    sendError(c.res, r.status, r.error, r.hint, code, { ...noStore, ...retry });
  }

  /**
   * A refused sign-in without an actor (a wrong login or password, a locked login, an invalid ACL): one audit line,
   * bounded per network by the gateway's audit (`loginStartAudit.ts`); the same path for every stranger.
   */
  async function auditStranger(c: RouteContext, reason: string): Promise<void> {
    await audit(c, { event: 'login-refused', actor: null, result: 'refused', reason });
  }

  /**
   * A refused sign-in with the right password: rate limited per user (5 per 10 min, like refused GitHub logins) and
   * audited — with the actor when the user has a password profile, else naming the login as the target.
   */
  async function refusePasswordUser(c: RouteContext, who: { id?: number; login: string }, code: LoginRefusal, reason: string): Promise<void> {
    const wait = limited('login-refused', who.id !== undefined ? String(who.id) : `password:${who.login}`);
    if (wait !== null) {
      deps.log(`auth: refused sign-ins of ${who.login} are rate limited`);
      return passwordAnswer(c, 'cloud-rate-limited', who.login, wait);
    }
    await audit(c, {
      event: 'login-refused',
      actor: who.id !== undefined ? { id: who.id, login: who.login } : null,
      ...(who.id === undefined ? { target: `login ${who.login}` } : {}),
      result: 'refused',
      reason: `${code}: ${reason}`,
    });
    passwordAnswer(c, code, who.login);
  }

  const signinPage: GatewayRoute = {
    method: 'GET',
    path: '/auth/login',
    scope: 'gateway',
    auth: 'none',
    body: 'none',
    async handle(c) {
      const raw = c.url.searchParams.get('return');
      // already signed in: to the account, as a completed sign-in redirects (the sign-in page itself does the same)
      const account = signedInUser(c);
      if (account) return toAccount(c, signedInLocation(raw, account.login));
      const ret = safeReturnPath(raw);
      c.res.writeHead(302, {
        location: ret === '/' ? '/_/signin' : `/_/signin?return=${encodeURIComponent(ret)}`,
        'content-length': '0',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      });
      c.res.end();
    },
  };

  const passwordSignIn: GatewayRoute = {
    method: 'POST',
    path: '/auth/password',
    scope: 'gateway',
    auth: 'none',
    body: 'json',
    async handle(c) {
      const b = c.body;
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'login and password are needed', 'Send {"login": …, "password": …}.');
      const { login: typed, password, return: ret } = b as Record<string, unknown>;
      if (typeof typed !== 'string' || typeof password !== 'string') throw new HttpError(400, 'login and password must be strings');
      if (ret !== undefined && typeof ret !== 'string') throw new HttpError(400, 'return must be a path');
      if (typed.length > PASSWORD_LOGIN_MAX_CHARS) throw new HttpError(400, 'the login is too long', `At most ${PASSWORD_LOGIN_MAX_CHARS} characters.`);
      if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) throw new HttpError(400, 'the password is too long', `At most ${PASSWORD_MAX_BYTES} bytes.`);

      // the login rate limits of §13.3, per address and network (like a callback that fails its checks: not audited)
      const wait = loginLimit(c.clientIp);
      if (wait !== null) return passwordAnswer(c, 'cloud-rate-limited', null, wait);

      // a place in the checker before anything else (the ACL read, the failure count): a burst is turned away here at
      // once, instead of queueing without a bound in front of the checker
      const admission = checker.admit();
      if (!admission) {
        const { running, waiting } = checker.stats();
        deps.log(`auth: password checks are busy (${running} running, ${waiting} waiting); a sign-in was answered 503`);
        return passwordAnswer(c, 'busy', null, BUSY_RETRY_SEC);
      }
      let right: boolean;
      let entry: AclEntry | undefined;
      let load: AclLoad;
      let slot: FailureReservation & { ok: true };
      try {
        const key = typed.toLowerCase();
        load = await deps.acl.reload();
        entry = load.ok ? load.acl.users.find((u) => u.login !== undefined && u.login.toLowerCase() === key) : undefined;
        // an unknown login is never named (it may be a password typed into the wrong field)
        const named = entry ? entryLogin(entry).toLowerCase() : 'an unknown login';
        const reserved = failures.reserve(key, c.clientIp);
        if (!reserved.ok) {
          await auditStranger(c, `cloud-rate-limited: too many failed sign-ins for ${named} from ${reserved.scope === 'network' ? 'this network' : 'all networks'}`);
          return passwordAnswer(c, 'cloud-rate-limited', null, reserved.retryAfterSec);
        }
        slot = reserved;
        if (!load.ok) {
          slot.refund();
          deps.log(`auth: a password sign-in was refused: the ACL is invalid (sha256 ${load.sha256 ?? 'none'})`);
          await auditStranger(c, `cloud-acl-invalid: the ACL is invalid (sha256 ${load.sha256 ?? 'none'})`);
          return passwordAnswer(c, 'cloud-acl-invalid', null);
        }
        // successful sign-ins of the login (20 per 10 min): reserved before the check and given back when it fails, so
        // the address refund below never makes right-password sign-ins unlimited (spec §13.3 Limits)
        const signIn = successes.reserve(key);
        if (!signIn.ok) {
          slot.refund();
          await auditStranger(c, `cloud-rate-limited: too many sign-ins for ${named}`);
          return passwordAnswer(c, 'cloud-rate-limited', null, signIn.retryAfterSec);
        }
        try {
          right = await admission.check(entry?.password ?? null, password, dummyParams(load));
        } catch (e) {
          slot.refund();
          signIn.refund();
          throw e;
        }
        if (!right || !entry) {
          signIn.refund();
          await auditStranger(c, `cloud-password-wrong: ${named}`);
          return passwordAnswer(c, 'cloud-password-wrong', null);
        }
      } finally {
        admission.release();
      }
      slot.refund();
      const who = entryLogin(entry).toLowerCase();

      // a known password user is decided before anything changes (a standing revoke leaves the profile untouched)
      const paused = (message: string) => {
        deps.log(`auth: sign-in of ${who} is paused: ${message}`);
        return refusePasswordUser(c, { login: who }, 'cloud-profile-damaged', message);
      };
      let prior: UserProfile | null;
      let profiles: { id: number; login: string }[] = [];
      try {
        prior = await deps.users.byLogin(who);
        if (!prior) profiles = await everyProfile();
      } catch (e) {
        // a profile that cannot be used (users.ts) and may concern this sign-in: paused, never a guess
        if ((e as Error)?.name !== 'ProfileError') throw e;
        return paused((e as Error).message);
      }
      const own = prior && prior.source === 'password' ? prior : null;
      if (own) {
        const d = deps.acl.decide({ id: own.id, login: own.login }, load);
        if (!d.allowed) return refusePasswordUser(c, own, d.code, d.reason);
        if (await revocationBlocksLogin(deps.config.dataDir, own, load))
          return refusePasswordUser(c, own, 'cloud-acl-denied', 'revoked with halugraph-cloud users revoke (until their ACL entry changes)');
      }
      if (!prior) {
        const want = effectiveLimits(deps.config, entry.overrides).quotaBytes;
        if (!firstLoginFits(deps.config, load.acl, profiles, want)) {
          deps.log(`auth: the store is full; the first sign-in of ${who} was refused`);
          return refusePasswordUser(c, { login: who }, 'cloud-store-full', `a new ${Math.round(want / 1024 ** 3)} GiB volume would exceed store.budget_gb`);
        }
      }
      const bind = deps.users.upsertPasswordLogin;
      if (!bind) throw new Error('this user store cannot bind password logins (auth: password)');
      const bound = await bind.call(deps.users, who);
      if (!bound.ok) {
        const message = (bound as { message?: string }).message ?? 'a profile cannot be used';
        if (bound.code === 'cloud-profile-damaged') return paused(message);
        return refusePasswordUser(c, own ?? { login: who }, bound.code, `the login is bound to the GitHub id ${bound.boundTo}`);
      }
      const profile = bound.profile;
      // the profile's own decision (its id: standing revocations; a new profile could not have one before)
      const decision = deps.acl.decide({ id: profile.id, login: profile.login }, load);
      if (!decision.allowed) return refusePasswordUser(c, profile, decision.code, decision.reason);
      if (!prior && (await revocationBlocksLogin(deps.config.dataDir, profile, load)))
        return refusePasswordUser(c, profile, 'cloud-acl-denied', 'revoked with halugraph-cloud users revoke (until their ACL entry changes)');

      // the password may have changed while it was checked: once the session exists, the newest valid ACL must still
      // hold the hash that was checked — a session made with an old password before the load that brought the new
      // one is ended by the revocation sweep, one made after it never lives (revoke.ts)
      const checked = entry.password;
      const stale = () => {
        const latest = deps.acl.lastValid();
        if (!latest) return false;
        return latest.acl.users.find((u) => u.login !== undefined && u.login.toLowerCase() === who)?.password !== checked;
      };
      const started = await startSession(c, profile, `${decision.role}${bound.created ? ', first login' : ''}, password`, stale);
      if (started === 'stale') return refusePasswordUser(c, profile, 'cloud-password-wrong', 'the password changed while it was being checked');
      if (!started) return sendError(c.res, 503, 'Sign-in is unavailable', 'halugraph cannot write its audit log right now, so it cannot sign anyone in. Try again later.', undefined, noStore);
      // a sign-in, not a guess: its address and network tokens go back (a workshop behind one NAT)
      refundLevels(deps.rate, 'login', c.clientIp, 'all');
      const answer: PasswordSignInResponse = { redirect: signedInLocation(ret, profile.login) };
      sendJson(c.res, 200, answer, {
        ...noStore,
        'set-cookie': serializeCookie(sessionCookie, started.cookieValue, cookieAttrs(deps.config, deps.config.sessions.absoluteDays * 24 * 3600)),
      });
    },
  };

  const endedHeaders = (): Record<string, string> => ({ 'clear-site-data': CLEAR_SITE_DATA, 'set-cookie': clearCookie(deps.config, sessionCookie) });

  async function auditEnd(c: RouteContext, event: 'logout' | 'session-ended', target: string, reason: string): Promise<void> {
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
      await auditEnd(c, 'session-ended', `session ${id}`, 'logout: ended from the session list');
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
      await auditEnd(c, 'session-ended', `all sessions of ${user.login}`, `end-all: ${n} session(s)`);
      const body: CloudSessionsResponse = { sessions: [] };
      sendJson(c.res, 200, body, endedHeaders());
    },
  };

  // one way to sign in at a time (spec §13.3): the other kind's routes do not exist (the core's 404)
  return passwordMode ? [signinPage, passwordSignIn, logout, listSessions, endSession, endAll] : [login, callback, logout, listSessions, endSession, endAll];
};

export const authRoutes: GatewayModule = createAuthRoutes();
