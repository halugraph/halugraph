/**
 * Derived data shared by several components (status bar, menu bar, problems, dialogs).
 * Pure functions over store data — use them inside `useStore(selector)` with care: selectors that
 * build new arrays should be wrapped with `useShallow` or computed with useMemo.
 */
import type { AgentPresence, CompileRecord, Diagnostic, DialogEntry, ServerState, StatusEntry } from '../../shared/types';

/** Statuses the agent/server marked busy. */
export function busyStatuses(server: ServerState | null): StatusEntry[] {
  return server ? server.statuses.filter((s) => s.state === 'busy') : [];
}

/** Statuses worth showing (everything except idle). */
export function visibleStatuses(server: ServerState | null): StatusEntry[] {
  return server ? server.statuses.filter((s) => s.state !== 'idle') : [];
}

/** Compiles that are queued or running. */
export function activeCompiles(server: ServerState | null): CompileRecord[] {
  return server ? server.compiles.filter((c) => c.state === 'queued' || c.state === 'running') : [];
}

/** The compile the user is waiting for: the running one, else the newest queued one (null when idle). */
export function currentCompile(server: ServerState | null): CompileRecord | null {
  const active = activeCompiles(server);
  return active.find((c) => c.state === 'running') ?? active[0] ?? null;
}

/** Any busy status or a queued/running compile → show the busy indicators. */
export function isBusy(server: ServerState | null): boolean {
  return busyStatuses(server).length > 0 || activeCompiles(server).length > 0;
}

/** UI validation ∪ server/agent diagnostics, de-duplicated by id (first wins). */
export function allProblems(validation: Diagnostic[], server: ServerState | null): Diagnostic[] {
  const seen = new Set<string>();
  const out: Diagnostic[] = [];
  for (const d of [...validation, ...(server?.diagnostics ?? [])]) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    out.push(d);
  }
  return out;
}

export interface ProblemCounts {
  errors: number;
  warnings: number;
  infos: number;
}

export function problemCounts(problems: Diagnostic[]): ProblemCounts {
  const c: ProblemCounts = { errors: 0, warnings: 0, infos: 0 };
  for (const p of problems) {
    if (p.severity === 'error') c.errors++;
    else if (p.severity === 'warning') c.warnings++;
    else c.infos++;
  }
  return c;
}

/** Open server dialogs, oldest first, split by whether the user postponed them ("Later"). */
export function splitDialogs(server: ServerState | null, hiddenIds: string[]): { visible: DialogEntry[]; hidden: DialogEntry[] } {
  const open = (server?.dialogs ?? [])
    .filter((d) => d.state === 'open')
    .slice()
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const hidden = new Set(hiddenIds);
  return { visible: open.filter((d) => !hidden.has(d.id)), hidden: open.filter((d) => hidden.has(d.id)) };
}

/** Full URL of the latest build preview (`<previewBaseUrl>latest/`). */
export function latestPreviewUrl(server: ServerState | null): string | null {
  if (!server) return null;
  const base = server.project.previewBaseUrl.replace(/\/*$/, '/');
  return `${base}latest/`;
}

export type PresenceKind = 'waiting' | 'connected' | 'none';

/** Agent presence for display: waiting (blocked in `wait`, ready for work), connected (busy), none. */
export function presenceOf(agent: AgentPresence | null | undefined): PresenceKind {
  if (agent?.waiting) return 'waiting';
  if (agent?.connected) return 'connected';
  return 'none';
}

/** Human label for the agent presence ("Agent waiting", "claude connected", "No agent"). */
export function presenceLabel(agent: AgentPresence | null | undefined): string {
  const kind = presenceOf(agent);
  if (kind === 'none') return 'No agent';
  return `${agent?.name?.trim() || 'Agent'} ${kind}`;
}
