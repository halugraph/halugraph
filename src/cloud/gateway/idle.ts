/**
 * Idle rules and the running-projects choice (spec §13.4) — pure.
 *
 * * **User activity** is seen by the gateway (trusted): a proxied request other than GET / HEAD, a client data
 *   frame on a proxied terminal WebSocket, a load of the project page (`WorkspaceManager.noteUserActivity`).
 * * **Workspace activity** is reported by the supervisor every 60 s (untrusted): terminal input or output, a
 *   queued or running compile, an agent request (other than hello / ping / wait …). An open but silent page
 *   (`uiClients`) is not activity.
 * * No activity of either kind for `idle.stop_after_min` → `idle`; no user activity for `idle.unattended_max_h`
 *   → `unattended`, whatever the workspace reports.
 *
 * Everything the supervisor sends is parsed defensively here: malformed values are ignored, times in the future
 * are clamped to now, and at most `MAX_PROJECTS` projects are looked at.
 */
import { isValidSlug } from '../../shared/cloudNames';

const MIN = 60_000;

/** A running project is "quiet" (may be stopped for another) after 5 minutes without WebSocket, compile or I/O. */
export const PROJECT_QUIET_MS = 5 * MIN;
/** Most projects of one supervisor answer the gateway looks at. */
export const MAX_PROJECTS = 1000;

export interface IdleInput {
  now: number;
  startedAt: number;
  lastUserActivityAt: number | null;
  lastWorkspaceActivityAt: number | null;
  stopAfterMin: number;
  unattendedMaxH: number;
}

export function idleDecision(i: IdleInput): 'idle' | 'unattended' | null {
  const lastUser = Math.max(i.startedAt, i.lastUserActivityAt ?? Number.NEGATIVE_INFINITY);
  const ws = i.lastWorkspaceActivityAt === null ? Number.NEGATIVE_INFINITY : Math.min(i.lastWorkspaceActivityAt, i.now);
  const lastAny = Math.max(lastUser, ws);
  if (i.now - lastUser >= i.unattendedMaxH * 60 * MIN) return 'unattended';
  if (i.now - lastAny >= i.stopAfterMin * MIN) return 'idle';
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** An ISO time from an untrusted answer → ms, clamped to `now`; null when absent or malformed. */
export function untrustedTime(v: unknown, now: number): number | null {
  if (typeof v !== 'string' || v.length > 40) return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return null;
  return Math.min(t, now);
}

export interface ProjectActivity {
  uiClients: number;
  compileActive: boolean;
  lastIoAt: number | null;
}

function projectsOf(answer: unknown): unknown[] {
  if (!isRecord(answer) || !Array.isArray(answer.projects)) return [];
  return answer.projects.slice(0, MAX_PROJECTS);
}

/** The latest workspace activity of a `SupervisorActivity` answer (untrusted), or null. */
export function workspaceActivityAt(answer: unknown, now: number): number | null {
  if (!isRecord(answer)) return null;
  let at: number | null = untrustedTime(answer.lastActivityAt, now);
  const take = (t: number | null) => {
    if (t !== null && (at === null || t > at)) at = t;
  };
  for (const p of projectsOf(answer)) {
    if (!isRecord(p) || !isRecord(p.activity)) continue;
    const a = p.activity;
    take(untrustedTime(a.lastIoAt, now));
    take(untrustedTime(a.lastAgentActivityAt, now));
    if (a.compileActive === true) take(now);
  }
  return at;
}

/** Per-project activity (by slug) of a `SupervisorActivity` answer (untrusted), for the LRU choice. */
export function projectActivityFromSupervisor(answer: unknown, now: number): Map<string, ProjectActivity> {
  const out = new Map<string, ProjectActivity>();
  for (const p of projectsOf(answer)) {
    if (!isRecord(p) || typeof p.slug !== 'string' || !isValidSlug(p.slug) || !isRecord(p.activity)) continue;
    const a = p.activity;
    const ui = typeof a.uiClients === 'number' && Number.isFinite(a.uiClients) && a.uiClients > 0 ? Math.floor(a.uiClients) : 0;
    out.set(p.slug, { uiClients: ui, compileActive: a.compileActive === true, lastIoAt: untrustedTime(a.lastIoAt, now) });
  }
  return out;
}

export interface RunningProjectInfo extends ProjectActivity {
  slug: string;
  /** Last time the gateway proxied anything for it (page, API, WebSocket). */
  lastUsedAt: number;
}

/**
 * The least recently used running project that had no proxied WebSocket, compile or terminal input / output for
 * 5 minutes, or null when none qualifies (the page then lists the running projects with Stop buttons, 409).
 */
export function chooseProjectToStop(projects: readonly RunningProjectInfo[], now: number, quietMs = PROJECT_QUIET_MS): string | null {
  let best: RunningProjectInfo | null = null;
  for (const p of projects) {
    if (p.uiClients > 0 || p.compileActive) continue;
    if (p.lastIoAt !== null && now - p.lastIoAt < quietMs) continue;
    if (now - p.lastUsedAt < quietMs) continue;
    if (best === null || p.lastUsedAt < best.lastUsedAt || (p.lastUsedAt === best.lastUsedAt && p.slug < best.slug)) best = p;
  }
  return best?.slug ?? null;
}
