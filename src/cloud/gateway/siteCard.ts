/**
 * *(featured, spec §13.16 Card data)* A published build's card — its title, description, picture and the hosts its
 * `<head>` loads scripts from — read from the snapshot's own `index.html` and files. Pure apart from the two reads it
 * is given (`CardFiles`: the live manifest's `lookup` and a bounded read of a file's first bytes); the per-version
 * cache is `siteCards.ts`.
 *
 * * **`headScan`** reads the first `CARD_HTML_MAX_BYTES` of `index.html` (`decodeHtmlBytes`: UTF-8, a BOM dropped,
 *   invalid bytes U+FFFD) in **one forward pass by index** — never a regular expression over the document, never a
 *   rescan; every `indexOf` starts where the scan stands, and the scan moves past what it found:
 *   * `<!--` skips to `-->` (`<!-->` and `<!--->` are empty comments); `<!…>`, `<?…>` and end tags skip to `>`; a `<`
 *     that starts none of these is text;
 *   * a start tag reads its name and attributes (names lower-cased in ASCII; values unquoted, `'…'` or `"…"`; the first
 *     attribute of a name wins; past `CARD_MAX_ATTRIBUTES` they are skipped; a value over `CARD_MAX_VALUE` is ignored);
 *   * the raw-text elements `script`, `style`, `template`, `noscript`, `textarea` and `title` skip to their end tag
 *     (`</name` then white space, `/` or `>`), found in a lower-cased copy made once (`title`'s text is kept);
 *   * **a missing `-->`, `>`, quote or end tag stops the scan there** (the rest is text); so does `</head>`, a `<body`
 *     start tag, and the `CARD_MAX_TAGS`-th tag.
 *   It keeps `<meta property|name=… content=…>` (keys lower-cased in ASCII; the first of each key wins), the first
 *   `<title>`, the first `<link rel="canonical">` and every `<script src>`, each with its character references decoded
 *   (`decodeReferences`: `amp lt gt quot apos nbsp` with `;`; numeric ones by HTML's rules — 0, surrogates and values
 *   above 0x10FFFF are U+FFFD, 0x80–0x9F go through Windows-1252; anything else stays as written).
 * * **The texts** (`cleanDisplayText`, `src/shared/featured.ts`): title `og:title`, `twitter:title`, `<title>`
 *   (`CARD_TITLE_MAX`); description `og:description`, `twitter:description`, `description` (`CARD_DESCRIPTION_MAX`); the
 *   picture's alt `og:image:alt`, `twitter:image:alt`, else the title (`CARD_ALT_MAX`) — the first source that is not
 *   empty once cleaned.
 * * **The picture** (`resolveCardImage`): the candidates `og:image`, `og:image:url`, `og:image:secure_url`,
 *   `twitter:image`, `twitter:image:src` (the same value once), at most `CARD_MAX_CANDIDATES` tried in order. A value
 *   is trimmed, at most 2048 characters, relative or http(s); resolved by the WHATWG URL parser against the first base
 *   (`og:url`, then the canonical link, each only when an absolute http(s) URL), else against the stand-in root
 *   `https://snapshot.invalid/`; it must lie in a base's folder (the base up to its last `/`) or the stand-in root —
 *   compared by host (lower case, no default port) and path, so the scheme, query and fragment never matter. The rest
 *   is the snapshot path: each segment percent-decoded (fatal UTF-8), NFC, never empty, `.`-led, or holding `/`, `\`
 *   or a control character (`parseSiteTarget`'s rules). Nothing is ever fetched: a picture elsewhere on the web, or in
 *   another project of the user, is no picture.
 * * **The checks** (`checkCardImage`, by the bytes only): 1 byte … `CARD_IMAGE_MAX_BYTES`; `sniffAsset` on the first
 *   256 KiB says PNG, JPEG or WebP; still (no `acTL` before the first `IDAT`; no VP8X animation flag, no `ANIM` /
 *   `ANMF` chunk; a PNG whose `IDAT` lies past the bytes read cannot be told still, so it is no picture); a sniffed size
 *   of `CARD_IMAGE_MIN_PX`…`CARD_IMAGE_MAX_PX` per side as displayed (EXIF orientations 5–8 swap the sides).
 * * **`scriptHosts`**: the hosts (`URL.host`) of the head's `<script src>` that resolve to http(s) outside every base
 *   folder and the stand-in root — at most `CARD_SCRIPT_HOSTS_MAX`, in order.
 *
 * `extractSiteCard` never throws on any content (a reader's own error — an I/O error — is passed on, so that the
 * cache retries it). `{}` is a text card.
 */
