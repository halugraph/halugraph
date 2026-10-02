/**
 * Local state of the Preview panel shared with the Compiles / Welcome panels and the commands: which build is
 * shown ('latest' or a compile id), the device preset (remembered per browser), a reload token and whether the
 * preview is on at all (`enabled`).
 *
 * Off = the panel mounts no frame, so nothing of the app runs there (handy while the app is open in another tab
 * or window: no sound twice, no CPU for a second copy). Remembered in localStorage under
 * {@link ENABLED_STORAGE_KEY} — per project in the cloud (`scopedKey`, spec §13.6 item 2): `'0'` is off, anything
 * else (or no storage at all) is on. An explicit "show this build in the Preview" ({@link showBuildInPreview}: the
 * Compiles row action, Welcome's recent compiles) turns it on again.
 */
import { create } from 'zustand';
import { scopedKey } from '../../state/storageScope';
import { workbench } from '../../state/workbench';
import { isDeviceId, type DeviceId } from './model';

export const DEVICE_STORAGE_KEY = 'halugraph.preview.device';
/** Whether the Preview is on: `'0'` = off, `'1'` = on (per project in the cloud). */
export const ENABLED_STORAGE_KEY = 'halugraph.preview.enabled';

export interface PreviewUiState {
  /** 'latest' or a succeeded compile id. */
  build: string;
  device: DeviceId;
  /** Bumped to force the frame to reload. */
  reloadToken: number;
  /** False = the Preview is off: no frame, the app does not run in the panel. */
  enabled: boolean;
  setBuild(build: string): void;
  setDevice(device: DeviceId): void;
  reload(): void;
  /** Turn the Preview on or off (remembered). */
  setEnabled(on: boolean): void;
  /** Turn the Preview off when on, on when off (remembered). */
  toggleEnabled(): void;
}

/** The remembered device preset ('responsive' when unset, invalid or storage is unavailable). */
export function readStoredDevice(): DeviceId {
  try {
    const v = localStorage.getItem(scopedKey(DEVICE_STORAGE_KEY));
    return isDeviceId(v) ? v : 'responsive';
  } catch {
    return 'responsive';
  }
}

function storeDevice(device: DeviceId) {
  try {
    localStorage.setItem(scopedKey(DEVICE_STORAGE_KEY), device);
  } catch {
    // storage unavailable: the preset just isn't remembered
  }
}

/** Whether the Preview was left on: only a stored `'0'` means off (unset, anything else or no storage = on). */
export function readStoredEnabled(): boolean {
  try {
    return localStorage.getItem(scopedKey(ENABLED_STORAGE_KEY)) !== '0';
  } catch {
    return true;
  }
}

function storeEnabled(on: boolean) {
  try {
    localStorage.setItem(scopedKey(ENABLED_STORAGE_KEY), on ? '1' : '0');
  } catch {
    // storage unavailable: the choice holds until the page reloads
  }
}

const initial = () => ({ build: 'latest', device: readStoredDevice(), reloadToken: 0, enabled: readStoredEnabled() });

export const usePreviewUi = create<PreviewUiState>()((set, get) => ({
  ...initial(),
  setBuild(build) {
    set({ build: build || 'latest' });
  },
  setDevice(device) {
    storeDevice(device);
    set({ device });
  },
  reload() {
    set((s) => ({ reloadToken: s.reloadToken + 1 }));
  },
  setEnabled(on) {
    storeEnabled(on);
    set({ enabled: on });
  },
  toggleEnabled() {
    get().setEnabled(!get().enabled);
  },
}));

/**
 * Show a build (compile id or 'latest') in the Preview panel and bring the panel to front. An explicit request
 * to see a build, so it also turns the Preview on.
 */
export function showBuildInPreview(build: string): void {
  const s = usePreviewUi.getState();
  s.setBuild(build);
  s.setEnabled(true);
  workbench.showPanel('preview');
}

/** Test helper: the start state (re-reads the remembered device and on / off). */
export function resetPreviewUiForTests(): void {
  usePreviewUi.setState(initial());
}
