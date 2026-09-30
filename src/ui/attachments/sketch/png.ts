/**
 * A tiny PNG chunk reader / writer — just enough to keep a sketch's editable data inside the PNG it
 * renders to (spec §12: an `iTXt` chunk with the keyword `vibegraph-sketch`, uncompressed UTF-8 JSON).
 * Pixels come from `canvas.toBlob('image/png')`; this module never decodes image data.
 *
 * Layout (PNG spec §5): an 8-byte signature, then chunks of `length (u32 BE) · type (4 ASCII letters) ·
 * data · CRC32(type + data)`. The first chunk is IHDR, the last IEND. Anything after IEND is ignored.
 *
 * Every reader throws `PngError` (never a RangeError or TypeError) on malformed input, so callers can
 * show "this is not a sketch" instead of crashing.
 */

export const PNG_SIGNATURE: Uint8Array = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

/** The iTXt keyword under which the sketch pad stores its JSON. */
export const SKETCH_KEYWORD = 'vibegraph-sketch';

/** A chunk as stored in the file (without length and CRC). */
export interface PngChunk {
  type: string;
  data: Uint8Array;
}

/** Malformed PNG input (or an invalid chunk / keyword when writing). */
export class PngError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PngError';
  }
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (ISO 3309 / PNG) of `bytes[start, end)`, as an unsigned 32-bit number. */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** True when the bytes start with the PNG signature. */
export function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  return true;
}

const isLetter = (b: number) => (b >= 65 && b <= 90) || (b >= 97 && b <= 122);

function checkType(type: string): void {
  if (type.length !== 4 || ![...type].every((ch) => isLetter(ch.charCodeAt(0)))) {
    throw new PngError(`invalid chunk type ${JSON.stringify(type)}`);
  }
}

const readU32 = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

function writeU32(b: Uint8Array, i: number, v: number): void {
  b[i] = (v >>> 24) & 0xff;
  b[i + 1] = (v >>> 16) & 0xff;
  b[i + 2] = (v >>> 8) & 0xff;
  b[i + 3] = v & 0xff;
}

/**
 * Split a PNG into its chunks (up to and including IEND). Checks the signature, every length, chunk
 * type and CRC, that IHDR comes first and that IEND exists. Chunk data are views into `bytes`.
 */
export function readPngChunks(bytes: Uint8Array): PngChunk[] {
  if (!isPng(bytes)) throw new PngError('not a PNG file (bad signature)');
  const chunks: PngChunk[] = [];
  let pos = PNG_SIGNATURE.length;
  for (;;) {
    if (pos === bytes.length) throw new PngError('no IEND chunk (file ends early)');
    if (pos + 8 > bytes.length) throw new PngError('truncated chunk header');
    const length = readU32(bytes, pos);
    if (length > 0x7fffffff) throw new PngError('chunk length out of range');
    const typeBytes = bytes.subarray(pos + 4, pos + 8);
    if (!typeBytes.every(isLetter)) throw new PngError(`invalid chunk type at byte ${pos + 4}`);
    const type = String.fromCharCode(...typeBytes);
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new PngError(`truncated ${type} chunk (length ${length})`);
    const stored = readU32(bytes, dataEnd);
    if (crc32(bytes, pos + 4, dataEnd) !== stored) throw new PngError(`CRC mismatch in ${type} chunk`);
    if (chunks.length === 0 && type !== 'IHDR') throw new PngError('the first chunk is not IHDR');
    chunks.push({ type, data: bytes.subarray(dataStart, dataEnd) });
    pos = dataEnd + 4;
    if (type === 'IEND') return chunks;
  }
}

/** Serialize chunks (with the signature, lengths and CRCs). */
export function writePng(chunks: readonly PngChunk[]): Uint8Array {
  let size = PNG_SIGNATURE.length;
  for (const c of chunks) {
    checkType(c.type);
    size += 12 + c.data.length;
  }
  const out = new Uint8Array(size);
  out.set(PNG_SIGNATURE, 0);
  let pos = PNG_SIGNATURE.length;
  for (const c of chunks) {
    writeU32(out, pos, c.data.length);
    for (let i = 0; i < 4; i++) out[pos + 4 + i] = c.type.charCodeAt(i);
    out.set(c.data, pos + 8);
    writeU32(out, pos + 8 + c.data.length, crc32(out, pos + 4, pos + 8 + c.data.length));
    pos += 12 + c.data.length;
  }
  return out;
}

/** The fields of an iTXt chunk. */
export interface ITxt {
  keyword: string;
  /** Only uncompressed chunks are written; compressed ones are reported with an empty `text`. */
  compressed: boolean;
  languageTag: string;
  translatedKeyword: string;
  text: string;
}

const utf8 = new TextEncoder();

/** Latin-1 printable keyword, 1–79 bytes, no leading / trailing / double spaces (PNG spec §11.3.4). */
function checkKeyword(keyword: string): void {
  const ok =
    keyword.length >= 1 &&
    keyword.length <= 79 &&
    [...keyword].every((ch) => {
      const c = ch.charCodeAt(0);
      return (c >= 32 && c <= 126) || (c >= 161 && c <= 255);
    }) &&
    keyword.trim() === keyword &&
    !keyword.includes('  ');
  if (!ok) throw new PngError(`invalid iTXt keyword ${JSON.stringify(keyword)}`);
}

