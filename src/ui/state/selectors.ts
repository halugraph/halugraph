/**
 * Derived data shared by several components (status bar, menu bar, problems, dialogs).
 * Pure functions over store data — use them inside `useStore(selector)` with care: selectors that
 * build new arrays should be wrapped with `useShallow` or computed with useMemo.
 */
import { NO_AGENT_TITLE } from '../../shared/types';
import type { AgentPresence, AgentTask, CompileRecord, Diagnostic, DialogEntry, DialogKind, ServerState, StatusEntry } from '../../shared/types';
import { safeHttpUrl } from './safeUrl';

export { safeHttpUrl };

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

/** *(background tasks, spec §6.6)* The tasks still open: running, or blocked by a question (oldest first; [] from an older server). */
export function openTasks(server: Pick<ServerState, 'tasks'> | null): AgentTask[] {
  return (server?.tasks ?? []).filter((t) => t.state === 'running' || t.state === 'blocked');
}

/** "1 task", "2 tasks". */
export function tasksLabel(n: number): string {
  return `${n} ${n === 1 ? 'task' : 'tasks'}`;
}

/** "2 tasks", and with blocked ones "2 tasks, 1 needs an answer". */
export function tasksLine(tasks: readonly { state: string }[], where = ''): string {
  const blocked = tasks.filter((t) => t.state === 'blocked').length;
  return `${tasksLabel(tasks.length)}${where}${blocked ? `, ${blocked} ${blocked === 1 ? 'needs' : 'need'} an answer` : ''}`;
}

/** Any busy status, a queued/running compile or a running background task → show the busy indicators. */
export function isBusy(server: ServerState | null): boolean {
  return busyStatuses(server).length > 0 || activeCompiles(server).length > 0 || openTasks(server).some((t) => t.state === 'running');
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

/** *(Agent says, spec §6.3)* How a dialog is shown: `say` only when it says so; absent (an older server) → a question. */
export function dialogKind(d: Pick<DialogEntry, 'kind'>): DialogKind {
  return d.kind === 'say' ? 'say' : 'ask';
}

/**
 * *(Agent says, spec §7.6)* The waiting (postponed) dialogs as the status bar names them: "1 question", "2 messages",
 * "1 question · 1 message" (`''` for none).
 */
export function waitingDialogs(dialogs: Pick<DialogEntry, 'kind'>[]): { questions: number; messages: number; label: string } {
  const messages = dialogs.filter((d) => dialogKind(d) === 'say').length;
  const questions = dialogs.length - messages;
  const parts: string[] = [];
  if (questions) parts.push(`${questions} ${questions === 1 ? 'question' : 'questions'}`);
  if (messages) parts.push(`${messages} ${messages === 1 ? 'message' : 'messages'}`);
  return { questions, messages, label: parts.join(' · ') };
}

/**
 * The focused graph editor's graph while that graph exists, else null. `activeGraph` names the focused
 * graph TAB, and a tab stays when its graph's file is deleted or renamed outside halugraph (spec §7.2: it
 * shows "Graph not found", and the graph again if the file comes back). Anything that acts on the graph —
 * the agent message context, quick prompts, "Compile active graph" — uses this instead.
 */
export function liveActiveGraph(s: { activeGraph: string | null; graphs: Readonly<Record<string, unknown>> }): string | null {
  return s.activeGraph !== null && Object.hasOwn(s.graphs, s.activeGraph) ? s.activeGraph : null;
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const isLoopback = (host: string) => LOOPBACK_HOSTS.has(host.toLowerCase()) || /^127\./.test(host);

/** The page's hostname ('' where there is no window, e.g. tests of pure code). */
function pageHostname(): string {
  return typeof window !== 'undefined' ? window.location.hostname : '';
}

/**
 * The preview base URL as this browser must use it. The server announces its own view
 * (`http://127.0.0.1:<previewPort>/preview/`); when the UI was opened from another machine
 * (`--host 0.0.0.0`, page host e.g. 192.168.1.5) that loopback name would point at the viewer's own
 * computer — so a loopback preview host is replaced by the page's hostname when the page is not on
 * loopback itself. Anything else (relative, unparsable, non-loopback) is returned unchanged.
 */
export function resolvePreviewBase(previewBaseUrl: string, pageHost: string = pageHostname()): string {
  if (!pageHost || isLoopback(pageHost)) return previewBaseUrl;
  let url: URL;
  try {
    url = new URL(previewBaseUrl);
  } catch {
    return previewBaseUrl;
  }
  if (!isLoopback(url.hostname) || url.hostname === pageHost) return previewBaseUrl;
  url.hostname = pageHost;
  return url.href;
}

/**
 * The resolved preview base of `server` (see resolvePreviewBase), or null without a server state. *(M7)* Null too
 * when it is not an http(s) URL: in the cloud it comes from the (untrusted) workspace and ends up in iframes and
 * links on the main origin (`safeHttpUrl`).
 */
export function previewBaseOf(server: ServerState | null, pageHost?: string): string | null {
  if (!server || typeof server.project.previewBaseUrl !== 'string') return null;
  return safeHttpUrl(resolvePreviewBase(server.project.previewBaseUrl, pageHost));
}

/** Full URL of the latest build preview (`<previewBaseUrl>latest/`, resolved for this browser). */
export function latestPreviewUrl(server: ServerState | null, pageHost?: string): string | null {
  const base = previewBaseOf(server, pageHost);
  return base === null ? null : `${base.replace(/\/*$/, '/')}latest/`;
}

export type PresenceKind = 'waiting' | 'connected' | 'none';

/** Agent presence for display: waiting (blocked in `wait`, ready for work), connected (busy), none. */
export function presenceOf(agent: AgentPresence | null | undefined): PresenceKind {
  if (agent?.waiting) return 'waiting';
  if (agent?.connected) return 'connected';
  return 'none';
}

/**
 * What the UI says about the connected agent (spec §7.1): always "agent", never the name of the program. The user may have
 * chosen halugraph AI, and the name an agent gives can be wrong. `AgentPresence.name` is for diagnosis and the instructions.
 */
export const AGENT_CONNECTED = 'Agent connected';
/** An agent in a terminal halugraph does not know, once it counts as gone (never that it is gone). */
export const NOTHING_HEARD = 'Nothing heard from the agent for a while';

const PRESENCE_LABEL: Readonly<Record<PresenceKind, string>> = { waiting: 'Agent waiting', connected: AGENT_CONNECTED, none: 'No agent' };
const PRESENCE_TITLE: Readonly<Record<PresenceKind, string>> = { waiting: 'Agent is ready', connected: 'Agent is working', none: NO_AGENT_TITLE };

/** The short label of the agent presence: the menu bar's chip, the status bar. */
export const presenceLabel = (agent: AgentPresence | null | undefined): string => PRESENCE_LABEL[presenceOf(agent)];

/** The agent presence as a title: the Agent panel, Welcome, the line below the plain chat. */
export const presenceTitle = (agent: AgentPresence | null | undefined): string => PRESENCE_TITLE[presenceOf(agent)];
