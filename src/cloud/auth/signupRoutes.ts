/**
 * The sign-up with a CD-Key (spec §13.3 Sign-up with a CD-Key): `POST /_/auth/signup` `{key, login, password, return?}` → 200
 * `{redirect}` and a session. Called by `routes.ts` only with `auth: password` and `signup:` in cloud.yaml. The core's checks for
 * every mutating request (exact Origin, JSON, Fetch Metadata) come first. Then, in this order:
 *
 * 1. the shape (400); `open: false` (403);
 * 2. the sign-in's `login` limits of the address and its networks (429, not audited, as at the sign-in);
 * 3. the key: its form, then its hash in the accounts file. Anything but an unused key stops here, before the login is looked
 *    at, so a stranger learns nothing about names and never reaches scrypt;
 * 4. the `signup-key` limit of this key (20 an hour); then the address tokens go back: people behind one address do not use
 *    up each other's attempts. When the key's limit is spent they stay taken, so a key never gives unlimited requests;
 * 5. the login's form and reserved names, the password (`src/shared/signupPassword.ts`);
 * 6. the ACL and the accounts read again; the login is free and no look-alike of a taken one;
 * 7. the store has room (`firstLoginFits`);
 * 8. a place in the password checker, shared with the sign-ins, and the hash;
 * 9. `commitSignup`: all of it again under the accounts file's lock, the audit line `account-created`, one rename. That
 *    rename is the commit: before it nothing happened and the key is unused; after it the account exists;
 * 10. the profile and the session. A failure here answers `cloud-signup-signin`: the account exists, the person signs in.
 *
 * Audit (spec §13.10): `account-created`; `signup-refused` with `<code>: …`, the key by batch and number when it is known, the login
 * only after a valid key and only when it has a login's form (it may be a password in the wrong field). Refusals that need no
 * valid key are bounded per network (`loginStartAudit.ts`). Keys, passwords and hashes are never logged.
 *
 * Diagnostic codes (spec Appendix A.5): `SIGNUP_ERROR_CODES` without `cloud-password-wrong`, and `busy`.
 */
import { CD_KEY_FORMAT_TEXT, CD_KEY_INPUT_MAX, normalizeCdKey } from '../../shared/cdKey';
import type { SignUpErrorCode, SignUpField, SignUpResponse } from '../../shared/cloudApi';
import { SIGNUP_LOGIN_TEXT, signupLoginProblem, signupLoginTaken } from '../../shared/signupLogin';
import { SIGNUP_PASSWORD_LONG_TEXT, SIGNUP_PASSWORD_TEXT, signupPasswordProblem } from '../../shared/signupPassword';
import type { AclLoad, GatewayRoute, RouteContext, SignupView } from '../contracts';
import { HttpError, sendError, sendJson } from '../gateway/respond';
import { effectiveLimits, mergeAccounts } from './acl';
import { firstLoginFits } from './allocation';
import type { AuthContext } from './authContext';
import { signedInLocation } from './loginRecords';
import { PASSWORD_MAX_BYTES } from './passwords';
import { refundLevels } from './rateLimit';
import { commitSignup, createAccountsReader, findKey, hashCdKey, keyName, keyState, SignupStoreError, viewOf, type SignupData } from './signupStore';
import { siteBrand } from '../siteBrand';

/** The longest login the route reads (as the sign-in's). */
const LOGIN_MAX_CHARS = 100;
/** `Retry-After` of a busy checker or lock (seconds). */
const BUSY_RETRY_SEC = 2;

export type SignupRefusal = Exclude<SignUpErrorCode, 'cloud-password-wrong'> | 'busy';

const PAUSED = 'Sign-up is paused. Your CD-Key is not used up: try again later.';

