/**
 * Who may use halugraph AI, with which budget, and whether the broker is on (spec §13.17 Who may use it).
 */
import type { CloudLimits } from '../shared/cloudApi';
import type { AiPrice } from '../shared/halugraphAi';
import { aiBudgetFor, aiDefaultModel, aiLocalFor, aiMinReserve, aiModelsOf, aiNoBudgetCode, aiOffered, aiState } from './aiAccess';
import type { AclDecision, AiConfig, AiModelConfig } from './contracts';

const LIMITS: CloudLimits = { quotaBytes: 1, cpus: 1, memoryBytes: 1, pids: 1, maxProjects: 1, maxRunningProjects: 1, maxAttachmentBytes: 1 };
const P2026: AiPrice = { model: 'gemini-3.8-flash', from: '2026-09-02', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 };
const P2027: AiPrice = { model: 'gemini-3.8-flash', from: '2027-01-01', inputPico: 1_500_000, outputPico: 7_500_000, cachedInputPico: 150_000, audioInputPico: 1_500_000 };
const OTHER: AiPrice = { ...P2026, model: 'gemini-4-flash', from: '2026-01-01' };
const HELIUM: AiPrice = { model: 'gemini-helium', from: '2026-12-18', inputPico: 1_500_000, outputPico: 7_500_000, cachedInputPico: 75_000, audioInputPico: 1_500_000 };
const HELIUM_W: AiPrice = { ...HELIUM, from: '2027-01-12', cacheWritePico: 1_875_000 };
const CARBON: AiPrice = { model: 'gemini-4-carbon', from: '2026-12-01', inputPico: 4_000_000, outputPico: 20_000_000, cachedInputPico: 200_000, audioInputPico: 4_000_000 };
const M_HELIUM: AiModelConfig = { model: 'gemini-helium', thinking: 'medium' };
const M_CARBON: AiModelConfig = { model: 'gemini-4-carbon', thinking: 'high', note: 'strongest reasoning' };
/** Helium first (the default), Carbon second. */
const two = (over: Partial<AiConfig> = {}) => config({ model: 'gemini-helium', models: [M_HELIUM, M_CARBON], prices: [CARBON, HELIUM, HELIUM_W], ...over });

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

describe('aiLocalFor (spec §13.17 The local model): everyone who has halugraph AI', () => {
  const local = { model: 'qwen4-35b-a3b', name: 'Qwen4 35B', contextTokens: 524_288 };
  const of = (ai: AiConfig | null | undefined, decision: AclDecision) => aiLocalFor(ai, aiBudgetFor(ai, decision));

  it.each([
    ['everyone', undefined, true],
    ['everyone', 0, false],
    ['everyone', 'default', true],
    ['acl', undefined, false],
    ['acl', 0, false],
    ['acl', 7_500_000, true],
  ] as const)('access %s × ai_daily_usd %s → %s', (access, own, has) => {
    expect(of(config({ access, local }), allowed(own))).toBe(has ? local : null);
  });

  it('not without ai: or ai.local, not for a denied user, not with daily_usd_per_user 0', () => {
    expect(of(null, allowed())).toBeNull();
    expect(of(undefined, allowed())).toBeNull();
    expect(aiLocalFor(null, 5_000_000)).toBeNull();
    expect(of(config(), allowed())).toBeNull();
    expect(of(config({ local }), denied)).toBeNull();
    expect(of(config({ local, dailyBudgetMicroUsd: 0 }), allowed('default'))).toBeNull();
  });

  it("Google's part does not matter: no price that day, a total used up", () => {
    expect(of(config({ local, prices: [], totalBudgetMicroUsd: 1 }), allowed())).toBe(local);
  });

  it("the local model is never among Google's: the models, the offered ones, the default and the state are as without it", () => {
    for (const ai of [config(), two()]) {
      const plus = { ...ai, local };
      expect(aiModelsOf(plus)).toEqual(aiModelsOf(ai));
      expect(aiOffered(plus, '2026-12-31')).toEqual(aiOffered(ai, '2026-12-31'));
      expect(aiDefaultModel(plus, '2026-12-31')).toBe(aiDefaultModel(ai, '2026-12-31'));
      for (const key of ['ok', 'missing'] as const) expect(aiState({ config: plus, key, store: 'ok', day: '2026-12-31' })).toEqual(aiState({ config: ai, key, store: 'ok', day: '2026-12-31' }));
    }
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
    const one = { model: 'gemini-3.8-flash', thinking: 'medium' };
    expect(aiState(base)).toEqual({ on: true, offered: [{ config: one, price: P2026 }] });
    expect(aiState({ ...base, day: '2027-01-01' })).toEqual({ on: true, offered: [{ config: one, price: P2027 }] });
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
    expect(aiState({ ...base, config: config({ model: 'gemini-4-flash', prices: [P2026, OTHER] }) })).toMatchObject({ on: true, offered: [{ price: OTHER }] });
  });

  it('several models: on while one has a price, with the offered ones in order; off names them all', () => {
    const on = { ...base, config: two() };
    expect(aiState({ ...on, day: '2026-12-30' })).toEqual({ on: true, offered: [{ config: M_HELIUM, price: HELIUM }, { config: M_CARBON, price: CARBON }] });
    expect(aiState({ ...on, day: '2026-12-10' })).toEqual({ on: true, offered: [{ config: M_CARBON, price: CARBON }] });
    expect(aiState({ ...on, day: '2026-11-30' })).toEqual({ on: false, reason: 'no price for any of gemini-helium, gemini-4-carbon on 2026-11-30' });
    expect(aiState({ ...base, config: two({ models: [M_HELIUM] }) })).toEqual({ on: false, reason: 'no price for gemini-helium on 2026-10-11' });
  });
});

