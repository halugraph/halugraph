/**
 * *(M7, zip; spec §13.15 Reading, §13.11 Project archives)* The `.zip` fixture catalogue, built at runtime (never
 * committed): `buildZip(entries, opts)` writes raw archives in which every field of the local header, the central
 * record, the data descriptor and the end records can be overridden — the made-by host, offsets, flags, sizes,
 * prepended / appended bytes, the comment, the zip64 records — and `ZIP_FIXTURES` lists the hostile and the
 * tolerated archives with what the reader (or, for `stage: 'layout'`, the import's layout) must answer.
 *
 * Exported for the import's tests (`src/cloud/workspace/zipImport.test.ts`: every fixture through `createFromZip`)
 * and the integration / e2e tests. Each fixture is a project (`.hlg` at the top, `FIXTURE_HLG`) apart from its one
 * defect, so a pipeline that runs the layout first still reaches the defect. Fixtures that need lowered reader
 * limits say so (`limits`); a caller that cannot pass them skips those fixtures. Test-only.
 */
import zlib from 'node:zlib';
import type { ZipRefusalInfo, ZipWarning } from '../../shared/zipRules';
import { crc32 } from './crc32';
import {
  S_IF,
  centralRecord,
  endRecord,
  localHeader,
  zip64EndRecord,
  zip64Locator,
  type CentralFields,
  type End64Fields,
  type EndFields,
  type LocalFields,
} from './format';
import type { ZipReadLimits } from './types';

const EMPTY = Buffer.alloc(0);
/** A minimal `.hlg` that `parseHlgYaml` reads without a diagnostic. */
export const FIXTURE_HLG = 'halugraph: 0.1.0\nname: fixture\ndescription: a test fixture\nmain: main\n';

/** Made-by values: Unix (3) / MS-DOS (0) / NTFS (10), version 2.0. */
export const HOST_UNIX = (3 << 8) | 20;
export const HOST_DOS = 20;
export const HOST_NTFS = (10 << 8) | 20;

export interface RawEntry {
  /** The stored name (a string is written as UTF-8). */
  name: string | Uint8Array;
  /** The content (before compression); default empty. */
  data?: Uint8Array;
  /** Default: 8 when `data` is not empty, else 0. */
  method?: number;
  /** The bytes after the local header; default: `data` deflated (method 8) or as is. */
  raw?: Uint8Array;
  /** Default: bit 11 when the name has a byte over 0x7f (unless `utf8: false`), bit 3 with `descriptor`. */
  flags?: number;
  utf8?: boolean;
  /** Default: 0x0314 (Unix 2.0). */
  versionMadeBy?: number;
  /** A Unix mode (type and permission bits): external attributes `mode << 16` (+ 0x10 for a folder). */
  mode?: number;
  /** The external attributes; default from `mode`, else by name: 0o040755 + 0x10 / 0o100644. */
  externalAttr?: number;
  /** The CRC and sizes written into both headers (defaults: the true ones). */
  crc?: number;
  size?: number;
  csize?: number;
  /** A data descriptor after the data (bit 3 set; the local header's CRC and sizes are then 0). */
  descriptor?: boolean | { signature?: boolean; crc?: number; csize?: number; size?: number; zip64?: boolean };
  /** Field overrides of the local header (`name` too). */
  local?: Partial<LocalFields>;
  /** Field overrides of the central record (`offset` too). */
  central?: Partial<CentralFields>;
  localExtra?: Uint8Array;
  centralExtra?: Uint8Array;
  comment?: Uint8Array;
}

export interface BuildOptions {
  /** Bytes before the first local header; offsets are not adjusted. */
  prepend?: Uint8Array;
  /** Bytes before the first local header with offsets adjusted (a self-extracting archive). */
  stub?: Uint8Array;
  /** Bytes between the last entry and the central directory (a gap: allowed). */
  beforeCd?: Uint8Array;
  /** Bytes between the central directory and the end records (refused). */
  afterCd?: Uint8Array;
  /** The archive comment. */
  comment?: Uint8Array;
  /** Bytes after the end record and its comment. */
  append?: Uint8Array;
  /** End-record overrides. */
  end?: Partial<EndFields>;
  /** Write the zip64 end record and its locator (with overrides). */
  zip64?: boolean | (Partial<End64Fields> & { locatorDisk?: number; disks?: number; locatorOffset?: number });
}

function bytes(v: string | Uint8Array): Buffer {
  return typeof v === 'string' ? Buffer.from(v, 'utf8') : Buffer.from(v);
}

/** A zip64 extended-information extra field (0x0001) holding the given 64-bit values in order. */
export function zip64Extra(values: number[]): Buffer {
  const b = Buffer.alloc(4 + 8 * values.length);
  b.writeUInt16LE(0x0001, 0);
  b.writeUInt16LE(8 * values.length, 2);
  values.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), 4 + 8 * i));
  return b;
}

/** An extra field of `id` with `len` bytes of data. */
export function extraField(id: number, len: number, fill = 0): Buffer {
  const b = Buffer.alloc(4 + len, fill);
  b.writeUInt16LE(id, 0);
  b.writeUInt16LE(len, 2);
  return b;
}

