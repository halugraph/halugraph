/**
 * Agent launcher model (spec §11 "Agent launcher") — pure: which options the launcher offers and in
 * what state, the per-project remembered choice (localStorage, bounded), the install / update commands,
 * the defensive parse of `GET /api/agents/available`, and the phase of a launch in progress (derived
 * from `ServerState.terminals` + the agent presence, so every placement shows the same progress).
 *
 * *(OpenCode, spec §11.6)* Three CLIs: Claude Code, Codex, OpenCode (that order everywhere). A CLI the server's
 * list does not contain (an older server knows only `claude` and `codex`) is not offered once the list has
 * loaded (`offeredChoices`), and a remembered choice of it falls back to the automatic one. OpenCode's texts
 * (`OPENCODE_MODEL_NOTE`, `OPENCODE_TYPE_PROMPT`, `outdatedSentence`) live here so the docs tests can pin them.
 *
 * *(M7, zip; spec §11.6 Imported agent files)* On a hosted page, a project imported (from a `.zip` or from GitHub) with
 * agent files that differ from halugraph's own carries `agentFiles` in `GET /api/agents/available`
 * (`parseAgentFiles`); the launcher then replaces "It is your project, so choose …" with `agentFilesNote` and offers
 * **Hide this note**. A note, never a guard. Locally the field is ignored (the launcher checks `useHostedPage()`).
 */
import type { AgentFilesInfo } from '../../shared/api';
import { escapeSitePath } from '../../shared/sitePaths';
import type { AgentCli, AgentCliInfo, AgentPresence, TerminalAvailability, TerminalInfo } from '../../shared/types';
import { AGENT_FILES_LIMITS, asAgentFilesInfo } from '../../shared/zipRules';
import { scopedKey } from '../state/storageScope';

/** What the launcher can start: an agent CLI in a terminal tab, or the manual instructions. */
export type LauncherChoice = AgentCli | 'manual';

export const AGENT_CLIS: readonly AgentCli[] = ['claude', 'codex', 'opencode'];
export const LAUNCHER_CHOICES: readonly LauncherChoice[] = [...AGENT_CLIS, 'manual'];

/** The names artists see. */
export const AGENT_LABEL: Record<AgentCli, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };
export const CHOICE_LABEL: Record<LauncherChoice, string> = { ...AGENT_LABEL, manual: 'Manual instructions' };

/** One of the CLIs this UI knows (an own key of the list: never `constructor` & co.). */
export const isAgentCli = (v: unknown): v is AgentCli => typeof v === 'string' && (AGENT_CLIS as readonly string[]).includes(v);
/** One of the launcher's options. */
export const isChoice = (v: unknown): v is LauncherChoice => typeof v === 'string' && (LAUNCHER_CHOICES as readonly string[]).includes(v);

/**
 * *(OpenCode, spec §11.6)* The note in the trust-note slot for OpenCode (under Start, in the progress, the docs):
 * OpenCode asks no trust question, but it needs a model. `**…**` and `` `…` `` are rendered (bold lead, code).
 */
export const OPENCODE_MODEL_NOTE =
  '**Before the first start:** OpenCode asks no question, but it needs a model. Set one up once: type /connect in OpenCode, or run `opencode auth login` in a terminal tab. Until halugraph sees one, it starts OpenCode without the first prompt. Without a model of yours, OpenCode quietly uses a free trial model of OpenCode Zen, whose makers say they use this time to collect feedback and improve the model.';

// ---------------------------------------------------------------------------
// Imported agent files (M7, zip; spec §11.6, §13.15 Agent files) — hosted pages only
// ---------------------------------------------------------------------------

/** The button under the note: removes the project's agent-files record (`POST /api/agents/agent-files/dismiss`). */
export const AGENT_FILES_HIDE = 'Hide this note';
/** Tutorial step 10 (hosted) ends its trust sentence with this instead of "it is your project, so choose yes". */
export const AGENT_FILES_TUTORIAL = "this project was imported with agent files that differ from halugraph's own: read the Agent panel's note before you choose yes";

const AGENT_FILES_FROM: Record<NonNullable<AgentFilesInfo['source']>, string> = { upload: 'from a .zip', github: 'from GitHub' };
/** The option each trust question offers (the same words as the local notes). */
const TRUST_OPTION: Record<'claude' | 'codex', string> = { claude: 'Yes, I trust this folder', codex: '1. Trust and continue' };
const DECIDE = 'They decide what your agent may run without asking. Choose ';
const ONLY_IF = ' only if you trust them — for example, because you changed them yourself.';
const OPENCODE_LOADS = 'OpenCode loads them as it starts, without asking, and they decide what it may run. Start it only if you trust them — for example, because you changed them yourself.';
const UNKNOWN_FIRST = "halugraph could not read which of this project's agent files differ from its own.";

/** `GET /api/agents/available`'s `agentFiles`, shape-checked (`asAgentFilesInfo`); null without one, or with nothing to say. */
export function parseAgentFiles(body: unknown): AgentFilesInfo | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const info = asAgentFilesInfo((body as { agentFiles?: unknown }).agentFiles);
  if (!info || (!info.unknown && info.count === 0)) return null;
  return info;
}

/**
 * The note in parts (the paths escaped, each shown as one code span): `lead` + paths + ", and N more" + `afterPaths`,
 * then `text`, then `option` in bold, then `end`.
 */
