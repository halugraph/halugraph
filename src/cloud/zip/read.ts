/**
 * *(M7, zip; spec §13.15 Reading)* The reader of New project from a .zip. The archive is **hostile** whoever uploads
 * it: every rule is decided from the central directory and the local headers before `openZip` resolves (so before
 * anything is written), except the rules that need the data — sizes, CRC, the deflate stream's exact end — which
 * `read` / `readBuffer` check while inflating. A refusal is a `ZipRefusal {code, rule, path?, path2?, target?,
 * reason?, count?, limit?}` (`ZIP_RULES`); paths in it are cut to 1024 characters.
 *
 * `openZip(file, limits)`, in this order (each step bounded before it runs):
 *
 * 1. **End record** — the last end-of-central-directory signature whose comment reaches exactly the end of the
 *    file; no end signature at all → `not-a-zip`; none that reaches the end, two that do, or another signature inside
 *    the comment → `structure`. With a zip64 locator (right before it): one disk, the zip64 end record (44 bytes)
 *    right before the locator, agreeing with the classic record wherever that is not 0xFFFF / 0xFFFFFFFF. Disk
 *    numbers 0; entries on this disk = the total (`structure`).
 * 2. **Central directory** — it ends exactly where the end records begin (`structure`); at most `records`
 *    (`zip-too-large` · `entries`) and `centralDirectoryBytes` (`central-directory`), read only then; exactly the
 *    announced number of records filling it exactly; per record a name ≤ `nameBytes` raw bytes, extra ≤
 *    `extraBytes`, comment ≤ `commentBytes`, a zip64 extra (0x0001) read only for the fields that are 0xFFFFFFFF
 *    (0xFFFF: the disk), in APPNOTE order and long enough; disk 0 (`structure`).
 * 3. **Flags, methods** — bits 0, 6, 13 and method 99 → `encrypted`; methods other than 0 and 8 → `method`; stored
 *    with compressed size ≠ size → `size-mismatch`.
 * 4. **Names** — `decodeName` (bit 11: strict UTF-8 else `name-encoding`; else UTF-8 when valid, CP437 otherwise with
 *    the warning `name-codepage`; DOS / NTFS / VFAT hosts with no `/`: `\` → `/`), then `nameProblemWith` (the
 *    `name-*` rules, names.ts).
 * 5. **Entry types** — from the Unix mode for hosts 3 and 19 with type bits: S_IFREG / S_IFDIR / S_IFLNK; CHR, BLK,
 *    FIFO, SOCK → `special-file`; another type → `entry-type`; otherwise from the name, the MS-DOS folder bit 0x10 set
 *    only on a name ending in `/` (`entry-type`). A type disagreeing with the trailing `/` → `entry-type`; a folder
 *    with a size → `size-mismatch`; a link target over `linkTargetBytes` → `link`. `executable`: a Unix mode with
 *    any execute bit (setuid, setgid, sticky and write bits are never kept — the extractor writes 0644 / 0755).
 * 6. **Paths** — a trie of the paths the extraction would create, named and implied: a name twice → `duplicate`; a
 *    file or link used as a folder (or a folder as a file) → `type-conflict`; more than `pathsToCreate` paths →
 *    `zip-too-large` · `entries`; two paths equal after NFC → `unicode-duplicate` (path, path2); equal after NFC +
 *    lower case → the warning `case-collision` (both written; not repeated below a colliding folder).
 * 7. **Declared sizes** — their sum ≤ `uncompressedBytes` (`zip-too-large` · `uncompressed-bytes`).
 * 8. **Local headers**, in offset order — the signature (`structure`); the local extra ≤ `extraBytes`
 *    (`structure`); compared with the central record (`header-mismatch`): the name bytes, the method, flag bits 0,
 *    3, 6, 13, and the CRC and both sizes where the local header carries them (bit 3 clear, or non-zero values with
 *    bit 3); with bit 3 the data descriptor after the data (signature optional, 32- or 64-bit by the local zip64
 *    field) equal to the central record. Version needed and other flag bits may differ.
 * 9. **Overlap** — the ranges `[local header, end of data + descriptor)` sorted must not overlap and must end at or
 *    before the central directory (`overlap`); the first starts at 0 (prepended data, a self-extracting stub:
 *    `structure`). Gaps are allowed.
 * 10. **Links** — more than `MAX_TREE_LINKS` → `links` before any is read; each target inflated (≤ `linkTargetBytes`,
 *    size, CRC and the stream's end checked); a link anywhere under a `.git` folder → `link`; all links through
 *    `checkTreeLinks` (names and targets as UTF-8 byte strings) against the archive's one top folder when every
 *    entry outside a top-level `__MACOSX/` lies in one (the root the layout takes then), else the top → `link`
 *    (`path → target (reason)`, `count` problems) or `links` (refused as a whole).
 * 11. **Warnings** — `case-collision`, `windows-name` (each path to create whose own segment Windows cannot store),
 *    `name-codepage` (once, with the count).
 *
 * `read(e)` streams an entry: its compressed bytes read positionally from the open file, inflated (method 8, raw
 * deflate, chunks of at most the declared size + 1), counted — the first byte past the declared size refuses
 * (`size-mismatch`, never more than one byte counted past it) — and at the end checked: exactly the declared size
 * (`size-mismatch`), the deflate stream ending at the last compressed byte (`size-mismatch`; input ending first:
 * `truncated`; invalid data: `crc`), the CRC (`crc`). I/O errors of the saved file pass as they are; an abort
 * (`signal`) destroys the stream with an `AbortError`. `readBuffer(e, max)` collects it; an entry declaring more
 * than `max` → `zip-too-large` · `uncompressed-bytes` (callers check `e.size` first to choose their own rule).
 *
 * The checks of steps 1–11 run in a generator over byte requests: `openZip` drives it with positional reads of the
 * file (a 256 KiB window), `inspectZipBytes` over bytes in memory (tests, CPU budgets). `readStats(z)` exposes the
 * counters the fuzz test bounds.
 */
