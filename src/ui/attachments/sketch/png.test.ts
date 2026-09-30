import { makeRng } from '../../../shared/testHelpers';
import {
  MAX_ITXT_TEXT_BYTES,
  PNG_SIGNATURE,
  PngError,
  SKETCH_KEYWORD,
  crc32,
  decodeITxt,
  encodeITxt,
  isPng,
  readITxt,
  readITxtText,
  readPngChunks,
  removeITxt,
  withITxt,
  writePng,
  type PngChunk,
} from './png';

const enc = new TextEncoder();
const ascii = (s: string) => enc.encode(s);

/** A real 1×1 red PNG (as produced by a browser canvas), base64. */
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const tinyPng = () => Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

function chunk(type: string, data: Uint8Array | string = new Uint8Array()): PngChunk {
  return { type, data: typeof data === 'string' ? ascii(data) : data };
}

/** Minimal structurally valid PNG from chunks (IHDR + given + IEND). */
function pngOf(middle: PngChunk[]): Uint8Array {
  const ihdr = new Uint8Array(13);
  ihdr[3] = 1; // width 1
  ihdr[7] = 1; // height 1
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return writePng([chunk('IHDR', ihdr), ...middle, chunk('IEND')]);
}

describe('crc32', () => {
  it('matches known vectors', () => {
    expect(crc32(new Uint8Array())).toBe(0);
    expect(crc32(ascii('123456789'))).toBe(0xcbf43926);
    expect(crc32(ascii('IEND'))).toBe(0xae426082);
    expect(crc32(ascii('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339);
  });

  it('supports a sub-range and stays unsigned', () => {
    const bytes = ascii('xx123456789yy');
    expect(crc32(bytes, 2, 11)).toBe(0xcbf43926);
    for (let i = 0; i < 50; i++) expect(crc32(Uint8Array.of(i, 255 - i))).toBeGreaterThanOrEqual(0);
  });
});

describe('readPngChunks / writePng', () => {
  it('reads a real browser PNG', () => {
    const chunks = readPngChunks(tinyPng());
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    expect(chunks[0].data.length).toBe(13);
  });

  it('round-trips byte for byte', () => {
    const png = tinyPng();
    expect(writePng(readPngChunks(png))).toEqual(png);
  });

  it('isPng checks the signature only', () => {
    expect(isPng(tinyPng())).toBe(true);
    expect(isPng(PNG_SIGNATURE)).toBe(true);
    expect(isPng(new Uint8Array())).toBe(false);
    expect(isPng(ascii('GIF89a'))).toBe(false);
  });

  const bad: [string, () => Uint8Array, RegExp][] = [
    ['empty input', () => new Uint8Array(), /not a PNG/],
    ['a JPEG', () => Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0), /not a PNG/],
    ['only the signature', () => PNG_SIGNATURE.slice(), /IEND/],
    ['a truncated chunk header', () => tinyPng().slice(0, 12), /truncated/],
    ['truncated chunk data', () => tinyPng().slice(0, 20), /truncated/],
    ['missing IEND', () => tinyPng().slice(0, tinyPng().length - 12), /IEND/],
    [
      'a CRC mismatch',
      () => {
        const p = tinyPng();
        p[p.length - 20] ^= 0xff; // inside IDAT data
        return p;
      },
      /CRC/,
    ],
    [
      'a chunk length beyond the file',
      () => {
        const p = tinyPng();
        p[8] = 0x7f; // IHDR length → huge
        return p;
      },
      /truncated|length/,
    ],
    [
      'an invalid chunk type',
      () => {
        const p = tinyPng();
        p[12] = 0x31; // 'I' → '1'
        return p;
      },
      /chunk type/,
    ],
    ['IHDR not first', () => writePng([chunk('tEXt', 'a\0b'), chunk('IEND')]), /IHDR/],
  ];
  it.each(bad)('rejects %s with a PngError', (_label, make, message) => {
    expect(() => readPngChunks(make())).toThrow(PngError);
    expect(() => readPngChunks(make())).toThrow(message);
  });

  it('ignores trailing garbage after IEND', () => {
    const p = tinyPng();
    const withTail = new Uint8Array(p.length + 5);
    withTail.set(p);
    withTail.set(ascii('junk!'), p.length);
    expect(readPngChunks(withTail).map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
  });

  it('accepts ArrayBuffer views that do not start at offset 0', () => {
    const p = tinyPng();
    const buf = new Uint8Array(p.length + 7);
    buf.set(p, 7);
    expect(readPngChunks(buf.subarray(7)).length).toBe(3);
  });

  it('rejects chunk types that are not 4 ASCII letters when writing', () => {
    expect(() => writePng([chunk('ABC')])).toThrow(PngError);
    expect(() => writePng([chunk('AB1D')])).toThrow(PngError);
  });
});

describe('iTXt', () => {
  it('encodes the layout of the PNG spec (uncompressed)', () => {
    const data = encodeITxt({ keyword: 'k', text: 'hé' });
    // keyword \0 flag method lang \0 translated \0 text
    expect([...data]).toEqual([0x6b, 0, 0, 0, 0, 0, 0x68, 0xc3, 0xa9]);
  });

  it('round-trips unicode, newlines, NULs in the text and language tags', () => {
    const rng = makeRng(20260930);
    const alphabet = ['a', 'Z', ' ', '\n', '✏️', 'λ', '中', '"', '\\', '\u0000', '🎨', '‍'];
    for (let i = 0; i < 200; i++) {
      let text = '';
      const n = rng.int(40);
      for (let j = 0; j < n; j++) text += rng.pick(alphabet);
      const decoded = decodeITxt(encodeITxt({ keyword: SKETCH_KEYWORD, text, languageTag: 'en-us', translatedKeyword: 'Skizze' }));
      expect(decoded, `seed 20260930 case ${i}`).toEqual({
        keyword: SKETCH_KEYWORD,
        compressed: false,
        languageTag: 'en-us',
        translatedKeyword: 'Skizze',
        text,
      });
    }
  });

  it('refuses invalid keywords', () => {
    expect(() => encodeITxt({ keyword: '', text: '' })).toThrow(PngError);
    expect(() => encodeITxt({ keyword: 'x'.repeat(80), text: '' })).toThrow(PngError);
    expect(() => encodeITxt({ keyword: ' lead', text: '' })).toThrow(PngError);
    expect(() => encodeITxt({ keyword: 'a\0b', text: '' })).toThrow(PngError);
    expect(() => encodeITxt({ keyword: 'ключ', text: '' })).toThrow(PngError);
    expect(() => encodeITxt({ keyword: 'x'.repeat(79), text: '' })).not.toThrow();
  });

  it('decodes malformed data as null', () => {
    expect(decodeITxt(new Uint8Array())).toBeNull();
    expect(decodeITxt(ascii('no-nul-terminator'))).toBeNull();
    expect(decodeITxt(Uint8Array.of(0x6b, 0))).toBeNull(); // no flags
    expect(decodeITxt(Uint8Array.of(0x6b, 0, 0, 0, 0x65))).toBeNull(); // unterminated language tag
    expect(decodeITxt(Uint8Array.of(0x6b, 0, 0, 0, 0))).toBeNull(); // unterminated translated keyword
    expect(decodeITxt(Uint8Array.of(0x6b, 0, 2, 0, 0, 0))).toBeNull(); // bad flag
    expect(decodeITxt(Uint8Array.of(0x6b, 0, 0, 0, 0, 0, 0xff, 0xfe))).toBeNull(); // invalid UTF-8
  });

  it('a keyword longer than the PNG limit (79) is malformed — never a RangeError on huge chunks (M3 review)', () => {
    const long = new Uint8Array(3_000_000).fill(0x61); // "aaaa…" with the NUL only at the very end
    const data = new Uint8Array(long.length + 4);
    data.set(long);
    expect(decodeITxt(data)).toBeNull();
    expect(decodeITxt(Uint8Array.from([...ascii('k'.repeat(80)), 0, 0, 0, 0, 0]))).toBeNull();
    const png = pngOf([chunk('iTXt', data)]);
    expect(readITxt(png, SKETCH_KEYWORD)).toBeNull();
    expect(() => removeITxt(png, SKETCH_KEYWORD)).not.toThrow();
    expect(readITxt(withITxt(png, SKETCH_KEYWORD, 'ok'), SKETCH_KEYWORD)).toBe('ok');
  });

  it('reports compressed chunks without inflating them', () => {
    const data = Uint8Array.of(0x6b, 0, 1, 0, 0, 0, 0x78, 0x9c);
    expect(decodeITxt(data)).toMatchObject({ keyword: 'k', compressed: true, text: '' });
  });
});

describe('withITxt / readITxt / removeITxt', () => {
  it('inserts the chunk right before IEND and reads it back', () => {
    const out = withITxt(tinyPng(), SKETCH_KEYWORD, '{"a":1}');
    const types = readPngChunks(out).map((c) => c.type);
    expect(types).toEqual(['IHDR', 'IDAT', 'iTXt', 'IEND']);
    expect(readITxt(out, SKETCH_KEYWORD)).toBe('{"a":1}');
    expect(isPng(out)).toBe(true);
  });

  it('replaces an existing chunk with the same keyword and keeps other text chunks', () => {
    const other = chunk('iTXt', encodeITxt({ keyword: 'Comment', text: 'keep me' }));
    const base = pngOf([chunk('tEXt', 'Software\0x'), other]);
    const once = withITxt(base, SKETCH_KEYWORD, 'one');
    const twice = withITxt(once, SKETCH_KEYWORD, 'two');
    const chunks = readPngChunks(twice);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'tEXt', 'iTXt', 'iTXt', 'IEND']);
    expect(readITxt(twice, SKETCH_KEYWORD)).toBe('two');
    expect(readITxt(twice, 'Comment')).toBe('keep me');
  });

  it('returns null when the keyword is absent or the chunk is compressed / malformed', () => {
    expect(readITxt(tinyPng(), SKETCH_KEYWORD)).toBeNull();
    const compressed = pngOf([chunk('iTXt', Uint8Array.of(...ascii(SKETCH_KEYWORD), 0, 1, 0, 0, 0, 0x78))]);
    expect(readITxt(compressed, SKETCH_KEYWORD)).toBeNull();
    const garbage = pngOf([chunk('iTXt', ascii('garbage'))]);
    expect(readITxt(garbage, SKETCH_KEYWORD)).toBeNull();
  });

  it('matches keywords exactly (case-sensitive, per the PNG spec)', () => {
    const out = withITxt(tinyPng(), SKETCH_KEYWORD, 'x');
    expect(readITxt(out, SKETCH_KEYWORD.toUpperCase())).toBeNull();
  });

  it('throws PngError for non-PNG input', () => {
    expect(() => withITxt(ascii('nope'), SKETCH_KEYWORD, 'x')).toThrow(PngError);
    expect(() => readITxt(ascii('nope'), SKETCH_KEYWORD)).toThrow(PngError);
  });

  it('removeITxt drops only that keyword', () => {
    const out = removeITxt(withITxt(tinyPng(), SKETCH_KEYWORD, 'x'), SKETCH_KEYWORD);
    expect(out).toEqual(tinyPng());
  });

  it('handles a multi-megabyte text (a background image data URL)', () => {
    const big = 'data:image/jpeg;base64,' + 'A'.repeat(3 * 1024 * 1024);
    const out = withITxt(tinyPng(), SKETCH_KEYWORD, big);
    expect(readITxt(out, SKETCH_KEYWORD)).toBe(big);
  });
});

/** A zlib (RFC 1950) stream of `bytes`, as PNG iTXt compression method 0 stores it. */
async function zlib(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(bytes as BodyInit).body!.pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function compressedITxt(keyword: string, deflated: Uint8Array): PngChunk {
  return chunk('iTXt', Uint8Array.from([...ascii(keyword), 0, 1, 0, 0, 0, ...deflated]));
}

describe('readITxtText (compressed chunks too — M3 review)', () => {
  it('reads an uncompressed chunk like readITxt', async () => {
    expect(await readITxtText(withITxt(tinyPng(), SKETCH_KEYWORD, 'plain ✨'), SKETCH_KEYWORD)).toBe('plain ✨');
    expect(await readITxtText(tinyPng(), SKETCH_KEYWORD)).toBeNull();
  });

  it('inflates a compressed chunk written by another tool', async () => {
    const text = JSON.stringify({ hello: 'wörld ✨', n: [1, 2, 3] }).repeat(50);
    const png = pngOf([compressedITxt(SKETCH_KEYWORD, await zlib(enc.encode(text)))]);
    expect(readITxt(png, SKETCH_KEYWORD)).toBeNull(); // the sync reader stays uncompressed-only
    expect(await readITxtText(png, SKETCH_KEYWORD)).toBe(text);
  });

  it('a corrupt stream, invalid UTF-8 or a zip bomb over the limit give null, never a throw', async () => {
    const corrupt = pngOf([compressedITxt(SKETCH_KEYWORD, Uint8Array.of(0x78, 0x9c, 1, 2, 3, 4))]);
    expect(await readITxtText(corrupt, SKETCH_KEYWORD)).toBeNull();
    const badUtf8 = pngOf([compressedITxt(SKETCH_KEYWORD, await zlib(Uint8Array.of(0xff, 0xfe, 0xfd)))]);
    expect(await readITxtText(badUtf8, SKETCH_KEYWORD)).toBeNull();
    const bomb = pngOf([compressedITxt(SKETCH_KEYWORD, await zlib(new Uint8Array(4096).fill(0x61)))]);
    expect(await readITxtText(bomb, SKETCH_KEYWORD, { maxBytes: 1000 })).toBeNull();
    expect(await readITxtText(bomb, SKETCH_KEYWORD, { maxBytes: 4096 })).toBe('a'.repeat(4096));
    expect(MAX_ITXT_TEXT_BYTES).toBeGreaterThanOrEqual(64 * 1024 * 1024);
  });
});
