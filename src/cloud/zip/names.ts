/**
 * *(M7, zip; spec §13.15 Reading, names)* The name rules of a `.zip`, shared by the writer (a download never holds a
 * name the reader would refuse) and the reader:
 *
 * - `nameProblem(name)` / `nameProblemWith(name, limits)`: the `name-*` rule a decoded, `/`-separated name fails, or
 *   null. In this order: `name-empty` (no name), `name-absolute` (a leading `/` or a drive `C:`), `name-encoding` (a
 *   lone surrogate: not representable as UTF-8), `name-control` (NUL, C0 controls, DEL), `name-backslash` (a `\`
 *   left after decoding), `name-long` (over `nameBytes` UTF-8 bytes or `segments` segments), then per segment:
 *   `name-empty` (`a//b`), `name-dots` (`.` / `..`), `name-long` (over `segmentBytes`), `name-git` (a segment git
 *   with `core.protectNTFS` / `core.protectHFS` reads as `.git` but that is not exactly `.git`). A trailing `/` marks
 *   a folder. `.git` itself passes: the layout (`src/cloud/workspace/zipImport.ts`) decides what it means.
 * - `isGitAlias(segment)`: git's `is_ntfs_dotgit` (`.git` or `git~1`, any case, followed only by dots and spaces,
 *   optionally then `:` and anything — `.git::$INDEX_ALLOCATION`) and `is_hfs_dotgit` (`.git` once the code points
 *   HFS+ ignores are dropped, any case), both applied to the segment with the ignorable code points dropped.
 * - `decodeName(raw, flags, host)`: bit 11 → strict UTF-8 (null when invalid: `name-encoding`); without it valid
 *   UTF-8 is UTF-8, anything else CP437 (`codepage: true` → the warning `name-codepage`). Then, for the made-by hosts
 *   0 (MS-DOS / FAT), 10 (NTFS) and 14 (VFAT), a name with no `/` has every `\` read as `/`.
 * - `windowsNameProblem(name)`: why Windows cannot store a name (`reserved` device name, `trailing` dot or space, a
 *   `character` of `< > : " | ? *`), or null — a warning (`windows-name`), never a refusal.
 * - `collisionKeys(name)`: `{nfc, fold}` — names equal by `nfc` are `unicode-duplicate`s, by `fold` (NFC + lower case)
 *   `case-collision` warnings.
 */
import { isAscii } from 'node:buffer';
import { WINDOWS_RESERVED_NAMES } from '../../shared/names';
import { ZIP_UPLOAD_LIMITS, type ZipRule, type ZipWarningWhy } from '../../shared/zipRules';
import type { NameProblem, WindowsNameProblem } from './types';

/** The name limits (a subset of `ZipReadLimits`). */
export interface NameLimits {
  nameBytes: number;
  segments: number;
  segmentBytes: number;
}

const DEFAULT_LIMITS: NameLimits = {
  nameBytes: ZIP_UPLOAD_LIMITS.nameBytes,
  segments: ZIP_UPLOAD_LIMITS.segments,
  segmentBytes: ZIP_UPLOAD_LIMITS.segmentBytes,
};

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const DRIVE = /^[A-Za-z]:/;
/** Code points HFS+ ignores in a name (git's `is_hfs_dotgit` list, the same as `src/shared/treeLinks.ts`). */
const HFS_IGNORED = /[‌-‏‪-‮⁪-⁯﻿]/g;
/** git's `is_ntfs_dotgit`: `.git` or `git~1`, then only dots and spaces, optionally then `:` and anything. */
const NTFS_DOTGIT = /^(?:\.git|git~1)[. ]*(?::.*)?$/is;
const NON_ASCII = /[^\u0000-\u007f]/; // eslint-disable-line no-control-regex

function utf8Length(s: string): number {
  return NON_ASCII.test(s) ? Buffer.byteLength(s, 'utf8') : s.length;
}

/** Whether git (with `core.protectNTFS` / `core.protectHFS`) reads `segment` as `.git` although it is not `.git`. */
export function isGitAlias(segment: string): boolean {
  if (segment === '.git') return false;
  // every alias starts with '.', 'g' or 'G', or with a code point HFS+ ignores (all ≥ U+200C)
  const c = segment.charCodeAt(0);
  if (c !== 0x2e && c !== 0x67 && c !== 0x47 && c < 0x200c) return false;
  // HFS+ drops the ignorable code points; NTFS reads `.git` / `git~1` with trailing dots, spaces or a stream (`:…`).
  // The NTFS rule on the stripped name covers both (`.git` alone among it).
  return NTFS_DOTGIT.test(segment.replace(HFS_IGNORED, ''));
}

