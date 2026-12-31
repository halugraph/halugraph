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
 *
 * *(halugraph AI, spec §13.17 The launcher)* On a hosted page whose OpenCode entry carries `halugraphAi` and whose
 * gateway says `me.ai` (`halugraphAiOffered`), OpenCode gets a sub-choice "Model for OpenCode": **halugraph AI** or
 * **Your own AI** (`AiChoice`; preselected by `aiPreselection`, remembered per project at Start under
 * `halugraph.launcher.ai.v1`, `loadAiChoice` / `saveAiChoice`). One-click starts go through `opencodeQuickChoice`: they
 * start halugraph AI only when it is the remembered choice and offered now. Its automatic start is `autoStart.ts`. `aiStoppedOf` says when halugraph AI
 * stopped a running OpenCode. Where the site lists several Gemini models the user also chooses one (`aiModelsOffered`, `loadAiModel`).
 * *(the local model)* Where the gateway says `me.ai.local`, that model stands last beside them (`aiModelsChosen`): never preselected, remembered
 * apart (`loadAiLocal`), and never exchanged for a Gemini model or the other way round without the user's choice. The texts (`HALUGRAPH_AI_NOTE`, …) are pinned here; budget and refusal texts come
 * from `src/shared/halugraphAi.ts`. "halugraph AI" is always written with a lower-case "halugraph".
 */
import { AGENT_LABEL, BRAND, mayName, say } from '../brand';
import { OFFERED_META, type AgentFilesInfo } from '../../shared/api';
import type { CloudAiInfo, CloudAiLocal, CloudAiModel, CloudMeResponse } from '../../shared/cloudApi';
import { formatUsd, geminiDisplayName, isAiLocalModel, isAiLocalNamed, isAiModel, isAiModelList, type AiRefusalCode } from '../../shared/halugraphAi';
import { OFFERED_AI_NAMES, parseOffer, type AgentOffer, type OfferedAi } from '../../shared/offeredAgents';
import { escapeSitePath } from '../../shared/sitePaths';
import type { AgentCli, AgentCliInfo, AgentPresence, TerminalAvailability, TerminalInfo } from '../../shared/types';
import { AGENT_FILES_LIMITS, asAgentFilesInfo } from '../../shared/zipRules';
import { scopedKey } from '../state/storageScope';

/** What the launcher can start: an agent CLI in a terminal tab, or the manual instructions. */
export type LauncherChoice = AgentCli | 'manual';

export const AGENT_CLIS: readonly AgentCli[] = ['claude', 'codex', 'opencode'];
export const LAUNCHER_CHOICES: readonly LauncherChoice[] = [...AGENT_CLIS, 'manual'];

/** The names artists see. */
export { AGENT_LABEL };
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
  say('**Before the first start:** OpenCode asks no question, but it needs a model. Set one up once: type /connect in OpenCode, or run `opencode auth login` in a terminal tab. Until halugraph sees one, it starts OpenCode without the first prompt. Without a model of yours, OpenCode quietly uses a free trial model of OpenCode Zen, whose makers say they use this time to collect feedback and improve the model.');

// ---------------------------------------------------------------------------
// Imported agent files (M7, zip; spec §11.6, §13.15 Agent files) — hosted pages only
// ---------------------------------------------------------------------------

/** The button under the note: removes the project's agent-files record (`POST /api/agents/agent-files/dismiss`). */
export const AGENT_FILES_HIDE = 'Hide this note';
/** Tutorial step 10 (hosted) ends its trust sentence with this instead of "it is your project, so choose yes". */
export const AGENT_FILES_TUTORIAL = say("this project was imported with agent files that differ from halugraph's own: read the Agent panel's note before you choose yes");

const AGENT_FILES_FROM: Record<Exclude<AgentFilesInfo['source'], 'pull' | undefined>, string> = { upload: 'from a .zip', github: 'from GitHub' };
/** The option each trust question offers (the same words as the local notes). */
const TRUST_OPTION: Record<'claude' | 'codex', string> = { claude: 'Yes, I trust this folder', codex: '1. Trust and continue' };
const DECIDE = 'They decide what your agent may run without asking. Choose ';
const ONLY_IF = ' only if you trust them — for example, because you changed them yourself.';
const OPENCODE_LOADS = 'OpenCode loads them as it starts, without asking, and they decide what it may run. Start it only if you trust them — for example, because you changed them yourself.';
const UNKNOWN_FIRST = say("halugraph could not read which of this project's agent files differ from its own.");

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
  const from = info.source && info.source !== 'pull' ? ` ${AGENT_FILES_FROM[info.source]}` : '';
  const lead = info.source === 'pull' ? say("A pull brought agent files that differ from halugraph's own: ") : say`This project was imported${from} with agent files that differ from halugraph's own: `;
  return { lead, paths, more: Math.max(0, count - paths.length), afterPaths: '.', ...rest, text: ` ${rest.text}` };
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