import fsp from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import zlib from 'node:zlib';
import { MAX_TREE_LINKS, bytesToText, checkTreeLinks, type TreeLink } from '../../shared/treeLinks';
import { ZIP_UPLOAD_LIMITS, type ZipRefusalInfo, type ZipRule, type ZipWarning } from '../../shared/zipRules';
import { crc32 } from './crc32';
import { CENTRAL_RECORD_BYTES, END_RECORD_BYTES, FLAG, LOCAL_HEADER_BYTES, MAX16, MAX32, S_IF, SIG, ZIP64_END_RECORD_BYTES, ZIP64_LOCATOR_BYTES } from './format';
import { collisionKeys, decodeName, nameProblemWith, windowsNameProblem } from './names';
import { ZipRefusal, type OpenZip, type OpenedZip, type ZipEntry, type ZipReadLimits } from './types';

/** Counters of one opened archive (the fuzz test bounds them). */
export interface ReadStats {
  /** Central records parsed. */
  recordsParsed: number;
  /** Local headers read. */
  localHeadersRead: number;
  /** Entries whose content was read (`read`, `readBuffer`, link targets). */
  entriesRead: number;
  /** Inflated bytes counted (never more than one past an entry's declared size). */
  bytesInflated: number;
  /** The most bytes counted past an entry's declared size (0 or 1). */
  maxOverrun: number;
  /** Bytes read from the file. */
  bytesRead: number;
}

const DEFAULTS: ZipReadLimits = Object.freeze({
  fileBytes: Number.POSITIVE_INFINITY,
  records: ZIP_UPLOAD_LIMITS.records,
  pathsToCreate: ZIP_UPLOAD_LIMITS.pathsToCreate,
  uncompressedBytes: ZIP_UPLOAD_LIMITS.uncompressedBytes,
  centralDirectoryBytes: ZIP_UPLOAD_LIMITS.centralDirectoryBytes,
  nameBytes: ZIP_UPLOAD_LIMITS.nameBytes,
  segments: ZIP_UPLOAD_LIMITS.segments,
  segmentBytes: ZIP_UPLOAD_LIMITS.segmentBytes,
  extraBytes: ZIP_UPLOAD_LIMITS.extraBytes,
  commentBytes: ZIP_UPLOAD_LIMITS.commentBytes,
  linkTargetBytes: ZIP_UPLOAD_LIMITS.linkTargetBytes,
});

const EMPTY = Buffer.alloc(0);
const MAX_TEXT = 1024;
const WINDOW = 256 * 1024;
const CHUNK = 64 * 1024;
const ENCRYPTION_FLAGS = FLAG.encrypted | FLAG.strongEncryption | FLAG.maskedDirectory;
const COMPARED_FLAGS = FLAG.encrypted | FLAG.descriptor | FLAG.strongEncryption | FLAG.maskedDirectory;
const HOST_UNIX = 3;
const HOST_OSX = 19;

function clip(s: string): string {
  return s.length <= MAX_TEXT ? s : `${s.slice(0, MAX_TEXT - 1)}…`;
}

function refusal(code: ZipRefusalInfo['code'], rule: ZipRule, more: Omit<ZipRefusalInfo, 'code' | 'rule'> = {}): ZipRefusal {
  const info: ZipRefusalInfo = { code, rule };
  for (const k of ['path', 'path2', 'target', 'reason'] as const) if (more[k] !== undefined) info[k] = clip(more[k]!);
  if (more.count !== undefined) info.count = more.count;
  if (more.limit !== undefined) info.limit = more.limit;
  return new ZipRefusal(info);
}

function invalid(rule: ZipRule, more?: Omit<ZipRefusalInfo, 'code' | 'rule'>): never {
  throw refusal('zip-invalid', rule, more);
}

function structure(): never {
  invalid('structure');
}

function u64(b: Buffer, at: number): number {
  const v = b.readBigUInt64LE(at);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) structure();
  return Number(v);
}

