/**
 * Explorer view state remembered per browser (localStorage `halugraph.explorer.v1`): which folders
 * are expanded in each tree and which sections are collapsed. Reading tolerates garbage; storage
 * errors (private mode, quota) are ignored. *(M7)* Per project in the cloud (`scopedKey`, spec §13.6).
 */
import { scopedKey } from '../../state/storageScope';

/** `atto`: the programs (spec §15.4). */
export type SectionKind = 'graph' | 'node' | 'atto';

export interface ExplorerPrefs {
  /** Expanded folder paths per section. */
  expanded: Record<SectionKind, string[]>;
  /** Collapsed sections. */
  collapsed: Record<SectionKind, boolean>;
}

export const EXPLORER_PREFS_KEY = 'halugraph.explorer.v1';
const MAX_FOLDERS = 500;

/** Nothing expanded, all sections open. */
export function defaultExplorerPrefs(): ExplorerPrefs {
  return { expanded: { graph: [], node: [], atto: [] }, collapsed: { graph: false, node: false, atto: false } };
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, MAX_FOLDERS) : [];
}

function record(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Read the saved prefs (defaults for anything missing or malformed). */
export function loadExplorerPrefs(): ExplorerPrefs {
  const out = defaultExplorerPrefs();
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(scopedKey(EXPLORER_PREFS_KEY));
  } catch {
    return out;
  }
  if (!raw) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  const p = record(parsed);
  const expanded = record(p.expanded);
  const collapsed = record(p.collapsed);
  out.expanded = { graph: strings(expanded.graph), node: strings(expanded.node), atto: strings(expanded.atto) };
  out.collapsed = { graph: collapsed.graph === true, node: collapsed.node === true, atto: collapsed.atto === true };
  return out;
}

/** Persist the prefs (best effort). */
export function saveExplorerPrefs(prefs: ExplorerPrefs): void {
  try {
    localStorage.setItem(scopedKey(EXPLORER_PREFS_KEY), JSON.stringify(prefs));
  } catch {
    // storage unavailable: the view just isn't remembered
  }
}
