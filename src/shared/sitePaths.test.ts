import {
  asSiteRefusal,
  escapeSitePath,
  MAX_SITE_DEPTH,
  MAX_SITE_PATH_BYTES,
  MAX_SITE_PATH_TOTAL_BYTES,
  MAX_SITE_SEGMENT_BYTES,
  SITE_REFUSAL_RULES,
  siteLooseKey,
  siteManifestProblem,
  SitePathSet,
  sitePathProblem,
  siteRefusalText,
  siteUtf8Bytes,
  type SiteCollision,
  type SiteRefusal,
} from './sitePaths';
import { makeRng, type Rng } from './testHelpers';

/** Characters a hostile path must never carry into a sentence: controls, format (bidi, zero-width), separators, lone surrogates. */
const HOSTILE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;

describe('the limits (spec §13.13 The gateway’s receiver)', () => {
  it('are the numbers of the spec', () => {
    expect([MAX_SITE_PATH_BYTES, MAX_SITE_SEGMENT_BYTES, MAX_SITE_DEPTH, MAX_SITE_PATH_TOTAL_BYTES]).toEqual([1024, 255, 32, 2 * 1024 * 1024]);
  });
  it('siteUtf8Bytes counts UTF-8 bytes (astral characters 4, a lone surrogate as its replacement, 3)', () => {
    expect(siteUtf8Bytes('')).toBe(0);
    expect(siteUtf8Bytes('abc')).toBe(3);
    expect(siteUtf8Bytes('é')).toBe(2);
    expect(siteUtf8Bytes('€')).toBe(3);
    expect(siteUtf8Bytes('😀')).toBe(4);
    expect(siteUtf8Bytes('\ud800')).toBe(3);
    const rng = makeRng(7);
    for (let i = 0; i < 300; i++) {
      const s = randomText(rng, 20, true);
      expect(siteUtf8Bytes(s), `seed 7: ${JSON.stringify(s)}`).toBe(new TextEncoder().encode(s).length);
    }
  });
});

