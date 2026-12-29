/**
 * The bounds of what an ACL entry (`auth/acl.ts`, spec §13.3) and cloud.yaml's `signup:` (`config.ts`, spec §13.9) may give a
 * user: one place, so both files take the same values. Pure.
 */
import type { LimitsOverride } from './contracts';

/**
 * The smallest overrides the ACL accepts: what wsd's `ensure_workspace` check accepts (wsd/protocol.ts — cpus ≥ 0.1,
 * memory ≥ 64 MiB, pids ≥ 64, projects ≥ 1; quota a whole GiB), so a valid ACL never names a workspace that cannot
 * start (`acl.test.ts` checks the minimums against wsd's parser).
 */
export const ACL_LIMIT_MIN: Readonly<Record<keyof LimitsOverride, number>> = {
  quotaGb: 1,
  cpus: 0.1,
  memoryGb: 64 / 1024,
  pids: 64,
  maxProjects: 1,
  maxRunningProjects: 1,
  netDownMbit: 1,
  netUpMbit: 1,
};

/** The bound of a network cap when `limits_max` names none (wsd's own, `MAX_NET_MBIT` of wsd/shaping.ts). */
export const NET_MBIT_BOUND = 10_000;

export interface LimitSpec {
  yaml: string;
  key: keyof LimitsOverride;
  integer: boolean;
}

/** The overridable limits, as the files name them. */
export const ACL_LIMITS: readonly LimitSpec[] = [
  { yaml: 'quota_gb', key: 'quotaGb', integer: true },
  { yaml: 'cpus', key: 'cpus', integer: false },
  { yaml: 'memory_gb', key: 'memoryGb', integer: false },
  { yaml: 'pids', key: 'pids', integer: true },
  { yaml: 'max_projects', key: 'maxProjects', integer: true },
  { yaml: 'max_running_projects', key: 'maxRunningProjects', integer: true },
  { yaml: 'net_down_mbit', key: 'netDownMbit', integer: true },
  { yaml: 'net_up_mbit', key: 'netUpMbit', integer: true },
];

/** *(halugraph AI, spec §13.17)* The largest `ai_daily_usd` (US dollars a day; cents at most). */
export const ACL_AI_DAILY_USD_MAX = 1000;

/** Why `value` is not an `ai_daily_usd`, or null: a number from 0 to 1000 with at most 2 decimals, or `default`. Never quotes a text. */
export function aiDailyUsdProblem(value: unknown): string | null {
  if (value === 'default') return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return `ai_daily_usd must be a number of US dollars a day (0 to ${ACL_AI_DAILY_USD_MAX}, at most 2 decimals) or default`;
  if (value < 0 || value > ACL_AI_DAILY_USD_MAX) return `ai_daily_usd must be between 0 and ${ACL_AI_DAILY_USD_MAX} (US dollars a day); it is ${value}`;
  if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) return `ai_daily_usd must have at most 2 decimals (cents); it is ${value}`;
  return null;
}
