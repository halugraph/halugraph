/**
 * Compile ids: local-time timestamps `YYYYMMDD-HHMMSS`, with `-2`, `-3` … on collision (spec §5.6).
 */

const COMPILE_ID_RE = /^(\d{8}-\d{6})(?:-([2-9]|[1-9]\d+))?$/;

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

/** Local time as `YYYYMMDD-HHMMSS`. Throws on an invalid Date. */
export function formatTimestamp(date: Date): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new Error('formatTimestamp: invalid date');
  return (
    `${pad(date.getFullYear(), 4)}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/**
 * A fresh compile id for `date`: the timestamp itself, or the first of `-2`, `-3` … for which
 * `exists(id)` is false.
 */
export function compileId(date: Date, exists: (id: string) => boolean): string {
  const base = formatTimestamp(date);
  if (!exists(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!exists(candidate)) return candidate;
  }
}

/** True when `id` has the compile id shape (safe to use as a single path segment). */
export function isCompileId(id: string): boolean {
  return typeof id === 'string' && COMPILE_ID_RE.test(id);
}

/** Chronological order of compile ids (suffixes compare numerically: -2 < -10). */
export function compareCompileIds(a: string, b: string): number {
  const ma = COMPILE_ID_RE.exec(a);
  const mb = COMPILE_ID_RE.exec(b);
  const ba = ma ? ma[1] : a;
  const bb = mb ? mb[1] : b;
  if (ba !== bb) return ba < bb ? -1 : 1;
  const na = ma?.[2] ? Number(ma[2]) : 1;
  const nb = mb?.[2] ? Number(mb[2]) : 1;
  if (na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}
