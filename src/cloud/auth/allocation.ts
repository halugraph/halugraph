/**
 * Store allocation at a first login (spec §13.5): with `store.preallocate: true` the sum of every user's
 * `quota_gb` stays within `store.budget_gb`; with sparse images it may reach `budget_gb × store.overcommit`. A first
 * login that would go past it is refused (`cloud-store-full`). Pure.
 *
 * Every profile counts — a user no longer in the ACL keeps their image (their data stays), so they count with the
 * default quota; a listed user with the quota the ACL gives them. A profile this gateway cannot use counts too (its
 * user keeps an image): by its id and the login it names, when it names one.
 *
 * *(spec §13.3 Sign-up with a CD-Key)* With the accounts file (`signup`), a login that signed up counts its own quota also when it may
 * not sign in — the first row that fits:
 *
 * | login of a password profile | counts |
 * |---|---|
 * | allowed by the merged ACL | its quota |
 * | in the file, retired (`users retire`) and not signed in since | 0 |
 * | in the file, retired, but signed in later (let in through acl.yaml, and removed from it) | a new image: `limits.quota_gb`, or the stored quota when that is more |
 * | in the file, blocked (`users revoke`) | the quota it would have if it were not blocked |
 * | in the file otherwise (deleted, or no `signup:` in cloud.yaml) | the quota stored with it |
 * | any other | `limits.quota_gb` |
 *
 * And every account without a profile (signed up, never signed in) counts its quota once, unless it is blocked or retired: it
 * has a place, but no workspace yet.
 */
import type { Acl, CloudConfig, SignupAccountView, SignupView, UserProfile, UserStore } from '../contracts';
import { decideAcl, mergeAccounts } from './acl';
import { isPasswordUserId } from './passwords';

const GIB = 1024 ** 3;

type AllocationConfig = Pick<CloudConfig, 'limits' | 'signup'>;
type ProfileRow = Pick<UserProfile, 'id' | 'login'> & Partial<Pick<UserProfile, 'lastLoginAt'>>;

/** Every profile as the store budget counts it — the ones this halugraph cannot use too (their users keep an image). */
export async function everyProfile(users: Pick<UserStore, 'list'>): Promise<ProfileRow[]> {
  const scan = (users as { scan?: () => Promise<{ profiles: UserProfile[]; problems: { id: number; login?: string }[] }> }).scan;
  if (!scan) return users.list();
  const { profiles, problems } = await scan.call(users);
  return [...profiles, ...problems.map((p) => ({ id: p.id, login: p.login ?? '' }))];
}

/** The quota of an account as if it were not blocked: acl.yaml's entry without a hash and `signup:` together, else what is stored. */
export function accountQuotaBytes(config: AllocationConfig, view: SignupView, account: SignupAccountView): number {
  const merged = config.signup && view.file ? mergeAccounts({ version: 1, users: view.file.users.filter((e) => e.login?.toLowerCase() === account.login) }, { accounts: [{ ...account, blocked: false }], deleted: [] }, config.signup) : null;
  const entry = merged?.users.find((e) => e.source === 'signup');
  return (entry?.overrides.quotaGb ?? account.quotaGb) * GIB;
}

export function allocatedBytes(config: AllocationConfig, acl: Acl | null, profiles: readonly ProfileRow[], signup: SignupView | null = null): number {
  const accounts = new Map(signup?.accounts.map((a) => [a.login, a]));
  const deleted = new Map(signup?.deleted.map((d) => [d.login, d]));
  let sum = 0;
  for (const p of profiles) {
    const d = acl ? decideAcl(acl, { id: p.id, login: p.login }, config) : null;
    const login = p.login.toLowerCase();
    const account = isPasswordUserId(p.id) ? accounts.get(login) : undefined;
    if (account) accounts.delete(login);
    if (d && d.allowed) {
      sum += d.limits.quotaBytes;
      continue;
    }
    const known = account ?? (isPasswordUserId(p.id) ? deleted.get(login) : undefined);
    if (known?.retired) {
      const newImage = known.retiredAt !== undefined && Date.parse(p.lastLoginAt ?? '') > Date.parse(known.retiredAt);
      if (newImage) sum += Math.max(known.quotaGb, config.limits.quotaGb) * GIB;
      continue;
    }
    if (account?.blocked) sum += accountQuotaBytes(config, signup!, account);
    else sum += (known?.quotaGb ?? config.limits.quotaGb) * GIB;
  }
  for (const a of accounts.values()) if (!a.blocked && !a.retired) sum += accountQuotaBytes(config, signup!, a);
  return sum;
}

export function storeBudgetBytes(config: Pick<CloudConfig, 'store'>): number {
  return config.store.budgetGb * GIB * (config.store.preallocate ? 1 : config.store.overcommit);
}

/**
 * Whether a new user with `quotaBytes` still fits the store budget. *(spec §13.3 Sign-up with a CD-Key)* `login`: the account that
 * signs in for the first time; its own row (an account without a profile) is left out, so it is not counted twice.
 */
export function firstLoginFits(
  config: AllocationConfig & Pick<CloudConfig, 'store'>,
  acl: Acl | null,
  profiles: readonly ProfileRow[],
  quotaBytes: number,
  signup: SignupView | null = null,
  login?: string,
): boolean {
  const others = signup && login !== undefined ? { ...signup, accounts: signup.accounts.filter((a) => a.login !== login.toLowerCase()) } : signup;
  return allocatedBytes(config, acl, profiles, others) + quotaBytes <= storeBudgetBytes(config);
}
