/**
 * Terminal tabs (spec §11): `ServerState.terminals` drives the `terminal:<id>` dockview tabs, and this
 * module opens, focuses, closes and restarts them. No React (TerminalView renders one tab).
 *
 * - **Sync**: every session in the server's list has a tab (added without stealing focus — also those
 *   another browser tab or the agent launcher opened); a tab whose session is gone closes. Exception: when
 *   the server restarted (its pid changed) the tab stays, marked *ended*, so its output and a Restart
 *   button remain. Titles follow `TerminalInfo.title`.
 * - **Closing** through the tab's ✕, its menu, middle-click or the status strip asks first while the
 *   process runs, then `DELETE`s the session. A tab dockview closes by itself (Close all, Close others …)
 *   gets the same question afterwards (dockview has no veto): *Keep running* puts the tab back. A tab
 *   that comes back at once (Reset layout rebuilds the grid, a drag between groups) is not asked about.
 * - *(chat first)* **Detached**: `detachTerminal(id)` takes the tab away and leaves the session running — nothing is
 *   asked, the sync does not add it back. `showTerminal(id)`, Ctrl+` and the full editor (`attachTerminals`) bring it
 *   back. Outside the full editor a session gets a tab only when somebody shows it.
 * - *(terminal button)* **Hidden by the user**: `hideTerminals()` detaches the terminals of the dock or of one group, also one that
 *   ended with its server (its Restart is still wanted), and remembers them: `showHiddenTerminals()` and Ctrl+` bring back these, in
 *   their order, with the same one in front. `useTerminalUi.onScreen` says whether a terminal is on screen.
 * - **Keys**: `toggleTerminal()` (Ctrl+`): in a terminal → back to the last other panel; else focus the
 *   last terminal, or open one. `newTerminal()` (Ctrl+Shift+`).
 * - The `openTerminal` UI event: `{id}` shows that session, `{agent}` launches the agent CLI
 *   (`POST /api/agents/launch`), `{}` opens a new shell.
 * - *(halugraph AI, spec §13.17)* `launchAgentTerminal(…, ai)` sends `ai: 'halugraph'` (OpenCode with halugraph AI; its
 *   tab is titled "OpenCode · halugraph AI" by the server), and Restart of such a terminal sends it again.
 * - **Ctrl+W** cannot be kept from the browser: while a terminal has the keyboard, leaving the page asks
 *   first (`beforeunload`); the sessions survive anyway and come back on the next visit.
 * - Terminals unavailable (`ProjectInfo.terminal.available` false, or a server without terminals) →
 *   the placeholder tab (`terminal`) explains why and shows the manual instructions.
 */
