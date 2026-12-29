/**
 * *(installers, spec §7.7, §14.5)* File → **Stop halugraph…** (`file.stopHalugraph`, registered in `builtin.ts`): a
 * desktop-started server has no console to press Ctrl+C in, so the editor can stop it. Local mode only — never with
 * `ProjectInfo.hosted` or on the gateway's page (`stopVisible`).
 *
 * The flow (`stopHalugraph`): the confirmation (`stopConfirmTitle`, `stopConfirm` naming the project,
 * `stopConfirmButton`), unsaved changes saved first (the question then says so; Overwrite / Cancel for docs that changed
 * on disk; Cancel there or a failed save stops nothing), `POST
 * /api/shutdown`, then the stopped state (`useStopped`), which the status bar shows as `stoppedStatus` with the root
 * quoted for the user's shell (`stoppedText`, `rootArg`) in place of `Reconnecting…`. When the connection comes back
 * after it dropped (the project was started again) the state clears (`nextStopped`, driven by the status bar).
 */
import { create } from 'zustand';
import { DESKTOP_TEXT, fillText } from '../../shared/desktop';
import { quoteCmd, quotePosix, quotePowerShell, type TerminalShell } from '../../shared/shellCommands';
import { api, isHostedPage } from '../api/client';
import { useStore } from '../state/store';
import { showDialog } from '../state/ui';
import { confirmOverwrite } from './overwrite';
import { reportError } from './registry';

/** The title of its error toasts: the menu entry without its ellipsis. */
export const STOP_TITLE = DESKTOP_TEXT.stopMenu.replace(/…$/, '');
/** Added to the question when there are unsaved changes (not a spec text: see the WP11 report). */
export const STOP_SAVES_FIRST = 'Your unsaved changes are saved first.';

/** The server was stopped from this page; `disconnected` once its connection dropped. */
export interface Stopped {
  root: string;
  disconnected: boolean;
}

export const useStopped = create<{ stopped: Stopped | null }>(() => ({ stopped: null }));

/** Tests: not stopped. */
export function resetStoppedForTests(): void {
  useStopped.setState({ stopped: null }, true);
}

/** The command is offered: a loaded project in local mode (not `hosted`, not the gateway's page). */
export function stopVisible(): boolean {
  const project = useStore.getState().server?.project;
  return !!project && !project.hosted && !isHostedPage();
}

/** Markdown-escape a name for the question (shown literally). */
function mdLiteral(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!<>|~]/g, '\\$&');
}

export interface StopDeps {
  /** `POST /api/shutdown` (default `api.shutdown`). */
  shutdown?: () => Promise<void>;
}

/** Ask, save if needed, stop the server. Never throws (failures become error toasts). */
export async function stopHalugraph(deps: StopDeps = {}): Promise<void> {
  if (!stopVisible()) return;
  const store = useStore.getState();
  const project = store.server!.project;
  store.flushPendingEdits();
  const dirty = useStore.getState().isDirty();
  const name = store.hlg?.name || project.hlg?.name || project.root;
  const res = await showDialog({
    title: DESKTOP_TEXT.stopConfirmTitle,
    markdown: fillText(DESKTOP_TEXT.stopConfirm, { project: mdLiteral(name) }) + (dirty ? `\n\n${STOP_SAVES_FIRST}` : ''),
    actions: ['Cancel', DESKTOP_TEXT.stopConfirmButton],
  });
  if (res.action !== DESKTOP_TEXT.stopConfirmButton) return;
  try {
    if (!(await confirmOverwrite())) return;
    if (useStore.getState().isDirty()) await useStore.getState().save();
    await (deps.shutdown ?? (() => api.shutdown()))();
  } catch (e) {
    reportError(e, STOP_TITLE);
    return;
  }
  useStopped.setState({ stopped: { root: project.root, disconnected: false } });
}

/** `<root>` as the user types it after `halugraph` in `shell` (spec §5.1: quoted when needed, as `userShellQuote`). */
export function rootArg(shell: TerminalShell, root: string): string {
  if (shell === 'posix' || shell === 'gitbash') return quotePosix(root);
  if (/^[A-Za-z0-9_\-.\\/:]+$/.test(root)) return root;
  return shell === 'cmd' ? quoteCmd(root) : quotePowerShell(root);
}

/** The status bar's line once stopped (`stoppedStatus`). */
export function stoppedText(root: string, shell: TerminalShell): string {
  return fillText(DESKTOP_TEXT.stoppedStatus, { root: rootArg(shell, root) });
}

/**
 * The stopped state after the connection state `connected`: marked once the connection dropped, cleared when it is
 * back after that (the project was started again), unchanged otherwise (the answer can come before the socket closes).
 */
export function nextStopped(stopped: Stopped | null, connected: boolean): Stopped | null {
  if (!stopped) return null;
  if (!connected) return stopped.disconnected ? stopped : { ...stopped, disconnected: true };
  return stopped.disconnected ? null : stopped;
}