/** Writes an archive from raw entries (see `RawEntry`, `BuildOptions`). */
export function buildZip(entries: readonly RawEntry[], o: BuildOptions = {}): Buffer {
  const parts: Buffer[] = [];
  let pos = 0;
  const push = (b: Uint8Array) => {
    parts.push(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
    pos += b.byteLength;
  };
  if (o.prepend) push(o.prepend);
  // offsets count from the start of the archive proper: a prepended block is not counted (offsets wrong), a stub is
  const shift = o.prepend ? o.prepend.length : 0;
  if (o.stub) push(o.stub);
  const cds: Buffer[] = [];
  for (const e of entries) {
    const name = bytes(e.name);
    const data = e.data ? Buffer.from(e.data) : EMPTY;
    const method = e.method ?? (data.length ? 8 : 0);
    const raw = e.raw ? Buffer.from(e.raw) : method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = e.crc ?? crc32(data);
    const size = e.size ?? data.length;
    const csize = e.csize ?? raw.length;
    const desc = e.descriptor === true ? {} : e.descriptor || null;
    const nonAscii = name.some((b) => b > 0x7f);
    const flags = e.flags ?? ((desc ? 0x8 : 0) | (nonAscii && e.utf8 !== false ? 0x800 : 0));
    const isDir = name.length > 0 && name[name.length - 1] === 0x2f;
    const externalAttr =
      e.externalAttr ?? (e.mode !== undefined ? ((e.mode << 16) | ((e.mode & S_IF.mask) === S_IF.dir ? 0x10 : 0)) >>> 0 : isDir ? (((S_IF.dir | 0o755) << 16) | 0x10) >>> 0 : ((S_IF.reg | 0o644) << 16) >>> 0);
    const offset = pos - shift;
    const localExtra = e.localExtra ? Buffer.from(e.localExtra) : EMPTY;
    push(
      localHeader({
        versionNeeded: 20,
        flags,
        method,
        time: 0x6000,
        date: 0x5b43,
        crc: desc ? 0 : crc,
        csize: desc ? 0 : csize,
        size: desc ? 0 : size,
        name,
        extra: localExtra,
        ...e.local,
      }),
    );
    push(raw);
    if (desc) {
      const z = desc.zip64 === true;
      const d = Buffer.alloc((desc.signature === false ? 0 : 4) + 4 + (z ? 16 : 8));
      let at = 0;
      if (desc.signature !== false) {
        d.writeUInt32LE(0x08074b50, 0);
        at = 4;
      }
      d.writeUInt32LE((desc.crc ?? crc) >>> 0, at);
      if (z) {
        d.writeBigUInt64LE(BigInt(desc.csize ?? csize), at + 4);
        d.writeBigUInt64LE(BigInt(desc.size ?? size), at + 12);
      } else {
        d.writeUInt32LE(desc.csize ?? csize, at + 4);
        d.writeUInt32LE(desc.size ?? size, at + 8);
      }
      push(d);
    }
    cds.push(
      centralRecord({
        versionMadeBy: e.versionMadeBy ?? HOST_UNIX,
        versionNeeded: 20,
        flags,
        method,
        time: 0x6000,
        date: 0x5b43,
        crc,
        csize,
        size,
        name,
        extra: e.centralExtra ? Buffer.from(e.centralExtra) : EMPTY,
        comment: e.comment ? Buffer.from(e.comment) : EMPTY,
        diskStart: 0,
        internalAttr: 0,
        externalAttr,
        offset,
        ...e.central,
      }),
    );
  }
  if (o.beforeCd) push(o.beforeCd);
  const cdOffset = pos - shift;
  for (const c of cds) push(c);
  const cdSize = pos - shift - cdOffset;
  if (o.afterCd) push(o.afterCd);
  const n = entries.length;
  if (o.zip64) {
    const z = o.zip64 === true ? {} : o.zip64;
    const at = pos - shift;
    push(zip64EndRecord({ entries: n, cdSize, cdOffset, ...z }));
    push(zip64Locator(z.locatorOffset ?? at, { disk: z.locatorDisk, disks: z.disks }));
  }
  push(endRecord({ disk: 0, cdDisk: 0, entriesOnDisk: n, entries: n, cdSize, cdOffset, comment: o.comment ? Buffer.from(o.comment) : EMPTY, ...o.end }));
  if (o.append) push(o.append);
  return Buffer.concat(parts);
}

/** `.hlg` at the top, then `entries`: a project with one defect. */
export function project(entries: readonly RawEntry[], o?: BuildOptions): Buffer {
  return buildZip([{ name: '.hlg', data: Buffer.from(FIXTURE_HLG) }, ...entries], o);
}

/**
 * Fifield-style overlap: `n` stored entries whose local headers lie one after another, each entry's data running to
 * the end of one shared kernel — so every later header sits inside every earlier entry's data. Every entry is honest
 * on its own (sizes, CRCs, names); only the overlap is wrong.
 */
export function overlapBomb(n: number, kernelBytes = 1024): Buffer {
  const names = Array.from({ length: n }, (_, i) => Buffer.from(`f${String(i).padStart(4, '0')}`));
  const headerLen = (i: number) => 30 + names[i].length;
  const offsets: number[] = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    offsets.push(at);
    at += headerLen(i);
  }
  const kernelAt = at;
  const total = kernelAt + kernelBytes;
  const file = Buffer.alloc(total, 0x41);
  // each header's data runs from just after it to the end of the kernel
  const sizes = offsets.map((off, i) => total - (off + headerLen(i)));
  // CRCs need the final bytes: write the headers back to front (each covers only the later ones)
  const crcs: number[] = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    const dataStart = offsets[i] + headerLen(i);
    // entry i's data holds the headers j > i (written already: back to front) and the kernel
    crcs[i] = crc32(file.subarray(dataStart, total));
    localHeader({ versionNeeded: 20, flags: 0, method: 0, time: 0, date: 0x21, crc: crcs[i], csize: sizes[i], size: sizes[i], name: names[i], extra: EMPTY }).copy(file, offsets[i]);
  }
  const cds = names.map((name, i) =>
    centralRecord({
      versionMadeBy: HOST_UNIX,
      versionNeeded: 20,
      flags: 0,
      method: 0,
      time: 0,
      date: 0x21,
      crc: crcs[i],
      csize: sizes[i],
      size: sizes[i],
      name,
      extra: EMPTY,
      comment: EMPTY,
      diskStart: 0,
      internalAttr: 0,
      externalAttr: ((S_IF.reg | 0o644) << 16) >>> 0,
      offset: offsets[i],
    }),
  );
  const cd = Buffer.concat(cds);
  return Buffer.concat([file, cd, endRecord({ disk: 0, cdDisk: 0, entriesOnDisk: n, entries: n, cdSize: cd.length, cdOffset: total, comment: EMPTY })]);
}