/** The data of the first extra field `id`, or null (parsing stops at a malformed field). */
function findExtra(extra: Buffer, id: number): Buffer | null {
  let at = 0;
  while (at + 4 <= extra.length) {
    const hid = extra.readUInt16LE(at);
    const len = extra.readUInt16LE(at + 2);
    if (at + 4 + len > extra.length) return null;
    if (hid === id) return extra.subarray(at + 4, at + 4 + len);
    at += 4 + len;
  }
  return null;
}

/** A byte string (one character per byte) of a name's UTF-8, for `checkTreeLinks`. */
function byteString(s: string): string {
  return Buffer.from(s, 'utf8').toString('latin1');
}

interface Rec {
  i: number;
  raw: Buffer;
  name: string;
  /** The name for a refusal (a lenient decoding when `bad`). */
  shown: string;
  bad: boolean;
  codepage: boolean;
  host: number;
  flags: number;
  method: number;
  crc: number;
  csize: number;
  size: number;
  offset: number;
  ext: number;
  kind: 'file' | 'dir' | 'link';
  unixMode: boolean;
  executable: boolean;
  dataStart: number;
  end: number;
}

interface Analysis {
  recs: Rec[];
  entries: ZipEntry[];
  warnings: ZipWarning[];
}

/** A read request: `len` bytes at `pos` (fewer at the end of the file). */
interface Need {
  pos: number;
  len: number;
}
type Gen<T> = Generator<Need, T, Buffer>;

function newStats(): ReadStats {
  return { recordsParsed: 0, localHeadersRead: 0, entriesRead: 0, bytesInflated: 0, maxOverrun: 0, bytesRead: 0 };
}

/** Steps 1–2: the end records and the central directory's place. */
function* endRecords(size: number, L: ZipReadLimits): Gen<{ cdOffset: number; cdSize: number; total: number }> {
  if (size > L.fileBytes) throw refusal('zip-too-large', 'upload-bytes', { count: size, limit: L.fileBytes });
  if (size < END_RECORD_BYTES) invalid('not-a-zip');
  const tailLen = Math.min(size, 0xffff + END_RECORD_BYTES + ZIP64_LOCATOR_BYTES + ZIP64_END_RECORD_BYTES);
  const tailStart = size - tailLen;
  const tail = yield { pos: tailStart, len: tailLen };
  if (tail.length !== tailLen) structure();
  const sigs: number[] = [];
  for (let p = tail.length - 4; p >= 0; p--) {
    if (tail[p] === 0x50 && tail[p + 1] === 0x4b && tail[p + 2] === 0x05 && tail[p + 3] === 0x06) sigs.push(p);
  }
  if (sigs.length === 0) invalid('not-a-zip');
  const candidates = sigs.filter((p) => p + END_RECORD_BYTES <= tail.length && tailStart + p + END_RECORD_BYTES + tail.readUInt16LE(p + 20) === size);
  if (candidates.length !== 1) structure();
  const p = candidates[0];
  if (sigs.some((q) => q > p)) structure(); // a signature inside the comment
  let disk = tail.readUInt16LE(p + 4);
  let cdDisk = tail.readUInt16LE(p + 6);
  let onDisk = tail.readUInt16LE(p + 8);
  let total = tail.readUInt16LE(p + 10);
  let cdSize = tail.readUInt32LE(p + 12);
  let cdOffset = tail.readUInt32LE(p + 16);
  let endStart = tailStart + p;
  const lp = p - ZIP64_LOCATOR_BYTES;
  if (lp >= 0 && tail.readUInt32LE(lp) === SIG.locator64) {
    const locDisk = tail.readUInt32LE(lp + 4);
    const z64At = u64(tail, lp + 8);
    const disks = tail.readUInt32LE(lp + 16);
    if (locDisk !== 0 || disks !== 1) structure();
    const zp = lp - ZIP64_END_RECORD_BYTES;
    if (zp < 0 || tailStart + zp !== z64At) structure();
    if (tail.readUInt32LE(zp) !== SIG.end64 || u64(tail, zp + 4) !== ZIP64_END_RECORD_BYTES - 12) structure();
    const z = {
      disk: tail.readUInt32LE(zp + 16),
      cdDisk: tail.readUInt32LE(zp + 20),
      onDisk: u64(tail, zp + 24),
      total: u64(tail, zp + 32),
      cdSize: u64(tail, zp + 40),
      cdOffset: u64(tail, zp + 48),
    };
    const agree = (classic: number, max: number, wide: number) => classic === max || classic === wide;
    if (!agree(disk, MAX16, z.disk) || !agree(cdDisk, MAX16, z.cdDisk) || !agree(onDisk, MAX16, z.onDisk) || !agree(total, MAX16, z.total)) structure();
    if (!agree(cdSize, MAX32, z.cdSize) || !agree(cdOffset, MAX32, z.cdOffset)) structure();
    ({ disk, cdDisk, onDisk, total, cdSize, cdOffset } = z);
    endStart = z64At;
  }
  if (disk !== 0 || cdDisk !== 0 || onDisk !== total) structure();
  if (cdOffset + cdSize !== endStart) structure();
  if (total > L.records) throw refusal('zip-too-large', 'entries', { count: total, limit: L.records });
  if (cdSize > L.centralDirectoryBytes) throw refusal('zip-too-large', 'central-directory', { count: cdSize, limit: L.centralDirectoryBytes });
  if (cdSize < total * CENTRAL_RECORD_BYTES) structure();
  if (total === 0 && cdOffset !== 0) structure(); // prepended data
  return { cdOffset, cdSize, total };
}

