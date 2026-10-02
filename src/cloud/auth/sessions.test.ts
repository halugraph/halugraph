import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import type { SessionEndReason, SessionRecord } from '../contracts';
import { createSessionStore, SESSION_TOUCH_MS } from './sessions';
import { testConfig } from './testConfig';
import { fakeClock } from './testTimers';

const WIN = process.platform === 'win32';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let dataDir: string;
beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-sessions-'));
});
afterEach(async () => {
  await fsp.rm(dataDir, { recursive: true, force: true });
});

const sessionsDir = () => path.join(dataDir, 'gateway', 'sessions');
const fileFor = (cookie: string) => path.join(sessionsDir(), `${createHash('sha256').update(cookie).digest('hex')}.json`);
function setup(clock = fakeClock(), sessions = { idleHours: 72, absoluteDays: 14, perUser: 20 }) {
  const store = createSessionStore({ dataDir, clock, config: testConfig({ sessions }) });
  const ended: [SessionRecord, SessionEndReason][] = [];
  store.onEnded((r, why) => ended.push([r, why]));
  return { store, clock, ended };
}

describe.skipIf(WIN)('sessions (spec §13.3) — cloud mode is Linux-only (spec §13)', () => {
  it('creates a random 32-byte cookie and stores only its SHA-256', async () => {
    const { store, clock } = setup();
    const { cookieValue, record } = await store.create(7, { ip: '203.0.113.5', country: 'GR', userAgent: 'Firefox' });
    expect(cookieValue).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(record).toEqual({
      publicId: expect.stringMatching(/^[A-Za-z0-9_-]{16,}$/),
      userId: 7,
      createdAt: clock.now(),
      lastUsedAt: clock.now(),
      expiresAt: clock.now() + 72 * HOUR,
      ip: '203.0.113.5',
      country: 'GR',
      userAgent: 'Firefox',
    });
    expect(fs.existsSync(fileFor(cookieValue))).toBe(true);
    const all = fs.readdirSync(sessionsDir()).map((f) => fs.readFileSync(path.join(sessionsDir(), f), 'utf8')).join('\n');
    expect(all).not.toContain(cookieValue);
    expect(record.publicId).not.toBe(cookieValue);
    expect(await store.get(cookieValue)).toEqual(record);
    const other = await store.create(7, {});
    expect(other.cookieValue).not.toBe(cookieValue);
    expect(other.record.publicId).not.toBe(record.publicId);
  });

  it('keeps session files 0600 in 0700 folders', async () => {
    const { store } = setup();
    const { cookieValue } = await store.create(7, {});
    expect(fs.statSync(sessionsDir()).mode & 0o777).toBe(0o700);
    expect(fs.statSync(fileFor(cookieValue)).mode & 0o777).toBe(0o600);
  });

  it('answers null for unknown and malformed cookie values (a value only ever becomes a SHA-256 file name)', async () => {
    const { store } = setup();
    await store.create(7, {});
    for (const v of ['', 'x', '../../../etc/passwd', 'A'.repeat(44), 'A'.repeat(42) + '=', 'Ä'.repeat(43), 'A'.repeat(43)]) expect(await store.get(v)).toBeNull();
  });

  it('ends a session after 72 h idle', async () => {
    const { store, clock, ended } = setup();
    const { cookieValue, record } = await store.create(7, {});
    clock.advance(72 * HOUR - 1);
    expect(await store.get(cookieValue)).not.toBeNull();
    clock.advance(72 * HOUR - SESSION_TOUCH_MS);
    expect(await store.get(cookieValue)).not.toBeNull(); // the previous get moved lastUsedAt
    clock.advance(72 * HOUR);
    expect(await store.get(cookieValue)).toBeNull();
    expect(fs.existsSync(fileFor(cookieValue))).toBe(false);
    expect(ended).toEqual([[expect.objectContaining({ publicId: record.publicId }), 'expired']]);
  });

  it('ends a session 14 days after it was created, however busy', async () => {
    const { store, clock, ended } = setup();
    const { cookieValue } = await store.create(7, {});
    for (let t = 0; t < 14 * 24 - 1; t++) {
      clock.advance(HOUR);
      expect(await store.get(cookieValue), `hour ${t}`).not.toBeNull();
    }
    clock.advance(HOUR);
    expect(await store.get(cookieValue)).toBeNull();
    expect(ended.map(([, why]) => why)).toEqual(['expired']);
  });

  it('writes lastUsedAt at most every 5 minutes', async () => {
    const { store, clock } = setup();
    const { cookieValue, record } = await store.create(7, {});
    const stored = () => JSON.parse(fs.readFileSync(fileFor(cookieValue), 'utf8')).lastUsedAt;
    clock.advance(SESSION_TOUCH_MS - 1);
    expect((await store.get(cookieValue))?.lastUsedAt).toBe(record.lastUsedAt);
    expect(stored()).toBe(record.lastUsedAt);
    clock.advance(1);
    const r = await store.get(cookieValue);
    expect(r?.lastUsedAt).toBe(clock.now());
    expect(stored()).toBe(clock.now());
    expect(r?.expiresAt).toBe(clock.now() + 72 * HOUR);
  });

  it('keeps at most 20 sessions per user: the oldest ends with reason cap', async () => {
    const { store, clock, ended } = setup();
    const first = await store.create(7, {});
    for (let i = 0; i < 19; i++) {
      clock.advance(1000);
      await store.create(7, {});
    }
    await store.create(8, {});
    expect(ended).toEqual([]);
    clock.advance(1000);
    const newest = await store.create(7, {});
    expect(ended).toEqual([[expect.objectContaining({ publicId: first.record.publicId }), 'cap']]);
    expect(await store.get(first.cookieValue)).toBeNull();
    const list = await store.list(7);
    expect(list).toHaveLength(20);
    expect(list[0].publicId).toBe(newest.record.publicId);
    expect(await store.list(8)).toHaveLength(1);
  });

  it('end, endAllFor and list', async () => {
    const { store, ended } = setup();
    const a = await store.create(7, {});
    const b = await store.create(7, {});
    const c = await store.create(8, {});
    await store.end(a.record.publicId, 'logout');
    expect(await store.get(a.cookieValue)).toBeNull();
    await store.end(a.record.publicId, 'logout'); // twice is fine
    await store.end('unknown', 'admin');
    expect(await store.endAllFor(7, 'end-all')).toBe(1);
    expect(await store.get(b.cookieValue)).toBeNull();
    expect(await store.get(c.cookieValue)).not.toBeNull();
    expect(await store.endAllFor(7, 'end-all')).toBe(0);
    expect(ended.map(([r, why]) => [r.publicId, why])).toEqual([
      [a.record.publicId, 'logout'],
      [b.record.publicId, 'end-all'],
    ]);
    expect((await store.list(8)).map((r) => r.publicId)).toEqual([c.record.publicId]);
  });

  it('never resurrects an ended session through a concurrent touch', async () => {
    const { store, clock } = setup();
    for (let i = 0; i < 20; i++) {
      const { cookieValue, record } = await store.create(7, {});
      clock.advance(SESSION_TOUCH_MS);
      await Promise.all([store.get(cookieValue), store.end(record.publicId, 'logout'), store.get(cookieValue)]);
      expect(await store.get(cookieValue), `round ${i}`).toBeNull();
      expect(fs.existsSync(fileFor(cookieValue)), `round ${i}`).toBe(false);
    }
  });

  it('cleans what the browser sends: user agent ≤ 256 characters, no control characters', async () => {
    const { store } = setup();
    const { record } = await store.create(7, { ip: '2001:db8::1\r\n', country: 'gr<script>', userAgent: 'U'.repeat(1000) + '\u0007' });
    expect(record.userAgent).toHaveLength(256);
    expect(record.ip).toBe('2001:db8::1');
    expect(record.country).toBeUndefined();
  });

  it('skips damaged files in the sessions folder', async () => {
    const { store } = setup();
    const a = await store.create(7, {});
    fs.writeFileSync(path.join(sessionsDir(), `${'0'.repeat(64)}.json`), '{oops');
    fs.writeFileSync(path.join(sessionsDir(), 'README'), 'x');
    expect((await store.list(7)).map((r) => r.publicId)).toEqual([a.record.publicId]);
  });

  it('ending the sessions of users without any reads each session file once, not once per call (finding #28)', async () => {
    const { store } = setup();
    for (let u = 1; u <= 10; u++) for (let i = 0; i < 5; i++) await store.create(u, {});
    expect([...(await store.usersWithSessions())].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const reads = vi.spyOn(fsp, 'readFile');
    try {
      for (let former = 100; former < 160; former++) expect(await store.endAllFor(former, 'revoked')).toBe(0);
      expect(await store.usersWithSessions()).toHaveProperty('size', 10);
      expect(reads).not.toHaveBeenCalled();
      // a session made by another store instance on the same folder is seen (read once)
      const other = createSessionStore({ dataDir, clock: fakeClock(), config: testConfig() });
      await other.create(200, {});
      reads.mockClear();
      expect((await store.usersWithSessions()).has(200)).toBe(true);
      expect(reads.mock.calls.length).toBe(1);
      expect(await store.endAllFor(3, 'revoked')).toBe(5);
      expect((await store.usersWithSessions()).has(3)).toBe(false);
    } finally {
      reads.mockRestore();
    }
  });

  describe('peek(publicId): preview access liveness, read without touching (spec §13.7 Preview access)', () => {
    it('unknown or malformed → null; a live session → its record, the file and lastUsedAt untouched', async () => {
      const { store, clock, ended } = setup();
      const { cookieValue, record } = await store.create(7, {});
      for (const id of ['', 'x', 'A'.repeat(22), '../../etc/passwd', 'ü'.repeat(22), 'A'.repeat(65)]) expect(await store.peek!(id), id).toBeNull();
      const before = fs.statSync(fileFor(cookieValue));
      const text = fs.readFileSync(fileFor(cookieValue), 'utf8');
      clock.advance(SESSION_TOUCH_MS * 3); // a get would write lastUsedAt now
      const r = await store.peek!(record.publicId);
      expect(r).toEqual(record);
      expect(r?.lastUsedAt).toBe(record.lastUsedAt);
      expect(fs.readFileSync(fileFor(cookieValue), 'utf8')).toBe(text);
      expect(fs.statSync(fileFor(cookieValue)).mtimeMs).toBe(before.mtimeMs);
      expect(ended).toEqual([]);
      // a get afterwards still touches it (peek moved nothing)
      expect((await store.get(cookieValue))?.lastUsedAt).toBe(clock.now());
    });

    it('an expired session → null, ended with onEnded(expired) once; an ended one → null', async () => {
      const { store, clock, ended } = setup();
      const a = await store.create(7, {});
      const b = await store.create(7, {});
      clock.advance(72 * HOUR);
      expect(await Promise.all([store.peek!(a.record.publicId), store.peek!(a.record.publicId)])).toEqual([null, null]);
      expect(await store.peek!(a.record.publicId)).toBeNull();
      expect(ended.map(([r, why]) => [r.publicId, why])).toEqual([[a.record.publicId, 'expired']]);
      expect(fs.existsSync(fileFor(a.cookieValue))).toBe(false);
      const fresh = await store.create(8, {});
      await store.end(fresh.record.publicId, 'logout');
      expect(await store.peek!(fresh.record.publicId)).toBeNull();
      expect(fs.existsSync(fileFor(b.cookieValue))).toBe(true); // b expired too, but nobody peeked it: untouched until swept
    });

    it('costs one in-memory look-up and at most one file read; after a restart, a folder listing once (as end does)', async () => {
      const clock = fakeClock();
      const first = setup(clock).store;
      const made = [];
      for (let i = 0; i < 20; i++) made.push(await first.create(i + 1, {}));
      const reads = vi.spyOn(fsp, 'readFile');
      const lists = vi.spyOn(fsp, 'readdir');
      try {
        for (const m of made) expect((await first.peek!(m.record.publicId))?.userId).toBe(m.record.userId);
        expect(reads.mock.calls.length).toBe(20);
        expect(lists).not.toHaveBeenCalled();
        // a restarted gateway: the first unseen id lists the folder once (reading what it has not seen), then one read each
        const second = setup(clock).store;
        reads.mockClear();
        expect((await second.peek!(made[3].record.publicId))?.publicId).toBe(made[3].record.publicId);
        expect(lists.mock.calls.length).toBe(1);
        reads.mockClear();
        lists.mockClear();
        for (const m of made) expect((await second.peek!(m.record.publicId))?.publicId).toBe(m.record.publicId);
        expect(reads.mock.calls.length).toBe(20);
        expect(lists).not.toHaveBeenCalled();
        // a session the hand-off's get saw is known without a listing
        const third = setup(clock).store;
        await third.get(made[5].cookieValue);
        reads.mockClear();
        lists.mockClear();
        expect((await third.peek!(made[5].record.publicId))?.publicId).toBe(made[5].record.publicId);
        expect([reads.mock.calls.length, lists.mock.calls.length]).toEqual([1, 0]);
      } finally {
        reads.mockRestore();
        lists.mockRestore();
      }
    });

    it('never resurrects a session ended meanwhile, and sees one another store instance made', async () => {
      const { store } = setup();
      for (let i = 0; i < 10; i++) {
        const { cookieValue, record } = await store.create(7, {});
        await Promise.all([store.peek!(record.publicId), store.end(record.publicId, 'logout'), store.peek!(record.publicId)]);
        expect(await store.peek!(record.publicId), `round ${i}`).toBeNull();
        expect(fs.existsSync(fileFor(cookieValue)), `round ${i}`).toBe(false);
      }
      const other = createSessionStore({ dataDir, clock: fakeClock(), config: testConfig() });
      const x = await other.create(9, {});
      expect((await store.peek!(x.record.publicId))?.userId).toBe(9);
    });
  });

  it('a session survives a gateway restart (files are the truth)', async () => {
    const clock = fakeClock();
    const first = setup(clock).store;
    const { cookieValue, record } = await first.create(7, {});
    const second = setup(clock).store;
    expect(await second.get(cookieValue)).toEqual(record);
    await second.end(record.publicId, 'admin');
    expect(await first.get(cookieValue)).toBeNull();
  });

  it('sweeps expired sessions of everyone', async () => {
    const { store, clock, ended } = setup();
    await store.create(7, {});
    await store.create(8, {});
    clock.advance(73 * HOUR);
    const fresh = await store.create(9, {});
    expect(await store.sweepExpired()).toBe(2);
    expect(ended.map(([, why]) => why)).toEqual(['expired', 'expired']);
    expect(fs.readdirSync(sessionsDir())).toEqual([path.basename(fileFor(fresh.cookieValue))]);
  });

  it('honours shorter configured lifetimes', async () => {
    const { store, clock } = setup(fakeClock(), { idleHours: 1, absoluteDays: 1, perUser: 2 });
    const { cookieValue } = await store.create(7, {});
    clock.advance(HOUR);
    expect(await store.get(cookieValue)).toBeNull();
    const x = await store.create(7, {});
    for (let i = 0; i < 30; i++) {
      clock.advance(HOUR - 1);
      await store.get(x.cookieValue);
    }
    expect(await store.get(x.cookieValue)).toBeNull();
    expect(DAY).toBeLessThan(30 * HOUR);
  });

  it('a listener that throws does not break the others', async () => {
    const { store, ended } = setup();
    store.onEnded(() => {
      throw new Error('listener bug');
    });
    const a = await store.create(7, {});
    await store.end(a.record.publicId, 'logout');
    expect(ended).toHaveLength(1);
  });
});

describe.skipIf(WIN)('sessions: the cap with equal timestamps — cloud mode is Linux-only (spec §13)', () => {
  it('never ends the session it just created', async () => {
    const { store, ended } = setup(fakeClock(), { idleHours: 72, absoluteDays: 14, perUser: 2 });
    for (let i = 0; i < 10; i++) {
      const { cookieValue } = await store.create(7, {});
      expect(await store.get(cookieValue), `round ${i}`).not.toBeNull();
    }
    expect(await store.list(7)).toHaveLength(2);
    expect(ended.map(([, why]) => why)).toEqual(Array(8).fill('cap'));
  });
});
