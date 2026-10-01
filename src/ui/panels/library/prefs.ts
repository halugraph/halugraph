/**
 * Library view state remembered per browser (localStorage `halugraph.library.v1`): the collapsed
 * sections (`cat:<lower-cased category>`, or "recent"). Tolerates garbage and missing storage.
 */
export const LIBRARY_PREFS_KEY = 'halugraph.library.v1';

/** Collapsed section keys. */
export function loadLibraryCollapsed(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(LIBRARY_PREFS_KEY) ?? '{}');
    const list = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as { collapsed?: unknown }).collapsed : undefined; // shape checked next
    return Array.isArray(list) ? [...new Set(list.filter((x): x is string => typeof x === 'string'))].slice(0, 200) : [];
  } catch {
    return [];
  }
}

/** Persist the collapsed sections (best effort). */
export function saveLibraryCollapsed(collapsed: readonly string[]): void {
  try {
    localStorage.setItem(LIBRARY_PREFS_KEY, JSON.stringify({ collapsed }));
  } catch {
    // storage unavailable
  }
}
