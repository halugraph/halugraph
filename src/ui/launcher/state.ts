/**
 * Agent launcher state (spec §11), shared by every placement (Agent panel, Welcome, tutorial step 10,
 * status bar):
 *
 * - which agent CLIs the server found (`api.agentsAvailable()` = `GET /api/agents/available` with the terminal token; one request
 *   at a time, reused for {@link AGENTS_FRESH_MS}, re-checked when the window gets the focus back — the
 *   user may just have installed one);
 * - the option chosen per project (remembered in localStorage by project root, `model.ts`);
 * - the launch in progress: `startAgent(cli)` calls the terminal feature's `launchAgentTerminal` (it does
 *   `POST /api/agents/launch`, opens + focuses the tab and reports a failure in a notification) and keeps
 *   its explicit result — the new session's id, or that it failed (then the CLIs are re-checked without
 *   the server cache, so a CLI missing / outdated since the last check shows its install hint). Until the
 *   answer, the terminals that existed before tell the new one apart. `launchPhase` (model.ts) follows it
 *   until the agent says hello.
 * - *(OpenCode, spec §11.6)* a launch of a CLI whose check said `firstPrompt: false` (OpenCode without a model)
 *   is recorded so (`pending.firstPrompt`): the progress shows the prompt to type. The server checks the model
 *   again at launch time and its answer says how it launched (`AgentLaunchResponse.firstPrompt: false` = no
 *   prompt): that answer sets or drops the flag (a model removed or set up since the last check); right after the
 *   launch the CLIs are checked once more (`?refresh=1`), so the card shows the new state. Later checks never
 *   take it away (a model set up in OpenCode with /connect still needs the typed prompt).
 * - *(M7, zip; spec §11.6 Imported agent files)* the same answer's `agentFiles` (hosted project servers, while the
 *   project holds an agent-files record; shape-checked, `parseAgentFiles`) — the launcher shows it only on a hosted page.
 *   `dismissAgentFiles()` (**Hide this note**) sends `POST /api/agents/agent-files/dismiss` and looks again
 *   (`?refresh=1`).
 * - *(halugraph AI, spec §13.17 The launcher)* whether halugraph AI is offered (`halugraphAiOffered`: the
 *   capability on the OpenCode entry, the gateway's `me.ai`, a hosted page), the sub-choice picked in this page per
 *   project (`useAiChoice`; remembered in localStorage only at Start), and so the Gemini model where there are several
 *   (`useAiModels`), `startAgent('opencode', {model})` (the launch
 *   carries `ai`; `pending.ai`, never `firstPrompt: false`), and the one-click starts through `opencodeQuickChoice`
 *   (`opencodeOneClick`): halugraph AI only when it is the remembered choice and offered now. *(the local model)* A start with it always
 *   names it (`aiStartOf`), since a request without a name means Gemini; remembered but unable to start, it blocks one click with the reason.
 * - *(brands, spec §13.18)* the AIs the site offers when its brand has a list (`offerNow`: the gateway's meta on the page and
 *   the server's `offered`, what is in both): the options, the selected one and the one-click starts follow it.
 */
