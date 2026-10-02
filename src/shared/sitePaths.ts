/**
 * Published sites (spec §13.13): the path rule, the collision rules and every sentence about a refused build — pure,
 * shared by the supervisor's walk (`src/cloud/workspace/siteArchive.ts`), the gateway's receiver and site store
 * (`src/cloud/gateway/siteReceive.ts`, `sites.ts`), the dashboard and the project UI. No Node or DOM dependencies.
 *
 * **The path rule** (`sitePathProblem`; the supervisor applies it to the names it walks, the gateway to every path it
 * receives): 1…1024 UTF-8 bytes; 1…32 `/`-separated segments of 1…255 bytes; no empty segment (no leading, trailing or
 * double `/`); no segment that starts with `.` (so no `.` or `..` either: dot files are never published, §13.13); no
 * `\`; no control character (C0, DEL, C1); no format character (Unicode category Cf: the bidi controls
 * U+202A–U+202E, U+2066–U+2069 and U+061C, the zero-width U+200B–U+200F, U+2060, U+FEFF, the soft hyphen …) and no
 * line or paragraph separator (U+2028, U+2029); no lone surrogate (the text is not UTF-8).
 *
 * **Collisions** refuse the whole publish and name both paths (`SitePathSet`): the same path twice; two paths whose
 * `siteLooseKey` (NFC, then lower case — the rule of `looseAssetKey`) is equal; a file whose path is (loosely) a
 * folder of another path. The set is a tree of loose segments, so its memory is bounded by the path bytes.
 *
 * **Refusals** (`SiteRefusal`): structured, never free text. `siteRefusalText` writes every sentence the user sees —
 * in the Publish dialog, a toast, the dashboard and the audit line — from the code, the rule and the numbers, with any
 * path escaped (`escapeSitePath`: control, format and other non-printable characters as `\u{…}`, invalid UTF-8 as
 * `\xNN`, cut to 200 characters with `…`). A path that is not UTF-8 travels escaped (a JSON refusal cannot carry raw
 * bytes); escaping is idempotent, so escaping it again changes nothing. `asSiteRefusal` checks a refusal that came from
 * a workspace field by field (only known codes and rules; free text such as `error` is dropped — it goes to the
 * journal only).
 */

export const MAX_SITE_PATH_BYTES = 1024;
export const MAX_SITE_SEGMENT_BYTES = 255;
export const MAX_SITE_DEPTH = 32;
/** All paths of one snapshot together, in UTF-8 bytes (the archive header's `pathBytes`). */
export const MAX_SITE_PATH_TOTAL_BYTES = 2 * 1024 * 1024;
/** Every snapshot holds this file at its root. */
export const SITE_INDEX_FILE = 'index.html';
/** `escapeSitePath` cuts its result to this many characters (code points), the last being `…`. */
export const MAX_ESCAPED_PATH_CHARS = 200;

/** The rule `sitePathProblem` names. */
export type SitePathRule = 'empty' | 'not-utf8' | 'too-long' | 'backslash' | 'control' | 'format' | 'depth' | 'empty-segment' | 'dot' | 'segment-too-long';

/** A collision between two paths of one snapshot (`path` is the later one, or the file in `file-folder`). */
export interface SiteCollision {
  rule: 'duplicate' | 'case' | 'file-folder';
  path: string;
  other: string;
}

/** Why a build cannot be published, as the gateway, the supervisor and the UI pass it on (never free text). */
export interface SiteRefusal {
  code: 'refused-content' | 'too-large' | 'preview-link';
  /** One of `SITE_REFUSAL_RULES[code]` (an unknown rule still gets its code's sentence). */
  rule: string;
  /** The path the rule is about (raw, or already escaped; it is escaped again when shown). */
  path?: string;
  /** The second path of a collision; the preview address of `preview-link`. */
  other?: string;
  count?: number;
  bytes?: number;
  limit?: number;
}

/**
 * The rules of each refusal code:
 * * `refused-content`: what the walk refuses (`symlink`, `hard-link`, `special`: a FIFO, socket or device,
 *   `not-utf8`), every `SitePathRule`, the collisions (`duplicate`, `case`, `file-folder`), `no-index`, and the
 *   receiver's format violations of the archive (`header`, `declared`: counts or sizes other than declared,
 *   `path-length`, `trailing`: bytes after the end, `abort`: an unknown abort reason);
 * * `too-large`: `files`, `bytes`, `path-bytes`, `entries` (folders and skipped names count);
 * * `preview-link`: `preview-address`.
 */
