/**
 * *(M7, spec §13.6 item 3, §13.9 Releases)* "halugraph was updated — Restart workspace": after a release, a running
 * workspace keeps its old version until it restarts. The flow asks first (terminals and agents stop; unsaved
 * changes are saved first, after Overwrite / Cancel for docs that changed on disk), calls `POST /_/api/workspace/restart`, polls the operation and reloads the page when
 * the workspace is back. The stop it causes closes the sockets with 4503 — expected here, so the session module
 * does not report it (`setWorkspaceRestarting`). The wait has an overall limit (`RESTART_TIMEOUT_MS`, 10 min): a
 * restart that never ends (a gateway that keeps answering "running", or keeps failing slowly) ends in a warning with
 * **Reload**, never in a spinner forever.
 * *(halugraph AI, spec §13.17)* Opened from the launcher's "restart your workspace to get it" line (`reason:
 * 'halugraph-ai'`), the dialog says what the restart gives instead of "halugraph was updated"; `ai-models` when the site's list of models changed; *(brands)* `offer`: the same
 * for AIs the site's brand lists since the project started.
 */
import { ApiRequestError } from '../api/client';
import { confirmOverwrite } from '../commands/overwrite';
import { reportError } from '../commands/registry';
import { useStore } from '../state/store';
import { notify, showDialog, updateToast } from '../state/ui';
import { cloudApi, operationOf, type CloudClient } from './client';
import { refuseAfterSessionEnd, sessionEnded, setWorkspaceRestarting } from './session';
import { say } from '../brand';

export const RESTART_TITLE = 'Restart workspace';
/** Between two polls of the operation (ms). */
export const RESTART_POLL_MS = 1000;
/** Consecutive failed polls before giving up (the gateway or the network is gone). */
const MAX_POLL_ERRORS = 30;
/** The whole wait for the workspace to come back (ms), counted from the restart request. */
export const RESTART_TIMEOUT_MS = 10 * 60 * 1000;
/** What the page says when that time is up (quoted in docs/user/cloud.md). */
export const RESTART_TIMEOUT_TEXT = 'Your workspace did not come back within 10 minutes.';
const RESTART_TIMEOUT_HINT = 'Reload the page to try again, or look at the Workspace card on your dashboard.';

export interface RestartDeps {
  client?: CloudClient;
  reload?: () => void;
  sleep?: (ms: number) => Promise<void>;
  /** The clock of the overall limit (ms). */
  now?: () => number;
  /** Why the page offers it: a release (default), or *(halugraph AI)* a project started before halugraph AI. */
  reason?: 'update' | 'halugraph-ai' | 'ai-models' | 'offer';
}

/** The dialog's first line per reason. */
const RESTART_LEAD: Record<NonNullable<RestartDeps['reason']>, string> = {
  update: say('halugraph was updated. Restarting your workspace starts it again with the new version.'),
  'halugraph-ai': say('Restarting your workspace gives this project halugraph AI.'),
  'ai-models': say("Restarting your workspace gives this project halugraph AI's current models."),
  offer: 'Restarting your workspace gives this project the AI agents this site offers now.',
};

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
  const now = deps.now ?? (() => Date.now());
  if (refuseAfterSessionEnd()) return; // signed out / access removed / stopped: the session dialog says what to do
  useStore.getState().flushPendingEdits();
  const dirty = useStore.getState().isDirty();
  const go = dirty ? 'Save and restart' : 'Restart workspace';
  const res = await showDialog({
    title: 'Restart workspace?',
    markdown:
      `${RESTART_LEAD[deps.reason ?? 'update']}\n\n` +
      '- Its **terminals and agents stop** (start them again afterwards).\n' +
      '- Your files stay.' +
      (dirty ? '\n- Your **unsaved changes are saved first**.' : '') +
      '\n\nThe page reloads when the workspace is back.',
    actions: ['Cancel', go],
  });
  if (res.action !== go) return;
  try {
    if (!(await confirmOverwrite())) return;
    if (dirty || useStore.getState().isDirty()) await useStore.getState().save();
  } catch (e) {
    reportError(e, RESTART_TITLE);
    return;
  }
  setWorkspaceRestarting(true);
  const toast = notify('Restarting your workspace… The page reloads when it is back.', 'info', { title: RESTART_TITLE, progress: true });
  const fail = (e: unknown) => {
    setWorkspaceRestarting(false);
    updateToast(toast, { progress: false, level: 'info', message: 'The workspace was not restarted.' });
    reportError(e, RESTART_TITLE);
  };
  const started = now();
  let id: string;
  try {
    const op = operationOf(await client.restartWorkspace());
    if (!op) throw new Error(say('unexpected answer from halugraph'));
    id = op.id;
  } catch (e) {
    fail(e);
    return;
  }
  const timedOut = () => {
    if (now() - started < RESTART_TIMEOUT_MS) return false;
    setWorkspaceRestarting(false);
    updateToast(toast, {
      progress: false,
      level: 'warning',
      message: `${RESTART_TIMEOUT_TEXT}\n${RESTART_TIMEOUT_HINT}`,
      actions: [{ label: 'Reload', run: reload }],
    });
    return true;
  };
  let errors = 0;
  while (!sessionEnded()) {
    await sleep(RESTART_POLL_MS);
    if (sessionEnded()) break;
    if (timedOut()) return;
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
        fail(withHint(say('halugraph did not answer while the workspace restarted.'), 'Reload the page.'));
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
