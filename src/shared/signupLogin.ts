/**
 * Which login names a person may choose when they sign up with a CD-Key (spec §13.3 Sign-up with a CD-Key). Stricter than
 * `LOGIN_RE` (what the ACL and existing users may have): a login becomes a web address, `<login>.<publish_domain>`, for good.
 *
 * `signupLoginProblem` decides everything that needs no list of users: the form and the reserved names.
 * `signupLoginTaken` compares with the names that exist, by a skeleton that reads look-alikes the same (`loginSkeleton`).
 * Reserved, taken and look-alike names give one text, so the answer does not say which. Only ASCII is allowed, so a foreign
 * look-alike letter cannot occur.
 *
 * Diagnostic codes (spec Appendix A.5): `cloud-login-form`, `cloud-login-taken`. Pure.
 */
import { RESERVED_PUBLISH_LOGINS } from './cloudNames';
import { artistNameSkeleton, onlyStaffWords } from './featured';

export const SIGNUP_LOGIN_MIN = 3;
export const SIGNUP_LOGIN_MAX = 30;
export const SIGNUP_LOGIN_TEXT = {
  'cloud-login-form': 'Use 3 to 30 lower-case letters, digits and hyphens, with at least one letter.',
  'cloud-login-taken': 'That login name is not available. Try another one.',
} as const;
export type SignupLoginCode = keyof typeof SIGNUP_LOGIN_TEXT;

export interface SignupLoginRules {
  /** cloud.yaml `signup.reserved_logins`. */
  reservedLogins?: readonly string[];
  /** More reserved words (a brand's). */
  reserved?: readonly string[];
}

export interface SignupLoginProblem {
  code: SignupLoginCode;
  text: string;
}

/** Letters, digits and single hyphens inside, at least one letter. */
const FORM_RE = /^(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*$/;

const problem = (code: SignupLoginCode): SignupLoginProblem => ({ code, text: SIGNUP_LOGIN_TEXT[code] });

/** A login as an eye reads it: no hyphens; `i` and `1` as `l`, `0` as `o`, `5` as `s`, `rn` as `m`, `vv` as `w`. */
export function loginSkeleton(login: string): string {
  return login
    .toLowerCase()
    .replace(/-/g, '')
    .replace(/[i1]/g, 'l')
    .replace(/0/g, 'o')
    .replace(/5/g, 's')
    .replace(/rn/g, 'm')
    .replace(/vv/g, 'w');
}

const RESERVED_WHOLE: ReadonlySet<string> = new Set(RESERVED_PUBLISH_LOGINS.map(loginSkeleton));

/** Every run of neighbouring hyphen parts of `login`, as skeletons: `my-club-x` gives my, myclub, myclubx, club, clubx, x. */
function partRuns(login: string): Set<string> {
  const parts = login.split('-');
  const runs = new Set<string>();
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j <= parts.length; j++) runs.add(loginSkeleton(parts.slice(i, j).join('')));
  return runs;
}

/** Why `login` cannot be chosen at sign-up, whoever exists; null when it can. */
export function signupLoginProblem(login: string, rules: SignupLoginRules = {}): SignupLoginProblem | null {
  if (typeof login !== 'string' || login.length < SIGNUP_LOGIN_MIN || login.length > SIGNUP_LOGIN_MAX || !FORM_RE.test(login)) return problem('cloud-login-form');
  const skeleton = loginSkeleton(login);
  if (RESERVED_WHOLE.has(skeleton)) return problem('cloud-login-taken');
  if (skeleton.includes(loginSkeleton('halugraph'))) return problem('cloud-login-taken');
  // the artist names' rule reads i, 1 and 0 as the skeleton does; 5 is read as s here too
  if (onlyStaffWords(artistNameSkeleton(login.replace(/-/g, '').replace(/5/g, 's').replace(/vv/g, 'w')))) return problem('cloud-login-taken');
  const runs = partRuns(login);
  for (const word of ['hlg', ...(rules.reserved ?? []), ...(rules.reservedLogins ?? [])]) {
    const s = loginSkeleton(word);
    if (s !== '' && runs.has(s)) return problem('cloud-login-taken');
  }
  return null;
}

/** `cloud-login-taken` when `login` is, or looks like, one of `taken` (every login of the ACL, the accounts, the deleted ones and the profiles). */
export function signupLoginTaken(login: string, taken: Iterable<string>): SignupLoginProblem | null {
  const skeleton = loginSkeleton(login);
  for (const t of taken) if (loginSkeleton(t) === skeleton) return problem('cloud-login-taken');
  return null;
}