export const SITE_REFUSAL_RULES = {
  'refused-content': [
    'symlink', 'hard-link', 'special', 'not-utf8', 'empty', 'too-long', 'backslash', 'control', 'format', 'depth', 'empty-segment', 'dot',
    'segment-too-long', 'duplicate', 'case', 'file-folder', 'no-index', 'header', 'declared', 'path-length', 'trailing', 'abort',
  ],
  'too-large': ['files', 'bytes', 'path-bytes', 'entries'],
  'preview-link': ['preview-address'],
} as const satisfies Record<SiteRefusal['code'], readonly string[]>;

// ---------------------------------------------------------------------------- the path rule

const CONTROL_RE = /\p{Cc}/u;
const FORMAT_RE = /[\p{Cf}\u2028\u2029]/u;
const LONE_SURROGATE_RE = /\p{Cs}/u;

/** UTF-8 length of `s` (a lone surrogate counts as its replacement character, 3 bytes, as `TextEncoder` writes it). */
export function siteUtf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** Why `path` cannot be a path of a published snapshot (the rule's name), or null. See the module header. */
export function sitePathProblem(path: string): SitePathRule | null {
  if (typeof path !== 'string' || path === '') return 'empty';
  if (LONE_SURROGATE_RE.test(path)) return 'not-utf8';
  if (siteUtf8Bytes(path) > MAX_SITE_PATH_BYTES) return 'too-long';
  if (path.includes('\\')) return 'backslash';
  if (CONTROL_RE.test(path)) return 'control';
  if (FORMAT_RE.test(path)) return 'format';
  const segments = path.split('/');
  if (segments.length > MAX_SITE_DEPTH) return 'depth';
  for (const s of segments) {
    if (s === '') return 'empty-segment';
    if (s.startsWith('.')) return 'dot';
    if (siteUtf8Bytes(s) > MAX_SITE_SEGMENT_BYTES) return 'segment-too-long';
  }
  return null;
}

/** NFC, then lower case: two paths with the same key collide (`looseAssetKey`'s rule). */
export function siteLooseKey(path: string): string {
  return path.normalize('NFC').toLowerCase();
}

// ---------------------------------------------------------------------------- collisions

interface TrieNode {
  /** Loose segment → child; null for a file. */
  kids: Map<string, TrieNode> | null;
  /** The file's path as given; null for a folder. */
  file: string | null;
  /** The first path that went through (or ended at) this node. */
  via: string;
}

/**
 * The collision set of one snapshot (spec §13.13 Collisions). `add` returns the first collision of `path` with the
 * paths added before, or null and keeps it; a refused path changes nothing. It does not apply the path rule.
 */
export class SitePathSet {
  private readonly root: TrieNode = { kids: new Map(), file: null, via: '' };
  private count = 0;

  /** Paths kept so far. */
  get size(): number {
    return this.count;
  }

  add(path: string): SiteCollision | null {
    const segs = siteLooseKey(path).split('/');
    // check first, so that a refused path leaves nothing behind
    let node: TrieNode | undefined = this.root;
    for (let i = 0; node && i < segs.length - 1; i++) {
      const kid: TrieNode | undefined = node.kids?.get(segs[i]);
      if (kid?.file != null) return { rule: 'file-folder', path: kid.file, other: path };
      node = kid;
    }
    if (node) {
      const kid = node.kids?.get(segs[segs.length - 1]);
      if (kid) {
        if (kid.file === null) return { rule: 'file-folder', path, other: kid.via };
        return kid.file === path ? { rule: 'duplicate', path, other: path } : { rule: 'case', path, other: kid.file };
      }
    }
    let at = this.root;
    for (let i = 0; i < segs.length - 1; i++) {
      let kid = at.kids!.get(segs[i]);
      if (!kid) {
        kid = { kids: new Map(), file: null, via: path };
        at.kids!.set(segs[i], kid);
      }
      at = kid;
    }
    at.kids!.set(segs[segs.length - 1], { kids: null, file: path, via: path });
    this.count++;
    return null;
  }
}

/**
 * The checks a snapshot's manifest must pass before it goes live (the switch, step 1; `sites rebuild-index`), in this
 * order: at most `maxFiles` files; at most `MAX_SITE_PATH_TOTAL_BYTES` of paths; every path by `sitePathProblem` and
 * the collision set, in list order; `index.html` at the root. The first problem, or null.
 */
export function siteManifestProblem(paths: readonly string[], maxFiles: number): SiteRefusal | null {
  if (paths.length > maxFiles) return { code: 'too-large', rule: 'files', count: paths.length, limit: maxFiles };
  let total = 0;
  for (const p of paths) total += siteUtf8Bytes(p);
  if (total > MAX_SITE_PATH_TOTAL_BYTES) return { code: 'too-large', rule: 'path-bytes', bytes: total, limit: MAX_SITE_PATH_TOTAL_BYTES };
  const set = new SitePathSet();
  let index = false;
  for (const p of paths) {
    const rule = sitePathProblem(p);
    if (rule) return { code: 'refused-content', rule, path: p };
    const hit = set.add(p);
    if (hit) return { code: 'refused-content', rule: hit.rule, path: hit.path, other: hit.other };
    if (p === SITE_INDEX_FILE) index = true;
  }
  return index ? null : { code: 'refused-content', rule: 'no-index' };
}

// ---------------------------------------------------------------------------- showing a path

/** Characters shown escaped: controls, format characters, surrogates, private use, unassigned, separators but " ". */
const ESCAPED_RE = /^(?:[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]|(?! )\p{Zs})$/u;

const hex = (n: number, width: number) => n.toString(16).toUpperCase().padStart(width, '0');

/** One character as shown: itself, or `\u{XXXX}`. */
function showChar(ch: string): string {
  return ESCAPED_RE.test(ch) ? `\\u{${hex(ch.codePointAt(0)!, 4)}}` : ch;
}

/** The pieces of a UTF-8 byte string: each valid (shortest-form, non-surrogate, ≤ U+10FFFF) character, else `\xNN`. */
function bytePieces(b: Uint8Array): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < b.length) {
    const c = b[i];
    let len = 0;
    let min = 0;
    let cp = 0;
    if (c < 0x80) {
      out.push(showChar(String.fromCharCode(c)));
      i++;
      continue;
    } else if (c >= 0xc2 && c <= 0xdf) [len, min, cp] = [2, 0x80, c & 0x1f];
    else if (c >= 0xe0 && c <= 0xef) [len, min, cp] = [3, 0x800, c & 0x0f];
    else if (c >= 0xf0 && c <= 0xf4) [len, min, cp] = [4, 0x10000, c & 0x07];
    let ok = len > 0 && i + len <= b.length;
    for (let k = 1; ok && k < len; k++) {
      const cc = b[i + k];
      if ((cc & 0xc0) !== 0x80) ok = false;
      else cp = (cp << 6) | (cc & 0x3f);
    }
    if (ok && cp >= min && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
      out.push(showChar(String.fromCodePoint(cp)));
      i += len;
    } else {
      out.push(`\\x${hex(c, 2)}`);
      i++;
    }
  }
  return out;
}

