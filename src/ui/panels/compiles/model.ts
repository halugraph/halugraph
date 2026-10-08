/**
 * Pure helpers about compile records shared by the Compiles, Preview and Welcome panels: preview URLs
 * (always derived from ProjectInfo.previewBaseUrl + CompileRecord.previewUrl, so previews may live on
 * another origin), durations, folders, state metadata and filters; *(agent compiles)* the Agent chip's tooltip.
 */
import type { CompileRecord, CompileState } from '../../../shared/types';
import { joinNativePath, osFamilyOf } from '../../../shared/shellCommands';
import { safeHttpUrl } from '../../state/safeUrl';

/** Chip color names understood by MUI `Chip color`. */
export type StateColor = 'default' | 'info' | 'primary' | 'success' | 'error' | 'warning';

export const COMPILE_STATE_META: Record<CompileState, { label: string; color: StateColor; description: string }> = {
  queued: { label: 'Queued', color: 'warning', description: 'Waiting for the agent to pick it up' },
  running: { label: 'Running', color: 'info', description: 'The agent is building the app' },
  succeeded: { label: 'Succeeded', color: 'success', description: 'The build is ready to preview' },
  failed: { label: 'Failed', color: 'error', description: 'The agent could not build the app' },
  cancelled: { label: 'Cancelled', color: 'default', description: 'Cancelled before it finished' },
};

export type CompileFilter = 'all' | 'active' | 'succeeded' | 'failed' | 'cancelled';

export const COMPILE_FILTERS: ReadonlyArray<{ id: CompileFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'succeeded', label: 'Succeeded' },
  { id: 'failed', label: 'Failed' },
  { id: 'cancelled', label: 'Cancelled' },
];

/**
 * *(agent compiles, spec §7.5)* The **Agent** chip's tooltip for a compile the agent requested: `Requested by the
 * agent: <reason>` (`Requested by the agent` without one), then `For: <requestMessage>` when there is one. Null for a
 * compile the artist requested (no chip).
 */
export function agentRequestLines(c: CompileRecord): string[] | null {
  if (c.requestedBy !== 'agent') return null;
  return [c.requestReason ? `Requested by the agent: ${c.requestReason}` : 'Requested by the agent', ...(c.requestMessage ? [`For: ${c.requestMessage}`] : [])];
}

/** Queued or running. */
export function isActiveCompile(c: CompileRecord): boolean {
  return c.state === 'queued' || c.state === 'running';
}

function matches(c: CompileRecord, filter: CompileFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'active') return isActiveCompile(c);
  return c.state === filter;
}

/** Records matching a filter, in the given order (the server sends newest first). */
export function filterCompiles(list: CompileRecord[], filter: CompileFilter): CompileRecord[] {
  return list.filter((c) => matches(c, filter));
}

/** Number of records per filter (for the filter chips). */
export function countByFilter(list: CompileRecord[]): Record<CompileFilter, number> {
  const out: Record<CompileFilter, number> = { all: 0, active: 0, succeeded: 0, failed: 0, cancelled: 0 };
  for (const c of list) for (const f of COMPILE_FILTERS) if (matches(c, f.id)) out[f.id]++;
  return out;
}

/** Records whose build can be previewed, newest first. */
export function succeededCompiles(list: CompileRecord[]): CompileRecord[] {
  return list.filter((c) => c.state === 'succeeded');
}