import type { DockviewApi, IDockviewPanel } from 'dockview-react';
import { create } from 'zustand';
import type { AgentLaunchResponse } from '../../shared/api';
import type { AgentCli, ServerState, TerminalInfo, TerminalShellKind } from '../../shared/types';
import { api as defaultApi, ApiRequestError, type ApiClient } from '../api/client';
import { refuseAfterSessionEnd, sessionEnded } from '../cloud/session';
import { reportError } from '../commands/registry';
import { TERMINAL_PLACEHOLDER_ID, isTerminalPanelId, parseTerminalPanelId, terminalPanelId } from '../layout/panelIds';
import { onDefaultLayoutBuilt, terminalPlaceholderOptions, terminalPanelOptions, terminalPosition } from '../layout/placement';
import { onUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { notify, showDialog } from '../state/ui';
import { arrangementOf, useView } from '../state/view';
import { getDockApi, workbench } from '../state/workbench';
import { readTerminalToken } from './token';
import { AGENT_LABEL, say } from '../brand';

/** Agent CLI display names. */
export const AGENT_NAMES: Record<AgentCli, string> = AGENT_LABEL;

/**
 * The display name of an agent CLI, or null for an id this UI does not know (*(OpenCode)* the contract may
 * gain CLIs: a newer server's agent terminal shows as a plain agent terminal; own keys only — never
 * `constructor` & co.).
 */
export function agentName(agent: string | undefined): string | null {
  return agent !== undefined && Object.hasOwn(AGENT_NAMES, agent) ? AGENT_NAMES[agent as AgentCli] : null;
}

/** Why a terminal request was refused when the page carries no terminal token. */
export const NO_TOKEN_HINT =
  say('This page has no terminal token: open halugraph from the address the halugraph server printed (not a saved copy of the page; with npm run dev, reload once the halugraph server runs), then try again.');

/** Default terminal size before the first fit. */
export const DEFAULT_SIZE = { cols: 80, rows: 24 } as const;
/** Approximate cell size (px) of the 13 px monospace font, to size a new session before its first fit. */
const CELL = { width: 7.8, height: 17 } as const;
/** Height (px) of the status strip under the terminal. */
export const STATUS_STRIP_HEIGHT = 26;

/** Why a tab has no live session any more (shown in its status strip). */
export type EndedReason = 'server-restarted' | 'gone';

/** localStorage key of the screen reader mode (a per-browser choice, JSON boolean). */
export const SCREEN_READER_KEY = 'halugraph.terminal.screenReader.v1';

/** The stored screen reader mode (false when unset, unreadable or blocked). */
export function readScreenReaderSetting(): boolean {
  try {
    return JSON.parse(localStorage.getItem(SCREEN_READER_KEY) ?? 'false') === true;
  } catch {
    return false;
  }
}

interface TerminalUiState {
  /** Sessions whose tab stays although the server no longer has them. */
  ended: Record<string, EndedReason>;
  /** The terminal that had the keyboard last. */
  lastFocused: string | null;
  /** A terminal is the shown tab of its group. */
  onScreen: boolean;
  /** A session is being created (the placeholder shows a spinner; commands ignore repeats). */
  creating: boolean;
  /**
   * xterm's screen reader mode for every terminal (a11y): the output as an accessible text tree and new
   * output announced. Off by default (it costs rendering time); remembered in this browser.
   */
  screenReader: boolean;
}

export const useTerminalUi = create<TerminalUiState>()(() => ({ ended: {}, lastFocused: null, onScreen: false, creating: false, screenReader: readScreenReaderSetting() }));

/** Turn the terminals' screen reader mode on / off (live, all terminals) and remember it. */
export function setTerminalScreenReader(on: boolean): void {
  useTerminalUi.setState({ screenReader: on });
  try {
    localStorage.setItem(SCREEN_READER_KEY, JSON.stringify(on));
  } catch {
    // storage blocked: on for this page only
  }
}

/** Injectable dependencies (tests). */
export interface TerminalDeps {
  api: Pick<ApiClient, 'createTerminal' | 'deleteTerminal' | 'launchAgent'>;
  confirm: (opts: { title: string; markdown: string; actions: string[] }) => Promise<string>;
}

const defaultDeps: TerminalDeps = {
  api: defaultApi,
  confirm: async (opts) => (await showDialog(opts)).action,
};
let deps: TerminalDeps = defaultDeps;

/** Test helper: replace the api / dialog. */
export function setTerminalDepsForTests(d: Partial<TerminalDeps>): void {
  deps = { ...defaultDeps, ...d };
}

// ---------------------------------------------------------------------------
// module state
// ---------------------------------------------------------------------------

/** Sessions being closed by us: never re-added by the sync, never asked about again. */
const closing = new Set<string>();
/** Sessions whose tab dockview closed while we ask whether to keep them: not re-added meanwhile. */
const asking = new Set<string>();
/** Running sessions without a tab (see `detachTerminal`), the one detached last at the end. */
const detached = new Set<string>();
/** What the user hid, in the order of the tabs, and the one that was in front. One that gets a tab again is taken out (`addTab`). */
let putAway: { ids: string[]; front: string | null } = { ids: [], front: null };
/** Last TerminalInfo seen per session (an ended tab keeps its shell / agent for Restart). */
const known = new Map<string, TerminalInfo>();
/** The server pid of the last synced state (null before the first state). */
let lastPid: number | null = null;
/** The last active panel that is not a terminal (Ctrl+` from a terminal goes back there). */
let lastOtherPanel: string | null = null;
/** Current size per mounted terminal view (new sessions start at the size of an open one). */
const viewSizes = new Map<string, { cols: number; rows: number }>();
/** Focus requests per session: the view focuses xterm when it can. */
const focusListeners = new Map<string, Set<() => void>>();
const pendingFocus = new Map<string, number>();
/** How long a focus request waits for its view to mount (ms). */
const FOCUS_TTL_MS = 5000;

function dock(): DockviewApi | null {
  return getDockApi();
}

/** The server's session list (undefined = no state yet). */
function sessions(): TerminalInfo[] | undefined {
  const server = useStore.getState().server;
  if (!server) return undefined;
  return server.terminals ?? [];
}

/** The session with this id (from the server, else the last one seen). */
export function terminalInfo(id: string): TerminalInfo | undefined {
  return sessions()?.find((t) => t.id === id) ?? known.get(id);
}

/** Whether this server can open terminals, and why not. */
export function terminalAvailability(server: ServerState | null = useStore.getState().server): { available: boolean; reason?: string } {
  const t = server?.project.terminal;
  if (!server) return { available: false, reason: say('Not connected to the halugraph server yet.') };
  if (!t) return { available: false, reason: say('This halugraph server has no terminal support.') };
  return t.available ? { available: true } : { available: false, reason: t.reason || 'Terminals are turned off on this server.' };
}

// ---------------------------------------------------------------------------
// focus
// ---------------------------------------------------------------------------

/** A view subscribes to focus requests for its session. Returns an unsubscribe function. */
export function onTerminalFocusRequest(id: string, fn: () => void): () => void {
  let set = focusListeners.get(id);
  if (!set) focusListeners.set(id, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0 && focusListeners.get(id) === set) focusListeners.delete(id);
  };
}