/** The `name-*` rule `name` fails under `limits`, or null (see the module header for the order). */
export function nameProblemWith(name: string, limits: NameLimits): ZipRule | null {
  if (name === '') return 'name-empty';
  if (name.startsWith('/') || DRIVE.test(name)) return 'name-absolute';
  if (LONE_SURROGATE.test(name)) return 'name-encoding';
  if (CONTROL.test(name)) return 'name-control';
  if (name.includes('\\')) return 'name-backslash';
  if (utf8Length(name) > limits.nameBytes) return 'name-long';
  const body = name.endsWith('/') ? name.slice(0, -1) : name;
  const segs = body.split('/');
  if (segs.length > limits.segments) return 'name-long';
  for (const seg of segs) {
    if (seg === '') return 'name-empty';
    if (seg === '.' || seg === '..') return 'name-dots';
    if (utf8Length(seg) > limits.segmentBytes) return 'name-long';
    if (isGitAlias(seg)) return 'name-git';
  }
  return null;
}

/** The `name-*` rule a name fails under the upload limits (`ZIP_UPLOAD_LIMITS`), or null. */
export const nameProblem: NameProblem = (name) => nameProblemWith(name, DEFAULT_LIMITS);

const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';
const CP437 = [...CP437_HIGH];

/** Bytes as IBM code page 437 (0x00–0x7f as ASCII, so control characters stay visible to `name-control`). */
export function decodeCp437(raw: Uint8Array): string {
  let s = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    s += c < 0x80 ? String.fromCharCode(c) : CP437[c - 0x80];
  }
  return s;
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function strictUtf8(raw: Uint8Array): string | null {
  try {
    return utf8Strict.decode(raw);
  } catch {
    return null;
  }
}

/** The made-by hosts whose names may use `\` as the separator. */
const DOS_HOSTS = new Set([0, 10, 14]);

/** A stored name decoded (see the module header); null: bit 11 with invalid UTF-8 (`name-encoding`). */
export function decodeName(raw: Uint8Array, flags: number, host: number): { name: string; codepage: boolean } | null {
  let name: string;
  let codepage = false;
  if (isAscii(raw)) {
    name = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('latin1');
  } else if (flags & 0x800) {
    const s = strictUtf8(raw);
    if (s === null) return null;
    name = s;
  } else {
    const s = strictUtf8(raw);
    if (s !== null) name = s;
    else {
      name = decodeCp437(raw);
      codepage = true;
    }
  }
  if (DOS_HOSTS.has(host) && !name.includes('/')) name = name.replace(/\\/g, '/');
  return { name, codepage };
}

const RESERVED = new Set([...WINDOWS_RESERVED_NAMES, 'com¹', 'com²', 'com³', 'lpt¹', 'lpt²', 'lpt³', 'conin$', 'conout$']);
const WINDOWS_CHARS = /[<>:"|?*]/;

/** Why Windows cannot store `name` (its first segment that it cannot), or null. */
export const windowsNameProblem: WindowsNameProblem = (name) => {
  const body = name.endsWith('/') ? name.slice(0, -1) : name;
  for (const seg of body.split('/')) {
    const why = segmentWhy(seg);
    if (why) return why;
  }
  return null;
};

const MAX_RESERVED = 7; // 'conout$'

function segmentWhy(seg: string): ZipWarningWhy | null {
  const dot = seg.indexOf('.');
  let stemEnd = dot === -1 ? seg.length : dot;
  while (stemEnd > 0 && seg.charCodeAt(stemEnd - 1) === 0x20) stemEnd--; // Windows drops trailing spaces
  if (stemEnd <= MAX_RESERVED && RESERVED.has(seg.slice(0, stemEnd).toLowerCase())) return 'reserved';
  if (seg.endsWith('.') || seg.endsWith(' ')) return 'trailing';
  if (WINDOWS_CHARS.test(seg)) return 'character';
  return null;
}

/** The keys two names collide by: `nfc` (the same name in two Unicode forms) and `fold` (NFC + lower case). */
export function collisionKeys(name: string): { nfc: string; fold: string } {
  const nfc = NON_ASCII.test(name) ? name.normalize('NFC') : name;
  return { nfc, fold: nfc.toLowerCase() };
}
