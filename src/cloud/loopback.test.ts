import { isLoopbackHost as fromConfig } from './config';
import { isLoopbackHost, LABEL_RE } from './loopback';

describe('isLoopbackHost (spec §13.9, §13.11: the allow list of "this machine")', () => {
  it('loopback names and addresses only (a trailing dot, brackets and case do not matter)', () => {
    for (const h of ['localhost', 'LOCALHOST', 'localhost.', 'gh.localhost', 'a.b-c.localhost', '127.0.0.1', '127.255.0.9', '::1', '[::1]', '0:0:0:0:0:0:0:1', ' localhost ']) {
      expect([h, isLoopbackHost(h)]).toEqual([h, true]);
    }
    for (const h of ['api.github.com', 'api.github.com.', 'localhost.evil.example', '128.0.0.1', '10.0.0.1', '::2', '0.0.0.0', '', 'localhostx', '-x.localhost', 'a_b.localhost', '[::1', 'xn--localhost', '::ffff:127.0.0.1']) {
      expect([h, isLoopbackHost(h)]).toEqual([h, false]);
    }
  });
  it('config.ts re-exports the same function (callers unchanged)', () => {
    expect(fromConfig).toBe(isLoopbackHost);
  });
  it('LABEL_RE is one DNS label', () => {
    expect(LABEL_RE.test('a')).toBe(true);
    expect(LABEL_RE.test('a'.repeat(63))).toBe(true);
    expect(LABEL_RE.test('a'.repeat(64))).toBe(false);
    expect(LABEL_RE.test('-a')).toBe(false);
    expect(LABEL_RE.test('a-')).toBe(false);
  });
});
