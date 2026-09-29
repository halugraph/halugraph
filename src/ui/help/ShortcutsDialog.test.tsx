import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { __resetCommandsForTests, registerCommand } from '../commands/registry';
import { resetUiForTests, useUi, type ThemeMode } from '../state/ui';
import { workbench } from '../state/workbench';
import { createAppTheme } from '../theme';
import { CANVAS_KEYS, MOUSE_GESTURES, ShortcutsDialog, openShortcuts } from './ShortcutsDialog';

beforeEach(() => {
  __resetCommandsForTests();
  resetUiForTests();
  registerCommand({ id: 'file.save', title: 'Save', category: 'File', keys: 'Ctrl+S', run: () => {} });
  registerCommand({ id: 'run.compile', title: 'Compile', category: 'Run', keys: ['F5', 'Ctrl+Enter'], run: () => {} });
  registerCommand({ id: 'edit.undo', title: 'Undo', category: 'Edit', keys: 'Ctrl+Z', keyScope: 'canvas', run: () => {} });
  registerCommand({ id: 'nokeys', title: 'No keys', category: 'X', run: () => {} });
});

afterEach(() => vi.restoreAllMocks());

const renderDialog = (opts: { isMac?: boolean; mode?: ThemeMode } = {}) =>
  render(
    <ThemeProvider theme={createAppTheme(opts.mode ?? 'dark')}>
      <ShortcutsDialog isMac={opts.isMac ?? false} />
    </ThemeProvider>,
  );

const rows = () => screen.getAllByTestId('shortcut-row');
const rowNamed = (title: string) => rows().find((r) => r.getAttribute('aria-label')?.startsWith(`${title}:`));

describe('ShortcutsDialog', () => {
  it('opens via openShortcuts and lists registry commands, canvas keys and mouse gestures', () => {
    renderDialog();
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => openShortcuts());
    const dlg = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(within(dlg).getByRole('heading', { name: 'File' })).toBeInTheDocument();
    expect(rowNamed('Save')).toHaveAttribute('aria-label', 'Save: Ctrl+S');
    expect(rowNamed('Compile')).toHaveAttribute('aria-label', 'Compile: F5 or Ctrl+Enter');
    expect(within(dlg).queryByText('No keys')).toBeNull();
    // the canvas-scoped Undo command replaces the static Undo row (listed once, under Graph canvas)
    expect(rows().filter((r) => r.getAttribute('aria-label')?.startsWith('Undo:'))).toHaveLength(1);
    const canvas = within(dlg).getByRole('region', { name: 'Graph canvas' });
    expect(within(canvas).getByText('Undo')).toBeInTheDocument();
    for (const k of CANVAS_KEYS.filter((c) => c.title !== 'Undo')) expect(within(canvas).getByText(k.title)).toBeInTheDocument();
    const mouse = within(dlg).getByRole('region', { name: 'Mouse' });
    for (const g of MOUSE_GESTURES) expect(within(mouse).getByText(g.title)).toBeInTheDocument();
    expect(rowNamed('Move all wires of a port')).toHaveAttribute('aria-label', 'Move all wires of a port: Shift+Drag a port or Right-drag a port');
  });

  it('renders keys as <kbd> elements', () => {
    renderDialog();
    act(() => openShortcuts());
    const save = rowNamed('Save')!;
    expect([...save.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['Ctrl', 'S']);
  });

  it('is platform-aware (⌘ on macOS)', () => {
    renderDialog({ isMac: true });
    act(() => openShortcuts());
    const save = rowNamed('Save')!;
    expect([...save.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['⌘', 'S']);
    expect(screen.getByText('⌘ is the Command key.')).toBeInTheDocument();
  });

  it('filters by title, key or group as you type, highlighting the match', async () => {
    const user = userEvent.setup();
    renderDialog();
    act(() => openShortcuts());
    const search = screen.getByRole('textbox', { name: 'Search shortcuts' });
    expect(search).toHaveFocus();
    await user.type(search, 'f5');
    expect(rows().map((r) => r.getAttribute('aria-label'))).toEqual(['Compile: F5 or Ctrl+Enter']);
    await user.clear(search);
    await user.type(search, 'pan');
    expect(rowNamed('Pan')).toBeDefined();
    expect(rowNamed('Save')).toBeUndefined();
    expect(screen.getByRole('status')).toHaveTextContent(/shortcuts? found/);
    await user.clear(search);
    await user.type(search, 'ctrl+s');
    expect(rowNamed('Save')).toBeDefined();
  });

  it('shows an empty state for no match', async () => {
    const user = userEvent.setup();
    renderDialog();
    act(() => openShortcuts());
    await user.type(screen.getByRole('textbox', { name: 'Search shortcuts' }), 'xylophone');
    expect(screen.getByText('No shortcuts match “xylophone”.')).toBeInTheDocument();
    expect(screen.queryAllByTestId('shortcut-row')).toHaveLength(0);
  });

  it('follows the registry live (commands registered later appear)', () => {
    renderDialog();
    act(() => openShortcuts());
    act(() => void registerCommand({ id: 'graph.tidy', title: 'Tidy up', category: 'Graph', keys: 'Alt+T', keyScope: 'canvas', run: () => {} }));
    expect(rowNamed('Tidy up')).toHaveAttribute('aria-label', 'Tidy up: Alt+T');
  });

  it('clears the search when reopened', async () => {
    const user = userEvent.setup();
    renderDialog();
    act(() => openShortcuts());
    await user.type(screen.getByRole('textbox', { name: 'Search shortcuts' }), 'save');
    act(() => useUi.getState().closeOverlay());
    act(() => openShortcuts());
    expect(screen.getByRole('textbox', { name: 'Search shortcuts' })).toHaveValue('');
  });

  it('mentions which keys work while typing', () => {
    renderDialog();
    act(() => openShortcuts());
    expect(screen.getByText(/While typing in a text field only Ctrl\+S, Ctrl\+Shift\+S, F5/)).toBeInTheDocument();
  });

  it('links to the full keyboard & mouse reference in the docs (and closes)', async () => {
    const user = userEvent.setup();
    const openDocs = vi.spyOn(workbench, 'openDocs').mockImplementation(() => {});
    renderDialog();
    act(() => openShortcuts());
    await user.click(screen.getByRole('button', { name: 'Full reference' }));
    expect(openDocs).toHaveBeenCalledWith('keyboard-and-mouse');
    expect(useUi.getState().overlay).toBeNull();
  });

  it('uses one column for a short result list (keys stay next to their titles)', async () => {
    const user = userEvent.setup();
    renderDialog();
    act(() => openShortcuts());
    const list = () => screen.getByTestId('shortcut-groups');
    expect(list()).toHaveAttribute('data-columns', '2');
    await user.type(screen.getByRole('textbox', { name: 'Search shortcuts' }), 'ctrl+s');
    expect(rows()).toHaveLength(1);
    expect(list()).toHaveAttribute('data-columns', '1');
  });

  it('closes with the close button and with Esc', async () => {
    const user = userEvent.setup();
    renderDialog({ mode: 'light' });
    act(() => openShortcuts());
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(useUi.getState().overlay).toBeNull();
    act(() => openShortcuts());
    await user.keyboard('{Escape}');
    expect(useUi.getState().overlay).toBeNull();
  });
});
