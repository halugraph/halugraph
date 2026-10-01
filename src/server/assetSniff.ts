/**
 * MIME sniffing and media facts for attached files (spec §12 "Server & API"). Pure: it looks only at the
 * bytes it is given — the first `SNIFF_HEAD_BYTES` of the file (`head`), optionally the last
 * `SNIFF_TAIL_BYTES` (`tail`, where OGG keeps its last granule position and MP4 often its `moov` box) —
 * plus the file size, the original name and the declared Content-Type. It never throws: garbage in →
 * `application/octet-stream` (every parser is bounds-checked and bails out on nonsense; fuzzed with seeded
 * random bytes in the tests).
 *
 * Order: magic bytes (binary formats) → markup sniffing (HTML wins over SVG / XML, whatever the name or
 * declared type says — so an HTML file can never be served as something harmless-looking) → text by
 * extension (CSV, TSV, JSON, plain text, markdown, YAML, shaders; only when the bytes are UTF-8 without NUL)
 * → the declared type (well-formed, not octet-stream) → `application/octet-stream`.
 *
 * Recognized: PNG, JPEG (EXIF orientation 5–8 swaps the reported size, i.e. the size as displayed), GIF,
 * WebP (VP8 / VP8L / VP8X), BMP, TIFF, ICO, AVIF / HEIC (ftyp brands), SVG (width / height in px or
 * physical units at 96 dpi, else the viewBox; UTF-8 or UTF-16), HTML, XML, PDF, WOFF / WOFF2 / OTF / TTF,
 * ZIP, GZIP, MIDI, WAV (duration from the data chunk), AIFF, MP3 (ID3 / frame sync; duration from a
 * Xing / Info / VBRI frame count, else the CBR estimate from the size), ADTS AAC, OGG (Vorbis / Opus →
 * audio/ogg, Theora → video/ogg; duration from the last page's granule position in `tail`), FLAC (duration
 * from STREAMINFO), WebM / Matroska (audio-only → audio/*; pixel size, duration), MP4 / M4A / MOV / 3GP
 * (audio-only → audio/mp4; pixel size and duration from `moov`, also when `moov` sits in the tail).
 *
 * `isPassiveType` says which types the server may serve without `Content-Security-Policy: sandbox`:
 * raster images, audio, video and fonts. Everything else (SVG, HTML, XML, PDF, text, unknown) gets it.
 * *(M7)* A declared scripting type (`isScriptingType`: JavaScript, ECMAScript, JScript, WebAssembly) is never
 * taken over — the file becomes `application/octet-stream`, also in local mode (spec §12).
 */

/** How many bytes of the file's start the sniffer wants. */
export const SNIFF_HEAD_BYTES = 256 * 1024;
/** How many bytes of the file's end the sniffer wants (OGG duration, MP4 `moov` at the end). */
export const SNIFF_TAIL_BYTES = 64 * 1024;

export interface SniffInput {
  /** The first bytes of the file (up to SNIFF_HEAD_BYTES; fewer when the file is shorter). */
  head: Uint8Array;
  /** The last bytes of the file (up to SNIFF_TAIL_BYTES), when available. */
  tail?: Uint8Array;
  /** Size of the whole file in bytes. */
  size: number;
  /** Original / stored file name (for text types by extension). */
  name?: string;
  /** The Content-Type the uploader declared (fallback only). */
  declared?: string;
}

export interface SniffResult {
  mime: string;
  width?: number;
  height?: number;
  /** Seconds. */
  duration?: number;
}

const OCTET = 'application/octet-stream';

// ---------------------------------------------------------------------------
// small byte helpers (all bounds-checked: out of range → NaN / false)
// ---------------------------------------------------------------------------

function u8(b: Uint8Array, o: number): number {
  return o >= 0 && o < b.length ? b[o] : Number.NaN;
}
function u16be(b: Uint8Array, o: number): number {
  return o >= 0 && o + 2 <= b.length ? (b[o] << 8) | b[o + 1] : Number.NaN;
}
function u16le(b: Uint8Array, o: number): number {
  return o >= 0 && o + 2 <= b.length ? b[o] | (b[o + 1] << 8) : Number.NaN;
}
function u24le(b: Uint8Array, o: number): number {
  return o >= 0 && o + 3 <= b.length ? b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) : Number.NaN;
}
function u32be(b: Uint8Array, o: number): number {
  return o >= 0 && o + 4 <= b.length ? b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) : Number.NaN;
}
function u32le(b: Uint8Array, o: number): number {
  return o >= 0 && o + 4 <= b.length ? b[o + 3] * 0x1000000 + ((b[o + 2] << 16) | (b[o + 1] << 8) | b[o]) : Number.NaN;
}
function i32le(b: Uint8Array, o: number): number {
  const v = u32le(b, o);
  return v >= 0x80000000 ? v - 0x100000000 : v;
}
function u64be(b: Uint8Array, o: number): number {
  const hi = u32be(b, o);
  const lo = u32be(b, o + 4);
  return hi * 0x100000000 + lo;
}
function u64le(b: Uint8Array, o: number): number {
  const lo = u32le(b, o);
  const hi = u32le(b, o + 4);
  return hi * 0x100000000 + lo;
}
function ascii(b: Uint8Array, o: number, n: number): string {
  if (o < 0 || o + n > b.length) return '';
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(b[o + i]);
  return s;
}
function startsWith(b: Uint8Array, text: string, o = 0): boolean {
  if (o < 0 || o + text.length > b.length) return false;
  for (let i = 0; i < text.length; i++) if (b[o + i] !== text.charCodeAt(i)) return false;
  return true;
}
function lastIndexOfAscii(b: Uint8Array, text: string): number {
  for (let i = b.length - text.length; i >= 0; i--) if (startsWith(b, text, i)) return i;
  return -1;
}

