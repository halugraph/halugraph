/**
 * Per-user graph editor preferences, shared by every open graph editor and persisted in localStorage:
 * MiniMap visibility, snap-to-grid and *(M3)* attachment thumbnails on nodes (spec §12 Canvas).
 */
import { create } from 'zustand';

export const PREF_KEYS = {
  minimap: 'halugraph.graph.minimap',
  snap: 'halugraph.graph.snap',
  thumbnails: 'halugraph.graph.thumbnails',
} as const;

/** Grid size used for snapping (and the background dots). */
export const GRID = 20;

export interface GraphPrefs {
  minimap: boolean;
  snap: boolean;
  /** Show the first image / sketch attachment of a node as a small thumbnail under its action. */
  thumbnails: boolean;
  setMinimap(on: boolean): void;
  setSnap(on: boolean): void;
  setThumbnails(on: boolean): void;
}

function read(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
}

function write(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? '1' : '0');
  } catch {
    // storage unavailable: the preference just isn't remembered
  }
}

function initial() {
  return { minimap: read(PREF_KEYS.minimap, true), snap: read(PREF_KEYS.snap, false), thumbnails: read(PREF_KEYS.thumbnails, true) };
}

export const useGraphPrefs = create<GraphPrefs>()((set) => ({
  ...initial(),
  setMinimap(on) {
    write(PREF_KEYS.minimap, on);
    set({ minimap: on });
  },
  setSnap(on) {
    write(PREF_KEYS.snap, on);
    set({ snap: on });
  },
  setThumbnails(on) {
    write(PREF_KEYS.thumbnails, on);
    set({ thumbnails: on });
  },
}));

/** Test helper: re-read the preferences from storage. */
export function resetGraphPrefsForTests(): void {
  useGraphPrefs.setState(initial());
}
