import { decideAdmission, type AdmissionLimits, type AdmissionState } from './admission';

const GIB = 1024 ** 3;

const limits: AdmissionLimits = {
  maxRunningWorkspaces: 6,
  maxCommittedMemoryGb: 36,
  minMemAvailableGb: 3,
  hostMinFreeGb: 100,
};

function state(over: Partial<AdmissionState> = {}): AdmissionState {
  return {
    now: 1_000_000,
    active: [],
    startsInFlight: 0,
    lastStartAt: null,
    memoryBytes: 6 * GIB,
    memAvailableBytes: 20 * GIB,
    diskFreeBytes: 500 * GIB,
    ...over,
  };
}

describe('workspace admission (spec §13.4)', () => {
  it('admits a start on an idle host', () => {
    expect(decideAdmission(state(), limits)).toEqual({ ok: true });
  });

  it('refuses when max_running_workspaces are running (busy page, retry 15 s)', () => {
    const active = Array.from({ length: 6 }, (_, i) => ({ userId: i + 1, memoryBytes: 1 * GIB }));
    const d = decideAdmission(state({ active }), limits);
    expect(d).toMatchObject({ ok: false, code: 'cloud-capacity', reason: 'running', retryAfterSec: 15 });
    expect(decideAdmission(state({ active: active.slice(1) }), limits).ok).toBe(true);
  });

  it('refuses when the committed memory limits plus the new one exceed max_committed_memory_gb', () => {
    const active = [30, 0].map((gb, i) => ({ userId: i + 1, memoryBytes: gb * GIB }));
    // 30 + 6 = 36 → exactly at the cap is fine
    expect(decideAdmission(state({ active }), limits).ok).toBe(true);
    const d = decideAdmission(state({ active, memoryBytes: 6 * GIB + 1 }), limits);
    expect(d).toMatchObject({ ok: false, code: 'cloud-capacity', reason: 'memory' });
  });

  it("refuses when the host's MemAvailable is below min_mem_available_gb; unknown is not a refusal", () => {
    expect(decideAdmission(state({ memAvailableBytes: 3 * GIB - 1 }), limits)).toMatchObject({ ok: false, reason: 'mem-available' });
    expect(decideAdmission(state({ memAvailableBytes: 3 * GIB }), limits).ok).toBe(true);
    expect(decideAdmission(state({ memAvailableBytes: null }), limits).ok).toBe(true);
  });

  it("refuses with cloud-store-full when the host's free disk is below host_min_free_gb", () => {
    expect(decideAdmission(state({ diskFreeBytes: 100 * GIB - 1 }), limits)).toMatchObject({
      ok: false,
      code: 'cloud-store-full',
      reason: 'disk',
    });
    expect(decideAdmission(state({ diskFreeBytes: 100 * GIB }), limits).ok).toBe(true);
    expect(decideAdmission(state({ diskFreeBytes: null }), limits).ok).toBe(true);
  });

  it('runs at most 2 starts at a time', () => {
    expect(decideAdmission(state({ startsInFlight: 1 }), limits).ok).toBe(true);
    expect(decideAdmission(state({ startsInFlight: 2 }), limits)).toMatchObject({ ok: false, reason: 'starts', code: 'cloud-capacity' });
  });

  it('starts at most once per user per 10 s, with the remaining wait as Retry-After', () => {
    const now = 1_000_000;
    const d = decideAdmission(state({ now, lastStartAt: now - 2_500 }), limits);
    expect(d).toMatchObject({ ok: false, reason: 'user-rate', retryAfterSec: 8 });
    expect(decideAdmission(state({ now, lastStartAt: now - 10_000 }), limits).ok).toBe(true);
    // a clock that went backwards never blocks for longer than the interval
    const back = decideAdmission(state({ now, lastStartAt: now + 60_000 }), limits);
    expect(back.ok).toBe(false);
    if (!back.ok) expect(back.retryAfterSec).toBeLessThanOrEqual(10);
  });

  it('treats malformed numbers as refusals of nothing but never as extra capacity', () => {
    const active = [{ userId: 1, memoryBytes: Number.NaN }];
    // NaN memory counts as the worst case (the whole committed budget), not as zero
    expect(decideAdmission(state({ active }), limits)).toMatchObject({ ok: false, reason: 'memory' });
  });

  it('honours custom start limits', () => {
    const custom = { ...limits, maxConcurrentStarts: 1, perUserStartIntervalMs: 1000 };
    expect(decideAdmission(state({ startsInFlight: 1 }), custom).ok).toBe(false);
    expect(decideAdmission(state({ lastStartAt: 1_000_000 - 1000 }), custom).ok).toBe(true);
  });
});
