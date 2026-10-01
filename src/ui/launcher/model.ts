/**
 * Agent launcher model (spec §11 "Agent launcher") — pure: which options the launcher offers and in
 * what state, the per-project remembered choice (localStorage, bounded), the install / update commands,
 * the defensive parse of `GET /api/agents/available`, and the phase of a launch in progress (derived
 * from `ServerState.terminals` + the agent presence, so every placement shows the same progress).
 */
import type { AgentCli, AgentCliInfo, AgentPresence, TerminalAvailability, TerminalInfo } from '../../shared/types';
import { scopedKey } from '../state/storageScope';

/** What the launcher can start: an agent CLI in a terminal tab, or the manual instructions. */
export type LauncherChoice = AgentCli | 'manual';

export const AGENT_CLIS: readonly AgentCli[] = ['claude', 'codex'];
export const LAUNCHER_CHOICES: readonly LauncherChoice[] = ['claude', 'codex', 'manual'];

/** The names artists see. */
export const AGENT_LABEL: Record<AgentCli, string> = { claude: 'Claude Code', codex: 'Codex' };
export const CHOICE_LABEL: Record<LauncherChoice, string> = { ...AGENT_LABEL, manual: 'Manual instructions' };

// ---------------------------------------------------------------------------
// Terminals
// ---------------------------------------------------------------------------

export interface TerminalsView {
  available: boolean;
  reason?: string;
}

const GENERIC_UNAVAILABLE = 'This halugraph server cannot open terminals.';

/** Whether the server can open terminals (`ProjectInfo.terminal`); absent = a server without terminals. */
export function terminalsOf(project: { terminal?: TerminalAvailability } | null | undefined): TerminalsView {
  const t = project?.terminal;
  if (t?.available) return { available: true };
  const reason = typeof t?.reason === 'string' && t.reason.trim() ? t.reason.trim() : GENERIC_UNAVAILABLE;
  return { available: false, reason };
}

// ---------------------------------------------------------------------------
// CLI availability
// ---------------------------------------------------------------------------

/** checking = first check running · unknown = the check failed · ready / missing / outdated = what it found. */
export type CliStatus = 'checking' | 'unknown' | 'ready' | 'missing' | 'outdated';

export function cliStatus(info: AgentCliInfo | undefined, loading: boolean): CliStatus {
  if (!info) return loading ? 'checking' : 'unknown';
  if (!info.found) return 'missing';
  if (info.outdated) return 'outdated';
  return 'ready';
}

/**
 * The command that installs (missing) or updates (outdated) a CLI. npm works on every OS halugraph
 * runs on — halugraph itself runs on Node. The outdated-Codex command is the one of spec §11.
 */
export function installCommand(id: AgentCli, status: 'missing' | 'outdated'): string {
  if (id === 'codex') return 'npm i -g @openai/codex@latest';
  return status === 'outdated' ? 'npm install -g @anthropic-ai/claude-code@latest' : 'npm install -g @anthropic-ai/claude-code';
}

const isAgentCli = (v: unknown): v is AgentCli => v === 'claude' || v === 'codex';

/** The body of `GET /api/agents/available`, checked field by field (unknown ids and bad fields dropped). */
export function parseAgentsAvailable(body: unknown): AgentCliInfo[] {
  const list = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as { agents?: unknown }).agents : undefined;
  if (!Array.isArray(list)) throw new Error('malformed /api/agents/available response: no agents list');
  const byId = new Map<AgentCli, AgentCliInfo>();
  for (const raw of list as unknown[]) {
    if (typeof raw !== 'object' || raw === null) continue;
    const r = raw as Record<string, unknown>; // fields checked one by one below
    if (!isAgentCli(r.id) || typeof r.found !== 'boolean' || byId.has(r.id)) continue;
    const info: AgentCliInfo = { id: r.id, found: r.found };
    if (typeof r.version === 'string') info.version = r.version;
    if (typeof r.path === 'string') info.path = r.path;
    if (typeof r.outdated === 'boolean') info.outdated = r.outdated;
    if (typeof r.hint === 'string') info.hint = r.hint;
    byId.set(r.id, info);
  }
  return AGENT_CLIS.flatMap((id) => {
    const info = byId.get(id);
    return info ? [info] : [];
  });
}

