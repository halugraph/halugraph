/**
 * *(M7, spec §13.6 item 3)* Whether the page's cloud session ended, and why. Behind the gateway a 401 from any
 * request or a WebSocket close 4401 means signed out, 4403 access removed, 4503 the workspace stopped. Once that
 * happened, every loop that talks to the workspace stops for good (the UI WebSocket, terminal sockets, operation
 * and usage polling — they subscribe with {@link onSessionEnded}) and `SessionDialog` says what to do.
 *
 * Local mode never ends a session (the local server sends neither 401 nor these codes), so all of this is inert
 * there. No dependency on the store: the API client, the sockets and the store import this module.
 */
import { create } from 'zustand';
import { WS_CLOSE_ACCESS_REMOVED, WS_CLOSE_SIGNED_OUT, WS_CLOSE_WORKSPACE_STOPPING } from '../../shared/api';

export type SessionEnd = 'signed-out' | 'access-removed' | 'workspace-stopped';

export interface CloudSessionState {
  /** Why the session ended; null while it is fine. */
  ended: SessionEnd | null;
  /** "Restart workspace" is running: the stop it causes is expected, not reported. */
  restarting: boolean;
  /** The user closed the dialog (the status bar item shows it again). */
  dialogHidden: boolean;
}

/** A later report only replaces an earlier one that says less (access removed explains a sign-out). */
const RANK: Record<SessionEnd, number> = { 'workspace-stopped': 1, 'signed-out': 2, 'access-removed': 3 };

export const useCloudSession = create<CloudSessionState>()(() => ({ ended: null, restarting: false, dialogHidden: false }));

const listeners = new Set<(end: SessionEnd) => void>();

/** Record that the session ended (keeps the more telling reason). Idempotent. */
export function reportSessionEnd(end: SessionEnd): void {
  const cur = useCloudSession.getState();
  if (end === 'workspace-stopped' && cur.restarting) return;
  if (cur.ended !== null && RANK[cur.ended] >= RANK[end]) return;
  const first = cur.ended === null;
  useCloudSession.setState({ ended: end, dialogHidden: false });
  if (!first) return;
  for (const fn of [...listeners]) {
    try {
      fn(end);
    } catch (e) {
      console.error('halugraph: a session-end listener failed', e);
    }
  }
}

/** A WebSocket closed with `code`: true (and recorded) when it is one of the gateway's codes. */
export function endSessionFromCloseCode(code: number | null): boolean {
  if (code === WS_CLOSE_SIGNED_OUT) reportSessionEnd('signed-out');
  else if (code === WS_CLOSE_ACCESS_REMOVED) reportSessionEnd('access-removed');
  else if (code === WS_CLOSE_WORKSPACE_STOPPING) reportSessionEnd('workspace-stopped');
  else return false;
  return true;
}

/** Whether the session ended (every loop checks this before trying again). */
export function sessionEnded(): boolean {
  return useCloudSession.getState().ended !== null;
}

/**
 * Run `fn` once when the session ends (at once when it already has). Returns an unsubscribe function.
 */
export function onSessionEnded(fn: (end: SessionEnd) => void): () => void {
  const ended = useCloudSession.getState().ended;
  if (ended !== null) {
    fn(ended);
    return () => {};
  }
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** "Restart workspace" started (true) or failed (false). */
export function setWorkspaceRestarting(on: boolean): void {
  useCloudSession.setState({ restarting: on });
}

/** Close (true) or show again (false) the session dialog. */
export function setSessionDialogHidden(hidden: boolean): void {
  useCloudSession.setState({ dialogHidden: hidden });
}

/** What the page says when the session ended (title, body) and in the status bar (short). */
export const SESSION_END_TEXT: Record<SessionEnd, { title: string; body: string; short: string }> = {
  'signed-out': {
    title: 'You were signed out',
    body: 'Sign in again to keep working. Changes you have not saved cannot be saved until then.',
    short: 'Signed out',
  },
  'access-removed': {
    title: 'Your access was removed',
    body: 'This GitHub account can no longer use halugraph.com. Your projects are kept. If you think this is a mistake, ask the administrator.',
    short: 'Access removed',
  },
  'workspace-stopped': {
    title: 'Your workspace stopped — reload to start it',
    body: 'A workspace stops after a while without use, or when the administrator stops it. Your files are kept.',
    short: 'Workspace stopped',
  },
};

/** Test helper. */
export function resetCloudSessionForTests(): void {
  listeners.clear();
  useCloudSession.setState({ ended: null, restarting: false, dialogHidden: false });
}
