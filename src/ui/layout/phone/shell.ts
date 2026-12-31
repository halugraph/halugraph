/**
 * *(mobile first)* The panel on screen in the phone form (`usePhoneShell`, which the Workbench keeps) and the ways between its
 * screens.
 */
import { create } from 'zustand';
import type { DockviewApi } from 'dockview-react';
import { attoGoUp } from '../../editors/atto/attoPath';
import { goUp } from '../../editors/graph/graphPath';
import { parseAttoTab } from '../../state/attoNames';
import { useStore } from '../../state/store';
import { graphToOpen, programToOpen, useView } from '../../state/view';
import { getDockApi, workbench } from '../../state/workbench';
import { parseEditorId } from '../panelIds';
import { MORE_PANEL, screenOf, type BackTo, type Screen } from './model';

export interface PhoneShell {
  /** The dock panel on screen; the conversation outside the phone form. */
  panel: string;
  /** The time of the newest thing in the conversation when the user left it, by the clock that dated it; null while it is on screen. */
  chatLeftAt: string | null;
  /** *(atto view)* The atto tab that the Graph screen showed last; null: a graph. */
  program: string | null;
}

export const usePhoneShell = create<PhoneShell>()(() => ({ panel: 'agent', chatLeftAt: null, program: null }));

/** The server dates what the conversation shows, so its newest entry says what was seen: the phone's clock may be wrong. */
function newestSeen(): string {
  const { server } = useStore.getState();
  if (!server) return new Date().toISOString();
  return [...server.log, ...server.notifications].reduce((newest, e) => (e.createdAt > newest ? e.createdAt : newest), '');
}

/** The Workbench says which panel is on screen. */
export function notePhonePanel(panel: string): void {
  const s = usePhoneShell.getState();
  if (s.panel === panel) return;
  const program = screenOf(panel) !== 'graph' ? s.program : parseEditorId(panel)?.kind === 'atto' ? panel : null;
  usePhoneShell.setState({ panel, chatLeftAt: panel === 'agent' ? null : (s.chatLeftAt ?? newestSeen()), program });
  if (panel === 'preview' && useView.getState().newBuild) useView.setState({ newBuild: false });
}

/** Add or show the More screen in the phone form's one group. */
function showMore(api: DockviewApi): void {
  const open = api.getPanel(MORE_PANEL);
  if (open) open.api.setActive();
  else api.addPanel({ id: MORE_PANEL, component: MORE_PANEL, title: 'More', ...(api.groups[0] ? { position: { referenceGroup: api.groups[0], direction: 'within' as const } } : {}) });
}

export function showScreen(screen: Screen): void {
  if (screen === 'chat') workbench.showPanel('agent');
  else if (screen === 'preview') workbench.showPanel('preview');
  else if (screen === 'more') {
    const api = getDockApi();
    if (api && useView.getState().form === 'phone') showMore(api);
  } else if (screenOf(usePhoneShell.getState().panel) !== 'graph') {
    const last = usePhoneShell.getState().program;
    const program = (last !== null && getDockApi()?.getPanel(last) ? parseEditorId(last)?.name : null) ?? programToOpen(useStore.getState());
    if (program === null) return workbench.openGraph(graphToOpen(useStore.getState()));
    const { file, fn } = parseAttoTab(program);
    workbench.openAtto(file, fn ?? undefined);
  }
}

export function goBack({ to }: BackTo): void {
  if (to !== 'caller') return showScreen(to);
  const at = parseEditorId(usePhoneShell.getState().panel);
  if (at?.kind === 'graph') goUp(at.name);
  else if (at?.kind === 'atto') attoGoUp(at.name);
}

/** Test helper. */
export function resetPhoneShellForTests(): void {
  usePhoneShell.setState({ panel: 'agent', chatLeftAt: null, program: null });
}