/** The view consumes a focus request made before it could take it (on mount / once xterm is ready). */
export function takePendingTerminalFocus(id: string): boolean {
  const at = pendingFocus.get(id);
  pendingFocus.delete(id);
  return at !== undefined && performance.now() - at <= FOCUS_TTL_MS;
}

function requestFocus(id: string): void {
  const set = focusListeners.get(id);
  pendingFocus.set(id, performance.now());
  if (!set || set.size === 0) return;
  for (const fn of [...set]) {
    try {
      fn();
    } catch (e) {
      console.error('halugraph: terminal focus failed', e);
    }
  }
}

/** The view reports that xterm got the keyboard. */
export function noteTerminalFocused(id: string): void {
  if (useTerminalUi.getState().lastFocused !== id) useTerminalUi.setState({ lastFocused: id });
}

/** The view reports its size (after a fit), and null when it unmounts. */
export function noteTerminalSize(id: string, size: { cols: number; rows: number } | null): void {
  if (size) viewSizes.set(id, size);
  else viewSizes.delete(id);
}

/** The session whose view has the keyboard, else null. */
export function focusedTerminal(): string | null {
  const el = document.activeElement;
  const host = el instanceof Element ? el.closest('[data-terminal-id]') : null;
  return host?.getAttribute('data-terminal-id') || null;
}

// ---------------------------------------------------------------------------
// tabs
// ---------------------------------------------------------------------------

function terminalPanels(api: DockviewApi): IDockviewPanel[] {
  return api.panels.filter((p) => parseTerminalPanelId(p.id) !== null);
}

/**
 * A tab title from a terminal's title: agents by name; a bare path (Git Bash sets `MINGW64:/c/…/project`,
 * PowerShell / cmd the executable's path) shortened to its last segment. Other titles stay as they are.
 */
export function displayTitle(info: Pick<TerminalInfo, 'title' | 'kind' | 'agent'>): string {
  const raw = info.title.trim();
  const name = info.kind === 'agent' ? agentName(info.agent) : null;
  if (name && (!raw || raw === info.agent)) return name;
  if (!raw) return info.kind === 'agent' ? 'Agent' : 'Terminal';
  const path = /^(?:(?:MINGW(?:32|64)|MSYS|UCRT64|CLANG(?:32|64|ARM64)):)?((?:[A-Za-z]:)?[\\/].*)$/.exec(raw);
  if (!path) return raw;
  const parts = path[1].split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : raw;
}

function titleOf(info: TerminalInfo): string {
  return displayTitle(info);
}

/** Take the tab of a session away and leave the session running (module header, *Detached*). */
export function detachTerminal(id: string): void {
  detached.delete(id);
  detached.add(id);
  dock()?.getPanel(terminalPanelId(id))?.api.close();
}

/** Mark every terminal tab of `api` as detached: the dock is about to be rebuilt without them. */
export function detachTerminals(api: DockviewApi): void {
  for (const panel of terminalPanels(api)) detached.add(sessionOf(panel));
}

const sessionOf = (panel: IDockviewPanel): string => parseTerminalPanelId(panel.id)!;
const inFront = (panel: IDockviewPanel): boolean => panel.group.activePanel === panel;

/** Whether a terminal without a tab can be shown: its session exists, or it ended with its server. */
const canShow = (id: string): boolean => (sessions()?.some((t) => t.id === id) ?? false) || (id in useTerminalUi.getState().ended && known.has(id));

/** The terminals the user hid that have no tab yet. */
const hiddenByUser = (): string[] => putAway.ids.filter(canShow);