/** A positive integer pixel size, or undefined. */
function dim(n: number): number | undefined {
  return Number.isFinite(n) && n >= 1 && n <= 1e9 ? Math.round(n) : undefined;
}
/** A finite, non-negative duration in seconds (rounded to µs), or undefined. */
function seconds(n: number): number | undefined {
  return Number.isFinite(n) && n >= 0 && n < 1e9 ? Math.round(n * 1e6) / 1e6 : undefined;
}

function withFacts(mime: string, facts: { width?: number; height?: number; duration?: number } = {}): SniffResult {
  const r: SniffResult = { mime };
  const w = dim(facts.width ?? Number.NaN);
  const h = dim(facts.height ?? Number.NaN);
  if (w !== undefined && h !== undefined) {
    r.width = w;
    r.height = h;
  }
  const d = facts.duration === undefined ? undefined : seconds(facts.duration);
  if (d !== undefined) r.duration = d;
  return r;
}

// ---------------------------------------------------------------------------
// images
// ---------------------------------------------------------------------------

function sniffPng(b: Uint8Array): SniffResult | null {
  if (!startsWith(b, '\x89PNG\r\n\x1a\n')) return null;
  if (!startsWith(b, 'IHDR', 12)) return withFacts('image/png');
  return withFacts('image/png', { width: u32be(b, 16), height: u32be(b, 20) });
}

/** EXIF orientation (1–8) from an APP1 "Exif\0\0" segment body, or 0. */
function exifOrientation(b: Uint8Array, start: number, end: number): number {
  if (!startsWith(b, 'Exif\0\0', start)) return 0;
  const tiff = start + 6;
  const order = ascii(b, tiff, 2);
  const le = order === 'II';
  if (!le && order !== 'MM') return 0;
  const r16 = (o: number) => (o + 2 <= end ? (le ? u16le(b, o) : u16be(b, o)) : Number.NaN);
  const r32 = (o: number) => (o + 4 <= end ? (le ? u32le(b, o) : u32be(b, o)) : Number.NaN);
  const ifd = tiff + r32(tiff + 4);
  const count = r16(ifd);
  if (!Number.isFinite(count)) return 0;
  for (let i = 0; i < Math.min(count, 256); i++) {
    const entry = ifd + 2 + i * 12;
    if (r16(entry) === 0x0112) {
      const v = r16(entry + 8);
      return Number.isFinite(v) && v >= 1 && v <= 8 ? v : 0;
    }
  }
  return 0;
}

function sniffJpeg(b: Uint8Array): SniffResult | null {
  if (!(b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)) return null;
  let o = 2;
  let orientation = 0;
  for (let guard = 0; guard < 100_000 && o + 4 <= b.length; guard++) {
    if (b[o] !== 0xff) return withFacts('image/jpeg'); // lost sync
    let marker = b[o + 1];
    while (marker === 0xff && o + 2 < b.length) {
      o++; // fill bytes
      marker = b[o + 1];
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      o += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break; // end of image / start of scan: no frame header seen
    const len = u16be(b, o + 2);
    if (!Number.isFinite(len) || len < 2) break;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const height = u16be(b, o + 5);
      const width = u16be(b, o + 7);
      const swap = orientation >= 5 && orientation <= 8;
      return withFacts('image/jpeg', swap ? { width: height, height: width } : { width, height });
    }
    if (marker === 0xe1 && orientation === 0) orientation = exifOrientation(b, o + 4, Math.min(b.length, o + 2 + len));
    o += 2 + len;
  }
  return withFacts('image/jpeg');
}

function sniffGif(b: Uint8Array): SniffResult | null {
  if (!startsWith(b, 'GIF87a') && !startsWith(b, 'GIF89a')) return null;
  return withFacts('image/gif', { width: u16le(b, 6), height: u16le(b, 8) });
}

function sniffWebp(b: Uint8Array): SniffResult | null {
  if (!startsWith(b, 'RIFF') || !startsWith(b, 'WEBP', 8)) return null;
  const kind = ascii(b, 12, 4);
  if (kind === 'VP8 ' && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
    return withFacts('image/webp', { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff });
  }
  if (kind === 'VP8L' && b[20] === 0x2f) {
    const bits = u32le(b, 21);
    return withFacts('image/webp', { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 });
  }
  if (kind === 'VP8X') return withFacts('image/webp', { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 });
  return withFacts('image/webp');
}