/** Step 2: the central records. */
function parseCentral(cd: Buffer, total: number, L: ZipReadLimits, stats: ReadStats): Rec[] {
  const recs: Rec[] = [];
  let q = 0;
  for (let i = 0; i < total; i++) {
    if (q + CENTRAL_RECORD_BYTES > cd.length || cd.readUInt32LE(q) !== SIG.central) structure();
    const madeBy = cd.readUInt16LE(q + 4);
    const flags = cd.readUInt16LE(q + 8);
    const method = cd.readUInt16LE(q + 10);
    const crc = cd.readUInt32LE(q + 16);
    let csize = cd.readUInt32LE(q + 20);
    let size = cd.readUInt32LE(q + 24);
    const nl = cd.readUInt16LE(q + 28);
    const xl = cd.readUInt16LE(q + 30);
    const cl = cd.readUInt16LE(q + 32);
    let diskStart = cd.readUInt16LE(q + 34);
    const ext = cd.readUInt32LE(q + 38);
    let offset = cd.readUInt32LE(q + 42);
    if (nl > L.nameBytes || xl > L.extraBytes || cl > L.commentBytes) structure();
    const next = q + CENTRAL_RECORD_BYTES + nl + xl + cl;
    if (next > cd.length) structure();
    // (a view: the central directory, at most 32 MiB, stays referenced while the archive is open)
    const raw = cd.subarray(q + CENTRAL_RECORD_BYTES, q + CENTRAL_RECORD_BYTES + nl);
    if (size === MAX32 || csize === MAX32 || offset === MAX32 || diskStart === MAX16) {
      const z = findExtra(cd.subarray(q + CENTRAL_RECORD_BYTES + nl, q + CENTRAL_RECORD_BYTES + nl + xl), 0x0001);
      if (!z) structure();
      let at = 0;
      const take8 = (): number => {
        if (at + 8 > z.length) structure();
        const v = u64(z, at);
        at += 8;
        return v;
      };
      if (size === MAX32) size = take8();
      if (csize === MAX32) csize = take8();
      if (offset === MAX32) offset = take8();
      if (diskStart === MAX16) {
        if (at + 4 > z.length) structure();
        diskStart = z.readUInt32LE(at);
      }
    }
    if (diskStart !== 0) structure();
    stats.recordsParsed++;
    const host = madeBy >> 8;
    const d = decodeName(raw, flags, host);
    recs.push({
      i,
      raw,
      name: d ? d.name : '',
      shown: d ? d.name : raw.toString('utf8'),
      bad: d === null,
      codepage: d ? d.codepage : false,
      host,
      flags,
      method,
      crc,
      csize,
      size,
      offset,
      ext,
      kind: 'file',
      unixMode: false,
      executable: false,
      dataStart: 0,
      end: 0,
    });
    q = next;
  }
  if (q !== cd.length) structure();
  return recs;
}

/** Steps 3–5 for one record. */
function checkRecord(r: Rec, L: ZipReadLimits): void {
  if (r.flags & ENCRYPTION_FLAGS || r.method === 99) invalid('encrypted', { path: r.shown });
  if (r.method !== 0 && r.method !== 8) invalid('method', { path: r.shown });
  if (r.method === 0 && r.csize !== r.size) invalid('size-mismatch', { path: r.shown });
  if (r.bad) invalid('name-encoding', { path: r.shown });
  const rule = nameProblemWith(r.name, L);
  if (rule) invalid(rule, { path: r.name });
  const slash = r.name.endsWith('/');
  const mode = r.ext >>> 16;
  const type = mode & S_IF.mask;
  if ((r.host === HOST_UNIX || r.host === HOST_OSX) && type !== 0) {
    r.unixMode = true;
    if (type === S_IF.reg) r.kind = 'file';
    else if (type === S_IF.dir) r.kind = 'dir';
    else if (type === S_IF.lnk) r.kind = 'link';
    else if (type === S_IF.chr || type === S_IF.blk || type === S_IF.fifo || type === S_IF.sock) invalid('special-file', { path: r.name });
    else invalid('entry-type', { path: r.name });
    if ((r.kind === 'dir') !== slash) invalid('entry-type', { path: r.name });
    r.executable = r.kind === 'file' && (mode & 0o111) !== 0;
  } else {
    r.unixMode = false;
    r.kind = slash ? 'dir' : 'file';
    if (r.ext & 0x10 && !slash) invalid('entry-type', { path: r.name });
    r.executable = false;
  }
  if (r.kind === 'dir' && r.size !== 0) invalid('size-mismatch', { path: r.name });
  if (r.kind === 'link' && r.size > L.linkTargetBytes) invalid('link', { path: r.name, reason: `its target is longer than ${L.linkTargetBytes} bytes` });
}