/**
 * *(terminal button)* The user hides the terminals of `group` (default: all of them). Nothing ends. In the full editor the keyboard
 * goes back to the last other panel when a terminal had it (`hadKeyboard`: or the button pressed, which goes too). True: it
 * was there in another arrangement, and the caller finds it a place.
 */
export function hideTerminals(group?: string, hadKeyboard = false): boolean {
  const api = dock();
  const panels = api ? terminalPanels(api).filter((p) => group === undefined || p.group.id === group) : [];
  if (!api || panels.length === 0) return false;
  const typing = focusedTerminal();
  const ids = panels.map(sessionOf);
  const shown = panels.filter(inFront).map(sessionOf);
  const { lastFocused } = useTerminalUi.getState();
  const lost = hadKeyboard || (typing !== null && ids.includes(typing));
  const back = lastOtherPanel; // closing a tab activates its neighbour
  putAway = { ids: [...hiddenByUser(), ...ids], front: shown.find((id) => id === lastFocused) ?? shown[0] ?? null };
  const full = arrangementOf(useView.getState()) === 'full';
  // else its neighbour becomes the active one, and a graph then takes the keyboard
  if (!full && api.activePanel && ids.includes(parseTerminalPanelId(api.activePanel.id) ?? '')) api.getPanel('agent')?.api.setActive();
  for (const id of ids) detachTerminal(id);
  if (!lost) return false;
  if (!full) return true;
  lastOtherPanel = back;
  leaveTerminal(api);
  return false;
}

/**
 * *(terminal button)* Bring back what the user hid; else the terminal behind another tab, else the detached one used last. The keyboard
 * stays where it is. Returns the one in front, null when there is none.
 */
export function showHiddenTerminals(): string | null {
  const api = dock();
  if (!api) return null;
  const { lastFocused } = useTerminalUi.getState();
  const mine = hiddenByUser();
  const tabs = terminalPanels(api).map(sessionOf);
  const from = mine.length > 0 ? mine : tabs.length > 0 ? tabs : [...detached].filter(canShow);
  const front = from.find((id) => id === (mine.length > 0 ? putAway.front : lastFocused)) ?? from.at(-1);
  if (front === undefined) return null;
  // the first tab of a new group is its shown one: nothing is activated then, which would move the keyboard to an editor
  const panel = addTab(api, terminalInfo(front)!);
  for (const id of mine) if (id !== front) addTab(api, terminalInfo(id)!, mine.indexOf(id) < mine.indexOf(front) ? { before: panel } : {});
  if (!inFront(panel)) panel.api.setActive();
  return front;
}

function noteOnScreen(api: DockviewApi): void {
  const onScreen = terminalPanels(api).some(inFront);
  if (useTerminalUi.getState().onScreen !== onScreen) useTerminalUi.setState({ onScreen });
}

/**
 * The terminals on screen, for a dock that is rebuilt as it is: call the answer afterwards, and they have their tabs
 * again, and the one that had the keyboard has it too.
 */
export function keepTerminals(api: DockviewApi): () => void {
  const ids = terminalPanels(api).map((p) => parseTerminalPanelId(p.id)!);
  const typing = focusedTerminal();
  return () => {
    for (const id of ids) {
      const info = sessions()?.find((t) => t.id === id);
      if (info) addTab(api, info);
    }
    // for the view that mounts next: the one of the old tab still listens
    if (typing !== null) pendingFocus.set(typing, performance.now());
  };
}

/** The terminals that ended with their server have a tab again: their Restart is still wanted. */
function attachEnded(api: DockviewApi): void {
  for (const id of Object.keys(useTerminalUi.getState().ended)) if (known.has(id) && !closing.has(id)) addTab(api, known.get(id)!);
}

/** Every session has its tab again (the full editor). */
export function attachTerminals(api: DockviewApi): void {
  attachEnded(api);
  detached.clear();
  syncTerminalTabs(api, useStore.getState().server);
}

