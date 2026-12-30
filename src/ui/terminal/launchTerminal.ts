/**
 * *(chat first, spec §11.1)* The terminal of an agent started from the simple view. Claude Code and Codex ask there whether
 * they may work in the folder, so it opens below the conversation with a line that says so, and goes by itself (its
 * session runs on) once the agent is connected and nobody typed in it for {@link TYPING_REST_MS}. A launch that failed
 * keeps it, and so does the full editor. When the page is loaded again while the agent still waits there for its first
 * answer, the terminal opens again, without the keyboard. OpenCode asks nothing: `terminals.ts` does not open its terminal at all.
 */
import { create } from 'zustand';
import type { AgentCli } from '../../shared/types';
import { agentPlace, agentTerminals, launchPhase, type LaunchPending } from '../launcher/model';
import { useLauncher } from '../launcher/state';
import { useStore } from '../state/store';
import { arrangementOf, chatOnly, useView } from '../state/view';
import { detachTerminal, focusedTerminal, openTerminalTab } from './terminals';

/** The terminal stays while the user typed in it less than this long ago (ms). */
export const TYPING_REST_MS = 5000;

/** The terminal that closes by itself, if there is one. */
export const useLaunchTerminal = create<{ id: string | null; agent: AgentCli | null }>()(() => ({ id: null, agent: null }));

/** Where the keyboard goes when the terminal that had it goes (the message box). */
let giveFocus: (() => void) | null = null;
export function onLaunchTerminalGone(fn: () => void): () => void {
  giveFocus = fn;
  return () => {
    if (giveFocus === fn) giveFocus = null;
  };
}

/** *(terminal button)* The user hid the terminal that had the keyboard, outside the full editor. */
export const giveFocusBack = (): void => giveFocus?.();

/** When somebody last typed in that terminal (ms), whichever way. */
let typedAt = -Infinity;
/** The key row and the swipes press keys that no keyboard event tells of. */
export function noteTyped(terminal: string): void {
  if (useLaunchTerminal.getState().id === terminal) typedAt = Date.now();
}

let uninstall: (() => void) | null = null;

/** Follow the launches of this page (idempotent; the conversation calls it on mount). */
export function ensureLaunchTerminal(): void {
  if (uninstall) return;
  typedAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // a copy: the launcher forgets its launch when the user hides the progress
  let launch: LaunchPending | null = null;
  const forget = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    launch = null;
    if (useLaunchTerminal.getState().id !== null) useLaunchTerminal.setState({ id: null, agent: null });
  };
  const close = () => {
    timer = null;
    const { id } = useLaunchTerminal.getState();
    if (id === null) return;
    const rest = typedAt + TYPING_REST_MS - Date.now();
    if (rest > 0) {
      timer = setTimeout(close, rest);
      return;
    }
    const hadFocus = focusedTerminal() === id;
    forget();
    detachTerminal(id);
    if (hadFocus) giveFocus?.();
  };
  /** Whether the state the page was loaded with has been looked at. */
  let looked = false;
  const adopt = () => {
    const server = useStore.getState().server;
    if (looked || !server || useView.getState().view === null) return;
    looked = true;
    if (!chatOnly(useView.getState()) || useLauncher.getState().pending || server.agent.connected || agentPlace(server.agent, server.terminals) !== 'starting') return;
    const terminal = agentTerminals(server.terminals)[0];
    if (!terminal.agent || terminal.agent === 'opencode') return;
    launch = { agent: terminal.agent, startedAt: Date.now(), knownIds: [], wasConnected: false, terminalId: terminal.id };
    useLaunchTerminal.setState({ id: terminal.id, agent: terminal.agent });
    openTerminalTab(terminal.id);
  };
  const follow = () => {
    adopt();
    if (!chatOnly(useView.getState())) {
      if (arrangementOf(useView.getState()) === 'full') forget();
      return;
    }
    const { pending } = useLauncher.getState();
    const { id } = useLaunchTerminal.getState();
    if (pending?.terminalId !== undefined && pending.terminalId !== id && pending.agent !== 'opencode') {
      if (timer) clearTimeout(timer);
      timer = null;
      typedAt = -Infinity;
      launch = pending;
      useLaunchTerminal.setState({ id: pending.terminalId, agent: pending.agent });
    }
    if (!launch || timer !== null) return;
    const server = useStore.getState().server;
    if (launchPhase(launch, server?.terminals, server?.agent, Date.now()).phase === 'connected') close();
  };
  const onInput = (e: Event) => {
    const terminal = e.target instanceof Element ? e.target.closest('[data-terminal-id]')?.getAttribute('data-terminal-id') : null;
    if (terminal) noteTyped(terminal);
  };
  const offs = [useLauncher.subscribe(follow), useStore.subscribe(follow), useView.subscribe(follow)];
  document.addEventListener('keydown', onInput, true);
  document.addEventListener('paste', onInput, true);
  uninstall = () => {
    for (const off of offs) off();
    document.removeEventListener('keydown', onInput, true);
    document.removeEventListener('paste', onInput, true);
    forget();
  };
  follow();
}

/** Test helper: stop following and forget the terminal. */
export function resetLaunchTerminalForTests(): void {
  uninstall?.();
  uninstall = null;
  giveFocus = null;
}
