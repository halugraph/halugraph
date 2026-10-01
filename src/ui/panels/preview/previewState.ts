/**
 * Local state of the Preview panel shared with the Compiles / Welcome panels: which build is shown
 * ('latest' or a compile id), the device preset (remembered per browser) and a reload token.
 */
import { create } from 'zustand';
import { workbench } from '../../state/workbench';
import { isDeviceId, type DeviceId } from './model';

export const DEVICE_STORAGE_KEY = 'halugraph.preview.device';

export interface PreviewUiState {
  /** 'latest' or a succeeded compile id. */
  build: string;
  device: DeviceId;
  /** Bumped to force the frame to reload. */
  reloadToken: number;
  setBuild(build: string): void;
  setDevice(device: DeviceId): void;
  reload(): void;
}

/** The remembered device preset ('responsive' when unset, invalid or storage is unavailable). */
export function readStoredDevice(): DeviceId {
  try {
    const v = localStorage.getItem(DEVICE_STORAGE_KEY);
    return isDeviceId(v) ? v : 'responsive';
  } catch {
    return 'responsive';
  }
}

function storeDevice(device: DeviceId) {
  try {
    localStorage.setItem(DEVICE_STORAGE_KEY, device);
  } catch {
    // storage unavailable: the preset just isn't remembered
  }
}

const initial = () => ({ build: 'latest', device: readStoredDevice(), reloadToken: 0 });

export const usePreviewUi = create<PreviewUiState>()((set) => ({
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
}));

/** Show a build (compile id or 'latest') in the Preview panel and bring the panel to front. */
export function showBuildInPreview(build: string): void {
  usePreviewUi.getState().setBuild(build);
  workbench.showPanel('preview');
}

/** Test helper. */
export function resetPreviewUiForTests(): void {
  usePreviewUi.setState(initial());
}