/** Build an uncompressed iTXt chunk body. */
export function encodeITxt(opts: { keyword: string; text: string; languageTag?: string; translatedKeyword?: string }): Uint8Array {
  checkKeyword(opts.keyword);
  const keyword = Uint8Array.from(opts.keyword, (ch) => ch.charCodeAt(0));
  const lang = utf8.encode(opts.languageTag ?? '');
  const translated = utf8.encode(opts.translatedKeyword ?? '');
  const text = utf8.encode(opts.text);
  const out = new Uint8Array(keyword.length + 3 + lang.length + 1 + translated.length + 1 + text.length);
  let p = 0;
  out.set(keyword, p);
  p += keyword.length + 1; // NUL
  out[p++] = 0; // compression flag
  out[p++] = 0; // compression method
  out.set(lang, p);
  p += lang.length + 1;
  out.set(translated, p);
  p += translated.length + 1;
  out.set(text, p);
  return out;
}

/** Longest keyword the PNG spec allows (§11.3.4). */
const MAX_KEYWORD_BYTES = 79;

/** Where the fields of an iTXt body are (null when malformed). */
function iTxtLayout(data: Uint8Array): { k: number; compressed: boolean; langStart: number; langEnd: number; trEnd: number } | null {
  // Only look for the keyword's NUL within the allowed length: a huge chunk without one is malformed,
  // not a reason to build a multi-megabyte "keyword".
  const k = data.subarray(0, MAX_KEYWORD_BYTES + 1).indexOf(0);
  if (k < 1 || k + 3 > data.length) return null;
  const flag = data[k + 1];
  const method = data[k + 2];
  if (flag > 1 || method !== 0) return null;
  const langStart = k + 3;
  const langEnd = data.indexOf(0, langStart);
  if (langEnd < 0) return null;
  const trEnd = data.indexOf(0, langEnd + 1);
  if (trEnd < 0) return null;
  return { k, compressed: flag === 1, langStart, langEnd, trEnd };
}

/** Parse an iTXt chunk body; null when malformed (missing separators, bad flags, invalid UTF-8, a keyword over 79 bytes). */
export function decodeITxt(data: Uint8Array): ITxt | null {
  const at = iTxtLayout(data);
  if (!at) return null;
  const strict = new TextDecoder('utf-8', { fatal: true });
  try {
    return {
      keyword: String.fromCharCode(...data.subarray(0, at.k)),
      compressed: at.compressed,
      languageTag: strict.decode(data.subarray(at.langStart, at.langEnd)),
      translatedKeyword: strict.decode(data.subarray(at.langEnd + 1, at.trEnd)),
      text: at.compressed ? '' : strict.decode(data.subarray(at.trEnd + 1)),
    };
  } catch {
    return null;
  }
}

function keywordOf(c: PngChunk): string | null {
  if (c.type !== 'iTXt') return null;
  const k = c.data.subarray(0, MAX_KEYWORD_BYTES + 1).indexOf(0);
  return k < 1 ? null : String.fromCharCode(...c.data.subarray(0, k));
}

/** Remove every iTXt chunk with this keyword. */
export function removeITxt(png: Uint8Array, keyword: string): Uint8Array {
  return writePng(readPngChunks(png).filter((c) => keywordOf(c) !== keyword));
}

/** The PNG with one uncompressed iTXt `keyword` → `text` chunk right before IEND (replacing any with that keyword). */
export function withITxt(png: Uint8Array, keyword: string, text: string): Uint8Array {
  const chunks = readPngChunks(png).filter((c) => keywordOf(c) !== keyword);
  const itxt: PngChunk = { type: 'iTXt', data: encodeITxt({ keyword, text }) };
  chunks.splice(chunks.length - 1, 0, itxt);
  return writePng(chunks);
}

/**
 * The text of the first well-formed, uncompressed iTXt chunk with this keyword (exact match), or null.
 * Throws PngError when the input is not a valid PNG.
 */
export function readITxt(png: Uint8Array, keyword: string): string | null {
  for (const c of readPngChunks(png)) {
    if (keywordOf(c) !== keyword) continue;
    const decoded = decodeITxt(c.data);
    if (decoded && !decoded.compressed) return decoded.text;
  }
  return null;
}

/** Largest text `readITxtText` inflates from a compressed chunk (a zip bomb stops here). */
export const MAX_ITXT_TEXT_BYTES = 64 * 1024 * 1024;

/** Inflate a zlib stream (iTXt compression method 0) — null when corrupt, over `maxBytes` or unsupported. */
async function inflateZlib(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array | null> {
  if (typeof DecompressionStream !== 'function' || typeof Response !== 'function') return null;
  try {
    const body = new Response(bytes as BodyInit).body;
    if (!body) return null;
    const reader = body.pipeThrough(new DecompressionStream('deflate')).getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      parts.push(value);
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.length;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Like `readITxt`, but also inflates a compressed chunk (other tools may re-save the PNG with
 * compressed text; the pad itself always writes uncompressed). The first chunk with this keyword whose
 * text can be read wins; null when there is none. Throws PngError when the input is not a valid PNG.
 */
export async function readITxtText(png: Uint8Array, keyword: string, opts: { maxBytes?: number } = {}): Promise<string | null> {
  const maxBytes = opts.maxBytes ?? MAX_ITXT_TEXT_BYTES;
  const strict = new TextDecoder('utf-8', { fatal: true });
  for (const c of readPngChunks(png)) {
    if (keywordOf(c) !== keyword) continue;
    const at = iTxtLayout(c.data);
    if (!at) continue;
    const body = c.data.subarray(at.trEnd + 1);
    const raw = at.compressed ? await inflateZlib(body, maxBytes) : body;
    if (!raw) continue;
    try {
      return strict.decode(raw);
    } catch {
      // invalid UTF-8: try the next chunk
    }
  }
  return null;
}
