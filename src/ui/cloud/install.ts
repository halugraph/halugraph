/**
 * *(M7)* Startup wiring of cloud mode, called by `bootstrap()`: keeps the browser's project storage scopes under
 * their cap (`touchStorageScope`, spec §13.6 item 2) and, on a hosted page (the gateway's storage-scope meta, or once
 * the loaded project says it is hosted), asks the gateway for usage and the workspace version (`startMePolling`;
 * its 401 also ends a session no socket could tell about). Inert in local mode.
 */
import { useStore } from '../state/store';
import { readStorageScope, touchStorageScope } from '../state/storageScope';
import type { CloudClient } from './client';
import { hostedOf } from './hosted';
import { startMePolling } from './usage';

export interface InstallCloudOptions {
  client?: CloudClient;
}

/** Install; returns the undo (tests / hot reload). */
export function installCloud(opts: InstallCloudOptions = {}): () => void {
  touchStorageScope();
  let stopPolling: (() => void) | null = null;
  // a hosted page: the gateway's meta, or the project's hosted info (the workspace may leave it out)
  const check = () => {
    if (stopPolling || !(readStorageScope() !== null || hostedOf(useStore.getState().server?.project))) return;
    stopPolling = opts.client ? startMePolling(opts.client) : startMePolling();
  };
  check();
  const unsubscribe = useStore.subscribe(check);
  return () => {
    unsubscribe();
    stopPolling?.();
    stopPolling = null;
  };
}
