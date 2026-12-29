/**
 * The compile card's view model (pure; spec §7.5 "compile updates"): what a card of the Agent timeline shows
 * for one compile — its header (graph, id, state, start time, duration), while it is live the progress and the
 * latest three agent updates (the newest marked) — while halugraph still prepares a queued compile (copies the
 * previous app into it, spec §5.6) the Compiles panel's *Preparing — copying the app of <prev>…* instead of
 * *Waiting for the agent…* —, once it ended its outcome (*Built in …*, *Failed after …* with
 * the last update and the problems still listed, *Cancelled after …*, *Deleted*), and the rows of
 * **Show details (N)**: every line of the compile except the server's done line, which the outcome shows.
 * *(background tasks, spec §6.6)* While an open task builds the compile its updates are also the compile's progress
 * text, so that text is left out when one of the shown updates says the same.
 */
import type { CompileState, LogEntry, LogLevel } from '../../../shared/types';
import { COMPILE_STATE_META, compileDurationMs, formatDuration, isPreparingCompile, preparingText, progressPercent } from '../compiles/model';
import type { CompileItem } from './timeline';

/** What a queued card without updates says. */
export const WAITING_TEXT = 'Waiting for the agent…';
/** How many agent updates a live card shows while collapsed. */
export const LATEST_UPDATES = 3;

export interface CompileRow {
  id: string;
  /** `update`: an agent line; `system`: a server line (muted). */
  kind: 'update' | 'system';
  text: string;
  level: LogLevel;
  at: number;
}

export type CompileOutcome =
  | { kind: 'succeeded' | 'failed'; head: string; summary?: string }
  | { kind: 'cancelled' | 'deleted'; head: string };

export interface CompileGroupView {
  compileId: string;
  /** The record's state; `deleted` without a record. */
  state: CompileState | 'deleted';
  live: boolean;
  /** "Compile of <graph>", or "Compile <id>" without a record. */
  title: string;
  graph?: string;
  stateLabel: string;
  /** "Compile of <graph> (<id>), <state>" — the card's accessible name. */
  ariaLabel: string;
  /** When it started (else was requested; without a record: its first line), ms. */
  startedAt: number;
  /** Running: so far; ended: in total; queued / deleted: null. */
  durationMs: number | null;
  /**
   * Running: the record's progress ("Compiling…" before the first `compile progress`); value in percent or null. No
   * text when a task builds the compile and a shown update already says it.
   */
  progress?: { text?: string; value: number | null };
  /** Queued and nothing from the agent yet: show WAITING_TEXT. */
  waiting: boolean;
  /** Queued while halugraph copies the previous app into it (`preparingFrom`): what the card says instead of WAITING_TEXT. */
  preparing?: string;
  /** Live: the latest agent updates, oldest first. */
  latest: CompileRow[];
  /** Live: the newest agent update (highlighted). */
  latestId?: string;
  outcome?: CompileOutcome;
  /** Failed: the last agent update before the done line (context for the failure). */
  lastUpdate?: CompileRow;
  /** Failed: problems reported for this compile that are still listed (0 = say nothing). */
  problems: number;
  /** Expanded: every line except the done line, oldest first. */
  rows: CompileRow[];
  /** The number shown in "Show details (N)". */
  detailsCount: number;
  /** Expanding shows a row the collapsed card does not. */
  showToggle: boolean;
}

function time(iso: string | undefined): number {
  if (!iso) return Number.NaN;
  return Date.parse(iso);
}

function row(e: LogEntry): CompileRow {
  return { id: e.id, kind: e.source === 'agent' ? 'update' : 'system', text: e.text, level: e.level, at: time(e.createdAt) };
}

/** "2 problems in the Problems panel"; null for none. */
export function problemsLabel(n: number): string | null {
  if (!(n > 0)) return null;
  return `${n} ${n === 1 ? 'problem' : 'problems'} in the Problems panel`;
}

/**
 * The card for one compile item of `buildTimeline`. `now` drives a running compile's duration; `problems` is
 * the number of current diagnostics with this `compileId`.
 */
export function compileGroupView(item: CompileItem, { now, problems }: { now: number; problems: number }): CompileGroupView {
  const rec = item.record;
  const state: CompileGroupView['state'] = rec ? rec.state : 'deleted';
  const live = item.live;
  const stateLabel = rec ? COMPILE_STATE_META[rec.state].label : 'Deleted';
  const title = rec ? `Compile of ${rec.graph}` : `Compile ${item.compileId}`;
  const rows = item.entries.filter((e) => e.id !== item.doneId).map(row);
  const updates = rows.filter((r) => r.kind === 'update');
  const first = item.entries.length > 0 ? time(item.entries[0].createdAt) : Number.NaN;
  const startedAt = rec ? time(rec.startedAt ?? rec.requestedAt) : first;
  const durationMs = rec && rec.state !== 'queued' ? compileDurationMs(rec, now) : null;

  const view: CompileGroupView = {
    compileId: item.compileId,
    state,
    live,
    title,
    ...(rec ? { graph: rec.graph } : {}),
    stateLabel,
    ariaLabel: `${title} (${item.compileId}), ${stateLabel}`,
    startedAt,
    durationMs,
    waiting: false,
    latest: [],
    problems: 0,
    rows,
    detailsCount: rows.length,
    showToggle: false,
  };

  let collapsed: CompileRow[] = [];
  if (live && rec) {
    view.latest = updates.slice(-LATEST_UPDATES);
    view.latestId = updates.at(-1)?.id;
    if (isPreparingCompile(rec)) view.preparing = preparingText(rec);
    view.waiting = rec.state === 'queued' && view.preparing === undefined && updates.length === 0;
    if (rec.state === 'running') {
      const text = rec.progress?.text || 'Compiling…';
      const said = item.task !== undefined && view.latest.some((r) => r.text.trim() === text.trim());
      view.progress = { ...(said ? {} : { text }), value: progressPercent(rec) };
    }
    collapsed = view.latest;
  } else {
    const took = durationMs === null ? '' : formatDuration(durationMs);
    if (!rec) view.outcome = { kind: 'deleted', head: 'Deleted' };
    else if (rec.state === 'succeeded') view.outcome = { kind: 'succeeded', head: took ? `Built in ${took}` : 'Built', ...(rec.summary ? { summary: rec.summary } : {}) };
    else if (rec.state === 'failed') {
      view.outcome = { kind: 'failed', head: took ? `Failed after ${took}` : 'Failed', ...(rec.summary ? { summary: rec.summary } : {}) };
      // the last agent update before the done line (lines written after it are not the context of the failure)
      const doneAt = item.doneId ? item.entries.findIndex((e) => e.id === item.doneId) : item.entries.length;
      const before = item.entries.slice(0, doneAt < 0 ? item.entries.length : doneAt).filter((e) => e.source === 'agent');
      const last = before.at(-1);
      if (last) view.lastUpdate = row(last);
      view.problems = problems > 0 ? problems : 0;
      collapsed = view.lastUpdate ? [view.lastUpdate] : [];
    } else if (rec.state === 'cancelled') view.outcome = { kind: 'cancelled', head: took ? `Cancelled after ${took}` : 'Cancelled' };
  }
  const shown = new Set(collapsed.map((r) => r.id));
  view.showToggle = rows.some((r) => !shown.has(r.id));
  return view;
}
