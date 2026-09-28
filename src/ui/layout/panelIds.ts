/**
 * Panel & editor identity (no React): ids, titles, default zones and editor id helpers.
 * Components for these ids are registered in layout/panels.tsx.
 */

export const PANEL_IDS = ['explorer', 'library', 'inspector', 'preview', 'problems', 'agent', 'compiles', 'history', 'welcome'] as const;
export type PanelId = (typeof PANEL_IDS)[number];

/** Where a panel lives in the default layout (and where it is re-added when reopened). */
export type Zone = 'left' | 'right' | 'rightBottom' | 'bottom' | 'center';

export interface PanelMeta {
  title: string;
  zone: Zone;
  /** Keybinding of the "View: <title>" command, if any. */
  keys?: string;
}

export const PANEL_META: Record<PanelId, PanelMeta> = {
  explorer: { title: 'Explorer', zone: 'left' },
  library: { title: 'Library', zone: 'left' },
  inspector: { title: 'Inspector', zone: 'right' },
  preview: { title: 'Preview', zone: 'rightBottom' },
  problems: { title: 'Problems', zone: 'bottom', keys: 'Ctrl+Shift+M' },
  agent: { title: 'Agent', zone: 'bottom', keys: 'Ctrl+`' },
  compiles: { title: 'Compiles', zone: 'bottom' },
  history: { title: 'History', zone: 'bottom' },
  welcome: { title: 'Welcome', zone: 'center' },
};

export function isPanelId(id: string): id is PanelId {
  return (PANEL_IDS as readonly string[]).includes(id);
}

export type EditorKind = 'graph' | 'node' | 'docs';
export const EDITOR_KINDS: readonly EditorKind[] = ['graph', 'node', 'docs'];

/** Every dockview component id the workbench knows (panels + editor kinds). */
export const KNOWN_COMPONENTS: ReadonlySet<string> = new Set<string>([...PANEL_IDS, ...EDITOR_KINDS]);

/** Dockview panel id of an editor tab: `graph:<name>`, `node:<name>`, `docs:<page>`. */
export function editorId(kind: EditorKind, name: string): string {
  return `${kind}:${name}`;
}

function isEditorKind(kind: string): kind is EditorKind {
  return (EDITOR_KINDS as readonly string[]).includes(kind);
}

/** Inverse of editorId; null for non-editor ids or an empty name. */
export function parseEditorId(id: string): { kind: EditorKind; name: string } | null {
  const i = id.indexOf(':');
  if (i <= 0) return null;
  const kind = id.slice(0, i);
  const name = id.slice(i + 1);
  if (!isEditorKind(kind) || name === '') return null;
  return { kind, name };
}

/** Tab title of an editor: the last path segment ("synth/voice" → "voice"; docs pages as-is). */
export function editorTitle(kind: EditorKind, name: string): string {
  if (kind === 'docs') return name === 'index' ? 'Documentation' : name;
  const parts = name.split('/');
  return parts[parts.length - 1] || name;
}

/** Panels that live in the editor area (editor tabs + the welcome page). */
export function isEditorAreaId(id: string): boolean {
  return id === 'welcome' || parseEditorId(id) !== null;
}
