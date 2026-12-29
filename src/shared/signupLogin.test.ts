import { RESERVED_PUBLISH_LOGINS } from './cloudNames';
import { ARTIST_STAFF_WORDS } from './featured';
import { loginSkeleton, SIGNUP_LOGIN_TEXT, signupLoginProblem, signupLoginTaken } from './signupLogin';

const code = (login: unknown, rules = {}) => signupLoginProblem(login as string, rules)?.code ?? null;

describe('the login of a sign-up (spec §13.3)', () => {
  it('takes 3 to 30 lower-case letters, digits and single hyphens inside, with a letter', () => {
    for (const ok of ['bob', 'bob-dev', 'test-pilot', 'a1b', '1a2', 'b0b', 'x-y-z', 'a'.repeat(30), '4ever-young', 'dev-tools']) expect(code(ok), ok).toBeNull();
    for (const bad of ['', 'ab', 'a'.repeat(31), '123', '1-2-3', '-bob', 'bob-', 'bo--b', 'bo_b', 'Bob', 'bob ', 'b b', 'bøb', '\u0432ob', 'bob\n', 'bob.x', null, undefined, 7])
      expect(code(bad), String(bad)).toBe('cloud-login-form');
    expect(signupLoginProblem('ab')!.text).toBe(SIGNUP_LOGIN_TEXT['cloud-login-form']);
  });

  it('refuses every reserved name of a publish address, also as a look-alike', () => {
    for (const r of RESERVED_PUBLISH_LOGINS) if (r.length >= 3 && /[a-z]/.test(r)) expect(code(r), r).toBe('cloud-login-taken');
    for (const l of ['adm1n', 'sup-port', 'ma1l', 'webma1l', 'l0gin', 'b1og', 'a-p-p']) expect(code(l), l).toBe('cloud-login-taken');
  });

  it('refuses names made only of staff words, and takes names that hold one next to another word', () => {
    for (const w of ARTIST_STAFF_WORDS) if (w.length >= 3) expect(code(w), w).toBe('cloud-login-taken');
    for (const l of ['security-team', 'the-admins', 'team-for-help', 'official-support', '5ecurity-5taff', 'ver1fied', 'moderator-team', 'support-for-noreply']) expect(code(l), l).toBe('cloud-login-taken');
    for (const l of ['bob-admin', 'help-bob', 'teamwork-bob']) expect(code(l), l).toBeNull();
  });

  it('refuses halugraph anywhere and hlg as a part', () => {
    for (const l of ['halugraph', 'my-halugraph', 'halugraphfan', 'halu-graph', 'hlg', 'hlg-bob', 'bob-hlg', 'h-lg', 'h1g']) expect(code(l), l).toBe('cloud-login-taken');
    expect(code('hlgbob')).toBeNull();
  });

  it('refuses reserved_logins and brand words as the whole name or a part, not inside a word', () => {
    const rules = { reservedLogins: ['press', 'my-club'], reserved: ['acme'] };
    for (const l of ['press', 'pre55', 'bob-press', 'press-bob', 'my-club', 'myclub', 'x-my-club-x', 'acme', 'acme-bob']) expect(code(l, rules), l).toBe('cloud-login-taken');
    for (const l of ['pressure', 'club', 'acmebob']) expect(code(l, rules), l).toBeNull();
    expect(code('bob', { reservedLogins: ['', '-'] })).toBeNull();
  });

  it('finds taken names and imitations of them', () => {
    expect(loginSkeleton('M-0dern-1i5vv')).toBe('modemllsw');
    const taken = ['bill', 'modern', 'wow_x', 'Alice-B'];
    for (const l of ['bill', 'b1ll', 'bi11', 'bil-l', 'modem', 'vvow_x', 'aliceb', 'a1ice-b']) expect(signupLoginTaken(l, taken)?.code, l).toBe('cloud-login-taken');
    for (const l of ['bob', 'billy', 'mode']) expect(signupLoginTaken(l, taken), l).toBeNull();
    expect(signupLoginTaken('bob', [])).toBeNull();
    expect(signupLoginTaken('bob', ['bob'])!.text).toBe(SIGNUP_LOGIN_TEXT['cloud-login-taken']);
  });
});
