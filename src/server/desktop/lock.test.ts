/**
 * `<B>/update.lock` (spec §14.7 step 1): created with O_EXCL, holding `{pid, startedAt}`; stale when its pid is not
 * alive or it is 30 min old. Clocks and liveness are injected; one test uses a real exited child for "dead".
 */
import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { UPDATE_LOCK_STALE_MS } from '../../shared/desktop';
import { removeTree } from '../testSpawn';
import { UPDATE_LOCK } from './install';
import { lockIsStale, pidAlive, readLock, takeLock } from './lock';

let base: string;
beforeEach(async () => {
  base = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-lock ✨ '));
});
afterEach(async () => {
  await removeTree(base);
});

const T0 = Date.parse('2026-10-03T12:00:00.000Z');
const lockFile = () => path.join(base, UPDATE_LOCK);

describe('lockIsStale (pure)', () => {
  const alive = () => true;
  const dead = () => false;
  it('a live pid younger than 30 min holds it', () => {
    expect(lockIsStale({ pid: 42, startedAt: new Date(T0 - UPDATE_LOCK_STALE_MS + 1).toISOString() }, T0, T0, alive)).toBe(false);
  });
  it('30 min old or older is stale, even with a live pid', () => {
    expect(lockIsStale({ pid: 42, startedAt: new Date(T0 - UPDATE_LOCK_STALE_MS).toISOString() }, T0, T0, alive)).toBe(true);
    expect(lockIsStale({ pid: 42, startedAt: new Date(T0 - 31 * 60_000).toISOString() }, T0, T0, alive)).toBe(true);
  });
  it('a dead pid is stale at once', () => {
    expect(lockIsStale({ pid: 42, startedAt: new Date(T0).toISOString() }, T0, T0, dead)).toBe(true);
  });
  it('an unreadable lock (being written, or damaged) counts by its file time: held while young, stale when old', () => {
    expect(lockIsStale(null, T0 - 1000, T0, alive)).toBe(false);
    expect(lockIsStale(null, T0 - UPDATE_LOCK_STALE_MS, T0, alive)).toBe(true);
  });
  it('a startedAt it cannot read falls back to the file time', () => {
    expect(lockIsStale({ pid: 42, startedAt: 'yesterday' }, T0 - 1000, T0, alive)).toBe(false);
    expect(lockIsStale({ pid: 42, startedAt: 'yesterday' }, T0 - UPDATE_LOCK_STALE_MS - 1, T0, alive)).toBe(true);
  });
});

describe('takeLock', () => {
  it('creates the lock with its pid and time, and release removes it', async () => {
    const lock = await takeLock(base, { now: T0, pid: 4242, isAlive: () => true });
    expect(lock.ok).toBe(true);
    const text = await fsp.readFile(lockFile(), 'utf8');
    expect(JSON.parse(text)).toEqual({ pid: 4242, startedAt: new Date(T0).toISOString() });
    expect(await readLock(base)).toEqual({ pid: 4242, startedAt: new Date(T0).toISOString() });
    if (lock.ok) await lock.release();
    await expect(fsp.stat(lockFile())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('held by a live pid: not taken, the holder is named, the file is untouched', async () => {
    const holder = JSON.stringify({ pid: 777, startedAt: new Date(T0 - 60_000).toISOString() });
    await fsp.writeFile(lockFile(), holder);
    const lock = await takeLock(base, { now: T0, pid: 4242, isAlive: (pid) => pid === 777 });
    expect(lock).toEqual({ ok: false, holder: { pid: 777, startedAt: new Date(T0 - 60_000).toISOString() } });
    expect(await fsp.readFile(lockFile(), 'utf8')).toBe(holder);
  });

  it('held by a dead pid: taken over', async () => {
    await fsp.writeFile(lockFile(), JSON.stringify({ pid: 777, startedAt: new Date(T0 - 60_000).toISOString() }));
    const lock = await takeLock(base, { now: T0, pid: 4242, isAlive: () => false });
    expect(lock.ok).toBe(true);
    expect(await readLock(base)).toEqual({ pid: 4242, startedAt: new Date(T0).toISOString() });
  });

  it('31 minutes old with a live pid: taken over', async () => {
    await fsp.writeFile(lockFile(), JSON.stringify({ pid: 777, startedAt: new Date(T0 - 31 * 60_000).toISOString() }));
    const lock = await takeLock(base, { now: T0, pid: 4242, isAlive: () => true });
    expect(lock.ok).toBe(true);
    expect((await readLock(base))?.pid).toBe(4242);
  });

  it('a pid of a process that has exited (real) is not alive; this process is', () => {
    const r = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
    expect(r.status).toBe(0);
    expect(pidAlive(r.pid!)).toBe(false);
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(-1)).toBe(false);
    expect(pidAlive(1.5)).toBe(false);
  });

  it('release leaves a lock that another updater has taken since', async () => {
    const lock = await takeLock(base, { now: T0, pid: 4242, isAlive: () => true });
    expect(lock.ok).toBe(true);
    const other = JSON.stringify({ pid: 999, startedAt: new Date(T0 + 1).toISOString() });
    await fsp.writeFile(lockFile(), other);
    if (lock.ok) await lock.release();
    expect(await fsp.readFile(lockFile(), 'utf8')).toBe(other);
  });

  it('two takers at once: exactly one gets it', async () => {
    const results = await Promise.all([1, 2, 3, 4].map((pid) => takeLock(base, { now: T0, pid, isAlive: () => true })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it('a missing install folder: the lock cannot be taken (the error surfaces)', async () => {
    await expect(takeLock(path.join(base, 'missing'), { now: T0, pid: 1, isAlive: () => true })).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
