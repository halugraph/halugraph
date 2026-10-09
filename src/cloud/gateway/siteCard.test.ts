/**
 * *(featured, spec §13.16 Card data)* `siteCard.ts`: the linear `<head>` scanner, character references, where the
 * picture is in the snapshot, the picture checks, and the whole card — on every OS (pure; the reads are fakes).
 */
import { createHash } from 'node:crypto';
import { CARD_ALT_MAX, CARD_DESCRIPTION_MAX, CARD_IMAGE_MAX_BYTES, CARD_TITLE_MAX } from '../../shared/featured';
import { cpuMs, makeRng } from '../../shared/testHelpers';
import {
  CARD_HTML_MAX_BYTES,
  CARD_MAX_TAGS,
  checkCardImage,
  decodeHtmlBytes,
  decodeReferences,
  extractSiteCard,
  headScan,
  resolveCardImage,
  type CardFiles,
} from './siteCard';

// ---------------------------------------------------------------------------------------------- pictures

function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, 'latin1'), Buffer.from(data), Buffer.alloc(4)]);
}
/** A PNG: IHDR (unless `noIhdr`), an `acTL` before IDAT when `apng`, IDAT, IEND. */
function png(w: number, h: number, o: { apng?: boolean; noIhdr?: boolean; acTLAfterIdat?: boolean; pad?: number } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  if (!o.noIhdr) parts.push(chunk('IHDR', ihdr));
  else parts.push(chunk('tEXt', Buffer.from('x')));
  if (o.pad) parts.push(chunk('tEXt', Buffer.alloc(o.pad, 0x61)));
  if (o.apng) parts.push(chunk('acTL', Buffer.alloc(8)));
  parts.push(chunk('IDAT', Buffer.alloc(20)));
  if (o.acTLAfterIdat) parts.push(chunk('acTL', Buffer.alloc(8)));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}
