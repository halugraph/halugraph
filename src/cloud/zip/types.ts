/**
 * *(M7, zip; spec §13.15)* The codec's interface, frozen by WP-0 of the plan (revision 4); `src/cloud/zip/` implements
 * it (WP-1): `write.ts` (`createZipWriter`), `read.ts` (`openZip`), `extract.ts` (`extractEntries`), `names.ts`
 * (`nameProblem`, `windowsNameProblem`). Linux only, like all of `src/cloud`. Only `src/cloud/workspace/` imports
 * `read.ts` / `extract.ts` (D25: the gateway never parses a `.zip`).
 *
 * Types and the `ZipRefusal` class only; each function's type is exported so its module declares
 * `export const name: Type = …`.
 */
import type { Readable } from 'node:stream';
import type { ZipRefusalInfo, ZipRule, ZipWarning, ZipWarningWhy } from '../../shared/zipRules';

export interface ZipWriterOptions {
  /** Deflate level, default 6. */
  level?: number;
}

/** One entry to write. Names are `/`-separated (the top folder first), checked by `nameProblem`. */
export interface ZipWriteEntry {
  name: string;
  kind: 'file' | 'dir' | 'link';
  /** Files only: written 0755 instead of 0644. */
  executable?: boolean;
  /** The DOS time (UTC, clamped) and the 0x5455 field. */
  mtime: Date;
  /** A file's content (a stream with backpressure, or bytes), or a link's target (UTF-8 bytes, stored). */
  data?: Readable | Buffer;
  /** Store instead of deflate; default: by name (`.zip`, `.png`, git's loose objects …, spec §13.15 The format). */
  store?: boolean;
}

export interface ZipWriter {
  /** The `.zip`'s bytes; reading it drives the writer (backpressure). */
  readonly output: Readable;
  /**
   * Write one entry; resolves after its data and data descriptor. Rejects an unsafe name, an entry below a link entry
   * already written, or one that would need a zip64 extra field — all internal errors that cut the stream.
   */
  add(e: ZipWriteEntry): Promise<{ crc: number; size: number; compressedSize: number }>;
  /** The central directory and the end records (zip64 end records above 65 535 entries). */
  finish(): Promise<{ entries: number; bytes: number }>;
  /** Destroys `output` with `err`; never writes an end record. */
  abort(err: Error): void;
}

/** The reader's bounds; defaults are `ZIP_UPLOAD_LIMITS` (+ `fileBytes`: the saved upload's size). */
export interface ZipReadLimits {
  fileBytes: number;
  records: number;
  pathsToCreate: number;
  uncompressedBytes: number;
  centralDirectoryBytes: number;
  nameBytes: number;
  segments: number;
  segmentBytes: number;
  extraBytes: number;
  commentBytes: number;
  linkTargetBytes: number;
}

/** An entry of an opened `.zip`, after every rule that the central directory and the local headers decide. */
export interface ZipEntry {
  /** The decoded name (`/`-separated; a folder ends in `/`). */
  name: string;
  /** The name's bytes as stored. */
  raw: Buffer;
  kind: 'file' | 'dir' | 'link';
  executable: boolean;
  /** false: the archive gave no Unix mode (a DOS / NTFS host): `extractEntries` asks `executableFor`. */
  unixMode: boolean;
  method: 0 | 8;
  crc32: number;
  compressedSize: number;
  size: number;
  /** The local header's offset. */
  offset: number;
}

/** A refused `.zip` (spec §13.15 Reading): `info` is what the workspace reports; the gateway words it. */
export class ZipRefusal extends Error {
  readonly info: Readonly<ZipRefusalInfo>;

  constructor(info: ZipRefusalInfo) {
    super(`${info.code}: ${info.rule}`);
    this.name = 'ZipRefusal';
    this.info = Object.freeze({ ...info });
  }
}

export interface OpenedZip {
  readonly entries: readonly ZipEntry[];
  /** `case-collision`, `windows-name`, `name-codepage` (the reader's own warnings). */
  readonly warnings: ZipWarning[];
  /** An entry's content: inflated, checked against its size, CRC and exact end; every error is a `ZipRefusal`. */
  read(e: ZipEntry, o?: { signal?: AbortSignal }): Readable;
  /** At most `max` bytes of an entry (a `.hlg`, a link target, a `.git` file), checked like `read`. */
  readBuffer(e: ZipEntry, max: number): Promise<Buffer>;
  close(): Promise<void>;
}

export interface ExtractOptions {
  /** The root's prefix (`<stem>/`, `<repo>-<branch>/` or ''), removed from every name. */
  stripPrefix: string;
  /** Bytes written in all (the 1 GiB again). */
  maxBytes: number;
  signal?: AbortSignal;
  /** Only for entries with `unixMode: false`: whether the file is written 0755 (HEAD's tree, else `tools/cmd/`). */
  executableFor?: (e: ZipEntry, relPath: string) => boolean;
}

/** `write.ts` */
export type CreateZipWriter = (o?: ZipWriterOptions) => ZipWriter;
/** `read.ts` */
export type OpenZip = (file: string, limits?: Partial<ZipReadLimits>) => Promise<OpenedZip>;
/** `extract.ts`: folders, then files, then links, into an empty `dest` (the caller already left out ignored entries, D30). */
export type ExtractEntries = (zip: OpenedZip, entries: readonly ZipEntry[], dest: string, o: ExtractOptions) => Promise<{ files: number; bytes: number }>;
/** `names.ts`: the `name-*` rule a name fails, or null (shared by the writer and the reader). */
export type NameProblem = (name: string) => ZipRule | null;
/** `names.ts`: why Windows cannot store a name, or null. */
export type WindowsNameProblem = (name: string) => ZipWarningWhy | null;
