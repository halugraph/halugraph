/**
 * The check of a signed-in user's current password, for what a session alone may not do: changing the password (`accountRoutes.ts`,
 * spec §13.3) and connecting an assistant (`src/cloud/assistants/routes.ts`, spec §13.19). It uses the sign-in's own failure and success
 * limits and its places in the checker, so it is no second way to guess a password or to keep the checker busy. A wrong one is 403
 * `cloud-password-wrong`: a 401 would tell the page that it is signed out.
 *
 * Diagnostic codes (spec Appendix A.5): `cloud-password-wrong`, `cloud-rate-limited`.
 */
import type { RouteContext, UserProfile } from '../contracts';
import { HttpError } from '../gateway/respond';
import { siteBrand } from '../siteBrand';
import type { AuthContext } from './authContext';
import type { PasswordAdmission } from './passwords';

const BUSY_RETRY_SEC = 5;

export function checkerBusy(ctx: AuthContext): HttpError {
  return new HttpError(503, siteBrand(ctx.deps.config).say('halugraph is busy'), 'Try again in a moment.', 'busy', { ...ctx.noStore, 'retry-after': String(BUSY_RETRY_SEC) });
}

/** A place in the checker, or the 503. */
export function checkerPlace(ctx: AuthContext): PasswordAdmission {
  const admission = ctx.checker.admit();
  if (!admission) throw checkerBusy(ctx);
  return admission;
}

/** Check `current` against the hash `stored`; throws the refusal. `wrong`: writes the caller's audit line for a wrong one. */
export async function checkCurrentPassword(ctx: AuthContext, c: RouteContext, user: Pick<UserProfile, 'login'>, stored: string, current: string, wrong: () => Promise<unknown>): Promise<void> {
  const limited = (sec: number) =>
    new HttpError(429, `Too many attempts. Try again in ${Math.max(1, Math.ceil(sec / 60))} minute(s).`, undefined, 'cloud-rate-limited', { ...ctx.noStore, 'retry-after': String(sec) });
  const key = user.login.toLowerCase();
  const admission = checkerPlace(ctx);
  try {
    const failure = ctx.failures.reserve(key, c.clientIp);
    if (!failure.ok) throw limited(failure.retryAfterSec);
    const success = ctx.successes.reserve(key);
    if (!success.ok) {
      failure.refund();
      throw limited(success.retryAfterSec);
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
  await wrong();
  throw new HttpError(403, 'That is not your current password', undefined, 'cloud-password-wrong', ctx.noStore, 'current');
}