describe('sitePathProblem (the path rule, spec §13.13)', () => {
  it.each([
    'index.html',
    'assets/app.js',
    'a/b/c/d.png',
    'Ünïcödé/日本語.html',
    'with space.txt',
    'a-b_c~d!e$f&g(h)i+j,k;l=m@n.txt',
    '404.html',
    'x..y',
    'a.',
    '😀.png',
    'a'.repeat(255),
    `${'é'.repeat(127)}a`, // 255 bytes
    Array.from({ length: 32 }, () => 'a').join('/'),
    `${'a/'.repeat(31)}${'b'.repeat(255)}`,
  ])('accepts %j', (p) => {
    expect(sitePathProblem(p)).toBeNull();
  });

  it.each([
    ['', 'empty'],
    ['/index.html', 'empty-segment'],
    ['a/', 'empty-segment'],
    ['a//b', 'empty-segment'],
    ['.', 'dot'],
    ['..', 'dot'],
    ['a/../b', 'dot'],
    ['a/./b', 'dot'],
    ['.well-known/x', 'dot'],
    ['a/.git/config', 'dot'],
    ['a/.hidden', 'dot'],
    ['a\\b', 'backslash'],
    ['a\u0000b', 'control'],
    ['a\nb', 'control'],
    ['a\u001fb', 'control'],
    ['a\u007fb', 'control'],
    ['a\u0085b', 'control'],
    ['a\u009fb', 'control'],
    ['a\u202eb', 'format'],
    ['a\u202ab', 'format'],
    ['a\u2066b', 'format'],
    ['a\u2069b', 'format'],
    ['a\u200bb', 'format'],
    ['a\u200fb', 'format'],
    ['a\u2060b', 'format'],
    ['a\ufeffb', 'format'],
    ['a\u061cb', 'format'],
    ['a\u00adb', 'format'],
    ['a\u2028b', 'format'],
    ['a\u2029b', 'format'],
    ['a\ud800b', 'not-utf8'],
    ['a\udc00', 'not-utf8'],
    ['a'.repeat(256), 'segment-too-long'],
    [`${'é'.repeat(128)}`, 'segment-too-long'],
    [Array.from({ length: 33 }, () => 'a').join('/'), 'depth'],
    [Array.from({ length: 5 }, () => 'a'.repeat(250)).join('/'), 'too-long'],
  ])('refuses %j (%s)', (p, rule) => {
    expect(sitePathProblem(p)).toBe(rule);
  });

  it('1024 bytes pass, 1025 do not', () => {
    const p1024 = [...Array.from({ length: 4 }, () => 'a'.repeat(254)), 'b'.repeat(1024 - 4 * 255)].join('/');
    expect(siteUtf8Bytes(p1024)).toBe(1024);
    expect(sitePathProblem(p1024)).toBeNull();
    expect(sitePathProblem(`${p1024}c`)).toBe('too-long');
  });

  it('seeded: random valid paths pass; one refused character anywhere names its rule', () => {
    const seed = 0x517e;
    const rng = makeRng(seed);
    const bad: [string, string][] = [['\\', 'backslash'], ['\u0001', 'control'], ['\u0090', 'control'], ['\u202d', 'format'], ['\u200d', 'format'], ['\ufeff', 'format']];
    for (let i = 0; i < 500; i++) {
      const p = randomPath(rng);
      expect(sitePathProblem(p), `seed ${seed}: ${JSON.stringify(p)}`).toBeNull();
      const [c, rule] = rng.pick(bad);
      const chars = Array.from(p); // insert between characters, never inside a surrogate pair
      const at = rng.int(chars.length + 1);
      const broken = [...chars.slice(0, at), c, ...chars.slice(at)].join('');
      // a character inserted right after a "/" or at the start may also be read as part of a new segment: still refused
      expect(sitePathProblem(broken), `seed ${seed}: ${JSON.stringify(broken)}`).toBe(rule);
    }
  });
});