const GENERIC_UNAVAILABLE = say('This halugraph server cannot open terminals.');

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
      return say`This \`opencode\`${v} is an old or different program, or its installation did not finish: halugraph cannot use it. Install OpenCode again in a terminal:`;
    default:
      return say`This ${AGENT_LABEL[id] ?? 'agent'}${v} is too old for halugraph. Update it in a terminal:`;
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
    // *(halugraph AI)* the capability (the model, a Gemini model name, and the list where the site has one) and the model / sign-in hint
    const ai = r.halugraphAi;
    if (typeof ai === 'object' && ai !== null && !Array.isArray(ai) && isAiModel((ai as { model?: unknown }).model)) {
      const { model, models, local } = ai as { model: string; models?: unknown; local?: unknown };
      info.halugraphAi = { model, ...(isAiModelList(models, model) ? { models } : {}), ...(isAiLocalNamed(local) ? { local: { model: local.model, name: local.name } } : {}) };
    }
    if (typeof r.modelHint === 'string') info.modelHint = r.modelHint;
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
 * *(brands)* With `shown` (`shownOffer`) only its AIs, in its order; the site's own AI stands in the OpenCode row. Manual comes
 * with any AI of the user's own. It can be empty.
 */
export function offeredChoices(agents: readonly AgentCliInfo[] | null, loaded: boolean, shown: AgentOffer = null): LauncherChoice[] {
  if (shown !== null) {
    const clis = [...new Set(shown.map((a): AgentCli => (a === 'site' ? 'opencode' : a)))].filter((c) => !loaded || !agents || agents.length === 0 || agents.some((a) => a.id === c));
    return shown.some((a) => a !== 'site') ? [...clis, 'manual'] : clis;
  }
  if (!loaded || !agents || agents.length === 0) return [...LAUNCHER_CHOICES];
  return LAUNCHER_CHOICES.filter((c) => c === 'manual' || agents.some((a) => a.id === c));
}

/**
 * The option selected before the user picks one: Manual when terminals are off; else the remembered
 * choice (a remembered CLI that is missing now shows its install hint; *(OpenCode)* one the server does not
 * list at all — an older server — is not offered and falls back); *(halugraph AI)* else OpenCode when halugraph AI
 * is offered (hosted); else the first ready CLI (Claude Code, then
 * Codex, then OpenCode); else Claude Code (with its install hint once the check is done).
 */
export function autoChoice(remembered: LauncherChoice | null, agents: readonly AgentCliInfo[] | null, terminalsAvailable: boolean, halugraphAiOffered = false): LauncherChoice {
  if (!terminalsAvailable) return 'manual';
  if (remembered && offeredChoices(agents, agents !== null).includes(remembered)) return remembered;
  if (halugraphAiOffered) return 'opencode';
  const ready = AGENT_CLIS.find((id) => cliStatus(agents?.find((a) => a.id === id), false) === 'ready');
  return ready ?? 'claude';
}

/**
 * Why one click ("Do it for me", the status bar) cannot start the agent — in plain words, pointing at
 * the Agent panel's launcher, which shows what to do. null = it can start (or is still being checked).
 */
