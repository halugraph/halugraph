/**
 * MIME sniffing + media facts of uploaded attachments (spec §12 "Server & API"). Fixtures are built byte
 * by byte here (no binary fixtures in the repository); every format is also truncated at every length and
 * fuzzed with seeded random bytes — sniffing must never throw.
 */
import { makeRng } from '../shared/testHelpers';
import { cpuMs } from '../shared/testHelpers';
import {
  SNIFF_HEAD_BYTES,
  SNIFF_TAIL_BYTES,
  declaredType,
  isScriptingType,
  extensionType,
  isPassiveType,
  isUtf8Text,
  sniffAsset,
  type SniffInput,
} from './assetSniff';

// ---------------------------------------------------------------------------
// byte builders
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
function bytes(...parts: (number[] | Uint8Array | string)[]): Uint8Array {
  const chunks = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}
const u16be = (n: number) => [(n >> 8) & 255, n & 255];
const u16le = (n: number) => [n & 255, (n >> 8) & 255];
const u24le = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
const u32be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u32le = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const i32le = (n: number) => u32le(n >>> 0);
function u64le(n: number): number[] {
  const lo = n % 2 ** 32;
  const hi = Math.floor(n / 2 ** 32);
  return [...u32le(lo), ...u32le(hi)];
}

function png(width: number, height: number): Uint8Array {
  return bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], u32be(13), 'IHDR', u32be(width), u32be(height), [8, 6, 0, 0, 0], u32be(0), u32be(0), 'IEND', u32be(0));
}

