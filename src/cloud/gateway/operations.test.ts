import type { GitOperation } from '../../shared/api';
import type { CloudOperation } from '../../shared/cloudApi';
import { createJobSlots, createOperationStore, OPERATION_RETENTION_MS, servicesState } from './operations';

function fakeClock(start = Date.parse('2026-10-01T10:00:00.000Z')) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('operation store (spec §13.6 long operations, §13.8)', () => {
  it('creates running operations with unique unguessable ids and the clock time', () => {
    const clock = fakeClock();
    const ops = createOperationStore(clock);
    const a = ops.create<CloudOperation>({ kind: 'start' }, 1);
    const b = ops.create<GitOperation>({ kind: 'push' }, 1);
    expect(a).toMatchObject({ kind: 'start', state: 'running', startedAt: '2026-10-01T10:00:00.000Z' });
    expect(a.id).toMatch(/^op_[A-Za-z0-9_-]{22}$/);
    expect(a.id).not.toBe(b.id);
    expect(ops.get(a.id, 1)).toEqual(a);
  });

  it('shows an operation to its owner only', () => {
    const ops = createOperationStore(fakeClock());
    const a = ops.create<CloudOperation>({ kind: 'create' }, 1);
    expect(ops.get(a.id, 2)).toBeNull();
    expect(ops.get('op_nope', 1)).toBeNull();
    expect(ops.get('', 1)).toBeNull();
  });

  it('records the end time when an operation ends and keeps it 1 h', () => {
    const clock = fakeClock();
    const ops = createOperationStore(clock);
    const a = ops.create<CloudOperation>({ kind: 'start' }, 1);
    clock.advance(5000);
    ops.update(a.id, { progress: 'Starting your workspace…' });
    expect(ops.get(a.id, 1)).toMatchObject({ state: 'running', progress: 'Starting your workspace…' });
    ops.update(a.id, { state: 'done' });
    const done = ops.get(a.id, 1)!;
    expect(done.endedAt).toBe('2026-10-01T10:00:05.000Z');
    clock.advance(OPERATION_RETENTION_MS - 1);
    expect(ops.get(a.id, 1)).not.toBeNull();
    clock.advance(1);
    expect(ops.get(a.id, 1)).toBeNull();
  });

  it('never changes an operation after it ended and never lets a patch change its id or owner', () => {
    const ops = createOperationStore(fakeClock());
    const a = ops.create<GitOperation>({ kind: 'push' }, 1);
    ops.update(a.id, { state: 'failed', error: { code: 'rejected', message: 'x' } });
    ops.update(a.id, { state: 'done' });
    expect(ops.get(a.id, 1)).toMatchObject({ state: 'failed', error: { code: 'rejected' } });
    const b = ops.create<GitOperation>({ kind: 'pull' }, 1);
    ops.update(b.id, { id: 'op_other' } as never);
    expect(ops.get(b.id, 1)?.id).toBe(b.id);
  });

  it('returns copies (a caller cannot mutate the store)', () => {
    const ops = createOperationStore(fakeClock());
    const a = ops.create<CloudOperation>({ kind: 'start' }, 1);
    (ops.get(a.id, 1) as CloudOperation).state = 'done';
    a.state = 'failed';
    expect(ops.get(a.id, 1)?.state).toBe('running');
  });

  it('bounds the number of operations per owner, dropping the oldest ended ones first', () => {
    const ops = createOperationStore(fakeClock(), { maxPerOwner: 3 });
    const running = ops.create<CloudOperation>({ kind: 'start' }, 1);
    const ended = [1, 2, 3].map(() => {
      const o = ops.create<CloudOperation>({ kind: 'create' }, 1);
      ops.update(o.id, { state: 'done' });
      return o;
    });
    expect(ops.get(running.id, 1)).not.toBeNull();
    expect(ops.get(ended[0].id, 1)).toBeNull();
    expect(ops.get(ended[2].id, 1)).not.toBeNull();
  });
});

describe('job slots (spec §13.8: one job per user, max_concurrent_jobs overall)', () => {
  it('allows one job per user and a fixed number overall', () => {
    const slots = createJobSlots(2);
    const a = slots.acquire(1);
    expect(a.ok).toBe(true);
    expect(slots.acquire(1)).toEqual({ ok: false, reason: 'user' });
    const b = slots.acquire(2);
    expect(b.ok).toBe(true);
    expect(slots.acquire(3)).toEqual({ ok: false, reason: 'capacity' });
    if (a.ok) a.release();
    if (a.ok) a.release(); // idempotent
    expect(slots.acquire(3).ok).toBe(true);
    expect(slots.acquire(1)).toEqual({ ok: false, reason: 'capacity' });
  });
  it('shares one state per gateway (deps object)', () => {
    const deps = { config: { capacity: { maxConcurrentJobs: 1 } } } as never;
    expect(servicesState(deps)).toBe(servicesState(deps));
    expect(servicesState(deps)).not.toBe(servicesState({ config: { capacity: { maxConcurrentJobs: 1 } } } as never));
  });
});
