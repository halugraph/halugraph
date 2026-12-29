import { CD_KEY_ALPHABET, CD_KEY_FORMAT_TEXT, cdKeyCheck, cdKeyProblem, formatCdKey, normalizeCdKey, redactCdKeys } from './cdKey';
import { makeRng } from './testHelpers';

const BODY = 'BCDFGHJKMNPQRTVWXY3479BC';
const KEY = `${BODY}V`;
const SHOWN = 'BCDFG-HJKMN-PQRTV-WXY34-79BCV';

describe('CD-Keys (spec §13.3)', () => {
  it('the alphabet has 22 characters, no vowel and none that looks like another', () => {
    expect(new Set(CD_KEY_ALPHABET).size).toBe(22);
    expect(CD_KEY_ALPHABET).not.toMatch(/[AEIOULSZ012568]/);
    // the text a person reads names exactly the characters that are missing
    for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') if (!CD_KEY_ALPHABET.includes(c)) expect(CD_KEY_FORMAT_TEXT.replace('CD-Key', '')).toContain(c);
  });

  it('the check character of the test vector is V', () => {
    expect(cdKeyCheck(BODY)).toBe('V');
    expect(cdKeyCheck('')).toBe('');
    expect(cdKeyCheck('BCA')).toBe('');
    expect(formatCdKey(KEY)).toBe(SHOWN);
  });

  it('reads every way of writing a key', () => {
    for (const s of [KEY, SHOWN, SHOWN.toLowerCase(), ` ${SHOWN}\n`, SHOWN.replaceAll('-', ' '), SHOWN.replaceAll('-', '\u2013'), SHOWN.replaceAll('-', '\u2014'), SHOWN.replaceAll('-', '\u2011'), SHOWN.replaceAll('-', '\u2212'), `\ufeff${SHOWN}\u200b`, [...KEY].join('-')])
      expect(normalizeCdKey(s), JSON.stringify(s)).toBe(KEY);
    expect(cdKeyProblem(SHOWN)).toBeNull();
  });

  it('refuses anything else, without throwing', () => {
    const bad: unknown[] = ['', ' ', '-----', KEY.slice(0, 24), `${KEY}B`, `${BODY}B`, KEY.replace('C', '0'), KEY.replace('B', 'A'), `${KEY.slice(0, 24)}\u212a`, KEY.replaceAll('-', '_') + '_', '\u0412' + KEY.slice(1), KEY + ' '.repeat(100), null, undefined, 5, {}, '\ud800'];
    for (const s of bad) {
      expect(normalizeCdKey(s as string), String(s)).toBeNull();
      expect(cdKeyProblem(s as string)).toBe(CD_KEY_FORMAT_TEXT);
    }
  });

  it('finds every single wrong character, and nearly every swap of neighbours', () => {
    const seed = 4711;
    const rng = makeRng(seed);
    const pick = () => CD_KEY_ALPHABET[rng.int(22)];
    let swaps = 0;
    let found = 0;
    for (let k = 0; k < 40; k++) {
      const body = Array.from({ length: 24 }, pick).join('');
      const key = body + cdKeyCheck(body);
      expect(normalizeCdKey(key), `seed ${seed}: ${key}`).toBe(key);
      for (let i = 0; i < 25; i++) {
        for (const c of CD_KEY_ALPHABET) if (c !== key[i]) expect(normalizeCdKey(key.slice(0, i) + c + key.slice(i + 1)), `seed ${seed}: ${key} at ${i}: ${c}`).toBeNull();
        if (i < 24 && key[i] !== key[i + 1]) {
          swaps++;
          if (normalizeCdKey(key.slice(0, i) + key[i + 1] + key[i] + key.slice(i + 2)) === null) found++;
        }
      }
    }
    expect(found / swaps).toBeGreaterThan(0.98);
  });

  it('formats a part of a key while it is typed', () => {
    expect(['', 'B', 'BCDFG', 'BCDFGH'].map(formatCdKey)).toEqual(['', 'B', 'BCDFG', 'BCDFG-H']);
  });

  it('redacts anything shaped like a key, right or mistyped, and nothing else', () => {
    expect(redactCdKeys(`a ${SHOWN} b ${SHOWN.toLowerCase()} c ${KEY.slice(0, 24)}B, ${SHOWN.replaceAll('-', ' \u2013 ')}.`)).toBe('a [CD-Key] b [CD-Key] c [CD-Key], [CD-Key].');
    for (const s of ['friends-1 #17', 'login bob', KEY.slice(0, 24), 'a'.repeat(64), `x${KEY}`, 'the quick brown fox jumps over it']) expect(redactCdKeys(s)).toBe(s);
    expect(redactCdKeys(SHOWN, '$&')).toBe('$&');
  });
});
