/**
 * Disk usage and host measurements (spec §13.5, §13.4 admission, §13.3 admin page).
 *
 * * `toCloudUsage`: `wsd usage` (statfs of the user's mount; bytes and inodes) → `CloudUsage`. The higher of the
 *   two ratios counts; levels from `usageLevel` (< 80 % ok, ≥ 80 % warn, ≥ 95 % critical, ≥ 98 % full).
 * * `usageGate`: the 507 the gateway answers to `PUT …/api/assets`, `POST …/api/compile`, project creation and
 *   pull / import when the user's volume is full, or for everyone while the host is low on disk (sparse images).
 *   Saves are never refused by the gateway.
 * * `createHostProbe`: `MemAvailable` from /proc/meminfo, the store's free space through `statfs`, the load average.
 *   Host-side operations on user data are `statfs` only (spec §13 invariant 1); the probe never walks a tree.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import { usageLevel } from '../../shared/cloudNames';
import type { CloudUsage } from '../../shared/types';
import type { VolumeUsage } from '../contracts';
import { HttpError } from './respond';

const GIB = 1024 ** 3;

export const FULL_HINT = 'Delete old compiles (Compiles panel) or projects (dashboard), or empty the trash.';

function count(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/** `VolumeUsage` → `CloudUsage`, or null when the numbers are malformed. `quotaBytes` is used when the volume reports no size. */
export function toCloudUsage(v: VolumeUsage | null, quotaBytes: number, measuredAt: number): CloudUsage | null {
  if (typeof v !== 'object' || v === null) return null;
  const used = count(v.bytesUsed);
  const total = count(v.bytesTotal);
  const iUsed = count(v.inodesUsed);
  const iTotal = count(v.inodesTotal);
  if (used === null || total === null || iUsed === null || iTotal === null) return null;
  const denominator = total > 0 ? total : count(quotaBytes) ?? 0;
  const bytesRatio = denominator > 0 ? used / denominator : used > 0 ? 1 : 0;
  const inodeRatio = iTotal > 0 ? iUsed / iTotal : 0;
  const ratio = Math.max(bytesRatio, inodeRatio);
  const usage: CloudUsage = {
    usedBytes: used,
    quotaBytes: denominator,
    ratio,
    level: usageLevel(ratio),
    measuredAt: new Date(measuredAt).toISOString(),
  };
  if (iTotal > 0) {
    usage.inodesUsed = iUsed;
    usage.inodesTotal = iTotal;
  }
  return usage;
}

/** Bytes as GiB with at most one decimal ("49.2", "50"). */
export function formatGb(bytes: number): string {
  const gb = Math.round((bytes / GIB) * 10) / 10;
  return String(gb);
}

export function fullError(usage: CloudUsage): HttpError {
  return new HttpError(507, `your workspace is full (${formatGb(usage.usedBytes)} of ${formatGb(usage.quotaBytes)} GB)`, FULL_HINT, 'full');
}

export function hostLowError(): HttpError {
  return new HttpError(
    507,
    'halugraph.com is low on disk space',
    'The administrator has been told. Saving still works; uploads, compiles and new projects wait until there is room.',
    'full',
  );
}

/** The 507 for uploads, compiles, project creation and pull / import, or null when allowed. */
export function usageGate(usage: CloudUsage | null, hostLowOnDisk: boolean): HttpError | null {
  if (hostLowOnDisk) return hostLowError();
  if (usage !== null && usage.level === 'full') return fullError(usage);
  return null;
}

export interface HostProbe {
  /** MemAvailable in bytes; null when unknown (not Linux). */
  memAvailableBytes(): Promise<number | null>;
  /** Free bytes on the store's file system; null when no path could be measured. */
  diskFreeBytes(): Promise<number | null>;
  loadAvg(): number[];
}

export function parseMemAvailable(meminfo: string): number | null {
  const m = /^MemAvailable:\s+(\d+)\s*kB\s*$/m.exec(meminfo);
  return m ? Number(m[1]) * 1024 : null;
}

/** `diskPaths`: tried in order (the store's images folder, then the data dir); the first one statfs can read counts. */
export function createHostProbe(o: { diskPaths: string[]; meminfoPath?: string }): HostProbe {
  const meminfo = o.meminfoPath ?? '/proc/meminfo';
  return {
    async memAvailableBytes() {
      try {
        return parseMemAvailable(await fsp.readFile(meminfo, 'utf8'));
      } catch {
        return null;
      }
    },
    async diskFreeBytes() {
      for (const p of o.diskPaths) {
        try {
          const s = await fsp.statfs(p);
          return Number(s.bavail) * Number(s.bsize);
        } catch {
          // try the next one
        }
      }
      return null;
    },
    loadAvg() {
      return os.loadavg();
    },
  };
}
