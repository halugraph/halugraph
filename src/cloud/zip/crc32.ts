/**
 * *(M7, zip; spec §13.15 The format)* CRC-32 (the zip / zlib polynomial 0xEDB88320): `zlib.crc32` when the runtime
 * has it (Node ≥ 20.15 / 22.2), else a 256-entry table. `crc32.test.ts` checks that both agree.
 */
import zlib from 'node:zlib';

let table: Uint32Array | null = null;

function makeTable(): Uint32Array {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
}

/** The table version: the CRC of `buf`, continuing from `prev` (the CRC of the bytes before it). */
export function crc32Table(buf: Uint8Array, prev = 0): number {
  table ??= makeTable();
  let c = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const native = (zlib as { crc32?: (data: Uint8Array, value?: number) => number }).crc32;

/** The CRC of `buf`, continuing from `prev`. */
export const crc32: (buf: Uint8Array, prev?: number) => number = native ? (buf, prev = 0) => native(buf, prev) >>> 0 : crc32Table;
