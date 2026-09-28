import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { __resetCommandsForTests, registerCommand } from '../commands/registry';
import { resetUiForTests, useUi } from '../state/ui';
import { createAppTheme } from '../theme';
import { CANVAS_SHORTCUTS, ShortcutsDialog, openShortcuts } from './ShortcutsDialog';

beforeEach(() => {
  __resetCommandsForTests();
  resetUiForTests();
  registerCommand({ id: 'file.save', title: 'Save', category: 'File', keys: 'Ctrl+S', run: () => {} });
  registerCommand({ id: 'run.compile', title: 'Compile', category: 'Run', keys: ['F5', 'Ctrl+Enter'], run: () => {} });
  registerCommand({ id: 'edit.undo', title: 'Undo', category: 'Edit', keys: 'Ctrl+Z', keyScope: 'canvas', run: () => {} });
  registerCommand({ id: 'nokeys', title: 'No keys', category: 'X', run: () => {} });
});

const renderDialog = () =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <ShortcutsDialog />
    </ThemeProvider>,
  );

describe('ShortcutsDialog', () => {
  it('opens via openShortcuts and lists global bindings + canvas keys', () => {
    renderDialog();
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => openShortcuts());
    const dlg = screen.getByRole('dialog');
    expect(within(dlg).getByText('File: Save')).toBeInTheDocument();
    expect(within(dlg).getByText('Ctrl+S')).toBeInTheDocument();
    expect(within(dlg).getByText('F5 / Ctrl+Enter')).toBeInTheDocument();
    expect(within(dlg).queryByText('Edit: Undo')).toBeNull(); // canvas-scoped: listed under Graph canvas instead
    expect(within(dlg).queryByText('X: No keys')).toBeNull();
    for (const [, what] of CANVAS_SHORTCUTS) expect(within(dlg).getByText(what)).toBeInTheDocument();
  });

  it('closes with the close button', async () => {
    const user = userEvent.setup();
    renderDialog();
    act(() => openShortcuts());
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(useUi.getState().overlay).toBeNull();
  });
});
