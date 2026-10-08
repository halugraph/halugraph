/**
 * Workbench layout persistence in localStorage (`halugraph.layout.v1`). Anything unreadable,
 * structurally invalid or referencing unknown components falls back to the default layout.
 * *(M7)* The key is per project in the cloud (`scopedKey`, spec §13.6 item 2).
 */
import type { DockviewApi, SerializedDockview } from 'dockview-react';
import { KNOWN_COMPONENTS, TERMINAL_COMPONENT, isPanelId, isTerminalPanelId, parseEditorId } from './panelIds';
import { buildDefaultLayout, ensureMainArea } from './placement';
import { scopedKey } from '../state/storageScope';

export const LAYOUT_STORAGE_KEY = 'halugraph.layout.v1';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Structural check of a serialized layout + every panel maps to a known component matching its id. */
export function isValidLayout(value: unknown): value is SerializedDockview {
  if (!isObject(value) || !isObject(value.grid) || !isObject(value.panels)) return false;
  const grid = value.grid;
  if (!isObject(grid.root) || typeof grid.orientation !== 'string') return false;
  const panels = Object.entries(value.panels);
  if (panels.length === 0) return false;
  for (const [id, state] of panels) {
    if (!isObject(state) || state.id !== id) return false;
    const component = state.contentComponent;
    if (typeof component !== 'string' || !KNOWN_COMPONENTS.has(component)) return false;
    if (component === TERMINAL_COMPONENT || isTerminalPanelId(id)) {
      if (!(component === TERMINAL_COMPONENT && isTerminalPanelId(id))) return false;
      continue;
    }
    const editor = parseEditorId(id);
    if (editor ? editor.kind !== component : !(isPanelId(id) && component === id)) return false;
  }
  return true;
}

/** Read the saved layout (null when missing, unreadable or invalid). */
export function readLayout(): SerializedDockview | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(scopedKey(LAYOUT_STORAGE_KEY));
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isValidLayout(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeLayout(layout: SerializedDockview): void {
  try {
    localStorage.setItem(scopedKey(LAYOUT_STORAGE_KEY), JSON.stringify(layout));
  } catch {
    // storage full / unavailable: the layout just isn't remembered
  }
}

export function clearLayout(): void {
  try {
    localStorage.removeItem(scopedKey(LAYOUT_STORAGE_KEY));
  } catch {
    // ignore
  }
}

/**
 * Restore the saved layout into `api`, or build the default one. A restored layout without a main area (saved by an
 * older version after its last editor closed) gets an empty one back (`ensureMainArea`, spec §7.1).
 */
export function restoreLayout(api: DockviewApi): 'restored' | 'default' {
  const saved = readLayout();
  if (saved) {
    try {
      api.fromJSON(saved);
      if (api.panels.length > 0) {
        ensureMainArea(api);
        return 'restored';
      }
    } catch (e) {
      console.warn('halugraph: saved layout could not be restored; using the default layout', e);
    }
    clearLayout();
  }
  api.clear();
  buildDefaultLayout(api);
  return 'default';
}
