import { cdKeyCheck, formatCdKey } from './cdKey';
import { SIGNUP_PASSWORD_CONTROL_TEXT, SIGNUP_PASSWORD_LONG_TEXT, SIGNUP_PASSWORD_TEXT, signupPasswordProblem } from './signupPassword';

const BODY = 'BCDFGHJKMNPQRTVWXY3479BC';
const KEY = BODY + cdKeyCheck(BODY);

describe('signupPasswordProblem', () => {
  it.each(['correct horse', '0123456789', 'ελληνικά ναι', '🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂', 'x'.repeat(1024)])('%s is fine', (p) => {
    expect(signupPasswordProblem(p, 'bob')).toBeNull();
  });

  it.each(['', '012345678', '🙂🙂🙂🙂🙂', 'e\u0301'.repeat(9)])('too short (counted in characters, composed): %j', (p) => {
    expect(signupPasswordProblem(p, 'bob')).toBe(SIGNUP_PASSWORD_TEXT);
  });

  it('not the login, in any case', () => {
    expect(signupPasswordProblem('bob-the-builder', 'bob-the-builder')).toBe(SIGNUP_PASSWORD_TEXT);
    expect(signupPasswordProblem('BOB-The-Builder', 'bob-the-builder')).toBe(SIGNUP_PASSWORD_TEXT);
    expect(signupPasswordProblem('bob-the-builder!', 'bob-the-builder')).toBeNull();
  });

  it('not a CD-Key, however it is written', () => {
    for (const k of [KEY, formatCdKey(KEY), formatCdKey(KEY).toLowerCase(), ` ${KEY} `]) expect(signupPasswordProblem(k, 'bob')).toBe(SIGNUP_PASSWORD_TEXT);
  });

  it('control characters and more than 1024 bytes', () => {
    for (const p of ['a long\npassword', 'a long\tpassword', 'a long password\u0000']) expect(signupPasswordProblem(p, 'bob')).toBe(SIGNUP_PASSWORD_CONTROL_TEXT);
    expect(signupPasswordProblem('x'.repeat(1025), 'bob')).toBe(SIGNUP_PASSWORD_LONG_TEXT);
    expect(signupPasswordProblem('é'.repeat(513), 'bob')).toBe(SIGNUP_PASSWORD_LONG_TEXT);
  });
});
