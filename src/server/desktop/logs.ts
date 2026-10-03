/**
 * The desktop logs (spec §14.5 Logs; installers): the launchers append every desktop start's output to
 * `<H>/desktop/logs/desktop-<yyyymmdd>.log`, named by the **local** date (`desktopLogName`, `src/shared/desktop.ts`).
 * A desktop start first removes the ones older than `LOG_KEEP_DAYS` (by the date in the name; a name that does not
 * parse, or anything but a file, is kept).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { LOG_KEEP_DAYS, desktopLogName } from '../../shared/desktop';

/** The local date of `desktop-<yyyymmdd>.log`, or null. */
export function logDay(name: string): { y: number; m: number; d: number } | null {
  const m = /^desktop-(\d{4})(\d{2})(\d{2})\.log$/.exec(name);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return { y, m: mo, d };
}

/** The log names of `names` more than `keepDays` calendar days before `now`'s local date. */
export function expiredLogs(names: readonly string[], now: Date, keepDays: number = LOG_KEEP_DAYS): string[] {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return names.filter((name) => {
    const day = logDay(name);
    if (!day) return false;
    const age = Math.round((today - new Date(day.y, day.m - 1, day.d).getTime()) / 86_400_000);
    return age > keepDays;
  });
}

/** Remove the expired logs of `logsDir` (step 1); the names removed. Never throws. */
export async function pruneDesktopLogs(logsDir: string, now: Date, keepDays: number = LOG_KEEP_DAYS): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fsp.readdir(logsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = entries.filter((e) => e.isFile()).map((e) => e.name);
  const removed: string[] = [];
  for (const name of expiredLogs(files, now, keepDays)) {
    try {
      await fsp.rm(path.join(logsDir, name));
      removed.push(name);
    } catch {
      // in use (Windows) or gone: the next start tries again
    }
  }
  return removed;
}

/** Today's log file in `logsDir`. */
export function desktopLogFile(logsDir: string, now: Date): string {
  return path.join(logsDir, desktopLogName(now));
}