/** Add the tab of a session (no focus change unless `activate`). */
function addTab(api: DockviewApi, info: TerminalInfo, opts: { activate?: boolean; nextTo?: string; before?: IDockviewPanel } = {}): IDockviewPanel {
  detached.delete(info.id);
  if (putAway.ids.includes(info.id)) putAway.ids = putAway.ids.filter((id) => id !== info.id);
  const existing = api.getPanel(terminalPanelId(info.id));
  if (existing) {
    if (opts.activate) existing.api.setActive();
    return existing;
  }
  const next = opts.nextTo ? api.getPanel(opts.nextTo) : undefined;
  const { before } = opts;
  const beside = before ? { referencePanel: before.id, direction: 'within' as const, index: before.group.panels.indexOf(before) } : next ? { referencePanel: next.id, direction: 'within' as const } : null;
  const { position, size } = beside ? { position: beside, size: undefined } : terminalPosition(api);
  const panel = api.addPanel({
    ...terminalPanelOptions(info.id, titleOf(info)),
    ...(position ? { position } : {}),
    ...size,
    ...(opts.activate ? {} : { inactive: true }),
  });
  api.getPanel(TERMINAL_PLACEHOLDER_ID)?.api.close();
  return panel;
}

/** Remove a tab without asking (our own close path). */
function removeTab(api: DockviewApi, id: string): void {
  closing.add(id);
  api.getPanel(terminalPanelId(id))?.api.close();
}

/**
 * Bring the tabs in line with the server's list (see the module header). Exported for tests; runs on
 * every store change of `server`.
 */
export function syncTerminalTabs(api: DockviewApi, server: ServerState | null): void {
  if (!server) return;
  const list = server.terminals ?? [];
  const pid = server.project.pid;
  const restarted = lastPid !== null && pid !== lastPid;
  const firstState = lastPid === null;
  lastPid = pid;
  const ids = new Set(list.map((t) => t.id));
  for (const info of list) known.set(info.id, info);

  // Ended / gone sessions
  const ended = { ...useTerminalUi.getState().ended };
  let endedChanged = false;
  for (const panel of terminalPanels(api)) {
    const id = parseTerminalPanelId(panel.id)!;
    if (ids.has(id)) {
      if (ended[id]) {
        delete ended[id];
        endedChanged = true;
      }
      continue;
    }
    if (ended[id]) continue;
    if (closing.has(id)) continue;
    if (restarted) {
      ended[id] = 'server-restarted';
      endedChanged = true;
    } else {
      // Closed elsewhere (another browser tab, the server) or a stale tab of a restored layout.
      removeTab(api, id);
      closing.delete(id);
      if (!firstState) known.delete(id);
    }
  }
  if (endedChanged) useTerminalUi.setState({ ended });

  // Sessions without a tab
  const showAll = arrangementOf(useView.getState()) === 'full';
  for (const info of list) {
    if (closing.has(info.id) || asking.has(info.id) || detached.has(info.id)) continue;
    const panel = api.getPanel(terminalPanelId(info.id));
    // *(auto start)* one that nobody asked for makes no room for itself: a tab only where there are tabs
    if (!panel && (!showAll || (info.auto && terminalPosition(api).position?.direction !== 'within'))) detached.add(info.id);
    else if (!panel) addTab(api, info);
    else if (panel.title !== titleOf(info)) panel.api.setTitle(titleOf(info));
  }
  for (const id of [...detached]) {
    if (ids.has(id) || ended[id]) continue;
    detached.delete(id);
    known.delete(id);
  }
  // Forget closes the server has completed.
  for (const id of [...closing]) {
    if (!ids.has(id) && !api.getPanel(terminalPanelId(id))) {
      closing.delete(id);
      known.delete(id);
    }
  }
}

/** A session size for a new terminal: an open terminal's size, else estimated from where the tab will go. */
export function newSessionSize(api: DockviewApi | null = dock()): { cols: number; rows: number } {
  const open = useTerminalUi.getState().lastFocused;
  const size = (open && viewSizes.get(open)) || [...viewSizes.values()][0];
  if (size) return { ...size };
  if (!api) return { ...DEFAULT_SIZE };
  const ref = terminalPosition(api).position;
  const refId = ref && 'referencePanel' in ref && typeof ref.referencePanel === 'string' ? ref.referencePanel : null;
  const group = refId ? api.getPanel(refId)?.group : undefined;
  const width = group?.api.width ?? 0;
  const height = group?.api.height ?? 0;
  if (!width || !height) return { ...DEFAULT_SIZE };
  const cols = Math.floor((width - 20) / CELL.width);
  const rows = Math.floor((height - 35 - STATUS_STRIP_HEIGHT) / CELL.height);
  // A collapsed / not yet laid out group: the first fit sizes the session anyway.
  if (cols < 20 || rows < 5) return { ...DEFAULT_SIZE };
  return { cols: Math.min(500, cols), rows: Math.min(200, rows) };
}

