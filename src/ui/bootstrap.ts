/**
 * App startup side effects (kept out of App so components stay pure and testable):
 * register commands, install the global key listener, track closed agent dialogs (Agent timeline),
 * load the project + connect the WebSocket, warn before leaving with unsaved changes, and expose a
 * debug/e2e handle on `window.__halugraph`. *(M7)* Also: cloud mode (storage scope cap, usage polling once the
 * project is hosted — `cloud/install.ts`) and the push state (`git/state.ts` `installGitTracking`). *(Publishing)* The
 * handle carries the Publish store (`cloud/publish.ts`), so screenshots and e2e can stage the dialog. *(agent compiles)*
 * The toasts of a compile the agent requested (`commands/agentCompiles.ts`, spec §7.6).
 */
import { installCloud } from './cloud/install';
import { usePublish } from './cloud/publish';
import { useCloudSession } from './cloud/session';
import { useCloudMe } from './cloud/usage';
import { installAgentCompileToasts } from './commands/agentCompiles';
import { registerBuiltinCommands } from './commands/builtin';
import { installGitTracking, useGit } from './git/state';
import { installGlobalKeybindings } from './commands/keybindings';
import { runCommand } from './commands/registry';
import { pageBackStack } from './components/backCloses';
import { ensureDialogTracking } from './panels/agent/dialogHistory';
import { useStore } from './state/store';
import { notify, useUi } from './state/ui';
import { useView } from './state/view';
import { workbench } from './state/workbench';

export interface HalugraphDebugHandle {
  store: typeof useStore;
  ui: typeof useUi;
  workbench: typeof workbench;
  runCommand: typeof runCommand;
  notify: typeof notify;
  /** *(M7)* Push / pull state (`git/state.ts`), the cloud session (`cloud/session.ts`) and `GET /_/api/me` (`cloud/usage.ts`). */
  git: typeof useGit;
  cloudSession: typeof useCloudSession;
  cloudMe: typeof useCloudMe;
  /** *(Publishing, spec §13.13)* The Publish dialog's store (`cloud/publish.ts`). */
  publish: typeof usePublish;
  /** The arrangement, the phone form and the open sheet (`state/view.ts`). */
  view: typeof useView;
}

declare global {
  interface Window {
    /** Debug / e2e handle (not an API for projects). */
    __halugraph?: HalugraphDebugHandle;
  }
}

export interface BootstrapOptions {
  /** Load the project and connect the WebSocket (default true; tests pass false). */
  init?: boolean;
}

/** Run startup side effects. Returns a function undoing them (tests / HMR). */
export function bootstrap(opts: BootstrapOptions = {}): () => void {
  const offCommands = registerBuiltinCommands();
  const offKeys = installGlobalKeybindings(window);
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (!useStore.getState().isDirty()) return;
    e.preventDefault();
    // Legacy browsers need returnValue set to show the "leave site?" prompt.
    e.returnValue = '';
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  window.__halugraph = { store: useStore, ui: useUi, workbench, runCommand, notify, git: useGit, cloudSession: useCloudSession, cloudMe: useCloudMe, publish: usePublish, view: useView };
  // The Agent timeline's "You answered …" history must see every dialog that closes, also while
  // neither the Agent nor the Welcome panel is mounted.
  ensureDialogTracking();
  // entries that a reload left behind
  pageBackStack().start();
  // a compile the agent requested: a toast in every tab (info, or a lasting warning with unsaved edits)
  const offAgentCompiles = installAgentCompileToasts();
  const offCloud = opts.init !== false ? installCloud() : () => {};
  const offGit = opts.init !== false ? installGitTracking() : () => {};
  if (opts.init !== false) void useStore.getState().init();
  return () => {
    offCloud();
    offGit();
    offAgentCompiles();
    offCommands();
    offKeys();
    window.removeEventListener('beforeunload', onBeforeUnload);
    delete window.__halugraph;
  };
}