/** Step 6: duplicates, type conflicts, the paths to create, Unicode twins and case collisions. */
function checkPaths(recs: Rec[], L: ZipReadLimits, warnings: ZipWarning[]): void {
  /** Children of each node by segment. */
  const kids: (Map<string, number> | undefined)[] = [undefined];
  const parent: number[] = [-1];
  const seg: string[] = [''];
  /** 0 implied folder, 1 folder, 2 file, 3 link */
  const kindOf: number[] = [1];
  const recOf: number[] = [-1];
  /** A record below the node (for a type conflict's second path), or -1. */
  const below: number[] = [-1];
  const code = { dir: 1, file: 2, link: 3 } as const;
  for (const r of recs) {
    const key = r.kind === 'dir' ? r.name.slice(0, -1) : r.name;
    const segs = key.split('/');
    let node = 0;
    for (let j = 0; j < segs.length; j++) {
      let m = kids[node];
      if (m === undefined) {
        m = new Map();
        kids[node] = m;
      }
      let id = m.get(segs[j]);
      if (id === undefined) {
        id = parent.length;
        if (id > L.pathsToCreate) throw refusal('zip-too-large', 'entries', { limit: L.pathsToCreate });
        m.set(segs[j], id);
        kids.push(undefined);
        parent.push(node);
        seg.push(segs[j]);
        kindOf.push(0);
        recOf.push(-1);
        below.push(-1);
      }
      const last = j === segs.length - 1;
      if (!last) {
        if (kindOf[id] === 2 || kindOf[id] === 3) invalid('type-conflict', { path: r.name, path2: recs[recOf[id]].name });
        if (below[id] === -1) below[id] = r.i;
      } else {
        if (kindOf[id] !== 0) {
          const other = recs[recOf[id]];
          if (other.kind === r.kind) invalid('duplicate', { path: r.name });
          invalid('type-conflict', { path: r.name, path2: other.name });
        }
        if (r.kind !== 'dir' && below[id] !== -1) invalid('type-conflict', { path: r.name, path2: recs[below[id]].name });
        kindOf[id] = code[r.kind];
        recOf[id] = r.i;
      }
      node = id;
    }
  }
  const pathOf = (id: number): string => {
    const parts: string[] = [];
    for (let n = id; n > 0; n = parent[n]) parts.push(seg[n]);
    return parts.reverse().join('/');
  };
  // the same walk over NFC segments (twins refused) and NFC + lower-case segments (collisions warned)
  const nfcKids: (Map<string, number> | undefined)[] = [undefined];
  const nfcOwner: number[] = [0];
  const nfcOf: number[] = [0];
  const foldKids: (Map<string, number> | undefined)[] = [undefined];
  const foldOwner: number[] = [0];
  const foldOf: number[] = [0];
  const collided: boolean[] = [false];
  const kid = (all: (Map<string, number> | undefined)[], at: number): Map<string, number> => {
    let m = all[at];
    if (m === undefined) {
      m = new Map();
      all[at] = m;
    }
    return m;
  };
  for (let id = 1; id < parent.length; id++) {
    const { nfc, fold } = collisionKeys(seg[id]);
    const nm = kid(nfcKids, nfcOf[parent[id]]);
    let nid = nm.get(nfc);
    if (nid === undefined) {
      nid = nfcOwner.length;
      nm.set(nfc, nid);
      nfcOwner.push(id);
      nfcKids.push(undefined);
    } else invalid('unicode-duplicate', { path: pathOf(id), path2: pathOf(nfcOwner[nid]) });
    nfcOf[id] = nid;
    const fm = kid(foldKids, foldOf[parent[id]]);
    let fid = fm.get(fold);
    collided[id] = collided[parent[id]];
    if (fid === undefined) {
      fid = foldOwner.length;
      fm.set(fold, fid);
      foldOwner.push(id);
      foldKids.push(undefined);
    } else if (!collided[id]) {
      warnings.push({ rule: 'case-collision', path: clip(pathOf(id)), path2: clip(pathOf(foldOwner[fid])) });
      collided[id] = true;
    }
    foldOf[id] = fid;
  }
  for (let id = 1; id < parent.length; id++) {
    const why = windowsNameProblem(seg[id]);
    if (why) warnings.push({ rule: 'windows-name', path: clip(pathOf(id)), why });
  }
}

/** Matches a data descriptor at the start of `d` with the record; its length, or -1. */
function descriptorLength(d: Buffer, r: Rec, wide: boolean): number {
  const w = wide ? 8 : 4;
  const starts = d.length >= 4 && d.readUInt32LE(0) === SIG.descriptor ? [4, 0] : [0];
  for (const s of starts) {
    const need = s + 4 + 2 * w;
    if (d.length < need) continue;
    const crc = d.readUInt32LE(s);
    const cs = wide ? Number(d.readBigUInt64LE(s + 4)) : d.readUInt32LE(s + 4);
    const sz = wide ? Number(d.readBigUInt64LE(s + 4 + w)) : d.readUInt32LE(s + 4 + w);
    if (crc === r.crc && cs === r.csize && sz === r.size) return need;
  }
  return -1;
}