export type FixtureStage = 'open' | 'read' | 'layout';

export interface ExpectedEntry {
  name: string;
  kind?: 'file' | 'dir' | 'link';
  executable?: boolean;
  unixMode?: boolean;
}

export interface ZipFixture {
  id: string;
  /** What the fixture shows (the catalogue's row). */
  what: string;
  build(): Buffer;
  /** Lowered reader limits the fixture needs (`openZip(file, limits)`). */
  limits?: Partial<ZipReadLimits>;
  /**
   * Where the answer comes from: `open` — `openZip` refuses (or accepts, with `expect: null`); `read` — `openZip`
   * accepts and inflating `entry` refuses; `layout` — the reader accepts, the import's layout refuses (WP-2).
   */
  stage: FixtureStage;
  /** The refusal (fields to match), or null: accepted. */
  expect: (Pick<ZipRefusalInfo, 'code' | 'rule'> & Partial<ZipRefusalInfo>) | null;
  /** `read`: the entry whose content is refused. */
  entry?: string;
  /** Accepted: entries that must be there (fields to match). */
  entries?: ExpectedEntry[];
  /** Accepted: the reader's warnings (fields to match, in order). */
  warnings?: Partial<ZipWarning>[];
}

const memo = new Map<string, Buffer>();
function once(id: string, make: () => Buffer): () => Buffer {
  return () => {
    let b = memo.get(id);
    if (!b) {
      b = make();
      memo.set(id, b);
    }
    return b;
  };
}

const MiB = 1024 * 1024;
const txt = (s: string) => Buffer.from(s);
const LINK = S_IF.lnk | 0o777;

function refuse(code: ZipRefusalInfo['code'], rule: ZipRefusalInfo['rule'], more: Partial<ZipRefusalInfo> = {}): ZipFixture['expect'] {
  return { code, rule, ...more };
}

function nameFixture(id: string, name: string | Buffer, rule: ZipRefusalInfo['rule'], path: string, versionMadeBy = HOST_UNIX): ZipFixture {
  return { id, what: `the name ${JSON.stringify(typeof name === 'string' ? name : name.toString('latin1'))}`, stage: 'open', build: () => project([{ name, data: txt('x'), versionMadeBy }]), expect: refuse('zip-invalid', rule, { path }) };
}

/** A small valid archive (two entries), for the end-record tricks. */
function small(o: BuildOptions = {}): Buffer {
  return project([{ name: 'a.txt', data: txt('hello\n') }], o);
}

