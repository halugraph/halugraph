/** The per-launch terminal token (spec §11): format, randomness, constant-time comparison of any input. */
import { createTerminalToken, tokenMatches } from './token';

describe('createTerminalToken', () => {
  it('32 random bytes, base64url (43 chars, URL- and header-safe); never the same twice', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const t = createTerminalToken();
      expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
      seen.add(t);
    }
    expect(seen.size).toBe(200);
  });
});

describe('tokenMatches', () => {
  const token = createTerminalToken();
  it('only the exact token', () => {
    expect(tokenMatches(token, token)).toBe(true);
    expect(tokenMatches(token, `${token}`)).toBe(true);
    for (const bad of ['', token.slice(1), `${token} `, ` ${token}`, token.toLowerCase() === token ? token.toUpperCase() : token.toLowerCase(), 'x'.repeat(43), 'x'.repeat(5000)]) {
      expect(tokenMatches(token, bad), JSON.stringify(bad.slice(0, 50))).toBe(false);
    }
  });
  it('values of other shapes (a missing header, a repeated header, a query array) never match', () => {
    for (const bad of [undefined, null, 0, 1, true, [token], { token }, Buffer.from(token)]) expect(tokenMatches(token, bad)).toBe(false);
  });
  it('an empty expected token never matches (a misconfigured server is closed, not open)', () => {
    expect(tokenMatches('', '')).toBe(false);
    expect(tokenMatches('', 'x')).toBe(false);
  });
});
