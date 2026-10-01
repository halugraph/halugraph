/** Menu bar structure: command ids per menu ('-' = divider). Titles/keys come from the registry. */
import { PANEL_IDS } from '../layout/panelIds';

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
    items: ['file.newGraph', 'file.newAppGraph', 'file.newNodeType', DIVIDER, 'file.quickOpen', 'file.openMain', DIVIDER, 'file.save', 'file.saveWithMessage', DIVIDER, 'attachments.cleanup'],
  },
  { id: 'edit', label: 'Edit', items: ['edit.undo', 'edit.redo', DIVIDER, 'edit.commandPalette'] },
  {
    id: 'view',
    label: 'View',
    items: [...PANEL_IDS.map((id) => `view.${id}`), 'view.terminal', 'terminal.new', DIVIDER, 'view.resetLayout', 'view.toggleTheme'],
  },
  {
    id: 'run',
    label: 'Run',
    items: ['run.compile', 'run.compileActive', 'run.cancelCompile', DIVIDER, 'run.openPreview', DIVIDER, 'agent.message', 'agent.clearProblems'],
  },
  { id: 'help', label: 'Help', items: ['help.tutorial', 'help.docs', 'help.shortcuts', DIVIDER, 'help.about'] },
];
