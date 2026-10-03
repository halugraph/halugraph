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
 */
import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import { ApiRequestError, api, createApiClient, type ApiClient, type FetchLike } from '../api/client';
import type { AgentFilesInfo, AgentLaunchResponse } from '../../shared/api';
import type { AgentCli, AgentCliInfo, TerminalInfo } from '../../shared/types';
import { refuseAfterSessionEnd, sessionEnded } from '../cloud/session';
import { emitUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { notify } from '../state/ui';
import { workbench } from '../state/workbench';
import { launchAgentTerminal, useTerminalUi } from '../terminal/terminals';
import { readTerminalToken } from '../terminal/token';
import {
  agentTerminals,
  autoChoice,
  cliStatus,
  launchPhase,
  loadChoice,
  parseAgentFiles,
  parseAgentsAvailable,
  quickStartBlocker,
  saveChoice,
  terminalsOf,
  type LaunchPending,
  type LauncherChoice,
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
  /** *(M7, zip)* **Hide this note** is being sent. */
  dismissing: boolean;
}

const INITIAL: LauncherState = { agents: null, loading: false, error: null, fetchedAt: null, picks: {}, pending: null, agentFiles: null, dismissing: false };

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
  useLauncher.setState({ ...INITIAL, picks: {} }, true);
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

/** {@link fetchAgentsAvailable} with *(M7, zip)* the answer's `agentFiles` (null: none, or not well-formed). */
export async function fetchAgentsAnswer(fetchImpl: FetchLike | null = fetchOverride, opts: { refresh?: boolean } = {}): Promise<{ agents: AgentCliInfo[]; agentFiles: AgentFilesInfo | null }> {
  // TODO(ui-terminal): `api.agentsAvailable({ refresh })` would make the fetch wrapper unnecessary.
  const base: FetchLike | null = opts.refresh ? withRefresh(fetchImpl ?? ((url, init) => fetch(url, init))) : fetchImpl;
  const client: Pick<ApiClient, 'agentsAvailable'> = base ? createApiClient({ fetch: base }) : api;
  try {
    const body = await client.agentsAvailable();
    return { agents: parseAgentsAvailable(body), agentFiles: parseAgentFiles(body) };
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
      useLauncher.setState({ agents: answer.agents, agentFiles: answer.agentFiles, error: null });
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
  return {
    choice: autoChoice(remembered, agents, available),
    remembered,
    setChoice: (choice) => rememberChoice(root, choice),
  };
}

/** Select (and remember) an option for the current project — e.g. from the status bar menu. */
export function chooseLauncherOption(choice: LauncherChoice): void {
  rememberChoice(useStore.getState().server?.project.root, choice);
}

function rememberChoice(root: string | undefined, choice: LauncherChoice): void {
  if (root === undefined) return;
  saveChoice(root, choice);
  useLauncher.setState((s) => ({ picks: { ...s.picks, [root]: choice } }));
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
 * Resolves once the request answered (the launch is then followed through the state).
 */
export async function startAgent(agent: AgentCli): Promise<void> {
  if (refuseAfterSessionEnd()) return; // (M7) the cloud session ended: a launch would only fail
  const server = useStore.getState().server;
  if (!terminalsOf(server?.project).available) return;
  rememberChoice(server?.project.root, agent);
  const noPrompt = useLauncher.getState().agents?.find((a) => a.id === agent)?.firstPrompt === false;
  const pending: LaunchPending = {
    agent,
    startedAt: Date.now(),
    knownIds: (server?.terminals ?? []).map((t) => t.id),
    wasConnected: !!server?.agent.connected,
    ...(noPrompt ? { firstPrompt: false as const } : {}),
  };
  useLauncher.setState({ pending });
  watchLaunch();
  // The terminal feature ignores a request while another terminal is still opening — silently.
  if (useTerminalUi.getState().creating) {
    useLauncher.setState({ pending: { ...pending, failure: 'busy' } });
    return;
  }
  let info: TerminalInfo | null = null;
  const got: { answer?: AgentLaunchResponse } = {};
  try {
    info = await launchAgentTerminal(agent, undefined, (a) => (got.answer = a));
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
    const typed = got.answer ? got.answer.firstPrompt === false : noPrompt;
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
  const choice = autoChoice(remembered, agents, terminalsAvailable());
  const status = choice === 'manual' ? null : cliStatus(agents?.find((a) => a.id === choice), false);
  // already running in a tab of its own (a reload, another browser tab), not connected yet: show it
  const running = choice === 'manual' ? undefined : agentTerminals(useStore.getState().server?.terminals, choice).find((t) => t.running);
  if (running) {
    openAgentTerminal(running.id);
    return 'pending';
  }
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