/** Show the placeholder tab (terminals unavailable / creation failed). */
function showPlaceholder(api: DockviewApi): void {
  const existing = api.getPanel(TERMINAL_PLACEHOLDER_ID);
  if (existing) {
    existing.api.setActive();
    return;
  }
  const { position, size } = terminalPosition(api);
  api.addPanel({ ...terminalPlaceholderOptions(), ...(position ? { position } : {}), ...size });
}

/** Open a tab for a session the server just created, activate and focus it. */
function openCreated(info: TerminalInfo, nextTo?: string): void {
  known.set(info.id, info);
  const api = dock();
  if (!api) return;
  closing.delete(info.id);
  asking.delete(info.id);
  addTab(api, info, { activate: true, nextTo });
  requestFocus(info.id);
}

/** `hidden` (asked once the session exists): leave it without a tab. */
async function createSession(run: (size: { cols: number; rows: number }) => Promise<TerminalInfo>, errorTitle: string, nextTo?: string, hidden?: () => boolean): Promise<TerminalInfo | null> {
  // (M7) the cloud session ended: the request would only fail — the session dialog says what to do instead
  if (refuseAfterSessionEnd()) return null;
  const api = dock();
  if (!terminalAvailability().available) {
    if (api) showPlaceholder(api);
    return null;
  }
  if (useTerminalUi.getState().creating) return null;
  useTerminalUi.setState({ creating: true });
  try {
    const info = await run(newSessionSize(api));
    if (hidden?.()) {
      known.set(info.id, info);
      detached.add(info.id);
    } else openCreated(info, nextTo);
    return info;
  } catch (e) {
    if (e instanceof ApiRequestError && e.status === 403 && readTerminalToken() === null) {
      // The page did not come from the halugraph server (a saved copy; a dev server that could not reach it): no token.
      notify(`${e.message}\n${NO_TOKEN_HINT}`, 'error', { title: errorTitle });
    } else reportError(e, errorTitle);
    return null;
  } finally {
    useTerminalUi.setState({ creating: false });
  }
}

/** Open a new shell terminal (Ctrl+Shift+`). Resolves the session, or null when none could be opened. */
export function newTerminal(opts: { shell?: TerminalShellKind; nextTo?: string } = {}): Promise<TerminalInfo | null> {
  return createSession(
    async (size) => (await deps.api.createTerminal({ ...size, ...(opts.shell ? { shell: opts.shell } : {}) })).terminal,
    'New terminal',
    opts.nextTo,
  );
}

/** *(halugraph AI)* A start with halugraph AI; `model`: the Gemini model, only for a workspace that lists several, or the local model, always (without a name Gemini starts). */
export interface HalugraphAiStart {
  model?: string;
}

const aiRequest = (ai: HalugraphAiStart) => ({ ai: 'halugraph' as const, ...(ai.model !== undefined ? { aiModel: ai.model } : {}) });

/**
 * Start an agent CLI in a new terminal (the launcher's `openTerminal {agent}`). `onAnswer` gets the server's answer
 * (*(OpenCode)* its `firstPrompt: false` says the line had no first prompt). *(halugraph AI, spec §13.17)* `ai`:
 * OpenCode with halugraph AI (`AgentLaunchRequest.ai`, `model` as `aiModel`; without it the request is unchanged). *(chat first)* OpenCode asks
 * nothing in its terminal, so outside the full editor it gets no tab, unless its first prompt has to be typed there.
 */
export function launchAgentTerminal(agent: AgentCli, nextTo?: string, onAnswer?: (answer: AgentLaunchResponse) => void, ai?: HalugraphAiStart): Promise<TerminalInfo | null> {
  const name = agentName(agent);
  let typed = false;
  return createSession(
    async (size) => {
      const answer = await deps.api.launchAgent({ agent, ...size, ...(ai ? aiRequest(ai) : {}) });
      typed = answer.firstPrompt === false;
      onAnswer?.(answer);
      return answer.terminal;
    },
    name ? `Start ${name}` : 'Start the agent',
    nextTo,
    () => agent === 'opencode' && !typed && arrangementOf(useView.getState()) !== 'full',
  );
}

/**
 * *(auto start, spec §13.17)* Ask the project server to start halugraph AI by itself. Unlike every other launch it is nobody's
 * click: no tab in front, no focus, no message when it is refused or fails, and a terminal can be opened meanwhile. The tab comes
 * with the state (`syncTerminalTabs`). null: it was not started.
 */
