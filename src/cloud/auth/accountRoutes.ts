/**
 * The password change of an account made with a CD-Key (spec §13.3 Sign-up with a CD-Key): `POST /_/api/account/password`
 * `{current, next}` → 200 `{ok: true}` and a new session cookie. Called by `routes.ts` only with `auth: password` and
 * `signup:` in cloud.yaml.
 *
 * In order: the shape (400) and the new password's rules (400 `cloud-password-weak`) — both before any hashing; the ACL is
 * read again; the user must still be allowed (403) and their password must be the account's, not acl.yaml's (409
 * `not-available`); the accounts file must be usable (503). The current password is checked with the sign-in's own
 * failure and success limits and places in the checker, so this is no second way to guess one or to keep the checker busy.
 * A wrong one is 403 `cloud-password-wrong`: a 401 would tell the dashboard that it is signed out.
 *
 * The change is made under the lock of the accounts file, and only when the account still holds the hash that was checked (else
 * 409) and is not blocked: only `users passwd` lifts a block. The audit line comes first; without it nothing changes. Then
 * the ACL is read again and a new session replaces this browser's. That session is younger than the load that brought the new
 * hash, so the revocation sweep, which runs at that load, ends all the others (`revoke.ts`).
 *
 * Diagnostic codes (spec Appendix A.5): `cloud-password-wrong`, `cloud-password-weak`, `cloud-rate-limited`,
 * `cloud-acl-invalid`, `cloud-accounts-unavailable`, `cloud-signup-signin`.
 */
import { signupPasswordProblem } from '../../shared/signupPassword';
import type { GatewayRoute, RouteContext, UserProfile } from '../contracts';
import { HttpError, sendJson } from '../gateway/respond';
import type { AuthContext } from './authContext';
import { PASSWORD_MAX_BYTES, type PasswordAdmission } from './passwords';
import { revocationBlocksLogin } from './revoke';
import { findAccount, setPassword, SignupStoreError, updateSignup } from './signupStore';
import { siteBrand } from '../siteBrand';

const BUSY_RETRY_SEC = 5;

/** The body `{current, next}`: two strings and nothing else, `current` at most what the checker takes, or a 400. */
function readBody(body: unknown): { current: string; next: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'current and next are needed', 'Send {"current": …, "next": …}.');
  const { current, next, ...rest } = body as Record<string, unknown>;
  if (typeof current !== 'string' || typeof next !== 'string') throw new HttpError(400, 'current and next must be strings');
  if (Object.keys(rest).length > 0) throw new HttpError(400, 'only current and next are known here');
  if (Buffer.byteLength(current, 'utf8') > PASSWORD_MAX_BYTES) throw new HttpError(400, 'the password is too long', `At most ${PASSWORD_MAX_BYTES} bytes.`);
  return { current, next };
}