/**
 * The option selected before the user picks one: Manual when terminals are off; else the remembered
 * choice (a remembered CLI that is missing now shows its install hint); else the first ready CLI
 * (Claude Code, then Codex); else Claude Code (with its install hint once the check is done).
 */
export function autoChoice(remembered: LauncherChoice | null, agents: readonly AgentCliInfo[] | null, terminalsAvailable: boolean): LauncherChoice {
  if (!terminalsAvailable) return 'manual';
  if (remembered) return remembered;
  const ready = AGENT_CLIS.find((id) => cliStatus(agents?.find((a) => a.id === id), false) === 'ready');
  return ready ?? 'claude';
}

/**
 * Why one click ("Do it for me", the status bar) cannot start the agent — in plain words, pointing at
 * the Agent panel's launcher, which shows what to do. null = it can start (or is still being checked).
 */
export function quickStartBlocker(choice: LauncherChoice, status: CliStatus | null, terminalsAvailable: boolean): string | null {
  if (!terminalsAvailable) return 'halugraph cannot open a terminal here. The Agent panel shows how to start the agent yourself.';
  if (choice === 'manual') return 'You chose to start the agent yourself. The Agent panel shows how.';
  switch (status) {
    case 'missing':
      return `${AGENT_LABEL[choice]} is not installed yet. The Agent panel shows how to install it.`;
    case 'outdated':
      return `${AGENT_LABEL[choice]} needs an update first. The Agent panel shows how.`;
    case 'unknown':
      return 'halugraph could not check which agents are installed. The Agent panel has more.';
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// The remembered choice (per project root, per browser)
// ---------------------------------------------------------------------------

export const LAUNCHER_KEY = 'halugraph.launcher.v1';
/** Projects remembered at most (the least recently chosen are forgotten). */
export const CHOICE_LIMIT = 50;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

const isChoice = (v: unknown): v is LauncherChoice => v === 'claude' || v === 'codex' || v === 'manual';

/** `[root, choice]` pairs, least recently chosen first (an array: object keys would reorder "123"). */
function readEntries(storage: StorageLike | null): [string, LauncherChoice][] {
  if (!storage) return [];
  try {
    const parsed: unknown = JSON.parse(storage.getItem(scopedKey(LAUNCHER_KEY)) ?? 'null');
    const projects = typeof parsed === 'object' && parsed !== null ? (parsed as { projects?: unknown }).projects : undefined;
    if (!Array.isArray(projects)) return [];
    return (projects as unknown[]).filter(
      (e): e is [string, LauncherChoice] => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && isChoice(e[1]),
    );
  } catch {
    return [];
  }
}

export function loadChoice(root: string | undefined, storage: StorageLike | null = defaultStorage()): LauncherChoice | null {
  if (root === undefined) return null;
  const hit = readEntries(storage).find(([r]) => r === root);
  return hit ? hit[1] : null;
}

export function saveChoice(root: string | undefined, choice: LauncherChoice, storage: StorageLike | null = defaultStorage()): void {
  if (root === undefined || !storage) return;
  const entries = readEntries(storage).filter(([r]) => r !== root);
  entries.push([root, choice]);
  try {
    storage.setItem(scopedKey(LAUNCHER_KEY), JSON.stringify({ projects: entries.slice(-CHOICE_LIMIT) }));
  } catch {
    // storage full or blocked: the choice just isn't remembered
  }
}

// ---------------------------------------------------------------------------
// Terminals of agents, and the phase of a launch
// ---------------------------------------------------------------------------

/** Agent terminals (optionally of one CLI): running ones first, newest first (the server lists oldest first). */
export function agentTerminals(terminals: readonly TerminalInfo[] | undefined, agent?: AgentCli): TerminalInfo[] {
  const list = (terminals ?? []).filter((t) => t.kind === 'agent' && (!agent || t.agent === agent)).reverse();
  return [...list.filter((t) => t.running), ...list.filter((t) => !t.running)];
}

/** A launch the user started from this browser tab. */
export interface LaunchPending {
  agent: AgentCli;
  /** ms (browser clock). */
  startedAt: number;
  /** Terminal ids that existed before the launch (so the new one can be told apart). */
  knownIds: readonly string[];
  /** An agent was already connected when the launch started (its hello cannot be told apart). */
  wasConnected: boolean;
  /** ms when the terminal feature's launch request finished (success or not); unset while it runs. */
  requestEndedAt?: number;
  /** The session the server created for this launch (the request's explicit result). */
  terminalId?: string;
  /**
   * Why the launch failed before a terminal opened: `error` = the request failed (the server's reason
   * is in a notification — e.g. 409 CLI missing / outdated, 409 too many terminals, 503 terminals off);
   * `busy` = another terminal was still opening (the terminal feature ignores repeats).
   */
  failure?: LaunchFailure;
}

/** Why a launch failed: see {@link LaunchPending.failure}; `gone` = its terminal closed at once, `timeout` = no answer. */
export type LaunchFailure = 'error' | 'busy' | 'gone' | 'timeout';

/** No terminal after this long → the launch failed (the terminal handler reported why). */
export const LAUNCH_OPEN_TIMEOUT_MS = 20_000;
/** The request ended but its terminal is not in the state after this long → it failed / was closed at once. */
export const LAUNCH_SETTLE_MS = 2500;
/** No hello after this long → probably waiting for the user (the trust dialog) in its terminal. */
export const LAUNCH_SLOW_HELLO_MS = 25_000;

export type LaunchPhase =
  | { phase: 'idle' }
  | { phase: 'opening' }
  | { phase: 'failed'; failure: LaunchFailure }
  | { phase: 'starting'; terminal: TerminalInfo; slow: boolean }
  | { phase: 'started'; terminal: TerminalInfo }
  | { phase: 'exited'; terminal: TerminalInfo }
  | { phase: 'connected'; terminal?: TerminalInfo };

export function launchPhase(pending: LaunchPending | null, terminals: readonly TerminalInfo[] | undefined, agent: AgentPresence | null | undefined, now: number): LaunchPhase {
  if (!pending) return { phase: 'idle' };
  if (pending.failure) return { phase: 'failed', failure: pending.failure };
  const list = terminals ?? [];
  let terminal: TerminalInfo | undefined;
  if (pending.terminalId !== undefined) {
    // the request said which session is ours
    terminal = list.find((t) => t.id === pending.terminalId);
  } else {
    // before the answer (a state broadcast can come first): the newest new terminal of this CLI
    const known = new Set(pending.knownIds);
    const mine = agentTerminals(list, pending.agent).filter((t) => !known.has(t.id));
    terminal = [...mine].sort((a, b) => list.indexOf(b) - list.indexOf(a))[0];
  }
  const hello = !!agent?.connected && !pending.wasConnected;
  if (hello) return terminal ? { phase: 'connected', terminal } : { phase: 'connected' };
  if (!terminal) {
    if (pending.requestEndedAt !== undefined && now - pending.requestEndedAt >= LAUNCH_SETTLE_MS) {
      return { phase: 'failed', failure: pending.terminalId !== undefined ? 'gone' : 'error' };
    }
    return now - pending.startedAt >= LAUNCH_OPEN_TIMEOUT_MS ? { phase: 'failed', failure: 'timeout' } : { phase: 'opening' };
  }
  if (!terminal.running) return { phase: 'exited', terminal };
  if (pending.wasConnected) return { phase: 'started', terminal };
  return { phase: 'starting', terminal, slow: now - pending.startedAt >= LAUNCH_SLOW_HELLO_MS };
}