import { sniffAsset, SNIFF_HEAD_BYTES } from '../../server/assetSniff';
import { CARD_ALT_MAX, CARD_DESCRIPTION_MAX, CARD_IMAGE_MAX_BYTES, CARD_IMAGE_MAX_PX, CARD_IMAGE_MIN_PX, CARD_TITLE_MAX, cleanDisplayText } from '../../shared/featured';
import type { SiteCard, SiteCardImage } from '../contracts';

/** The bytes of `index.html` read (spec §13.16). */
export const CARD_HTML_MAX_BYTES = 256 * 1024;
/** The scan stops after this many tags (start, end, comments, `<!…>`, `<?…>`). */
export const CARD_MAX_TAGS = 2000;
/** Attributes of one tag past this are skipped. */
export const CARD_MAX_ATTRIBUTES = 64;
/** An attribute value or title longer than this (UTF-16 units, as written) is ignored. */
export const CARD_MAX_VALUE = 8 * 1024;
/** A picture value longer than this is no picture. */
export const CARD_URL_MAX = 2048;
/** Picture candidates tried, at most. */
export const CARD_MAX_CANDIDATES = 4;
/** `scriptHosts`, at most. */
export const CARD_SCRIPT_HOSTS_MAX = 3;
/** The bytes of a picture read for its checks. */
export const CARD_PICTURE_HEAD_BYTES = SNIFF_HEAD_BYTES;

