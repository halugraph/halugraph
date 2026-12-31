/**
 * *(mobile first, spec §7.1 The phone form)* What the phone form shows, as pure functions: the screen a panel belongs to, the
 * buttons of the bottom bar, where Back leads, and what More leaves out.
 */
import { DIVIDER, MENUS } from '../../commands/menus';
import type { Part, View } from '../../state/view';
import { PANEL_META, editorTitle, isPanelId, isTerminalPanelId, parseEditorId } from '../panelIds';

/** The bottom bar's screens. Everything but the first three is under More. */
export type Screen = 'chat' | 'graph' | 'preview' | 'more';

/** The dock's component and panel id of the More screen. It exists in the phone form only and is no {@link PANEL_META} panel. */
export const MORE_PANEL = 'more';

export function screenOf(panel: string): Screen {
  if (panel === 'agent') return 'chat';
  if (panel === 'preview') return 'preview';
  const kind = parseEditorId(panel)?.kind;
  return kind === 'graph' || kind === 'atto' ? 'graph' : 'more';
}

/**
 * The bottom bar. In the full view all four; in the simple view a screen is there once it has something to show (or is on
 * screen), and More comes with the first of them. Empty: there is only the conversation, and no bar.
 */
export function navScreens(view: View | null, available: readonly Part[], panel: string): Screen[] {
  if (view === 'full') return ['chat', 'graph', 'preview', 'more'];
  const parts = (['graph', 'preview'] as const).filter((p) => available.includes(p) || screenOf(panel) === p);
  return parts.length ? ['chat', ...parts, 'more'] : [];
}

/** Where a tap on the back arrow and the browser's Back lead from `panel`. */
export type BackTo = { to: 'chat' } | { to: 'more' } | { to: 'caller' };

/** `calledBy`: the shown graph has one that calls it, or an atto function its program; `launch`: the terminal that the start of an agent opened over the chat. */
export function backFrom(panel: string, { calledBy, launch }: { calledBy: boolean; launch: string | null }): BackTo | null {
  const screen = screenOf(panel);
  if (screen === 'chat') return null;
  if (screen === 'graph' && calledBy) return { to: 'caller' };
  if (screen !== 'more' || panel === MORE_PANEL || panel === launch) return { to: 'chat' };
  return { to: 'more' };
}

/** The name of a panel under More; `tab`: the title of its tab, which a terminal's session gives. */
export function panelTitle(panel: string, tab?: string): string {
  if (panel === MORE_PANEL) return 'More';
  if (isTerminalPanelId(panel)) return tab || 'Terminal';
  const editor = parseEditorId(panel);
  if (editor) return editorTitle(editor.kind, editor.name);
  return isPanelId(panel) ? PANEL_META[panel].title : (tab ?? panel);
}

/**
 * Menu items that More leaves out: they have their own place on a phone (the conversation, the Preview, the sheets over the
 * graph, Undo in the graph's bar, the two switches below), or speak of tabs, a bottom panel or keys.
 */
export const NOT_IN_MORE: ReadonlySet<string> = new Set([
  'edit.undo',
  'edit.redo',
  'view.agent',
  'view.preview',
  'view.inspector',
  'view.simple',
  'view.resetLayout',
  'view.autoCollapseBottom',
  'view.followAgent',
  'view.phoneLayout',
  'help.shortcuts',
]);

export interface MoreGroup {
  id: string;
  label: string;
  items: string[];
}

/** The menus as groups of More: File is the project's, View is split into the panels and the rest. */
export function moreGroups(): MoreGroup[] {
  const items = (id: string) => MENUS.find((m) => m.id === id)!.items.filter((i) => i !== DIVIDER && !NOT_IN_MORE.has(i));
  const view = items('view');
  const isPanel = (id: string) => id.startsWith('view.') && isPanelId(id.slice('view.'.length));
  const panels = view.filter((id) => isPanel(id) || id === 'view.terminal');
  return [
    { id: 'panels', label: 'Panels', items: panels },
    { id: 'project', label: 'Project', items: [...items('file'), ...items('edit')] },
    { id: 'run', label: 'Run', items: items('run') },
    { id: 'view', label: 'View', items: view.filter((id) => !panels.includes(id)) },
    { id: 'help', label: 'Help', items: items('help') },
  ];
}
