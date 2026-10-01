/**
 * Recently used node types (the Library's "Recent" section): the last MAX_RECENT types added from
 * the Library (double-click, Enter, drag), newest first, remembered in localStorage. The list follows
 * node type renames (`docRenamed`). *(M7)* Per project in the cloud (`scopedKey`, spec §13.6).
 */
import { create } from 'zustand';
import { onUiEvent } from '../../state/events';
import { scopedKey } from '../../state/storageScope';

export const RECENT_KEY = 'halugraph.library.recent.v1';
export const MAX_RECENT = 8;

function read(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(scopedKey(RECENT_KEY)) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((x): x is string => typeof x === 'string' && x !== ''))].slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

function write(list: string[]) {
  try {
    localStorage.setItem(scopedKey(RECENT_KEY), JSON.stringify(list));
  } catch {
    // storage unavailable: recents just aren't remembered
  }
}

interface RecentState {
  recent: string[];
}

/** Reactive list of recent node types (newest first). */
export const useRecentTypes = create<RecentState>()(() => ({ recent: read() }));

/** Remember that `type` was just used. */
export function recordRecentType(type: string): void {
  if (!type) return;
  const next = [type, ...useRecentTypes.getState().recent.filter((t) => t !== type)].slice(0, MAX_RECENT);
  write(next);
  useRecentTypes.setState({ recent: next });
}

/** A type was renamed: keep its place in the list (a name that becomes a duplicate is dropped). */
export function renameRecentType(from: string, to: string): void {
  const cur = useRecentTypes.getState().recent;
  if (!cur.includes(from) || from === to) return;
  const next = [...new Set(cur.map((t) => (t === from ? to : t)))];
  write(next);
  useRecentTypes.setState({ recent: next });
}

// Renames can happen while the Library is not mounted (e.g. from the Explorer in the same dock group),
// so the list follows them for the whole app, not per component.
onUiEvent('docRenamed', ({ kind, from, to }) => {
  if (kind === 'node') renameRecentType(from, to);
});

/** Forget all recent types. */
export function clearRecentTypes(): void {
  write([]);
  useRecentTypes.setState({ recent: [] });
}

/** Test helper: re-read from localStorage. */
export function reloadRecentTypesForTests(): void {
  useRecentTypes.setState({ recent: read() });
}
