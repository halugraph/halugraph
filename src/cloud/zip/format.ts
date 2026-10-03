/**
 * *(M7, zip; spec §13.15 The format)* PKWARE APPNOTE 6.3 constants and record layouts, shared by the writer, the
 * reader and the fixture builder (`testZips.ts`, which overrides fields to make hostile archives):
 *
 * - signatures (`SIG`), general-purpose flags (`FLAG`), Unix file types (`S_IF`), version made by `3 << 8 | 63`
 *   (Unix, 6.3), version needed 20 (45 in the zip64 end record);
 * - `dosDateTime(date)`: the DOS date and time fields in **UTC**, clamped to 1980-01-01 00:00:00 … 2107-12-31 23:59:58;
 *   `timestampExtra(date)`: the extended-timestamp field 0x5455 (flag 1, the mtime as Unix seconds, clamped to
 *   0 … 2^31 − 1);
 * - `externalAttributes(kind, executable)`: file `(0o100000 | 0o644 / 0o755) << 16`, folder `(0o040000 | 0o755) << 16
 *   | 0x10`, link `(0o120000 | 0o777) << 16` — never setuid, setgid or sticky;
 * - `storeByName(name)`: names whose content is compressed already (stored, method 0): the extension list of the spec,
 *   case-insensitive, and git's loose objects (`…/.git/objects/xx/<38 hex>`);
 * - `localHeader`, `centralRecord`, `dataDescriptor`, `endRecord`, `zip64EndRecord`, `zip64Locator`: the records'
 *   bytes from their fields (lengths from the buffers unless overridden — the fixtures lie).
 */

export const SIG = Object.freeze({
  local: 0x04034b50,
  central: 0x02014b50,
  descriptor: 0x08074b50,
  end: 0x06054b50,
  end64: 0x06064b50,
  locator64: 0x07064b50,
});

export const FLAG = Object.freeze({
  encrypted: 0x1,
  descriptor: 0x8,
  strongEncryption: 0x40,
  utf8: 0x800,
  maskedDirectory: 0x2000,
});

export const S_IF = Object.freeze({
  mask: 0o170000,
  fifo: 0o010000,
  chr: 0o020000,
  dir: 0o040000,
  blk: 0o060000,
  reg: 0o100000,
  lnk: 0o120000,
  sock: 0o140000,
});

/** Unix (3), APPNOTE 6.3 (63). */
export const VERSION_MADE_BY = (3 << 8) | 63;
export const VERSION_NEEDED = 20;
export const VERSION_NEEDED_ZIP64 = 45;

/** Field sizes. */
export const LOCAL_HEADER_BYTES = 30;
export const CENTRAL_RECORD_BYTES = 46;
export const END_RECORD_BYTES = 22;
export const ZIP64_END_RECORD_BYTES = 56;
export const ZIP64_LOCATOR_BYTES = 20;
export const MAX16 = 0xffff;
export const MAX32 = 0xffffffff;

const DOS_MIN = Date.UTC(1980, 0, 1, 0, 0, 0);
const DOS_MAX = Date.UTC(2107, 11, 31, 23, 59, 58);

/** The DOS date and time fields of `d`, in UTC, clamped to the range DOS can hold. */
export function dosDateTime(d: Date): { date: number; time: number } {
  let t = d.getTime();
  if (!Number.isFinite(t) || t < DOS_MIN) t = DOS_MIN;
  if (t > DOS_MAX) t = DOS_MAX;
  const u = new Date(t);
  const date = ((u.getUTCFullYear() - 1980) << 9) | ((u.getUTCMonth() + 1) << 5) | u.getUTCDate();
  const time = (u.getUTCHours() << 11) | (u.getUTCMinutes() << 5) | (u.getUTCSeconds() >> 1);
  return { date, time };
}

