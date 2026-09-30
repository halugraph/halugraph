import {
  acceptsMime,
  addAttachments,
  assetFileName,
  attachmentKind,
  defaultAttachmentRole,
  isAssetPath,
  looseAssetKey,
  moveAttachment,
  nodeTypeForMime,
  referencedAssets,
  removeAttachment,
  sanitizeAssetName,
  suggestAttachmentName,
  unusedAssets,
  updateAttachment,
} from './attachments';
import type { AssetInfo, Attachment, AttachmentHint, GraphDoc, GraphNode, NodeTypeDef } from './types';
import { cpuMs, deepFreeze, makeRng, mkGraph, mkNode, rawWire, type Rng } from './testHelpers';
import { parseGraphYaml } from './yaml';
import { coerceGraphNode } from './coerce';

const H = '3f9a2c1be07d44aa';
const SHA = `${H}${'0'.repeat(48)}`;
const file = (name: string, hash = H) => `assets/${hash}-${name}`;
const att = (name: string, rest: Partial<Attachment> = {}): Attachment => ({ file: file(name.replace(/\s/g, '-')), name, role: 'reference', ...rest });

/** UTF-8 byte length (test-side, independent of the implementation). */
const utf8 = (s: string) => new TextEncoder().encode(s).length;
const codePoints = (s: string) => Array.from(s).length;

function def(hint?: AttachmentHint): NodeTypeDef {
  const d: NodeTypeDef = { function: 'f', approach: '', deliverables: '', preconditions: '' };
  if (hint) d.attachments = hint;
  return d;
}

// ---------------------------------------------------------------------------
// sanitizeAssetName
// ---------------------------------------------------------------------------