function sniffBmp(b: Uint8Array): SniffResult | null {
  if (!startsWith(b, 'BM') || b.length < 18) return null;
  const dibSize = u32le(b, 14);
  if (dibSize === 12) return withFacts('image/bmp', { width: u16le(b, 18), height: u16le(b, 20) });
  if (dibSize >= 40 && dibSize <= 256) return withFacts('image/bmp', { width: i32le(b, 18), height: Math.abs(i32le(b, 22)) });
  return null; // "BM" alone is too weak a signature
}

function sniffTiff(b: Uint8Array): SniffResult | null {
  if ((startsWith(b, 'II') && b[2] === 42 && b[3] === 0) || (startsWith(b, 'MM') && b[2] === 0 && b[3] === 42)) return withFacts('image/tiff');
  return null;
}

function sniffIco(b: Uint8Array): SniffResult | null {
  if (!(b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0)) return null;
  const count = u16le(b, 4);
  if (!(count >= 1 && count <= 256) || b.length < 22 || b[9] !== 0) return null;
  const planes = u16le(b, 10);
  if (planes > 1) return null;
  return withFacts('image/x-icon', { width: b[6] || 256, height: b[7] || 256 });
}

// ---------------------------------------------------------------------------
// markup (HTML / SVG / XML), UTF-8 / UTF-16
// ---------------------------------------------------------------------------

const MARKUP_SCAN_BYTES = 8 * 1024;

function decodeStart(b: Uint8Array): string {
  const slice = b.subarray(0, MARKUP_SCAN_BYTES);
  try {
    if (slice[0] === 0xff && slice[1] === 0xfe) return new TextDecoder('utf-16le').decode(slice.subarray(2));
    if (slice[0] === 0xfe && slice[1] === 0xff) return new TextDecoder('utf-16be').decode(slice.subarray(2));
    return new TextDecoder('utf-8').decode(slice).replace(/^﻿/, '');
  } catch {
    return '';
  }
}

const HTML_TAGS = new Set(['html', 'head', 'body', 'script', 'iframe', 'h1', 'div', 'font', 'table', 'a', 'style', 'title', 'b', 'br', 'p', 'meta', 'link', 'object', 'embed', 'frameset', 'form']);

/**
 * The first element of a markup document after the prolog (whitespace, XML declaration, comments,
 * processing instructions, doctype): its name (lowercase, namespace prefix dropped) and the text from it.
 * `doctype` = the doctype's text when one was seen. null when the text does not start with markup.
 */
function firstElement(text: string): { name: string; rest: string; doctype: string; xmlDecl: boolean } | null {
  let i = 0;
  let doctype = '';
  let xmlDecl = false;
  for (let guard = 0; guard < 200; guard++) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] !== '<') return null;
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end < 0) return null;
      i = end + 3;
    } else if (text.startsWith('<?', i)) {
      if (/^<\?xml[\s?]/i.test(text.slice(i, i + 6))) xmlDecl = true;
      const end = text.indexOf('?>', i + 2);
      if (end < 0) return null;
      i = end + 2;
    } else if (/^<!doctype/i.test(text.slice(i, i + 9))) {
      const end = text.indexOf('>', i);
      if (end < 0) return null;
      doctype = text.slice(i + 9, end).trim().toLowerCase();
      i = end + 1;
    } else {
      const m = /^<([A-Za-z_][\w.:-]*)/.exec(text.slice(i, i + 200));
      if (!m) return null;
      const name = m[1].toLowerCase();
      return { name: name.includes(':') ? name.slice(name.lastIndexOf(':') + 1) : name, rest: text.slice(i), doctype, xmlDecl };
    }
  }
  return null;
}

const UNIT_PX: Record<string, number> = { '': 1, px: 1, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6 };

function svgLength(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const m = /^\s*([+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z]*)\s*$/i.exec(value);
  if (!m) return undefined;
  const factor = UNIT_PX[m[2].toLowerCase()];
  return factor === undefined ? undefined : Number(m[1]) * factor;
}

function svgAttr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return m ? (m[2] ?? m[3]) : undefined;
}

function sniffMarkup(b: Uint8Array): SniffResult | null {
  const text = decodeStart(b);
  if (!text) return null;
  const first = firstElement(text);
  if (!first) return null;
  if (first.doctype.startsWith('html') || HTML_TAGS.has(first.name)) return withFacts('text/html');
  if (first.name === 'svg') {
    const end = first.rest.indexOf('>');
    const tag = end >= 0 ? first.rest.slice(0, end) : first.rest.slice(0, 2000);
    let width = svgLength(svgAttr(tag, 'width'));
    let height = svgLength(svgAttr(tag, 'height'));
    if (width === undefined || height === undefined) {
      const vb = svgAttr(tag, 'viewBox')?.trim().split(/[\s,]+/).map(Number);
      if (vb && vb.length === 4 && vb.every(Number.isFinite)) {
        width = vb[2];
        height = vb[3];
      }
    }
    return withFacts('image/svg+xml', { width, height });
  }
  if (first.xmlDecl || first.doctype) return withFacts('application/xml');
  return null;
}

