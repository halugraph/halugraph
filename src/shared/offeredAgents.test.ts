import { describe, expect, it } from 'vitest';
import { isOfferedAi, mayLaunch, OFFERED_AIS, offerText, ownAiOffered, parseOffer, type AgentOffer } from './offeredAgents';
import type { AgentCli } from './types';

const CLIS: AgentCli[] = ['claude', 'codex', 'opencode'];

describe('offered AIs (spec §13.18)', () => {
  it('the ids, and nothing that only looks like one', () => {
    expect([...OFFERED_AIS]).toEqual(['site', 'claude', 'codex', 'opencode']);
    for (const a of OFFERED_AIS) expect(isOfferedAi(a)).toBe(true);
    for (const a of ['Site', 'claude ', '', 'halugraph', 'constructor', null, undefined, 1, ['site']]) expect(isOfferedAi(a)).toBe(false);
  });
  it('parseOffer: a list from another process keeps the known ids once; what is no list is null, never "everything"', () => {
    expect(parseOffer(['codex', 'later', 'site', 'codex', 7])).toEqual(['codex', 'site']);
    expect(parseOffer([])).toEqual([]);
    expect(parseOffer(['later'])).toEqual([]);
    for (const v of [undefined, null, 'site', { 0: 'site', length: 1 }]) expect(parseOffer(v)).toBeNull();
  });
  it('without a list everything may start', () => {
    for (const c of CLIS) expect(mayLaunch(null, c)).toBe(true);
    expect(mayLaunch(null, 'opencode', 'halugraph')).toBe(true);
  });
  it.each<[AgentOffer & object, string[]]>([
    [['site'], ['opencode+site']],
    [['opencode'], ['opencode']],
    [['claude', 'codex'], ['claude', 'codex']],
    [['codex', 'site'], ['codex', 'opencode+site']],
    [[], []],
  ])('%j starts exactly %j: OpenCode with your own model and the site\'s AI are two entries', (offer, want) => {
    const got = [...CLIS.filter((c) => mayLaunch(offer, c)), ...(mayLaunch(offer, 'opencode', 'halugraph') ? ['opencode+site'] : [])];
    expect(got).toEqual(want);
  });
  it('ownAiOffered: no list, or anything besides the site\'s', () => {
    expect(ownAiOffered(null)).toBe(true);
    expect(ownAiOffered(['site', 'codex'])).toBe(true);
    expect(ownAiOffered(['site'])).toBe(false);
    expect(ownAiOffered([])).toBe(false);
  });
  it('offerText: the list\'s order, the brand\'s name for the site\'s AI', () => {
    expect(offerText(null, 'Sample AI')).toBe('Claude Code, Codex or OpenCode');
    expect(offerText(['codex', 'site', 'claude'], 'Sample AI')).toBe('Codex, Sample AI or Claude Code');
    expect(offerText(['site', 'opencode'], 'Sample AI')).toBe('Sample AI or OpenCode');
    expect(offerText(['site'], 'Sample AI')).toBe('Sample AI');
    expect(offerText([], 'Sample AI')).toBe('an AI coding agent');
  });
});