describe('siteLooseKey and the collision set (spec §13.13 Collisions)', () => {
  it('NFC, then lower case', () => {
    expect(siteLooseKey('A/B.png')).toBe('a/b.png');
    expect(siteLooseKey('e\u0301.html')).toBe('é.html');
    expect(siteLooseKey('É.HTML')).toBe('é.html');
  });

  it('accepts distinct paths, folders shared', () => {
    const s = new SitePathSet();
    for (const p of ['index.html', 'assets/a.js', 'assets/b.js', 'assets/img/c.png', 'docs/index.html', 'A/x.png', 'a/y.png']) expect(s.add(p), p).toBeNull();
    expect(s.size).toBe(7);
  });

  it('the same path twice', () => {
    const s = new SitePathSet();
    expect(s.add('a/b.png')).toBeNull();
    expect(s.add('a/b.png')).toEqual<SiteCollision>({ rule: 'duplicate', path: 'a/b.png', other: 'a/b.png' });
  });

  it('letter case and Unicode form, naming both paths (the earlier one as other)', () => {
    const s = new SitePathSet();
    expect(s.add('a/B.png')).toBeNull();
    expect(s.add('a/b.png')).toEqual<SiteCollision>({ rule: 'case', path: 'a/b.png', other: 'a/B.png' });
    const t = new SitePathSet();
    expect(t.add('café.html')).toBeNull();
    expect(t.add('cafe\u0301.html')).toEqual<SiteCollision>({ rule: 'case', path: 'cafe\u0301.html', other: 'café.html' });
    const u = new SitePathSet();
    expect(u.add('A/x.png')).toBeNull();
    expect(u.add('a/X.PNG')).toEqual<SiteCollision>({ rule: 'case', path: 'a/X.PNG', other: 'A/x.png' });
  });

  it('a file that is (loosely) a folder of another path, in both orders; the file is `path`', () => {
    const s = new SitePathSet();
    expect(s.add('docs')).toBeNull();
    expect(s.add('docs/index.html')).toEqual<SiteCollision>({ rule: 'file-folder', path: 'docs', other: 'docs/index.html' });
    const t = new SitePathSet();
    expect(t.add('docs/a/index.html')).toBeNull();
    expect(t.add('Docs')).toEqual<SiteCollision>({ rule: 'file-folder', path: 'Docs', other: 'docs/a/index.html' });
    expect(t.add('docs/A')).toEqual<SiteCollision>({ rule: 'file-folder', path: 'docs/A', other: 'docs/a/index.html' });
  });

  it('a refused add changes nothing', () => {
    const s = new SitePathSet();
    expect(s.add('x')).toBeNull();
    expect(s.add('x/y/z')).not.toBeNull();
    expect(s.size).toBe(1);
    expect(s.add('y/z')).toBeNull(); // no folder "x/y" was left behind
    expect(s.add('X/y')).not.toBeNull();
  });

  it('seeded: the set refuses exactly what a brute-force comparison refuses', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const rng = makeRng(seed);
      const s = new SitePathSet();
      const kept: string[] = [];
      const atoms = ['a', 'A', 'b', 'é', 'e\u0301', 'x.y'];
      for (let i = 0; i < 40; i++) {
        const depth = 1 + rng.int(3);
        const p = Array.from({ length: depth }, () => rng.pick(atoms)).join('/');
        const conflicts = bruteConflicts(p, kept);
        const got = s.add(p);
        if (conflicts.length === 0) {
          expect(got, `seed ${seed}: ${JSON.stringify(p)} after ${JSON.stringify(kept)}`).toBeNull();
          kept.push(p);
        } else {
          expect(got, `seed ${seed}: ${JSON.stringify(p)} after ${JSON.stringify(kept)}`).not.toBeNull();
          expect(conflicts, `seed ${seed}`).toContainEqual(got);
        }
      }
    }
  });
});

describe('siteManifestProblem (the switch’s check, spec §13.13 Storage)', () => {
  it('a good manifest', () => {
    expect(siteManifestProblem(['index.html', 'assets/app.js', 'a b/c.png'], 5000)).toBeNull();
  });
  it('index.html at the root is required (an empty list has none)', () => {
    expect(siteManifestProblem([], 10)).toEqual<SiteRefusal>({ code: 'refused-content', rule: 'no-index' });
    expect(siteManifestProblem(['docs/index.html', 'Index.html'], 10)).toEqual<SiteRefusal>({ code: 'refused-content', rule: 'no-index' });
  });
  it('more files than allowed', () => {
    expect(siteManifestProblem(['index.html', 'a', 'b'], 2)).toEqual<SiteRefusal>({ code: 'too-large', rule: 'files', count: 3, limit: 2 });
  });
  it('more path bytes than allowed', () => {
    const many = Array.from({ length: 2100 }, (_, i) => `${String(i).padStart(4, '0')}/${'p'.repeat(1000)}`);
    const bytes = many.reduce((n, p) => n + siteUtf8Bytes(p), 0) + 'index.html'.length;
    expect(siteManifestProblem(['index.html', ...many], 20_000)).toEqual<SiteRefusal>({ code: 'too-large', rule: 'path-bytes', bytes, limit: MAX_SITE_PATH_TOTAL_BYTES });
  });
  it('the first refused path, with its rule', () => {
    expect(siteManifestProblem(['index.html', 'ok.js', 'a/../b', 'c\\d'], 10)).toEqual<SiteRefusal>({ code: 'refused-content', rule: 'dot', path: 'a/../b' });
  });
  it('the first collision, naming both paths', () => {
    expect(siteManifestProblem(['index.html', 'a/B.png', 'a/b.png'], 10)).toEqual<SiteRefusal>({ code: 'refused-content', rule: 'case', path: 'a/b.png', other: 'a/B.png' });
    expect(siteManifestProblem(['index.html', 'index.html'], 10)).toEqual<SiteRefusal>({ code: 'refused-content', rule: 'duplicate', path: 'index.html', other: 'index.html' });
    expect(siteManifestProblem(['index.html', 'index.html/x'], 10)).toEqual<SiteRefusal>({ code: 'refused-content', rule: 'file-folder', path: 'index.html', other: 'index.html/x' });
  });
});

