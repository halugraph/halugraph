import { makeRng } from '../../shared/testHelpers';
import {
  fitTransform,
  formatBytes,
  formatDuration,
  isTextMime,
  kindOf,
  metaLine,
  namePastedFile,
  originalName,
  parseCsv,
  prettyJson,
  stepZoom,
  typeLabel,
  zoomAround,
  ZOOM_STEPS,
} from './model';

const H = '0123456789abcdef';

describe('formatBytes / formatDuration', () => {
  it.each([
    [0, '0 B'],
    [912, '912 B'],
    [1023, '1023 B'],
    [1024, '1.0 KB'],
    [1536, '1.5 KB'],
    [34 * 1024, '34 KB'],
    [5 * 1024 * 1024, '5.0 MB'],
    [12.4 * 1024 * 1024, '12 MB'],
    [1.1 * 1024 ** 3, '1.1 GB'],
    [-1, '—'],
    [Number.NaN, '—'],
    [Number.POSITIVE_INFINITY, '—'],
  ])('formatBytes(%s) = %s', (n, s) => expect(formatBytes(n)).toBe(s));

  it.each([
    [0, '0:00'],
    [7.9, '0:08'],
    [0.8, '0.8 s'],
    [65, '1:05'],
    [720, '12:00'],
    [3723, '1:02:03'],
    [-1, '—'],
    [Number.NaN, '—'],
  ])('formatDuration(%s) = %s', (n, s) => expect(formatDuration(n)).toBe(s));
});

describe('kinds and labels', () => {
  it('kindOf follows the MIME type (case-insensitive) and the .sketch.png convention', () => {
    expect(kindOf({ file: `assets/${H}-a.png`, mime: 'IMAGE/PNG' })).toBe('image');
    expect(kindOf({ file: `assets/${H}-layout.sketch.png`, mime: 'image/png' })).toBe('sketch');
    expect(kindOf({ file: `assets/${H}-k.wav`, mime: 'audio/wav' })).toBe('audio');
    expect(kindOf({ file: `assets/${H}-v.mp4`, mime: 'video/mp4' })).toBe('video');
    expect(kindOf({ file: `assets/${H}-d.pdf`, mime: 'application/pdf' })).toBe('pdf');
    expect(kindOf({ file: `assets/${H}-x.bin`, mime: 'application/octet-stream' })).toBe('other');
  });

  it.each([
    ['a.png', 'image/png', 'PNG'],
    ['a.svg', 'image/svg+xml', 'SVG'],
    ['a.jpg', 'image/jpeg', 'JPEG'],
    ['layout.sketch.png', 'image/png', 'Sketch'],
    ['r.webm', 'audio/webm', 'WebM audio'],
    ['r.webm', 'audio/webm;codecs=opus', 'WebM audio'],
    ['d.csv', 'text/csv', 'CSV'],
    ['d.json', 'application/json', 'JSON'],
    ['x.bin', 'application/octet-stream', 'BIN'],
    ['noext', 'application/octet-stream', 'File'],
    ['font.woff2', 'font/woff2', 'Font'],
    ['m.xyz', 'application/x-thing', 'XYZ'],
  ])('typeLabel(%s, %s) = %s', (name, mime, label) => {
    expect(typeLabel({ file: `assets/${H}-${name}`, mime })).toBe(label);
  });

  it('metaLine joins type, dimensions, duration and size', () => {
    const a = { file: `assets/${H}-a.png`, mime: 'image/png' };
    expect(metaLine(a, undefined)).toBe('PNG');
    expect(metaLine(a, { file: a.file, mime: 'image/png', size: 2048, sha256: 'x', width: 800, height: 600 })).toBe('PNG · 800×600 · 2.0 KB');
    const s = { file: `assets/${H}-s.wav`, mime: 'audio/wav' };
    expect(metaLine(s, { file: s.file, mime: 'audio/wav', size: 100, sha256: 'x', duration: 12.5 })).toBe('WAV · 0:13 · 100 B');
    expect(metaLine(s, { file: s.file, mime: 'audio/wav', size: 100, sha256: 'x', duration: 0.8 })).toBe('WAV · 0.8 s · 100 B');
  });

  it('originalName strips the content-address prefix', () => {
    expect(originalName(`assets/${H}-kick drum.wav`)).toBe('kick drum.wav');
    expect(originalName('assets/plain.wav')).toBe('plain.wav');
    expect(originalName(`${H}-x.png`)).toBe('x.png');
  });

  it('isTextMime', () => {
    for (const m of ['text/plain', 'text/csv', 'application/json', 'application/ld+json', 'image/svg+xml', 'application/yaml', 'TEXT/MARKDOWN; charset=utf-8']) expect(isTextMime(m), m).toBe(true);
    for (const m of ['image/png', 'application/pdf', 'application/octet-stream', '', undefined]) expect(isTextMime(m), String(m)).toBe(false);
  });
});