// ---------------------------------------------------------------------------
// documents, fonts, archives
// ---------------------------------------------------------------------------

function sniffMisc(b: Uint8Array): SniffResult | null {
  if (startsWith(b, '%PDF-')) return withFacts('application/pdf');
  if (startsWith(b, 'wOFF')) return withFacts('font/woff');
  if (startsWith(b, 'wOF2')) return withFacts('font/woff2');
  if (startsWith(b, 'OTTO')) return withFacts('font/otf');
  if ((b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0) || startsWith(b, 'true')) {
    const tables = u16be(b, 4);
    if (tables >= 1 && tables <= 100) return withFacts('font/ttf');
  }
  if (startsWith(b, 'PK\x03\x04') || startsWith(b, 'PK\x05\x06')) return withFacts('application/zip');
  if (b[0] === 0x1f && b[1] === 0x8b && b[2] === 8) return withFacts('application/gzip');
  if (startsWith(b, 'MThd') && u32be(b, 4) === 6) return withFacts('audio/midi');
  return null;
}

// ---------------------------------------------------------------------------
// audio
// ---------------------------------------------------------------------------

/** RIFF chunks after the form type: `{ id, data offset, declared size }`. */
function riffChunks(b: Uint8Array): { id: string; offset: number; size: number }[] {
  const out: { id: string; offset: number; size: number }[] = [];
  let o = 12;
  for (let guard = 0; guard < 1000 && o + 8 <= b.length; guard++) {
    const id = ascii(b, o, 4);
    const size = u32le(b, o + 4);
    out.push({ id, offset: o + 8, size });
    if (id === 'data') break; // the payload follows; nothing interesting after it in the head
    o += 8 + size + (size % 2);
  }
  return out;
}

function sniffWav(b: Uint8Array, size: number): SniffResult | null {
  if (!startsWith(b, 'RIFF') || !startsWith(b, 'WAVE', 8)) return null;
  const chunks = riffChunks(b);
  const fmt = chunks.find((c) => c.id === 'fmt ');
  const data = chunks.find((c) => c.id === 'data');
  if (!fmt || !data) return withFacts('audio/wav');
  const byteRate = u32le(b, fmt.offset + 8);
  if (!(byteRate > 0)) return withFacts('audio/wav');
  const available = Math.max(0, size - data.offset);
  const dataSize = data.size === 0 || data.size === 0xffffffff || data.size > available ? available : data.size;
  return withFacts('audio/wav', { duration: dataSize / byteRate });
}

function sniffAiff(b: Uint8Array): SniffResult | null {
  if (startsWith(b, 'FORM') && (startsWith(b, 'AIFF', 8) || startsWith(b, 'AIFC', 8))) return withFacts('audio/aiff');
  return null;
}