/** The answer of each refusal (spec §13.3); `password` may bring its own text. */
export function signupAnswer(code: SignupRefusal, host: string, retryAfterSec = 60): { status: number; error: string; field?: SignUpField } {
  switch (code) {
    case 'cloud-cdkey-format':
      return { status: 400, error: CD_KEY_FORMAT_TEXT, field: 'key' };
    case 'cloud-cdkey-unknown':
      return { status: 403, error: `This CD-Key does not exist on ${host}. Check that you copied all of it and that you are on the right site.`, field: 'key' };
    case 'cloud-cdkey-used':
      return { status: 409, error: 'This CD-Key has already been used. If it was you, sign in.', field: 'key' };
    case 'cloud-cdkey-ended':
      return { status: 403, error: 'This CD-Key is no longer valid. Ask the person who gave it to you.', field: 'key' };
    case 'cloud-login-form':
      return { status: 400, error: SIGNUP_LOGIN_TEXT[code], field: 'login' };
    case 'cloud-login-taken':
      return { status: 409, error: SIGNUP_LOGIN_TEXT[code], field: 'login' };
    case 'cloud-password-weak':
      return { status: 400, error: SIGNUP_PASSWORD_TEXT, field: 'password' };
    case 'cloud-signup-closed':
      return { status: 403, error: 'Sign-up is closed right now.' };
    case 'cloud-rate-limited':
      return { status: 429, error: `Too many attempts. Try again in ${Math.max(1, Math.ceil(retryAfterSec / 60))} minute(s).` };
    case 'cloud-store-full':
      return { status: 503, error: `${host} has no room for a new account right now. Your CD-Key is not used up: try again later.` };
    case 'cloud-acl-invalid':
    case 'cloud-accounts-unavailable':
    case 'cloud-profile-damaged':
      return { status: 503, error: PAUSED };
    case 'cloud-signup-signin':
      return { status: 503, error: 'Your account was created. Sign in with your new login and password.' };
    case 'busy':
      return { status: 503, error: 'Too many people are signing up or in right now. Your CD-Key is not used up: try again in a moment.' };
  }
}

/** Stops a commit from inside it; nothing was changed. */
class Refused extends Error {
  constructor(
    readonly code: SignupRefusal,
    message: string,
  ) {
    super(message);
  }
}
class AuditFailed extends Error {}

type LoadOk = AclLoad & { ok: true };