export interface AgentFilesNote {
  lead: string;
  paths: string[];
  more: number;
  /** "." after the path list ("" for the unknown variant, whose lead is a whole sentence). */
  afterPaths: string;
  text: string;
  /** Claude Code's or Codex's option (bold); absent for OpenCode. */
  option?: string;
  end: string;
}

export function agentFilesNote(cli: AgentCli, info: AgentFilesInfo): AgentFilesNote {
  const rest = cli === 'opencode' ? { text: OPENCODE_LOADS, end: '' } : { text: DECIDE, option: TRUST_OPTION[cli], end: ONLY_IF };
  if (info.unknown) return { lead: UNKNOWN_FIRST, paths: [], more: 0, afterPaths: '', ...rest, text: ` ${rest.text}` };
  const count = Math.max(info.count, info.changed.length);
  const paths = info.changed.slice(0, AGENT_FILES_LIMITS.notePaths).map((p) => escapeSitePath(p));
  const from = info.source ? ` ${AGENT_FILES_FROM[info.source]}` : '';
  return { lead: `This project was imported${from} with agent files that differ from halugraph's own: `, paths, more: Math.max(0, count - paths.length), afterPaths: '.', ...rest, text: ` ${rest.text}` };
}

/** The note as one string — paths in backticks, the option in `**bold**` (tests and docs). */
export function agentFilesNoteText(cli: AgentCli, info: AgentFilesInfo): string {
  const n = agentFilesNote(cli, info);
  const more = n.more > 0 ? `, and ${n.more} more` : '';
  return `${n.lead}${n.paths.map((p) => `\`${p}\``).join(', ')}${more}${n.afterPaths}${n.text}${n.option ? `**${n.option}**` : ''}${n.end}`;
}

/** *(OpenCode)* The launch progress when OpenCode started without the first prompt (`AgentCliInfo.firstPrompt: false`); the prompt follows, with a copy button. */
export const OPENCODE_TYPE_PROMPT = 'OpenCode started without the first prompt. Set up a model in it (type /connect), then type:';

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
  // *(OpenCode)* npm runs its install script, which picks the platform's program (not pnpm, not --ignore-scripts)
  if (id === 'opencode') return 'npm i -g opencode-ai@latest';
  return status === 'outdated' ? 'npm install -g @anthropic-ai/claude-code@latest' : 'npm install -g @anthropic-ai/claude-code';
}

/**
 * What the launcher says about an outdated CLI, before the update command (spec §11.6 Launcher UI). Codex: the
 * 2025 TypeScript CLI; *(OpenCode)* `opencode` 0.x — a pre-1.0 OpenCode or the archived Go program of that name —
 * or an install without its install script. `` `…` `` is shown as code.
 */
export function outdatedSentence(id: AgentCli, version?: string): string {
  const v = version?.trim() ? ` (${version.trim()})` : '';
  switch (id) {
    case 'codex':
      return `This is the old 2025 Codex${v}: it cannot follow AGENTS.md. Update it in a terminal:`;
    case 'opencode':
      return `This \`opencode\`${v} is an old or different program, or its installation did not finish: halugraph cannot use it. Install OpenCode again in a terminal:`;
    default:
      return `This ${AGENT_LABEL[id] ?? 'agent'}${v} is too old for halugraph. Update it in a terminal:`;
  }
}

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
    if (typeof r.firstPrompt === 'boolean') info.firstPrompt = r.firstPrompt;
    byId.set(r.id, info);
  }
  return AGENT_CLIS.flatMap((id) => {
    const info = byId.get(id);
    return info ? [info] : [];
  });
}

/**
 * *(OpenCode)* The options the launcher lists, in its order: every one until the server's list has loaded
 * (`loaded`: a check succeeded at least once); then only the CLIs that list contains, and Manual. An older server
 * knows only `claude` and `codex`, so it gets no OpenCode row. A loaded list with nothing usable in it (empty)
 * keeps every option rather than leave Manual alone (their states then read "Unknown").
 */
export function offeredChoices(agents: readonly AgentCliInfo[] | null, loaded: boolean): LauncherChoice[] {
  if (!loaded || !agents || agents.length === 0) return [...LAUNCHER_CHOICES];
  return LAUNCHER_CHOICES.filter((c) => c === 'manual' || agents.some((a) => a.id === c));
}

/**
 * The option selected before the user picks one: Manual when terminals are off; else the remembered
 * choice (a remembered CLI that is missing now shows its install hint; *(OpenCode)* one the server does not
 * list at all — an older server — is not offered and falls back); else the first ready CLI (Claude Code, then
 * Codex, then OpenCode); else Claude Code (with its install hint once the check is done).
 */
export function autoChoice(remembered: LauncherChoice | null, agents: readonly AgentCliInfo[] | null, terminalsAvailable: boolean): LauncherChoice {
  if (!terminalsAvailable) return 'manual';
  if (remembered && offeredChoices(agents, agents !== null).includes(remembered)) return remembered;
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
  /**
   * *(OpenCode)* false: the launch line carries no first prompt (`AgentCliInfo.firstPrompt` at Start; checked
   * once more right after the launch, as the server checks again at launch time) — the progress says what to
   * type. Absent: it does.
   */
  firstPrompt?: false;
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