const MP3_BITRATES: Record<string, number[]> = {
  // [version][layer] kbps by index (index 0 = free, 15 = bad)
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_RATES: Record<number, number[]> = { 1: [44100, 48000, 32000], 2: [22050, 24000, 16000], 25: [11025, 12000, 8000] };

interface MpegFrame {
  version: 1 | 2 | 25;
  layer: 1 | 2 | 3;
  bitrate: number;
  sampleRate: number;
  length: number;
  samples: number;
  mono: boolean;
}

function mpegFrame(b: Uint8Array, o: number): MpegFrame | null {
  if (o < 0 || o + 4 > b.length || b[o] !== 0xff || (b[o + 1] & 0xe0) !== 0xe0) return null;
  const vBits = (b[o + 1] >> 3) & 3;
  const lBits = (b[o + 1] >> 1) & 3;
  if (vBits === 1 || lBits === 0) return null;
  const version = vBits === 3 ? 1 : vBits === 2 ? 2 : 25;
  const layer = (4 - lBits) as 1 | 2 | 3;
  const bIndex = b[o + 2] >> 4;
  const rIndex = (b[o + 2] >> 2) & 3;
  if (bIndex === 0 || bIndex === 15 || rIndex === 3) return null;
  const bitrate = MP3_BITRATES[`${version === 1 ? 1 : 2}-${layer}`][bIndex] * 1000;
  const sampleRate = MP3_RATES[version][rIndex];
  const padding = (b[o + 2] >> 1) & 1;
  const samples = layer === 1 ? 384 : layer === 3 && version !== 1 ? 576 : 1152;
  const length = layer === 1 ? (Math.floor((12 * bitrate) / sampleRate) + padding) * 4 : Math.floor(((samples / 8) * bitrate) / sampleRate) + padding;
  if (length < 24) return null;
  return { version, layer, bitrate, sampleRate, length, samples, mono: (b[o + 3] >> 6) === 3 };
}

function sniffMp3(b: Uint8Array, size: number): SniffResult | null {
  let start = 0;
  const hasId3 = startsWith(b, 'ID3');
  if (hasId3) {
    const s = [6, 7, 8, 9].map((i) => u8(b, i));
    if (s.some((x) => !(x < 0x80))) return null;
    start = 10 + ((s[0] << 21) | (s[1] << 14) | (s[2] << 7) | s[3]) + ((b[5] & 0x10) !== 0 ? 10 : 0);
  }
  // with a tag, the first frame may follow some padding: search a little
  let frame: MpegFrame | null = null;
  const searchEnd = hasId3 ? Math.min(b.length, start + 4096) : 1;
  let o = start;
  for (; o < searchEnd && o < b.length; o++) {
    frame = mpegFrame(b, o);
    if (frame) {
      const next = o + frame.length;
      // a second frame (when it lies in the head) must follow; without a tag it is required
      if (next + 4 <= b.length ? mpegFrame(b, next) !== null : hasId3) break;
      frame = null;
    }
  }
  if (!frame) return hasId3 ? withFacts('audio/mpeg') : null;
  // VBR headers: Xing / Info after the side info, VBRI at +36
  const side = frame.version === 1 ? (frame.mono ? 17 : 32) : frame.mono ? 9 : 17;
  const xing = o + 4 + side;
  let frames = Number.NaN;
  if (startsWith(b, 'Xing', xing) || startsWith(b, 'Info', xing)) {
    const flags = u32be(b, xing + 4);
    if (flags & 1) frames = u32be(b, xing + 8);
  } else if (startsWith(b, 'VBRI', o + 36)) {
    frames = u32be(b, o + 36 + 14);
  }
  if (frames > 0) return withFacts('audio/mpeg', { duration: (frames * frame.samples) / frame.sampleRate });
  const audioBytes = Math.max(0, size - o - (startsWith(b, 'TAG', b.length - 128) && b.length === size ? 128 : 0));
  return withFacts('audio/mpeg', { duration: (audioBytes * 8) / frame.bitrate });
}

function sniffAdts(b: Uint8Array): SniffResult | null {
  if (b[0] !== 0xff || (b[1] & 0xf6) !== 0xf0) return null;
  const len = ((b[3] & 3) << 11) | (u8(b, 4) << 3) | (u8(b, 5) >> 5);
  if (!(len >= 7)) return null;
  const next = len;
  if (next + 2 <= b.length && !(b[next] === 0xff && (b[next + 1] & 0xf6) === 0xf0)) return null;
  if (next + 2 > b.length) return null;
  return withFacts('audio/aac');
}

/** First packet of the first OGG page, and the page's header length. */
function oggFirstPacket(b: Uint8Array): Uint8Array | null {
  if (!startsWith(b, 'OggS') || b[4] !== 0) return null;
  const segs = u8(b, 26);
  if (!Number.isFinite(segs)) return null;
  let len = 0;
  for (let i = 0; i < segs; i++) {
    const s = u8(b, 27 + i);
    if (!Number.isFinite(s)) return null;
    len += s;
    if (s < 255) break;
  }
  const start = 27 + segs;
  if (start > b.length) return null;
  return b.subarray(start, Math.min(b.length, start + len));
}

/** Granule position of the last complete OGG page in `tail` (-1 when none). */
function oggLastGranule(tail: Uint8Array): number {
  for (let o = lastIndexOfAscii(tail, 'OggS'); o >= 0; o = lastIndexOfAscii(tail.subarray(0, o), 'OggS')) {
    if (tail[o + 4] !== 0 || o + 14 > tail.length) continue;
    const hi = u32le(tail, o + 10);
    if (hi === 0xffffffff) continue; // -1: no packet ends on this page
    const g = u64le(tail, o + 6);
    if (Number.isFinite(g) && g < 2 ** 53) return g;
  }
  return -1;
}

function sniffOgg(b: Uint8Array, tail: Uint8Array | undefined): SniffResult | null {
  if (!startsWith(b, 'OggS')) return null;
  const packet = oggFirstPacket(b);
  const granule = tail ? oggLastGranule(tail) : -1;
  if (packet && startsWith(packet, '\x01vorbis')) {
    const rate = u32le(packet, 12);
    return withFacts('audio/ogg', rate > 0 && granule >= 0 ? { duration: granule / rate } : {});
  }
  if (packet && startsWith(packet, 'OpusHead')) {
    const preSkip = u16le(packet, 10);
    return withFacts('audio/ogg', granule >= 0 && Number.isFinite(preSkip) ? { duration: Math.max(0, granule - preSkip) / 48000 } : {});
  }
  if (packet && startsWith(packet, '\x7fFLAC')) return withFacts('audio/ogg');
  if (packet && startsWith(packet, 'Speex   ')) return withFacts('audio/ogg');
  if (packet && (startsWith(packet, '\x80theora') || startsWith(packet, '\x01video'))) return withFacts('video/ogg');
  return withFacts('application/ogg');
}

function sniffFlac(b: Uint8Array): SniffResult | null {
  if (!startsWith(b, 'fLaC')) return null;
  if ((u8(b, 4) & 0x7f) !== 0 || b.length < 26) return withFacts('audio/flac');
  const si = 8;
  const rate = (b[si + 10] << 12) | (b[si + 11] << 4) | (b[si + 12] >> 4);
  const total = (b[si + 13] & 0x0f) * 0x100000000 + u32be(b, si + 14);
  return withFacts('audio/flac', rate > 0 && total > 0 ? { duration: total / rate } : {});
}

// ---------------------------------------------------------------------------
// EBML (WebM / Matroska)
// ---------------------------------------------------------------------------

const EBML_UNKNOWN = -1;

/** A variable-length integer at `o`: `{ value, length }` (value EBML_UNKNOWN for the all-ones size). */
function ebmlVint(b: Uint8Array, o: number, keepMarker: boolean): { value: number; length: number } | null {
  const first = u8(b, o);
  if (!(first > 0)) return null;
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
  if (length > 8 || o + length > b.length) return null;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = value === (0xff >> length);
  for (let i = 1; i < length; i++) {
    value = value * 256 + b[o + i];
    if (b[o + i] !== 0xff) allOnes = false;
  }
  return { value: !keepMarker && allOnes ? EBML_UNKNOWN : value, length };
}

const EBML = {
  header: 0x1a45dfa3,
  docType: 0x4282,
  segment: 0x18538067,
  info: 0x1549a966,
  timecodeScale: 0x2ad7b1,
  duration: 0x4489,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  trackType: 0x83,
  video: 0xe0,
  pixelWidth: 0xb0,
  pixelHeight: 0xba,
  cluster: 0x1f43b675,
};
const EBML_MASTERS = new Set([EBML.header, EBML.segment, EBML.info, EBML.tracks, EBML.trackEntry, EBML.video]);

function ebmlUint(b: Uint8Array, o: number, n: number): number {
  if (n < 1 || n > 8 || o + n > b.length) return Number.NaN;
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + b[o + i];
  return v;
}
function ebmlFloat(b: Uint8Array, o: number, n: number): number {
  if (o + n > b.length) return Number.NaN;
  const view = new DataView(b.buffer, b.byteOffset + o, n);
  return n === 4 ? view.getFloat32(0) : n === 8 ? view.getFloat64(0) : Number.NaN;
}

function sniffEbml(b: Uint8Array): SniffResult | null {
  if (!(b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3)) return null;
  let docType = '';
  let scale = 1_000_000;
  let duration = Number.NaN;
  let hasVideo = false;
  let hasAudio = false;
  let width = Number.NaN;
  let height = Number.NaN;
  let o = 0;
  const end = b.length;
  for (let guard = 0; guard < 20_000 && o < end; guard++) {
    const id = ebmlVint(b, o, true);
    if (!id) break;
    const size = ebmlVint(b, o + id.length, false);
    if (!size) break;
    const data = o + id.length + size.length;
    if (id.value === EBML.cluster) break;
    if (EBML_MASTERS.has(id.value)) {
      o = data; // descend (unknown sizes included)
      continue;
    }
    if (size.value === EBML_UNKNOWN) break;
    const n = size.value;
    if (id.value === EBML.docType) docType = ascii(b, data, Math.min(n, 32)).replace(/\0+$/, '');
    else if (id.value === EBML.timecodeScale) scale = ebmlUint(b, data, n) || scale;
    else if (id.value === EBML.duration) duration = ebmlFloat(b, data, n);
    else if (id.value === EBML.trackType) {
      const t = ebmlUint(b, data, n);
      if (t === 1) hasVideo = true;
      if (t === 2) hasAudio = true;
    } else if (id.value === EBML.pixelWidth && !Number.isFinite(width)) width = ebmlUint(b, data, n);
    else if (id.value === EBML.pixelHeight && !Number.isFinite(height)) height = ebmlUint(b, data, n);
    o = data + n;
  }
  const family = docType === 'webm' ? 'webm' : docType === 'matroska' ? 'x-matroska' : null;
  if (!family) return withFacts('video/webm');
  const mime = hasAudio && !hasVideo ? `audio/${family}` : `video/${family}`;
  return withFacts(mime, { width: hasVideo ? width : undefined, height: hasVideo ? height : undefined, duration: Number.isFinite(duration) && scale > 0 ? (duration * scale) / 1e9 : undefined });
}

// ---------------------------------------------------------------------------
// ISO BMFF (MP4 / M4A / MOV / 3GP / AVIF / HEIC)
// ---------------------------------------------------------------------------

interface BoxFacts {
  duration?: number;
  video: boolean;
  audio: boolean;
  width?: number;
  height?: number;
}

const BMFF_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']);

/** Walk the boxes of `b[start, end)` (depth-limited) and collect duration / track kinds / size. */
function walkBoxes(b: Uint8Array, start: number, end: number, facts: BoxFacts, depth: number, pending: { w: number; h: number } | null): void {
  let o = start;
  let trackSize = pending;
  for (let guard = 0; guard < 10_000 && o + 8 <= end; guard++) {
    let size = u32be(b, o);
    const type = ascii(b, o + 4, 4);
    let header = 8;
    if (size === 1) {
      size = u64be(b, o + 8);
      header = 16;
    } else if (size === 0) size = end - o;
    if (!Number.isFinite(size) || size < header) return;
    const boxEnd = Math.min(end, o + size);
    if (type === 'mvhd') {
      const v = b[o + 8];
      const ts = v === 1 ? u32be(b, o + 8 + 20) : u32be(b, o + 8 + 12);
      const dur = v === 1 ? u64be(b, o + 8 + 24) : u32be(b, o + 8 + 16);
      if (ts > 0 && Number.isFinite(dur) && dur !== 0xffffffff) facts.duration = dur / ts;
    } else if (type === 'tkhd') {
      const v = b[o + 8];
      const at = o + 8 + (v === 1 ? 88 : 76);
      trackSize = { w: u32be(b, at) / 65536, h: u32be(b, at + 4) / 65536 };
    } else if (type === 'hdlr') {
      const handler = ascii(b, o + 8 + 8, 4);
      if (handler === 'soun') facts.audio = true;
      if (handler === 'vide') {
        facts.video = true;
        if (trackSize && facts.width === undefined && trackSize.w >= 1 && trackSize.h >= 1) {
          facts.width = trackSize.w;
          facts.height = trackSize.h;
        }
      }
    } else if (BMFF_CONTAINERS.has(type) && depth < 8) {
      walkBoxes(b, o + header, boxEnd, facts, depth + 1, type === 'trak' ? null : trackSize);
      if (type === 'trak') trackSize = null;
    }
    o += size;
  }
}

function sniffBmff(b: Uint8Array, tail: Uint8Array | undefined, size: number): SniffResult | null {
  if (!startsWith(b, 'ftyp', 4)) return null;
  const major = ascii(b, 8, 4);
  const ftypSize = u32be(b, 0);
  const brands = [major];
  for (let o = 16; o + 4 <= Math.min(b.length, ftypSize); o += 4) brands.push(ascii(b, o, 4));
  if (brands.includes('avif') || brands.includes('avis')) return withFacts('image/avif');
  if (['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(major)) return withFacts('image/heic');
  // top-level boxes: known offsets from the sizes; `moov` may be in the head or in the tail
  const facts: BoxFacts = { video: false, audio: false };
  let o = 0;
  for (let guard = 0; guard < 10_000 && o + 8 <= size; guard++) {
    const headerIn = (buf: Uint8Array, base: number) => (o - base >= 0 && o - base + 16 <= buf.length ? { buf, at: o - base } : null);
    const where = headerIn(b, 0) ?? (tail ? headerIn(tail, size - tail.length) : null);
    if (!where) break;
    let boxSize = u32be(where.buf, where.at);
    const type = ascii(where.buf, where.at + 4, 4);
    if (boxSize === 1) boxSize = u64be(where.buf, where.at + 8);
    else if (boxSize === 0) boxSize = size - o;
    if (!Number.isFinite(boxSize) || boxSize < 8) break;
    if (type === 'moov') {
      const base = where.buf === b ? 0 : size - where.buf.length;
      // the walk starts at the moov box itself (a container, so it descends into it)
      walkBoxes(where.buf, o - base, Math.min(where.buf.length, o - base + boxSize), facts, 0, null);
      break;
    }
    o += boxSize;
  }
  const qt = major === 'qt  ';
  const threeGp = major.startsWith('3gp') || major.startsWith('3g2');
  const audioBrand = ['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B '].includes(major);
  const audioOnly = audioBrand || (facts.audio && !facts.video);
  const mime = audioOnly ? (threeGp ? 'audio/3gpp' : 'audio/mp4') : qt ? 'video/quicktime' : threeGp ? 'video/3gpp' : 'video/mp4';
  return withFacts(mime, { width: audioOnly ? undefined : facts.width, height: audioOnly ? undefined : facts.height, duration: facts.duration });
}

// ---------------------------------------------------------------------------
// text by extension
// ---------------------------------------------------------------------------

const TEXT_EXTENSIONS: Record<string, string> = {
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  txt: 'text/plain',
  text: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  glsl: 'text/plain',
  frag: 'text/plain',
  vert: 'text/plain',
  wgsl: 'text/plain',
  hlsl: 'text/plain',
  srt: 'text/plain',
  vtt: 'text/vtt',
  ini: 'text/plain',
  toml: 'text/plain',
  log: 'text/plain',
};

/** The text type a file name's extension stands for (CSV, JSON, …), or null. Binary extensions are never trusted. */
export function extensionType(name: string | undefined): string | null {
  if (!name) return null;
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(TEXT_EXTENSIONS, ext) ? TEXT_EXTENSIONS[ext] : null;
}

/**
 * Valid UTF-8 without NUL bytes. `truncated`: the bytes are a prefix of a longer file, so an incomplete
 * multi-byte character at the very end is fine.
 */
export function isUtf8Text(b: Uint8Array, truncated: boolean): boolean {
  if (b.includes(0)) return false;
  let end = b.length;
  if (truncated) {
    // drop an incomplete trailing sequence (at most 3 bytes)
    for (let i = 1; i <= 3 && i <= b.length; i++) {
      const c = b[b.length - i];
      if ((c & 0xc0) === 0x80) continue; // continuation byte
      if ((c & 0xc0) === 0xc0) {
        const need = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : 2;
        if (need > i) end = b.length - i;
      }
      break;
    }
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, end));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// declared type, serving policy
// ---------------------------------------------------------------------------

const TOKEN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

const ESSENCE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const SCRIPT_ESSENCES = new Set(['application/wasm', 'application/x-wasm', 'text/jscript', 'text/livescript']);
const SCRIPT_SUBTYPE = /(^|[-.+])(x-)?(java|ecma|j|live)script[0-9.]*$/;

/**
 * *(M7, spec §12)* A type a browser would run as script or WebAssembly — every JavaScript MIME type of the WHATWG
 * MIME Sniffing standard and its variants (`*\/javascript`, `*\/ecmascript`, `x-` forms, `text/javascript1.0`–`1.5`,
 * `text/jscript`, `text/livescript`, a `+javascript` suffix) and `application/wasm` / `application/x-wasm`: never
 * stored from a declared type, never served as such. The same rule as the gateway's (`src/cloud/gateway/policy.ts`,
 * a test compares them), so local mode keeps the cloud's promise.
 */
export function isScriptingType(mime: string | undefined): boolean {
  const essence = (mime ?? '').split(';')[0].trim().toLowerCase();
  if (!ESSENCE.test(essence)) return false;
  if (SCRIPT_ESSENCES.has(essence)) return true;
  return SCRIPT_SUBTYPE.test(essence.slice(essence.indexOf('/') + 1));
}

/**
 * A declared Content-Type as a bare lower-case `type/subtype`, or null (missing, malformed, wildcard, octet-stream,
 * *(M7)* a scripting type — `isScriptingType`).
 */
export function declaredType(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const bare = value.split(';')[0].trim().toLowerCase();
  const parts = bare.split('/');
  if (parts.length !== 2 || !TOKEN.test(parts[0]) || !TOKEN.test(parts[1])) return null;
  if (bare === OCTET || isScriptingType(bare)) return null;
  return bare;
}

const PASSIVE = /^(image\/(png|jpeg|gif|webp|bmp|avif|heic|tiff|x-icon)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|font\/[a-z0-9.+-]+)$/;

/**
 * Types served WITHOUT `Content-Security-Policy: sandbox`: raster images, audio, video, fonts — they
 * cannot run script when opened directly. SVG, HTML, XML, PDF, text and unknown types are sandboxed.
 */
export function isPassiveType(mime: string): boolean {
  return PASSIVE.test(mime.trim().toLowerCase());
}

// ---------------------------------------------------------------------------

const BINARY_SNIFFERS: ((i: SniffInput) => SniffResult | null)[] = [
  (i) => sniffPng(i.head),
  (i) => sniffJpeg(i.head),
  (i) => sniffGif(i.head),
  (i) => sniffWebp(i.head),
  (i) => sniffWav(i.head, i.size),
  (i) => sniffAiff(i.head),
  (i) => sniffFlac(i.head),
  (i) => sniffOgg(i.head, i.tail),
  (i) => sniffEbml(i.head),
  (i) => sniffBmff(i.head, i.tail, i.size),
  (i) => sniffMisc(i.head),
  (i) => sniffTiff(i.head),
  (i) => sniffBmp(i.head),
  (i) => sniffIco(i.head),
  (i) => sniffMp3(i.head, i.size),
  (i) => sniffAdts(i.head),
];

/** The MIME type and media facts of a file (see the module header). Never throws. */
export function sniffAsset(input: SniffInput): SniffResult {
  try {
    const head = input.head ?? new Uint8Array(0);
    const size = Number.isFinite(input.size) && input.size >= head.length ? input.size : head.length;
    const i: SniffInput = { ...input, head, size };
    for (const sniff of BINARY_SNIFFERS) {
      const r = sniff(i);
      if (r) return r;
    }
    const markup = sniffMarkup(head);
    if (markup) return markup;
    const byExt = extensionType(input.name);
    if (byExt && isUtf8Text(head, size > head.length)) return withFacts(byExt);
    const declared = declaredType(input.declared);
    if (declared) return withFacts(declared);
  } catch {
    // a parser bug must never fail an upload: fall through
  }
  return withFacts(OCTET);
}
