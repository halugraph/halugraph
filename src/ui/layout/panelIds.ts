/**
 * Panel & editor identity (no React): ids, titles, default zones and editor id helpers.
 * Components for these ids are registered in layout/panels.tsx.
 */

import { attoTitle } from '../state/attoNames';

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
  explorer: { title: 'Explorer', zone: 'rightBottom' },
  library: { title: 'Library', zone: 'rightBottom' },
  inspector: { title: 'Inspector', zone: 'right' },
  preview: { title: 'Preview', zone: 'rightBottom' },
  problems: { title: 'Problems', zone: 'bottom', keys: 'Ctrl+Shift+M' },
  agent: { title: 'Agent', zone: 'left', keys: 'Ctrl+Shift+Y' },
  compiles: { title: 'Compiles', zone: 'bottom' },
  history: { title: 'History', zone: 'bottom' },
  welcome: { title: 'Welcome', zone: 'center' },
};

export function isPanelId(id: string): id is PanelId {
  return (PANEL_IDS as readonly string[]).includes(id);
}

export type EditorKind = 'graph' | 'node' | 'docs' | 'atto';
export const EDITOR_KINDS: readonly EditorKind[] = ['graph', 'node', 'docs', 'atto'];

/** *(M5)* dockview component of terminal tabs (`terminal:<session id>`) and of the bare `terminal` placeholder. */
export const TERMINAL_COMPONENT = 'terminal';
/**
 * *(M5)* Panel id of the terminal placeholder: the tab shown by Ctrl+` / View → Terminal when no session
 * can be opened (terminals unavailable — it explains why — or a session could not be created).
 */
export const TERMINAL_PLACEHOLDER_ID = 'terminal';

/** Every dockview component id the workbench knows (panels + editor kinds + terminal). */
export const KNOWN_COMPONENTS: ReadonlySet<string> = new Set<string>([...PANEL_IDS, ...EDITOR_KINDS, TERMINAL_COMPONENT]);

/** *(M5)* Dockview panel id of a terminal session tab. */
export function terminalPanelId(sessionId: string): string {
  return `terminal:${sessionId}`;
}

/** *(M5)* The session id of a terminal tab id (`terminal:<id>`), else null (the placeholder included). */
export function parseTerminalPanelId(id: string): string | null {
  if (!id.startsWith('terminal:')) return null;
  const session = id.slice('terminal:'.length);
  return session === '' ? null : session;
}

/** *(M5)* A terminal session tab or the terminal placeholder. */
export function isTerminalPanelId(id: string): boolean {
  return id === TERMINAL_PLACEHOLDER_ID || parseTerminalPanelId(id) !== null;
}

/** Dockview panel id of an editor tab: `graph:<name>`, `node:<name>`, `docs:<page>`, `atto:<program>`, `atto:<program>#<function>`. */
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
  if (kind === 'atto') return attoTitle(name);
  if (kind === 'docs') return name === 'index' ? 'Documentation' : name;
  const parts = name.split('/');
  return parts[parts.length - 1] || name;
}

/** Panels that live in the editor area (editor tabs + the welcome page). */
export function isEditorAreaId(id: string): boolean {
  return id === 'welcome' || parseEditorId(id) !== null;
}