/** Step 8 for one record (in offset order). */
function* localHeader(r: Rec, cdOffset: number, L: ZipReadLimits, stats: ReadStats): Gen<void> {
  if (r.offset + LOCAL_HEADER_BYTES > cdOffset) structure();
  // the header, the name and (usually) the extra field in one request
  const guess = Math.min(LOCAL_HEADER_BYTES + r.raw.length + 64, cdOffset - r.offset);
  const h = yield { pos: r.offset, len: guess };
  if (h.length < LOCAL_HEADER_BYTES || h.readUInt32LE(0) !== SIG.local) structure();
  const lflags = h.readUInt16LE(6);
  const lmethod = h.readUInt16LE(8);
  const lcrc = h.readUInt32LE(14);
  let lcsize = h.readUInt32LE(18);
  let lsize = h.readUInt32LE(22);
  const lnl = h.readUInt16LE(26);
  const lxl = h.readUInt16LE(28);
  if (lxl > L.extraBytes) structure();
  if (lnl !== r.raw.length) invalid('header-mismatch', { path: r.name });
  const nx = LOCAL_HEADER_BYTES + lnl + lxl <= h.length ? h.subarray(LOCAL_HEADER_BYTES, LOCAL_HEADER_BYTES + lnl + lxl) : yield { pos: r.offset + LOCAL_HEADER_BYTES, len: lnl + lxl };
  if (nx.length < lnl + lxl) structure();
  if (!nx.subarray(0, lnl).equals(r.raw)) invalid('header-mismatch', { path: r.name });
  if (lmethod !== r.method || (lflags ^ r.flags) & COMPARED_FLAGS) invalid('header-mismatch', { path: r.name });
  const z = findExtra(nx.subarray(lnl), 0x0001);
  if (lsize === MAX32 || lcsize === MAX32) {
    if (!z) structure();
    let at = 0;
    const take8 = (): number => {
      if (at + 8 > z.length) structure();
      const v = u64(z, at);
      at += 8;
      return v;
    };
    if (lsize === MAX32) lsize = take8();
    if (lcsize === MAX32) lcsize = take8();
  }
  if (!(r.flags & FLAG.descriptor)) {
    if (lcrc !== r.crc || lcsize !== r.csize || lsize !== r.size) invalid('header-mismatch', { path: r.name });
  } else if ((lcrc !== 0 && lcrc !== r.crc) || (lcsize !== 0 && lcsize !== r.csize) || (lsize !== 0 && lsize !== r.size)) {
    invalid('header-mismatch', { path: r.name });
  }
  r.dataStart = r.offset + LOCAL_HEADER_BYTES + lnl + lxl;
  let end = r.dataStart + r.csize;
  if (end > cdOffset) invalid('overlap', { path: r.name });
  if (r.flags & FLAG.descriptor) {
    const room = Math.min(24, cdOffset - end);
    const d = room > 0 ? yield { pos: end, len: room } : EMPTY;
    const len = descriptorLength(d, r, z !== null);
    if (len < 0) invalid('header-mismatch', { path: r.name });
    end += len;
  }
  r.end = end;
  stats.localHeadersRead++;
}

/** A link target (≤ a few KiB) inflated in memory and checked like `read`. */
function smallContent(raw: Buffer, r: Rec, stats: ReadStats): Buffer {
  stats.entriesRead++;
  let out: Buffer;
  if (r.method === 0) out = Buffer.from(raw);
  else {
    let res: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      res = zlib.inflateRawSync(raw, { info: true, maxOutputLength: r.size + 1 } as zlib.ZlibOptions & { info: true }) as unknown as typeof res;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        stats.bytesInflated += r.size + 1;
        stats.maxOverrun = Math.max(stats.maxOverrun, 1);
        invalid('size-mismatch', { path: r.name });
      }
      invalid(code === 'Z_BUF_ERROR' ? 'truncated' : 'crc', { path: r.name });
    }
    out = res.buffer;
    if (res.engine.bytesWritten !== raw.length) invalid('size-mismatch', { path: r.name });
  }
  stats.bytesInflated += Math.min(out.length, r.size + 1);
  if (out.length > r.size) stats.maxOverrun = Math.max(stats.maxOverrun, 1);
  if (out.length !== r.size) invalid('size-mismatch', { path: r.name });
  if (crc32(out) !== r.crc) invalid('crc', { path: r.name });
  return out;
}

/** The archive's one top folder (`p/`) when every entry outside a top-level `__MACOSX/` lies in it, else ''. */
function topFolder(recs: Rec[]): string {
  let top: string | null = null;
  for (const r of recs) {
    if (r.name === '__MACOSX/' || r.name.startsWith('__MACOSX/')) continue;
    const i = r.name.indexOf('/');
    if (i === -1) return '';
    const s = r.name.slice(0, i);
    if (top === null) top = s;
    else if (top !== s) return '';
  }
  return top === null ? '' : `${top}/`;
}

