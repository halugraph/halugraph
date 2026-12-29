/**
 * Who may use halugraph AI, with which budget, and whether the broker is on (spec §13.17 Who may use it). Pure.
 *
 * * `aiBudgetFor`: a user's budget per UTC day in micro-USD; 0 = no halugraph AI for this user. `access: everyone`
 *   gives every allowed user cloud.yaml's `daily_usd_per_user` unless their ACL entry's `ai_daily_usd` says otherwise
 *   (0 turns it off for them); `access: acl` only users whose entry has `ai_daily_usd` above 0 or `default`.
 *   `daily_usd_per_user: 0` is off for everyone, whatever the ACL says. A per-user budget above the total is allowed
 *   (the broker's total still caps the day).
 * * `aiNoBudgetCode`: the refusal of a budget of 0 — `off` (for everyone) or `not-allowed` (this user).
 * * `aiState`: the broker's state for a day; the first failing condition wins, in this order: no `ai:`; a default of
 *   0; the `gemini-api-key` credential missing or malformed; the usage store's reason; no price for the model that
 *   day. In every off state the broker's listeners answer 403 `off` (they stay up).
 */
import { priceFor, type AiPrice } from '../shared/halugraphAi';
import type { AclDecision, AiConfig } from './contracts';

/** The user's budget for a day in micro-USD; 0 = no halugraph AI for this user. */
export function aiBudgetFor(ai: AiConfig | null | undefined, decision: AclDecision): number {
  if (!ai || !decision.allowed || ai.dailyBudgetMicroUsd === 0) return 0;
  const own = decision.aiDailyMicroUsd;
  if (own === 'default') return ai.dailyBudgetMicroUsd;
  if (ai.access === 'acl') return own !== undefined && own > 0 ? own : 0;
  return own !== undefined ? own : ai.dailyBudgetMicroUsd; // everyone: absent = the default, 0 = off for this user
}

/** Why a budget is 0, for the refusal code: off for everyone, or this user; null when there is a budget. */
export function aiNoBudgetCode(ai: AiConfig, budget: number): 'off' | 'not-allowed' | null {
  if (budget > 0) return null;
  return ai.dailyBudgetMicroUsd === 0 ? 'off' : 'not-allowed';
}

export type AiState = { on: true; price: AiPrice } | { on: false; reason: string };

/** The broker's state for a day (`YYYY-MM-DD`, UTC); `store` is the usage store's `state()` ('ok' or its reason). */
export function aiState(o: { config: AiConfig | null; unlisted?: boolean; key: 'ok' | 'missing' | 'malformed'; store: 'ok' | string; day: string }): AiState {
  if (o.unlisted) return { on: false, reason: 'the brand does not list site' };
  if (!o.config) return { on: false, reason: 'no ai: in cloud.yaml' };
  if (o.config.dailyBudgetMicroUsd === 0) return { on: false, reason: 'daily_usd_per_user is 0' };
  if (o.key === 'missing') return { on: false, reason: 'no gemini-api-key credential' };
  if (o.key === 'malformed') return { on: false, reason: 'the gemini-api-key credential is malformed' };
  if (o.store !== 'ok') return { on: false, reason: o.store };
  const price = priceFor(o.config.prices, o.config.model, o.day);
  if (!price) return { on: false, reason: `no price for ${o.config.model} on ${o.day}` };
  return { on: true, price };
}
