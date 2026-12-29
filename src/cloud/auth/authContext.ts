/**
 * What the identity routes share (spec §13.3): the audit line of a request, the login limits, the profiles as the store budget
 * counts them, the password checker with its failure and success limits, and the new session every way of signing in ends with.
 * `routes.ts` makes one context per gateway and gives it to `signupRoutes.ts` and `accountRoutes.ts`, so a sign-up and a password
 * change count against the same limits as a sign-in and share its places in the checker.
 */
import type { IncomingMessage } from 'node:http';
import type { GatewayDeps, RateBucket, RouteContext, SessionRecord, UserProfile } from '../contracts';
import { everyProfile as everyProfileOf } from './allocation';
import type { IdentityAuditEntry } from './audit';
import { cookieAttrs, serializeCookie, sessionCookieName } from './cookies';
import { createPasswordChecker, type PasswordChecker } from './passwords';
import { createFailureLimiter, createSuccessLimiter, takeLevels, type RateLevels } from './rateLimit';
import type { SignupStoreOptions } from './signupStore';

export interface AuthContextOptions {
  /** The password checks (auth: password; default `createPasswordChecker()`: 2 at a time, 32 waiting). */
  passwordChecker?: PasswordChecker;
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

export type AuthContext = ReturnType<typeof createAuthContext>;

export function createAuthContext(deps: GatewayDeps, o: AuthContextOptions = {}) {
  const sessionCookie = sessionCookieName(deps.config);
  const checker = o.passwordChecker ?? createPasswordChecker();
  const failures = createFailureLimiter(deps.clock);
  const successes = createSuccessLimiter(deps.clock);
  const noStore = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
  /** How the accounts file is written (`updateSignup`, `commitSignup`). */
  const signupStore: SignupStoreOptions = { dataDir: deps.config.dataDir };

  const limited = (bucket: RateBucket, key: string): number | null => {
    const r = deps.rate.take(bucket, key);
    return r.ok ? null : r.retryAfterSec;
  };
  /** The `login` bucket at `levels` of the client's networks (rateLimit.ts) → the wait, or null. */
  const loginLimit = (ip: string, levels: RateLevels = 'all'): number | null => {
    const r = takeLevels(deps.rate, 'login', ip, levels);
    return r.ok ? null : r.retryAfterSec;
  };

  async function audit(c: RouteContext, entry: Omit<IdentityAuditEntry, 'ip' | 'requestId'>): Promise<boolean> {
    try {
      await deps.audit.write({ ...entry, ip: c.clientIp, requestId: c.requestId });
      return true;
    } catch (e) {
      deps.log(`auth: audit write failed: ${(e as Error).message}`);
      return false;
    }
  }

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

  const everyProfile = () => everyProfileOf(deps.users);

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

  /** The `Set-Cookie` of a new session. */
  const sessionSetCookie = (cookieValue: string): string =>
    serializeCookie(sessionCookie, cookieValue, cookieAttrs(deps.config, deps.config.sessions.absoluteDays * 24 * 3600));

  return { deps, sessionCookie, limited, loginLimit, audit, signedInUser, toAccount, everyProfile, startSession, sessionSetCookie, checker, failures, successes, noStore, signupStore };
}