export function accountRoutes(ctx: AuthContext): GatewayRoute[] {
  const { deps } = ctx;
  const host = new URL(deps.config.publicUrl).hostname;
  const { say } = siteBrand(deps.config);

  const refuse = (status: number, error: string, code: string, o: { field?: string; retryAfterSec?: number; hint?: string } = {}) =>
    new HttpError(status, error, o.hint, code, { ...ctx.noStore, ...(o.retryAfterSec === undefined ? {} : { 'retry-after': String(o.retryAfterSec) }) }, o.field);
  const rateLimited = (sec: number) => refuse(429, `Too many attempts. Try again in ${Math.max(1, Math.ceil(sec / 60))} minute(s).`, 'cloud-rate-limited', { retryAfterSec: sec });
  const busy = () => refuse(503, say('halugraph is busy'), 'busy', { hint: 'Try again in a moment.', retryAfterSec: BUSY_RETRY_SEC });
  const unavailable = () => refuse(503, 'Your password cannot be changed right now', 'cloud-accounts-unavailable', { hint: say('The list of accounts on this halugraph needs a repair by the administrator. Try again later.') });
  const accessRemoved = () => refuse(403, 'your access was removed', 'access-removed');
  const changedMeanwhile = () => refuse(409, 'Your password was changed meanwhile', 'password-changed', { hint: 'Sign in again with the newest one.' });
  const signInAgain = () => refuse(503, 'Your password was changed. Sign in with your new password.', 'cloud-signup-signin');

  const place = (): PasswordAdmission => {
    const admission = ctx.checker.admit();
    if (!admission) throw busy();
    return admission;
  };
  const audit = (c: RouteContext, user: UserProfile, result: 'ok' | 'refused' | 'failed', reason?: string) =>
    ctx.audit(c, { event: 'account-password-changed', actor: { id: user.id, login: user.login }, target: `login ${user.login}`, result, ...(reason === undefined ? {} : { reason }) });

  /** Check `current` against `stored`, within the sign-in's limits for the login. */
  async function checkCurrent(c: RouteContext, user: UserProfile, stored: string, current: string): Promise<void> {
    const key = user.login.toLowerCase();
    const admission = place();
    try {
      const failure = ctx.failures.reserve(key, c.clientIp);
      if (!failure.ok) throw rateLimited(failure.retryAfterSec);
      const success = ctx.successes.reserve(key);
      if (!success.ok) {
        failure.refund();
        throw rateLimited(success.retryAfterSec);
      }
      let right: boolean;
      try {
        right = await admission.check(stored, current);
      } catch (e) {
        failure.refund();
        success.refund();
        throw e;
      }
      if (right) return failure.refund();
      success.refund();
    } finally {
      admission.release();
    }
    await audit(c, user, 'refused', 'cloud-password-wrong');
    throw refuse(403, 'That is not your current password', 'cloud-password-wrong', { field: 'current' });
  }

  /** Store `hash`, when the account still holds `checked`. */
  async function store(c: RouteContext, user: UserProfile, checked: string, hash: string): Promise<void> {
    let audited = false;
    try {
      await updateSignup(ctx.signupStore, async (draft) => {
        const account = findAccount(draft, user.login);
        if (!account || account.blockedAt !== undefined) throw accessRemoved();
        if (account.password !== checked) throw changedMeanwhile();
        if (!(await audit(c, user, 'ok'))) throw refuse(503, say('halugraph cannot record this action right now — try again later'), 'audit-failed');
        audited = true;
        setPassword(draft, user.login, hash, new Date(deps.clock.now()).toISOString());
      });
    } catch (e) {
      if (audited) await audit(c, user, 'failed', 'the accounts file could not be written');
      if (e instanceof HttpError) throw e;
      deps.log(`auth: the password of ${user.login} could not be changed: ${(e as Error).message}`);
      if (e instanceof SignupStoreError && e.code === 'busy') throw busy();
      if (e instanceof SignupStoreError && e.code === 'damaged') throw unavailable();
      throw e;
    }
  }

  const changePassword: GatewayRoute = {
    method: 'POST',
    path: '/api/account/password',
    scope: 'gateway',
    auth: 'user',
    body: 'json',
    async handle(c) {
      const user = c.user;
      if (!user || !c.session || c.session.userId !== user.id) throw new HttpError(401, 'signed out', 'Sign in again.');
      const { current, next } = readBody(c.body);

      const load = await deps.acl.reload();
      if (!load.ok) throw refuse(503, 'Your password cannot be changed right now', 'cloud-acl-invalid', { hint: 'The administrator’s user list has an error. Try again later.' });
      if (!deps.acl.decide({ id: user.id, login: user.login }, load).allowed || (await revocationBlocksLogin(deps.config.dataDir, user, load))) throw accessRemoved();
      const passwordIn = (l: typeof load) => l.acl.users.find((u) => u.login !== undefined && u.login.toLowerCase() === user.login.toLowerCase());
      const entry = passwordIn(load);
      if (entry?.source !== 'signup' || entry.password === undefined) throw refuse(409, `Your password is set by the person who runs ${host}.`, 'not-available');
      if (load.accountsProblem !== undefined) throw unavailable();
      const weak = signupPasswordProblem(next, user.login); // the sign-up's own rules
      if (weak !== null) throw refuse(400, weak, 'cloud-password-weak', { field: 'next' });

      await checkCurrent(c, user, entry.password, current);
      const hash = await place().hash(next);
      await store(c, user, entry.password, hash);

      // from here on the password is changed: every answer says so
      const after = await deps.acl.reload();
      if (!after.ok) throw signInAgain();
      const stale = () => {
        const latest = deps.acl.lastValid();
        return latest !== null && passwordIn(latest)?.password !== hash;
      };
      const started = await ctx.startSession(c, user, 'user, password changed', stale);
      if (started === 'stale') throw changedMeanwhile();
      if (!started) throw signInAgain();
      sendJson(c.res, 200, { ok: true }, { ...ctx.noStore, 'set-cookie': ctx.sessionSetCookie(started.cookieValue) });
    },
  };
  return [changePassword];
}