/** Steps 1–11 (see the module header). */
function* analyze(size: number, L: ZipReadLimits, stats: ReadStats): Gen<Analysis> {
  const { cdOffset, cdSize, total } = yield* endRecords(size, L);
  const cd = cdSize > 0 ? yield { pos: cdOffset, len: cdSize } : EMPTY;
  if (cd.length !== cdSize) structure();
  const recs = parseCentral(cd, total, L, stats);
  for (const r of recs) checkRecord(r, L);
  const warnings: ZipWarning[] = [];
  checkPaths(recs, L, warnings);
  let declared = 0;
  for (const r of recs) {
    declared += r.size;
    if (declared > L.uncompressedBytes) throw refusal('zip-too-large', 'uncompressed-bytes', { limit: L.uncompressedBytes });
  }
  const order = recs.slice().sort((a, b) => a.offset - b.offset || a.i - b.i);
  for (const r of order) yield* localHeader(r, cdOffset, L, stats);
  if (order.length > 0 && order[0].offset !== 0) structure(); // prepended data or a self-extracting stub
  for (let k = 1; k < order.length; k++) {
    if (order[k].offset < order[k - 1].end) invalid('overlap', { path: order[k].name, path2: order[k - 1].name });
  }

  const linkRecs = recs.filter((r) => r.kind === 'link');
  if (linkRecs.length > MAX_TREE_LINKS) invalid('links', { reason: `the .zip has more than ${MAX_TREE_LINKS} symbolic links`, count: linkRecs.length, limit: MAX_TREE_LINKS });
  const links: TreeLink[] = [];
  for (const r of linkRecs) {
    if (r.method === 8 && r.csize > 2 * L.linkTargetBytes + 64) invalid('size-mismatch', { path: r.name });
    const raw = r.csize > 0 ? yield { pos: r.dataStart, len: r.csize } : EMPTY;
    if (raw.length !== r.csize) invalid('truncated', { path: r.name });
    const target = smallContent(raw, r, stats);
    if (r.name.split('/').includes('.git')) invalid('link', { path: r.name, target: bytesToText(target.toString('latin1')), reason: 'a symbolic link inside .git' });
    links.push({ path: byteString(r.name), target: target.toString('latin1') });
  }
  if (links.length > 0) {
    const check = checkTreeLinks(links, { prefix: byteString(topFolder(recs)) });
    if (check.refused) invalid('links', { reason: check.refused });
    if (check.problems.length > 0) {
      const p = check.problems[0];
      invalid('link', { path: bytesToText(p.path), target: bytesToText(p.target), reason: p.reason, count: check.problems.length });
    }
  }
  const codepage = recs.filter((r) => r.codepage).length;
  if (codepage > 0) warnings.push({ rule: 'name-codepage', count: codepage });

  const entries = recs.map(
    (r): ZipEntry =>
      Object.freeze({
        name: r.name,
        raw: r.raw,
        kind: r.kind,
        executable: r.executable,
        unixMode: r.unixMode,
        method: r.method as 0 | 8,
        crc32: r.crc,
        compressedSize: r.csize,
        size: r.size,
        offset: r.offset,
      }),
  );
  return { recs, entries, warnings };
}

function limitsOf(limits: Partial<ZipReadLimits> | undefined): ZipReadLimits {
  const L: ZipReadLimits = { ...DEFAULTS };
  if (limits) for (const [k, v] of Object.entries(limits)) if (typeof v === 'number') (L as unknown as Record<string, number>)[k] = v;
  return L;
}

/**
 * Steps 1–11 over bytes in memory (tests and CPU budgets; `openZip` reads the file instead). Throws the
 * `ZipRefusal`; returns the entries and the reader's warnings.
 */
export function inspectZipBytes(bytes: Buffer, limits?: Partial<ZipReadLimits>, stats: ReadStats = newStats()): { entries: ZipEntry[]; warnings: ZipWarning[] } {
  const g = analyze(bytes.length, limitsOf(limits), stats);
  let r = g.next(EMPTY);
  while (!r.done) {
    const { pos, len } = r.value;
    const b = bytes.subarray(pos, pos + len);
    stats.bytesRead += b.length;
    r = g.next(b);
  }
  return { entries: r.value.entries, warnings: r.value.warnings };
}

async function readAt(fh: fsp.FileHandle, pos: number, len: number, stats: ReadStats): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, pos + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  stats.bytesRead += got;
  return buf.subarray(0, got);
}

async function driveFile<T>(g: Gen<T>, fh: fsp.FileHandle, stats: ReadStats): Promise<T> {
  let win: { pos: number; buf: Buffer } | null = null;
  let r = g.next(EMPTY);
  while (!r.done) {
    const { pos, len } = r.value;
    let out: Buffer;
    if (win && pos >= win.pos && pos + len <= win.pos + win.buf.length) out = win.buf.subarray(pos - win.pos, pos - win.pos + len);
    else if (len >= WINDOW) out = await readAt(fh, pos, len, stats);
    else {
      win = { pos, buf: await readAt(fh, pos, WINDOW, stats) };
      out = win.buf.subarray(0, Math.min(len, win.buf.length));
    }
    r = g.next(out);
  }
  return r.value;
}

