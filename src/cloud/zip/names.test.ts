import { execFileSync } from 'node:child_process';
import { pythonCommand } from '../../server/testSpawn';
import { ZIP_UPLOAD_LIMITS } from '../../shared/zipRules';
import { collisionKeys, decodeCp437, decodeName, isGitAlias, nameProblem, nameProblemWith, windowsNameProblem } from './names';

const skip = process.platform === 'win32';

describe.skipIf(skip)('zip names (spec §13.15 Reading, names) — cloud mode is Linux-only (spec §13)', () => {
  describe('nameProblem: every name-* rule', () => {
    const cases: [string, string | null][] = [
      // fine
      ['a.txt', null],
      ['dir/', null],
      ['dir/sub/file.txt', null],
      ['a b/c d.txt', null],
      ['é/日本語/🎵.txt', null],
      ['...', null],
      ['a..b', null],
      ['.gitignore', null],
      ['.gitfoo/x', null],
      ['.git', null],
      ['.git/config', null],
      ['sub/.git/config', null],
      ['git~10', null],
      ['git~1.txt', null],
      ['dir/a:b', null], // a top-level `a:b` is a drive-relative path (`c:x`): name-absolute
      ['con.txt', null],
      // empty
      ['', 'name-empty'],
      ['a//b', 'name-empty'],
      ['a//', 'name-empty'],
      // absolute
      ['/', 'name-absolute'],
      ['/etc/passwd', 'name-absolute'],
      ['/..', 'name-absolute'],
      ['C:/x', 'name-absolute'],
      ['c:x', 'name-absolute'],
      ['a:b', 'name-absolute'],
      ['Z:', 'name-absolute'],
      // backslash
      ['a\\b', 'name-backslash'],
      ['a\\..\\x', 'name-backslash'],
      ['\\x', 'name-backslash'],
      // dots
      ['.', 'name-dots'],
      ['..', 'name-dots'],
      ['../x', 'name-dots'],
      ['a/../../x', 'name-dots'],
      ['./a', 'name-dots'],
      ['a/.', 'name-dots'],
      ['a/..', 'name-dots'],
      ['a/../', 'name-dots'],
      // control
      ['a/\0b', 'name-control'],
      ['a/\nb', 'name-control'],
      ['\x1f', 'name-control'],
      ['a\x7f', 'name-control'],
      ['a\tb', 'name-control'],
      // long
      [`${'x'.repeat(256)}`, 'name-long'],
      [`a/${'é'.repeat(128)}`, 'name-long'],
      [`${'a/'.repeat(64)}b`, 'name-long'],
      [`${'a/'.repeat(65)}`, 'name-long'],
      [`${`${'x'.repeat(250)}/`.repeat(4)}${'y'.repeat(30)}`, 'name-long'],
      // git aliases
      ['.GIT/x', 'name-git'],
      ['.Git', 'name-git'],
      ['git~1/x', 'name-git'],
      ['GIT~1', 'name-git'],
      ['.git./x', 'name-git'],
      ['.git /x', 'name-git'],
      ['.git. .', 'name-git'],
      ['.g\u200cit/x', 'name-git'],
      ['.git\ufeff', 'name-git'],
      ['\u206a.GIT', 'name-git'],
      ['.git::$INDEX_ALLOCATION/x', 'name-git'],
      ['.git:x', 'name-git'],
      ['a/b/.GiT/', 'name-git'],
      // not representable
      ['a\ud800b', 'name-encoding'],
      ['\udc00', 'name-encoding'],
    ];
    it.each(cases)('%j → %s', (name, rule) => {
      expect(nameProblem(name)).toBe(rule);
    });

    it('accepts the longest names the limits allow', () => {
      expect(nameProblem('x'.repeat(255))).toBeNull();
      expect(nameProblem(`${'a/'.repeat(63)}b`)).toBeNull();
      expect(nameProblem(`${'a/'.repeat(64)}`)).toBeNull(); // a folder of 64 segments
      const long = `${`${'x'.repeat(200)}/`.repeat(5)}${'y'.repeat(19)}`; // 1024 bytes
      expect(Buffer.byteLength(long)).toBe(1024);
      expect(nameProblem(long)).toBeNull();
      expect(nameProblem(`${long}y`)).toBe('name-long');
    });

    it('takes the limits it is given (the reader passes its own)', () => {
      const tight = { nameBytes: 10, segments: 2, segmentBytes: 4 };
      expect(nameProblemWith('ab/cd', tight)).toBeNull();
      expect(nameProblemWith('ab/cd/ef', tight)).toBe('name-long');
      expect(nameProblemWith('abcde', tight)).toBe('name-long');
      expect(nameProblemWith('abcd/efgh/', { ...tight, nameBytes: 9 })).toBe('name-long');
      expect(nameProblemWith('a', ZIP_UPLOAD_LIMITS)).toBeNull();
    });
  });

  describe('isGitAlias', () => {
    it.each(['.GIT', '.git.', '.git ', 'git~1', 'GIT~1', 'Git~1. ', '.g\u200cit', '.git::$INDEX_ALLOCATION', '.git:', '.\u200dg\u200ei\u200ft\u202a'])('%j is an alias of .git', (s) => {
      expect(isGitAlias(s)).toBe(true);
    });
    it.each(['.git', '.gitfoo', '.gitignore', 'git', 'git~2', 'git~10', '.gi', 'x.git', '..git'])('%j is not', (s) => {
      expect(isGitAlias(s)).toBe(false);
    });
  });

  describe('decodeName', () => {
    const b = (s: string) => Buffer.from(s, 'latin1');
    it('bit 11: strict UTF-8, an invalid name is name-encoding', () => {
      expect(decodeName(Buffer.from('é/日本.txt'), 0x800, 3)).toEqual({ name: 'é/日本.txt', codepage: false });
      for (const bad of [[0xc3], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xff], [0x61, 0xe9, 0x62]]) {
        expect(decodeName(Buffer.from(bad), 0x800, 3)).toBeNull();
      }
    });
    it('without bit 11: valid UTF-8 is UTF-8, anything else CP437 (with the code-page flag)', () => {
      expect(decodeName(Buffer.from('é.txt'), 0, 3)).toEqual({ name: 'é.txt', codepage: false });
      expect(decodeName(b('plain.txt'), 0, 0)).toEqual({ name: 'plain.txt', codepage: false });
      expect(decodeName(Buffer.from([0x82, 0x2e, 0x74]), 0, 0)).toEqual({ name: 'é.t', codepage: true });
      expect(decodeName(Buffer.from([0x81, 0xe1]), 0, 3)).toEqual({ name: 'üß', codepage: true });
    });
    it('DOS / NTFS / VFAT hosts with no "/" read "\\" as "/" (PowerShell 5.1 Compress-Archive)', () => {
      for (const host of [0, 10, 14]) {
        expect(decodeName(b('dir\\file.txt'), 0, host)).toEqual({ name: 'dir/file.txt', codepage: false });
        expect(decodeName(b('dir\\sub\\'), 0, host)).toEqual({ name: 'dir/sub/', codepage: false });
        // then the rules apply
        expect(nameProblem(decodeName(b('..\\x'), 0, host)!.name)).toBe('name-dots');
        // both separators: kept as they are → name-backslash
        expect(nameProblem(decodeName(b('a/b\\c'), 0, host)!.name)).toBe('name-backslash');
      }
      for (const host of [3, 19, 11, 6]) {
        expect(decodeName(b('a\\b'), 0, host)).toEqual({ name: 'a\\b', codepage: false });
        expect(nameProblem(decodeName(b('a\\..\\x'), 0, host)!.name)).toBe('name-backslash');
      }
    });
  });

  describe('decodeCp437', () => {
    it('maps 0x80–0xff like Python\'s cp437 codec, ASCII as ASCII', () => {
      const all = Buffer.alloc(256);
      for (let i = 0; i < 256; i++) all[i] = i;
      const ours = decodeCp437(all.subarray(0x80));
      const py = execFileSync(pythonCommand(), ['-c', 'import sys; sys.stdout.buffer.write(bytes(range(128,256)).decode("cp437").encode("utf-8"))']).toString('utf8');
      expect(ours).toBe(py);
      expect(decodeCp437(Buffer.from('abc/XYZ 0-9~'))).toBe('abc/XYZ 0-9~');
      expect([...ours].length).toBe(128);
      expect(new Set(ours).size).toBe(128);
    });
  });

  describe('windowsNameProblem', () => {
    const cases: [string, string | null][] = [
      ['ok.txt', null],
      ['dir/ok/', null],
      ['con', 'reserved'],
      ['CON', 'reserved'],
      ['nul.txt', 'reserved'],
      ['Aux.tar.gz', 'reserved'],
      ['a/com1.log', 'reserved'],
      ['lpt9/', 'reserved'],
      ['COM¹', 'reserved'],
      ['con .txt', 'reserved'],
      ['conin$', 'reserved'],
      ['com10', null],
      ['console', null],
      ['a.', 'trailing'],
      ['a ', 'trailing'],
      ['dir./x', 'trailing'],
      ['trail.', 'trailing'],
      ['a:b', 'character'],
      ['a?b', 'character'],
      ['a<b', 'character'],
      ['a>b', 'character'],
      ['a"b', 'character'],
      ['a|b', 'character'],
      ['a*b', 'character'],
      ['ok/con.txt/a?', 'reserved'],
    ];
    it.each(cases)('%j → %s', (name, why) => {
      expect(windowsNameProblem(name)).toBe(why);
    });
  });

  describe('collisionKeys', () => {
    it('NFC, and NFC + lower case', () => {
      const nfc = 'é.txt'.normalize('NFC');
      const nfd = 'é.txt'.normalize('NFD');
      expect(nfc).not.toBe(nfd);
      expect(collisionKeys(nfc)).toEqual(collisionKeys(nfd));
      expect(collisionKeys('README').nfc).not.toBe(collisionKeys('readme').nfc);
      expect(collisionKeys('README').fold).toBe(collisionKeys('readme').fold);
      expect(collisionKeys('Docs/É.md').fold).toBe(collisionKeys('docs/é.md'.normalize('NFD')).fold);
    });
  });
});