export const ZIP_FIXTURES: readonly ZipFixture[] = [
  // --- valid baselines
  {
    id: 'valid-project',
    what: 'a small valid project',
    stage: 'open',
    build: () => project([{ name: 'graphs/', mode: S_IF.dir | 0o755 }, { name: 'graphs/main.yaml', data: txt('nodes: []\n'), mode: S_IF.reg | 0o644 }, { name: 'tools/cmd/run', data: txt('#!/bin/sh\n'), mode: S_IF.reg | 0o755 }]),
    expect: null,
    entries: [
      { name: '.hlg', kind: 'file', executable: false, unixMode: true },
      { name: 'graphs/', kind: 'dir', unixMode: true },
      { name: 'graphs/main.yaml', kind: 'file', executable: false },
      { name: 'tools/cmd/run', kind: 'file', executable: true, unixMode: true },
    ],
    warnings: [],
  },
  { id: 'empty-archive', what: 'no entries at all (the layout refuses: no .hlg)', stage: 'layout', build: () => buildZip([]), expect: refuse('not-a-project', 'no-hlg'), entries: [] },
  { id: 'not-a-zip', what: 'a PNG renamed .zip', stage: 'open', build: () => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(200, 7)]), expect: refuse('zip-invalid', 'not-a-zip') },
  { id: 'empty-file', what: 'an empty file', stage: 'open', build: () => EMPTY, expect: refuse('zip-invalid', 'not-a-zip') },

  // --- bombs and sizes
  { id: 'bomb-declared', what: 'one entry declares 2 GiB', stage: 'open', build: () => project([{ name: 'big.bin', data: Buffer.alloc(1024), size: 2 ** 31 }]), expect: refuse('zip-too-large', 'uncompressed-bytes') },
  {
    id: 'bomb-lying',
    what: 'declares 1 KiB, inflates to 64 MiB of zeros',
    stage: 'read',
    entry: 'lie.bin',
    build: once('bomb-lying', () => project([{ name: 'lie.bin', method: 8, raw: zlib.deflateRawSync(Buffer.alloc(64 * MiB)), size: 1024, crc: crc32(Buffer.alloc(1024)) }])),
    expect: refuse('zip-invalid', 'size-mismatch', { path: 'lie.bin' }),
  },
  { id: 'bomb-overlap', what: 'Fifield: 1 000 central records over overlapping local headers sharing one kernel', stage: 'open', build: once('bomb-overlap', () => overlapBomb(1000)), expect: refuse('zip-invalid', 'overlap') },
  { id: 'zeros-legit', what: '8 MiB of zeros, honest sizes', stage: 'open', build: once('zeros', () => project([{ name: 'zeros.bin', data: Buffer.alloc(8 * MiB) }])), expect: null, entries: [{ name: 'zeros.bin', kind: 'file' }] },
  { id: 'zeros-capped', what: '8 MiB of zeros with uncompressedBytes lowered to 4 MiB', stage: 'open', limits: { uncompressedBytes: 4 * MiB }, build: once('zeros', () => project([{ name: 'zeros.bin', data: Buffer.alloc(8 * MiB) }])), expect: refuse('zip-too-large', 'uncompressed-bytes', { limit: 4 * MiB }) },
  { id: 'too-many', what: '101 entries, records lowered to 100', stage: 'open', limits: { records: 100 }, build: () => project(Array.from({ length: 100 }, (_, i) => ({ name: `f${i}.txt`, data: txt(`${i}`) }))), expect: refuse('zip-too-large', 'entries', { count: 101, limit: 100 }) },
  {
    id: 'implied-folders',
    what: '20 entries 63 folders deep with distinct parents, pathsToCreate 1 000',
    stage: 'open',
    limits: { pathsToCreate: 1000 },
    build: () => project(Array.from({ length: 20 }, (_, i) => ({ name: `${'abcdefghijklmnopqrst'[i]}/${'d/'.repeat(62)}f`, data: txt('x') }))),
    expect: refuse('zip-too-large', 'entries', { limit: 1000 }),
  },
  {
    id: 'cd-huge',
    what: 'records with 4 KiB extras, centralDirectoryBytes lowered to 16 KiB',
    stage: 'open',
    limits: { centralDirectoryBytes: 16 * 1024 },
    build: () => project(Array.from({ length: 10 }, (_, i) => ({ name: `f${i}`, data: txt('x'), centralExtra: extraField(0xcafe, 4092) }))),
    expect: refuse('zip-too-large', 'central-directory', { limit: 16 * 1024 }),
  },

  // --- traversal and name rules
  nameFixture('name-dotdot', '../x', 'name-dots', '../x'),
  nameFixture('name-dotdot-inner', 'a/../../x', 'name-dots', 'a/../../x'),
  nameFixture('name-dot', './a', 'name-dots', './a'),
  nameFixture('name-empty-segment', 'a//b', 'name-empty', 'a//b'),
  nameFixture('name-absolute', '/etc/passwd', 'name-absolute', '/etc/passwd'),
  nameFixture('name-drive', 'C:/x', 'name-absolute', 'C:/x'),
  nameFixture('name-drive-relative', 'c:x', 'name-absolute', 'c:x'),
  nameFixture('name-backslash-unix', 'a\\..\\x', 'name-backslash', 'a\\..\\x'),
  nameFixture('name-backslash-dos', '..\\x', 'name-dots', '../x', HOST_DOS),
  nameFixture('name-nul', 'a/\0b', 'name-control', 'a/\0b'),
  nameFixture('name-newline', 'a/\nb', 'name-control', 'a/\nb'),
  nameFixture('name-long-segment', `a/${'x'.repeat(256)}`, 'name-long', `a/${'x'.repeat(256)}`),
  nameFixture('name-many-segments', `${'s/'.repeat(64)}f`, 'name-long', `${'s/'.repeat(64)}f`),
  {
    id: 'powershell-shape',
    what: 'PowerShell 5.1 Compress-Archive: host 0, dir\\file.txt, dir\\sub\\',
    stage: 'open',
    build: () =>
      buildZip([
        { name: '.hlg', data: txt(FIXTURE_HLG), versionMadeBy: HOST_DOS, externalAttr: 0x20 },
        { name: 'dir\\file.txt', data: txt('hello'), versionMadeBy: HOST_DOS, externalAttr: 0x20 },
        { name: 'dir\\sub\\', versionMadeBy: HOST_DOS, externalAttr: 0x10 },
        { name: 'tools\\cmd\\run', data: txt('#!/bin/sh\n'), versionMadeBy: HOST_DOS, externalAttr: 0 },
      ]),
    expect: null,
    entries: [
      { name: 'dir/file.txt', kind: 'file', unixMode: false, executable: false },
      { name: 'dir/sub/', kind: 'dir', unixMode: false },
      { name: 'tools/cmd/run', kind: 'file', unixMode: false, executable: false },
    ],
  },
  nameFixture('git-alias-upper', '.GIT/config', 'name-git', '.GIT/config'),
  nameFixture('git-alias-short', 'git~1/x', 'name-git', 'git~1/x'),
  nameFixture('git-alias-dot', '.git./x', 'name-git', '.git./x'),
  nameFixture('git-alias-hfs', '.g\u200cit/x', 'name-git', '.g\u200cit/x'),
  { id: 'nested-git', what: 'sub/.git/config (the layout refuses it)', stage: 'layout', build: () => project([{ name: 'sub/.git/config', data: txt('[core]\n') }]), expect: refuse('zip-invalid', 'nested-git', { path: 'sub/.git/config' }), entries: [{ name: 'sub/.git/config', kind: 'file' }] },

  // --- links
  { id: 'link-outside', what: 'l → ../../outside', stage: 'open', build: () => project([{ name: 'l', mode: LINK, data: txt('../../outside'), method: 0 }]), expect: refuse('zip-invalid', 'link', { path: 'l', target: '../../outside' }) },
  { id: 'link-absolute', what: 'l → /etc/passwd', stage: 'open', build: () => project([{ name: 'l', mode: LINK, data: txt('/etc/passwd'), method: 0 }]), expect: refuse('zip-invalid', 'link', { path: 'l', target: '/etc/passwd' }) },
  { id: 'link-drive', what: 'l → C:\\x', stage: 'open', build: () => project([{ name: 'l', mode: LINK, data: txt('C:\\x'), method: 0 }]), expect: refuse('zip-invalid', 'link', { path: 'l' }) },
  { id: 'link-parent', what: 'l (a link) and l/x', stage: 'open', build: () => project([{ name: 'l', mode: LINK, data: txt('d'), method: 0 }, { name: 'd/', mode: S_IF.dir | 0o755 }, { name: 'l/x', data: txt('x') }]), expect: refuse('zip-invalid', 'type-conflict', { path: 'l/x', path2: 'l' }) },
  { id: 'link-chain', what: 'a → b, b → ../..', stage: 'open', build: () => project([{ name: 'a', mode: LINK, data: txt('b'), method: 0 }, { name: 'b', mode: LINK, data: txt('../..'), method: 0 }]), expect: refuse('zip-invalid', 'link') },
  { id: 'link-case', what: 'L and l, both links', stage: 'open', build: () => project([{ name: 'x', data: txt('x') }, { name: 'L', mode: LINK, data: txt('x'), method: 0 }, { name: 'l', mode: LINK, data: txt('x'), method: 0 }]), expect: refuse('zip-invalid', 'link') },
  { id: 'link-in-git', what: 'a link under .git/', stage: 'open', build: () => project([{ name: '.git/hooks/pre-commit', mode: LINK, data: txt('../../x'), method: 0 }, { name: 'x', data: txt('x') }]), expect: refuse('zip-invalid', 'link', { path: '.git/hooks/pre-commit' }) },
  {
    id: 'links-many',
    what: '20 001 links (more than checkTreeLinks takes)',
    stage: 'open',
    build: once('links-many', () => project([{ name: 't', data: txt('t') }, ...Array.from({ length: 20_001 }, (_, i): RawEntry => ({ name: `l/${i}`, mode: LINK, data: txt('../t'), method: 0 }))])),
    expect: refuse('zip-invalid', 'links'),
  },
  { id: 'link-deflated', what: 'a deflated link target (accepted)', stage: 'open', build: () => project([{ name: 't.txt', data: txt('t') }, { name: 'l', mode: LINK, data: txt('t.txt'), method: 8 }]), expect: null, entries: [{ name: 'l', kind: 'link', unixMode: true }] },

  // --- duplicates
  { id: 'dup-exact', what: 'a.txt twice', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('1') }, { name: 'a.txt', data: txt('2') }]), expect: refuse('zip-invalid', 'duplicate', { path: 'a.txt' }) },
  { id: 'dup-nfc', what: 'é.txt as NFC and NFD', stage: 'open', build: () => project([{ name: 'é.txt'.normalize('NFC'), data: txt('1') }, { name: 'é.txt'.normalize('NFD'), data: txt('2') }]), expect: refuse('zip-invalid', 'unicode-duplicate', { path: 'é.txt'.normalize('NFD'), path2: 'é.txt'.normalize('NFC') }) },
  { id: 'dup-nfc-folder', what: 'é/a (NFC) and é/b (NFD): two folders of one name', stage: 'open', build: () => project([{ name: 'é/a'.normalize('NFC'), data: txt('1') }, { name: 'é/b'.normalize('NFD'), data: txt('2') }]), expect: refuse('zip-invalid', 'unicode-duplicate', { path: 'é'.normalize('NFD'), path2: 'é'.normalize('NFC') }) },
  {
    id: 'dup-case',
    what: 'README and readme (a warning; both written)',
    stage: 'open',
    build: () => project([{ name: 'README', data: txt('1') }, { name: 'readme', data: txt('2') }]),
    expect: null,
    entries: [{ name: 'README' }, { name: 'readme' }],
    warnings: [{ rule: 'case-collision', path: 'readme', path2: 'README' }],
  },
  { id: 'dup-type', what: 'a file a and a/b', stage: 'open', build: () => project([{ name: 'a', data: txt('1') }, { name: 'a/b', data: txt('2') }]), expect: refuse('zip-invalid', 'type-conflict', { path: 'a/b', path2: 'a' }) },
  { id: 'dup-type-dir', what: 'a folder a/ and a file a', stage: 'open', build: () => project([{ name: 'a/', mode: S_IF.dir | 0o755 }, { name: 'a', data: txt('1') }]), expect: refuse('zip-invalid', 'type-conflict', { path: 'a' }) },

  // --- lying sizes
  { id: 'lie-local', what: 'central sizes ≠ local sizes (no bit 3)', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('hello'), local: { size: 6 } }]), expect: refuse('zip-invalid', 'header-mismatch', { path: 'a.txt' }) },
  { id: 'lie-stored', what: 'a stored entry whose compressed size ≠ size', stage: 'open', build: () => project([{ name: 'a.txt', method: 0, data: txt('hello'), size: 4, crc: crc32(txt('hell')) }]), expect: refuse('zip-invalid', 'size-mismatch', { path: 'a.txt' }) },
  { id: 'lie-descriptor', what: 'the descriptor ≠ the central record', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('hello'), descriptor: { crc: 1234 } }]), expect: refuse('zip-invalid', 'header-mismatch', { path: 'a.txt' }) },
  { id: 'lie-crc', what: 'a wrong CRC (both headers)', stage: 'read', entry: 'a.txt', build: () => project([{ name: 'a.txt', data: txt('hello'), crc: 0x12345678 }]), expect: refuse('zip-invalid', 'crc', { path: 'a.txt' }) },
  { id: 'deflate-short', what: 'the deflate stream ends before the declared size', stage: 'read', entry: 'a.txt', build: () => project([{ name: 'a.txt', method: 8, raw: zlib.deflateRawSync(txt('hello')), size: 10, crc: crc32(txt('helloworld')) }]), expect: refuse('zip-invalid', 'size-mismatch', { path: 'a.txt' }) },
  { id: 'deflate-trailing', what: 'bytes after the deflate stream\'s end, inside the compressed size', stage: 'read', entry: 'a.txt', build: () => project([{ name: 'a.txt', method: 8, raw: Buffer.concat([zlib.deflateRawSync(txt('hello')), txt('JUNK')]), data: txt('hello') }]), expect: refuse('zip-invalid', 'size-mismatch', { path: 'a.txt' }) },
  {
    id: 'deflate-cut',
    what: 'the deflate stream cut short',
    stage: 'read',
    entry: 'a.txt',
    build: () => {
      const full = zlib.deflateRawSync(Buffer.from('hello world, '.repeat(500)));
      return project([{ name: 'a.txt', method: 8, raw: full.subarray(0, full.length - 8), data: Buffer.from('hello world, '.repeat(500)) }]);
    },
    expect: refuse('zip-invalid', 'truncated', { path: 'a.txt' }),
  },
  { id: 'deflate-damaged', what: 'invalid deflate data', stage: 'read', entry: 'a.txt', build: () => project([{ name: 'a.txt', method: 8, raw: Buffer.from([0xff, 0xff, 0xff, 0xff]), data: txt('hello') }]), expect: refuse('zip-invalid', 'crc', { path: 'a.txt' }) },

  // --- tolerated differences
  { id: 'tolerate-version', what: 'local "version needed" ≠ central', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('a'), local: { versionNeeded: 45 } }]), expect: null, entries: [{ name: 'a.txt' }] },
  { id: 'tolerate-flags', what: 'flag bits 1–2 differ', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('a'), local: { flags: 0x6 } }]), expect: null, entries: [{ name: 'a.txt' }] },
  {
    id: 'tolerate-bit3-sizes',
    what: 'bit 3 with matching sizes in the local header',
    stage: 'open',
    build: () => {
      const data = txt('abc');
      const raw = zlib.deflateRawSync(data);
      return project([{ name: 'a.txt', data, descriptor: true, local: { crc: crc32(data), csize: raw.length, size: 3 } }]);
    },
    expect: null,
    entries: [{ name: 'a.txt' }],
  },
  { id: 'descriptor-no-signature', what: 'a data descriptor without its signature', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('abc'), descriptor: { signature: false } }]), expect: null, entries: [{ name: 'a.txt' }] },

  // --- encryption and methods
  { id: 'enc-bit0', what: 'bit 0 (encrypted)', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('a'), flags: 0x1 }]), expect: refuse('zip-invalid', 'encrypted', { path: 'a.txt' }) },
  { id: 'enc-aes', what: 'method 99 + extra 0x9901', stage: 'open', build: () => project([{ name: 'a.txt', method: 99, raw: Buffer.alloc(20, 1), size: 1, crc: 0, centralExtra: extraField(0x9901, 7), localExtra: extraField(0x9901, 7), flags: 0x1 }]), expect: refuse('zip-invalid', 'encrypted', { path: 'a.txt' }) },
  { id: 'enc-aes-noflag', what: 'method 99 without bit 0', stage: 'open', build: () => project([{ name: 'a.txt', method: 99, raw: Buffer.alloc(20, 1), size: 1, crc: 0, centralExtra: extraField(0x9901, 7) }]), expect: refuse('zip-invalid', 'encrypted', { path: 'a.txt' }) },
  { id: 'enc-bit6', what: 'bit 6 (strong encryption)', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('a'), flags: 0x40 }]), expect: refuse('zip-invalid', 'encrypted', { path: 'a.txt' }) },
  { id: 'enc-bit13', what: 'bit 13 (masked central directory)', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('a'), flags: 0x2000 }]), expect: refuse('zip-invalid', 'encrypted', { path: 'a.txt' }) },
  ...[9, 12, 14, 93].map(
    (m): ZipFixture => ({ id: `method-${m}`, what: `method ${m}`, stage: 'open', build: () => project([{ name: 'a.bin', method: m, raw: Buffer.alloc(16, 3), size: 32, crc: 0 }]), expect: refuse('zip-invalid', 'method', { path: 'a.bin' }) }),
  ),

  // --- central directory / local header mismatches
  { id: 'mismatch-name', what: 'central a.txt, local ../../a.txt', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('a'), local: { name: txt('../../a.txt') } }]), expect: refuse('zip-invalid', 'header-mismatch', { path: 'a.txt' }) },
  { id: 'mismatch-method', what: 'central method 8, local 0', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('aaaa'), local: { method: 0 } }]), expect: refuse('zip-invalid', 'header-mismatch', { path: 'a.txt' }) },
  { id: 'mismatch-bit0', what: 'bit 0 in the local header only', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('a'), local: { flags: 0x1 } }]), expect: refuse('zip-invalid', 'header-mismatch', { path: 'a.txt' }) },
  { id: 'mismatch-bit3', what: 'bit 3 in the local header only', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('a'), local: { flags: 0x8 } }]), expect: refuse('zip-invalid', 'header-mismatch', { path: 'a.txt' }) },
  {
    id: 'offset-into-data',
    what: 'a central offset pointing into data',
    stage: 'open',
    build: () => {
      const hlgLocal = 30 + '.hlg'.length + zlib.deflateRawSync(Buffer.from(FIXTURE_HLG)).length;
      return project([{ name: 'a.txt', data: Buffer.from('x'.repeat(200)), method: 0, central: { offset: hlgLocal + 30 + 'a.txt'.length + 50 } }]);
    },
    expect: refuse('zip-invalid', 'structure'),
  },
  { id: 'missing-signature', what: 'a local header without its signature', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('a'), local: { signature: 0 } }]), expect: refuse('zip-invalid', 'structure') },

  // --- end-record tricks
  { id: 'concat', what: 'two archives concatenated', stage: 'open', build: () => Buffer.concat([small(), small()]), expect: refuse('zip-invalid', 'structure') },
  {
    id: 'comment-fake-end',
    what: 'a comment holding a second, self-consistent central directory and end record (another view of the archive)',
    stage: 'open',
    build: () => {
      // the archive with .hlg and a.txt; its comment: a central directory listing .hlg only, and an end record for it
      const plain = small();
      const hlgOnly = project([]);
      const at = hlgOnly.length - 22;
      const cd2 = hlgOnly.subarray(hlgOnly.readUInt32LE(at + 16), at);
      const cd2At = plain.length; // the comment starts where the plain archive ends
      const fake = endRecord({ disk: 0, cdDisk: 0, entriesOnDisk: 1, entries: 1, cdSize: cd2.length, cdOffset: cd2At, comment: EMPTY });
      return small({ comment: Buffer.concat([cd2, fake]) });
    },
    expect: refuse('zip-invalid', 'structure'),
  },
  { id: 'comment-holds-signature', what: 'a comment holding an end signature', stage: 'open', build: () => small({ comment: Buffer.concat([txt('see '), Buffer.from('504b0506', 'hex'), txt(' here')]) }), expect: refuse('zip-invalid', 'structure') },
  { id: 'bytes-after-comment', what: 'bytes after the comment', stage: 'open', build: () => small({ comment: txt('hi'), append: txt('JUNK') }), expect: refuse('zip-invalid', 'structure') },
  { id: 'prepended', what: 'prepended data (offsets not adjusted)', stage: 'open', build: () => small({ prepend: Buffer.alloc(100, 0x90) }), expect: refuse('zip-invalid', 'structure') },
  { id: 'self-extracting', what: 'a self-extracting stub (offsets adjusted)', stage: 'open', build: () => small({ stub: Buffer.alloc(100, 0x90) }), expect: refuse('zip-invalid', 'structure') },
  { id: 'cd-gap', what: 'bytes between the central directory and the end record', stage: 'open', build: () => small({ afterCd: Buffer.alloc(8) }), expect: refuse('zip-invalid', 'structure') },
  { id: 'gap-before-cd', what: 'a gap between the last entry and the central directory (allowed)', stage: 'open', build: () => small({ beforeCd: Buffer.alloc(8) }), expect: null, entries: [{ name: 'a.txt' }] },
  { id: 'disk-numbers', what: 'disk numbers ≠ 0', stage: 'open', build: () => small({ end: { disk: 1, cdDisk: 1 } }), expect: refuse('zip-invalid', 'structure') },
  { id: 'entry-count', what: 'the entry count ≠ the records', stage: 'open', build: () => small({ end: { entries: 3, entriesOnDisk: 3 } }), expect: refuse('zip-invalid', 'structure') },
  { id: 'entries-on-disk', what: 'entries on this disk ≠ the total', stage: 'open', build: () => small({ end: { entriesOnDisk: 1 } }), expect: refuse('zip-invalid', 'structure') },
  { id: 'zip64-agrees', what: 'zip64 end records that agree (accepted)', stage: 'open', build: () => small({ zip64: true, end: { entries: 0xffff, entriesOnDisk: 0xffff, cdSize: 0xffffffff, cdOffset: 0xffffffff } }), expect: null, entries: [{ name: 'a.txt' }] },
  { id: 'zip64-disagree', what: 'a zip64 end record disagreeing with the classic one', stage: 'open', build: () => small({ zip64: { entries: 3, entriesOnDisk: 3 } }), expect: refuse('zip-invalid', 'structure') },
  { id: 'zip64-not-adjacent', what: 'a zip64 end record not right before its locator', stage: 'open', build: () => small({ zip64: { locatorOffset: 0 } }), expect: refuse('zip-invalid', 'structure') },
  {
    id: 'zip64-extra-short',
    what: 'a zip64 extra field too short for the 0xFFFFFFFF fields',
    stage: 'open',
    build: () => project([{ name: 'a.txt', data: txt('a'), central: { size: 0xffffffff, csize: 0xffffffff }, centralExtra: zip64Extra([1]) }]),
    expect: refuse('zip-invalid', 'structure'),
  },
  {
    id: 'zip64-extra-ok',
    what: 'zip64 extra fields in both headers (Python force_zip64 shape, accepted)',
    stage: 'open',
    build: () => {
      const data = txt('zip64 content');
      const raw = zlib.deflateRawSync(data);
      return project([{ name: 'a.txt', data, local: { size: 0xffffffff, csize: 0xffffffff }, localExtra: zip64Extra([data.length, raw.length]) }]);
    },
    expect: null,
    entries: [{ name: 'a.txt' }],
  },

  // --- entry types and modes
  ...([['chr', S_IF.chr], ['blk', S_IF.blk], ['fifo', S_IF.fifo], ['sock', S_IF.sock]] as const).map(
    ([n, t]): ZipFixture => ({ id: `type-${n}`, what: `S_IF${n.toUpperCase()}`, stage: 'open', build: () => project([{ name: 'dev', mode: t | 0o644 }]), expect: refuse('zip-invalid', 'special-file', { path: 'dev' }) }),
  ),
  { id: 'type-dir-no-slash', what: 'S_IFDIR without a trailing /', stage: 'open', build: () => project([{ name: 'd', mode: S_IF.dir | 0o755 }]), expect: refuse('zip-invalid', 'entry-type', { path: 'd' }) },
  { id: 'type-file-slash', what: 'S_IFREG with a trailing /', stage: 'open', build: () => project([{ name: 'd/', mode: S_IF.reg | 0o644 }]), expect: refuse('zip-invalid', 'entry-type', { path: 'd/' }) },
  { id: 'type-dos-folder-bit', what: 'the MS-DOS folder bit on a name without /', stage: 'open', build: () => project([{ name: 'd', versionMadeBy: HOST_DOS, externalAttr: 0x10 }]), expect: refuse('zip-invalid', 'entry-type', { path: 'd' }) },
  { id: 'type-dir-data', what: 'a folder with data', stage: 'open', build: () => project([{ name: 'd/', mode: S_IF.dir | 0o755, data: txt('surprise'), method: 0 }]), expect: refuse('zip-invalid', 'size-mismatch', { path: 'd/' }) },
  {
    id: 'mode-setuid',
    what: 'setuid, setgid, sticky + world-writable: written 0755 (setuid etc. dropped) / 0644',
    stage: 'open',
    build: () => project([{ name: 'suid', data: txt('x'), mode: S_IF.reg | 0o7777 }, { name: 'ww', data: txt('x'), mode: S_IF.reg | 0o666 }]),
    expect: null,
    entries: [
      { name: 'suid', kind: 'file', executable: true, unixMode: true },
      { name: 'ww', kind: 'file', executable: false, unixMode: true },
    ],
  },
  { id: 'unix-host-no-type', what: 'Unix host, no type bits: from the name, no Unix mode', stage: 'open', build: () => project([{ name: 'a.txt', data: txt('a'), externalAttr: 0 }]), expect: null, entries: [{ name: 'a.txt', kind: 'file', unixMode: false }] },

  // --- name encodings
  { id: 'utf8-invalid', what: 'bit 11 + invalid UTF-8', stage: 'open', build: () => project([{ name: Buffer.from([0x61, 0xe9, 0x62]), data: txt('a'), flags: 0x800 }]), expect: refuse('zip-invalid', 'name-encoding') },
  {
    id: 'cp437',
    what: 'CP437 without the flag',
    stage: 'open',
    build: () => project([{ name: Buffer.from([0x82, 0x2e, 0x74, 0x78, 0x74]), data: txt('a'), utf8: false }, { name: Buffer.from([0x81, 0x62, 0x65, 0x72]), data: txt('b'), utf8: false }]),
    expect: null,
    entries: [{ name: 'é.txt' }, { name: 'über' }],
    warnings: [{ rule: 'name-codepage', count: 2 }],
  },
  { id: 'utf8-no-flag', what: 'valid UTF-8 without the flag', stage: 'open', build: () => project([{ name: 'é.txt', data: txt('a'), utf8: false }]), expect: null, entries: [{ name: 'é.txt' }], warnings: [] },

  // --- names Windows cannot hold
  {
    id: 'windows-names',
    what: 'con.txt, dir/a:b, trail. (warnings, written)',
    stage: 'open',
    build: () => project([{ name: 'con.txt', data: txt('a') }, { name: 'dir/a:b', data: txt('b') }, { name: 'trail.', data: txt('c') }]),
    expect: null,
    entries: [{ name: 'con.txt' }, { name: 'dir/a:b' }, { name: 'trail.' }],
    warnings: [
      { rule: 'windows-name', path: 'con.txt', why: 'reserved' },
      { rule: 'windows-name', path: 'dir/a:b', why: 'character' },
      { rule: 'windows-name', path: 'trail.', why: 'trailing' },
    ],
  },
];

/** A fixture by id (throws for an unknown one). */
export function zipFixture(id: string): ZipFixture {
  const f = ZIP_FIXTURES.find((x) => x.id === id);
  if (!f) throw new Error(`no zip fixture ${id}`);
  return f;
}
