/**
 * *(M7, spec §13.6 item 3)* Whether the page's cloud session ended, and why. Behind the gateway a 401 or a WebSocket
 * close 4401 means signed out, 4403 access removed, 4503 the workspace stopped. Once that happened, every loop that
 * talks to the workspace stops for good (the UI WebSocket, terminal sockets, operation and usage polling — they
 * subscribe with {@link onSessionEnded}) and `SessionDialog` says what to do.
 *
 * **Confirmed by the gateway.** A 401 from the project's API and a 4401 / 4403 close of a project socket pass
 * through the user's workspace, which is untrusted (code run by a compile can take its server over): it could fake
 * them to show the genuine "You were signed out" dialog. So they end the session only after the gateway's own
 * `GET /_/api/me` agrees ({@link confirmSessionEnd}: 401 → signed out, or access removed after a 4403; 403 → access
 * removed; anything else → not ended — the caller treats it as a workspace error). 4503 ends it at once (the dialog
 * only offers Reload). On a hosted page a socket attempt that closed before it opened asks too: the browser never
 * sees the 401 of a refused upgrade ({@link sessionEndedByClose}).
 *
 * Actions that need the workspace and would only fail now (a terminal, an agent launch, push / pull, a workspace
 * restart) check {@link refuseAfterSessionEnd} and are disabled or hidden (`useCloudSession`).
 *
 * Local mode never ends a session (the local server sends neither 401 nor these codes, and the page has no
 * storage-scope meta), so all of this is inert there. No dependency on the store or the API client: the API
 * client, the sockets and the store import this module.
 */
import { create } from 'zustand';
import { WS_CLOSE_ACCESS_REMOVED, WS_CLOSE_SIGNED_OUT, WS_CLOSE_WORKSPACE_STOPPING } from '../../shared/api';
import { CLOUD_API_PREFIX } from '../../shared/cloudApi';
import { readStorageScope } from '../state/storageScope';
import { say } from '../brand';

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

/** Asks the gateway about the session: the HTTP status of `GET /_/api/me`, 0 when it could not be asked. */
export type SessionProbe = () => Promise<number>;

const defaultProbe: SessionProbe = async () => {
  try {
    const res = await globalThis.fetch(`${CLOUD_API_PREFIX}/me`, { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' });
    return res.status;
  } catch {
    return 0;
  }
};

let probe: SessionProbe = defaultProbe;
/** The question in flight (many 401s at once ask once). */
let asking: Promise<number> | null = null;

function askGateway(): Promise<number> {
  if (!asking) {
    const p: Promise<number> = (async () => {
      try {
        const status = await probe();
        return typeof status === 'number' && Number.isFinite(status) ? status : 0;
      } catch {
        return 0;
      }
    })();
    asking = p;
    void p.finally(() => {
      if (asking === p) asking = null;
    });
  }
  return asking;
}

/**
 * A sign from the project scope that the session ended (a 401 from the project API: `signed-out`; a close 4401:
 * `signed-out`, 4403: `access-removed`). The workspace relays those, so the gateway decides: `GET /_/api/me` → 401
 * ends the session with `suspected`, 403 as access removed; any other answer (200: the workspace said it, not the
 * gateway; a network failure) leaves it going. Resolves whether the session ended. Never rejects.
 */
export async function confirmSessionEnd(suspected: 'signed-out' | 'access-removed'): Promise<boolean> {
  const status = await askGateway();
  if (status === 401) reportSessionEnd(suspected);
  else if (status === 403) reportSessionEnd('access-removed');
  else return false;
  return true;
}

/** Whether this page is served by the cloud gateway (its storage-scope meta). */
const onHostedPage = (): boolean => readStorageScope() !== null;

/**
 * A socket to the project closed (`code`: its close code or null; `opened`: whether this attempt had opened). True
 * when the cloud session ended and the loop must stop for good; false when reconnecting may help; a promise when the
 * gateway is asked first (nothing reconnects meanwhile):
 * - the session already ended → true;
 * - 4503 (the workspace stopping) → ended at once;
 * - 4401 / 4403 → {@link confirmSessionEnd};
 * - on a hosted page, an attempt that closed before it opened → {@link confirmSessionEnd} (a refused upgrade's 401
 *   is invisible to the browser — it reports 1006);
 * - anything else (an ordinary drop) → false.
 */
export function sessionEndedByClose(code: number | null, opened: boolean): boolean | Promise<boolean> {
  if (sessionEnded()) return true;
  if (code === WS_CLOSE_WORKSPACE_STOPPING) {
    reportSessionEnd('workspace-stopped');
    return true;
  }
  if (code === WS_CLOSE_SIGNED_OUT) return confirmSessionEnd('signed-out');
  if (code === WS_CLOSE_ACCESS_REMOVED) return confirmSessionEnd('access-removed');
  if (!opened && onHostedPage()) return confirmSessionEnd('signed-out');
  return false;
}

/** Test helper: how the gateway is asked (null: the real `GET /_/api/me`). */
export function setSessionProbeForTests(fn: SessionProbe | null): void {
  probe = fn ?? defaultProbe;
  asking = null;
}

/** Whether the session ended (every loop checks this before trying again). */
export function sessionEnded(): boolean {
  return useCloudSession.getState().ended !== null;
}

/**
 * For an action that needs the workspace (a terminal, an agent launch, push, pull, a workspace restart): true when the
 * session ended — the action must not run, and the session dialog shows again (it says what to do instead).
 */
export function refuseAfterSessionEnd(): boolean {
  if (!sessionEnded()) return false;
  setSessionDialogHidden(false);
  return true;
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
    body: say('This account can no longer use halugraph.com. Your projects are kept. If you think this is a mistake, ask the administrator.'),
    short: 'Access removed',
  },
  'workspace-stopped': {
    title: 'Your workspace stopped — reload to start it',
    body: 'A workspace stops after a while without use, or when the administrator stops it. Your files are kept.',
    short: 'Workspace stopped',
  },
};

/** Test helper (also forgets an injected probe). */
export function resetCloudSessionForTests(): void {
  listeners.clear();
  probe = defaultProbe;
  asking = null;
  useCloudSession.setState({ ended: null, restarting: false, dialogHidden: false });
}