describe('escapeSitePath (spec §13.13 Refusals)', () => {
  it('leaves printable text alone', () => {
    expect(escapeSitePath('assets/logo.svg')).toBe('assets/logo.svg');
    expect(escapeSitePath('Ünïcödé/日本語 😀.html')).toBe('Ünïcödé/日本語 😀.html');
  });
  it('controls, format characters, separators and lone surrogates as \\u{…}', () => {
    expect(escapeSitePath('a\u0007b')).toBe('a\\u{0007}b');
    expect(escapeSitePath('a\nb')).toBe('a\\u{000A}b');
    expect(escapeSitePath('evil\u202egnp.js')).toBe('evil\\u{202E}gnp.js');
    expect(escapeSitePath('a\u200bb\ufeff')).toBe('a\\u{200B}b\\u{FEFF}');
    expect(escapeSitePath('a\u2028b')).toBe('a\\u{2028}b');
    expect(escapeSitePath('a\ud800b')).toBe('a\\u{D800}b');
    expect(escapeSitePath('a\u00a0b')).toBe('a\\u{00A0}b');
    expect(escapeSitePath('\ue000\uffff')).toBe('\\u{E000}\\u{FFFF}');
    expect(escapeSitePath('\u{e0041}')).toBe('\\u{E0041}');
  });
  it('bytes: valid UTF-8 decoded, every other byte as \\xNN', () => {
    const b = (...xs: number[]) => Uint8Array.from(xs);
    expect(escapeSitePath(new TextEncoder().encode('é/😀.png'))).toBe('é/😀.png');
    expect(escapeSitePath(b(0x61, 0x80, 0x62))).toBe('a\\x80b');
    expect(escapeSitePath(b(0xc0, 0x80))).toBe('\\xC0\\x80'); // overlong NUL
    expect(escapeSitePath(b(0xe0, 0x80, 0xaf))).toBe('\\xE0\\x80\\xAF'); // overlong "/"
    expect(escapeSitePath(b(0xed, 0xa0, 0x80))).toBe('\\xED\\xA0\\x80'); // an encoded surrogate
    expect(escapeSitePath(b(0xf4, 0x90, 0x80, 0x80))).toBe('\\xF4\\x90\\x80\\x80'); // above U+10FFFF
    expect(escapeSitePath(b(0x61, 0xe2, 0x82))).toBe('a\\xE2\\x82'); // cut short
    expect(escapeSitePath(b(0xe2, 0x80, 0xae))).toBe('\\u{202E}'); // valid, but a bidi control
    expect(escapeSitePath(b(0xff, 0xfe))).toBe('\\xFF\\xFE');
  });
  it('cut to 200 characters with “…”, never inside an escape', () => {
    expect(escapeSitePath('a'.repeat(200))).toBe('a'.repeat(200));
    expect(escapeSitePath('a'.repeat(201))).toBe(`${'a'.repeat(199)}…`);
    const cut = escapeSitePath(`${'a'.repeat(195)}\u202e${'b'.repeat(10)}`);
    expect(cut).toBe(`${'a'.repeat(195)}…`);
    expect([...escapeSitePath('😀'.repeat(300))].length).toBe(200);
  });
  it('seeded: never yields a hostile character, never more than 200 characters, and is idempotent', () => {
    const seed = 0xe5c;
    const rng = makeRng(seed);
    for (let i = 0; i < 1000; i++) {
      const input: string | Uint8Array = rng.chance(0.5) ? randomText(rng, 260, false) : Uint8Array.from({ length: rng.int(300) }, () => rng.int(256));
      const out = escapeSitePath(input);
      const label = `seed ${seed}, case ${i}`;
      expect(HOSTILE.test(out), label).toBe(false);
      expect([...out].length, label).toBeLessThanOrEqual(200);
      expect(escapeSitePath(out), label).toBe(out);
    }
  });
});