describe('namePastedFile', () => {
  it('"image.png" (every pasted screenshot) becomes "screenshot.png", keeping type and bytes', async () => {
    const f = namePastedFile(new File(['png!'], 'image.png', { type: 'image/png' }));
    expect(f.name).toBe('screenshot.png');
    expect(f.type).toBe('image/png');
    expect(await f.text()).toBe('png!');
    expect(namePastedFile(new File(['x'], 'IMAGE.JPEG', { type: 'image/jpeg' })).name).toBe('screenshot.jpeg');
  });

  it('a nameless file gets its extension from the type; real names are kept', () => {
    expect(namePastedFile(new File(['x'], '', { type: 'image/webp' })).name).toBe('screenshot.webp');
    const kept = new File(['x'], 'mood board.png', { type: 'image/png' });
    expect(namePastedFile(kept)).toBe(kept);
    expect(namePastedFile(new File(['x'], 'image copy.png')).name).toBe('image copy.png');
  });
});

describe('parseCsv', () => {
  it('handles quotes, escaped quotes, embedded separators and line breaks, CRLF, BOM', () => {
    const text = '﻿name,notes\r\n"Smith, J","said ""hi""\nthen left"\r\nsolo\n';
    expect(parseCsv(text)).toEqual({
      rows: [
        ['name', 'notes'],
        ['Smith, J', 'said "hi"\nthen left'],
        ['solo'],
      ],
      truncated: false,
    });
  });

  it('detects ; and tab separators from the first line', () => {
    expect(parseCsv('a;b;c\n1;2;3').rows).toEqual([
      ['a', 'b', 'c'],
      ['1', '2', '3'],
    ]);
    expect(parseCsv('a\tb\n1\t2').rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('empty input, a single field, trailing empty fields, unicode', () => {
    expect(parseCsv('')).toEqual({ rows: [], truncated: false });
    expect(parseCsv('x').rows).toEqual([['x']]);
    expect(parseCsv('a,,\n').rows).toEqual([['a', '', '']]);
    expect(parseCsv('名前,✨\nグリュス,🎛').rows).toEqual([
      ['名前', '✨'],
      ['グリュス', '🎛'],
    ]);
  });

  it('caps the rows and says so', () => {
    const text = Array.from({ length: 50 }, (_, i) => `${i},x`).join('\n');
    const r = parseCsv(text, 10);
    expect(r.rows).toHaveLength(10);
    expect(r.truncated).toBe(true);
    expect(parseCsv(text, 50).truncated).toBe(false);
  });

  it('never throws on random input and round-trips quote-free text (seeded)', () => {
    const seed = 20260930;
    const rng = makeRng(seed);
    const alphabet = ['a', 'b', ',', ';', '"', '\n', '\r', ' ', 'é', '\t'];
    for (let n = 0; n < 300; n++) {
      const text = Array.from({ length: rng.int(40) }, () => rng.pick(alphabet)).join('');
      expect(() => parseCsv(text), `seed ${seed}, case ${n}: ${JSON.stringify(text)}`).not.toThrow();
    }
    for (let n = 0; n < 300; n++) {
      // plain comma-separated cells, LF rows: joining the parsed rows gives the text back
      const lines = Array.from({ length: 1 + rng.int(5) }, () => Array.from({ length: 1 + rng.int(4) }, () => Array.from({ length: rng.int(4) }, () => rng.pick(['a', 'é', ' ', '✨'])).join('')).join(','));
      const text = lines.join('\n');
      const back = parseCsv(text).rows.map((r) => r.join(',')).join('\n');
      expect(back, `seed ${seed}, case ${n}: ${JSON.stringify(text)}`).toBe(text.replace(/\n$/, ''));
    }
  });
});

describe('prettyJson', () => {
  it('pretty-prints valid JSON, null otherwise', () => {
    expect(prettyJson('{"a":[1,2]}')).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}');
    expect(prettyJson('{nope')).toBeNull();
    expect(prettyJson('')).toBeNull();
  });
});

describe('zoom maths', () => {
  it('stepZoom walks the steps and clamps at the ends', () => {
    expect(stepZoom(1, 1)).toBe(1.5);
    expect(stepZoom(1, -1)).toBe(0.75);
    expect(stepZoom(0.8, 1)).toBe(1);
    expect(stepZoom(0.8, -1)).toBe(0.75);
    expect(stepZoom(100, 1)).toBe(ZOOM_STEPS.at(-1));
    expect(stepZoom(0.01, -1)).toBe(ZOOM_STEPS[0]);
  });

  it('zoomAround keeps the point under the cursor', () => {
    const scale = 0.5;
    const tx = 10;
    const ty = 20;
    const at = { x: 110, y: 70 };
    const imgPoint = { x: (at.x - tx) / scale, y: (at.y - ty) / scale };
    const next = zoomAround(scale, tx, ty, 2, at);
    expect(imgPoint.x * 2 + next.tx).toBeCloseTo(at.x);
    expect(imgPoint.y * 2 + next.ty).toBeCloseTo(at.y);
  });

  it('fitTransform centres and never upscales past max', () => {
    expect(fitTransform(1000, 500, 500, 500)).toEqual({ scale: 0.5, tx: 0, ty: 125 });
    expect(fitTransform(10, 10, 500, 300)).toEqual({ scale: 2, tx: 240, ty: 140 });
    expect(fitTransform(0, 10, 500, 300)).toEqual({ scale: 1, tx: 0, ty: 0 });
  });
});