/** The extended-timestamp extra field (0x5455): flag 1 (mtime), the mtime as Unix seconds. */
export function timestampExtra(d: Date): Buffer {
  const b = Buffer.alloc(9);
  b.writeUInt16LE(0x5455, 0);
  b.writeUInt16LE(5, 2);
  b[4] = 1;
  const ms = d.getTime();
  const s = Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
  b.writeUInt32LE(Math.min(Math.max(s, 0), 0x7fffffff), 5);
  return b;
}

/** The external attributes of an entry this writer makes. */
export function externalAttributes(kind: 'file' | 'dir' | 'link', executable: boolean): number {
  if (kind === 'dir') return (((S_IF.dir | 0o755) << 16) | 0x10) >>> 0;
  if (kind === 'link') return ((S_IF.lnk | 0o777) << 16) >>> 0;
  return ((S_IF.reg | (executable ? 0o755 : 0o644)) << 16) >>> 0;
}

/** Extensions of content that is compressed already (stored, spec §13.15 Methods). */
export const STORED_EXTENSIONS = Object.freeze([
  'zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'heic', 'mp3', 'mp4',
  'm4a', 'm4v', 'mov', 'webm', 'ogg', 'oga', 'opus', 'flac', 'woff', 'woff2', 'pack',
]);
const STORED_RE = new RegExp(`\\.(?:${STORED_EXTENSIONS.join('|')})$`, 'i');
const LOOSE_OBJECT_RE = /(?:^|\/)\.git\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/i;

/** Whether an entry of this name is stored (its content is compressed already). */
export function storeByName(name: string): boolean {
  return STORED_RE.test(name) || LOOSE_OBJECT_RE.test(name);
}

export interface LocalFields {
  signature?: number;
  versionNeeded: number;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  csize: number;
  size: number;
  name: Uint8Array;
  extra: Uint8Array;
  /** Overrides (a lying header). */
  nameLength?: number;
  extraLength?: number;
}

export function localHeader(f: LocalFields): Buffer {
  const b = Buffer.alloc(LOCAL_HEADER_BYTES + f.name.length + f.extra.length);
  b.writeUInt32LE(f.signature ?? SIG.local, 0);
  b.writeUInt16LE(f.versionNeeded, 4);
  b.writeUInt16LE(f.flags, 6);
  b.writeUInt16LE(f.method, 8);
  b.writeUInt16LE(f.time, 10);
  b.writeUInt16LE(f.date, 12);
  b.writeUInt32LE(f.crc >>> 0, 14);
  b.writeUInt32LE(f.csize, 18);
  b.writeUInt32LE(f.size, 22);
  b.writeUInt16LE(f.nameLength ?? f.name.length, 26);
  b.writeUInt16LE(f.extraLength ?? f.extra.length, 28);
  b.set(f.name, 30);
  b.set(f.extra, 30 + f.name.length);
  return b;
}

export interface CentralFields {
  signature?: number;
  versionMadeBy: number;
  versionNeeded: number;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  csize: number;
  size: number;
  name: Uint8Array;
  extra: Uint8Array;
  comment: Uint8Array;
  diskStart: number;
  internalAttr: number;
  externalAttr: number;
  offset: number;
  nameLength?: number;
  extraLength?: number;
  commentLength?: number;
}

export function centralRecord(f: CentralFields): Buffer {
  const b = Buffer.alloc(CENTRAL_RECORD_BYTES + f.name.length + f.extra.length + f.comment.length);
  b.writeUInt32LE(f.signature ?? SIG.central, 0);
  b.writeUInt16LE(f.versionMadeBy, 4);
  b.writeUInt16LE(f.versionNeeded, 6);
  b.writeUInt16LE(f.flags, 8);
  b.writeUInt16LE(f.method, 10);
  b.writeUInt16LE(f.time, 12);
  b.writeUInt16LE(f.date, 14);
  b.writeUInt32LE(f.crc >>> 0, 16);
  b.writeUInt32LE(f.csize, 20);
  b.writeUInt32LE(f.size, 24);
  b.writeUInt16LE(f.nameLength ?? f.name.length, 28);
  b.writeUInt16LE(f.extraLength ?? f.extra.length, 30);
  b.writeUInt16LE(f.commentLength ?? f.comment.length, 32);
  b.writeUInt16LE(f.diskStart, 34);
  b.writeUInt16LE(f.internalAttr, 36);
  b.writeUInt32LE(f.externalAttr >>> 0, 38);
  b.writeUInt32LE(f.offset, 42);
  b.set(f.name, 46);
  b.set(f.extra, 46 + f.name.length);
  b.set(f.comment, 46 + f.name.length + f.extra.length);
  return b;
}