/** A baseline JPEG with an optional EXIF orientation. */
function jpeg(w: number, h: number, orientation = 0): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];
  if (orientation) {
    const tiff = Buffer.alloc(8 + 2 + 12 + 4);
    tiff.write('II', 0, 'latin1');
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(1, 8);
    tiff.writeUInt16LE(0x0112, 10);
    tiff.writeUInt16LE(3, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(orientation, 18);
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const head = Buffer.from([0xff, 0xe1, 0, 0]);
    head.writeUInt16BE(body.length + 2, 2);
    parts.push(head, body);
  }
  const sof = Buffer.from([0xff, 0xc0, 0, 17, 8, 0, 0, 0, 0, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  parts.push(sof, Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}
function riff(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const head = Buffer.from('RIFF0000', 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}
function riffChunk(type: string, data: Buffer): Buffer {
  const h = Buffer.alloc(8);
  h.write(type, 0, 'latin1');
  h.writeUInt32LE(data.length, 4);
  return Buffer.concat([h, data, Buffer.alloc(data.length & 1)]);
}
/** A lossy WebP (VP8). */
function webpVp8(w: number, h: number): Buffer {
  const d = Buffer.alloc(10);
  d[3] = 0x9d;
  d[4] = 0x01;
  d[5] = 0x2a;
  d.writeUInt16LE(w, 6);
  d.writeUInt16LE(h, 8);
  return riff([riffChunk('VP8 ', d)]);
}
/** An extended WebP (VP8X): `flags` (0x02 = animation), optionally an ANIM chunk. */
function webpVp8x(w: number, h: number, flags: number, o: { anim?: boolean } = {}): Buffer {
  const x = Buffer.alloc(10);
  x[0] = flags;
  x.writeUIntLE(w - 1, 4, 3);
  x.writeUIntLE(h - 1, 7, 3);
  const list = [riffChunk('VP8X', x)];
  if (o.anim) list.push(riffChunk('ANIM', Buffer.alloc(6)));
  list.push(riffChunk('VP8L', Buffer.alloc(8)));
  return riff(list);
}
const gif = (w: number, h: number) => {
  const b = Buffer.from('GIF89a\0\0\0\0', 'latin1');
  b.writeUInt16LE(w, 6);
  b.writeUInt16LE(h, 8);
  return b;
};
const avif = () => {
  const b = Buffer.alloc(24);
  b.writeUInt32BE(24, 0);
  b.write('ftypavif', 4, 'latin1');
  b.write('mif1avif', 16, 'latin1');
  return b;
};
const svg = (w: number) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${w}"></svg>`);

// ---------------------------------------------------------------------------------------------- snapshots

type Entry = Buffer | { size: number; head: Buffer };
/** A fake snapshot: paths (NFC) → bytes, or a size with only its first bytes (a large file). Counts the reads. */
function snapshot(files: Record<string, Entry>) {
  const paths = Object.keys(files).sort();
  const reads: { path: string; max: number; got: number }[] = [];
  const looked: string[] = [];
  const bytesOf = (e: Entry) => (Buffer.isBuffer(e) ? e : e.head);
  const f: CardFiles = {
    lookup(p) {
      looked.push(p);
      const i = paths.indexOf(p);
      if (i < 0) return null;
      const e = files[p];
      return { index: i, size: Buffer.isBuffer(e) ? e.length : e.size, etag: `"${createHash('sha256').update(bytesOf(e)).digest('hex').slice(0, 32)}"` };
    },
    async read(index, max) {
      const p = paths[index];
      const b = bytesOf(files[p]).subarray(0, max);
      reads.push({ path: p, max, got: b.length });
      return b;
    },
  };
  return { files: f, reads, looked, etagOf: (p: string) => f.lookup(p)!.etag };
}
const page = (head: string, body = '<p>hi</p>') => Buffer.from(`<!doctype html><html lang="en"><head>${head}</head><body>${body}</body></html>`);
const card = (head: string, extra: Record<string, Entry> = {}) => extractSiteCard(snapshot({ 'index.html': page(head), ...extra }).files);
const OG = 'https://ann.halugraph.cc/synth/';
const BIG = png(1200, 630);

// ---------------------------------------------------------------------------------------------- the scanner

describe('headScan: one linear pass over the head (spec §13.16 Reading index.html)', () => {
  it('meta keys (property or name, without case; the first wins), the title, the canonical link, script sources', () => {
    const s = headScan(
      '<!DOCTYPE html><html><HEAD><META PROPERTY="OG:Title" CONTENT="First"><meta property="og:title" content="Second">' +
        '<meta name="Description" content=\'One &amp; two\'><meta name=twitter:image content=pic.png>' +
        '<title>Hello &lt;world&gt;</title><link rel="icon canonical" href="https://a.cc/x/"><link rel=canonical href="https://b.cc/">' +
        '<script src="https://cdn.example/a.js"></script><script>var x = "<meta property=\'og:url\' content=\'evil\'>";</script>' +
        '</head><body><meta property="og:image" content="body.png"></body>',
    );
    expect(Object.fromEntries(s.meta)).toEqual({ 'og:title': 'First', description: 'One & two', 'twitter:image': 'pic.png' });
    expect(s.title).toBe('Hello <world>');
    expect(s.canonical).toBe('https://a.cc/x/');
    expect(s.scripts).toEqual(['https://cdn.example/a.js']);
    expect(s.stop).toBe('head');
  });

  it('skips comments, <!…>, <?…>, end tags and the six raw-text elements (title\'s text kept)', () => {
    const s = headScan(
      '<!-- <meta property="og:title" content="c1"> --><!--><!---><meta name="a" content="1">' +
        '<!bogus <meta name="b" content="x"> ><?pi <meta name="c" content="x">?>' +
        '</foo <meta name="d" content="x">>' +
        '<style>a{} <meta name="e" content="x"></style><template><meta name="f" content="x"></template>' +
        '<noscript><meta name="g" content="x"></noscript><textarea><meta name="h" content="x"></textarea>' +
        '<script type="module">if (a </scripts> b) {}</SCRIPT ><title>T <meta name="i" content="x"></TITLE>' +
        '<meta name="z" content="last">',
    );
    expect([...s.meta.keys()]).toEqual(['a', 'z']);
    expect(s.title).toBe('T <meta name="i" content="x">');
  });

  it('`>` inside quotes, unquoted values, self-closing slashes, an attribute named with "=", the first attribute of a name wins', () => {
    const s = headScan('<meta content="a > b" property="og:title"/><meta name=og:description content=plain/text ><meta =x name="k" name="j" content="v" content="w">');
    expect(Object.fromEntries(s.meta)).toEqual({ 'og:title': 'a > b', 'og:description': 'plain/text', k: 'v' });
  });

  it('stops at </head> and at a <body start tag; text and stray "<" in between are fine', () => {
    expect(headScan('<meta name="a" content="1"> 1 < 2 <3 <</head><meta name="b" content="2">').meta.has('b')).toBe(false);
    expect(Object.fromEntries(headScan('<meta name="a" content="1"><body class=x><meta name="b" content="2">').meta)).toEqual({ a: '1' });
    expect(headScan('<meta name="a" content="1"><bodyx><meta name="b" content="2">').meta.has('b')).toBe(true);
  });

  it.each([
    ['a missing -->', '<meta name="a" content="1"><!-- <meta name="b" content="2">'],
    ['a missing >', '<meta name="a" content="1"><meta name="b" content="2"'],
    ['a missing quote', '<meta name="a" content="1"><meta name="b" content="2><meta name=c content=3>'],
    ['a missing end tag', '<meta name="a" content="1"><script><meta name="b" content="2">'],
    ['a missing > of an end tag', '<meta name="a" content="1"><title>x</title <meta name="b" content="2"'],
    ['a missing > of <!…>', '<meta name="a" content="1"><!doctype <meta name="b" content="2"'],
  ])('%s stops the scan there: the rest is text', (_name, html) => {
    const s = headScan(html);
    expect(Object.fromEntries(s.meta)).toEqual({ a: '1' });
    expect(s.stop).toBe('unclosed');
  });

  it(`at most ${CARD_MAX_TAGS} tags; a tag's attributes past 64 skipped; a value over 8 KiB ignored`, () => {
    const many = '<i>'.repeat(CARD_MAX_TAGS - 1) + '<meta name="a" content="1"><meta name="b" content="2">';
    const s = headScan(many);
    expect(s.tags).toBe(CARD_MAX_TAGS);
    expect(s.stop).toBe('tags');
    expect(Object.fromEntries(s.meta)).toEqual({ a: '1' });
    const attrs = (n: number) => Array.from({ length: n }, (_, i) => `x${i}=1`).join(' ');
    expect(headScan(`<meta ${attrs(62)} name="a" content="1">`).meta.get('a')).toBe('1');
    expect(headScan(`<meta ${attrs(63)} name="a" content="1">`).meta.has('a')).toBe(false);
    expect(headScan(`<meta name="a" content="${'x'.repeat(8192)}"><meta name="b" content="${'y'.repeat(8193)}">`).meta.get('a')).toHaveLength(8192);
    expect(headScan(`<meta name="b" content="${'y'.repeat(8193)}">`).meta.has('b')).toBe(false);
  });

  it('decodeHtmlBytes: UTF-8, a BOM dropped, invalid bytes U+FFFD', () => {
    expect(decodeHtmlBytes(Buffer.from([0xef, 0xbb, 0xbf, 0x3c, 0x61]))).toBe('<a');
    expect(decodeHtmlBytes(Buffer.from([0x61, 0xff, 0x62, 0xe2, 0x82]))).toBe('a\ufffdb\ufffd');
    expect(decodeHtmlBytes(Buffer.from('\u00fc<', 'utf8'))).toBe('\u00fc<');
  });
});

describe('character references (HTML\'s rules: the six named, numeric ones)', () => {
  it.each([
    ['&amp;&lt;&gt;&quot;&apos;&nbsp;', '&<>"\'\u00a0'],
    ['&#65;&#x42;&#X43;&#068', 'ABCD'],
    ['&#0;|&#xD800;|&#xdfff;|&#x110000;|&#99999999999999999999;', '\ufffd|\ufffd|\ufffd|\ufffd|\ufffd'],
    ['&#x80;&#x9f;&#150;', '\u20ac\u0178\u2013'],
    ['&#x81;', String.fromCharCode(0x81)],
    ['&copy; &AMP; &amp &unknown; & &#; &#x; &#xZ;', '&copy; &AMP; &amp &unknown; & &#; &#x; &#xZ;'],
    ['&#128512;', '\u{1F600}'],
  ])('%j → %j', (input, want) => {
    expect(decodeReferences(input)).toBe(want);
  });
});

// ---------------------------------------------------------------------------------------------- the picture's place

describe('where the picture is in the snapshot (spec §13.16: bases, resolution, the snapshot path)', () => {
  it.each([
    ['absolute under the halugraph og:url', 'https://ann.halugraph.cc/synth/og-image.png', [OG], 'og-image.png'],
    ['a foreign og:url (the url input): still the snapshot\'s file', 'https://example.com/work/assets/a/b.png', ['https://example.com/work/'], 'assets/a/b.png'],
    ['a stale publishUrl slug (renamed since)', 'https://ann.halugraph.cc/old-name/og-image.png', ['https://ann.halugraph.cc/old-name/'], 'og-image.png'],
    ['relative with og:url', 'assets/n1/pic.png', [OG], 'assets/n1/pic.png'],
    ['relative without a base', 'assets/n1/pic.png', [], 'assets/n1/pic.png'],
    ['./ and dot segments', './assets/../assets/pic.png', [], 'assets/pic.png'],
    ['root-relative without a base', '/assets/pic.png', [], 'assets/pic.png'],
    ['root-relative with og:url: outside its folder', '/assets/pic.png', [OG], null],
    ['og:url naming a file: its folder', 'https://ann.halugraph.cc/synth/og.png', ['https://ann.halugraph.cc/synth/index.html?x=1#y'], 'og.png'],
    ['the canonical link as the second base', 'https://ann.halugraph.cc/synth/og.png', ['https://example.com/', OG], 'og.png'],
    ['http vs https', 'http://ann.halugraph.cc/synth/og.png', [OG], 'og.png'],
    ['host case and the default port', 'https://ANN.HaluGraph.cc:443/synth/og.png', [OG], 'og.png'],
    ['query and fragment ignored', 'og.png?v=2#top', [OG], 'og.png'],
    ['another project of the user', 'https://ann.halugraph.cc/drums/og.png', [OG], null],
    ['off-site', 'https://cdn.example.com/og.png', [OG], null],
    ['another port', 'https://ann.halugraph.cc:8443/synth/og.png', [OG], null],
    ['data:', 'data:image/png;base64,iVBORw0KGgo=', [], null],
    ['javascript:', 'javascript:alert(1)', [OG], null],
    ['blob:', 'blob:https://ann.halugraph.cc/x', [OG], null],
    ['ftp:', 'ftp://ann.halugraph.cc/synth/og.png', [OG], null],
    ['%20 in a name', 'assets/my%20pic.png', [], 'assets/my pic.png'],
    ['an NFD name, taken in NFC', 'assets/u%CC%88.png', [], 'assets/\u00fc.png'],
    ['raw non-ASCII', ' assets/\u00fc.png\n', [], 'assets/\u00fc.png'],
    ['an encoded slash', 'assets%2Fpic.png', [], null],
    ['an encoded backslash', 'assets%5Cpic.png', [], null],
    ['an encoded control character', 'assets/a%0Ab.png', [], null],
    ['a hidden name', 'assets/.secret.png', [], null],
    ['an encoded dot-dot', 'assets/%2e%2e/%2e%2e/x.png', [OG], null],
    ['invalid UTF-8', 'assets/%FF.png', [], null],
    ['a malformed escape', 'assets/%G1.png', [], null],
    ['an empty segment', 'assets//pic.png', [], null],
    ['a folder', 'assets/', [], null],
    ['the folder itself', OG, [OG], null],
    ['empty', '   ', [OG], null],
    ['too long', `assets/${'a'.repeat(2048)}.png`, [], null],
    ['a base that is not http(s) is no base', 'https://ann.halugraph.cc/synth/og.png', ['ftp://ann.halugraph.cc/synth/', 'not a url'], null],
  ])('%s', (_name, value, bases, want) => {
    expect(resolveCardImage(value, bases)).toBe(want);
  });

  it('2048 characters pass, 2049 do not', () => {
    const v = (n: number) => `${'a'.repeat(n - 4)}.png`;
    expect(resolveCardImage(v(2048), [])).toBe(v(2048));
    expect(resolveCardImage(v(2049), [])).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------- the picture's bytes

describe('the picture checks (spec §13.16: by the bytes; still; 1 B…4 MiB; 100…4096 px as displayed)', () => {
  it.each([
    ['PNG', png(1200, 630), { mime: 'image/png', width: 1200, height: 630 }],
    ['JPEG', jpeg(800, 600), { mime: 'image/jpeg', width: 800, height: 600 }],
    ['JPEG with EXIF orientation 6: the sides swap', jpeg(400, 200, 6), { mime: 'image/jpeg', width: 200, height: 400 }],
    ['JPEG with EXIF orientation 3: no swap', jpeg(400, 200, 3), { mime: 'image/jpeg', width: 400, height: 200 }],
    ['WebP (VP8)', webpVp8(640, 480), { mime: 'image/webp', width: 640, height: 480 }],
    ['a still WebP (VP8X)', webpVp8x(1000, 500, 0x10), { mime: 'image/webp', width: 1000, height: 500 }],
    ['100 px', png(100, 4096), { mime: 'image/png', width: 100, height: 4096 }],
  ])('%s passes', (_name, bytes, want) => {
    expect(checkCardImage(bytes, bytes.length)).toEqual(want);
  });

  it.each([
    ['GIF', gif(400, 300)],
    ['AVIF', avif()],
    ['SVG (active content)', svg(400)],
    ['an APNG (acTL before IDAT)', png(400, 300, { apng: true })],
    ['an animated WebP (the VP8X flag)', webpVp8x(400, 300, 0x02)],
    ['an animated WebP (an ANIM chunk)', webpVp8x(400, 300, 0x00, { anim: true })],
    ['a PNG without IHDR (no size)', png(400, 300, { noIhdr: true })],
    ['99 px', png(99, 300)],
    ['4097 px', png(4097, 300)],
    ['EXIF orientation 6 making 4097 px tall', jpeg(4097, 300, 6)],
    ['a JPEG that loses sync', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0x12, 0x34, 0x56])],
    ['nothing', Buffer.alloc(0)],
    ['text', Buffer.from('hello')],
  ])('%s gives no picture', (_name, bytes) => {
    expect(checkCardImage(bytes, Math.max(1, bytes.length))).toBeNull();
  });

  it('an acTL after the first IDAT is not an APNG; a PNG whose IDAT is past the bytes read cannot be told still', () => {
    expect(checkCardImage(png(400, 300, { acTLAfterIdat: true }), 200)).toMatchObject({ mime: 'image/png' });
    const late = png(400, 300, { pad: 300 * 1024 });
    expect(checkCardImage(late.subarray(0, 256 * 1024), late.length)).toBeNull();
  });

  it('size: 1 byte to 4 MiB', () => {
    expect(checkCardImage(BIG, CARD_IMAGE_MAX_BYTES)).not.toBeNull();
    expect(checkCardImage(BIG, CARD_IMAGE_MAX_BYTES + 1)).toBeNull();
    expect(checkCardImage(BIG, 0)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------- the card

describe('extractSiteCard (spec §13.16 Card data)', () => {
  it('the App node\'s real output (absolute addresses under og:url, the screenshot og-image.png): its picture and texts', async () => {
    const head = [
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<title>Neon Synth</title>',
      '<meta name="description" content="A synthesizer you play with the keyboard &amp; the mouse.">',
      '<meta name="theme-color" content="#101820">',
      '<meta property="og:type" content="website">',
      '<meta property="og:site_name" content="Neon Synth">',
      '<meta property="og:title" content="Neon Synth">',
      '<meta property="og:description" content="A synthesizer you play with the keyboard &amp; the mouse.">',
      `<meta property="og:url" content="${OG}">`,
      `<meta property="og:image" content="${OG}og-image.png">`,
      '<meta property="og:image:width" content="1200">',
      '<meta property="og:image:height" content="630">',
      '<meta property="og:image:type" content="image/png">',
      '<meta property="og:image:alt" content="The synth\'s keyboard in neon colours">',
      '<meta name="twitter:card" content="summary_large_image">',
      '<meta name="twitter:title" content="Neon Synth">',
      '<meta name="twitter:description" content="A synthesizer you play with the keyboard &amp; the mouse.">',
      `<meta name="twitter:image" content="${OG}og-image.png">`,
      '<meta name="twitter:image:alt" content="The synth\'s keyboard in neon colours">',
      `<link rel="canonical" href="${OG}">`,
      '<link rel="icon" type="image/svg+xml" href="./icon.svg">',
      '<link rel="apple-touch-icon" href="./apple-touch-icon.png">',
      '<script type="module" src="./assets/index-3f2a.js"></script>',
    ].join('\n');
    const snap = snapshot({ 'index.html': page(head, '<header class="hlg-seo"><h1>Neon Synth</h1></header>'), 'og-image.png': BIG, 'icon.svg': svg(64), 'apple-touch-icon.png': png(180, 180), 'assets/index-3f2a.js': Buffer.from('1') });
    expect(await extractSiteCard(snap.files)).toEqual({
      title: 'Neon Synth',
      description: 'A synthesizer you play with the keyboard & the mouse.',
      image: { path: 'og-image.png', index: snap.files.lookup('og-image.png')!.index, etag: snap.etagOf('og-image.png'), mime: 'image/png', width: 1200, height: 630, size: BIG.length, alt: "The synth's keyboard in neon colours" },
    });
  });

  it('the App node without an address: relative og:image (an embedded picture under assets/<node>/)', async () => {
    const pic = jpeg(1600, 900);
    const c = await card('<title>Drums</title><meta property="og:image" content="assets/n7/cover%20art.jpg">', { 'assets/n7/cover art.jpg': pic });
    expect(c).toEqual({ title: 'Drums', image: expect.objectContaining({ path: 'assets/n7/cover art.jpg', mime: 'image/jpeg', width: 1600, height: 900, size: pic.length, alt: 'Drums' }) });
  });

  it('precedence of the texts and their caps (120 / 300 / 200), cleaned; an empty source falls through', async () => {
    const long = (n: number) => 'w'.repeat(n);
    const c = await card(
      `<title>${long(500)}</title><meta name="twitter:title" content="Twitter"><meta property="og:title" content=" \t ">` +
        `<meta name="description" content="Plain"><meta name="twitter:description" content="${long(400)}">` +
        `<meta property="og:image" content="p.png"><meta name="twitter:image:alt" content="${long(300)}">`,
      { 'p.png': BIG },
    );
    expect(c.title).toBe('Twitter');
    expect(c.description).toBe(`${long(CARD_DESCRIPTION_MAX)}…`);
    expect(c.image?.alt).toBe(`${long(CARD_ALT_MAX)}…`);
    const t = await card(`<title>  ${long(130)} </title>`);
    expect(t).toEqual({ title: `${long(CARD_TITLE_MAX)}…` });
    expect(await card('<meta property="og:description" content="Og"><meta name="description" content="Plain">')).toEqual({ description: 'Og' });
    // control and bidi characters never reach a card
    const ctl = await card(`<title>A${String.fromCharCode(0x202e)}B${String.fromCharCode(7)}C&#x200F;</title>`);
    expect(ctl).toEqual({ title: 'ABC' });
  });

  it('nothing usable: {} (a text card under the slug)', async () => {
    expect(await card('')).toEqual({});
    expect(await card('<meta property="og:image" content="missing.png"><title> </title>')).toEqual({});
    expect(await extractSiteCard(snapshot({ 'a.html': Buffer.from('x') }).files)).toEqual({});
  });

  it('candidates in order: a GIF og:image, then a PNG twitter:image gives the PNG; at most 4 are tried', async () => {
    const c = await card('<meta property="og:image" content="a.gif"><meta name="twitter:image" content="b.png">', { 'a.gif': gif(400, 300), 'b.png': BIG });
    expect(c.image?.path).toBe('b.png');
    const keys = ['og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'twitter:image:src'];
    const head = keys.map((k, i) => `<meta property="${k}" content="p${i}.png">`).join('');
    const snap = snapshot({ 'index.html': page(head), 'p0.png': gif(400, 300), 'p1.png': svg(200), 'p2.png': png(50, 50), 'p3.png': png(400, 300, { apng: true }), 'p4.png': BIG });
    expect(await extractSiteCard(snap.files)).toEqual({});
    expect(snap.looked.filter((p) => p.startsWith('p'))).toEqual(['p0.png', 'p1.png', 'p2.png', 'p3.png']);
    // the same value twice is tried once
    const dup = snapshot({ 'index.html': page('<meta property="og:image" content="g.gif"><meta property="og:image:url" content="g.gif"><meta name="twitter:image" content="ok.png">'), 'g.gif': gif(400, 300), 'ok.png': BIG });
    expect((await extractSiteCard(dup.files)).image?.path).toBe('ok.png');
  });

  it('a PNG named .jpg is image/png (its bytes decide); a file over 4 MiB is never read', async () => {
    expect((await card('<meta property="og:image" content="x.jpg">', { 'x.jpg': BIG })).image).toMatchObject({ path: 'x.jpg', mime: 'image/png' });
    const snap = snapshot({ 'index.html': page('<meta property="og:image" content="huge.png">'), 'huge.png': { size: CARD_IMAGE_MAX_BYTES + 1, head: BIG } });
    expect(await extractSiteCard(snap.files)).toEqual({});
    expect(snap.reads.map((r) => r.path)).toEqual(['index.html']);
  });

  it('bounded reads: a 10 MiB index.html reads 256 KiB; a picture\'s head at most 256 KiB', async () => {
    const html = Buffer.concat([page('<meta property="og:image" content="big.png">'), Buffer.alloc(10 * 1024 * 1024, 0x20)]);
    const pic = Buffer.concat([BIG, Buffer.alloc(3 * 1024 * 1024)]);
    const snap = snapshot({ 'index.html': html, 'big.png': pic });
    expect((await extractSiteCard(snap.files)).image?.size).toBe(pic.length);
    expect(snap.reads).toEqual([
      { path: 'index.html', max: CARD_HTML_MAX_BYTES, got: CARD_HTML_MAX_BYTES },
      { path: 'big.png', max: 256 * 1024, got: 256 * 1024 },
    ]);
  });

  it('meta tags past the first 256 KiB are not read', async () => {
    const html = Buffer.concat([Buffer.from('<head>'), Buffer.alloc(CARD_HTML_MAX_BYTES, 0x20), Buffer.from('<title>Late</title>')]);
    expect(await extractSiteCard(snapshot({ 'index.html': html }).files)).toEqual({});
  });

  it('scriptHosts: off-snapshot hosts of the head\'s <script src> (at most 3, in order); relative and same-folder ones excluded', async () => {
    const scripts = [
      'https://cdn.example.com/a.js',
      './app.js',
      'assets/x.js',
      `${OG}b.js`,
      '//unpkg.com/x.js',
      'data:text/javascript,1',
      'https://cdn.example.com/c.js',
      'https://a.example/1.js',
      'https://b.example/2.js',
    ];
    const c = await card(`<meta property="og:url" content="${OG}">${scripts.map((s) => `<script src="${s}"></script>`).join('')}`);
    expect(c).toEqual({ scriptHosts: ['cdn.example.com', 'unpkg.com', 'a.example'] });
    // another project of the user is off the snapshot too; without a base, only absolute addresses count
    expect(await card(`<meta property="og:url" content="${OG}"><script src="https://ann.halugraph.cc/drums/x.js"></script>`)).toEqual({ scriptHosts: ['ann.halugraph.cc'] });
    expect(await card('<script src="/x.js"></script><script src="https://ok.example:8443/y.js"></script>')).toEqual({ scriptHosts: ['ok.example:8443'] });
    // a script in the body is not in the head
    expect(await extractSiteCard(snapshot({ 'index.html': page('', '<script src="https://late.example/z.js"></script>') }).files)).toEqual({});
  });

  it('never throws: 2000 seeded random documents and pictures (seed 1613)', async () => {
    const rng = makeRng(1613);
    const pieces = [
      '<',
      '>',
      '"',
      "'",
      '=',
      ' ',
      '/',
      '<!--',
      '-->',
      '<!',
      '<?',
      '</',
      '<meta property="og:image" content="',
      '<meta name="twitter:image" content=',
      '<meta property="og:url" content="',
      '<meta property="og:title" content="',
      '<link rel="canonical" href="',
      '<script src="',
      '<script>',
      '</script>',
      '<title>',
      '</title>',
      '</head>',
      '<body',
      'p.png',
      'https://ann.halugraph.cc/synth/',
      '//x/',
      '%',
      '%2e',
      '%FF',
      '&#',
      '&#x',
      '1114112;',
      '&amp;',
      '\u00fc',
      '\ud800',
      String.fromCharCode(0),
      String.fromCharCode(0x202e),
      'javascript:',
      'data:',
      '\n',
    ];
    const pictures = [BIG, png(400, 300, { apng: true }), jpeg(200, 200, 6), webpVp8x(300, 300, 2), gif(1, 1), svg(10)];
    for (let i = 0; i < 2000; i++) {
      let html = '';
      for (let n = rng.int(60); n > 0; n--) html += rng.pick(pieces);
      const pic = Buffer.from(rng.pick(pictures));
      for (let n = rng.int(6); n > 0; n--) pic[rng.int(pic.length)] = rng.int(256);
      const bytes = rng.chance(0.2) ? Buffer.from(Array.from({ length: rng.int(400) }, () => rng.int(256))) : pic.subarray(0, rng.chance(0.2) ? rng.int(pic.length) : pic.length);
      let c;
      try {
        c = await extractSiteCard(snapshot({ 'index.html': Buffer.from(html), 'p.png': bytes, 'synth/p.png': bytes }).files);
      } catch (e) {
        throw new Error(`seed 1613, case ${i}: ${(e as Error).message}`);
      }
      expect(typeof c, `seed 1613, case ${i}`).toBe('object');
    }
  });
});

// ---------------------------------------------------------------------------------------------- budgets

describe('adversarial heads stay linear (spec §13.16: one forward pass, each character a bounded number of times)', () => {
  const K256 = CARD_HTML_MAX_BYTES;
  const fill = (unit: string) => unit.repeat(Math.ceil(K256 / unit.length)).slice(0, K256);
  it.each([
    ['<a repeated', fill('<a')],
    ['<a " repeated', fill('<a "')],
    ["<a ' repeated", fill("<a '")],
    ['<!-- repeated', fill('<!--')],
    ['<script> repeated', fill('<script>')],
    ['<style> repeated', fill('<style>')],
    ['<meta content=" repeated', fill('<meta content="')],
    ['<title></titlex repeated', `<title>${fill('</titlex')}`],
    ['&#x repeated', `<title>${fill('&#x1')}</title>`],
    ['attributes without end', `<meta ${fill('a=b ')}`],
    ['10 000 well-formed tags', '<meta name="k" content="v">'.repeat(10_000)],
  ])('%s: 256 KiB scanned within a tight budget', (_name, html) => {
    const { ms } = cpuMs(() => headScan(html), { runs: 3 });
    expect(ms).toBeLessThan(20);
  });
});