export async function launchQuietly(ai: HalugraphAiStart = {}): Promise<TerminalInfo | null> {
  if (sessionEnded() || !terminalAvailability().available) return null;
  try {
    return (await deps.api.launchAgent({ agent: 'opencode', ...newSessionSize(), ...aiRequest(ai), auto: true })).terminal;
  } catch {
    return null;
  }
}

/** *(chat first)* The tab of a running session, in sight, without giving it the keyboard. */
export function openTerminalTab(id: string): void {
  const api = dock();
  const info = sessions()?.find((t) => t.id === id);
  if (api && info) addTab(api, info);
}

/** Show (activate + focus) a session's tab; false when the session does not exist. */
export function showTerminal(id: string): boolean {
  const api = dock();
  if (!api) return false;
  const panel = api.getPanel(terminalPanelId(id));
  if (panel) {
    panel.api.setActive();
    requestFocus(id);
    return true;
  }
  if (!canShow(id)) return false;
  openCreated(terminalInfo(id)!);
  return true;
}

/** Ctrl+` (see the module header). */
export async function toggleTerminal(): Promise<void> {
  const api = dock();
  if (!api) return;
  if (focusedTerminal() !== null) {
    leaveTerminal(api);
    return;
  }
  if (hiddenByUser().length > 0) {
    showTerminal(showHiddenTerminals()!);
    return;
  }
  const tabs = terminalPanels(api);
  if (tabs.length > 0) {
    const last = useTerminalUi.getState().lastFocused;
    const target = tabs.find((p) => parseTerminalPanelId(p.id) === last) ?? tabs.find((p) => p.api.isVisible) ?? tabs[tabs.length - 1];
    showTerminal(parseTerminalPanelId(target.id)!);
    return;
  }
  const hidden = showHiddenTerminals();
  if (hidden !== null) {
    showTerminal(hidden);
    return;
  }
  if (!terminalAvailability().available) {
    showPlaceholder(api);
    return;
  }
  await newTerminal();
}

/** Give the keyboard back to the last other panel (a graph editor takes it through workbench.openGraph). */
function leaveTerminal(api: DockviewApi): void {
  const target = (lastOtherPanel && api.getPanel(lastOtherPanel)) || api.panels.find((p) => !isTerminalPanelId(p.id) && p.api.isVisible);
  if (!target) {
    (document.activeElement as HTMLElement | null)?.blur?.();
    return;
  }
  if (target.id.startsWith('graph:')) {
    workbench.openGraph(target.id.slice('graph:'.length));
    return;
  }
  target.api.setActive();
  const root = [...document.querySelectorAll<HTMLElement>('.hlg-panel')].find((el) => el.getAttribute('data-panel') === target.id);
  const focusable = root?.querySelector<HTMLElement>('[role="application"], [tabindex="0"], button, input, textarea, [href]');
  (focusable ?? root)?.focus?.();
  if (document.activeElement && focusedTerminal() !== null) (document.activeElement as HTMLElement).blur?.();
}

/** Ask before ending a running session; true = go ahead. */
async function confirmClose(info: TerminalInfo | undefined): Promise<boolean> {
  if (!info?.running) return true;
  const name = info.kind === 'agent' ? agentName(info.agent) : null;
  const what = name ? `${name} is still running in **${titleOf(info)}**` : `**${titleOf(info)}** is still running`;
  const action = await deps.confirm({
    title: 'Close terminal?',
    markdown: `${what}. Closing the terminal ends it and everything started in it.`,
    actions: ['Cancel', 'Close terminal'],
  });
  return action === 'Close terminal';
}

async function deleteSession(id: string): Promise<void> {
  try {
    await deps.api.deleteTerminal(id);
  } catch (e) {
    if (e instanceof ApiRequestError && e.status === 404) return; // already gone
    closing.delete(id);
    reportError(e, 'Close terminal');
    const api = dock();
    if (api) syncTerminalTabs(api, useStore.getState().server); // the session still exists: its tab comes back
  }
}

/**
 * Close a terminal tab: ask while the process runs (unless `force`), then end the session. Resolves
 * false when the user kept it.
 */
export async function closeTerminal(id: string, opts: { force?: boolean } = {}): Promise<boolean> {
  const info = terminalInfo(id);
  const ended = useTerminalUi.getState().ended[id];
  if (!opts.force && !ended && !(await confirmClose(info))) return false;
  const api = dock();
  if (api) removeTab(api, id);
  forgetEnded(id);
  if (ended || !sessions()?.some((t) => t.id === id)) {
    closing.delete(id);
    known.delete(id);
    return true;
  }
  await deleteSession(id);
  return true;
}

