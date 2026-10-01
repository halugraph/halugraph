import { chooseProjectToStop, idleDecision, projectActivityFromSupervisor, workspaceActivityAt, type RunningProjectInfo } from './idle';
import { makeRng } from '../../shared/testHelpers';

const MIN = 60_000;
const H = 60 * MIN;
const base = { stopAfterMin: 30, unattendedMaxH: 8 };

describe('idle decisions (spec §13.4)', () => {
  it('keeps a workspace with recent user activity', () => {
    expect(idleDecision({ ...base, now: 100 * MIN, startedAt: 0, lastUserActivityAt: 80 * MIN, lastWorkspaceActivityAt: null })).toBeNull();
  });

  it('stops after stop_after_min without activity of either kind', () => {
    const d = idleDecision({ ...base, now: 30 * MIN, startedAt: 0, lastUserActivityAt: null, lastWorkspaceActivityAt: null });
    expect(d).toBe('idle');
    expect(idleDecision({ ...base, now: 30 * MIN - 1, startedAt: 0, lastUserActivityAt: null, lastWorkspaceActivityAt: null })).toBeNull();
  });

  it('counts workspace activity (an agent working alone) against the idle stop', () => {
    expect(idleDecision({ ...base, now: 3 * H, startedAt: 0, lastUserActivityAt: 0, lastWorkspaceActivityAt: 3 * H - MIN })).toBeNull();
  });

  it('stops after unattended_max_h without user activity, whatever the workspace reports', () => {
    expect(idleDecision({ ...base, now: 8 * H, startedAt: 0, lastUserActivityAt: 0, lastWorkspaceActivityAt: 8 * H })).toBe('unattended');
    expect(idleDecision({ ...base, now: 8 * H - 1, startedAt: 0, lastUserActivityAt: 0, lastWorkspaceActivityAt: 8 * H })).toBeNull();
  });

  it('measures from the start when there was no activity yet', () => {
    expect(idleDecision({ ...base, now: 40 * MIN, startedAt: 20 * MIN, lastUserActivityAt: null, lastWorkspaceActivityAt: null })).toBeNull();
  });

  it('never trusts a future workspace time beyond now (no extension past unattended)', () => {
    expect(idleDecision({ ...base, now: 9 * H, startedAt: 0, lastUserActivityAt: H, lastWorkspaceActivityAt: 1e15 })).toBe('unattended');
  });

  it('agrees with a brute-force model over random inputs (seed 7)', () => {
    const rng = makeRng(7);
    for (let i = 0; i < 500; i++) {
      const now = rng.int(20 * H);
      const startedAt = rng.int(now + 1);
      const user = rng.chance(0.3) ? null : startedAt + rng.int(now - startedAt + 1);
      const ws = rng.chance(0.3) ? null : rng.int(now + 1);
      const d = idleDecision({ ...base, now, startedAt, lastUserActivityAt: user, lastWorkspaceActivityAt: ws });
      const lastUser = Math.max(startedAt, user ?? 0);
      const lastAny = Math.max(lastUser, ws ?? 0);
      const expected = now - lastUser >= 8 * H ? 'unattended' : now - lastAny >= 30 * MIN ? 'idle' : null;
      if (d !== expected) throw new Error(`seed 7, case ${i}: ${JSON.stringify({ now, startedAt, user, ws })} → ${d}, expected ${expected}`);
    }
  });
});

