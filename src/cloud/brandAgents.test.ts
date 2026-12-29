import { describe, expect, it } from 'vitest';
import type { Brand } from '../shared/brand';
import { HALUGRAPH } from '../shared/brands/halugraph';
import type { AgentOffer } from '../shared/offeredAgents';
import { siteAi, siteOffer } from './brandAgents';
import { harnessAiConfig } from './testing/harness';

const ai = harnessAiConfig();
const off = harnessAiConfig({ dailyBudgetMicroUsd: 0 });

describe('the site\'s paid AI: the brand\'s list and cloud.yaml together (spec §13.18)', () => {
  it('the list is the running brand\'s own, when none is given', () => {
    const brand = { ...HALUGRAPH, agents: ['codex'] } as Brand;
    expect(siteAi({ ai, brand })).toBeNull();
    expect(siteOffer({ ai, brand })).toEqual(['codex']);
    expect([siteAi({ ai, brand: HALUGRAPH }), siteOffer({ ai, brand: HALUGRAPH }), siteAi({ ai }), siteOffer({ ai })]).toEqual([ai, null, ai, null]);
  });

  it.each<[string, typeof ai | null | undefined, AgentOffer, typeof ai | null, AgentOffer]>([
    ['no list, ai:', ai, null, ai, null],
    ['no list, no ai:', undefined, null, null, null],
    ['listed, ai:', ai, ['site', 'claude'], ai, ['site', 'claude']],
    // a budget of 0 is not this module's question: aiAccess.ts answers it per account
    ['listed, ai: with a budget of 0', off, ['site'], off, ['site']],
    ['listed, no ai:', null, ['claude', 'site', 'codex'], null, ['claude', 'codex']],
    ['only site, no ai:', undefined, ['site'], null, []],
    ['not listed, ai:', ai, ['codex', 'claude'], null, ['codex', 'claude']],
    ['not listed, no ai:', null, ['opencode'], null, ['opencode']],
  ])('%s', (_name, given, listed, wantAi, wantOffer) => {
    const before = listed === null ? null : [...listed];
    expect(siteAi({ ai: given }, listed)).toBe(wantAi);
    expect(siteOffer({ ai: given }, listed)).toEqual(wantOffer);
    expect(listed).toEqual(before);
  });
});
