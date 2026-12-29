/**
 * Disk usage and host measurements (spec §13.5, §13.4 admission, §13.3 admin page).
 *
 * * `toCloudUsage`: `wsd usage` (statfs of the user's mount; bytes and inodes) → `CloudUsage`. The higher of the
 *   two ratios counts; levels from `usageLevel` (< 80 % ok, ≥ 80 % warn, ≥ 95 % critical, ≥ 98 % full).
 * * `usageGate`: the 507 the gateway answers to `PUT …/api/assets`, `POST …/api/compile`, project creation and
 *   pull / import when the user's volume is full, or for everyone while the host is low on disk (sparse images).
 *   Saves are never refused by the gateway. *(agent compiles)* Its words are `diskRefusal`'s
 *   (src/shared/cloudNames.ts), which the hosted project server's gate of the agent's compile requests uses too —
 *   `formatGb` and the texts live there.
 * * `createHostProbe`: `MemAvailable` from /proc/meminfo, the store's free space through `statfs`, the load average.
 *   Host-side operations on user data are `statfs` only (spec §13 invariant 1); the probe never walks a tree.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import { diskRefusal, formatGb, usageLevel, WORKSPACE_FULL_HINT } from '../../shared/cloudNames';
import type { CloudUsage } from '../../shared/types';
import type { VolumeUsage } from '../contracts';
import { HttpError } from './respond';

export { formatGb };

/** The hint of a full workspace (spec §13.5; `WORKSPACE_FULL_HINT` of src/shared/cloudNames.ts). */
export const FULL_HINT = WORKSPACE_FULL_HINT;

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

/** `diskRefusal`'s answer as the gateway's error (code `full`). */
function refusalError(r: { status: 507; error: string; hint: string }): HttpError {
  return new HttpError(r.status, r.error, r.hint, 'full');
}

export function fullError(usage: CloudUsage): HttpError {
  return refusalError(diskRefusal({ level: 'full', usedBytes: usage.usedBytes, quotaBytes: usage.quotaBytes, hostLow: false })!);
}

export function hostLowError(say?: (text: string) => string): HttpError {
  return refusalError(diskRefusal({ level: 'ok', usedBytes: 0, quotaBytes: 0, hostLow: true }, say)!);
}

/** The 507 for uploads, compiles, project creation and pull / import, or null when allowed (`diskRefusal`'s words; *(brands)* `say`: `SiteBrand.say`). */
export function usageGate(usage: CloudUsage | null, hostLowOnDisk: boolean, say?: (text: string) => string): HttpError | null {
  const r = diskRefusal({ level: usage?.level ?? 'ok', usedBytes: usage?.usedBytes ?? 0, quotaBytes: usage?.quotaBytes ?? 0, hostLow: hostLowOnDisk }, say);
  return r ? refusalError(r) : null;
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