describe('aiModelsOf, aiOffered, aiDefaultModel (spec §13.17 Who may use it)', () => {
  it('without a list: the one model with its thinking', () => {
    expect(aiModelsOf(config({ thinking: 'high' }))).toEqual([{ model: 'gemini-3.8-flash', thinking: 'high' }]);
    expect(aiModelsOf(two())).toEqual([M_HELIUM, M_CARBON]);
  });

  it('offered: the models with a price that day, in the order of the list, with that day\'s price', () => {
    expect(aiOffered(two(), '2027-01-11')).toEqual([{ config: M_HELIUM, price: HELIUM }, { config: M_CARBON, price: CARBON }]);
    expect(aiOffered(two(), '2027-01-12')).toEqual([{ config: M_HELIUM, price: HELIUM_W }, { config: M_CARBON, price: CARBON }]);
    expect(aiOffered(two(), '2026-12-17').map((o) => o.config.model)).toEqual(['gemini-4-carbon']);
    expect(aiOffered(two(), '2026-11-30')).toEqual([]);
    // a price of a model that is not listed offers nothing
    expect(aiOffered(config({ prices: [OTHER, HELIUM] }), '2027-01-12')).toEqual([]);
  });

  it('the default: the first offered that day, else the first configured', () => {
    expect(aiDefaultModel(two(), '2026-12-30')).toBe('gemini-helium');
    expect(aiDefaultModel(two(), '2026-12-10')).toBe('gemini-4-carbon');
    expect(aiDefaultModel(two(), '2026-11-30')).toBe('gemini-helium');
    expect(aiDefaultModel(config({ prices: [] }), '2026-12-30')).toBe('gemini-3.8-flash');
  });
});

describe('aiMinReserve (spec §13.17 One request, step 10)', () => {
  it('the smallest reservation of the offered models, whatever their order', () => {
    const at = (day: string) => aiMinReserve(aiOffered(two(), day), 32_000);
    expect(at('2026-12-30')).toBe(246_144); // Gemini Helium: 4096 x $1.50 + 32000 x $7.50 per 1M
    expect(at('2027-01-12')).toBe(247_680); // input at the cache write price
    expect(at('2026-12-10')).toBe(656_384); // Gemini 4 Carbon alone
    expect(aiMinReserve([...aiOffered(two(), '2026-12-30')].reverse(), 32_000)).toBe(246_144);
  });
});