function jpeg(width: number, height: number, opts: { orientation?: number; sof?: number; fill?: boolean } = {}): Uint8Array {
  const parts: (number[] | Uint8Array | string)[] = [[0xff, 0xd8]];
  // APP0 JFIF
  parts.push([0xff, 0xe0], u16be(16), 'JFIF\0', [1, 1, 0], u16be(1), u16be(1), [0, 0]);
  if (opts.orientation !== undefined) {
    // APP1 Exif, big-endian TIFF with one IFD entry: Orientation (0x0112), SHORT, 1
    const tiff = bytes('MM', u16be(42), u32be(8), u16be(1), u16be(0x0112), u16be(3), u32be(1), u16be(opts.orientation), [0, 0], u32be(0));
    parts.push([0xff, 0xe1], u16be(2 + 6 + tiff.length), 'Exif\0\0', tiff);
  }
  // DQT (dummy)
  parts.push([0xff, 0xdb], u16be(4), [0, 1]);
  if (opts.fill) parts.push([0xff, 0xff, 0xff]);
  parts.push([0xff, opts.sof ?? 0xc0], u16be(17), [8], u16be(height), u16be(width), [3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  parts.push([0xff, 0xda], u16be(8), [1, 1, 0, 0, 0x3f, 0], [0x12, 0x34], [0xff, 0xd9]);
  return bytes(...parts);
}

function gif(width: number, height: number, version = '89a'): Uint8Array {
  return bytes(`GIF${version}`, u16le(width), u16le(height), [0, 0, 0], [0x3b]);
}

function riff(form: string, chunks: Uint8Array[]): Uint8Array {
  const body = bytes(form, ...chunks);
  return bytes('RIFF', u32le(body.length), body);
}
function chunk(id: string, data: Uint8Array | number[]): Uint8Array {
  const d = data instanceof Uint8Array ? data : Uint8Array.from(data);
  return bytes(id, u32le(d.length), d, d.length % 2 ? [0] : []);
}

function webpLossy(width: number, height: number): Uint8Array {
  // frame tag (3 bytes) + start code 9d 01 2a + 14-bit width/height (+2 bit scale)
  const data = bytes([0x30, 0x01, 0x00], [0x9d, 0x01, 0x2a],u16le(width & 0x3fff), u16le(height & 0x3fff), new Uint8Array(10));
  return riff('WEBP', [chunk('VP8 ', data)]);
}
function webpLossless(width: number, height: number): Uint8Array {
  const w = width - 1;
  const h = height - 1;
  const bits = (w & 0x3fff) | ((h & 0x3fff) << 14);
  const data = bytes([0x2f], u32le(bits >>> 0), new Uint8Array(8));
  return riff('WEBP', [chunk('VP8L', data)]);
}
function webpExtended(width: number, height: number): Uint8Array {
  const data = bytes([0x10, 0, 0, 0], u24le(width - 1), u24le(height - 1));
  return riff('WEBP', [chunk('VP8X', data), chunk('ANIM', new Uint8Array(6))]);
}

function bmp(width: number, height: number, core = false): Uint8Array {
  const dib = core ? bytes(u32le(12), u16le(width), u16le(height), u16le(1), u16le(24)) : bytes(u32le(40), i32le(width), i32le(height), u16le(1), u16le(24), new Uint8Array(24));
  return bytes('BM', u32le(14 + dib.length), [0, 0, 0, 0], u32le(14 + dib.length), dib);
}

function wav(opts: { sampleRate?: number; channels?: number; bits?: number; seconds?: number; dataSize?: number; extraChunk?: boolean } = {}): { head: Uint8Array; size: number } {
  const rate = opts.sampleRate ?? 44100;
  const channels = opts.channels ?? 2;
  const bits = opts.bits ?? 16;
  const byteRate = (rate * channels * bits) / 8;
  const dataLen = opts.dataSize ?? Math.round((opts.seconds ?? 1) * byteRate);
  const fmt = chunk('fmt ', bytes(u16le(1), u16le(channels), u32le(rate), u32le(byteRate), u16le((channels * bits) / 8), u16le(bits)));
  const list = opts.extraChunk ? chunk('LIST', bytes('INFOISFT', u32le(4), 'test')) : new Uint8Array(0);
  const header = bytes('WAVE', fmt, list, 'data', u32le(opts.dataSize === undefined ? dataLen : opts.dataSize));
  const head = bytes('RIFF', u32le(header.length + dataLen), header, new Uint8Array(Math.min(dataLen, 64)));
  return { head, size: 8 + header.length + dataLen };
}

/** MPEG-1 Layer III frame header at 128 kbps / 44.1 kHz (no padding): frame length 417 bytes. */
function mp3Frame(opts: { bitrateIndex?: number; xingFrames?: number } = {}): Uint8Array {
  const bitrateIndex = opts.bitrateIndex ?? 9; // 128 kbps
  const header = [0xff, 0xfb, (bitrateIndex << 4) | (0 << 2) | 0, 0x64]; // 44.1 kHz, stereo-ish
  const bitrate = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320][bitrateIndex] * 1000;
  const len = Math.floor((144 * bitrate) / 44100);
  const frame = new Uint8Array(len);
  frame.set(header);
  if (opts.xingFrames !== undefined) {
    // side info 32 bytes (MPEG-1, not mono) → "Xing" at 4 + 32
    frame.set(enc.encode('Xing'), 36);
    frame.set(u32be(1), 40); // flags: frames present
    frame.set(u32be(opts.xingFrames), 44);
  }
  return frame;
}
function id3(size = 20): Uint8Array {
  const syncsafe = [(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f];
  return bytes('ID3', [4, 0, 0], syncsafe, new Uint8Array(size));
}

function oggPage(granule: number, packet: Uint8Array, flags = 0x02): Uint8Array {
  const segs: number[] = [];
  let left = packet.length;
  while (left >= 255) {
    segs.push(255);
    left -= 255;
  }
  segs.push(left);
  return bytes('OggS', [0, flags], u64le(granule), u32le(1234), u32le(0), u32le(0), [segs.length], segs, packet);
}
function oggVorbis(sampleRate: number, lastGranule: number): { head: Uint8Array; tail: Uint8Array } {
  const ident = bytes([1], 'vorbis', u32le(0), [2], u32le(sampleRate), u32le(0), u32le(128000), u32le(0), [0xb8, 1]);
  const first = oggPage(0, ident);
  const last = oggPage(lastGranule, new Uint8Array(40), 0x04);
  return { head: bytes(first, new Uint8Array(100)), tail: bytes(new Uint8Array(30), last) };
}
function oggOpus(preSkip: number, lastGranule: number): { head: Uint8Array; tail: Uint8Array } {
  const ident = bytes('OpusHead', [1, 2], u16le(preSkip), u32le(48000), [0, 0, 0]);
  return { head: oggPage(0, ident), tail: oggPage(lastGranule, new Uint8Array(20), 0x04) };
}

function flac(sampleRate: number, totalSamples: number): Uint8Array {
  const si = new Uint8Array(34);
  si.set(u16be(4096), 0);
  si.set(u16be(4096), 2);
  // bytes 10..17: sample rate (20 bits), channels-1 (3), bps-1 (5), total samples (36)
  const channels = 1; // 2 channels → value 1
  const bps = 15; // 16 bits → 15
  const hi = Math.floor(totalSamples / 2 ** 32) & 0xf;
  const lo = totalSamples % 2 ** 32;
  si[10] = (sampleRate >> 12) & 0xff;
  si[11] = (sampleRate >> 4) & 0xff;
  si[12] = ((sampleRate & 0xf) << 4) | (channels << 1) | (bps >> 4);
  si[13] = ((bps & 0xf) << 4) | hi;
  si.set(u32be(lo), 14);
  return bytes('fLaC', [0x80, 0, 0, 34], si);
}

// ---- EBML (WebM / Matroska) ----
function ebmlId(id: number): number[] {
  const out: number[] = [];
  let v = id;
  while (v > 0) {
    out.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return out;
}
function vint(n: number): number[] {
  if (n < 0x7f) return [0x80 | n];
  if (n < 0x3fff) return [0x40 | (n >> 8), n & 0xff];
  return [0x10 | ((n >> 24) & 0x0f), (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}
function el(id: number, data: Uint8Array | number[] | string): Uint8Array {
  const d = typeof data === 'string' ? enc.encode(data) : data instanceof Uint8Array ? data : Uint8Array.from(data);
  return bytes(ebmlId(id), vint(d.length), d);
}
function f64be(x: number): number[] {
  const b = new DataView(new ArrayBuffer(8));
  b.setFloat64(0, x);
  return [...new Uint8Array(b.buffer)];
}
function webm(opts: { doctype?: string; video?: { w: number; h: number }; audio?: boolean; durationMs?: number; unknownSegmentSize?: boolean }): Uint8Array {
  const header = el(0x1a45dfa3, bytes(el(0x4282, opts.doctype ?? 'webm'), el(0x4287, [4]), el(0x4285, [2])));
  const info = el(0x1549a966, bytes(el(0x2ad7b1, u32be(1_000_000)), ...(opts.durationMs !== undefined ? [el(0x4489, f64be(opts.durationMs))] : [])));
  const tracks: Uint8Array[] = [];
  if (opts.audio) tracks.push(el(0xae, bytes(el(0xd7, [1]), el(0x83, [2]), el(0x86, 'A_OPUS'), el(0xe1, bytes(el(0xb5, f64be(48000)), el(0x9f, [2]))))));
  if (opts.video) tracks.push(el(0xae, bytes(el(0xd7, [2]), el(0x83, [1]), el(0x86, 'V_VP8'), el(0xe0, bytes(el(0xb0, u16be(opts.video.w)), el(0xba, u16be(opts.video.h)))))));
  const body = bytes(info, el(0x1654ae6b, bytes(...tracks)), el(0x1f43b675, bytes(el(0xe7, [0]))));
  const segment = opts.unknownSegmentSize ? bytes(ebmlId(0x18538067), [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], body) : bytes(ebmlId(0x18538067), vint(body.length), body);
  return bytes(header, segment);
}

// ---- ISO BMFF (MP4 / M4A / MOV) ----
function box(type: string, ...payload: (Uint8Array | number[] | string)[]): Uint8Array {
  const body = bytes(...payload);
  return bytes(u32be(8 + body.length), type, body);
}
function mp4(opts: { brand?: string; video?: { w: number; h: number }; audio?: boolean; seconds?: number; moovAtEnd?: boolean; mdatSize?: number }): { data: Uint8Array; size: number; tail: Uint8Array; head: Uint8Array } {
  const ftyp = box('ftyp', opts.brand ?? 'isom', u32be(512), 'isommp41');
  const timescale = 1000;
  const mvhd = box('mvhd', [0, 0, 0, 0], u32be(0), u32be(0), u32be(timescale), u32be(Math.round((opts.seconds ?? 2) * timescale)), new Uint8Array(80));
  const traks: Uint8Array[] = [];
  const trak = (handler: string, w: number, h: number) => {
    const tkhd = box('tkhd', [0, 0, 0, 7], new Uint8Array(4 + 4 + 4 + 4 + 4 + 8 + 2 + 2 + 2 + 2 + 36), u32be(w * 65536), u32be(h * 65536));
    const hdlr = box('hdlr', [0, 0, 0, 0], u32be(0), handler, new Uint8Array(12), 'x\0');
    return box('trak', tkhd, box('mdia', hdlr));
  };
  if (opts.audio) traks.push(trak('soun', 0, 0));
  if (opts.video) traks.push(trak('vide', opts.video.w, opts.video.h));
  const moov = box('moov', mvhd, ...traks);
  const mdatBody = new Uint8Array(opts.mdatSize ?? 64);
  const mdat = box('mdat', mdatBody);
  const data = opts.moovAtEnd ? bytes(ftyp, mdat, moov) : bytes(ftyp, moov, mdat);
  return { data, size: data.length, head: data.slice(0, Math.min(data.length, 4096)), tail: data.slice(Math.max(0, data.length - 4096)) };
}

function input(data: Uint8Array, extra: Partial<SniffInput> = {}): SniffInput {
  return { head: data.slice(0, SNIFF_HEAD_BYTES), tail: data.slice(Math.max(0, data.length - SNIFF_TAIL_BYTES)), size: data.length, ...extra };
}

// ---------------------------------------------------------------------------

describe('images', () => {
  it('PNG with dimensions', () => {
    expect(sniffAsset(input(png(640, 480)))).toEqual({ mime: 'image/png', width: 640, height: 480 });
    expect(sniffAsset(input(png(1, 65536)))).toEqual({ mime: 'image/png', width: 1, height: 65536 });
  });

  it('PNG named *.sketch.png is still image/png', () => {
    expect(sniffAsset(input(png(800, 600), { name: 'layout.sketch.png' })).mime).toBe('image/png');
  });

  it('PNG with an implausible IHDR (0 × 0) keeps the type but drops the size', () => {
    expect(sniffAsset(input(png(0, 0)))).toEqual({ mime: 'image/png' });
  });

  it('JPEG (baseline, progressive, fill bytes)', () => {
    expect(sniffAsset(input(jpeg(1920, 1080)))).toEqual({ mime: 'image/jpeg', width: 1920, height: 1080 });
    expect(sniffAsset(input(jpeg(300, 200, { sof: 0xc2 })))).toEqual({ mime: 'image/jpeg', width: 300, height: 200 });
    expect(sniffAsset(input(jpeg(300, 200, { fill: true })))).toEqual({ mime: 'image/jpeg', width: 300, height: 200 });
  });

  it('JPEG: DHT (0xC4) is not mistaken for a frame header', () => {
    const dht = bytes([0xff, 0xd8], [0xff, 0xc4], u16be(7), [0, 0, 5, 0, 7], jpeg(50, 60).slice(2));
    expect(sniffAsset(input(dht))).toEqual({ mime: 'image/jpeg', width: 50, height: 60 });
  });

  it('JPEG: EXIF orientation 5–8 swaps width and height (as displayed)', () => {
    for (const o of [5, 6, 7, 8]) expect(sniffAsset(input(jpeg(4032, 3024, { orientation: o }))), `orientation ${o}`).toEqual({ mime: 'image/jpeg', width: 3024, height: 4032 });
    for (const o of [1, 2, 3, 4]) expect(sniffAsset(input(jpeg(4032, 3024, { orientation: o }))), `orientation ${o}`).toEqual({ mime: 'image/jpeg', width: 4032, height: 3024 });
  });

  it('GIF87a / GIF89a', () => {
    expect(sniffAsset(input(gif(320, 240)))).toEqual({ mime: 'image/gif', width: 320, height: 240 });
    expect(sniffAsset(input(gif(16, 16, '87a')))).toEqual({ mime: 'image/gif', width: 16, height: 16 });
  });

  it('WebP lossy, lossless and extended', () => {
    expect(sniffAsset(input(webpLossy(400, 300)))).toEqual({ mime: 'image/webp', width: 400, height: 300 });
    expect(sniffAsset(input(webpLossless(1024, 768)))).toEqual({ mime: 'image/webp', width: 1024, height: 768 });
    expect(sniffAsset(input(webpExtended(5000, 4000)))).toEqual({ mime: 'image/webp', width: 5000, height: 4000 });
  });

  it('BMP (BITMAPINFOHEADER incl. top-down, and the old core header)', () => {
    expect(sniffAsset(input(bmp(100, 50)))).toEqual({ mime: 'image/bmp', width: 100, height: 50 });
    expect(sniffAsset(input(bmp(100, -50)))).toEqual({ mime: 'image/bmp', width: 100, height: 50 });
    expect(sniffAsset(input(bmp(64, 32, true)))).toEqual({ mime: 'image/bmp', width: 64, height: 32 });
  });

  it('TIFF, AVIF, HEIC, ICO are recognized', () => {
    expect(sniffAsset(input(bytes('II', [42, 0], u32le(8), new Uint8Array(20)))).mime).toBe('image/tiff');
    expect(sniffAsset(input(bytes('MM', [0, 42], u32be(8), new Uint8Array(20)))).mime).toBe('image/tiff');
    expect(sniffAsset(input(box('ftyp', 'avif', u32be(0), 'mif1miaf'))).mime).toBe('image/avif');
    expect(sniffAsset(input(box('ftyp', 'heic', u32be(0), 'mif1heic'))).mime).toBe('image/heic');
    expect(sniffAsset(input(bytes([0, 0, 1, 0, 1, 0], [32, 32, 0, 0], u16le(1), u16le(32), u32le(10), u32le(22), new Uint8Array(10))))).toEqual({ mime: 'image/x-icon', width: 32, height: 32 });
  });
});

describe('SVG, HTML, XML (text sniffing)', () => {
  it('SVG with width / height attributes (px, unitless, physical units at 96 dpi)', () => {
    expect(sniffAsset(input(enc.encode('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"></svg>')))).toEqual({ mime: 'image/svg+xml', width: 200, height: 100 });
    expect(sniffAsset(input(enc.encode("<svg width='20.5px' height='10px'/>")))).toEqual({ mime: 'image/svg+xml', width: 21, height: 10 });
    expect(sniffAsset(input(enc.encode('<svg width="1in" height="2.54cm"/>')))).toEqual({ mime: 'image/svg+xml', width: 96, height: 96 });
  });

  it('SVG falls back to the viewBox (commas, negative origin); percentages are ignored', () => {
    expect(sniffAsset(input(enc.encode('<svg viewBox="0 0 800 600"/>')))).toEqual({ mime: 'image/svg+xml', width: 800, height: 600 });
    expect(sniffAsset(input(enc.encode('<svg width="100%" height="100%" viewBox="-10,-10, 20,40"/>')))).toEqual({ mime: 'image/svg+xml', width: 20, height: 40 });
    expect(sniffAsset(input(enc.encode('<svg width="100%"/>')))).toEqual({ mime: 'image/svg+xml' });
  });

  it('SVG after BOM, XML declaration, comments, doctype and processing instructions', () => {
    const svg = '﻿  <?xml version="1.0" encoding="UTF-8"?>\n<!-- made by hand -->\n<?xml-stylesheet href="x.css"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg:svg xmlns:svg="http://www.w3.org/2000/svg" width="3" height="4"/>';
    expect(sniffAsset(input(enc.encode(svg)))).toEqual({ mime: 'image/svg+xml', width: 3, height: 4 });
  });

  it('SVG with a <script> is still SVG (the server serves it sandboxed)', () => {
    expect(sniffAsset(input(enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).mime).toBe('image/svg+xml');
  });

  it('HTML is recognized whatever the extension or declared type says', () => {
    for (const text of ['<!DOCTYPE html><title>x</title>', '<html><body>hi</body></html>', '  <!-- x -->\n<HEAD><script>1</script>', '<script>alert(1)</script>', '<body onload="x()">', '<iframe src=x>']) {
      expect(sniffAsset(input(enc.encode(text), { name: 'photo.png', declared: 'image/png' })).mime, text).toBe('text/html');
    }
  });

  it('an HTML document with inline SVG is HTML, not SVG', () => {
    expect(sniffAsset(input(enc.encode('<html><body><svg width="1" height="1"></svg></body></html>'))).mime).toBe('text/html');
  });

  it('other XML is application/xml', () => {
    expect(sniffAsset(input(enc.encode('<?xml version="1.0"?><note><to>x</to></note>'))).mime).toBe('application/xml');
  });

  it('UTF-16 SVG (BOM) is recognized', () => {
    const text = '<svg width="5" height="6"/>';
    const le = new Uint8Array(2 + text.length * 2);
    le.set([0xff, 0xfe]);
    for (let i = 0; i < text.length; i++) le[2 + i * 2] = text.charCodeAt(i);
    expect(sniffAsset(input(le))).toEqual({ mime: 'image/svg+xml', width: 5, height: 6 });
  });
});

describe('documents and other binaries', () => {
  it('PDF', () => {
    expect(sniffAsset(input(bytes('%PDF-1.7\n%âãÏÓ\n1 0 obj')))).toEqual({ mime: 'application/pdf' });
  });

  it('fonts', () => {
    expect(sniffAsset(input(bytes('wOFF', new Uint8Array(40)))).mime).toBe('font/woff');
    expect(sniffAsset(input(bytes('wOF2', new Uint8Array(40)))).mime).toBe('font/woff2');
    expect(sniffAsset(input(bytes('OTTO', new Uint8Array(40)))).mime).toBe('font/otf');
    expect(sniffAsset(input(bytes([0, 1, 0, 0], u16be(10), new Uint8Array(40)), { name: 'x.ttf' })).mime).toBe('font/ttf');
  });

  it('zip / gzip', () => {
    expect(sniffAsset(input(bytes('PK', [3, 4], new Uint8Array(30)))).mime).toBe('application/zip');
    expect(sniffAsset(input(bytes([0x1f, 0x8b, 8], new Uint8Array(30)))).mime).toBe('application/gzip');
  });

  it('MIDI', () => {
    expect(sniffAsset(input(bytes('MThd', u32be(6), u16be(1), u16be(2), u16be(480))))).toEqual({ mime: 'audio/midi' });
  });
});

describe('audio', () => {
  it('WAV with duration from the data chunk and the byte rate', () => {
    const w = wav({ seconds: 2.5 });
    expect(sniffAsset({ head: w.head, size: w.size })).toEqual({ mime: 'audio/wav', duration: 2.5 });
  });

  it('WAV with a LIST chunk before data, mono 8-bit 8 kHz', () => {
    const w = wav({ sampleRate: 8000, channels: 1, bits: 8, seconds: 3, extraChunk: true });
    expect(sniffAsset({ head: w.head, size: w.size })).toEqual({ mime: 'audio/wav', duration: 3 });
  });

  it('WAV streamed with an unknown data size (0 / 0xFFFFFFFF) uses the file size', () => {
    for (const bogus of [0, 0xffffffff]) {
      const w = wav({ seconds: 1 });
      const head = w.head.slice();
      // patch the data size
      const idx = Buffer.from(head).indexOf('data');
      head.set(u32le(bogus), idx + 4);
      expect(sniffAsset({ head, size: w.size }).duration, String(bogus)).toBeCloseTo(1, 3);
    }
  });

  it('AIFF', () => {
    expect(sniffAsset(input(bytes('FORM', u32be(100), 'AIFF', new Uint8Array(20)))).mime).toBe('audio/aiff');
  });

  it('MP3 with an ID3 tag and a Xing header (VBR) → duration from the frame count', () => {
    const data = bytes(id3(100), mp3Frame({ xingFrames: 1000 }), mp3Frame(), mp3Frame());
    const r = sniffAsset(input(data));
    expect(r.mime).toBe('audio/mpeg');
    expect(r.duration).toBeCloseTo((1000 * 1152) / 44100, 3);
  });

  it('MP3 without a tag (CBR) → duration estimated from the file size', () => {
    const frames = Array.from({ length: 8 }, () => mp3Frame());
    const data = bytes(...frames);
    const size = 417 * 44100; // pretend the file is long
    const r = sniffAsset({ head: data, size });
    expect(r.mime).toBe('audio/mpeg');
    expect(r.duration).toBeCloseTo((size * 8) / 128000, 1);
  });

  it('bytes that merely start with 0xFFFB are not MP3 without a second frame', () => {
    const data = bytes([0xff, 0xfb, 0x90, 0x64], new Uint8Array(1000).fill(0x55));
    expect(sniffAsset(input(data)).mime).toBe('application/octet-stream');
  });

  it('ADTS AAC', () => {
    // sync 0xFFF, MPEG-4, layer 00, protection absent
    const frame = new Uint8Array(200);
    frame.set([0xff, 0xf1, 0x50, 0x80, 0x19, 0x1f, 0xfc]);
    const len = 200;
    frame[3] = 0x80 | ((len >> 11) & 3);
    frame[4] = (len >> 3) & 0xff;
    frame[5] = ((len & 7) << 5) | 0x1f;
    expect(sniffAsset(input(bytes(frame, frame, frame))).mime).toBe('audio/aac');
  });

  it('OGG Vorbis → audio/ogg with the duration from the last granule position', () => {
    const o = oggVorbis(44100, 44100 * 7);
    expect(sniffAsset({ head: o.head, tail: o.tail, size: 100_000 })).toEqual({ mime: 'audio/ogg', duration: 7 });
  });

  it('OGG Opus → audio/ogg, 48 kHz granules minus the pre-skip', () => {
    const o = oggOpus(312, 48000 * 3 + 312);
    expect(sniffAsset({ head: o.head, tail: o.tail, size: 50_000 })).toEqual({ mime: 'audio/ogg', duration: 3 });
  });

  it('OGG Theora → video/ogg', () => {
    const page = oggPage(0, bytes([0x80], 'theora', new Uint8Array(40)));
    expect(sniffAsset(input(page)).mime).toBe('video/ogg');
  });

  it('OGG without a tail → no duration', () => {
    const o = oggVorbis(44100, 1000);
    expect(sniffAsset({ head: o.head, size: 100_000 })).toEqual({ mime: 'audio/ogg' });
  });

  it('FLAC with duration from STREAMINFO', () => {
    expect(sniffAsset(input(flac(48000, 48000 * 10)))).toEqual({ mime: 'audio/flac', duration: 10 });
    expect(sniffAsset(input(flac(44100, 0)))).toEqual({ mime: 'audio/flac' }); // unknown length
  });
});

describe('video / containers', () => {
  it('WebM with a video track → video/webm with the pixel size and the duration', () => {
    expect(sniffAsset(input(webm({ video: { w: 1280, h: 720 }, audio: true, durationMs: 4500 })))).toEqual({ mime: 'video/webm', width: 1280, height: 720, duration: 4.5 });
  });

  it('WebM with only an audio track (MediaRecorder audio) → audio/webm', () => {
    expect(sniffAsset(input(webm({ audio: true, unknownSegmentSize: true })))).toEqual({ mime: 'audio/webm' });
  });

  it('WebM without tracks in the head → video/webm', () => {
    const data = webm({});
    expect(sniffAsset(input(data)).mime).toBe('video/webm');
  });

  it('Matroska → video/x-matroska / audio/x-matroska', () => {
    expect(sniffAsset(input(webm({ doctype: 'matroska', video: { w: 10, h: 20 } }))).mime).toBe('video/x-matroska');
    expect(sniffAsset(input(webm({ doctype: 'matroska', audio: true }))).mime).toBe('audio/x-matroska');
  });

  it('MP4 with a video track: size and duration (moov first or at the end)', () => {
    for (const moovAtEnd of [false, true]) {
      const m = mp4({ video: { w: 1920, h: 1080 }, audio: true, seconds: 12.5, moovAtEnd, mdatSize: moovAtEnd ? 500_000 : 64 });
      expect(sniffAsset({ head: m.head, tail: m.tail, size: m.size }), `moovAtEnd ${moovAtEnd}`).toEqual({ mime: 'video/mp4', width: 1920, height: 1080, duration: 12.5 });
    }
  });

  it('M4A / audio-only MP4 → audio/mp4', () => {
    const m = mp4({ brand: 'M4A ', audio: true, seconds: 3 });
    expect(sniffAsset(input(m.data))).toEqual({ mime: 'audio/mp4', duration: 3 });
    const n = mp4({ audio: true, seconds: 2 });
    expect(sniffAsset(input(n.data))).toEqual({ mime: 'audio/mp4', duration: 2 });
  });

  it('QuickTime and 3GP', () => {
    expect(sniffAsset(input(mp4({ brand: 'qt  ', video: { w: 2, h: 2 } }).data)).mime).toBe('video/quicktime');
    expect(sniffAsset(input(mp4({ brand: '3gp5', video: { w: 2, h: 2 } }).data)).mime).toBe('video/3gpp');
  });
});

describe('text by extension + UTF-8 check', () => {
  it('CSV, TSV, JSON, plain text, markdown, YAML, shaders', () => {
    const cases: [string, string, string][] = [
      ['data.csv', 'a,b\n1,2\n', 'text/csv'],
      ['DATA.CSV', 'a,b\n1,2\n', 'text/csv'],
      ['t.tsv', 'a\tb\n', 'text/tab-separated-values'],
      ['cfg.json', '{"a": [1, 2, "ü"]}', 'application/json'],
      ['notes.txt', 'hello ünïcödé 🎛', 'text/plain'],
      ['README.md', '# Title\n', 'text/markdown'],
      ['conf.yaml', 'a: 1\n', 'text/yaml'],
      ['conf.yml', 'a: 1\n', 'text/yaml'],
      ['blur.frag', 'void main() {}', 'text/plain'],
      ['blur.glsl', 'void main() {}', 'text/plain'],
      ['k.wgsl', '@fragment fn f() {}', 'text/plain'],
    ];
    for (const [name, text, mime] of cases) expect(sniffAsset(input(enc.encode(text), { name })).mime, name).toBe(mime);
  });

  it('binary content with a text extension is not text', () => {
    expect(sniffAsset(input(Uint8Array.from([0, 1, 2, 3, 0xff, 0xfe, 0]), { name: 'data.csv' })).mime).toBe('application/octet-stream');
    expect(sniffAsset(input(Uint8Array.from([0xc3, 0x28, 0x41]), { name: 'bad.txt' })).mime).toBe('application/octet-stream');
  });

  it('a multi-byte character cut at the end of the head is still UTF-8', () => {
    const text = enc.encode('ab€'); // € = 3 bytes
    expect(isUtf8Text(text.slice(0, 3), true)).toBe(true);
    expect(isUtf8Text(text.slice(0, 3), false)).toBe(false);
    expect(isUtf8Text(text, false)).toBe(true);
    expect(isUtf8Text(Uint8Array.from([0x61, 0]), false)).toBe(false);
  });

  it('an empty file with a text extension is text; without one it is octet-stream', () => {
    expect(sniffAsset(input(new Uint8Array(0), { name: 'empty.csv' })).mime).toBe('text/csv');
    expect(sniffAsset(input(new Uint8Array(0), { name: 'empty' })).mime).toBe('application/octet-stream');
  });

  it('magic bytes win over the extension', () => {
    expect(sniffAsset(input(png(2, 3), { name: 'data.csv' }))).toEqual({ mime: 'image/png', width: 2, height: 3 });
    expect(sniffAsset(input(png(2, 3), { name: 'photo.jpg', declared: 'image/jpeg' })).mime).toBe('image/png');
  });
});

describe('declared type fallback', () => {
  it('a well-formed declared type is used when nothing matched', () => {
    expect(sniffAsset(input(Uint8Array.from([1, 2, 3, 4]), { declared: 'application/x-custom; charset=binary' })).mime).toBe('application/x-custom');
    expect(sniffAsset(input(Uint8Array.from([1, 2, 3, 4]), { declared: 'Model/GLTF-Binary' })).mime).toBe('model/gltf-binary');
  });

  it('octet-stream, malformed and missing declared types → application/octet-stream', () => {
    for (const declared of [undefined, '', 'application/octet-stream', 'nonsense', 'a/b/c', 'text/ plain', '*/*', 'image/*', 'x'.repeat(200) + '/y']) {
      expect(sniffAsset(input(Uint8Array.from([1, 2, 3, 4]), { declared })).mime, String(declared)).toBe('application/octet-stream');
    }
  });

  it('(M7) a declared scripting type is never used: */javascript, */ecmascript, text/jscript, application/wasm → octet-stream', () => {
    for (const declared of ['text/javascript', 'application/javascript', 'Application/JavaScript; charset=utf-8', 'application/x-javascript', 'text/ecmascript', 'application/ecmascript', 'text/jscript', 'application/wasm', 'text/x-ecmascript', 'application/x-ecmascript']) {
      expect(declaredType(declared), declared).toBeNull();
      expect(sniffAsset(input(Uint8Array.from([0x61, 0x6c, 0x65, 0x72, 0x74]), { name: 'x.js', declared })).mime, declared).toBe('application/octet-stream');
    }
    for (const t of ['text/javascript', 'application/x-javascript', 'text/ecmascript', 'text/jscript', 'application/wasm', 'TEXT/JAVASCRIPT; charset=utf-8', ' application/wasm ']) expect(isScriptingType(t), t).toBe(true);
    for (const t of ['application/json', 'text/plain', 'text/html', 'application/javascript-like', 'image/png', 'application/wasm2', 'text/jscript.encode']) expect(isScriptingType(t), t).toBe(false);
  });

  // every JavaScript MIME type essence of the WHATWG MIME Sniffing standard, plus WebAssembly (and its x- form)
  const WHATWG_SCRIPTING = [
    'application/ecmascript',
    'application/javascript',
    'application/x-ecmascript',
    'application/x-javascript',
    'text/ecmascript',
    'text/javascript',
    'text/javascript1.0',
    'text/javascript1.1',
    'text/javascript1.2',
    'text/javascript1.3',
    'text/javascript1.4',
    'text/javascript1.5',
    'text/jscript',
    'text/livescript',
    'text/x-ecmascript',
    'text/x-javascript',
    'application/wasm',
    'application/x-wasm',
  ];

  it('(M7, review #39) every WHATWG JavaScript MIME type (text/javascript1.0–1.5, text/livescript …) and application/x-wasm is scripting: never stored from a declared type', () => {
    for (const t of WHATWG_SCRIPTING) {
      expect(isScriptingType(t), t).toBe(true);
      expect(isScriptingType(`${t.toUpperCase()}; charset=utf-8`), t).toBe(true);
      expect(declaredType(t), t).toBeNull();
      expect(sniffAsset(input(Uint8Array.from([0x61, 0x6c, 0x65, 0x72, 0x74]), { name: 'x.js', declared: t })).mime, t).toBe('application/octet-stream');
    }
    expect(isScriptingType('text/javascript;goal=module')).toBe(true);
    for (const t of ['text/javascript2-like', 'text/livescripts', 'application/x-wasmer', 'text/plain', 'text/x-script', 'text/typescript', 'application/vnd.foo+json']) expect(isScriptingType(t), t).toBe(false);
  });

  it('(M7, review #39) the same rule as the gateway (src/cloud/gateway/policy.ts): one answer for every type', async () => {
    const gateway = (await import('../cloud/gateway/policy')).isScriptingType;
    const corpus = [
      ...WHATWG_SCRIPTING,
      'TEXT/JavaScript; charset=utf-8',
      'text/javascript;goal=module',
      'application/vnd.foo+javascript',
      'text/x-livescript',
      'application/json',
      'text/plain',
      'text/html',
      'image/png',
      'image/svg+xml',
      'application/octet-stream',
      'application/javascript-like',
      'application/wasm2',
      'text/jscript.encode',
      'text/typescript',
      '',
    ];
    for (const t of corpus) expect(isScriptingType(t), t).toBe(gateway(t));
  });

  it('declaredType normalizes', () => {
    expect(declaredType('Image/PNG ; foo=bar')).toBe('image/png');
    expect(declaredType('application/vnd.api+json')).toBe('application/vnd.api+json');
    expect(declaredType(undefined)).toBeNull();
    expect(declaredType('application/octet-stream')).toBeNull();
  });

  it('extensionType', () => {
    expect(extensionType('x.CSV')).toBe('text/csv');
    expect(extensionType('x.sketch.png')).toBeNull(); // binary extensions are never trusted
    expect(extensionType('noext')).toBeNull();
    expect(extensionType('.csv')).toBe('text/csv');
  });
});

describe('isPassiveType (what may be served without a CSP sandbox)', () => {
  it('raster images, audio, video and fonts are passive', () => {
    for (const t of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif', 'audio/mpeg', 'audio/webm', 'video/mp4', 'font/woff2']) expect(isPassiveType(t), t).toBe(true);
  });
  it('SVG, HTML, XML, PDF, text and anything unknown are not', () => {
    for (const t of ['image/svg+xml', 'text/html', 'application/xml', 'text/xml', 'application/pdf', 'text/plain', 'text/csv', 'application/json', 'application/octet-stream', 'application/x-custom', 'image/svg+xml; charset=utf-8', 'IMAGE/SVG+XML'])
      expect(isPassiveType(t), t).toBe(false);
  });
});

describe('robustness', () => {
  const FORMATS: [string, Uint8Array][] = [
    ['png', png(10, 10)],
    ['jpeg', jpeg(10, 10, { orientation: 6 })],
    ['gif', gif(10, 10)],
    ['webp-lossy', webpLossy(10, 10)],
    ['webp-lossless', webpLossless(10, 10)],
    ['webp-x', webpExtended(10, 10)],
    ['bmp', bmp(10, 10)],
    ['wav', wav({ seconds: 0.01 }).head],
    ['mp3', bytes(id3(10), mp3Frame({ xingFrames: 10 }), mp3Frame())],
    ['ogg', oggVorbis(44100, 10).head],
    ['flac', flac(44100, 1000)],
    ['webm', webm({ video: { w: 10, h: 10 }, audio: true, durationMs: 10 })],
    ['mp4', mp4({ video: { w: 10, h: 10 }, audio: true }).data],
    ['svg', enc.encode('<?xml version="1.0"?><svg width="10" height="10" viewBox="0 0 10 10"/>')],
  ];

  function checkShape(r: ReturnType<typeof sniffAsset>, label: string): void {
    expect(typeof r.mime, label).toBe('string');
    expect(r.mime, label).toMatch(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/);
    for (const k of ['width', 'height'] as const) if (r[k] !== undefined) expect(Number.isInteger(r[k]) && r[k]! > 0, `${label} ${k}=${r[k]}`).toBe(true);
    if (r.duration !== undefined) expect(Number.isFinite(r.duration) && r.duration >= 0, `${label} duration=${r.duration}`).toBe(true);
  }

  it('every format truncated at every length never throws and keeps a sane shape', () => {
    for (const [label, data] of FORMATS) {
      for (let n = 0; n <= data.length; n++) {
        const cut = data.slice(0, n);
        checkShape(sniffAsset({ head: cut, tail: cut, size: n, name: `f.${label}` }), `${label}[0:${n}]`);
        checkShape(sniffAsset({ head: cut, size: data.length * 10 }), `${label}[0:${n}] big`);
      }
    }
  });

  it('seeded random mutations of every format never throw', () => {
    const seed = 0x5eed_a55e;
    const rng = makeRng(seed);
    for (let round = 0; round < 400; round++) {
      for (const [label, data] of FORMATS) {
        const m = data.slice();
        const flips = 1 + rng.int(8);
        for (let i = 0; i < flips && m.length; i++) m[rng.int(m.length)] = rng.int(256);
        const size = rng.chance(0.5) ? m.length : rng.int(2 ** 31);
        try {
          checkShape(sniffAsset({ head: m, tail: rng.chance(0.5) ? m : undefined, size, name: rng.pick(['a.csv', 'b.png', '', 'c.json']) }), `${label} round ${round}`);
        } catch (err) {
          throw new Error(`seed ${seed} round ${round} ${label}: ${(err as Error).message}`);
        }
      }
    }
  });

  it('seeded random garbage (incl. magic prefixes) never throws', () => {
    const seed = 20260930;
    const rng = makeRng(seed);
    const prefixes = ['', 'RIFF', 'OggS', 'fLaC', 'ID3', '\x89PNG\r\n\x1a\n', 'GIF89a', 'BM', '%PDF-', '<svg', '<?xml', 'MThd', 'FORM'];
    for (let round = 0; round < 3000; round++) {
      const len = rng.int(600);
      const data = new Uint8Array(len);
      for (let i = 0; i < len; i++) data[i] = rng.int(256);
      const prefix = enc.encode(rng.pick(prefixes));
      const withPrefix = bytes(prefix, data);
      // EBML / ftyp prefixes too
      if (round % 3 === 0) withPrefix.set([0x1a, 0x45, 0xdf, 0xa3].slice(0, Math.min(4, withPrefix.length)));
      if (round % 5 === 0 && withPrefix.length >= 8) withPrefix.set(enc.encode('ftyp'), 4);
      try {
        checkShape(sniffAsset({ head: withPrefix, tail: data, size: rng.chance(0.3) ? 0 : withPrefix.length + rng.int(1e9) }), `round ${round}`);
      } catch (err) {
        throw new Error(`seed ${seed} round ${round}: ${(err as Error).message}`);
      }
    }
  });

  it('deeply nested / self-referencing containers terminate', () => {
    // EBML element claiming a huge size, MP4 box of size 0 ("to end of file") and size 1 (64-bit)
    const ebml = bytes([0x1a, 0x45, 0xdf, 0xa3], [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], new Uint8Array(50));
    checkShape(sniffAsset({ head: ebml, size: 1e12 }), 'ebml');
    const zeroBox = bytes(box('ftyp', 'isom', u32be(0)), u32be(0), 'moov', new Uint8Array(20));
    checkShape(sniffAsset({ head: zeroBox, size: zeroBox.length }), 'box0');
    const bigBox = bytes(box('ftyp', 'isom', u32be(0)), u32be(1), 'mdat', u32be(0xffffffff), u32be(0xffffffff), new Uint8Array(8));
    checkShape(sniffAsset({ head: bigBox, size: bigBox.length }), 'box1');
    const nested = bytes(box('ftyp', 'isom', u32be(0)), ...Array.from({ length: 1 }, () => box('moov', box('trak', box('mdia', box('mdia', box('mdia')))))));
    checkShape(sniffAsset({ head: nested, size: nested.length }), 'nested');
  });

  it('sniffing a 256 KB head stays cheap (< 20 ms)', () => {
    const rng = makeRng(7);
    const big = new Uint8Array(SNIFF_HEAD_BYTES);
    for (let i = 0; i < big.length; i++) big[i] = 0x20 + rng.int(90);
    const { ms } = cpuMs(() => sniffAsset({ head: big, size: big.length * 100, name: 'big.csv' }));
    expect(ms).toBeLessThan(20);
    const jpegLike = bytes([0xff, 0xd8], ...Array.from({ length: 4000 }, () => bytes([0xff, 0xe2], u16be(60), new Uint8Array(58))));
    expect(cpuMs(() => sniffAsset({ head: jpegLike.slice(0, SNIFF_HEAD_BYTES), size: jpegLike.length })).ms).toBeLessThan(20);
  });
});
