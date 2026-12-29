import { describe, expect, it } from 'vitest';
import { BRAND_PLACEHOLDERS, BRAND_TEXTS, brandRich, brandText, fillBrandText, isRichKey, sayAs, type Brand, type BrandLook, type BrandTextKey, type BrandVars } from './brand';
import { HALUGRAPH } from './brands/halugraph';

const LOOK = {} as BrandLook;
const acme = { name: 'Acme', aiName: 'Acme AI', look: LOOK } satisfies Partial<Brand>;
const VARS: BrandVars = { name: 'Acme', site: 'acme.example', host: 'app.acme.example', version: '1.2.3', agents: 'Claude Code or Codex' };

describe('texts', () => {
  it('every neutral default fits the rules of a pack: known placeholders, 1 to 400 characters, no halugraph', () => {
    for (const key of Object.keys(BRAND_TEXTS) as BrandTextKey[]) {
      const d = BRAND_TEXTS[key];
      const t = typeof d === 'string' ? d : `${d.lead}${d.accent}${d.tail}`;
      expect(t.length, key).toBeGreaterThan(0);
      expect(t.length, key).toBeLessThanOrEqual(400);
      expect(t, key).not.toMatch(/halugraph/i);
      for (const m of t.matchAll(/\{([^}]*)\}/g)) expect(BRAND_PLACEHOLDERS, key).toContain(m[1]);
      expect(isRichKey(key)).toBe(typeof d !== 'string');
    }
  });

  it('a value is never read as a placeholder, and $ is only a $', () => {
    expect(fillBrandText('{name} on {site}', { ...VARS, name: '{site} $& $1' })).toBe('{site} $& $1 on acme.example');
    expect(fillBrandText('{nope} {constructor}', VARS)).toBe('{nope} {constructor}');
  });

  it("the brand's text wins; a gap is the neutral text, never halugraph's", () => {
    expect(brandText({ texts: { 'signIn.h1': 'Welcome to {name}' } }, 'signIn.h1', VARS)).toBe('Welcome to Acme');
    expect(brandText({ texts: {} }, 'signIn.h1', VARS)).toBe('Sign in to Acme');
    expect(brandRich({ texts: { 'landing.headline': { lead: '', accent: '{name}', tail: '!' } } }, 'landing.headline', VARS)).toEqual({ lead: '', accent: 'Acme', tail: '!' });
    expect(brandRich({ texts: {} }, 'landing.sub.closed', VARS).lead).toBe('For invited users only.');
  });
});

describe('sayAs: our own sentences in the words of the brand', () => {
  it.each([
    ['halugraph is busy', 'Acme is busy'],
    ['halugraph.com is full — the administrator has been told', 'acme.example is full — the administrator has been told'],
    ["halugraph's disk for published sites is full", "Acme's disk for published sites is full"],
    ['this request must come from a halugraph page', 'this request must come from an Acme page'],
    ['is no longer invited to this halugraph.', 'is no longer invited to Acme.'],
    ['This halugraph signs in with passwords', 'This site signs in with passwords'],
    ['your workspace runs an older halugraph that cannot make a .zip', 'your workspace runs an older version that cannot make a .zip'],
    ['halugraph AI is off', 'Acme AI is off'],
    ['The halugraph UI is not installed', 'The Acme UI is not installed'],
    ['Open halugraph and use it from there.', 'Open Acme and use it from there.'],
    ['run halugraph-cloud users rebind', 'run halugraph-cloud users rebind'],
    ['/opt/halugraph/current and HALUGRAPH_X and x-halugraph-y', '/opt/halugraph/current and HALUGRAPH_X and x-halugraph-y'],
    ['nothing to do', 'nothing to do'],
  ])('%s', (text, want) => {
    expect(sayAs(acme, 'acme.example', text)).toBe(want);
    expect(sayAs(HALUGRAPH, 'halugraph.com', text)).toBe(text);
  });

  it('a before a consonant, an before a vowel', () => {
    expect(sayAs({ ...acme, name: 'Sample' }, 's.example', 'a halugraph page')).toBe('a Sample page');
  });
});