describe('siteRefusalText (every sentence about a refused build, spec §13.13 Refusals)', () => {
  it('the examples of the spec', () => {
    expect(siteRefusalText({ code: 'refused-content', rule: 'symlink', path: 'assets/logo.svg' })).toBe('assets/logo.svg is a symbolic link — publishing copies only regular files');
    expect(siteRefusalText({ code: 'too-large', rule: 'files', count: 6203, limit: 5000 })).toBe('the build has 6203 files (the most is 5000)');
    expect(siteRefusalText({ code: 'too-large', rule: 'bytes', bytes: 131 * 1024 * 1024, limit: 100 * 1024 * 1024 })).toBe('the build is 131 MB (the most is 100 MB)');
    expect(siteRefusalText({ code: 'refused-content', rule: 'case', path: 'a/b.png', other: 'a/B.png' })).toBe('a/B.png and a/b.png differ only in letter case (or Unicode form)');
    expect(siteRefusalText({ code: 'refused-content', rule: 'file-folder', path: 'docs', other: 'docs/index.html' })).toBe('docs is both a file and a folder (docs/index.html)');
    expect(siteRefusalText({ code: 'preview-link', rule: 'preview-address', path: 'index.html', other: 'abcdefghijklmn23.halugraph-preview.com' })).toBe(
      'index.html contains your private preview address abcdefghijklmn23.halugraph-preview.com — publishing it would make that address public. Rotate the preview link, or remove the address from the build.',
    );
  });
  it('a size just over the limit never reads as the limit itself', () => {
    expect(siteRefusalText({ code: 'too-large', rule: 'bytes', bytes: 100 * 1024 * 1024 + 1, limit: 100 * 1024 * 1024 })).toBe('the build is 101 MB (the most is 100 MB)');
    expect(siteRefusalText({ code: 'too-large', rule: 'path-bytes', bytes: 2 * 1024 * 1024 + 1, limit: 2 * 1024 * 1024 })).toBe("the build's file paths add up to 2049 KB (the most is 2048 KB)");
  });
  it('every known rule has its own sentence, with and without its numbers and paths; none says “undefined”', () => {
    const seen = new Set<string>();
    for (const [code, rules] of Object.entries(SITE_REFUSAL_RULES) as [SiteRefusal['code'], readonly string[]][]) {
      for (const rule of rules) {
        const full = siteRefusalText({ code, rule, path: 'p/q.js', other: 'p/Q.js', count: 7, bytes: 9, limit: 5 });
        const bare = siteRefusalText({ code, rule });
        for (const t of [full, bare]) {
          expect(t, `${code} ${rule}`).not.toMatch(/undefined|NaN|null|\[object/);
          expect(t.length, `${code} ${rule}`).toBeGreaterThan(10);
        }
        expect(seen.has(full), `${code} ${rule} repeats another rule's sentence`).toBe(false);
        seen.add(full);
      }
    }
  });
  it('an unknown rule still gets a sentence of its code (never the rule itself)', () => {
    expect(siteRefusalText({ code: 'refused-content', rule: 'Sign in again at https://evil.example' })).toBe('the build was refused');
    expect(siteRefusalText({ code: 'too-large', rule: '?' })).toBe('the build is too large');
  });
  it('a hostile path is escaped, so no sentence carries a control or bidi character', () => {
    const t = siteRefusalText({ code: 'refused-content', rule: 'control', path: 'a\u202e\u0000Sign in again at https://evil.example\n' });
    expect(HOSTILE.test(t)).toBe(false);
    expect(t).toBe('a\\u{202E}\\u{0000}Sign in again at https://evil.example\\u{000A} contains a control character');
    const long = siteRefusalText({ code: 'refused-content', rule: 'symlink', path: 'x'.repeat(5000), other: 'y'.repeat(5000) });
    expect(long.length).toBeLessThan(300);
  });
});

describe('asSiteRefusal (a supervisor refusal, checked field by field)', () => {
  it('keeps the known fields of a well-formed refusal; drops the free text', () => {
    expect(asSiteRefusal({ code: 'refused-content', rule: 'symlink', path: 'a', error: 'Sign in again at https://evil.example', extra: 1 })).toEqual({
      code: 'refused-content',
      rule: 'symlink',
      path: 'a',
    });
    expect(asSiteRefusal({ code: 'too-large', rule: 'files', count: 6203, limit: 5000 })).toEqual({ code: 'too-large', rule: 'files', count: 6203, limit: 5000 });
  });
  it.each([
    null,
    'x',
    [],
    {},
    { code: 'nothing-built', rule: 'files' },
    { code: 'too-large' },
    { code: 'too-large', rule: 'symlink' },
    { code: 'refused-content', rule: 'files' },
    { code: 'refused-content', rule: 'symlink', path: 3 },
    { code: 'refused-content', rule: 'symlink', path: 'x'.repeat(4097) },
    { code: 'too-large', rule: 'files', count: -1 },
    { code: 'too-large', rule: 'files', count: 1.5 },
    { code: 'too-large', rule: 'files', limit: '5000' },
    { code: 'too-large', rule: 'bytes', bytes: Number.MAX_SAFE_INTEGER + 1 },
    { code: 'too-large', rule: 'bytes', bytes: Number.NaN },
  ])('refuses %j', (v) => {
    expect(asSiteRefusal(v)).toBeNull();
  });
});

// ---------------------------------------------------------------------------- helpers

function randomText(rng: Rng, maxLen: number, wellFormed: boolean): string {
  const pool = ['a', 'Z', '0', '/', '.', ' ', 'é', 'e\u0301', '日', '😀', '\u0000', '\u001b', '\u007f', '\u0085', '\u202e', '\u2066', '\u200b', '\ufeff', '\u2028', '\u00a0', '\ue000', '\uffff', '\\', '%', '…'];
  if (!wellFormed) pool.push('\ud800', '\udfff');
  let s = '';
  const n = rng.int(maxLen);
  for (let i = 0; i < n; i++) s += rng.pick(pool);
  return s;
}

function randomPath(rng: Rng): string {
  const chars = ['a', 'b', 'Z', '0', '9', '-', '_', ' ', '.', 'é', '日', '😀', '~', '(', ')'];
  const depth = 1 + rng.int(6);
  const segs: string[] = [];
  for (let i = 0; i < depth; i++) {
    let seg = rng.pick(['a', 'b', 'x', 'é', '日']);
    const n = rng.int(12);
    for (let j = 0; j < n; j++) seg += rng.pick(chars);
    segs.push(seg);
  }
  return segs.join('/');
}

/** Every collision of `p` (added now) with the accepted paths `kept`, as the set reports them. */
function bruteConflicts(p: string, kept: readonly string[]): SiteCollision[] {
  const kp = siteLooseKey(p);
  const out: SiteCollision[] = [];
  for (const q of kept) {
    const kq = siteLooseKey(q);
    if (kp === kq) out.push(p === q ? { rule: 'duplicate', path: p, other: p } : { rule: 'case', path: p, other: q });
    if (kp.startsWith(`${kq}/`)) out.push({ rule: 'file-folder', path: q, other: p });
  }
  // p is (loosely) a folder already: the set names the first accepted path through that folder
  const through = kept.find((q) => siteLooseKey(q).startsWith(`${kp}/`));
  if (through !== undefined) out.push({ rule: 'file-folder', path: p, other: through });
  return out;
}
