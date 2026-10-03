import {
  SIG,
  VERSION_MADE_BY,
  centralRecord,
  dataDescriptor,
  dosDateTime,
  endRecord,
  externalAttributes,
  localHeader,
  storeByName,
  timestampExtra,
  zip64EndRecord,
  zip64Locator,
} from './format';

const skip = process.platform === 'win32';

describe.skipIf(skip)('zip format (spec §13.15 The format) — cloud mode is Linux-only (spec §13)', () => {
  describe('dosDateTime', () => {
    const dos = (iso: string) => dosDateTime(new Date(iso));
    const parts = ({ date, time }: { date: number; time: number }) => ({
      year: 1980 + (date >> 9),
      month: (date >> 5) & 15,
      day: date & 31,
      hour: time >> 11,
      minute: (time >> 5) & 63,
      second: (time & 31) * 2,
    });
    it('uses the UTC fields (workspaces run in UTC), seconds halved', () => {
      expect(parts(dos('2026-10-03T06:07:09Z'))).toEqual({ year: 2026, month: 10, day: 3, hour: 6, minute: 7, second: 8 });
      expect(parts(dos('2026-10-03T23:59:59-05:00'))).toEqual({ year: 2026, month: 10, day: 4, hour: 4, minute: 59, second: 58 });
    });
    it('clamps to 1980-01-01 … 2107-12-31', () => {
      expect(parts(dos('1979-06-01T12:00:00Z'))).toEqual({ year: 1980, month: 1, day: 1, hour: 0, minute: 0, second: 0 });
      expect(parts(dos('1970-01-01T00:00:00Z'))).toEqual({ year: 1980, month: 1, day: 1, hour: 0, minute: 0, second: 0 });
      expect(parts(dos('2108-01-01T00:00:00Z'))).toEqual({ year: 2107, month: 12, day: 31, hour: 23, minute: 59, second: 58 });
      expect(parts(dosDateTime(new Date(NaN)))).toEqual({ year: 1980, month: 1, day: 1, hour: 0, minute: 0, second: 0 });
    });
  });

  describe('timestampExtra (0x5455)', () => {
    it('flag 1 and the mtime as Unix seconds', () => {
      const x = timestampExtra(new Date('2026-10-03T06:07:09.900Z'));
      expect(x.length).toBe(9);
      expect(x.readUInt16LE(0)).toBe(0x5455);
      expect(x.readUInt16LE(2)).toBe(5);
      expect(x[4]).toBe(1);
      expect(x.readUInt32LE(5)).toBe(Math.floor(Date.parse('2026-10-03T06:07:09Z') / 1000));
    });
    it('clamps what 32 bits cannot hold', () => {
      expect(timestampExtra(new Date('1960-01-01T00:00:00Z')).readUInt32LE(5)).toBe(0);
      expect(timestampExtra(new Date('2100-01-01T00:00:00Z')).readUInt32LE(5)).toBe(0x7fffffff);
    });
  });

  describe('externalAttributes', () => {
    it('file 0644 / 0755, folder 0755 with the MS-DOS folder bit, link 0777', () => {
      expect(externalAttributes('file', false)).toBe(((0o100000 | 0o644) << 16) >>> 0);
      expect(externalAttributes('file', true)).toBe(((0o100000 | 0o755) << 16) >>> 0);
      expect(externalAttributes('dir', false)).toBe((((0o040000 | 0o755) << 16) | 0x10) >>> 0);
      expect(externalAttributes('link', false)).toBe(((0o120000 | 0o777) << 16) >>> 0);
      // never setuid, setgid or sticky
      for (const k of ['file', 'dir', 'link'] as const) for (const x of [false, true]) expect((externalAttributes(k, x) >>> 16) & 0o7000).toBe(0);
    });
  });

  describe('storeByName', () => {
    it.each([
      'a.zip', 'A.ZIP', 'x/y.gz', 'b.tgz', 'c.bz2', 'd.xz', 'e.zst', 'f.7z', 'g.rar', 'h.png', 'i.JPG', 'j.jpeg', 'k.gif', 'l.webp',
      'm.avif', 'n.heic', 'o.mp3', 'p.mp4', 'q.m4a', 'r.m4v', 's.mov', 't.webm', 'u.ogg', 'v.oga', 'w.opus', 'x.flac',
      'y.woff', 'z.woff2', 'p/.git/objects/pack/pack-0123456789abcdef0123456789abcdef01234567.pack',
      'stem/.git/objects/ab/0123456789abcdef0123456789abcdef012345', '.git/objects/AB/0123456789ABCDEF0123456789ABCDEF012345',
    ])('stores %s', (name) => {
      expect(storeByName(name)).toBe(true);
    });
    it.each(['a.txt', 'a.zip.txt', 'png', 'a.pngx', '.git/objects/ab/short', '.git/objects/info/packs', 'x/.git/index', 'a.hlg'])('deflates %s', (name) => {
      expect(storeByName(name)).toBe(false);
    });
  });

  describe('records', () => {
    it('lays out the local header, the central record, the descriptor and the end records as APPNOTE 6.3 says', () => {
      const name = Buffer.from('a/é.txt');
      const extra = timestampExtra(new Date('2026-01-01T00:00:00Z'));
      const l = localHeader({ versionNeeded: 20, flags: 0x808, method: 8, time: 1, date: 2, crc: 0, csize: 0, size: 0, name, extra });
      expect(l.length).toBe(30 + name.length + extra.length);
      expect(l.readUInt32LE(0)).toBe(SIG.local);
      expect(l.readUInt16LE(4)).toBe(20);
      expect(l.readUInt16LE(6)).toBe(0x808);
      expect(l.readUInt16LE(8)).toBe(8);
      expect(l.readUInt16LE(26)).toBe(name.length);
      expect(l.readUInt16LE(28)).toBe(extra.length);
      expect(l.subarray(30, 30 + name.length)).toEqual(name);

      const c = centralRecord({
        versionMadeBy: VERSION_MADE_BY, versionNeeded: 20, flags: 0x808, method: 8, time: 1, date: 2, crc: 0xdeadbeef, csize: 5, size: 7,
        name, extra, comment: Buffer.alloc(0), diskStart: 0, internalAttr: 0, externalAttr: externalAttributes('file', true), offset: 1234,
      });
      expect(c.length).toBe(46 + name.length + extra.length);
      expect(c.readUInt32LE(0)).toBe(SIG.central);
      expect(c.readUInt16LE(4)).toBe((3 << 8) | 63);
      expect(c.readUInt32LE(16)).toBe(0xdeadbeef);
      expect(c.readUInt32LE(20)).toBe(5);
      expect(c.readUInt32LE(24)).toBe(7);
      expect(c.readUInt32LE(38)).toBe(externalAttributes('file', true));
      expect(c.readUInt32LE(42)).toBe(1234);

      const d = dataDescriptor(0xcafebabe, 9, 10);
      expect([...[0, 4, 8, 12].map((o) => d.readUInt32LE(o))]).toEqual([SIG.descriptor, 0xcafebabe, 9, 10]);

      const e = endRecord({ disk: 0, cdDisk: 0, entriesOnDisk: 3, entries: 3, cdSize: 100, cdOffset: 200, comment: Buffer.from('hi') });
      expect(e.length).toBe(24);
      expect(e.readUInt32LE(0)).toBe(SIG.end);
      expect(e.readUInt16LE(10)).toBe(3);
      expect(e.readUInt32LE(12)).toBe(100);
      expect(e.readUInt32LE(16)).toBe(200);
      expect(e.readUInt16LE(20)).toBe(2);

      const z = zip64EndRecord({ entries: 70_000, cdSize: 5_000_000, cdOffset: 4_000_000 });
      expect(z.length).toBe(56);
      expect(z.readUInt32LE(0)).toBe(SIG.end64);
      expect(Number(z.readBigUInt64LE(4))).toBe(44);
      expect(z.readUInt16LE(14)).toBe(45);
      expect(Number(z.readBigUInt64LE(24))).toBe(70_000);
      expect(Number(z.readBigUInt64LE(32))).toBe(70_000);
      expect(Number(z.readBigUInt64LE(40))).toBe(5_000_000);
      expect(Number(z.readBigUInt64LE(48))).toBe(4_000_000);

      const loc = zip64Locator(9_000_000);
      expect(loc.length).toBe(20);
      expect(loc.readUInt32LE(0)).toBe(SIG.locator64);
      expect(Number(loc.readBigUInt64LE(8))).toBe(9_000_000);
      expect(loc.readUInt32LE(16)).toBe(1);
    });
  });
});
