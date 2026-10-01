import { TRICKY_STRINGS, makeRng } from '../../shared/testHelpers';
import { cleanDisplayName, groupFile, isValidWorkspaceUid, newWorkspaceKey, passwdFile, WORKSPACE_KEY_RE } from './passwd';

describe('wsd run folder contents (spec §13.4)', () => {
  it('writes root, nobody and artist with the workspace uid and the login as GECOS', () => {
    expect(passwdFile(2000007, 'skmp')).toBe(
      'root:x:0:0:root:/root:/usr/sbin/nologin\n' +
        'nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n' +
        'artist:x:2000007:2000007:skmp:/home/artist:/bin/bash\n',
    );
    expect(groupFile(2000007, 'skmp')).toBe('root:x:0:\nnogroup:x:65534:\nartist:x:2000007:\n');
  });

  it('accepts managed-account logins with a suffix', () => {
    expect(passwdFile(2000001, 'some-artist_acme')).toContain(':some-artist_acme:/home/artist:');
  });

  it.each(['', 'Skmp', 'a:b', 'a\nroot::0:0::/:/bin/sh', '-x', 'x'.repeat(40), 'ab/cd', 'é', 'a b'])('refuses the login %j', (login) => {
    expect(() => passwdFile(2000001, login)).toThrow(/login/);
    expect(() => groupFile(2000001, login)).toThrow(/login/);
  });

  it.each([0, -1, 65534, 1.5, NaN, Infinity, 2 ** 31 - 1, 2 ** 40])('refuses the uid %s', (uid) => {
    expect(isValidWorkspaceUid(uid)).toBe(false);
    expect(() => passwdFile(uid, 'skmp')).toThrow(/uid/);
  });

  it('never lets a tricky login through (seeded)', () => {
    const rng = makeRng(0x7a55);
    for (let i = 0; i < 500; i++) {
      const login = rng.pick(TRICKY_STRINGS) + (rng.chance(0.5) ? rng.pick(TRICKY_STRINGS) : '');
      let text: string | null = null;
      try {
        text = passwdFile(2000001, login);
      } catch {
        continue;
      }
      // whatever passed has exactly three lines of seven fields
      const lines = text.trimEnd().split('\n');
      expect(lines, `seed 0x7a55 iteration ${i}`).toHaveLength(3);
      for (const l of lines) expect(l.split(':'), `seed 0x7a55 iteration ${i}`).toHaveLength(7);
    }
  });

  it('cleans display names', () => {
    expect(cleanDisplayName(' Stefanos\n[core]\u0007 K ')).toBe('Stefanos [core] K');
    expect(cleanDisplayName('\n\t')).toBeUndefined();
    expect(cleanDisplayName(undefined)).toBeUndefined();
    expect(cleanDisplayName('🎹'.repeat(150))).toBe('🎹'.repeat(100));
  });

  it('makes 43-character base64url keys from 32 random bytes', () => {
    const k = newWorkspaceKey();
    expect(k).toMatch(WORKSPACE_KEY_RE);
    expect(newWorkspaceKey()).not.toBe(k);
    expect(newWorkspaceKey(() => new Uint8Array(32).fill(255))).toBe('_'.repeat(42) + '8');
    expect(() => newWorkspaceKey(() => new Uint8Array(16))).toThrow();
  });
});