export function signupRoutes(ctx: AuthContext): GatewayRoute[] {
  const { deps } = ctx;
  const { config } = deps;
  const signup = config.signup;
  if (!signup) return [];
  const host = new URL(config.publicUrl).host;
  const { brand, say } = siteBrand(config);
  const accounts = createAccountsReader(config.dataDir);
  const wantBytes = effectiveLimits(config, signup.limits).quotaBytes;

  function answer(c: RouteContext, code: SignupRefusal, o: { retryAfterSec?: number; error?: string } = {}): void {
    const a = signupAnswer(code, host, o.retryAfterSec);
    const retry: Record<string, string> = o.retryAfterSec !== undefined ? { 'retry-after': String(o.retryAfterSec) } : {};
    sendError(c.res, a.status, o.error ?? a.error, undefined, code, { ...ctx.noStore, ...retry }, a.field);
  }

  /** A refused sign-up: one audit line (never why the answer waits or fails), then the answer. */
  async function refuse(
    c: RouteContext,
    code: SignupRefusal,
    detail: string,
    o: { retryAfterSec?: number; error?: string; login?: string; failed?: boolean } = {},
  ): Promise<void> {
    await ctx.audit(c, {
      event: 'signup-refused',
      actor: null,
      ...(o.login !== undefined ? { target: `login ${o.login}` } : {}),
      result: o.failed ? 'failed' : 'refused',
      reason: `${code}: ${detail}`,
    });
    answer(c, code, o);
  }

  /** Every login that is taken outside the accounts file: acl.yaml's entries and the profiles. */
  async function otherLogins(load: LoadOk, login: string): Promise<string[]> {
    try {
      // throws when a profile that cannot be used may hold this login
      await deps.users.byLogin(login);
      const profiles = await ctx.everyProfile();
      // a damaged profile without a readable login may hold any: no new profile could be bound after the commit
      if (profiles.some((p) => p.login === '')) throw new Refused('cloud-profile-damaged', 'a profile whose login cannot be read may hold this login');
      return [...(load.file ?? load.acl).users.flatMap((u) => (u.login === undefined ? [] : [u.login])), ...profiles.map((p) => p.login)];
    } catch (e) {
      if ((e as Error)?.name !== 'ProfileError') throw e;
      throw new Refused('cloud-profile-damaged', (e as Error).message);
    }
  }

  /** acl.yaml and the accounts, read now; throws `Refused` when either cannot be used. */
  async function freshAcl(): Promise<LoadOk> {
    const load = await deps.acl.reload();
    if (!load.ok) throw new Refused('cloud-acl-invalid', `the ACL is invalid (sha256 ${load.sha256 ?? 'none'})`);
    if (load.accountsProblem !== undefined) throw new Refused('cloud-accounts-unavailable', 'the accounts file cannot be used');
    return load;
  }

  /** Whether one more account fits, with the accounts of `data` and the profiles as they are now. */
  async function fits(load: LoadOk, data: SignupData, login: string): Promise<boolean> {
    const file = load.file ?? load.acl;
    const view: SignupView = { file, ...viewOf(data) };
    return firstLoginFits(config, mergeAccounts(file, view, signup!), await ctx.everyProfile(), wantBytes, view, login);
  }

  const route: GatewayRoute = {
    method: 'POST',
    path: '/auth/signup',
    scope: 'gateway',
    auth: 'none',
    body: 'json',
    async handle(c) {
      // 1. the shape
      const b = c.body;
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'key, login and password are needed', 'Send {"key": …, "login": …, "password": …}.');
      const { key: typedKey, login, password, return: ret } = b as Record<string, unknown>;
      if (typeof typedKey !== 'string' || typeof login !== 'string' || typeof password !== 'string') throw new HttpError(400, 'key, login and password must be strings');
      if (ret !== undefined && typeof ret !== 'string') throw new HttpError(400, 'return must be a path');
      if (typedKey.length > CD_KEY_INPUT_MAX) return answer(c, 'cloud-cdkey-format');
      if (login.length > LOGIN_MAX_CHARS) return answer(c, 'cloud-login-form');
      if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) return answer(c, 'cloud-password-weak', { error: SIGNUP_PASSWORD_LONG_TEXT });
      if (!signup.open) return refuse(c, 'cloud-signup-closed', 'signup.open is false');

      // 2. the address
      const wait = ctx.loginLimit(c.clientIp);
      if (wait !== null) return answer(c, 'cloud-rate-limited', { retryAfterSec: wait });

      // 3. the key
      const key = normalizeCdKey(typedKey);
      if (key === null) return refuse(c, 'cloud-cdkey-format', 'not a complete CD-Key');
      const keySha256 = hashCdKey(key);
      const read = await accounts.read();
      if (!read.ok) {
        deps.log(`auth: a sign-up was refused: ${read.error}`);
        return refuse(c, 'cloud-accounts-unavailable', 'the accounts file cannot be used');
      }
      const found = findKey(read.data, keySha256);
      if (!found) return refuse(c, 'cloud-cdkey-unknown', 'no such CD-Key');
      const name = `CD-Key ${keyName(found.batch.id, found.key.n)}`;
      const state = keyState(found.batch, found.key, deps.clock.now());
      if (state === 'used') return refuse(c, 'cloud-cdkey-used', name);
      if (state !== 'unused') return refuse(c, 'cloud-cdkey-ended', `${name}, ${state}`);

      // 4. a real key
      const keyWait = ctx.limited('signup-key', keySha256);
      if (keyWait !== null) return refuse(c, 'cloud-rate-limited', name, { retryAfterSec: keyWait });
      refundLevels(deps.rate, 'login', c.clientIp, 'all');

      // 5. what was chosen
      const problem = signupLoginProblem(login, { reservedLogins: signup.reservedLogins, reserved: brand.reserved });
      if (problem) return refuse(c, problem.code, name, problem.code === 'cloud-login-form' ? {} : { login });
      const weak = signupPasswordProblem(password, login);
      if (weak !== null) return refuse(c, 'cloud-password-weak', name, { login, error: weak });

      let announced = false;
      let hash: string;
      try {
        // 6. and 7.: the cheap early answers; step 9 decides
        let load = await freshAcl();
        const early = await accounts.read();
        if (!early.ok) throw new Refused('cloud-accounts-unavailable', 'the accounts file cannot be used');
        const taken = [...(await otherLogins(load, login)), ...early.data.accounts.map((a) => a.login), ...early.data.deleted.map((a) => a.login)];
        if (signupLoginTaken(login, taken)) return await refuse(c, 'cloud-login-taken', name, { login });
        const full = () => {
          deps.log(`auth: the store is full; the sign-up of ${login} was refused`);
          return refuse(c, 'cloud-store-full', `${name}: a new ${signup.limits.quotaGb} GiB volume would exceed store.budget_gb`, { login });
        };
        if (!(await fits(load, early.data, login))) return await full();

        // 8. the hash, in a place of the sign-ins' checker
        const admission = ctx.checker.admit();
        if (!admission) return await refuse(c, 'busy', `${name}: the password checker is full`, { login, retryAfterSec: BUSY_RETRY_SEC });
        try {
          hash = await admission.hash(password);
        } finally {
          admission.release();
        }

        // 9. the commit
        const committed = await commitSignup(ctx.signupStore, {
          keySha256,
          login,
          password: hash,
          quotaGb: signup.limits.quotaGb,
          now: deps.clock.now(),
          otherLogins: async () => otherLogins((load = await freshAcl()), login),
          fits: (data) => fits(load, data, login),
          audit: async (k) => {
            if (!(await ctx.audit(c, { event: 'account-created', actor: null, target: `login ${login}`, result: 'ok', reason: `CD-Key ${keyName(k.batch, k.key)}` }))) throw new AuditFailed();
            announced = true;
          },
        });
        if (!committed.ok) {
          if (committed.code === 'cloud-store-full') return await full();
          return await refuse(c, committed.code, name, committed.code === 'cloud-login-taken' ? { login } : {});
        }
      } catch (e) {
        if (e instanceof Refused) {
          deps.log(`auth: the sign-up of ${login} was refused: ${e.message}`);
          return refuse(c, e.code, `${name}: ${e.message}`, { login });
        }
        if (e instanceof AuditFailed)
          return sendError(c.res, 503, PAUSED, say('halugraph cannot write its audit log right now.'), undefined, ctx.noStore);
        if (e instanceof SignupStoreError && e.code === 'busy') return refuse(c, 'busy', `${name}: the accounts file is locked`, { login, retryAfterSec: BUSY_RETRY_SEC });
        // the accounts file could not be written: nothing changed, the key is unused
        deps.log(`auth: the sign-up of ${login} failed: ${(e as Error).message}`);
        return refuse(c, 'cloud-accounts-unavailable', `${name}: the account could not be stored`, { login, failed: announced });
      }

      // 10. the account exists from here on: whatever fails now, the person signs in
      let why: string;
      try {
        const load = await deps.acl.reload();
        const bound = await deps.users.upsertPasswordLogin!(login);
        if (!bound.ok) why = bound.code;
        else {
          const decision = deps.acl.decide({ id: bound.profile.id, login: bound.profile.login }, load);
          // blocked, or given a new password, between the commit and now
          const stale = () => deps.acl.lastValid()?.acl.users.find((u) => u.login?.toLowerCase() === login)?.password !== hash;
          const started = decision.allowed ? await ctx.startSession(c, bound.profile, `${decision.role}, first login, CD-Key`, stale) : null;
          if (started && started !== 'stale') {
            const body: SignUpResponse = { redirect: signedInLocation(ret, bound.profile.login) };
            return sendJson(c.res, 200, body, { ...ctx.noStore, 'set-cookie': ctx.sessionSetCookie(started.cookieValue) });
          }
          why = !decision.allowed ? decision.code : started === 'stale' ? 'the account changed meanwhile' : 'no session could be started';
        }
      } catch (e) {
        why = (e as Error).message;
      }
      deps.log(`auth: ${login} signed up, but was not signed in: ${why}`);
      return refuse(c, 'cloud-signup-signin', name, { login, failed: true });
    },
  };
  return [route];
}