/**
 * A path as the gateway shows it (spec §13.13 Refusals): printable characters as they are; control, format,
 * separator, surrogate, private-use and unassigned characters (and spaces other than " ") as `\u{XXXX}`; from bytes,
 * invalid UTF-8 as `\xNN`. Cut to 200 characters with `…`, never inside an escape. Idempotent.
 */
export function escapeSitePath(raw: string | Uint8Array): string {
  const pieces = typeof raw === 'string' ? Array.from(raw, showChar) : bytePieces(raw);
  // a piece is one character (itself) or an escape of ASCII characters
  const width = (p: string) => (p.length > 2 ? p.length : 1);
  let total = 0;
  for (const p of pieces) total += width(p);
  if (total <= MAX_ESCAPED_PATH_CHARS) return pieces.join('');
  let out = '';
  let used = 0;
  for (const p of pieces) {
    if (used + width(p) > MAX_ESCAPED_PATH_CHARS - 1) break;
    out += p;
    used += width(p);
  }
  return `${out}…`;
}

// ---------------------------------------------------------------------------- sentences

const MIB = 1024 * 1024;

const n = (v: number | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** "the most is X" when the limit is known, for the sentences that end in it. */
function most(limit: number | undefined, show: (v: number) => string): string {
  return n(limit) ? ` (the most is ${show(limit)})` : '';
}

/**
 * The sentence for a refusal (spec §13.13 Refusals): the Publish dialog's message, the toast, the dashboard and the
 * audit line all use it. Paths are escaped; an unknown rule gets its code's general sentence, never the rule.
 */
export function siteRefusalText(r: SiteRefusal): string {
  const path = r.path !== undefined ? escapeSitePath(r.path) : 'a file';
  const other = r.other !== undefined ? escapeSitePath(r.other) : 'another file';
  const mb = (v: number) => `${Math.floor(v / MIB)} MB`;
  const kb = (v: number) => `${Math.floor(v / 1024)} KB`;
  const plain = (v: number) => String(v);
  if (r.code === 'too-large') {
    switch (r.rule) {
      case 'files':
        return n(r.count) ? `the build has ${r.count} files${most(r.limit, plain)}` : `the build has too many files${most(r.limit, plain)}`;
      case 'bytes':
        return n(r.bytes) ? `the build is ${Math.ceil(r.bytes / MIB)} MB${most(r.limit, mb)}` : `the build is too large${most(r.limit, mb)}`;
      case 'path-bytes':
        return n(r.bytes)
          ? `the build's file paths add up to ${Math.ceil(r.bytes / 1024)} KB${most(r.limit, kb)}`
          : `the build's file paths are too long together${most(r.limit, kb)}`;
      case 'entries':
        return `the build folder has too many entries (files, folders and hidden names together)${most(r.limit, plain)}`;
      default:
        return 'the build is too large';
    }
  }
  if (r.code === 'preview-link') {
    const address = r.other !== undefined ? `your private preview address ${other}` : 'your private preview address';
    return `${path} contains ${address} — publishing it would make that address public. Rotate the preview link, or remove the address from the build.`;
  }
  if (r.code !== 'refused-content') return 'the build was refused';
  switch (r.rule) {
    case 'symlink':
      return `${path} is a symbolic link — publishing copies only regular files`;
    case 'hard-link':
      return `${path} is a hard link (the same file under more than one name) — publishing copies only files with one name`;
    case 'special':
      return `${path} is not a regular file (a FIFO, socket or device) — publishing copies only regular files`;
    case 'not-utf8':
      return `the name ${path} is not valid UTF-8`;
    case 'empty':
      return 'a file in the build has an empty name';
    case 'too-long':
      return `${path} is longer than ${MAX_SITE_PATH_BYTES} bytes`;
    case 'segment-too-long':
      return `${path} has a name longer than ${MAX_SITE_SEGMENT_BYTES} bytes`;
    case 'depth':
      return `${path} is more than ${MAX_SITE_DEPTH} folders deep`;
    case 'empty-segment':
      return `${path} has an empty name between slashes`;
    case 'dot':
      return `${path} has a name that starts with “.”, which is never published`;
    case 'backslash':
      return `${path} contains a backslash (\\)`;
    case 'control':
      return `${path} contains a control character`;
    case 'format':
      return `${path} contains an invisible formatting character (such as a direction or zero-width mark)`;
    case 'duplicate':
      return `${path} is in the build twice`;
    case 'case':
      return `${other} and ${path} differ only in letter case (or Unicode form)`;
    case 'file-folder':
      return `${path} is both a file and a folder (${other})`;
    case 'no-index':
      return 'the build has no index.html at its root';
    case 'header':
      return 'the copy of the build was malformed (its header) — publish again';
    case 'declared':
      return 'the copy of the build did not match its own counts — publish again';
    case 'path-length':
      return 'the copy of the build held a malformed file name — publish again';
    case 'trailing':
      return 'the copy of the build went on after its end — publish again';
    case 'abort':
      return 'the copy of the build stopped for an unknown reason — publish again';
    default:
      return 'the build was refused';
  }
}

/** Longest `path` / `other` text a refusal from a workspace may carry. */
const MAX_REFUSAL_TEXT = 4096;

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * A refusal received from a workspace (the supervisor's refusal JSON), checked field by field: a known `code` with one
 * of its rules; `path` and `other` texts of at most 4096 characters; `count`, `bytes` and `limit` whole numbers ≥ 0.
 * Returns a fresh object with only those fields (free text such as `error` is dropped), or null.
 */
export function asSiteRefusal(v: unknown): SiteRefusal | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const code = o.code;
  if (code !== 'refused-content' && code !== 'too-large' && code !== 'preview-link') return null;
  const rules: readonly string[] = SITE_REFUSAL_RULES[code];
  if (typeof o.rule !== 'string' || !rules.includes(o.rule)) return null;
  const out: SiteRefusal = { code, rule: o.rule };
  for (const k of ['path', 'other'] as const) {
    if (o[k] === undefined) continue;
    const t = o[k];
    if (typeof t !== 'string' || t.length > MAX_REFUSAL_TEXT) return null;
    out[k] = t;
  }
  for (const k of ['count', 'bytes', 'limit'] as const) {
    if (o[k] === undefined) continue;
    const x = o[k];
    if (!isCount(x)) return null;
    out[k] = x;
  }
  return out;
}