function withSlash(base: string): string {
  return base.replace(/\/*$/, '/');
}

/**
 * Absolute preview URL of a succeeded compile: its `previewUrl` resolved against the preview base
 * (`/preview/<id>/` today; previews may move to their own origin), or `<base><id>/` when the record
 * has none. Null for builds that did not succeed, and *(M7)* for anything that is not an http(s) URL (in the
 * cloud the record and the base come from the untrusted workspace: `safeHttpUrl`).
 */
export function compilePreviewUrl(rec: CompileRecord, previewBaseUrl: string): string | null {
  if (rec.state !== 'succeeded') return null;
  if (safeHttpUrl(previewBaseUrl) === null) return null;
  const base = withSlash(previewBaseUrl);
  const rel = rec.previewUrl ?? `${encodeURIComponent(rec.id)}/`;
  let url: string;
  try {
    url = new URL(rel, base).href;
  } catch {
    url = rec.previewUrl ?? `${base}${encodeURIComponent(rec.id)}/`;
  }
  return safeHttpUrl(url);
}

function parseTime(iso: string | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/**
 * How long a compile took (finished) or has been going (running: since start; queued: since the
 * request). Null when unknown. Never negative.
 */
export function compileDurationMs(rec: CompileRecord, now: number): number | null {
  const requested = parseTime(rec.requestedAt);
  const started = parseTime(rec.startedAt) ?? requested;
  if (started === null) return null;
  let end: number | null;
  let from = started;
  if (rec.state === 'running') end = now;
  else if (rec.state === 'queued') {
    end = now;
    from = requested ?? started;
  } else end = parseTime(rec.finishedAt);
  if (end === null) return null;
  return Math.max(0, end - from);
}

/** "0 s", "42 s", "3 min 5 s", "1 h 2 min". Empty for non-finite input. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return m > 0 ? `${h} h ${m} min` : `${h} h`;
  if (m > 0) return s > 0 ? `${m} min ${s} s` : `${m} min`;
  return `${s} s`;
}

/**
 * Absolute (or project-relative when the root is unknown) folder of a compile, with the separator of the
 * server's OS (`ProjectInfo.platform`; guessed from the root when an older server does not send it).
 */
export function compileFolder(root: string | undefined | null, id: string, platform?: string): string {
  if (!root) return `agents/compiles/${id}`;
  return joinNativePath(osFamilyOf({ platform, root }), root, 'agents', 'compiles', id);
}

/** Determinate progress in percent (0–100), or null when the agent reported none. */
export function progressPercent(rec: CompileRecord): number | null {
  const v = rec.progress?.value;
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.round(Math.min(1, Math.max(0, v)) * 100);
}

/** `20260928-120000[-N]` → [stamp, N] (N = 1 without a suffix); other ids → [id, 1]. */
function idKey(id: string): [string, number] {
  const m = /^(\d{8}-\d{6})(?:-(\d+))?$/.exec(id);
  return m ? [m[1], m[2] ? Number(m[2]) : 1] : [id, 1];
}

/** Compile ids in time order (numeric suffixes: `…-2` < `…-10`), like the server. */
function compareIds(a: string, b: string): number {
  const [sa, na] = idKey(a);
  const [sb, nb] = idKey(b);
  if (sa !== sb) return sa < sb ? -1 : 1;
  if (na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The compile whose build `/preview/latest/` serves: the succeeded one that finished last (ties: the
 * later id) — the server's CompileManager.latestBuild. Not simply the newest id: an older compile
 * can finish after a newer one. Null when nothing succeeded.
 */
export function latestServedCompile(list: readonly CompileRecord[]): CompileRecord | null {
  let best: CompileRecord | null = null;
  for (const c of list) {
    if (c.state !== 'succeeded') continue;
    if (!best) {
      best = c;
      continue;
    }
    const [a, b] = [c.finishedAt ?? '', best.finishedAt ?? ''];
    if (a > b || (a === b && compareIds(c.id, best.id) > 0)) best = c;
  }
  return best;
}

/**
 * Identity of the build currently served as `latest` (the succeeded compile that finished last).
 * Changes exactly when a new build succeeds — the Preview panel reloads on that.
 */
export function latestBuildStamp(list: CompileRecord[]): string {
  const best = latestServedCompile(list);
  return best ? `${best.id}@${best.finishedAt ?? ''}` : '';
}

// ---------------------------------------------------------------------------
// Seeded compile folders + deleting compiles (spec §5.6)
// ---------------------------------------------------------------------------

/** Queued while halugraph copies the previous compile's app into it (its agent event comes after). */
export function isPreparingCompile(c: CompileRecord): boolean {
  return c.state === 'queued' && typeof c.preparingFrom === 'string' && c.preparingFrom !== '';
}

/** What a compile being prepared says (the Compiles panel's row, the Agent panel's compile card). */
export function preparingText(c: Pick<CompileRecord, 'preparingFrom'>): string {
  return `Preparing — copying the app of ${c.preparingFrom}…`;
}

/**
 * Why a compile cannot be deleted right now (the server answers 409 for the same reasons), or null when
 * it can: active compiles (cancel them first), the build served as `latest`, a compile whose app is
 * being copied into a new compile, and the compile a still-active compile was seeded from (the server
 * also refuses the unseeded `previous` of an active compile, which the list does not show).
 */
export function deleteBlockReason(c: CompileRecord, list: readonly CompileRecord[]): string | null {
  if (isPreparingCompile(c)) return 'Still being prepared — cancel it first';
  if (isActiveCompile(c)) return `Still ${c.state} — cancel it first`;
  if (latestServedCompile(list)?.id === c.id) return 'This is the latest build (what Preview shows as latest) — compile again first';
  const copying = list.find((o) => isPreparingCompile(o) && o.preparingFrom === c.id);
  if (copying) return `Its app is being copied into compile ${copying.id} — try again in a moment`;
  const user = list.find((o) => isActiveCompile(o) && o.seededFrom === c.id);
  if (user) return `Compile ${user.id} builds on it and is still ${user.state} — delete it once that one has finished`;
  return null;
}

/** Default number of successful builds "Delete old compiles…" keeps. */
export const KEEP_SUCCEEDED_DEFAULT = 5;

/**
 * What "Delete old compiles…" removes: every deletable compile (see deleteBlockReason) except the
 * newest `keep` succeeded ones (newest by id = request time, the list order). Failed and cancelled
 * compiles go too. Newest first.
 */
export function oldCompilesToDelete(list: readonly CompileRecord[], keep = KEEP_SUCCEEDED_DEFAULT): CompileRecord[] {
  const sorted = [...list].sort((a, b) => compareIds(b.id, a.id));
  const kept = new Set(
    sorted
      .filter((c) => c.state === 'succeeded')
      .slice(0, Math.max(0, Math.floor(keep)))
      .map((c) => c.id),
  );
  return sorted.filter((c) => !kept.has(c.id) && deleteBlockReason(c, list) === null);
}

/** "5" → 5; blank → the default; anything else (negative, fractional, text) → null. */
export function parseKeepCount(text: string | undefined): number | null {
  const t = (text ?? '').trim();
  if (t === '') return KEEP_SUCCEEDED_DEFAULT;
  if (!/^\d{1,4}$/.test(t)) return null;
  return Number(t);
}
