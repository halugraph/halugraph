/**
 * Compile ids (spec §5.6) and the choice of `latest` (spec §13.13 What is published) — pure, so that the supervisor
 * can resolve a build from the compile records on disk without a project server, and the gateway and the UI can check
 * an id. The rule is `src/server/timestamp.ts`'s with the suffix bounded (`COMPILE_ID_RE`), and `newestSucceeded` is
 * the fallback of `CompileManager.latestBuild()` (`src/server/compiles.ts`); tests hold them equal. No Node or DOM
 * dependencies.
 */

/**
 * `YYYYMMDD-HHMMSS`, with `-2`, `-3` … on collision (never `-0`, `-1` or a leading zero). The suffix has at most 6
 * digits, so an id is at most 22 characters: `src/server/timestamp.ts` never makes a longer one (a million compiles in
 * one second), and published sites store the id in their index (a workspace could name a folder with a 200-digit
 * suffix; the site store must never hold text its own check refuses). Every id accepted here is one `timestamp.ts`
 * accepts.
 */
export const COMPILE_ID_RE = /^(\d{8}-\d{6})(?:-([2-9]|[1-9]\d{1,5}))?$/;

/** True when `id` is text in the compile id shape (safe as one path segment). */
export function isCompileIdText(id: unknown): id is string {
  return typeof id === 'string' && COMPILE_ID_RE.test(id);
}

/** Chronological order of compile ids (suffixes compare numerically: -2 < -10). */
export function compareCompileIdTexts(a: string, b: string): number {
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

/** The facts of a compile record (`compile.json`) that `newestSucceeded` reads. */
export interface CompileRecordFacts {
  id: string;
  state: string;
  finishedAt?: string;
}

/**
 * The id of the succeeded compile that finished last — `latest` as `/preview/latest/` means it after a restart: the
 * newest `finishedAt` (ISO text; a record without one counts as finished earliest), ties → the newer id. Records whose
 * id is no compile id, or whose `finishedAt` is present but not text, are ignored (they may come from a workspace).
 * null when none succeeded.
 */
export function newestSucceeded(records: readonly CompileRecordFacts[]): string | null {
  let best: { id: string; at: string } | null = null;
  for (const r of records) {
    if (r === null || typeof r !== 'object' || r.state !== 'succeeded' || !isCompileIdText(r.id)) continue;
    if (r.finishedAt !== undefined && typeof r.finishedAt !== 'string') continue;
    const at = r.finishedAt ?? '';
    if (!best || at > best.at || (at === best.at && compareCompileIdTexts(r.id, best.id) > 0)) best = { id: r.id, at };
  }
  return best ? best.id : null;
}
