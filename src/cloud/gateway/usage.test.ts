import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { diskRefusal } from '../../shared/cloudNames';
import { HttpError } from './respond';
import { createHostProbe, formatGb, fullError, hostLowError, parseMemAvailable, toCloudUsage, usageGate } from './usage';

const GIB = 1024 ** 3;
const at = Date.parse('2026-10-01T10:00:00.000Z');

describe('usage from statfs (spec §13.5)', () => {
  it('computes ratio and level from bytes', () => {
    const u = toCloudUsage({ bytesUsed: 40 * GIB, bytesTotal: 50 * GIB, inodesUsed: 10, inodesTotal: 1000 }, 50 * GIB, at);
    expect(u).toEqual({
      usedBytes: 40 * GIB,
      quotaBytes: 50 * GIB,
      inodesUsed: 10,
      inodesTotal: 1000,
      ratio: 0.8,
      level: 'warn',
      measuredAt: '2026-10-01T10:00:00.000Z',
    });
  });
  it('lets the higher of the bytes and inode ratios count', () => {
    const u = toCloudUsage({ bytesUsed: 1, bytesTotal: 100, inodesUsed: 99, inodesTotal: 100 }, 100, at);
    expect(u?.ratio).toBe(0.99);
    expect(u?.level).toBe('full');
  });
  it.each([
    [0.79, 'ok'],
    [0.8, 'warn'],
    [0.95, 'critical'],
    [0.98, 'full'],
    [1.5, 'full'],
  ])('ratio %s → %s', (ratio, level) => {
    expect(toCloudUsage({ bytesUsed: ratio * 1000, bytesTotal: 1000, inodesUsed: 0, inodesTotal: 0 }, 1000, at)?.level).toBe(level);
  });
  it('falls back to the quota when the volume reports no size (plain-dir)', () => {
    const u = toCloudUsage({ bytesUsed: 25 * GIB, bytesTotal: 0, inodesUsed: 0, inodesTotal: 0 }, 50 * GIB, at);
    expect(u).toMatchObject({ quotaBytes: 50 * GIB, ratio: 0.5, level: 'ok' });
    expect(u?.inodesTotal).toBeUndefined();
  });
  it.each([
    { bytesUsed: Number.NaN, bytesTotal: 1, inodesUsed: 0, inodesTotal: 0 },
    { bytesUsed: -1, bytesTotal: 1, inodesUsed: 0, inodesTotal: 0 },
    { bytesUsed: 1, bytesTotal: Infinity, inodesUsed: 0, inodesTotal: 0 },
    { bytesUsed: '1', bytesTotal: 1, inodesUsed: 0, inodesTotal: 0 },
    null,
  ])('refuses malformed numbers (%j)', (v) => {
    expect(toCloudUsage(v as never, 0, at)).toBeNull();
  });
});

describe('the 507 gate', () => {
  it('passes below full and without a measurement', () => {
    expect(usageGate(null, false)).toBeNull();
    expect(usageGate(toCloudUsage({ bytesUsed: 97, bytesTotal: 100, inodesUsed: 0, inodesTotal: 0 }, 100, at), false)).toBeNull();
  });
  it('refuses a full workspace with the spec message and hint', () => {
    const e = usageGate(toCloudUsage({ bytesUsed: 49.2 * GIB, bytesTotal: 50 * GIB, inodesUsed: 0, inodesTotal: 0 }, 50 * GIB, at), false);
    expect(e).toBeInstanceOf(HttpError);
    expect(e?.status).toBe(507);
    expect(e?.message).toBe('your workspace is full (49.2 of 50 GB)');
    expect(e?.hint).toBe('Delete old compiles (Compiles panel) or projects (dashboard), or empty the trash.');
    expect(e?.code).toBe('full');
  });
  it('refuses everyone while the host is low on disk', () => {
    const e = usageGate(null, true);
    expect(e?.status).toBe(507);
    expect(e?.message).toBe(hostLowError().message);
  });
  it('(agent compiles) words it byte for byte like the shared diskRefusal: full, host low, both, neither (spec §13.5)', () => {
    const body = (e: HttpError | null) => (e === null ? null : { status: e.status, error: e.message, hint: e.hint });
    const cases = [
      { bytesUsed: 49.2 * GIB, bytesTotal: 50 * GIB },
      { bytesUsed: 1.04 * GIB, bytesTotal: 1.06 * GIB },
      { bytesUsed: 1, bytesTotal: 100 },
      { bytesUsed: 97, bytesTotal: 100 },
    ];
    for (const c of cases) {
      const u = toCloudUsage({ ...c, inodesUsed: 0, inodesTotal: 0 }, c.bytesTotal, at)!;
      for (const hostLow of [false, true]) {
        const shared = diskRefusal({ level: u.level, usedBytes: u.usedBytes, quotaBytes: u.quotaBytes, hostLow });
        expect(body(usageGate(u, hostLow))).toEqual(shared);
        if (shared) expect(usageGate(u, hostLow)?.code).toBe('full');
      }
      if (u.level === 'full') expect(body(fullError(u))).toEqual(diskRefusal({ level: 'full', usedBytes: u.usedBytes, quotaBytes: u.quotaBytes, hostLow: false }));
    }
    expect(body(hostLowError())).toEqual(diskRefusal({ level: 'ok', usedBytes: 0, quotaBytes: 0, hostLow: true }));
    expect(body(usageGate(null, true))).toEqual(body(hostLowError()));
  });
  it('formats sizes in GiB with at most one decimal', () => {
    expect(formatGb(50 * GIB)).toBe('50');
    expect(formatGb(0.05 * GIB)).toBe('0.1');
    expect(formatGb(0)).toBe('0');
  });
});

describe('the host probe', () => {
  it('parses MemAvailable from /proc/meminfo', () => {
    expect(parseMemAvailable('MemTotal:       30000000 kB\nMemFree: 1 kB\nMemAvailable:    4096 kB\n')).toBe(4096 * 1024);
    expect(parseMemAvailable('MemTotal: 1 kB\n')).toBeNull();
    expect(parseMemAvailable('MemAvailable: lots kB\n')).toBeNull();
    expect(parseMemAvailable('')).toBeNull();
  });
  it('measures free disk with statfs on the first path that exists (paths with spaces and unicode)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg usage é-'));
    try {
      const probe = createHostProbe({ diskPaths: [path.join(dir, 'missing'), dir], meminfoPath: path.join(dir, 'nope') });
      const free = await probe.diskFreeBytes();
      expect(typeof free).toBe('number');
      expect(free!).toBeGreaterThan(0);
      expect(await probe.memAvailableBytes()).toBeNull();
      expect(probe.loadAvg()).toHaveLength(3);
      const none = createHostProbe({ diskPaths: [path.join(dir, 'missing')] });
      expect(await none.diskFreeBytes()).toBeNull();
      await fsp.writeFile(path.join(dir, 'meminfo'), 'MemAvailable: 10 kB\n');
      expect(await createHostProbe({ diskPaths: [], meminfoPath: path.join(dir, 'meminfo') }).memAvailableBytes()).toBe(10240);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
