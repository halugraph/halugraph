/** Menu bar structure: command ids per menu ('-' = divider). Titles/keys come from the registry. */
import { useBottomPanel } from '../layout/autoCollapse';
import { PANEL_IDS } from '../layout/panelIds';
import { useFollow } from '../state/follow';
import { useView } from '../state/view';
import { isCommandVisible, type Command } from './registry';

export const DIVIDER = '-';

export interface MenuDef {
  id: string;
  label: string;
  items: string[];
}

export const MENUS: MenuDef[] = [
  {
    id: 'file',
    label: 'File',
    items: [
      'file.newGraph',
      'file.newAppGraph',
      'file.newNodeType',
      DIVIDER,
      'file.quickOpen',
      'file.openMain',
      DIVIDER,
      'file.save',
      'file.saveWithMessage',
      'git.push',
      DIVIDER,
      'attachments.cleanup',
      // (M7) cloud only: invisible locally (Command.visible), their divider goes with them
      DIVIDER,
      'cloud.publish',
      'cloud.downloadZip',
      'cloud.dashboard',
      'cloud.restartWorkspace',
      // (installers) local mode only: invisible in the cloud (Command.visible)
      DIVIDER,
      'file.stopHalugraph',
    ],
  },
  { id: 'edit', label: 'Edit', items: ['edit.undo', 'edit.redo', DIVIDER, 'edit.commandPalette'] },
  {
    id: 'view',
    label: 'View',
    items: [...PANEL_IDS.map((id) => `view.${id}`), 'view.terminal', 'terminal.new', DIVIDER, 'view.simple', 'view.phoneLayout', 'view.resetLayout', 'view.autoCollapseBottom', 'view.followAgent', 'view.toggleTheme'],
  },
  {
    id: 'run',
    label: 'Run',
    items: ['run.compile', 'run.compileActive', 'run.cancelCompile', DIVIDER, 'run.openPreview', 'run.togglePreview', DIVIDER, 'agent.message', 'agent.clearProblems'],
  },
  { id: 'help', label: 'Help', items: ['help.tutorial', 'help.tour', 'help.docs', 'help.shortcuts', DIVIDER, 'help.about'] },
];

/** A menu item with a check mark (`role="menuitemcheckbox"`): whether it is on, and how to hear when that changes. */
export interface MenuCheck {
  checked(): boolean;
  subscribe(listener: () => void): () => void;
}

/** The checkable menu items, by command id (running the command toggles it). */
export const MENU_CHECKS: Readonly<Record<string, MenuCheck>> = {
  'view.simple': {
    checked: () => useView.getState().view === 'simple',
    subscribe: (listener) => useView.subscribe(listener),
  },
  'view.followAgent': {
    checked: () => useFollow.getState().on,
    subscribe: (listener) => useFollow.subscribe(listener),
  },
  'view.autoCollapseBottom': {
    checked: () => useBottomPanel.getState().autoCollapse,
    subscribe: (listener) => useBottomPanel.subscribe(listener),
  },
};

/**
 * *(M7)* The items of a menu as shown: unknown and invisible commands (`Command.visible`, e.g. cloud-only ones
 * locally) left out, and no divider at the start, at the end or next to another.
 */
export function shownMenuItems(items: readonly string[], byId: ReadonlyMap<string, Command>): string[] {
  const out: string[] = [];
  for (const id of items) {
    if (id === DIVIDER) {
      if (out.length > 0 && out[out.length - 1] !== DIVIDER) out.push(DIVIDER);
      continue;
    }
    const cmd = byId.get(id);
    if (cmd && isCommandVisible(cmd)) out.push(id);
  }
  while (out[out.length - 1] === DIVIDER) out.pop();
  return out;
}