const STAND_IN = 'https://snapshot.invalid/';
const IMAGE_KEYS = ['og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'twitter:image:src'];
const RAW_TEXT = new Set(['script', 'style', 'template', 'noscript', 'textarea', 'title']);
const MIMES: readonly SiteCardImage['mime'][] = ['image/png', 'image/jpeg', 'image/webp'];

/** What `headScan` keeps of a document's head. */
export interface HeadScan {
  /** `<meta property|name=… content=…>`: the key (ASCII lower case) → the first content, references decoded. */
  meta: Map<string, string>;
  /** The first `<title>`'s text, references decoded. */
  title?: string;
  /** The first `<link rel="canonical">`'s `href`. */
  canonical?: string;
  /** Every `<script src>`, in order. */
  scripts: string[];
  /** Tags read. */
  tags: number;
  /** Why the scan stopped: the text ran out; `</head>` or `<body`; `CARD_MAX_TAGS`; a missing closer. */
  stop: 'end' | 'head' | 'tags' | 'unclosed';
}

/** The two reads `extractSiteCard` needs from a snapshot (the live manifest's `lookup`, a file's first bytes). */
export interface CardFiles {
  lookup(path: string): { index: number; size: number; etag: string } | null;
  /** At most `max` bytes from the start of file `index` (null: none). */
  read(index: number, max: number): Promise<Uint8Array | null>;
}

// ---------------------------------------------------------------------------------------------- the scanner

const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
const isAlpha = (c: number) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

/** ASCII letters lower-cased, everything else (and so every index) unchanged. */
function asciiLower(s: string): string {
  let i = 0;
  while (i < s.length && !(s.charCodeAt(i) >= 0x41 && s.charCodeAt(i) <= 0x5a)) i++;
  if (i === s.length) return s;
  const parts: string[] = [s.slice(0, i)];
  const CHUNK = 8192;
  for (let at = i; at < s.length; at += CHUNK) {
    const end = Math.min(s.length, at + CHUNK);
    const codes = new Array<number>(end - at);
    for (let k = at; k < end; k++) {
      const c = s.charCodeAt(k);
      codes[k - at] = c >= 0x41 && c <= 0x5a ? c + 32 : c;
    }
    parts.push(String.fromCharCode(...codes));
  }
  return parts.join('');
}

/**
 * The lower-cased copy the raw-text end tags are searched in, index for index. The engine's `toLowerCase` when it
 * keeps every index (only U+0130 grows; the one other character it turns into ASCII, U+212A, is a "k", which no end
 * tag searched for holds), else `asciiLower`.
 */
function searchCopy(s: string): string {
  const l = s.toLowerCase();
  return l.length === s.length ? l : asciiLower(s);
}

/** `index.html`'s bytes as text: UTF-8, a BOM dropped, invalid bytes U+FFFD. */
export function decodeHtmlBytes(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

/** Scan a document's head (see the module header). Linear in `html`; never throws. */
export function headScan(html: string): HeadScan {
  const s = typeof html === 'string' ? html : '';
  const n = s.length;
  const out: HeadScan = { meta: new Map(), scripts: [], tags: 0, stop: 'end' };
  let lower: string | null = null;
  const low = () => (lower ??= searchCopy(s));
  // the names that matter are at most 8 characters long (`template`, `property` …): a longer one is never lowered
  const nameAt = (a: number, b: number) => (b - a <= 8 ? asciiLower(s.slice(a, b)) : '');
  let pos = 0;
  const stop = (why: HeadScan['stop']) => {
    out.stop = why;
    return out;
  };
  while (pos < n) {
    const lt = s.indexOf('<', pos);
    if (lt < 0) break;
    const c = s.charCodeAt(lt + 1);
    if (!(isAlpha(c) || c === 0x2f || c === 0x21 || c === 0x3f)) {
      pos = lt + 1; // "<" as text
      continue;
    }
    if (out.tags >= CARD_MAX_TAGS) return stop('tags');
    out.tags++;
    if (c === 0x21) {
      // <!-- … -->, else <!…>
      if (s.startsWith('<!--', lt)) {
        if (s.startsWith('>', lt + 4)) pos = lt + 5;
        else if (s.startsWith('->', lt + 4)) pos = lt + 6;
        else {
          const end = s.indexOf('-->', lt + 4);
          if (end < 0) return stop('unclosed');
          pos = end + 3;
        }
        continue;
      }
      const gt = s.indexOf('>', lt + 2);
      if (gt < 0) return stop('unclosed');
      pos = gt + 1;
      continue;
    }
    if (c === 0x3f) {
      const gt = s.indexOf('>', lt + 2);
      if (gt < 0) return stop('unclosed');
      pos = gt + 1;
      continue;
    }
    if (c === 0x2f) {
      // an end tag (</name …>), </> (ignored) or a bogus comment (</ …>)
      let i = lt + 2;
      const nameStart = i;
      if (isAlpha(s.charCodeAt(i))) while (i < n && !isSpace(s.charCodeAt(i)) && s.charCodeAt(i) !== 0x2f && s.charCodeAt(i) !== 0x3e) i++;
      const gt = s.indexOf('>', i);
      if (gt < 0) return stop('unclosed');
      if (i > nameStart && nameAt(nameStart, i) === 'head') return stop('head');
      pos = gt + 1;
      continue;
    }
    // a start tag
    let i = lt + 1;
    while (i < n && !isSpace(s.charCodeAt(i)) && s.charCodeAt(i) !== 0x2f && s.charCodeAt(i) !== 0x3e) i++;
    const name = nameAt(lt + 1, i);
    const attrs = new Map<string, string | null>();
    let count = 0;
    let closed = false;
    while (i < n) {
      let ch = s.charCodeAt(i);
      if (isSpace(ch) || ch === 0x2f) {
        i++;
        continue;
      }
      if (ch === 0x3e) {
        i++;
        closed = true;
        break;
      }
      // the attribute's name (its first character may be "=")
      const an = i;
      i++;
      while (i < n && !isSpace((ch = s.charCodeAt(i))) && ch !== 0x2f && ch !== 0x3e && ch !== 0x3d) i++;
      const attr = nameAt(an, i);
      while (i < n && isSpace(s.charCodeAt(i))) i++;
      let raw = '';
      if (s.charCodeAt(i) === 0x3d) {
        i++;
        while (i < n && isSpace(s.charCodeAt(i))) i++;
        const q = s.charCodeAt(i);
        if (q === 0x22 || q === 0x27) {
          const close = s.indexOf(q === 0x22 ? '"' : "'", i + 1);
          if (close < 0) return stop('unclosed');
          raw = s.slice(i + 1, close);
          i = close + 1;
        } else {
          const vs = i;
          while (i < n && !isSpace(s.charCodeAt(i)) && s.charCodeAt(i) !== 0x3e) i++;
          raw = s.slice(vs, i);
        }
      }
      count++;
      if (count <= CARD_MAX_ATTRIBUTES && !attrs.has(attr)) attrs.set(attr, raw.length <= CARD_MAX_VALUE ? raw : null);
    }
    if (!closed) return stop('unclosed');
    if (name === 'body') return stop('head');
    const value = (k: string) => {
      const v = attrs.get(k);
      return v === undefined || v === null ? undefined : decodeReferences(v);
    };
    if (name === 'meta') {
      const content = value('content');
      if (content !== undefined) {
        for (const k of ['property', 'name']) {
          const raw = attrs.get(k);
          if (raw === undefined || raw === null) continue;
          const key = asciiLower(decodeReferences(raw));
          if (!out.meta.has(key)) out.meta.set(key, content);
        }
      }
    } else if (name === 'link' && out.canonical === undefined) {
      const rel = value('rel');
      const href = value('href');
      if (rel !== undefined && href !== undefined && asciiLower(rel).split(/[\t\n\f\r ]+/).includes('canonical')) out.canonical = href;
    } else if (name === 'script') {
      const src = value('src');
      if (src !== undefined) out.scripts.push(src);
    }
    pos = i;
    if (RAW_TEXT.has(name)) {
      // to the end tag: "</name" followed by white space, "/" or ">" (searched forward in the lower-cased copy)
      const needle = `</${name}`;
      let from = pos;
      let end = -1;
      for (;;) {
        const k = low().indexOf(needle, from);
        if (k < 0) return stop('unclosed');
        const after = s.charCodeAt(k + needle.length);
        if (isSpace(after) || after === 0x2f || after === 0x3e) {
          end = k;
          break;
        }
        from = k + 1;
      }
      const gt = s.indexOf('>', end + needle.length);
      if (gt < 0) return stop('unclosed');
      if (name === 'title' && out.title === undefined && end - pos <= CARD_MAX_VALUE) out.title = decodeReferences(s.slice(pos, end));
      if (out.tags >= CARD_MAX_TAGS) return stop('tags');
      out.tags++;
      pos = gt + 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- references

const NAMED: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
/** HTML's numeric-reference table for 0x80–0x9F (Windows-1252); the five holes stay as they are. */
const WIN1252: Readonly<Record<number, number>> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6,
  0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c,
  0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

function numericChar(v: number): string {
  if (v === 0 || v > 0x10ffff || (v >= 0xd800 && v <= 0xdfff)) return '\ufffd';
  return String.fromCodePoint(WIN1252[v] ?? v);
}

const digitOf = (c: number, hex: boolean): number => {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (!hex) return -1;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  return -1;
};

/** Decode the character references of an attribute value or a title (see the module header). Linear. */
export function decodeReferences(text: string): string {
  if (!text.includes('&')) return text;
  let out = '';
  let i = 0;
  for (;;) {
    const amp = text.indexOf('&', i);
    if (amp < 0) break;
    out += text.slice(i, amp);
    if (text.charCodeAt(amp + 1) === 0x23) {
      let j = amp + 2;
      const hex = text.charCodeAt(j) === 0x78 || text.charCodeAt(j) === 0x58;
      if (hex) j++;
      const start = j;
      let v = 0;
      for (let d = digitOf(text.charCodeAt(j), hex); d >= 0; d = digitOf(text.charCodeAt(j), hex)) {
        v = Math.min(v * (hex ? 16 : 10) + d, 0x110000);
        j++;
      }
      if (j === start) {
        out += '&';
        i = amp + 1;
        continue;
      }
      if (text.charCodeAt(j) === 0x3b) j++;
      out += numericChar(v);
      i = j;
      continue;
    }
    const semi = text.indexOf(';', amp + 1);
    const name = semi > amp + 1 && semi - amp <= 5 ? text.slice(amp + 1, semi) : '';
    if (Object.prototype.hasOwnProperty.call(NAMED, name)) {
      out += NAMED[name];
      i = semi + 1;
    } else {
      out += '&';
      i = amp + 1;
    }
  }
  return out + text.slice(i);
}

// ---------------------------------------------------------------------------------------------- the picture's place

const trimAscii = (v: string) => {
  let a = 0;
  let b = v.length;
  while (a < b && (isSpace(v.charCodeAt(a)) || v.charCodeAt(a) === 0)) a++;
  while (b > a && (isSpace(v.charCodeAt(b - 1)) || v.charCodeAt(b - 1) === 0)) b--;
  return v.slice(a, b);
};

/** An absolute http(s) URL, or null. */
function absoluteHttp(v: string | undefined): URL | null {
  if (v === undefined) return null;
  const t = trimAscii(v);
  if (t === '' || t.length > CARD_URL_MAX) return null;
  try {
    const u = new URL(t);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

const folderOf = (u: URL) => ({ host: u.host, path: u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1) });
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const HEX2 = /^[0-9A-Fa-f]{2}$/;
const BAD_SEGMENT = /[/\\\p{Cc}]/u;

/** One percent-encoded segment → its text (fatal UTF-8), or null. */
function decodeSegment(raw: string): string | null {
  if (!raw.includes('%')) return raw;
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c !== 0x25) {
      bytes.push(c);
      continue;
    }
    const hex = raw.slice(i + 1, i + 3);
    if (!HEX2.test(hex)) return null;
    bytes.push(parseInt(hex, 16));
    i += 2;
  }
  try {
    return UTF8.decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/** A URL's path below a folder → the snapshot path (NFC), or null (see the module header). */
function snapshotPath(rest: string): string | null {
  const out: string[] = [];
  for (const raw of rest.split('/')) {
    if (raw === '') return null;
    const seg = decodeSegment(raw);
    if (seg === null || seg.startsWith('.') || BAD_SEGMENT.test(seg)) return null;
    out.push(seg.normalize('NFC'));
  }
  return out.join('/');
}

/** The bases of a document: `og:url`, then the canonical link, each only when an absolute http(s) URL. */
function basesOf(scan: HeadScan): URL[] {
  return [scan.meta.get('og:url'), scan.canonical].map(absoluteHttp).filter((u): u is URL => u !== null);
}

/** Resolve against the first base (or the stand-in root) → the URL, or null for anything but http(s) (`data:`, `blob:` …). */
function resolve(value: string, bases: readonly URL[]): URL | null {
  const v = trimAscii(value);
  if (v === '' || v.length > CARD_URL_MAX) return null;
  try {
    const u = new URL(v, bases[0]?.href ?? STAND_IN);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

/** The part of `u`'s path inside one of the folders, or null. */
function insideFolders(u: URL, bases: readonly URL[]): string | null {
  for (const f of [...bases.map(folderOf), folderOf(new URL(STAND_IN))]) {
    if (u.host === f.host && u.pathname.startsWith(f.path)) return u.pathname.slice(f.path.length);
  }
  return null;
}

/**
 * Where a picture value points inside the snapshot (see the module header): `bases` are `og:url` and the canonical
 * link in that order (anything not an absolute http(s) URL is skipped). → the snapshot path (NFC), or null.
 */
export function resolveCardImage(value: string, bases: readonly string[]): string | null {
  const b = bases.map(absoluteHttp).filter((u): u is URL => u !== null);
  const u = resolve(value, b);
  if (!u) return null;
  const rest = insideFolders(u, b);
  return rest === null ? null : snapshotPath(rest);
}

// ---------------------------------------------------------------------------------------------- the picture's bytes

const u32be = (b: Uint8Array, o: number) => (o + 4 <= b.length ? b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) : Number.NaN);
const u32le = (b: Uint8Array, o: number) => (o + 4 <= b.length ? b[o + 3] * 0x1000000 + ((b[o + 2] << 16) | (b[o + 1] << 8) | b[o]) : Number.NaN);
const fourcc = (b: Uint8Array, o: number) => (o + 4 <= b.length ? String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]) : '');

/** A PNG is still when its first `IDAT` comes before any `acTL`; false when the bytes end first. */
function pngIsStill(b: Uint8Array): boolean {
  for (let o = 8, guard = 0; guard < 100_000 && o + 8 <= b.length; guard++) {
    const len = u32be(b, o);
    const type = fourcc(b, o + 4);
    if (type === 'acTL') return false;
    if (type === 'IDAT') return true;
    if (type === 'IEND' || !Number.isFinite(len)) return false;
    o += 12 + len;
  }
  return false;
}

/** A WebP is still without the VP8X animation flag and without an `ANIM` / `ANMF` chunk in the bytes read. */
function webpIsStill(b: Uint8Array): boolean {
  if (fourcc(b, 12) === 'VP8X' && (b[20] & 0x02) !== 0) return false;
  for (let o = 12, guard = 0; guard < 100_000 && o + 8 <= b.length; guard++) {
    const type = fourcc(b, o);
    if (type === 'ANIM' || type === 'ANMF') return false;
    const size = u32le(b, o + 4);
    if (!Number.isFinite(size)) break;
    o += 8 + size + (size % 2);
  }
  return true;
}

/**
 * The checks of a card picture by its bytes (see the module header): `head` its first bytes (up to 256 KiB), `size`
 * its size. → the sniffed type and size as displayed, or null. Never throws.
 */
export function checkCardImage(head: Uint8Array, size: number): { mime: SiteCardImage['mime']; width: number; height: number } | null {
  if (!(Number.isSafeInteger(size) && size >= 1 && size <= CARD_IMAGE_MAX_BYTES) || !(head instanceof Uint8Array)) return null;
  const b = head.subarray(0, CARD_PICTURE_HEAD_BYTES);
  const s = sniffAsset({ head: b, size });
  const mime = MIMES.find((m) => m === s.mime);
  if (!mime) return null;
  if (mime === 'image/png' && !pngIsStill(b)) return null;
  if (mime === 'image/webp' && !webpIsStill(b)) return null;
  const ok = (v: number | undefined) => v !== undefined && Number.isInteger(v) && v >= CARD_IMAGE_MIN_PX && v <= CARD_IMAGE_MAX_PX;
  if (!ok(s.width) || !ok(s.height)) return null;
  return { mime, width: s.width!, height: s.height! };
}

// ---------------------------------------------------------------------------------------------- the card

/** The first source that is not empty once cleaned. */
function firstText(sources: readonly (string | undefined)[], max: number): string | undefined {
  for (const v of sources) {
    if (v === undefined) continue;
    const t = cleanDisplayText(v, max);
    if (t !== undefined) return t;
  }
  return undefined;
}

/** The off-snapshot hosts of the head's scripts (see the module header). */
function scriptHostsOf(scripts: readonly string[], bases: readonly URL[]): string[] {
  const hosts: string[] = [];
  for (const src of scripts) {
    if (hosts.length >= CARD_SCRIPT_HOSTS_MAX) break;
    const u = resolve(src, bases);
    if (!u || insideFolders(u, bases) !== null || hosts.includes(u.host)) continue;
    hosts.push(u.host);
  }
  return hosts;
}

/**
 * A build's card from its snapshot (see the module header): reads at most `CARD_HTML_MAX_BYTES` of `index.html` and
 * at most `CARD_PICTURE_HEAD_BYTES` of each candidate picture (one that is too large is never read). Never throws on
 * content; an error of `files.read` (I/O) is passed on.
 */
export async function extractSiteCard(files: CardFiles): Promise<SiteCard> {
  const index = files.lookup('index.html');
  if (!index) return {};
  const bytes = await files.read(index.index, CARD_HTML_MAX_BYTES);
  if (!bytes) return {};
  const scan = headScan(decodeHtmlBytes(bytes.subarray(0, CARD_HTML_MAX_BYTES)));
  const meta = (k: string) => scan.meta.get(k);
  const card: SiteCard = {};
  const title = firstText([meta('og:title'), meta('twitter:title'), scan.title], CARD_TITLE_MAX);
  if (title !== undefined) card.title = title;
  const description = firstText([meta('og:description'), meta('twitter:description'), meta('description')], CARD_DESCRIPTION_MAX);
  if (description !== undefined) card.description = description;
  const bases = basesOf(scan);
  const tried: string[] = [];
  for (const key of IMAGE_KEYS) {
    const v = meta(key);
    if (v === undefined || tried.includes(v)) continue;
    if (tried.length >= CARD_MAX_CANDIDATES) break;
    tried.push(v);
    const u = resolve(v, bases);
    const rest = u ? insideFolders(u, bases) : null;
    const p = rest === null ? null : snapshotPath(rest);
    const f = p === null ? null : files.lookup(p);
    if (!f || !(Number.isSafeInteger(f.size) && f.size >= 1 && f.size <= CARD_IMAGE_MAX_BYTES)) continue;
    const head = await files.read(f.index, Math.min(f.size, CARD_PICTURE_HEAD_BYTES));
    const ok = head ? checkCardImage(head, f.size) : null;
    if (!ok) continue;
    const image: SiteCardImage = { path: p!, index: f.index, etag: f.etag, mime: ok.mime, width: ok.width, height: ok.height, size: f.size };
    const alt = firstText([meta('og:image:alt'), meta('twitter:image:alt'), title], CARD_ALT_MAX);
    if (alt !== undefined) image.alt = alt;
    card.image = image;
    break;
  }
  const hosts = scriptHostsOf(scan.scripts, bases);
  if (hosts.length > 0) card.scriptHosts = hosts;
  return card;
}