function abortError(): Error {
  const e = new Error('the read was aborted');
  e.name = 'AbortError';
  (e as NodeJS.ErrnoException).code = 'ABORT_ERR';
  return e;
}

function failed(err: Error): Readable {
  const s = new Readable({ read() {} });
  s.destroy(err);
  return s;
}

/** `read(e)`: the entry's bytes, inflated and checked (see the module header). */
function entryStream(fh: fsp.FileHandle, r: Rec, stats: ReadStats, signal?: AbortSignal): Readable {
  stats.entriesRead++;
  const bad = (rule: ZipRule) => refusal('zip-invalid', rule, { path: r.name });
  let pos = r.dataStart;
  let left = r.csize;
  const src = new Readable({
    highWaterMark: CHUNK,
    read() {
      if (left === 0) {
        this.push(null);
        return;
      }
      const want = Math.min(left, CHUNK);
      const buf = Buffer.allocUnsafe(want);
      fh.read(buf, 0, want, pos).then(
        ({ bytesRead }) => {
          if (this.destroyed) return;
          if (bytesRead === 0) {
            this.destroy(bad('truncated'));
            return;
          }
          pos += bytesRead;
          left -= bytesRead;
          stats.bytesRead += bytesRead;
          this.push(buf.subarray(0, bytesRead));
        },
        (err: Error) => this.destroy(err),
      );
    },
  });
  const inflate = r.method === 8 ? zlib.createInflateRaw({ chunkSize: Math.min(Math.max(r.size + 1, 64), CHUNK) }) : null;
  let seen = 0;
  let crc = 0;
  const check = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (seen + chunk.length > r.size) {
        const counted = r.size + 1 - seen;
        seen += counted;
        stats.bytesInflated += counted;
        stats.maxOverrun = Math.max(stats.maxOverrun, seen - r.size);
        cb(bad('size-mismatch'));
        return;
      }
      seen += chunk.length;
      stats.bytesInflated += chunk.length;
      crc = crc32(chunk, crc);
      cb(null, chunk);
    },
    flush(cb) {
      if (seen !== r.size) cb(bad('size-mismatch'));
      else if (inflate && inflate.bytesWritten !== r.csize) cb(bad('size-mismatch'));
      else if (crc !== r.crc) cb(bad('crc'));
      else cb();
    },
  });
  src.on('error', (err) => check.destroy(err));
  if (inflate) {
    inflate.on('error', (err: NodeJS.ErrnoException) => check.destroy(bad(err.code === 'Z_BUF_ERROR' ? 'truncated' : 'crc')));
    src.pipe(inflate).pipe(check);
  } else src.pipe(check);
  check.on('close', () => {
    src.destroy();
    inflate?.destroy();
  });
  if (signal) {
    if (signal.aborted) check.destroy(abortError());
    else {
      const onAbort = () => check.destroy(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
      check.on('close', () => signal.removeEventListener('abort', onAbort));
    }
  }
  return check;
}

const statsOf = new WeakMap<OpenedZip, ReadStats>();

/** The counters of an archive `openZip` opened. */
export function readStats(z: OpenedZip): ReadStats | undefined {
  return statsOf.get(z);
}

export const openZip: OpenZip = async (file, limits) => {
  const L = limitsOf(limits);
  const stats = newStats();
  const fh = await fsp.open(file, 'r');
  let a: Analysis;
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error('zip reader: not a regular file');
    a = await driveFile(analyze(st.size, L, stats), fh, stats);
  } catch (err) {
    await fh.close().catch(() => undefined);
    throw err;
  }
  const byOffset = new Map<number, Rec>(a.recs.map((r) => [r.offset, r]));
  let closed = false;
  const recOf = (e: ZipEntry): Rec | Error => {
    if (closed) return new Error('zip reader: the archive is closed');
    return byOffset.get(e.offset) ?? new Error('zip reader: not an entry of this archive');
  };
  const opened: OpenedZip = {
    entries: Object.freeze(a.entries),
    warnings: a.warnings,
    read(e, o) {
      const r = recOf(e);
      return r instanceof Error ? failed(r) : entryStream(fh, r, stats, o?.signal);
    },
    async readBuffer(e, max) {
      const r = recOf(e);
      if (r instanceof Error) throw r;
      if (r.size > max) throw refusal('zip-too-large', 'uncompressed-bytes', { path: r.name, count: r.size, limit: max });
      const parts: Buffer[] = [];
      for await (const c of entryStream(fh, r, stats)) parts.push(c as Buffer);
      return Buffer.concat(parts);
    },
    async close() {
      if (closed) return;
      closed = true;
      await fh.close();
    },
  };
  statsOf.set(opened, stats);
  return opened;
};