import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import { ApiRequestError, api, createApiClient, isHostedPage, type ApiClient, type FetchLike } from '../api/client';
import type { AgentFilesInfo, AgentLaunchResponse } from '../../shared/api';
import type { CloudMeResponse } from '../../shared/cloudApi';
import { isAiLocalModel } from '../../shared/halugraphAi';
import { mayLaunch, parseOffer, type AgentOffer } from '../../shared/offeredAgents';
import type { AgentCli, AgentCliInfo, TerminalInfo } from '../../shared/types';
import { hostedOf, useHostedPage } from '../cloud/hosted';
import { refuseAfterSessionEnd, sessionEnded } from '../cloud/session';
import { useCloudMe } from '../cloud/usage';
import { emitUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { notify } from '../state/ui';
import { workbench } from '../state/workbench';
import { launchAgentTerminal, useTerminalUi, type HalugraphAiStart } from '../terminal/terminals';
import { readTerminalToken } from '../terminal/token';
import { useAutoStart } from './autoStartState';
import {
  AI_CHOICES,
  agentTerminals,
  aiModelBlocker,
  aiModelsChosen,
  aiLocalStuck,
  aiPreselection,
  autoChoice,
  cliStatus,
  halugraphAiOf,
  halugraphAiOffered,
  halugraphAiSite,
  joinOffers,
  launchPhase,
  AI_LOCAL_GONE,
  HALUGRAPH_AI_MODELS_RESTART,
  HALUGRAPH_AI_STATUS_LABEL,
  halugraphAiLocalStatusLabel,
  listedAiChoices,
  listedAiPreselection,
  listedChoice,
  listedQuickChoice,
  loadAiChoice,
  loadAiLocal,
  loadAiModel,
  loadChoice,
  nothingOfferedText,
  offeredChoices,
  opencodeQuickChoice,
  pageOffer,
  parseAgentFiles,
  parseAgentsAvailable,
  quickStartBlocker,
  restartOfferText,
  saveAiChoice,
  saveAiLocal,
  saveAiModel,
  saveChoice,
  shownOffer,
  terminalsOf,
  type AiChoice,
  type AiModelsChosen,
  type LaunchPending,
  type LauncherChoice,
  type OpencodeQuickChoice,
} from './model';

/** A check younger than this is reused (the server caches ~10 s too). */
export const AGENTS_FRESH_MS = 10_000;
/** `--version` of a CLI can hang (first run, network): give up after this long. */
export const AGENTS_TIMEOUT_MS = 15_000;
/** How long "connected" stays on screen before the launcher forgets the launch. */
export const CONNECTED_LINGER_MS = 4000;

interface LauncherState {
  agents: AgentCliInfo[] | null;
  loading: boolean;
  error: string | null;
  /** Date.now() of the last finished check (success or not). */
  fetchedAt: number | null;
  /** Picks made in this page, by project root (they are also saved to localStorage). */
  picks: Record<string, LauncherChoice>;
  pending: LaunchPending | null;
  /** *(M7, zip)* The imported agent files of the last good check (hosted servers only; null: none). */
  agentFiles: AgentFilesInfo | null;
  /** *(brands)* The project server's list of offered AIs (null: none, everything is offered). */
  offered: AgentOffer;
  /** *(auto start)* The project server would start halugraph AI by itself now (`AgentsAvailableResponse.autoStart`). */
  autoStart: boolean;
  /** *(M7, zip)* **Hide this note** is being sent. */
  dismissing: boolean;
  /** *(halugraph AI)* Sub-choices picked in this page, by project root (remembered in localStorage only at Start). */
  aiPicks: Record<string, AiChoice>;
  /** *(halugraph AI)* The same for the model, Gemini's or the local one. */
  aiModelPicks: Record<string, string>;
}

const INITIAL: LauncherState = { agents: null, loading: false, error: null, fetchedAt: null, picks: {}, pending: null, agentFiles: null, offered: null, autoStart: false, dismissing: false, aiPicks: {}, aiModelPicks: {} };

export const useLauncher = create<LauncherState>()(() => ({ ...INITIAL }));

let fetchOverride: FetchLike | null = null;
let inFlight: Promise<void> | null = null;
let lingerTimer: ReturnType<typeof setTimeout> | null = null;
let unwatch: (() => void) | null = null;

/** Tests: a fake fetch for the launcher's requests (null = the real one). */
export function setLauncherFetchForTests(f: FetchLike | null): void {
  fetchOverride = f;
}

export function resetLauncherForTests(): void {
  stopWatching();
  inFlight = null;
  useLauncher.setState({ ...INITIAL, picks: {}, aiPicks: {}, aiModelPicks: {} }, true);
}

/** The per-launch terminal token the server put into index.html (spec §11 Security), if any. */
export function terminalToken(): string | null {
  return readTerminalToken();
}

/** A fetch that adds `refresh=1` to the request (the server then looks again instead of using its ~10 s cache). */
function withRefresh(f: FetchLike): FetchLike {
  return (url, init) => f(`${url}${url.includes('?') ? '&' : '?'}refresh=1`, init);
}

/**
 * `GET /api/agents/available` (through the API client, which adds the terminal token) → the CLIs, parsed
 * defensively. Throws with the server's error + hint. `fetchImpl` (tests) builds a client around it.
 * `refresh` → `?refresh=1`: the server looks again instead of answering from its ~10 s cache ("Check
 * again" right after installing a CLI).
 */
export async function fetchAgentsAvailable(fetchImpl: FetchLike | null = fetchOverride, opts: { refresh?: boolean } = {}): Promise<AgentCliInfo[]> {
  return (await fetchAgentsAnswer(fetchImpl, opts)).agents;
}

/** {@link fetchAgentsAvailable} with *(M7, zip)* the answer's `agentFiles` and *(brands)* `offered` (null: none, or not well-formed). */
export async function fetchAgentsAnswer(fetchImpl: FetchLike | null = fetchOverride, opts: { refresh?: boolean } = {}): Promise<{ agents: AgentCliInfo[]; agentFiles: AgentFilesInfo | null; offered: AgentOffer; autoStart: boolean }> {
  // TODO(ui-terminal): `api.agentsAvailable({ refresh })` would make the fetch wrapper unnecessary.
  const base: FetchLike | null = opts.refresh ? withRefresh(fetchImpl ?? ((url, init) => fetch(url, init))) : fetchImpl;
  const client: Pick<ApiClient, 'agentsAvailable'> = base ? createApiClient({ fetch: base }) : api;
  try {
    const body = await client.agentsAvailable();
    return { agents: parseAgentsAvailable(body), agentFiles: parseAgentFiles(body), offered: parseOffer(body.offered), autoStart: body.autoStart === true };
  } catch (e) {
    if (e instanceof ApiRequestError && e.hint) throw new Error(`${e.message} — ${e.hint}`);
    throw e;
  }
}

/**
 * *(M7, zip; spec §11.6)* **Hide this note**: `POST /api/agents/agent-files/dismiss` (the launcher's guard: the terminal
 * token), then the CLIs are checked again without the server's cache, so the note goes once the record is gone. A
 * failure says so in a notification and keeps the note. Nothing after the cloud session ended.
 */
export async function dismissAgentFiles(): Promise<void> {
  if (refuseAfterSessionEnd() || useLauncher.getState().dismissing) return;
  useLauncher.setState({ dismissing: true });
  try {
    const client: Pick<ApiClient, 'agentFilesDismiss'> = fetchOverride ? createApiClient({ fetch: fetchOverride }) : api;
    await client.agentFilesDismiss();
  } catch (e) {
    const why = e instanceof ApiRequestError && e.hint ? `${e.message} — ${e.hint}` : e instanceof Error ? e.message : String(e);
    notify(`Could not hide the note: ${why}`, 'error', { title: 'Agent files' });
    useLauncher.setState({ dismissing: false });
    return;
  }
  // the record is gone on the server: the note goes now, and a fresh check (not one already in flight) confirms it
  useLauncher.setState({ agentFiles: null });
  try {
    if (inFlight) await inFlight;
    await refreshAgents({ force: true });
  } finally {
    useLauncher.setState({ dismissing: false });
  }
}

const terminalsAvailable = () => terminalsOf(useStore.getState().server?.project).available;

/**
 * Check which agent CLIs are installed (skipped while a fresh result exists, unless `force`; `force` also
 * bypasses the server's cache).
 */
export function refreshAgents(opts: { force?: boolean } = {}): Promise<void> {
  if (inFlight) return inFlight;
  if (!terminalsAvailable() || sessionEnded()) return Promise.resolve();
  const { fetchedAt, agents } = useLauncher.getState();
  if (!opts.force && agents && fetchedAt !== null && Date.now() - fetchedAt <= AGENTS_FRESH_MS) return Promise.resolve();
  useLauncher.setState({ loading: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Checking for the agents took too long.')), AGENTS_TIMEOUT_MS);
  });
  const run = (async () => {
    try {
      const answer = await Promise.race([fetchAgentsAnswer(fetchOverride, { refresh: !!opts.force }), timeout]);
      useLauncher.setState({ agents: answer.agents, agentFiles: answer.agentFiles, offered: answer.offered, autoStart: answer.autoStart, error: null });
    } catch (e) {
      useLauncher.setState({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      clearTimeout(timer);
      inFlight = null;
      useLauncher.setState({ loading: false, fetchedAt: Date.now() });
    }
  })();
  inFlight = run;
  return run;
}

export interface AgentsAvailableView {
  agents: AgentCliInfo[] | null;
  loading: boolean;
  error: string | null;
}

/** The CLIs found; checks on mount (when `enabled`) and again on window focus once stale. */
export function useAgentsAvailable(enabled: boolean): AgentsAvailableView {
  const agents = useLauncher((s) => s.agents);
  const loading = useLauncher((s) => s.loading);
  const error = useLauncher((s) => s.error);
  useEffect(() => {
    if (!enabled) return;
    void refreshAgents();
    const onFocus = () => void refreshAgents();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [enabled]);
  return { agents, loading, error };
}

export interface LauncherChoiceView {
  /** The option shown as selected (remembered, else automatic; Manual when terminals are off). */
  choice: LauncherChoice;
  /** What the user chose for this project (null: never chose). */
  remembered: LauncherChoice | null;
  setChoice(choice: LauncherChoice): void;
}

export function useLauncherChoice(): LauncherChoiceView {
  const root = useStore((s) => s.server?.project.root);
  const terminal = useStore((s) => s.server?.project.terminal);
  const pick = useLauncher((s) => (root !== undefined && Object.hasOwn(s.picks, root) ? s.picks[root] : undefined));
  const agents = useLauncher((s) => s.agents);
  const stored = useMemo(() => loadChoice(root), [root]);
  const remembered = pick ?? stored;
  const available = terminalsOf({ terminal }).available;
  const offered = useHalugraphAiOffered();
  const { shown } = useOffer();
  const problem = useCloudMe(siteAiStuck);
  return {
    choice: choiceOf(root, { remembered, agents, available, aiOffered: offered, shown, problem }),
    remembered,
    setChoice: (choice) => rememberChoice(root, choice),
  };
}

/** *(brands)* The site's own AI cannot start now: it has a problem, or the gateway failed to say whether this account has it. */
const siteAiStuck = (s: { me: CloudMeResponse | null; error: string | null }) => (s.me === null ? s.error !== null : !!s.me.ai?.problem);

/** The option shown as selected: `autoChoice`, or *(brands)* `listedChoice` on a site with a list (Manual while it is empty: nothing is shown). */
function choiceOf(root: string | undefined, o: { remembered: LauncherChoice | null; agents: AgentCliInfo[] | null; available: boolean; aiOffered: boolean; shown: AgentOffer; problem: boolean }): LauncherChoice {
  if (!o.available || o.shown === null) return autoChoice(o.remembered, o.agents, o.available, o.aiOffered);
  // while the gateway is still asked the site's own AI keeps its place, so the selection does not jump
  const siteReady = !o.problem && (o.aiOffered || useCloudMe.getState().me === null);
  return listedChoice({ shown: o.shown, remembered: o.remembered, rememberedAi: loadAiChoice(root), agents: o.agents, siteReady }) ?? 'manual';
}

// ---------------------------------------------------------------------------
// *(brands, spec §13.18)* the AIs the site offers
// ---------------------------------------------------------------------------

export interface OfferView {
  /** The brand's list as this page and this project server have it; null: no list, everything as before brands. */
  offer: AgentOffer;
  /** The part of it for this account (`shownOffer`). */
  shown: AgentOffer;
  /** What this page offers this account beyond the project server's older list, in one line (`restartOfferText`); null: nothing. */
  restart: string | null;
  /** Why there is nothing to start, for when there is not: `restart`, else `nothingOfferedText`. */
  nothing: string;
}

function offerView(server: AgentOffer, me: CloudMeResponse | null): OfferView {
  const page = pageOffer();
  const offer = joinOffers(page, server);
  const missing = page === null || server === null ? [] : shownOffer(page.filter((a) => !server.includes(a)), me);
  const restart = missing.length === 0 ? null : restartOfferText(missing);
  return { offer, shown: shownOffer(offer, me), restart, nothing: restart ?? nothingOfferedText(page ?? offer ?? [], halugraphAiSite()) };
}

export function offerNow(): OfferView {
  return offerView(useLauncher.getState().offered, useCloudMe.getState().me);
}

export function useOffer(): OfferView {
  const server = useLauncher((s) => s.offered);
  const me = useCloudMe((s) => s.me);
  return useMemo(() => offerView(server, me), [server, me]);
}

/** Whether the site still offers what an agent's terminal ran (its **Restart**). */
export function useMayRestart(info: Pick<TerminalInfo, 'agent' | 'ai'> | undefined): boolean {
  const { offer } = useOffer();
  return !info?.agent || mayLaunch(offer, info.agent, info.ai);
}

/** The launcher's options, in order (`offeredChoices`). */
export function useOfferedChoices(): LauncherChoice[] {
  const agents = useLauncher((s) => s.agents);
  return offeredChoices(agents, agents !== null, useOffer().shown);
}

// ---------------------------------------------------------------------------
// *(halugraph AI, spec §13.17 The launcher)*
// ---------------------------------------------------------------------------

/** Whether this page runs behind the gateway, now (outside React): the project says hosted, or the page's meta. */
export function hostedPageNow(): boolean {
  return hostedOf(useStore.getState().server?.project) !== null || isHostedPage();
}

/** Is halugraph AI offered now (outside React: one-click starts, the launch)? */
export function halugraphAiOfferedNow(): boolean {
  const { offer } = offerNow();
  return (offer === null || offer.includes('site')) && halugraphAiOffered(useLauncher.getState().agents, useCloudMe.getState().me, hostedPageNow());
}

/** Is halugraph AI offered (the capability, `me.ai`, a hosted page)? */
export function useHalugraphAiOffered(): boolean {
  const agents = useLauncher((s) => s.agents);
  const me = useCloudMe((s) => s.me);
  const hosted = useHostedPage();
  const { offer } = useOffer();
  return (offer === null || offer.includes('site')) && halugraphAiOffered(agents, me, hosted);
}

export interface AiChoiceView {
  /** The sub-choice shown (picked in this page, else remembered, else preselected); null while not offered. */
  choice: AiChoice | null;
  /** The options, in order. */
  choices: readonly AiChoice[];
  /** The sub-choice remembered at the last Start (null: never). */
  remembered: AiChoice | null;
  setChoice(choice: AiChoice): void;
}

/** The sub-choice "Model for OpenCode" of the current project (only while halugraph AI is offered). */
export function useAiChoice(): AiChoiceView {
  const root = useStore((s) => s.server?.project.root);
  const offered = useHalugraphAiOffered();
  const pick = useLauncher((s) => (root !== undefined && Object.hasOwn(s.aiPicks, root) ? s.aiPicks[root] : undefined));
  // read again after a launch (Start saves it)
  const pending = useLauncher((s) => s.pending);
  const remembered = useMemo(() => loadAiChoice(root), [root, pending]);
  const opencode = useLauncher((s) => s.agents?.find((a) => a.id === 'opencode'));
  const { shown } = useOffer();
  const problem = useCloudMe((s) => !!s.me?.ai?.problem);
  const choices = shown === null ? AI_CHOICES : listedAiChoices(shown);
  const preselected = shown === null ? aiPreselection(remembered, true, opencode) : listedAiPreselection(remembered, choices, problem);
  return {
    choice: offered ? (pick && choices.includes(pick) ? pick : preselected) : null,
    choices,
    remembered,
    setChoice: (choice) => {
      if (root !== undefined) useLauncher.setState((s) => ({ aiPicks: { ...s.aiPicks, [root]: choice } }));
    },
  };
}

export interface AiModelsView extends AiModelsChosen {
  setModel(model: string): void;
}

/** *(halugraph AI)* The models of the current project and the one shown as selected (`aiModelsChosen`); null without `me.ai`. */
export function useAiModels(): AiModelsView | null {
  const root = useStore((s) => s.server?.project.root);
  const ai = useCloudMe((s) => s.me?.ai);
  const agents = useLauncher((s) => s.agents);
  const pick = useLauncher((s) => (root !== undefined && Object.hasOwn(s.aiModelPicks, root) ? s.aiModelPicks[root] : undefined));
  const pending = useLauncher((s) => s.pending); // Start saves it
  const remembered = useMemo(() => ({ local: loadAiLocal(root), model: loadAiModel(root) }), [root, pending]);
  if (!ai) return null;
  return {
    ...aiModelsChosen(ai, halugraphAiOf(agents), { pick, ...remembered }),
    setModel: (model) => {
      if (root !== undefined) useLauncher.setState((s) => ({ aiModelPicks: { ...s.aiModelPicks, [root]: model } }));
    },
  };
}

/**
 * The models now (outside React), and the one a click without the card starts: the remembered one, else the default. What is only picked in
 * the card counts when the pick or the remembered one is the local model: the click must not start the other side of the two.
 */
export function aiModelsNow(): AiModelsChosen | null {
  const ai = useCloudMe.getState().me?.ai;
  if (!ai) return null;
  const root = useStore.getState().server?.project.root;
  const { agents, aiModelPicks } = useLauncher.getState();
  const picked = root !== undefined && Object.hasOwn(aiModelPicks, root) ? aiModelPicks[root] : undefined;
  const local = loadAiLocal(root);
  return aiModelsChosen(ai, halugraphAiOf(agents), { pick: local !== null || isAiLocalModel(picked) ? picked : undefined, local, model: loadAiModel(root) });
}

/** *(the local model)* The user chose it for this project, here or at an earlier start: nothing may start Gemini in its place. */
export function aiLocalWantedNow(): boolean {
  const root = useStore.getState().server?.project.root;
  const { aiModelPicks } = useLauncher.getState();
  return loadAiLocal(root) !== null || (root !== undefined && Object.hasOwn(aiModelPicks, root) && isAiLocalModel(aiModelPicks[root]));
}

/**
 * `model` for the request. A Gemini model is named only to a workspace that lists its models; the local one always, also where there is
 * nothing else to choose, because a request without a name means Gemini.
 */
export const aiStartOf = (model: string | undefined): HalugraphAiStart => (model !== undefined && (isAiLocalModel(model) || halugraphAiOf(useLauncher.getState().agents)?.models) ? { model } : {});

/** Why halugraph AI cannot start with one click, if it is what would. */
function aiProblemNow(): string | undefined {
  const now = aiModelsNow();
  if (now?.chosen === 'gone') return AI_LOCAL_GONE;
  if (now?.chosen === 'local') return aiLocalStuck(now.local!) ?? undefined;
  const problem = useCloudMe.getState().me?.ai?.problem?.text;
  if (problem !== undefined || !now) return problem;
  return now.model === null ? HALUGRAPH_AI_MODELS_RESTART : (aiModelBlocker(now.model, now.models) ?? undefined);
}

/**
 * What one click does for OpenCode now: start it with halugraph AI or its own AI, or why not. Locally
 * (never offered, nothing remembered) always its own AI, as before.
 */
export function opencodeOneClick(): OpencodeQuickChoice {
  const root = useStore.getState().server?.project.root;
  const o = { offered: halugraphAiOfferedNow(), remembered: loadAiChoice(root), problem: aiProblemNow() };
  const { shown } = offerNow();
  return shown === null ? opencodeQuickChoice(o) : listedQuickChoice({ ...o, choices: listedAiChoices(shown) });
}

/** *(halugraph AI)* The status bar's OpenCode entry when one click would start halugraph AI; the local model is named. */
export function halugraphAiStatusLabel(): string {
  const now = aiModelsNow();
  return now?.chosen === 'local' ? halugraphAiLocalStatusLabel(now.local!.name) : HALUGRAPH_AI_STATUS_LABEL;
}

/** A one-click start that may not start halugraph AI: OpenCode chosen in the Agent panel, which is shown, and why. */
function showAiBlocker(text: string): void {
  chooseLauncherOption('opencode');
  workbench.showPanel('agent');
  notify(text, 'info', { title: 'Start the agent' });
}

/**
 * *(halugraph AI)* One click on OpenCode (the status bar's entry, the quick start): starts what `opencodeOneClick`
 * says, or shows the Agent panel with the reason. Returns whether it started.
 */
export function startOpenCodeOneClick(): boolean {
  const pick = opencodeOneClick();
  if ('blocked' in pick) {
    showAiBlocker(pick.blocked);
    return false;
  }
  void startAgent('opencode', pick.start === 'halugraph' ? { model: aiModelsNow()?.id } : undefined);
  return true;
}

/** Select (and remember) an option for the current project — e.g. from the status bar menu. */
export function chooseLauncherOption(choice: LauncherChoice): void {
  rememberChoice(useStore.getState().server?.project.root, choice);
}

function rememberChoice(root: string | undefined, choice: LauncherChoice): void {
  if (root === undefined) return;
  // *(auto start)* a launch tells the project server what the user chose; an agent started by hand has none
  if (choice === 'manual' && hostedPageNow()) void api.setAutoStart({ allowed: false }).catch(() => undefined);
  saveChoice(root, choice);
  useLauncher.setState((s) => ({ picks: { ...s.picks, [root]: choice } }));
}

/** The chosen model, while the site offers several; with a single one an earlier choice is forgotten. An older workspace that has only one of several is no choice. *(the local model)* It is remembered beside them, until a start with Gemini. */
function rememberAiModel(root: string | undefined, model: string | undefined): void {
  const local = isAiLocalModel(model);
  saveAiLocal(root, local ? model : null);
  if (local) return;
  if ((useCloudMe.getState().me?.ai?.models?.length ?? 0) < 2) saveAiModel(root, null);
  else if (model !== undefined && (aiModelsNow()?.models.length ?? 0) > 1) saveAiModel(root, model);
}

function stopWatching(): void {
  unwatch?.();
  unwatch = null;
  if (lingerTimer) clearTimeout(lingerTimer);
  lingerTimer = null;
}

/** Forget the launch a moment after its agent said hello (the presence card takes over). */
function watchLaunch(): void {
  stopWatching();
  const check = () => {
    const server = useStore.getState().server;
    const { pending } = useLauncher.getState();
    if (!pending) return stopWatching();
    const phase = launchPhase(pending, server?.terminals, server?.agent, Date.now()).phase;
    if (phase === 'connected' && !lingerTimer) {
      lingerTimer = setTimeout(() => {
        lingerTimer = null;
        dismissLaunch();
      }, CONNECTED_LINGER_MS);
    }
  };
  unwatch = useStore.subscribe(check);
  check();
}

/**
 * Start an agent CLI in a new terminal tab (the terminal feature's `launchAgentTerminal`:
 * `POST /api/agents/launch` + the tab). Remembers the choice; the launch is followed until hello.
 * Resolves once the request answered (the launch is then followed through the state). *(halugraph AI)* `ai`: OpenCode
 * with halugraph AI (the launcher brings the model: always the first prompt); while halugraph AI is offered, an
 * OpenCode start remembers the sub-choice (`halugraph` / `own`), and one with halugraph AI its `model` while the site offers several.
 */
export async function startAgent(agent: AgentCli, ai?: HalugraphAiStart): Promise<void> {
  if (refuseAfterSessionEnd()) return; // (M7) the cloud session ended: a launch would only fail
  const server = useStore.getState().server;
  if (!terminalsOf(server?.project).available) return;
  const halugraph = agent === 'opencode' && ai !== undefined;
  rememberChoice(server?.project.root, agent);
  if (agent === 'opencode' && (halugraph || halugraphAiOfferedNow())) saveAiChoice(server?.project.root, halugraph ? 'halugraph' : 'own');
  const noPrompt = !halugraph && useLauncher.getState().agents?.find((a) => a.id === agent)?.firstPrompt === false;
  const pending: LaunchPending = {
    agent,
    ...(halugraph ? { ai: 'halugraph' as const, ...(ai.model !== undefined ? { aiModel: ai.model } : {}) } : {}),
    startedAt: Date.now(),
    knownIds: (server?.terminals ?? []).map((t) => t.id),
    wasConnected: !!server?.agent.connected,
    ...(noPrompt ? { firstPrompt: false as const } : {}),
  };
  if (pending.ai) rememberAiModel(server?.project.root, pending.aiModel);
  useLauncher.setState({ pending });
  watchLaunch();
  // The terminal feature ignores a request while another terminal is still opening — silently. *(auto start)* So does this.
  if (useTerminalUi.getState().creating || useAutoStart.getState().phase === 'asking') {
    useLauncher.setState({ pending: { ...pending, failure: 'busy' } });
    return;
  }
  let info: TerminalInfo | null = null;
  const got: { answer?: AgentLaunchResponse } = {};
  try {
    info = await launchAgentTerminal(agent, undefined, (a) => (got.answer = a), halugraph ? aiStartOf(ai.model) : undefined);
  } catch (e) {
    console.error('halugraph: agent launch failed', e); // launchAgentTerminal reports its own errors
  }
  // Hidden meanwhile, or a newer launch: this answer is not the one shown any more.
  if (useLauncher.getState().pending?.startedAt !== pending.startedAt || useLauncher.getState().pending?.agent !== agent) return;
  const current = useLauncher.getState().pending!;
  const requestEndedAt = Date.now();
  if (info) {
    // *(OpenCode)* the server checked the model again at launch time: its answer says whether the line had the
    // first prompt (a model set up or removed since the last check), so the progress shows "type the prompt" or not
    const { firstPrompt: _was, ...rest } = current;
    // (halugraph AI) always the first prompt: the launcher brings the model
    const typed = !halugraph && (got.answer ? got.answer.firstPrompt === false : noPrompt);
    useLauncher.setState({ pending: { ...rest, ...(typed ? { firstPrompt: false as const } : {}), terminalId: info.id, requestEndedAt } });
    if (noPrompt) void recheckFirstPrompt(pending.startedAt, agent);
    return;
  }
  useLauncher.setState({ pending: { ...current, failure: 'error', requestEndedAt } });
  // 409 missing / outdated → the launcher shows the install / update hint once the CLIs were re-checked
  void refreshAgents({ force: true });
}

/**
 * *(OpenCode)* The server checked the model again at launch time: ask once more (bypassing its cache) and drop
 * the launch's "type the prompt" when a model is set up now (the line then carried `--prompt`). Only for the
 * launch that asked (`startedAt`, `agent`).
 */
async function recheckFirstPrompt(startedAt: number, agent: AgentCli): Promise<void> {
  await refreshAgents({ force: true });
  const { pending, agents } = useLauncher.getState();
  if (!pending || pending.startedAt !== startedAt || pending.agent !== agent || pending.firstPrompt !== false) return;
  const info = agents?.find((a) => a.id === agent);
  if (!info || info.firstPrompt === false) return;
  const { firstPrompt: _dropped, ...rest } = pending;
  useLauncher.setState({ pending: rest });
}

export function dismissLaunch(): void {
  stopWatching();
  useLauncher.setState({ pending: null });
}

/** Show a terminal tab (an agent's). */
export function openAgentTerminal(id: string): void {
  emitUiEvent('openTerminal', { id });
}

export type QuickStartResult = 'started' | 'pending' | 'connected' | 'panel';

/**
 * One click "start the agent" (status bar, tutorial "Do it for me"): starts the remembered agent (else
 * the first one found) when it is ready; a launch in progress — or that agent already running in a
 * terminal tab without having connected yet — shows its terminal; an agent already
 * connected, a missing / outdated CLI, Manual or terminals off show the Agent panel (the launcher there
 * says what to do); `explain` also says why in a notification (a click that seems to do nothing is worse).
 * *(halugraph AI)* OpenCode starts through `startOpenCodeOneClick` (a blocked halugraph AI always says why).
 */
export async function quickStartAgent(opts: { explain?: boolean } = {}): Promise<QuickStartResult> {
  if (refuseAfterSessionEnd()) return 'panel'; // (M7) the session dialog says what to do
  const before = useStore.getState().server;
  if (before?.agent.connected) {
    workbench.showPanel('agent');
    return 'connected';
  }
  const { pending } = useLauncher.getState();
  if (pending) {
    const phase = launchPhase(pending, before?.terminals, before?.agent, Date.now());
    if (phase.phase === 'opening' || phase.phase === 'starting' || phase.phase === 'started') {
      if ('terminal' in phase) openAgentTerminal(phase.terminal.id);
      return 'pending';
    }
  }
  if (!terminalsAvailable()) {
    workbench.showPanel('agent');
    if (opts.explain) notify(quickStartBlocker('manual', null, false)!, 'info', { title: 'Start the agent' });
    return 'panel';
  }
  await refreshAgents();
  const { agents } = useLauncher.getState();
  const root = useStore.getState().server?.project.root;
  const remembered = root !== undefined ? (useLauncher.getState().picks[root] ?? loadChoice(root)) : null;
  const { offer, shown, nothing } = offerNow();
  if (offer !== null && offeredChoices(agents, agents !== null, shown).length === 0) {
    workbench.showPanel('agent');
    if (opts.explain) notify(nothing, 'info', { title: 'Start the agent' });
    return 'panel';
  }
  const choice = choiceOf(root, { remembered, agents, available: terminalsAvailable(), aiOffered: halugraphAiOfferedNow(), shown, problem: siteAiStuck(useCloudMe.getState()) });
  const status = choice === 'manual' ? null : cliStatus(agents?.find((a) => a.id === choice), false);
  // already running in a tab of its own (a reload, another browser tab), not connected yet: show it
  const running = choice === 'manual' ? undefined : agentTerminals(useStore.getState().server?.terminals, choice).find((t) => t.running);
  if (running) {
    openAgentTerminal(running.id);
    return 'pending';
  }
  // *(halugraph AI)* OpenCode goes through the quick choice: halugraph AI only when remembered and offered now
  if (choice === 'opencode' && status === 'ready') return startOpenCodeOneClick() ? 'started' : 'panel';
  if (choice !== 'manual' && status === 'ready') {
    void startAgent(choice);
    return 'started';
  }
  workbench.showPanel('agent');
  if (opts.explain) {
    const why = quickStartBlocker(choice, status, terminalsAvailable());
    if (why) notify(why, 'info', { title: 'Start the agent' });
  }
  return 'panel';
}

/** The agent terminals of the project, running first (for "Open its terminal"). */
export function useAgentTerminals() {
  const terminals = useStore((s) => s.server?.terminals);
  return useMemo(() => agentTerminals(terminals), [terminals]);
}
