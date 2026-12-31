/**
 * *(M7, spec §13.6 item 2)* Browser storage scopes. Behind the cloud gateway one browser origin
 * (`halugraph.com`) holds the UI of many users and projects, so per-project and per-user state must not share
 * localStorage keys. The gateway injects `<meta name="halugraph-storage-scope" content="<userId>.<projectId>">`
 * into the project page; {@link scopedKey} reads it synchronously (so the layout restore already sees it):
 *
 * | scope | key in storage | keys |
 * |---|---|---|
 * | project | `<key>@<userId>.<projectId>` | layout, Explorer folders, Library recent, Agent draft (and whether it is left out of the stored conversation), Preview on / off, the push target confirmed for the conversation, the hidden notice "halugraph AI started by itself" |
 * | user | `<key>@<userId>` | tutorial progress, the launcher's remembered agent and its halugraph AI sub-choice, Gemini model and local model, the view per project (view.ts) |
 * | browser | `<key>` | everything else (theme, panel preferences, auto-collapse of the bottom panel …) |
 *
 * Without the meta (local mode) every key stays as it is — no migration. Project scopes are capped at
 * {@link MAX_PROJECT_SCOPES}: {@link touchStorageScope} (at startup) keeps the most recently used ones in
 * `halugraph.scopes.v1` and removes the keys of the others. `storageKeys.test.ts` lists every storage key in
 * `src/ui` and fails until it has a decision in {@link STORAGE_KEY_SCOPES}.
 */
import { STORAGE_SCOPE_META } from '../../shared/api';

export type StorageScopeKind = 'project' | 'user' | 'browser';

/** Index of the project scopes, most recently used first (per browser). */
export const SCOPES_INDEX_KEY = 'halugraph.scopes.v1';
/** Project scopes kept in one browser (least recently used out). */
export const MAX_PROJECT_SCOPES = 30;

/** The scope decision for every browser storage key the UI uses (spec §13.6 item 2). */
export const STORAGE_KEY_SCOPES: Readonly<Record<string, StorageScopeKind>> = {
  'halugraph.layout.v1': 'project',
  'halugraph.explorer.v1': 'project',
  'halugraph.library.recent.v1': 'project',
  'halugraph.agent.draft': 'project',
  'halugraph.agent.draft.keep': 'project',
  'halugraph.push.conversation': 'project',
  'halugraph.launcher.auto.v1': 'project',
  'halugraph.preview.enabled': 'project',
  'halugraph.tutorial.v1': 'user',
  'halugraph.launcher.v1': 'user',
  'halugraph.launcher.ai.v1': 'user',
  'halugraph.launcher.aiModel.v1': 'user',
  'halugraph.launcher.aiLocal.v1': 'user',
  'halugraph.view.v1': 'user',
  'halugraph.theme': 'browser',
  'halugraph.library.v1': 'browser',
  'halugraph.inspector.sections': 'browser',
  'halugraph.graph.minimap': 'browser',
  'halugraph.graph.snap': 'browser',
  'halugraph.graph.thumbnails': 'browser',
  // View → Follow the agent: a way of working too
  'halugraph.graph.follow': 'browser',
  'halugraph.preview.device': 'browser',
  'halugraph.problems.filters.v1': 'browser',
  'halugraph.terminalShell.v1': 'browser',
  'halugraph.terminal.screenReader.v1': 'browser',
  'halugraph.terminal.swipeHint.v1': 'browser',
  // View → Auto-collapse bottom panel: a way of working, like the theme — the same in every project
  'halugraph.bottomPanel.autoCollapse.v1': 'browser',
  // the dashboard has the same two switches
  'halugraph.phone.v1': 'browser',
  'halugraph.zoom.v1': 'browser',
  [SCOPES_INDEX_KEY]: 'browser',
};

const defaultDocument = (): Document | undefined => (typeof document === 'undefined' ? undefined : document);

/** The page's storage scope "<userId>.<projectId>", or null (local mode: no meta, or an empty one). */
export function readStorageScope(doc: Document | undefined = defaultDocument()): string | null {
  if (!doc) return null;
  const value = doc.querySelector(`meta[name="${STORAGE_SCOPE_META}"]`)?.getAttribute('content')?.trim() ?? '';
  return value === '' ? null : value;
}

/** The user part of a scope (before the first dot; the whole scope when it has none). */
export function userOfScope(scope: string): string {
  const dot = scope.indexOf('.');
  return dot === -1 ? scope : scope.slice(0, dot);
}

/**
 * The storage key to use for `key` on this page: `key` itself in local mode or for a per-browser key,
 * `<key>@<scope>` for a project key, `<key>@<userId>` for a user key.
 */
export function scopedKey(key: string, scope: string | null = readStorageScope()): string {
  if (scope === null) return key;
  const kind = STORAGE_KEY_SCOPES[key] ?? 'browser';
  if (kind === 'project') return `${key}@${scope}`;
  if (kind === 'user') return `${key}@${userOfScope(scope)}`;
  return key;
}

const defaultStorage = (): Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // access itself can throw (blocked site data)
  }
};

function readIndex(storage: Storage): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(storage.getItem(SCOPES_INDEX_KEY) ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return [...new Set(parsed.filter((s): s is string => typeof s === 'string' && s !== ''))];
}

const PROJECT_KEYS = Object.entries(STORAGE_KEY_SCOPES)
  .filter(([, kind]) => kind === 'project')
  .map(([key]) => key);

/**
 * Note that this page uses `scope` (most recently used first) and forget the project scopes beyond
 * {@link MAX_PROJECT_SCOPES}: their project keys are removed (user and browser keys stay). Returns the scopes
 * dropped. Best effort: a storage that throws changes nothing.
 */
export function touchStorageScope(scope: string | null = readStorageScope(), storage: Storage | null = defaultStorage()): string[] {
  if (scope === null || !storage) return [];
  try {
    const next = [scope, ...readIndex(storage).filter((s) => s !== scope)];
    const dropped = next.slice(MAX_PROJECT_SCOPES);
    storage.setItem(SCOPES_INDEX_KEY, JSON.stringify(next.slice(0, MAX_PROJECT_SCOPES)));
    if (dropped.length > 0) {
      const gone = new Set(dropped.flatMap((s) => PROJECT_KEYS.map((key) => `${key}@${s}`)));
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k !== null && gone.has(k)) keys.push(k);
      }
      for (const k of keys) storage.removeItem(k);
    }
    return dropped;
  } catch {
    return [];
  }
}
