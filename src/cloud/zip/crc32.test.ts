import zlib from 'node:zlib';
import { makeRng } from '../../shared/testHelpers';
import { crc32, crc32Table } from './crc32';

const skip = process.platform === 'win32';

describe.skipIf(skip)('crc32 (spec §13.15 The format) — cloud mode is Linux-only (spec §13)', () => {
  it('knows the standard vectors', () => {
    expect(crc32(Buffer.alloc(0))).toBe(0);
    expect(crc32Table(Buffer.alloc(0))).toBe(0);
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    expect(crc32Table(Buffer.from('123456789'))).toBe(0xcbf43926);
    expect(crc32Table(Buffer.from('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339);
  });

  it('the table agrees with zlib.crc32 on 10 000 seeded buffers, whole and chunked', () => {
    const seed = 0x5eed_c4c;
    const rng = makeRng(seed);
    for (let i = 0; i < 10_000; i++) {
      const len = rng.chance(0.1) ? rng.int(4096) : rng.int(64);
      const buf = Buffer.alloc(len);
      for (let j = 0; j < len; j++) buf[j] = rng.int(256);
      const want = zlib.crc32(buf);
      const whole = crc32Table(buf);
      if (whole !== want) throw new Error(`seed ${seed}, buffer ${i}: table ${whole} != zlib ${want}`);
      // chunked: the running value carries over
      let run = 0;
      let at = 0;
      while (at < len) {
        const n = 1 + rng.int(len - at);
        run = crc32Table(buf.subarray(at, at + n), run);
        at += n;
      }
      if (run !== want) throw new Error(`seed ${seed}, buffer ${i}: chunked ${run} != ${want}`);
      expect(crc32(buf)).toBe(want);
    }
  });

  it('crc32 carries a running value like zlib.crc32', () => {
    const a = Buffer.from('hello, ');
    const b = Buffer.from('world');
    expect(crc32(b, crc32(a))).toBe(crc32(Buffer.concat([a, b])));
    expect(crc32Table(b, crc32Table(a))).toBe(zlib.crc32(Buffer.concat([a, b])));
  });
});