/** A data descriptor with its signature, 32-bit sizes. */
export function dataDescriptor(crc: number, csize: number, size: number): Buffer {
  const b = Buffer.alloc(16);
  b.writeUInt32LE(SIG.descriptor, 0);
  b.writeUInt32LE(crc >>> 0, 4);
  b.writeUInt32LE(csize, 8);
  b.writeUInt32LE(size, 12);
  return b;
}

export interface EndFields {
  signature?: number;
  disk: number;
  cdDisk: number;
  entriesOnDisk: number;
  entries: number;
  cdSize: number;
  cdOffset: number;
  comment: Uint8Array;
  commentLength?: number;
}

export function endRecord(f: EndFields): Buffer {
  const b = Buffer.alloc(END_RECORD_BYTES + f.comment.length);
  b.writeUInt32LE(f.signature ?? SIG.end, 0);
  b.writeUInt16LE(f.disk, 4);
  b.writeUInt16LE(f.cdDisk, 6);
  b.writeUInt16LE(f.entriesOnDisk, 8);
  b.writeUInt16LE(f.entries, 10);
  b.writeUInt32LE(f.cdSize, 12);
  b.writeUInt32LE(f.cdOffset, 16);
  b.writeUInt16LE(f.commentLength ?? f.comment.length, 20);
  b.set(f.comment, 22);
  return b;
}

export interface End64Fields {
  signature?: number;
  recordSize?: number;
  versionMadeBy?: number;
  versionNeeded?: number;
  disk?: number;
  cdDisk?: number;
  entriesOnDisk?: number;
  entries: number;
  cdSize: number;
  cdOffset: number;
}

export function zip64EndRecord(f: End64Fields): Buffer {
  const b = Buffer.alloc(ZIP64_END_RECORD_BYTES);
  b.writeUInt32LE(f.signature ?? SIG.end64, 0);
  b.writeBigUInt64LE(BigInt(f.recordSize ?? ZIP64_END_RECORD_BYTES - 12), 4);
  b.writeUInt16LE(f.versionMadeBy ?? VERSION_MADE_BY, 12);
  b.writeUInt16LE(f.versionNeeded ?? VERSION_NEEDED_ZIP64, 14);
  b.writeUInt32LE(f.disk ?? 0, 16);
  b.writeUInt32LE(f.cdDisk ?? 0, 20);
  b.writeBigUInt64LE(BigInt(f.entriesOnDisk ?? f.entries), 24);
  b.writeBigUInt64LE(BigInt(f.entries), 32);
  b.writeBigUInt64LE(BigInt(f.cdSize), 40);
  b.writeBigUInt64LE(BigInt(f.cdOffset), 48);
  return b;
}

export function zip64Locator(end64Offset: number, o: { disk?: number; disks?: number; signature?: number } = {}): Buffer {
  const b = Buffer.alloc(ZIP64_LOCATOR_BYTES);
  b.writeUInt32LE(o.signature ?? SIG.locator64, 0);
  b.writeUInt32LE(o.disk ?? 0, 4);
  b.writeBigUInt64LE(BigInt(end64Offset), 8);
  b.writeUInt32LE(o.disks ?? 1, 16);
  return b;
}