describe('sanitizeAssetName', () => {
  it.each([
    ['layout.png', 'layout.png'],
    ['Layout Sketch.PNG', 'Layout-Sketch.png'],
    ['  my  photo .JPG ', 'my-photo.jpg'],
    ['archive.tar.GZ', 'archive.tar.gz'],
    ['Version 2.0 Final', 'Version-2.0-Final'],
    ['a..b.png', 'a.b.png'],
    ['a - - b.wav', 'a-b.wav'],
    ['snake_case_name.txt', 'snake_case_name.txt'],
    ['a%2e%2e.png', 'a-2e-2e.png'],
    ['tab\there\nnew.png', 'tab-here-new.png'],
    ['nul\u0000byte.png', 'nul-byte.png'],
    ['x.ΠΝΓ', 'x.πνγ'],
  ])('%j → %j', (input, expected) => {
    expect(sanitizeAssetName(input)).toBe(expected);
  });

  it('keeps letters and digits of any script (NFC-normalized)', () => {
    expect(sanitizeAssetName('日本語 スケッチ.png')).toBe('日本語-スケッチ.png');
    expect(sanitizeAssetName('Ελληνικά.txt')).toBe('Ελληνικά.txt');
    expect(sanitizeAssetName('Звук №5.ogg')).toBe('Звук-5.ogg');
    expect(sanitizeAssetName('صوت.mp3')).toBe('صوت.mp3');
    expect(sanitizeAssetName('हिन्दी.wav')).toBe('हिन्दी.wav'); // combining vowel signs survive
    expect(sanitizeAssetName('cafe\u0301.png')).toBe('caf\u00e9.png'); // NFD (macOS) → NFC
    expect(sanitizeAssetName('٣٤.csv')).toBe('٣٤.csv'); // Arabic-Indic digits
  });

  it('turns everything that is not a letter, digit, ".", "_" or "-" into "-" (emoji, punctuation, look-alikes, format characters)', () => {
    expect(sanitizeAssetName('my 🎉 party!.png')).toBe('my-party.png');
    expect(sanitizeAssetName('a\u2215b.png')).toBe('a-b.png'); // division slash
    expect(sanitizeAssetName('a\uff0e\uff0eb.png')).toBe('a-b.png'); // fullwidth full stops
    expect(sanitizeAssetName('evil\u202egnp.exe')).toBe('evil-gnp.exe'); // RTL override
    expect(sanitizeAssetName('zero\u200bwidth.txt')).toBe('zero-width.txt');
    expect(sanitizeAssetName('a:b*c?d"e<f>g|h.txt')).toBe('a-b-c-d-e-f-g-h.txt');
  });

  it('uses the last path segment of a path (both separators)', () => {
    expect(sanitizeAssetName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeAssetName('C:\\Users\\me\\Desktop\\shot 1.png')).toBe('shot-1.png');
    expect(sanitizeAssetName('dir/sub/')).toBe('sub');
    expect(sanitizeAssetName('/')).toBe('file');
  });

  it('"file" when nothing usable is left, keeping the extension', () => {
    expect(sanitizeAssetName('')).toBe('file');
    expect(sanitizeAssetName('   ')).toBe('file');
    expect(sanitizeAssetName('!!!')).toBe('file');
    expect(sanitizeAssetName('...')).toBe('file');
    expect(sanitizeAssetName('🎉🎉')).toBe('file');
    expect(sanitizeAssetName('🎉🎉.png')).toBe('file.png');
    // a leading dot is a dot file, not an extension
    expect(sanitizeAssetName('.gitignore')).toBe('gitignore');
    expect(sanitizeAssetName('..png')).toBe('png');
  });

  it('prefixes Windows-reserved device names (any case, with or without extensions)', () => {
    expect(sanitizeAssetName('CON')).toBe('_CON');
    expect(sanitizeAssetName('con.txt')).toBe('_con.txt');
    expect(sanitizeAssetName('nul.tar.gz')).toBe('_nul.tar.gz');
    expect(sanitizeAssetName('Aux.png')).toBe('_Aux.png');
    expect(sanitizeAssetName('PRN')).toBe('_PRN');
    expect(sanitizeAssetName('COM1.png')).toBe('_COM1.png');
    expect(sanitizeAssetName('lpt9')).toBe('_lpt9');
    expect(sanitizeAssetName('console.png')).toBe('console.png');
    expect(sanitizeAssetName('com10.png')).toBe('com10.png');
    expect(sanitizeAssetName('icon.con')).toBe('icon.con');
  });

  it('never produces "__proto__"', () => {
    expect(sanitizeAssetName('__proto__')).not.toBe('__proto__');
    expect(sanitizeAssetName('__proto__')).toBe('___proto__');
    expect(sanitizeAssetName('  __proto__ ')).toBe('___proto__');
    expect(sanitizeAssetName('dir/__proto__')).toBe('___proto__');
    expect(sanitizeAssetName('__proto__.png')).toBe('__proto__.png');
  });

  it('caps at 80 characters, keeping the extension', () => {
    const long = sanitizeAssetName(`${'a'.repeat(200)}.png`);
    expect(long).toBe(`${'a'.repeat(76)}.png`);
    expect(sanitizeAssetName('b'.repeat(300))).toBe('b'.repeat(80));
    // a cut that ends in a separator is trimmed
    expect(sanitizeAssetName(`${'a'.repeat(75)}-bcd.png`)).toBe(`${'a'.repeat(75)}.png`);
  });

  it('also caps the UTF-8 size (file systems count bytes): at most 200 bytes', () => {
    const cjk = sanitizeAssetName(`${'漢'.repeat(100)}.png`);
    expect(cjk.endsWith('.png')).toBe(true);
    expect(utf8(cjk)).toBeLessThanOrEqual(200);
    expect(cjk).toBe(`${'漢'.repeat(65)}.png`);
    const astral = sanitizeAssetName('𠀀'.repeat(100)); // 4-byte letters (CJK extension B)
    expect(utf8(astral)).toBeLessThanOrEqual(200);
    expect(astral).toBe('𠀀'.repeat(50));
    expect(astral.includes('\ufffd')).toBe(false);
  });

  it('stays idempotent when the cut leaves a short ".XYZ" tail that a second pass would read as the extension', () => {
    const input = `${'a'.repeat(70)}.ABCDEFGHIJKLMNOPQRSTU`; // 21 letters: not an extension before the cut
    const out = sanitizeAssetName(input);
    expect(out).toBe(`${'a'.repeat(70)}.abcdefghi`);
    expect(sanitizeAssetName(out)).toBe(out);
  });

  it('stays idempotent when the cut leaves "-.x" (a separator before an extension-like tail) — review, seed 16083', () => {
    const input = '<.sketch.png<.sketch.png\uff71CON\u0130' + 'A'.repeat(50) + '\u202e.png\u0e31';
    const out = sanitizeAssetName(input);
    expect(sanitizeAssetName(out)).toBe(out);
    expect(out).not.toMatch(/-\.[^.]*$/);
    expect(isAssetPath(`assets/${H}-${out}`)).toBe(true);
  });

  it('a long "extension" (more than 16 characters or with other characters) is part of the name', () => {
    expect(sanitizeAssetName('x.ABCDEFGHIJKLMNOPQ')).toBe('x.ABCDEFGHIJKLMNOPQ');
    expect(sanitizeAssetName('x.ABCDEFGHIJKLMNOP')).toBe('x.abcdefghijklmnop');
  });

  it('property: output shape, idempotence, caps (seeded)', () => {
    const POOL = ['a', 'Z', '0', '9', '.', '..', '-', '_', ' ', '/', '\\', '%', '日', 'é', 'e\u0301', '🎉', '\u0000', '\n', '\u202e', '\u200b', 'CON', 'nul', '__proto__', '.PNG', '.sketch.png', 'ΣΑ', '漢', '𠀀', ':', '*', '?', 'x'.repeat(40), '\u0e31', '\u0301', '\ud800', 'ß', 'İ', 'ﬁ', '\uff0e', '\u2215', 'A'.repeat(50)];
    for (let seed = 1; seed <= 3000; seed++) {
      const rng = makeRng(seed);
      let s = '';
      for (let i = rng.int(12); i > 0; i--) s += rng.pick(POOL);
      const out = sanitizeAssetName(s);
      const ctx = `seed ${seed}: ${JSON.stringify(s)} → ${JSON.stringify(out)}`;
      expect(out, ctx).toMatch(/^[\p{L}\p{M}\p{N}._-]+$/u);
      expect(out.includes('..'), ctx).toBe(false);
      expect(out, ctx).not.toMatch(/^[.-]|[.-]$/);
      expect(codePoints(out), ctx).toBeLessThanOrEqual(80);
      expect(utf8(out), ctx).toBeLessThanOrEqual(200);
      expect(out, ctx).not.toBe('__proto__');
      expect(out.split('.')[0], ctx).not.toMatch(/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i);
      expect(sanitizeAssetName(out), `${ctx} (idempotent)`).toBe(out);
      expect(isAssetPath(assetFileName(SHA, s)), ctx).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// assetFileName / isAssetPath
// ---------------------------------------------------------------------------

describe('assetFileName', () => {
  it('is assets/<first 16 hex of the sha256>-<sanitized name>', () => {
    expect(assetFileName(SHA, 'Layout Sketch.PNG')).toBe(`assets/${H}-Layout-Sketch.png`);
    expect(assetFileName(SHA.toUpperCase(), 'x.wav')).toBe(`assets/${H}-x.wav`);
    expect(assetFileName(SHA, '')).toBe(`assets/${H}-file`);
  });

  it('rejects something that is not a sha256 hex digest (a programming error)', () => {
    expect(() => assetFileName('xyz', 'a.png')).toThrow(/sha256/);
    expect(() => assetFileName('3f9a2c1b', 'a.png')).toThrow(/sha256/);
    expect(() => assetFileName('../../../../../../../../x', 'a.png')).toThrow(/sha256/);
  });
});

describe('isAssetPath', () => {
  it.each([
    `assets/${H}-layout-sketch.svg`,
    `assets/${H}-a`,
    `assets/0000000000000000-x.sketch.png`,
    `assets/${H}-日本語-スケッチ.png`,
    `assets/${H}-हिन्दी.wav`,
    `assets/${H}-___proto__`,
    `assets/${H}-_CON.txt`,
    `assets/${H}-a_b-c.d.e`,
  ])('accepts %j', (p) => {
    expect(isAssetPath(p)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['the folder', 'assets/'],
    ['no name', `assets/${H}-`],
    ['no hash', 'assets/layout.png'],
    ['short hash', 'assets/3f9a2c1be07d44a-x.png'],
    ['long hash', 'assets/3f9a2c1be07d44aab-x.png'],
    ['upper-case hash', `assets/${H.toUpperCase()}-x.png`],
    ['traversal', 'assets/../x'],
    ['traversal in the name', `assets/${H}-../../x`],
    ['double dot in the name', `assets/${H}-a..b`],
    ['a subfolder', `assets/sub/${H}-x.png`],
    ['a slash in the name', `assets/${H}-a/b.png`],
    ['backslash separator', `assets\\${H}-x.png`],
    ['backslash in the name', `assets/${H}-a\\b.png`],
    ['absolute', `/assets/${H}-x.png`],
    ['dot-slash', `./assets/${H}-x.png`],
    ['windows absolute', `C:\\assets\\${H}-x.png`],
    ['url', `file:///assets/${H}-x.png`],
    ['other folder', `graphs/${H}-x.png`],
    ['folder case', `Assets/${H}-x.png`],
    ['trailing slash', `assets/${H}-x.png/`],
    ['trailing dot', `assets/${H}-x.`],
    ['leading dot name', `assets/${H}-.x`],
    ['leading dash name', `assets/${H}--x`],
    ['percent-encoded dots', `assets/${H}-%2e%2e`],
    ['percent-encoded slash', `assets/${H}-a%2Fb`],
    ['NUL', `assets/${H}-x\u0000.png`],
    ['newline', `assets/${H}-x.png\n`],
    ['space', `assets/${H}-a b.png`],
    ['leading space', ` assets/${H}-x.png`],
    ['RTL override', `assets/${H}-evil\u202egnp.exe`],
    ['zero-width space', `assets/${H}-a\u200bb`],
    ['fullwidth dots', `assets/${H}-\uff0e\uff0e`],
    ['colon (NTFS stream)', `assets/${H}-x.png:evil`],
    ['too long for a file system', `assets/${H}-${'a'.repeat(240)}`],
  ])('rejects %s', (_, p) => {
    expect(isAssetPath(p)).toBe(false);
  });

  it('rejects non-strings', () => {
    for (const v of [null, undefined, 42, {}, ['assets/x'], true]) expect(isAssetPath(v as unknown as string)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// attachmentKind / acceptsMime / defaultAttachmentRole
// ---------------------------------------------------------------------------

describe('attachmentKind', () => {
  it.each([
    [{ mime: 'image/png', file: file('shot.png') }, 'image'],
    [{ mime: 'image/svg+xml' }, 'image'],
    [{ mime: 'IMAGE/JPEG' }, 'image'],
    [{ mime: 'image/png', file: file('layout.sketch.png') }, 'sketch'],
    [{ file: file('layout.sketch.png') }, 'sketch'],
    [{ mime: 'image/png', file: 'assets/0000000000000000-Layout.Sketch.PNG' }, 'sketch'],
    [{ mime: 'text/plain', file: file('notes.sketch.png') }, 'text'],
    [{ mime: 'audio/webm;codecs=opus' }, 'audio'],
    [{ mime: 'audio/mpeg' }, 'audio'],
    [{ mime: 'video/mp4' }, 'video'],
    [{ mime: 'application/pdf' }, 'pdf'],
    [{ mime: 'text/csv' }, 'text'],
    [{ mime: 'text/markdown; charset=utf-8' }, 'text'],
    [{ mime: 'application/json' }, 'text'],
    [{ mime: 'application/ld+json' }, 'text'],
    [{ mime: 'application/xml' }, 'text'],
    [{ mime: 'application/x-yaml' }, 'text'],
    [{ mime: 'application/javascript' }, 'text'],
    [{ mime: 'application/zip' }, 'other'],
    [{ mime: 'font/woff2' }, 'other'],
    [{}, 'other'],
    [{ mime: '' }, 'other'],
  ] as [{ mime?: string; file?: string }, string][])('%j → %s', (a, kind) => {
    expect(attachmentKind(a)).toBe(kind);
  });

  it('falls back to the file extension when the MIME type is missing or generic', () => {
    expect(attachmentKind({ file: file('a.JPG') })).toBe('image');
    expect(attachmentKind({ file: file('a.webp'), mime: 'application/octet-stream' })).toBe('image');
    expect(attachmentKind({ file: file('a.wav') })).toBe('audio');
    expect(attachmentKind({ file: file('a.mp3') })).toBe('audio');
    expect(attachmentKind({ file: file('a.webm') })).toBe('video');
    expect(attachmentKind({ file: file('a.mov') })).toBe('video');
    expect(attachmentKind({ file: file('a.pdf') })).toBe('pdf');
    expect(attachmentKind({ file: file('data.csv') })).toBe('text');
    expect(attachmentKind({ file: file('shader.glsl') })).toBe('text');
    expect(attachmentKind({ file: file('a.bin') })).toBe('other');
    expect(attachmentKind({ file: file('noext') })).toBe('other');
  });

  it('MIDI is a score, not a sound the browser plays: never the audio kind (no waveform, no play button)', () => {
    for (const mime of ['audio/midi', 'audio/x-midi', 'AUDIO/MIDI; charset=binary', 'audio/mid', 'audio/sp-midi']) expect(attachmentKind({ mime }), mime).toBe('other');
    for (const f of ['groove.mid', 'groove.MIDI']) expect(attachmentKind({ file: file(f) }), f).toBe('other');
    expect(attachmentKind({ file: file('groove.mid'), mime: 'application/octet-stream' })).toBe('other');
    expect(attachmentKind({ mime: 'audio/mpeg' })).toBe('audio');
  });
});

describe('acceptsMime', () => {
  const hint = (...accepts: string[]): AttachmentHint => ({ accepts });

  it('matches wildcards and exact types, case-insensitively, ignoring parameters', () => {
    expect(acceptsMime(hint('audio/*'), 'audio/webm')).toBe(true);
    expect(acceptsMime(hint('audio/*'), 'Audio/WebM;codecs=opus')).toBe(true);
    expect(acceptsMime(hint('audio/*'), 'video/webm')).toBe(false);
    expect(acceptsMime(hint('text/csv', 'application/json'), 'application/json')).toBe(true);
    expect(acceptsMime(hint('text/csv', 'application/json'), 'text/plain')).toBe(false);
    expect(acceptsMime(hint(' TEXT/CSV '), 'text/csv')).toBe(true);
    expect(acceptsMime(hint('*/*'), 'application/zip')).toBe(true);
    expect(acceptsMime(hint('*'), 'application/zip')).toBe(true);
    expect(acceptsMime(hint('image/svg+xml'), 'image/svg+xml')).toBe(true);
    expect(acceptsMime(hint('image/*'), 'image')).toBe(false);
    expect(acceptsMime(hint('audio/'), 'audio/x')).toBe(false);
  });

  it('is false without a hint, without accepts, or without a MIME type', () => {
    expect(acceptsMime(undefined, 'audio/webm')).toBe(false);
    expect(acceptsMime({}, 'audio/webm')).toBe(false);
    expect(acceptsMime(hint(), 'audio/webm')).toBe(false);
    expect(acceptsMime(hint('*/*'), '')).toBe(false);
    expect(acceptsMime(hint('audio/*'), undefined as unknown as string)).toBe(false);
    expect(acceptsMime({ accepts: 'audio/*' as unknown as string[] }, 'audio/webm')).toBe(false);
  });
});

describe('defaultAttachmentRole', () => {
  it('embed only when the hint says embed AND accepts the type', () => {
    const audio = def({ accepts: ['audio/*'], role: 'embed', hint: 'The sound to play' });
    expect(defaultAttachmentRole(audio, 'audio/webm')).toBe('embed');
    expect(defaultAttachmentRole(audio, 'image/png')).toBe('reference');
    expect(defaultAttachmentRole(def({ accepts: ['image/*'], role: 'reference' }), 'image/png')).toBe('reference');
    expect(defaultAttachmentRole(def({ role: 'embed' }), 'image/png')).toBe('reference');
    expect(defaultAttachmentRole(def(), 'image/png')).toBe('reference');
    expect(defaultAttachmentRole(null, 'image/png')).toBe('reference');
    expect(defaultAttachmentRole(undefined, 'image/png')).toBe('reference');
  });
});

// ---------------------------------------------------------------------------
// suggestAttachmentName
// ---------------------------------------------------------------------------

describe('suggestAttachmentName', () => {
  const node = (...names: string[]): GraphNode => mkNode('n', 't', [], [], names.length ? { attachments: names.map((n) => att(n)) } : {});

  it('returns the base when it is free', () => {
    expect(suggestAttachmentName(node(), 'layout.png')).toBe('layout.png');
    expect(suggestAttachmentName(node('other.png'), 'layout sketch')).toBe('layout sketch');
  });

  it('strips the content-address prefix (and the folder)', () => {
    expect(suggestAttachmentName(node(), `${H}-layout.png`)).toBe('layout.png');
    expect(suggestAttachmentName(node(), `assets/${H}-layout.png`)).toBe('layout.png');
    expect(suggestAttachmentName(node(), 'deadbeef-layout.png')).toBe('deadbeef-layout.png');
  });

  it('makes the name unique (case-insensitively) with " 2", " 3" … before the extension', () => {
    expect(suggestAttachmentName(node('layout.png'), 'layout.png')).toBe('layout 2.png');
    expect(suggestAttachmentName(node('Layout.PNG'), 'layout.png')).toBe('layout 2.png');
    expect(suggestAttachmentName(node('layout.png', 'layout 2.png'), 'layout.png')).toBe('layout 3.png');
    expect(suggestAttachmentName(node('sketch'), 'sketch')).toBe('sketch 2');
    expect(suggestAttachmentName(node('a.tar.gz'), 'a.tar.gz')).toBe('a.tar 2.gz');
  });

  it('trims, keeps one line, never empty, never "__proto__"', () => {
    expect(suggestAttachmentName(node(), '  x.png  ')).toBe('x.png');
    expect(suggestAttachmentName(node(), 'two\nlines\r\n.png')).toBe('two lines .png');
    expect(suggestAttachmentName(node(), '')).toBe('attachment');
    expect(suggestAttachmentName(node('attachment'), '   ')).toBe('attachment 2');
    expect(suggestAttachmentName(node(), '__proto__')).toBe('__proto__ 2');
    expect(suggestAttachmentName(node(), `${H}-`)).toBe('attachment');
  });

  it('keeps unicode', () => {
    expect(suggestAttachmentName(node('スケッチ.png'), 'スケッチ.png')).toBe('スケッチ 2.png');
  });

  it('NFC and NFD spellings are the same name (ctx.attachment matches them alike)', () => {
    expect(suggestAttachmentName(node('caf\u00e9.png'), 'cafe\u0301.png')).toBe('cafe\u0301 2.png');
    expect(suggestAttachmentName(node('cafe\u0301'), 'CAF\u00c9')).toBe('CAF\u00c9 2');
  });
});

// ---------------------------------------------------------------------------
// ops
// ---------------------------------------------------------------------------

function fixture(): GraphDoc {
  const g = mkGraph([
    mkNode('a', 'media/image', [], ['element'], { attachments: [att('photo.png', { role: 'embed', mime: 'image/png' }), att('notes', { description: 'd' })] }),
    mkNode('b', 'ui/label', ['text'], ['element']),
    mkNode('a', 'shadow', [], []), // a shadowed duplicate id (hand-edited)
  ]);
  return deepFreeze(rawWire(g, ['a.element', 'b.text']));
}

describe('addAttachments', () => {
  it('appends to a node without attachments; other nodes stay shared', () => {
    const g = fixture();
    const next = addAttachments(g, 'b', [att('x.png', { mime: 'image/png' })]);
    expect(next).not.toBe(g);
    expect(next.nodes[1].attachments).toEqual([att('x.png', { mime: 'image/png' })]);
    expect(next.nodes[0]).toBe(g.nodes[0]);
    expect(next.nodes[2]).toBe(g.nodes[2]);
    expect(next.nodes[1].outputs).toEqual(g.nodes[1].outputs);
  });

  it('appends after existing attachments and makes names unique (against the node and the batch)', () => {
    const g = fixture();
    const next = addAttachments(g, 'a', [att('Photo.png'), att('photo.png'), att('new')]);
    expect(next.nodes[0].attachments!.map((x) => x.name)).toEqual(['photo.png', 'notes', 'Photo 2.png', 'photo 3.png', 'new']);
    expect(next.nodes[2]).toBe(g.nodes[2]); // the first node with the id is the target
  });

  it('derives a missing / empty name from the file; normalizes the role; keeps mime, description, extra', () => {
    const g = fixture();
    const next = addAttachments(g, 'b', [
      { file: file('Layout-Sketch.png') } as Attachment,
      { file: file('x.wav'), name: '   ', role: 'bogus' as 'embed', mime: 'audio/wav', description: 'a beat', extra: { bpm: 120 } },
    ]);
    expect(next.nodes[1].attachments).toEqual([
      { file: file('Layout-Sketch.png'), name: 'Layout-Sketch.png', role: 'reference' },
      { file: file('x.wav'), name: 'x.wav', role: 'reference', mime: 'audio/wav', description: 'a beat', extra: { bpm: 120 } },
    ]);
  });

  it('trims names and files', () => {
    const next = addAttachments(fixture(), 'b', [{ file: `  ${file('a.png')} `, name: ' A ', role: 'embed' }]);
    expect(next.nodes[1].attachments).toEqual([{ file: file('a.png'), name: 'A', role: 'embed' }]);
  });

  it('skips malformed items; nothing valid → same reference', () => {
    const g = fixture();
    const junk = [null, 5, 'assets/x', { name: 'no file' }, { file: '' }, { file: 7 }] as unknown as Attachment[];
    expect(addAttachments(g, 'b', junk)).toBe(g);
    expect(addAttachments(g, 'b', [])).toBe(g);
    expect(addAttachments(g, 'nope', [att('x')])).toBe(g);
    const next = addAttachments(g, 'b', [...junk, att('ok')]);
    expect(next.nodes[1].attachments!.map((x) => x.name)).toEqual(['ok']);
  });

  it('never mutates the items it was given', () => {
    const item = deepFreeze(att('x', { extra: { deep: { a: [1] } } }));
    const next = addAttachments(fixture(), 'b', [item]);
    expect(next.nodes[1].attachments![0]).toEqual(item);
    expect(next.nodes[1].attachments![0]).not.toBe(item);
  });
});

describe('huge attachment lists (hand-edited or pasted): names stay unique without quadratic work', () => {
  const N = 4000;
  it(`addAttachments: ${N} items with the same name`, () => {
    const g = mkGraph([mkNode('n', 't')]);
    const items = Array.from({ length: N }, () => att('shot.png'));
    const { ms, result } = cpuMs(() => addAttachments(g, 'n', items), { runs: 1 });
    const names = result.nodes[0].attachments!.map((a) => a.name);
    expect(new Set(names).size).toBe(N);
    expect(names[N - 1]).toBe(`shot ${N}.png`);
    expect(ms).toBeLessThan(300);
  });

  it(`YAML reader / coerce: ${N} bare file items`, () => {
    const yaml = `nodes:\n  - id: n\n    attachments:\n${`      - ${file('shot.png')}\n`.repeat(N)}`;
    const { ms, result } = cpuMs(() => parseGraphYaml(yaml), { runs: 1 });
    expect(new Set(result.value.nodes[0].attachments!.map((a) => a.name)).size).toBe(N);
    expect(ms).toBeLessThan(1500);
    const c = cpuMs(() => coerceGraphNode({ id: 'n', type: 't', attachments: Array.from({ length: N }, () => file('shot.png')) }), { runs: 1 });
    expect(c.result!.attachments![N - 1].name).toBe(`shot ${N}.png`);
    expect(c.ms).toBeLessThan(300);
  });
});

describe('updateAttachment', () => {
  it('renames (trimmed), changes role / description / mime / file / extra', () => {
    const g = fixture();
    const next = updateAttachment(g, 'a', 'photo.png', { name: ' Hero ', role: 'reference', description: 'the hero shot', mime: 'image/jpeg', file: file('hero.jpg'), extra: { k: 1 } });
    expect(next.nodes[0].attachments![0]).toEqual({ file: file('hero.jpg'), name: 'Hero', role: 'reference', mime: 'image/jpeg', description: 'the hero shot', extra: { k: 1 } });
    expect(next.nodes[0].attachments![1]).toBe(g.nodes[0].attachments![1]);
    expect(next.nodes[1]).toBe(g.nodes[1]);
  });

  it('finds the attachment case-insensitively (an exact match wins)', () => {
    const g = fixture();
    expect(updateAttachment(g, 'a', 'PHOTO.PNG', { description: 'x' }).nodes[0].attachments![0].description).toBe('x');
  });

  it('NFC / NFD: finds the attachment either way; a rename to another attachment\'s other spelling is a no-op', () => {
    const g = deepFreeze(mkGraph([mkNode('a', 't', [], [], { attachments: [att('caf\u00e9'), att('notes')] })]));
    expect(updateAttachment(g, 'a', 'cafe\u0301', { description: 'x' }).nodes[0].attachments![0].description).toBe('x');
    expect(updateAttachment(g, 'a', 'notes', { name: 'CAFE\u0301' })).toBe(g);
    expect(removeAttachment(g, 'a', 'CAFE\u0301').nodes[0].attachments!.map((a) => a.name)).toEqual(['notes']);
    const added = addAttachments(g, 'a', [{ file: file('x.png'), name: 'cafe\u0301', role: 'reference' }]);
    expect(added.nodes[0].attachments![2].name).toBe('cafe\u0301 2');
  });

  it('a rename that clashes with another attachment (any case) is a no-op; a case-only rename of itself is fine', () => {
    const g = fixture();
    expect(updateAttachment(g, 'a', 'photo.png', { name: 'NOTES' })).toBe(g);
    expect(updateAttachment(g, 'a', 'photo.png', { name: 'NOTES', description: 'also' })).toBe(g);
    expect(updateAttachment(g, 'a', 'photo.png', { name: 'Photo.PNG' }).nodes[0].attachments![0].name).toBe('Photo.PNG');
  });

  it('removes description / mime / extra when patched with undefined or "" (description)', () => {
    const g = fixture();
    const a = updateAttachment(g, 'a', 'notes', { description: undefined });
    expect('description' in a.nodes[0].attachments![1]).toBe(false);
    const b = updateAttachment(g, 'a', 'notes', { description: '' });
    expect('description' in b.nodes[0].attachments![1]).toBe(false);
    const c = updateAttachment(g, 'a', 'photo.png', { mime: undefined });
    expect('mime' in c.nodes[0].attachments![0]).toBe(false);
  });

  it('ignores invalid values; nothing changed → same reference', () => {
    const g = fixture();
    expect(updateAttachment(g, 'a', 'photo.png', {})).toBe(g);
    expect(updateAttachment(g, 'a', 'photo.png', { role: 'embed' })).toBe(g);
    expect(updateAttachment(g, 'a', 'photo.png', { name: 'photo.png' })).toBe(g);
    expect(updateAttachment(g, 'a', 'photo.png', { name: '  ' })).toBe(g);
    expect(updateAttachment(g, 'a', 'photo.png', { role: 'x' as 'embed' })).toBe(g);
    expect(updateAttachment(g, 'a', 'photo.png', { file: '' })).toBe(g);
    expect(updateAttachment(g, 'a', 'photo.png', { file: 3 as unknown as string })).toBe(g);
    expect(updateAttachment(g, 'a', 'photo.png', { name: undefined, role: undefined, file: undefined })).toBe(g);
    expect(updateAttachment(g, 'a', 'missing', { description: 'x' })).toBe(g);
    expect(updateAttachment(g, 'nope', 'photo.png', { description: 'x' })).toBe(g);
    expect(updateAttachment(g, 'b', 'photo.png', { description: 'x' })).toBe(g);
  });
});

describe('removeAttachment', () => {
  it('removes by name (case-insensitively); the field disappears with the last one', () => {
    const g = fixture();
    const one = removeAttachment(g, 'a', 'PHOTO.png');
    expect(one.nodes[0].attachments!.map((x) => x.name)).toEqual(['notes']);
    const none = removeAttachment(one, 'a', 'notes');
    expect('attachments' in none.nodes[0]).toBe(false);
    expect(none.nodes[0].outputs).toEqual(g.nodes[0].outputs);
    expect(none.nodes[1]).toBe(g.nodes[1]);
  });

  it('unknown node / name → same reference', () => {
    const g = fixture();
    expect(removeAttachment(g, 'a', 'nope')).toBe(g);
    expect(removeAttachment(g, 'b', 'notes')).toBe(g);
    expect(removeAttachment(g, 'zz', 'notes')).toBe(g);
  });
});

describe('moveAttachment', () => {
  const three = () => deepFreeze(mkGraph([mkNode('n', 't', [], [], { attachments: [att('a'), att('b'), att('c')] })]));
  const names = (g: GraphDoc) => g.nodes[0].attachments!.map((x) => x.name);

  it('moves within the node', () => {
    expect(names(moveAttachment(three(), 'n', 'a', 2))).toEqual(['b', 'c', 'a']);
    expect(names(moveAttachment(three(), 'n', 'C', 0))).toEqual(['c', 'a', 'b']);
    expect(names(moveAttachment(three(), 'n', 'b', 0))).toEqual(['b', 'a', 'c']);
  });

  it('same index, out of range, non-integer, unknown → same reference', () => {
    const g = three();
    for (const to of [1, -1, 3, 1.5, Number.NaN, Infinity]) expect(moveAttachment(g, 'n', 'b', to), String(to)).toBe(g);
    expect(moveAttachment(g, 'n', 'zz', 0)).toBe(g);
    expect(moveAttachment(g, 'x', 'a', 1)).toBe(g);
  });
});

describe('attachment ops: seeded property (never mutate, same reference on no-op, names stay unique)', () => {
  const NAMES = ['a', 'A', 'b.png', 'B.PNG', ' c ', '', '日本', '__proto__', 'x 2'];
  function randomOp(rng: Rng, g: GraphDoc): GraphDoc {
    const id = rng.pick(['n', 'm', 'zz']);
    const name = rng.pick(NAMES);
    switch (rng.int(4)) {
      case 0:
        return addAttachments(g, id, Array.from({ length: rng.int(3) }, () => ({ file: file(rng.pick(['p.png', 'q.wav'])), name: rng.pick(NAMES), role: rng.pick(['embed', 'reference'] as const) })));
      case 1:
        return updateAttachment(g, id, name, rng.chance(0.5) ? { name: rng.pick(NAMES) } : { role: rng.pick(['embed', 'reference'] as const), description: rng.pick([undefined, '', 'd']) });
      case 2:
        return removeAttachment(g, id, name);
      default:
        return moveAttachment(g, id, name, rng.int(4) - 1);
    }
  }

  it('holds for 200 seeds × 30 ops', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rng = makeRng(seed * 7);
      let g: GraphDoc = mkGraph([mkNode('n', 't'), mkNode('m', 't')]);
      for (let i = 0; i < 30; i++) {
        const before = deepFreeze(g);
        const snapshot = JSON.stringify(before);
        const next = randomOp(rng, before);
        const ctx = `seed ${seed} op ${i}`;
        expect(JSON.stringify(before), ctx).toBe(snapshot);
        if (JSON.stringify(next) === snapshot) expect(next, `${ctx}: no-op must return the same reference`).toBe(before);
        for (const n of next.nodes) {
          if (!n.attachments) continue;
          expect(n.attachments.length, ctx).toBeGreaterThan(0);
          const lower = n.attachments.map((x) => x.name.toLowerCase());
          expect(new Set(lower).size, `${ctx}: ${JSON.stringify(lower)}`).toBe(lower.length);
          for (const x of n.attachments) {
            expect(x.name, ctx).toBe(x.name.trim());
            expect(x.name, ctx).not.toBe('');
            expect(x.name, ctx).not.toBe('__proto__');
          }
        }
        g = next;
      }
    }
  });
});

// ---------------------------------------------------------------------------
// nodeTypeForMime
// ---------------------------------------------------------------------------

describe('nodeTypeForMime', () => {
  const TYPES: Record<string, NodeTypeDef> = {
    'media/audio': def({ accepts: ['audio/*'], role: 'embed' }),
    'media/image': def({ accepts: ['image/*'], role: 'embed' }),
    'media/video': def({ accepts: ['video/*'], role: 'embed' }),
    'data/file': def({ accepts: ['*/*'], role: 'embed' }),
    'data/csv': def({ accepts: ['text/csv'], role: 'embed' }),
    'data/json': def({ accepts: ['application/json'], role: 'embed' }),
    'graphics/shader': def({ accepts: ['image/*'], role: 'embed' }),
    'aa/texture': def({ accepts: ['image/png'], role: 'embed' }),
    output: def({ accepts: ['image/*'], role: 'reference' }),
    comment: def({ accepts: ['*/*'], role: 'embed' }), // special types are never picked
    'ui/moodboard': def({ accepts: ['image/*'], role: 'reference' }),
  };

  it('prefers media/* then data/*, then the most specific pattern, then the name', () => {
    expect(nodeTypeForMime('image/png', TYPES)).toBe('media/image');
    expect(nodeTypeForMime('audio/webm;codecs=opus', TYPES)).toBe('media/audio');
    expect(nodeTypeForMime('video/mp4', TYPES)).toBe('media/video');
    expect(nodeTypeForMime('text/csv', TYPES)).toBe('data/csv');
    expect(nodeTypeForMime('application/json', TYPES)).toBe('data/json');
    expect(nodeTypeForMime('application/zip', { ...TYPES, 'data/file': def({ accepts: ['*/*', 'application/zip'], role: 'embed' }) })).toBe('data/file');
  });

  it('a catch-all accept (`*/*`, `*`) never picks the type for a drop: anything else becomes a comment (spec §12)', () => {
    // a type may accept any embed (so the validator stays quiet) without swallowing every dropped PDF or text file
    expect(nodeTypeForMime('application/zip', TYPES)).toBe('comment');
    expect(nodeTypeForMime('application/pdf', TYPES)).toBe('comment');
    expect(nodeTypeForMime('font/woff2', { 'zz/any': def({ accepts: ['*'], role: 'embed' }) })).toBe('comment');
  });

  it('outside media/ and data/: the most specific accept wins, then the name', () => {
    const types = { 'graphics/shader': TYPES['graphics/shader'], 'aa/texture': TYPES['aa/texture'], 'zz/any': def({ accepts: ['*/*', 'font/*'], role: 'embed' }) };
    expect(nodeTypeForMime('image/png', types)).toBe('aa/texture');
    expect(nodeTypeForMime('image/gif', types)).toBe('graphics/shader');
    expect(nodeTypeForMime('font/woff2', types)).toBe('zz/any');
  });

  it('"comment" when no embed type accepts it (or no MIME type)', () => {
    expect(nodeTypeForMime('application/zip', { 'media/image': TYPES['media/image'] })).toBe('comment');
    expect(nodeTypeForMime('image/png', { 'ui/moodboard': TYPES['ui/moodboard'], output: TYPES.output })).toBe('comment');
    expect(nodeTypeForMime('image/png', {})).toBe('comment');
    expect(nodeTypeForMime('', TYPES)).toBe('comment');
  });

  it('ignores inherited keys', () => {
    const types = Object.create({ 'media/image': TYPES['media/image'] }) as Record<string, NodeTypeDef>;
    expect(nodeTypeForMime('image/png', types)).toBe('comment');
  });
});

// ---------------------------------------------------------------------------
// referencedAssets / unusedAssets
// ---------------------------------------------------------------------------

describe('referencedAssets / unusedAssets', () => {
  const graphs = (): Record<string, GraphDoc> => ({
    main: mkGraph([
      mkNode('img', 't', [], [], { attachments: [att('shared', { file: file('shared.png') }), att('x', { file: file('x.png') })] }),
      mkNode('snd', 't', [], [], { attachments: [att('shared again', { file: file('shared.png') })] }),
      mkNode('bad', 't', [], [], { attachments: [att('evil', { file: '../../etc/passwd' })] }),
    ]),
    'a/sub': mkGraph([mkNode('n', 't', [], [], { attachments: [att('s', { file: file('shared.png') })] })]),
    empty: mkGraph([mkNode('plain', 't')]),
  });

  it('lists every referenced asset with where it is used, in graph (sorted) / node order', () => {
    const refs = referencedAssets(graphs());
    expect([...refs.keys()]).toEqual([file('shared.png'), file('x.png')]);
    expect(refs.get(file('shared.png'))).toEqual([
      { graph: 'a/sub', node: 'n', name: 's' },
      { graph: 'main', node: 'img', name: 'shared' },
      { graph: 'main', node: 'snd', name: 'shared again' },
    ]);
    expect(refs.get(file('x.png'))).toEqual([{ graph: 'main', node: 'img', name: 'x' }]);
  });

  it('ignores files that are not asset paths (never hands them to the server)', () => {
    expect(referencedAssets(graphs()).has('../../etc/passwd')).toBe(false);
  });

  it('empty project → empty map', () => {
    expect(referencedAssets({}).size).toBe(0);
  });

  it('unusedAssets: files in assets/ no graph references, sorted', () => {
    const info = (f: string): AssetInfo => ({ file: f, size: 1, mime: 'image/png', sha256: SHA });
    const assets: Record<string, AssetInfo> = {};
    for (const f of [file('zz.png', 'ffffffffffffffff'), file('shared.png'), file('x.png'), file('aa.png', '0000000000000000')]) assets[f] = info(f);
    expect(unusedAssets(graphs(), assets)).toEqual([file('aa.png', '0000000000000000'), file('zz.png', 'ffffffffffffffff')]);
    expect(unusedAssets({}, assets)).toHaveLength(4);
    expect(unusedAssets(graphs(), {})).toEqual([]);
  });

  it('unusedAssets errs on the side of keeping: a file referenced in another Unicode form or case is not unused', () => {
    // macOS / Windows file systems open such a reference; "Clean up unused attachments" must not delete it
    const info = (f: string): AssetInfo => ({ file: f, size: 1, mime: 'image/png', sha256: SHA });
    const onDisk = [file('caf\u00e9.png'), file('Layout.png')];
    const g = { main: mkGraph([mkNode('n', 't', [], [], { attachments: [att('a', { file: file('cafe\u0301.png') }), att('b', { file: file('layout.png') })] })]) };
    expect(unusedAssets(g, Object.fromEntries(onDisk.map((f) => [f, info(f)])))).toEqual([]);
  });

  it('looseAssetKey: the comparison unusedAssets (and the server cleanup) use — NFC and lower case, nothing else', () => {
    expect(looseAssetKey(file('cafe\u0301.png'))).toBe(looseAssetKey(file('caf\u00e9.png')));
    expect(looseAssetKey(file('Layout.PNG'))).toBe(looseAssetKey(file('layout.png')));
    expect(looseAssetKey(file('a.png'))).not.toBe(looseAssetKey(file('b.png')));
    expect(looseAssetKey(file('a b.png'))).not.toBe(looseAssetKey(file('a-b.png')));
  });
});
