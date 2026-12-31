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
 *   0; the `gemini-api-key` credential missing or malformed; the usage store's reason; no price that day for any
 *   listed model. In every off state the broker's listeners answer 403 `off` (they stay up).
 * * `aiModelsOf`: the configured models, the default first. `aiOffered`: those with a price that day; the others are not
 *   offered. `aiDefaultModel`: what every place shows and starts when nobody chose.
 * * `aiLocalFor`: the local model for a user (spec §13.17 The local model). None of the functions above knows it: it has no
 *   price and is never the default.
 */
import { minReserveMicroUsd, priceFor, type AiPrice, type AiThinking } from '../shared/halugraphAi';
import type { AclDecision, AiConfig, AiLocalConfig, AiModelConfig } from './contracts';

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

/**
 * The local model, when this user may use it: everyone with halugraph AI, a budget above 0 (`aiBudgetFor`). The budget only says who; the
 * local model never spends it, so one that is used up changes nothing here. The gateway and the broker ask the same function.
 */
export function aiLocalFor(ai: AiConfig | null | undefined, budgetMicroUsd: number): AiLocalConfig | null {
  return ai?.local && budgetMicroUsd > 0 ? ai.local : null;
}

/** The configured models in their order. */
export function aiModelsOf(ai: AiConfig): AiModelConfig[] {
  return ai.models ?? [{ model: ai.model, thinking: ai.thinking }];
}

/** A model users can choose on a day, and its price then. */
export interface AiOffered {
  config: AiModelConfig;
  price: AiPrice;
}

/** The configured models that have a price on `day` (`YYYY-MM-DD`), in their order. */
export function aiOffered(ai: AiConfig, day: string): AiOffered[] {
  return aiModelsOf(ai).flatMap((config) => {
    const price = priceFor(ai.prices, config.model, day);
    return price ? [{ config, price }] : [];
  });
}

/** The default model of a day: the first one offered, or the first configured one when none is. */
export function aiDefaultModel(ai: AiConfig, day: string): string {
  return aiOffered(ai, day)[0]?.config.model ?? ai.model;
}

/** `offered` is never empty. */
export type AiState = { on: true; offered: AiOffered[] } | { on: false; reason: string };

/** The broker's state for a day (`YYYY-MM-DD`, UTC); `store` is the usage store's `state()` ('ok' or its reason). */
export function aiState(o: { config: AiConfig | null; unlisted?: boolean; key: 'ok' | 'missing' | 'malformed'; store: 'ok' | string; day: string }): AiState {
  if (o.unlisted) return { on: false, reason: 'the brand does not list site' };
  if (!o.config) return { on: false, reason: 'no ai: in cloud.yaml' };
  if (o.config.dailyBudgetMicroUsd === 0) return { on: false, reason: 'daily_usd_per_user is 0' };
  if (o.key === 'missing') return { on: false, reason: 'no gemini-api-key credential' };
  if (o.key === 'malformed') return { on: false, reason: 'the gemini-api-key credential is malformed' };
  if (o.store !== 'ok') return { on: false, reason: o.store };
  const offered = aiOffered(o.config, o.day);
  if (offered.length === 0) {
    const names = aiModelsOf(o.config).map((m) => m.model);
    return { on: false, reason: `no price for ${names.length > 1 ? 'any of ' : ''}${names.join(', ')} on ${o.day}` };
  }
  return { on: true, offered };
}

/** The smallest reservation of any of the models: a budget is used up when not even this fits (spec §13.17 One request, step 10). */
export function aiMinReserve(offered: readonly AiOffered[], maxOutputTokens: number): number {
  return Math.min(...offered.map((o) => minReserveMicroUsd(o.price, maxOutputTokens)));
}

/**
 * The thinking levels Google documents per model (read 2026-12-30). Only for doctor's warnings: a level Google adds later needs no
 * release, and a model not listed here is not checked.
 */
export const AI_KNOWN_LEVELS: Readonly<Record<string, readonly AiThinking[]>> = {
  'gemini-helium': ['minimal', 'low', 'medium', 'high', 'xhigh'],
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-3.8-flash': ['low', 'medium', 'high'],
};
