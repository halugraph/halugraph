/**
 * Store allocation at a first login (spec §13.5): with `store.preallocate: true` the sum of every user's
 * `quota_gb` stays within `store.budget_gb`; with sparse images it may reach `budget_gb × store.overcommit`. A first
 * login that would go past it is refused (`cloud-store-full`). Pure.
 *
 * Every profile counts — a user no longer in the ACL keeps their image (their data stays), so they count with the
 * default quota; a listed user with the quota the ACL gives them. A profile this gateway cannot use counts too (its
 * user keeps an image): by its id and the login it names, when it names one.
 */
import type { Acl, CloudConfig, UserProfile } from '../contracts';
import { decideAcl } from './acl';

const GIB = 1024 ** 3;

export function allocatedBytes(config: Pick<CloudConfig, 'limits'>, acl: Acl | null, profiles: readonly Pick<UserProfile, 'id' | 'login'>[]): number {
  let sum = 0;
  for (const p of profiles) {
    const d = acl ? decideAcl(acl, { id: p.id, login: p.login }, config) : null;
    sum += d && d.allowed ? d.limits.quotaBytes : config.limits.quotaGb * GIB;
  }
  return sum;
}

export function storeBudgetBytes(config: Pick<CloudConfig, 'store'>): number {
  return config.store.budgetGb * GIB * (config.store.preallocate ? 1 : config.store.overcommit);
}

/** Whether a new user with `quotaBytes` still fits the store budget. */
export function firstLoginFits(config: Pick<CloudConfig, 'limits' | 'store'>, acl: Acl | null, profiles: readonly Pick<UserProfile, 'id' | 'login'>[], quotaBytes: number): boolean {
  return allocatedBytes(config, acl, profiles) + quotaBytes <= storeBudgetBytes(config);
}
