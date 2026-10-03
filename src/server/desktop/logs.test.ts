/**
 * The desktop logs (spec §14.5 Logs): `desktop-<yyyymmdd>.log` by the local date; step 1 removes the ones older than
 * 14 days (by the date in the name — a name that does not parse is kept, conservatively). The clock is injected.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../testSpawn';
import { desktopLogFile, expiredLogs, logDay, pruneDesktopLogs } from './logs';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

describe('desktop logs', () => {
  it('logDay: the local date of a log name, or null', () => {
    expect(logDay('desktop-20261003.log')).toEqual({ y: 2026, m: 10, d: 3 });
    for (const bad of ['desktop-2026103.log', 'desktop-20261332.log', 'desktop-20260230.log', 'other-20261003.log', 'desktop-20261003.log.bak', 'desktop-20261003.txt']) expect(logDay(bad), bad).toBeNull();
  });

  it('expiredLogs: more than 14 days before today (local dates, across months and a leap day)', () => {
    const now = new Date(2026, 9, 3, 0, 30); // 2026-10-03 00:30 local
    const names = ['desktop-20261003.log', 'desktop-20260919.log', 'desktop-20260918.log', 'desktop-20250101.log', 'desktop-20261004.log', 'notes.txt', 'desktop-x.log'];
    expect(expiredLogs(names, now)).toEqual(['desktop-20260918.log', 'desktop-20250101.log']);
    expect(expiredLogs(['desktop-20240216.log', 'desktop-20240215.log'], new Date(2024, 2, 1, 12))).toEqual(['desktop-20240215.log']); // 29 days in February 2024
    expect(expiredLogs(['desktop-20260930.log'], now, 2)).toEqual(['desktop-20260930.log']);
  });

  it('pruneDesktopLogs removes only expired desktop-*.log files; a missing folder is fine', async () => {
    const dir = await tmp('hlg-logs-');
    expect(await pruneDesktopLogs(path.join(dir, 'nope'), new Date(2026, 9, 3))).toEqual([]);
    for (const n of ['desktop-20261003.log', 'desktop-20260901.log', 'keep.txt']) await fsp.writeFile(path.join(dir, n), 'x');
    await fsp.mkdir(path.join(dir, 'desktop-20250101.log')); // a folder of that name is not a log file
    expect(await pruneDesktopLogs(dir, new Date(2026, 9, 3))).toEqual(['desktop-20260901.log']);
    expect(fs.readdirSync(dir).sort()).toEqual(['desktop-20250101.log', 'desktop-20261003.log', 'keep.txt']);
  });

  it('desktopLogFile: today\'s log in the folder', () => {
    expect(desktopLogFile('/h/desktop/logs', new Date(2026, 0, 5, 23, 59))).toBe(path.join('/h/desktop/logs', 'desktop-20260105.log'));
  });
});