function forgetEnded(id: string): void {
  const { ended } = useTerminalUi.getState();
  if (!(id in ended)) return;
  const next = { ...ended };
  delete next[id];
  useTerminalUi.setState({ ended: next });
}

/**
 * Restart an exited / ended terminal: a new session with the same shell or agent, in the same place. *(halugraph AI)*
 * OpenCode started with halugraph AI starts with it again (`TerminalInfo.ai`), and with the same model.
 */
export async function restartTerminal(id: string): Promise<TerminalInfo | null> {
  const info = terminalInfo(id);
  const panelId = terminalPanelId(id);
  const next =
    info?.kind === 'agent' && info.agent
      ? await launchAgentTerminal(info.agent, panelId, undefined, info.ai === 'halugraph' ? { ...(info.aiModel !== undefined ? { model: info.aiModel } : {}) } : undefined)
      : await newTerminal({ ...(info?.shell && info.shell !== 'default' ? { shell: info.shell } : {}), nextTo: panelId });
  if (next) await closeTerminal(id, { force: true });
  return next;
}

// ---------------------------------------------------------------------------
// installation
// ---------------------------------------------------------------------------

/** dockview removed a terminal tab on its own (Close all …): ask afterwards (module header). */
function onPanelRemoved(api: DockviewApi, panelId: string): void {
  const id = parseTerminalPanelId(panelId);
  if (!id || closing.has(id) || detached.has(id)) return;
  queueMicrotask(() => {
    if (api.getPanel(panelId) || closing.has(id) || detached.has(id)) return; // back already (layout rebuilt, moved)
    const info = sessions()?.find((t) => t.id === id);
    if (!info) {
      forgetEnded(id);
      return;
    }
    if (!info.running) {
      closing.add(id);
      void deleteSession(id);
      return;
    }
    asking.add(id);
    void confirmClose(info).then((close) => {
      asking.delete(id);
      if (close) {
        closing.add(id);
        void deleteSession(id);
      } else {
        const now = sessions()?.find((t) => t.id === id);
        if (now) addTab(api, now, { activate: true });
      }
    });
  });
}

/**
 * Wire terminals into the workbench (layout/Workbench.tsx calls it when dockview is ready): the sync,
 * the removal question, focus tracking, the `openTerminal` event and Reset layout. Returns the uninstall function.
 */
export function installTerminals(api: DockviewApi): () => void {
  syncTerminalTabs(api, useStore.getState().server);
  const offStore = useStore.subscribe((s, prev) => {
    if (s.server !== prev.server) syncTerminalTabs(api, s.server);
  });
  noteOnScreen(api);
  const subs = [
    api.onDidLayoutChange(() => noteOnScreen(api)),
    api.onDidRemovePanel((p) => onPanelRemoved(api, p.id)),
    api.onDidActivePanelChange((e) => {
      if (e.panel && !isTerminalPanelId(e.panel.id)) lastOtherPanel = e.panel.id;
    }),
  ];
  const offLayout = onDefaultLayoutBuilt((a) => {
    if (a !== api) return;
    attachEnded(a);
    detached.clear();
    for (const info of sessions() ?? []) if (!closing.has(info.id) && !asking.has(info.id)) addTab(a, info);
  });
  // Ctrl+W never reaches a page (the browser closes the tab), and shells use it to delete a word: while a
  // terminal has the keyboard, the browser asks before the page goes away.
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (focusedTerminal() === null) return;
    e.preventDefault();
    e.returnValue = ''; // older browsers need it to ask
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  const offEvent = onUiEvent('openTerminal', ({ id, agent }) => {
    if (id) {
      if (!showTerminal(id)) notify('That terminal has ended.', 'info', { title: 'Terminal' });
      return;
    }
    if (agent) void launchAgentTerminal(agent);
    else void newTerminal();
  });
  return () => {
    offStore();
    window.removeEventListener('beforeunload', onBeforeUnload);
    for (const s of subs) s.dispose();
    offLayout();
    offEvent();
  };
}

/** Test helper: forget all module state. */
export function resetTerminalsForTests(): void {
  closing.clear();
  asking.clear();
  detached.clear();
  putAway = { ids: [], front: null };
  known.clear();
  viewSizes.clear();
  focusListeners.clear();
  pendingFocus.clear();
  lastPid = null;
  lastOtherPanel = null;
  deps = defaultDeps;
  useTerminalUi.setState({ ended: {}, lastFocused: null, onScreen: false, creating: false, screenReader: false }, true);
}
