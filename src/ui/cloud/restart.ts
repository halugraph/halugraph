/**
 * *(M7, spec §13.6 item 3, §13.9 Releases)* "halugraph was updated — Restart workspace": after a release, a running
 * workspace keeps its old version until it restarts. The flow asks first (terminals and agents stop; unsaved
 * changes are saved first), calls `POST /_/api/workspace/restart`, polls the operation and reloads the page when
 * the workspace is back. The stop it causes closes the sockets with 4503 — expected here, so the session module
 * does not report it (`setWorkspaceRestarting`).
 */
import { ApiRequestError } from '../api/client';
import { reportError } from '../commands/registry';
import { useStore } from '../state/store';
import { notify, showDialog, updateToast } from '../state/ui';
import { cloudApi, operationOf, type CloudClient } from './client';
import { sessionEnded, setWorkspaceRestarting } from './session';

export const RESTART_TITLE = 'Restart workspace';
/** Between two polls of the operation (ms). */
export const RESTART_POLL_MS = 1000;
/** Consecutive failed polls before giving up (the gateway or the network is gone). */
const MAX_POLL_ERRORS = 30;

export interface RestartDeps {
  client?: CloudClient;
  reload?: () => void;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** An Error carrying the server's hint (reportError shows both). */
function withHint(message: string, hint?: string): Error {
  return Object.assign(new Error(message), hint ? { hint } : {});
}

/** Ask, save if needed, restart, wait, reload. Never throws (failures become toasts). */
export async function restartWorkspace(deps: RestartDeps = {}): Promise<void> {
  const client = deps.client ?? cloudApi;
  const reload = deps.reload ?? (() => window.location.reload());
  const sleep = deps.sleep ?? defaultSleep;
  useStore.getState().flushPendingEdits();
  const dirty = useStore.getState().isDirty();
  const go = dirty ? 'Save and restart' : 'Restart workspace';
  const res = await showDialog({
    title: 'Restart workspace?',
    markdown:
      'halugraph was updated. Restarting your workspace starts it again with the new version.\n\n' +
      '- Its **terminals and agents stop** (start them again afterwards).\n' +
      '- Your files stay.' +
      (dirty ? '\n- Your **unsaved changes are saved first**.' : '') +
      '\n\nThe page reloads when the workspace is back.',
    actions: ['Cancel', go],
  });
  if (res.action !== go) return;
  if (dirty) {
    try {
      await useStore.getState().save();
    } catch (e) {
      reportError(e, RESTART_TITLE);
      return;
    }
  }
  setWorkspaceRestarting(true);
  const toast = notify('Restarting your workspace… The page reloads when it is back.', 'info', { title: RESTART_TITLE, progress: true });
  const fail = (e: unknown) => {
    setWorkspaceRestarting(false);
    updateToast(toast, { progress: false, level: 'info', message: 'The workspace was not restarted.' });
    reportError(e, RESTART_TITLE);
  };
  let id: string;
  try {
    const op = operationOf(await client.restartWorkspace());
    if (!op) throw new Error('unexpected answer from halugraph');
    id = op.id;
  } catch (e) {
    fail(e);
    return;
  }
  let errors = 0;
  while (!sessionEnded()) {
    await sleep(RESTART_POLL_MS);
    if (sessionEnded()) break;
    let op;
    try {
      op = operationOf(await client.operation(id));
      errors = 0;
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 404) {
        fail(withHint('The restart was lost.', 'Reload the page to start your workspace.'));
        return;
      }
      if (++errors >= MAX_POLL_ERRORS) {
        fail(withHint('halugraph did not answer while the workspace restarted.', 'Reload the page.'));
        return;
      }
      continue;
    }
    if (!op || op.state === 'running') continue;
    if (op.state === 'done') {
      updateToast(toast, { progress: false, level: 'success', message: 'Your workspace is back — reloading…' });
      reload();
      return;
    }
    fail(withHint(op.error?.message ?? 'The workspace could not be restarted.', op.error?.hint));
    return;
  }
  updateToast(toast, { progress: false, level: 'info', message: 'Stopped waiting for the restart.' });
}
