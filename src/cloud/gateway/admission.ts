/**
 * Workspace admission (spec §13.4) — pure. A workspace start is refused with the "halugraph is busy" page (it
 * retries every 15 s) when `capacity.max_running_workspaces` are running, when the running workspaces' memory
 * limits plus the new one exceed `capacity.max_committed_memory_gb`, when the host's `MemAvailable` is below
 * `capacity.min_mem_available_gb`, or when the host's free disk is below `store.host_min_free_gb`. At most 2 starts
 * run at a time, at most one per user per 10 s.
 *
 * Refusal codes are the audit codes of spec Appendix A.5: `cloud-capacity`, `cloud-store-full`.
 */

const GIB = 1024 ** 3;

/** Retry-After of the busy page (spec §13.4: "it retries every 15 s"). */
export const BUSY_RETRY_SEC = 15;

export interface AdmissionLimits {
  maxRunningWorkspaces: number;
  maxCommittedMemoryGb: number;
  minMemAvailableGb: number;
  hostMinFreeGb: number;
  /** Default 2. */
  maxConcurrentStarts?: number;
  /** Default 10 s. */
  perUserStartIntervalMs?: number;
}

export interface AdmissionState {
  now: number;
  /** Workspaces running or starting (the new one excluded), with their memory limits. */
  active: { userId: number; memoryBytes: number }[];
  /** Starts in progress (the new one excluded). */
  startsInFlight: number;
  /** When this user's last start began, or null. */
  lastStartAt: number | null;
  /** The new workspace's memory limit. */
  memoryBytes: number;
  /** The host's MemAvailable; null when unknown (not a refusal). */
  memAvailableBytes: number | null;
  /** Free bytes on the store's file system; null when unknown (not a refusal). */
  diskFreeBytes: number | null;
}

export type AdmissionReason = 'running' | 'memory' | 'mem-available' | 'disk' | 'starts' | 'user-rate';

export type AdmissionDecision =
  | { ok: true }
  | { ok: false; code: 'cloud-capacity' | 'cloud-store-full'; reason: AdmissionReason; message: string; retryAfterSec: number };

function finiteOr(n: number, fallback: number): number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function decideAdmission(s: AdmissionState, limits: AdmissionLimits): AdmissionDecision {
  const interval = limits.perUserStartIntervalMs ?? 10_000;
  const maxStarts = limits.maxConcurrentStarts ?? 2;
  const busy = (reason: AdmissionReason, message: string, retryAfterSec = BUSY_RETRY_SEC): AdmissionDecision => ({
    ok: false,
    code: reason === 'disk' ? 'cloud-store-full' : 'cloud-capacity',
    reason,
    message,
    retryAfterSec,
  });

  if (s.lastStartAt !== null) {
    const since = s.now - s.lastStartAt;
    if (since < interval) {
      // a clock that went backwards (since < 0) never blocks longer than one interval
      const wait = Math.min(interval, interval - since);
      return busy('user-rate', 'your workspace was started a moment ago — try again in a few seconds', Math.max(1, Math.ceil(wait / 1000)));
    }
  }
  if (s.startsInFlight >= maxStarts) return busy('starts', 'halugraph is busy starting other workspaces');
  if (s.active.length >= limits.maxRunningWorkspaces) return busy('running', 'halugraph is busy: every workspace slot is in use');

  const budget = limits.maxCommittedMemoryGb * GIB;
  // a malformed memory number counts as the whole budget, never as free capacity
  const committed = s.active.reduce((sum, w) => sum + finiteOr(w.memoryBytes, budget), 0) + finiteOr(s.memoryBytes, budget);
  if (committed > budget) return busy('memory', 'halugraph is busy: its memory is committed to other workspaces');

  if (s.memAvailableBytes !== null && Number.isFinite(s.memAvailableBytes) && s.memAvailableBytes < limits.minMemAvailableGb * GIB) {
    return busy('mem-available', 'halugraph is busy: the server is low on memory');
  }
  if (s.diskFreeBytes !== null && Number.isFinite(s.diskFreeBytes) && s.diskFreeBytes < limits.hostMinFreeGb * GIB) {
    return busy('disk', 'halugraph.com is full — the administrator has been told');
  }
  return { ok: true };
}
