/**
 * Who may use halugraph AI, with which budget, and whether the broker is on (spec §13.17 Who may use it).
 */
import type { CloudLimits } from '../shared/cloudApi';
import type { AiPrice } from '../shared/halugraphAi';
import { aiBudgetFor, aiNoBudgetCode, aiState } from './aiAccess';
import type { AclDecision, AiConfig } from './contracts';

const LIMITS: CloudLimits = { quotaBytes: 1, cpus: 1, memoryBytes: 1, pids: 1, maxProjects: 1, maxRunningProjects: 1, maxAttachmentBytes: 1 };
const P2026: AiPrice = { model: 'gemini-3.8-flash', from: '2026-09-02', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 };
const P2027: AiPrice = { model: 'gemini-3.8-flash', from: '2027-01-01', inputPico: 1_500_000, outputPico: 7_500_000, cachedInputPico: 150_000, audioInputPico: 1_500_000 };
const OTHER: AiPrice = { ...P2026, model: 'gemini-4-flash', from: '2026-01-01' };

function config(over: Partial<AiConfig> = {}): AiConfig {
  return {
    access: 'everyone',
    dailyBudgetMicroUsd: 5_000_000,
    totalBudgetMicroUsd: 15_000_000,
    model: 'gemini-3.8-flash',
    thinking: 'medium',
    upstreamIp: 'ipv6',
    prices: [P2026, P2027],
    maxOutputTokens: 32_000,
    contextTokens: 1_048_576,
    maxRequestBytes: 50 * 2 ** 20,
    concurrencyPerUser: 4,
    concurrencyTotal: 12,
    ...over,
  };
}
const allowed = (aiDailyMicroUsd?: number | 'default'): AclDecision => ({ allowed: true, role: 'user', limits: LIMITS, ...(aiDailyMicroUsd !== undefined ? { aiDailyMicroUsd } : {}) });
const denied: AclDecision = { allowed: false, code: 'cloud-acl-denied', reason: 'not in the ACL' };

describe('aiBudgetFor (spec §13.17 Who may use it): the full matrix', () => {
  it('no ai: config, a denied user, or a default of 0 → 0 whatever the entry says', () => {
    for (const own of [undefined, 0, 7_500_000, 'default'] as const) {
      expect(aiBudgetFor(null, allowed(own))).toBe(0);
      expect(aiBudgetFor(undefined, allowed(own))).toBe(0);
      expect(aiBudgetFor(config({ dailyBudgetMicroUsd: 0 }), allowed(own))).toBe(0);
      expect(aiBudgetFor(config({ dailyBudgetMicroUsd: 0, access: 'acl' }), allowed(own))).toBe(0);
    }
    expect(aiBudgetFor(config(), denied)).toBe(0);
    expect(aiBudgetFor(config({ access: 'acl' }), denied)).toBe(0);
  });

  it.each([
    ['everyone', undefined, 5_000_000],
    ['everyone', 0, 0],
    ['everyone', 7_500_000, 7_500_000],
    ['everyone', 'default', 5_000_000],
    ['acl', undefined, 0],
    ['acl', 0, 0],
    ['acl', 7_500_000, 7_500_000],
    ['acl', 'default', 5_000_000],
  ] as const)('access %s × ai_daily_usd %s → %d µUSD', (access, own, budget) => {
    expect(aiBudgetFor(config({ access }), allowed(own))).toBe(budget);
  });

  it('an entry above the total is kept (the total still caps, in the broker)', () => {
    expect(aiBudgetFor(config({ totalBudgetMicroUsd: 1_000_000 }), allowed(7_500_000))).toBe(7_500_000);
  });
});

describe('aiNoBudgetCode (spec §13.17 One request, step 9)', () => {
  it('a default of 0 → off (for everyone); else not-allowed (this user); a budget → null', () => {
    expect(aiNoBudgetCode(config({ dailyBudgetMicroUsd: 0 }), 0)).toBe('off');
    expect(aiNoBudgetCode(config(), 0)).toBe('not-allowed');
    expect(aiNoBudgetCode(config({ access: 'acl' }), 0)).toBe('not-allowed');
    expect(aiNoBudgetCode(config(), 1)).toBeNull();
    expect(aiNoBudgetCode(config({ dailyBudgetMicroUsd: 0 }), 7_500_000)).toBeNull();
  });
});

describe('aiState (spec §13.17 Who may use it): the first failing condition wins', () => {
  const base = { config: config(), key: 'ok' as const, store: 'ok', day: '2026-10-11' };

  it('on, with the price of the day', () => {
    expect(aiState(base)).toEqual({ on: true, price: P2026 });
    expect(aiState({ ...base, day: '2027-01-01' })).toEqual({ on: true, price: P2027 });
  });

  it('each reason, in order', () => {
    expect(aiState({ ...base, config: null, key: 'missing', store: 'disk full' })).toEqual({ on: false, reason: 'no ai: in cloud.yaml' });
    expect(aiState({ ...base, config: config({ dailyBudgetMicroUsd: 0, prices: [] }), key: 'missing', store: 'disk full' })).toEqual({ on: false, reason: 'daily_usd_per_user is 0' });
    expect(aiState({ ...base, config: config({ prices: [] }), key: 'missing', store: 'disk full' })).toEqual({ on: false, reason: 'no gemini-api-key credential' });
    expect(aiState({ ...base, config: config({ prices: [] }), key: 'malformed', store: 'disk full' })).toEqual({ on: false, reason: 'the gemini-api-key credential is malformed' });
    expect(aiState({ ...base, config: config({ prices: [] }), store: 'the usage store cannot be written' })).toEqual({ on: false, reason: 'the usage store cannot be written' });
    expect(aiState({ ...base, config: config({ prices: [] }) })).toEqual({ on: false, reason: 'no price for gemini-3.8-flash on 2026-10-11' });
  });

  it('no price for the model on that day: before the first entry, or a price only for another model', () => {
    expect(aiState({ ...base, day: '2026-08-01' })).toEqual({ on: false, reason: 'no price for gemini-3.8-flash on 2026-08-01' });
    expect(aiState({ ...base, config: config({ prices: [OTHER] }) })).toEqual({ on: false, reason: 'no price for gemini-3.8-flash on 2026-10-11' });
    expect(aiState({ ...base, config: config({ model: 'gemini-4-flash' }) })).toEqual({ on: false, reason: 'no price for gemini-4-flash on 2026-10-11' });
    expect(aiState({ ...base, config: config({ model: 'gemini-4-flash', prices: [P2026, OTHER] }) })).toEqual({ on: true, price: OTHER });
  });
});