describe('workspace activity from the supervisor (untrusted)', () => {
  const now = Date.parse('2026-10-01T12:00:00.000Z');
  it('takes the latest of the supervisor time and the projects, clamped to now', () => {
    const at = workspaceActivityAt(
      {
        lastActivityAt: '2026-10-01T11:00:00.000Z',
        projects: [
          { slug: 'a', activity: { lastIoAt: '2026-10-01T11:30:00.000Z', lastAgentActivityAt: null, compileActive: false, uiClients: 1 } },
          { slug: 'b', activity: { lastIoAt: null, lastAgentActivityAt: '2026-10-01T11:45:00.000Z', compileActive: false, uiClients: 0 } },
        ],
      },
      now,
    );
    expect(at).toBe(Date.parse('2026-10-01T11:45:00.000Z'));
  });
  it('counts a queued or running compile as activity now', () => {
    expect(
      workspaceActivityAt({ lastActivityAt: null, projects: [{ slug: 'a', activity: { lastIoAt: null, lastAgentActivityAt: null, compileActive: true, uiClients: 0 } }] }, now),
    ).toBe(now);
  });
  it('does not count an open but silent page', () => {
    expect(
      workspaceActivityAt({ lastActivityAt: null, projects: [{ slug: 'a', activity: { lastIoAt: null, lastAgentActivityAt: null, compileActive: false, uiClients: 3 } }] }, now),
    ).toBeNull();
  });
  it.each([
    null,
    'x',
    42,
    [],
    { lastActivityAt: 'not a date', projects: 'nope' },
    { lastActivityAt: 5, projects: [null, 1, { slug: 'a' }, { slug: 'a', activity: { lastIoAt: 7, compileActive: 'yes' } }] },
  ])('ignores malformed answers (%j)', (answer) => {
    expect(workspaceActivityAt(answer, now)).toBeNull();
  });
  it('clamps future times to now and ignores more than 1000 projects', () => {
    expect(workspaceActivityAt({ lastActivityAt: '2999-01-01T00:00:00.000Z', projects: [] }, now)).toBe(now);
    const projects = Array.from({ length: 2000 }, (_, i) => ({
      slug: `p${i}`,
      activity: { lastIoAt: null, lastAgentActivityAt: null, compileActive: i === 1500, uiClients: 0 },
    }));
    expect(workspaceActivityAt({ lastActivityAt: null, projects }, now)).toBeNull();
  });
  it('reads per-project activity for the LRU choice', () => {
    const m = projectActivityFromSupervisor(
      {
        lastActivityAt: null,
        projects: [
          { slug: 'a', activity: { lastIoAt: '2026-10-01T11:59:00.000Z', lastAgentActivityAt: null, compileActive: false, uiClients: 2 } },
          { slug: 'Bad Slug', activity: { lastIoAt: null, lastAgentActivityAt: null, compileActive: true, uiClients: 0 } },
        ],
      },
      now,
    );
    expect([...m.keys()]).toEqual(['a']);
    expect(m.get('a')).toEqual({ uiClients: 2, compileActive: false, lastIoAt: Date.parse('2026-10-01T11:59:00.000Z') });
  });
});

describe('the least recently used running project (spec §13.4 running projects)', () => {
  const now = 100 * MIN;
  const quiet = (slug: string, lastUsedAt: number): RunningProjectInfo => ({ slug, lastUsedAt, uiClients: 0, compileActive: false, lastIoAt: null });
  it('stops the least recently used quiet project', () => {
    expect(chooseProjectToStop([quiet('a', 50 * MIN), quiet('b', 10 * MIN), quiet('c', 60 * MIN)], now)).toBe('b');
  });
  it('skips projects with an open WebSocket, a compile or recent terminal I/O', () => {
    const list = [
      { ...quiet('ws', 1 * MIN), uiClients: 1 },
      { ...quiet('compile', 2 * MIN), compileActive: true },
      { ...quiet('io', 3 * MIN), lastIoAt: now - 4 * MIN },
      quiet('used', now - 4 * MIN),
    ];
    expect(chooseProjectToStop(list, now)).toBeNull();
    expect(chooseProjectToStop([...list, quiet('old', 90 * MIN)], now)).toBe('old');
  });
  it('accepts terminal I/O exactly 5 minutes old', () => {
    expect(chooseProjectToStop([{ ...quiet('a', 0), lastIoAt: now - 5 * MIN }], now)).toBe('a');
  });
  it('breaks ties by slug (deterministic)', () => {
    expect(chooseProjectToStop([quiet('b', 0), quiet('a', 0)], now)).toBe('a');
  });
  it('returns null for an empty list', () => {
    expect(chooseProjectToStop([], now)).toBeNull();
  });
});
