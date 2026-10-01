/**
 * App startup side effects (kept out of App so components stay pure and testable):
 * register commands, install the global key listener, track closed agent dialogs (Agent timeline),
 * load the project + connect the WebSocket, warn before leaving with unsaved changes, and expose a
 * debug/e2e handle on `window.__halugraph`.
 */
import { registerBuiltinCommands } from './commands/builtin';
import { installGlobalKeybindings } from './commands/keybindings';
import { runCommand } from './commands/registry';
import { ensureDialogTracking } from './panels/agent/dialogHistory';
import { useStore } from './state/store';
import { notify, useUi } from './state/ui';
import { workbench } from './state/workbench';

export interface HalugraphDebugHandle {
  store: typeof useStore;
  ui: typeof useUi;
  workbench: typeof workbench;
  runCommand: typeof runCommand;
  notify: typeof notify;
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
  window.__halugraph = { store: useStore, ui: useUi, workbench, runCommand, notify };
  // The Agent timeline's "You answered …" history must see every dialog that closes, also while
  // neither the Agent nor the Welcome panel is mounted.
  ensureDialogTracking();
  if (opts.init !== false) void useStore.getState().init();
  return () => {
    offCommands();
    offKeys();
    window.removeEventListener('beforeunload', onBeforeUnload);
    delete window.__halugraph;
  };
}