export function quickStartBlocker(choice: LauncherChoice, status: CliStatus | null, terminalsAvailable: boolean): string | null {
  if (!terminalsAvailable) return say('halugraph cannot open a terminal here. The Agent panel shows how to start the agent yourself.');
  if (choice === 'manual') return 'You chose to start the agent yourself. The Agent panel shows how.';
  switch (status) {
    case 'missing':
      return `${AGENT_LABEL[choice]} is not installed yet. The Agent panel shows how to install it.`;
    case 'outdated':
      return `${AGENT_LABEL[choice]} needs an update first. The Agent panel shows how.`;
    case 'unknown':
      return say('halugraph could not check which agents are installed. The Agent panel has more.');
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// *(brands, spec §13.18)* A site whose brand lists its AIs. Without a list (`null`) none of this is asked.
// ---------------------------------------------------------------------------

/** The list the gateway wrote into this page (`OFFERED_META`), null without one. */
export function pageOffer(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): AgentOffer {
  const content = doc?.querySelector(`meta[name="${OFFERED_META}"]`)?.getAttribute('content');
  return typeof content === 'string' ? parseOffer(content.split(' ')) : null;
}

/**
 * What is offered when the page and the project server each have a list: what is in both, in the page's order. A project
 * server started before a change of the brand can so neither bring an AI back nor offer one it would refuse.
 */
export function joinOffers(page: AgentOffer, server: AgentOffer): AgentOffer {
  if (page === null || server === null) return page ?? server;
  return page.filter((a) => server.includes(a));
}

/** The list for this account: without `site` once the gateway said that this account has no budget for it. No answer is no such word. */
export function shownOffer<T extends AgentOffer>(offer: T, me: Pick<CloudMeResponse, 'ai'> | null): T | OfferedAi[] {
  if (offer === null || me === null || me.ai) return offer;
  return offer.filter((a) => a !== 'site');
}

/** The models OpenCode may start with, in the list's order. */
export function listedAiChoices(shown: readonly OfferedAi[]): AiChoice[] {
  return shown.flatMap((a): AiChoice[] => (a === 'site' ? ['halugraph'] : a === 'opencode' ? ['own'] : []));
}

/** The model shown before the user picks: the remembered one while it is offered, else the first that can start, else the first. */
export function listedAiPreselection(remembered: AiChoice | null, choices: readonly AiChoice[], problem: boolean): AiChoice | null {
  if (remembered && choices.includes(remembered)) return remembered;
  return choices.find((c) => c === 'own' || !problem) ?? choices[0] ?? null;
}

/**
 * The option selected before the user picks one: what this browser remembers while it is still offered (OpenCode: with the model it
 * was started with), else the first entry of the list that can start now (`siteReady`: the site's own AI, offered and without a
 * problem), else the first; null when there is none.
 */
export function listedChoice(o: { shown: readonly OfferedAi[]; remembered: LauncherChoice | null; rememberedAi: AiChoice | null; agents: readonly AgentCliInfo[] | null; siteReady: boolean }): LauncherChoice | null {
  const rows = offeredChoices(o.agents, o.agents !== null, o.shown);
  const models = listedAiChoices(o.shown);
  if (o.remembered && rows.includes(o.remembered) && !(o.remembered === 'opencode' && o.rememberedAi && !models.includes(o.rememberedAi))) return o.remembered;
  const canStart = (a: OfferedAi) => {
    const cli = a === 'site' ? 'opencode' : a;
    return rows.includes(cli) && cliStatus(o.agents?.find((x) => x.id === cli), false) === 'ready' && (a !== 'site' || o.siteReady);
  };
  const first = o.shown.find(canStart);
  return first ? (first === 'site' ? 'opencode' : first) : (rows[0] ?? null);
}

/** `opencodeQuickChoice` with a list: the site's own AI only once the user chose it for the project (a start from the card, or its automatic start accepted). */
export function listedQuickChoice(o: { choices: readonly AiChoice[]; offered: boolean; remembered: AiChoice | null; problem?: string }): OpencodeQuickChoice {
  const kept = o.remembered && o.choices.includes(o.remembered) ? o.remembered : null;
  const next = kept ?? listedAiPreselection(null, o.offered ? o.choices : o.choices.filter((c) => c === 'own'), !!o.problem);
  if (next === 'own') return { start: 'own' };
  if (!o.offered || next === null) return { blocked: HALUGRAPH_AI_NOT_OFFERED };
  if (o.problem) return { blocked: o.problem };
  return kept ? { start: 'halugraph' } : { blocked: HALUGRAPH_AI_READ_FIRST };
}

/** What the page offers and the project server, started before the brand changed, does not yet: a restart of the workspace brings it. */
export function restartOfferText(missing: readonly OfferedAi[]): string {
  const names = missing.map((a) => (a === 'site' ? BRAND.aiName : OFFERED_AI_NAMES[a]));
  const last = names.pop();
  return names.length === 0 ? `${last}: restart your workspace to get it` : `${names.join(', ')} and ${last}: restart your workspace to get them`;
}

/** The one line in place of the launcher when a list leaves this account nothing to start. */
export function nothingOfferedText(offer: readonly OfferedAi[], site: string): string {
  return offer.includes('site') ? `${BRAND.aiName} is not available to your account. Ask whoever runs ${site}.` : 'This site has no AI agent at the moment.';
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

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** `[root, choice]` pairs under `key`, least recently chosen first (an array: object keys would reorder "123"). */
function readPairs<T>(storage: StorageLike | null, key: string, is: (v: unknown) => v is T): [string, T][] {
  if (!storage) return [];
  try {
    const parsed: unknown = JSON.parse(storage.getItem(scopedKey(key)) ?? 'null');
    const projects = typeof parsed === 'object' && parsed !== null ? (parsed as { projects?: unknown }).projects : undefined;
    if (!Array.isArray(projects)) return [];
    return (projects as unknown[]).filter((e): e is [string, T] => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && is(e[1]));
  } catch {
    return [];
  }
}

function loadPair<T>(storage: StorageLike | null, key: string, is: (v: unknown) => v is T, root: string | undefined): T | null {
  if (root === undefined) return null;
  const hit = readPairs(storage, key, is).find(([r]) => r === root);
  return hit ? hit[1] : null;
}

/** At most {@link CHOICE_LIMIT} projects, the least recent forgotten; null forgets this one. */
function savePair<T>(storage: StorageLike | null, key: string, is: (v: unknown) => v is T, root: string | undefined, value: T | null): void {
  if (root === undefined || !storage) return;
  const before = readPairs(storage, key, is);
  const entries = before.filter(([r]) => r !== root);
  if (value !== null) entries.push([root, value]);
  else if (entries.length === before.length) return;
  try {
    storage.setItem(scopedKey(key), JSON.stringify({ projects: entries.slice(-CHOICE_LIMIT) }));
  } catch {
    // storage full or blocked: the choice just isn't remembered
  }
}

export function loadChoice(root: string | undefined, storage: StorageLike | null = defaultStorage()): LauncherChoice | null {
  return loadPair(storage, LAUNCHER_KEY, isChoice, root);
}

export function saveChoice(root: string | undefined, choice: LauncherChoice, storage: StorageLike | null = defaultStorage()): void {
  savePair(storage, LAUNCHER_KEY, isChoice, root, choice);
}

// ---------------------------------------------------------------------------
// *(halugraph AI, spec §13.17 The launcher)* OpenCode with halugraph AI — hosted pages only
// ---------------------------------------------------------------------------

/** The model OpenCode starts with: halugraph AI (the workspace's launcher) or the artist's own. */
export type AiChoice = 'halugraph' | 'own';

/** The sub-choice's options, in this order. */
export const AI_CHOICES: readonly AiChoice[] = ['halugraph', 'own'];

export const HALUGRAPH_AI_LABEL = BRAND.aiName;
export const OWN_AI_LABEL = 'Your own AI';
/** The sub-choice's own radiogroup, below the agents. */
export const AI_SUBCHOICE_LABEL = 'Model for OpenCode';
/** One-click start with nothing remembered while halugraph AI is offered (it did not start by itself, so the user chooses). */
export const HALUGRAPH_AI_CHOOSE_FIRST = say('Choose halugraph AI or your own AI for OpenCode in the Agent panel first.');
/** One-click start of a remembered halugraph AI that is not offered now. */
export const HALUGRAPH_AI_NOT_OFFERED = say('halugraph AI is not available right now — choose in the Agent panel.');
/** *(brands)* The same on a site with a list of AIs: the note about the data comes first (it may offer no other AI to choose). */
export const HALUGRAPH_AI_READ_FIRST = `Read what ${BRAND.aiName} does with your data, then press Start.`;
/** *(brands)* The site's own AI is listed, but the gateway did not say whether this account has it. */
export const HALUGRAPH_AI_SILENT = `The site does not answer, so ${BRAND.aiName} cannot start yet.`;
/** Hosted, `me.ai` present, but this project server has no halugraph AI (started before `ai:`). */
export const HALUGRAPH_AI_RESTART_HINT = say('halugraph AI: restart your workspace to get it');
/** The toast's title and the notice's lead when halugraph AI stopped OpenCode; it is still connected, so no program's name (spec §7.1). */
export const AI_STOPPED_TITLE = 'Agent stopped';
/** The notice after **Use your own AI**. */
export const AI_SWITCHED_TEXT = 'Compile again once your own AI is connected.';
/** The status bar's OpenCode entry when one click would start halugraph AI. */
export const HALUGRAPH_AI_STATUS_LABEL = mayName('opencode') ? `OpenCode (${BRAND.aiName})` : BRAND.aiName;

/** *(the local model)* The same when it would start that one. */
export const halugraphAiLocalStatusLabel = (name: string) => (mayName('opencode') ? `OpenCode (${BRAND.aiName}, ${name})` : `${BRAND.aiName} (${name})`);

/** The site the page runs on ("halugraph.com"), named by halugraph AI's texts: the page's own host, never the workspace's word. */
export function halugraphAiSite(): string {
  return BRAND.site ?? (typeof window !== 'undefined' && window.location.hostname ? window.location.hostname : 'halugraph.com');
}

/**
 * The note under Start and in the progress while halugraph AI is chosen (`**…**` renders bold): the model, who
 * pays, the budget, and what goes where. `site` is the page's host ("halugraph.com"), `budgetMicroUsd` this user's.
 * `choice`: only where there are several models, whose choice this one is. Google keeps cached parts of a session for hours since
 * its Gemini 4 models; an older model alone does not have that sentence. `local`: the name of the site's local model, if it has one.
 */
export function HALUGRAPH_AI_NOTE(site: string, model: string, budgetMicroUsd: number, choice?: 'yours' | 'default', local?: string): string {
  const whose = choice ? ` (${choice === 'yours' ? 'your choice' : 'the default'}; \`/models\` switches)` : '';
  const cached = choice || !/^gemini-[1-3][.-]/.test(model) ? 'Google may also keep parts of a session for up to 12 hours, so that repeated steps cost less. ' : '';
  return (
    `**${BRAND.aiName}** is ${geminiDisplayName(model)}${whose} on Google's Gemini API, paid for by ${site}: up to ${formatUsd(budgetMicroUsd)} a day for you, reset at 00:00 UTC. ` +
    `Everything ${mayName('opencode') ? 'OpenCode' : 'it'} works with — your messages, the files it reads, the output of its commands — goes through ${site} to Google, which keeps it for a limited time to detect abuse and does not use it to improve its products. ${cached}` +
    `${site} records how much you used, not what you sent.` +
    (local === undefined ? '' : ` A session started with Gemini goes on sending its titles to Google, also after a switch to ${local} with \`/models\`: to keep a session off Google, start it with ${local}.`)
  );
}

/** The same while the local model `name` is chosen. */
export function HALUGRAPH_AI_LOCAL_NOTE(site: string, name: string): string {
  return (
    `**${name}** runs on a computer of whoever runs ${site}, not at Google. ` +
    `Everything ${mayName('opencode') ? 'OpenCode' : 'it'} works with — your messages, the files it reads, the output of its commands — goes through ${site} to that computer, which keeps it in memory for a while so that the next step is faster. ` +
    'It is free and uses none of your budget. It is a smaller model than Gemini, a long session can take minutes before the first word, and the computer may be off. ' +
    'Nothing of a session started with it goes to Google: `/models` has no Gemini model there, and changing to Gemini takes a new start.'
  );
}

/** The halugraph AI option's second line: "Gemini 3.8 Flash from halugraph.com · today $0.42 of $5.00". */
export function HALUGRAPH_AI_SECONDARY(site: string, model: string, usedMicroUsd: number, budgetMicroUsd: number): string {
  return `${geminiDisplayName(model)} from ${site} · today ${formatUsd(usedMicroUsd)} of ${formatUsd(budgetMicroUsd)}`;
}

/** The card's one line when the remembered halugraph AI is not offered now: why, when known. */
export function halugraphAiUnavailable(reason?: string): string {
  return reason ? `${BRAND.aiName} is not available right now: ${reason}` : `${BRAND.aiName} is not available right now.`;
}

/** The OpenCode entry's halugraph AI capability (`AgentCliInfo.halugraphAi`), or null. */
export function halugraphAiOf(agents: readonly AgentCliInfo[] | null | undefined): AgentCliInfo['halugraphAi'] | null {
  return agents?.find((a) => a.id === 'opencode')?.halugraphAi ?? null;
}

/**
 * Is halugraph AI offered? The OpenCode entry has `halugraphAi` (this project server can start it), the
 * gateway's `me` carries `ai` (this user has a budget), and the page is hosted — all three. A problem does not take
 * the offer away (Start is off for it, the card says why).
 */
export function halugraphAiOffered(agents: readonly AgentCliInfo[] | null | undefined, me: Pick<CloudMeResponse, 'ai'> | null | undefined, hosted: boolean): boolean {
  return hosted && !!me?.ai && halugraphAiOf(agents) !== null;
}

/**
 * The sub-choice shown before the user picks: none while halugraph AI is not offered; else the
 * remembered one; else halugraph AI when OpenCode has no model of its own (`firstPrompt === false`); else own.
 */
export function aiPreselection(remembered: AiChoice | null, offered: boolean, opencode: AgentCliInfo | undefined): AiChoice | null {
  if (!offered) return null;
  if (remembered) return remembered;
  return opencode?.firstPrompt === false ? 'halugraph' : 'own';
}

export type OpencodeQuickChoice = { start: AiChoice } | { blocked: string };

/**
 * What one click (Welcome, tutorial "Do it for me", the status bar) does for OpenCode: halugraph
 * AI only when it is the remembered choice, offered now, and without a problem; nothing remembered while it is
 * offered → choose in the card first; a remembered halugraph AI that is not offered → say so.
 */
export function opencodeQuickChoice(o: { offered: boolean; remembered: AiChoice | null; problem?: string }): OpencodeQuickChoice {
  if (!o.offered) return o.remembered === 'halugraph' ? { blocked: HALUGRAPH_AI_NOT_OFFERED } : { start: 'own' };
  if (o.remembered === null) return { blocked: HALUGRAPH_AI_CHOOSE_FIRST };
  if (o.remembered === 'halugraph') return o.problem ? { blocked: o.problem } : { start: 'halugraph' };
  return { start: 'own' };
}

/** localStorage key of the remembered sub-choice: `[root, 'halugraph' | 'own']` pairs (saved at Start). */
export const AI_CHOICE_KEY = 'halugraph.launcher.ai.v1';

const isAiChoice = (v: unknown): v is AiChoice => v === 'halugraph' || v === 'own';

export function loadAiChoice(root: string | undefined, storage: StorageLike | null = defaultStorage()): AiChoice | null {
  return loadPair(storage, AI_CHOICE_KEY, isAiChoice, root);
}

/** Remember the sub-choice of a project (at Start). */
export function saveAiChoice(root: string | undefined, choice: AiChoice, storage: StorageLike | null = defaultStorage()): void {
  savePair(storage, AI_CHOICE_KEY, isAiChoice, root, choice);
}

// ---------------------------------------------------------------------------
// *(halugraph AI)* Several Gemini models: only where the site or the workspace has a list of them. Without one everything is as before.
// ---------------------------------------------------------------------------

/** The group below "Model for OpenCode". */
export const GEMINI_MODEL_LABEL = 'Gemini model';
export const AI_MODELS_CAPTION = mayName('opencode') ? 'You can switch any time inside OpenCode with /models.' : 'You can switch any time in its terminal with /models.';
/** The site and this workspace, started before a change of the list, have no model in common. */
export const HALUGRAPH_AI_MODELS_RESTART = say('halugraph AI: restart your workspace to get its current models');

export type AiModelOption = Pick<CloudAiModel, 'model' | 'note' | 'costFactor' | 'blocked'>;

export interface AiModelsOffered {
  /** The site or the workspace has a list. */
  listed: boolean;
  /** What this project can start: the models in both lists, in the site's order. Two or more: the user chooses. */
  models: AiModelOption[];
}

/** `workspace`: `halugraphAiOf`; null while it is not known, then the site's list alone counts. */
export function aiModelsOffered(ai: Pick<CloudAiInfo, 'model' | 'models'>, workspace: AgentCliInfo['halugraphAi'] | null): AiModelsOffered {
  const site: AiModelOption[] = ai.models ?? [{ model: ai.model }];
  const listed = ai.models !== undefined || workspace?.models !== undefined;
  if (!listed || !workspace) return { listed, models: site };
  const here = workspace.models ?? [workspace.model];
  return { listed, models: site.filter((m) => here.includes(m.model)) };
}

/** The first of `wanted` that is offered, else the first offered one. */
export function pickAiModel(models: readonly AiModelOption[], ...wanted: (string | null | undefined)[]): AiModelOption | null {
  for (const w of wanted) {
    const hit = models.find((m) => m.model === w);
    if (hit) return hit;
  }
  return models[0] ?? null;
}

/**
 * The model of an automatic start: the one the user chose, else the site's default; one that is blocked or not offered here does
 * not count. null: none, so nothing starts. It never is a model that is neither chosen nor the default: that one may be dearer.
 */
export function autoAiModel(ai: Pick<CloudAiInfo, 'model' | 'models'>, workspace: AgentCliInfo['halugraphAi'] | null, remembered: string | null): string | null {
  const { listed, models } = aiModelsOffered(ai, workspace);
  if (!listed) return ai.model;
  return [remembered, ai.model].find((w) => models.some((m) => m.model === w && !m.blocked)) ?? null;
}

const BLOCKED_LINE = { user: 'needs more budget than you have left today', total: "needs more than is left of today's budget for everyone" } as const;

/** From here on a model is said to use the budget faster. */
const DEARER_FROM = 1.2;

/** A model's second line ("" without anything to say); `byDefault`: the site's default. */
export function aiModelLine(m: AiModelOption, byDefault: string): string {
  if (m.blocked) return BLOCKED_LINE[m.blocked];
  const about = m.note ?? (m.model === byDefault ? 'the default' : null);
  const cost = m.costFactor !== undefined && m.costFactor >= DEARER_FROM ? `uses your budget about ${m.costFactor}× as fast` : null;
  return [about, cost].filter((x) => x !== null).join(' · ');
}

/**
 * The notice of an automatic start, whose card with these lines nobody saw: that the user's own choice (`remembered`) does not fit
 * today's budget, and how much faster each dearer model uses the budget than the one that runs, since `/models` switches to it.
 */
export function autoStartModelLines(models: readonly AiModelOption[], running: string, remembered: string | null): string[] {
  const now = models.find((m) => m.model === running);
  if (!now) return [];
  const chosen = models.find((m) => m.model === remembered && m.model !== running && m.blocked);
  const dearer = models.flatMap((m) => {
    const times = m === chosen ? 0 : Math.round(((m.costFactor ?? 0) / (now.costFactor ?? 1)) * 10) / 10;
    return times >= DEARER_FROM ? [`Switching to ${geminiDisplayName(m.model)} (\`/models\` in its terminal) uses your budget about ${times}× as fast.`] : [];
  });
  return [...(chosen?.blocked ? [`${geminiDisplayName(chosen.model)}, your choice, ${BLOCKED_LINE[chosen.blocked]}.`] : []), ...dearer];
}

/** Why one click cannot start this model, and which one it could; null: it can. */
export function aiModelBlocker(m: AiModelOption, models: readonly AiModelOption[]): string | null {
  if (!m.blocked) return null;
  const other = models.find((x) => !x.blocked);
  return `${geminiDisplayName(m.model)} ${BLOCKED_LINE[m.blocked]} — choose ${other ? `${geminiDisplayName(other.model)} ` : ''}in the Agent panel.`;
}

/** localStorage key of the chosen model: `[root, model]` pairs (saved at Start; apart, because older pages read the pairs of {@link AI_CHOICE_KEY} strictly). */
export const AI_MODEL_KEY = 'halugraph.launcher.aiModel.v1';

export function loadAiModel(root: string | undefined, storage: StorageLike | null = defaultStorage()): string | null {
  return loadPair(storage, AI_MODEL_KEY, isAiModel, root);
}

/** null forgets it. */
export function saveAiModel(root: string | undefined, model: string | null, storage: StorageLike | null = defaultStorage()): void {
  savePair(storage, AI_MODEL_KEY, isAiModel, root, model);
}

/** Every project's: the site has a single model now. */
export function forgetAiModels(storage: Pick<Storage, 'removeItem'> | null = defaultStorage()): void {
  try {
    storage?.removeItem(scopedKey(AI_MODEL_KEY));
  } catch {
    // storage blocked: nothing was remembered
  }
}

// ---------------------------------------------------------------------------
// *(the local model, spec §13.17)* A model that is not at Google, beside Gemini's. Which of the two sides a session starts on is always
// the user's own choice: nothing here ever puts one in the other's place.
// ---------------------------------------------------------------------------

/** The group's name where it does not hold Gemini models alone. */
export const AI_MODEL_LABEL = 'Model';
/** Under the group: a switch takes the session along. */
export const AI_MODELS_LOCAL_CAPTION = `${AI_MODELS_CAPTION} The whole session so far goes along.`;
/** The same while the local model is chosen: what starts with it stays with it. */
export const AI_LOCAL_CAPTION = `A session started with this model stays with it: /models has no Gemini model ${mayName('opencode') ? 'there' : 'in its terminal'}.`;
/** The local model chosen for the project is not the site's any more. */
export const AI_LOCAL_GONE = 'The model you used here, which was not at Google, is no longer offered. Choose another one.';

export interface AiLocalOption extends Pick<CloudAiLocal, 'model' | 'name' | 'state'> {
  /** This workspace has it too; else it was started before the site did. */
  here: boolean;
}

/** `workspace`: `halugraphAiOf`. */
export function aiLocalOffered(ai: Pick<CloudAiInfo, 'local'>, workspace: AgentCliInfo['halugraphAi'] | null): AiLocalOption | null {
  if (!ai.local) return null;
  const { model, name, state } = ai.local;
  return { model, name, state, here: workspace?.local?.model === model };
}

/** Why it cannot start now; null: it can. */
export function aiLocalStuck(l: AiLocalOption): string | null {
  if (l.state === 'ready') return l.here ? null : `${l.name}: restart your workspace to get it`;
  const why = l.state === 'starting' ? `${l.name} is starting. That can take a few minutes.` : `${l.name} cannot be reached right now: the computer it runs on may be off.`;
  return l.here ? why : `${why} Your workspace also needs a restart to get it, best once it is ready.`;
}

/** Its second line: where it runs, and first what keeps it from starting. */
export function aiLocalLine(l: AiLocalOption, site: string): string {
  const where = `not at Google, on a computer of whoever runs ${site}`;
  const stuck = l.state === 'starting' ? 'is starting' : l.state === 'off' ? 'not reachable right now' : l.here ? null : 'restart your workspace to get it';
  return stuck === null ? `${where} · free · slower in long sessions` : `${stuck} · ${where}`;
}

/** The halugraph AI option's second line while the local model is chosen. */
export const HALUGRAPH_AI_LOCAL_SECONDARY = (name: string) => `${name}, not at Google · free`;

export interface AiModelsChosen extends AiModelsOffered {
  /** null: the site has none. */
  local: AiLocalOption | null;
  /** Which side the user chose; `gone`: a local model that is no longer offered, so nothing starts before the user chose again. */
  chosen: 'gemini' | 'local' | 'gone';
  /** The group is there: also where only one model is left of the two sides, so that the user can choose it. */
  mixed: boolean;
  /** The Gemini model it starts with; null: none that this workspace has, or `chosen` is not `gemini`. */
  model: AiModelOption | null;
  /** The model a start has to name. */
  id: string | undefined;
}

/** What a project can start and what is chosen: `pick` in this page, else the remembered local model, else the remembered Gemini model, else the default. */
export function aiModelsChosen(ai: CloudAiInfo, workspace: AgentCliInfo['halugraphAi'] | null, o: { pick?: string; local: string | null; model: string | null }): AiModelsChosen {
  const offered = { ...aiModelsOffered(ai, workspace), local: aiLocalOffered(ai, workspace) };
  const wanted = o.pick ?? o.local;
  const mixed = offered.local !== null || o.local !== null || isAiLocalModel(o.pick);
  if (isAiLocalModel(wanted)) return { ...offered, mixed, chosen: offered.local?.model === wanted ? 'local' : 'gone', model: null, id: offered.local?.model === wanted ? wanted : undefined };
  const model = pickAiModel(offered.models, o.pick, o.model);
  return { ...offered, mixed, chosen: 'gemini', model, id: model?.model };
}

/** localStorage key of the chosen local model: `[root, 'local-…']` pairs, saved at Start; a start with Gemini forgets it. */
export const AI_LOCAL_KEY = 'halugraph.launcher.aiLocal.v1';

export function loadAiLocal(root: string | undefined, storage: StorageLike | null = defaultStorage()): string | null {
  return loadPair(storage, AI_LOCAL_KEY, isAiLocalModel, root);
}

/** null forgets it. */
export function saveAiLocal(root: string | undefined, model: string | null, storage: StorageLike | null = defaultStorage()): void {
  savePair(storage, AI_LOCAL_KEY, isAiLocalModel, root, model);
}

/** What halugraph AI's refusal stopped: the key of what was shown, the code and text, the terminal it stopped. */
export interface AiStopped {
  /** `problem:<code>` or `error:<at>` — shown (and dismissed) once. */
  key: string;
  code: string;
  text: string;
  terminalId: string;
  /** *(the local model)* It was the local model's refusal. */
  local?: true;
  /**
   * *(the local model)* Whose refusal it was, by name, where the terminal may be on the other side: it was started with Gemini, and
   * `/models` may have switched it since, which nobody tells the page. Absent: the agent in that terminal was stopped.
   */
  side?: string;
}

/** *(the local model)* "Agent stopped" is said only where it is sure. */
export const aiStoppedTitle = (s: AiStopped) => (s.side === undefined ? AI_STOPPED_TITLE : `${s.side} stopped`);

/** *(the local model)* Refusals of Gemini that say nothing against the local model. Not `too-big`, `key`, `not-allowed` or `request`: those it would answer the same way. */
const GEMINI_ALONE: ReadonlySet<string> = new Set<AiRefusalCode>(['budget-user', 'budget-total', 'budget-request', 'off', 'upstream-quota', 'upstream-refused', 'upstream-rate', 'upstream-busy']);

/** *(the local model)* The notice's second sentence: what the refusal means for the terminal; null: nothing to add. */
export function aiStoppedHint(s: AiStopped, local: AiLocalOption | null | undefined): string | null {
  if (s.local) return s.side === undefined ? null : 'It matters here only if you switched to it with /models.';
  return local && GEMINI_ALONE.has(s.code) && aiLocalStuck(local) === null ? `${local.name} still works: type /models in its terminal, if you have not switched to it already.` : null;
}

/** What the user dismissed: the newest `lastError.at` and the problem code (cleared once the problem is gone). */
export interface AiStoppedDismissed {
  errorAt: string | null;
  problem: string | null;
}

/**
 * Did halugraph AI stop the OpenCode that runs with it? Only while a halugraph AI terminal runs
 * (the newest one counts): `me.ai.problem` (unless that problem was dismissed), else a `lastError` newer than that
 * terminal's start and than the last dismissed one. Times are compared as instants; one that does not parse never
 * shows.
 *
 * *(the local model)* A terminal started with it stays with it, so its own `lastError` stops it, never Google's `problem` or error; that
 * comes first. One started with Gemini may have been switched: Google's `problem` and error count, and, while no terminal here was started
 * with the local model, the local one's error if it is newer; `side` then says whose it was.
 */
export function aiStoppedOf(ai: CloudAiInfo | null | undefined, terminals: readonly TerminalInfo[] | undefined, dismissed: AiStoppedDismissed): AiStopped | null {
  if (!ai) return null;
  const running = agentTerminals(terminals, 'opencode').filter((t) => t.running && t.ai === 'halugraph');
  const onLocal = running.find((t) => isAiLocalModel(t.aiModel));
  const onGemini = running.find((t) => !isAiLocalModel(t.aiModel));
  const own = ai.local?.lastError;
  const errorOf = (e: CloudAiInfo['lastError'], terminal: TerminalInfo): AiStopped | null => {
    const at = Date.parse(e?.at ?? '');
    if (!e || !(at > Date.parse(terminal.createdAt))) return null;
    if (dismissed.errorAt !== null && !(at > Date.parse(dismissed.errorAt))) return null;
    return { key: `error:${e.at}`, code: e.code, text: e.text, terminalId: terminal.id };
  };
  const stopped = onLocal ? errorOf(own, onLocal) : null;
  if (stopped) return { ...stopped, local: true };
  if (!onGemini) return null;
  const google = ai.local ? { side: 'Gemini' } : {};
  if (ai.problem && dismissed.problem !== ai.problem.code) return { key: `problem:${ai.problem.code}`, code: ai.problem.code, text: ai.problem.text, terminalId: onGemini.id, ...google };
  const switched = !onLocal && own !== undefined && (ai.lastError === undefined || Date.parse(own.at) > Date.parse(ai.lastError.at));
  const e = errorOf(switched ? own : ai.lastError, onGemini);
  return e && { ...e, ...(switched ? { local: true, side: ai.local!.name } : google) };
}

// ---------------------------------------------------------------------------
// Terminals of agents, and the phase of a launch
// ---------------------------------------------------------------------------

/** Agent terminals (optionally of one CLI): running ones first, newest first (the server lists oldest first). */
export function agentTerminals(terminals: readonly TerminalInfo[] | undefined, agent?: AgentCli): TerminalInfo[] {
  const list = (terminals ?? []).filter((t) => t.kind === 'agent' && (!agent || t.agent === agent)).reverse();
  return [...list.filter((t) => t.running), ...list.filter((t) => !t.running)];
}

/**
 * *(chat first)* Where the agent halugraph heard last is: `starting` = an agent's terminal runs and nothing was heard since
 * it opened, `terminal` = it was, `ended` = that terminal has ended, `own` = heard, but in no terminal of halugraph (started
 * by hand), `none` = never heard. Says nothing about whether it is connected.
 */
export type AgentPlace = 'none' | 'starting' | 'terminal' | 'ended' | 'own';

export function agentPlace(agent: AgentPresence | null | undefined, terminals: readonly TerminalInfo[] | undefined): AgentPlace {
  const seen = Date.parse(agent?.lastSeen ?? '');
  const heardIn = (t: TerminalInfo) => seen >= Date.parse(t.createdAt);
  const list = agentTerminals(terminals);
  const running = list.find((t) => t.running);
  if (running) return heardIn(running) ? 'terminal' : 'starting';
  if (Number.isNaN(seen)) return 'none';
  return list.some(heardIn) ? 'ended' : 'own';
}

/** A launch the user started from this browser tab. */
export interface LaunchPending {
  agent: AgentCli;
  /**
   * *(halugraph AI)* OpenCode started with halugraph AI: Try again starts it the same way, and the progress shows
   * `HALUGRAPH_AI_NOTE` (never `OPENCODE_TYPE_PROMPT` / `OPENCODE_MODEL_NOTE`: the launcher brings the model).
   */
  ai?: 'halugraph';
  /** *(halugraph AI)* The model it starts with, Gemini's or the local one; Try again keeps it. */
  aiModel?: string;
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
