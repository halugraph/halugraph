import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { useAtto } from '../state/atto';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { workbench } from '../state/workbench';
import { makeGraph, makeNodeType } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { CommandPalette, paletteItems, recordRecentCommand, resetRecentCommands } from './CommandPalette';
import { QuickOpen } from './QuickOpen';
import { __resetCommandsForTests, getCommands, registerCommand } from './registry';

const runs: string[] = [];
const cmd = (id: string, category: string, title: string, extra: Partial<Parameters<typeof registerCommand>[0]> = {}) =>
  registerCommand({ id, category, title, run: () => void runs.push(id), ...extra });

const renderAll = () =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <CommandPalette />
      <QuickOpen />
    </ThemeProvider>,
  );

const initial = useStore.getState();

beforeEach(() => {
  runs.length = 0;
  __resetCommandsForTests();
  resetUiForTests();
  resetRecentCommands();
  useStore.setState(initial, true);
  cmd('file.save', 'File', 'Save', { keys: 'Ctrl+S' });
  cmd('file.saveWithMessage', 'File', 'Save with message…', { keys: 'Ctrl+Shift+S' });
  cmd('run.compile', 'Run', 'Compile', { keys: ['F5', 'Ctrl+Enter'] });
  cmd('run.cancel', 'Run', 'Cancel compile', { when: () => false });
  cmd('secret', 'Dev', 'Secret thing', { hidden: true });
});

describe('CommandPalette', () => {
  it('is closed until the overlay opens', () => {
    renderAll();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('lists enabled, visible commands with categories and shortcuts', async () => {
    renderAll();
    act(() => useUi.getState().openOverlay('palette'));
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining('File: Save'),
      expect.stringContaining('File: Save with message…'),
      expect.stringContaining('Run: Compile'),
    ]);
    expect(options[0]).toHaveTextContent('Ctrl+S');
    expect(screen.queryByText(/Cancel compile/)).toBeNull();
    expect(screen.queryByText(/Secret/)).toBeNull();
  });

  it('filters fuzzily as you type', async () => {
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('palette'));
    await user.type(await screen.findByRole('combobox'), 'swm');
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent('Save with message');
  });

  it('shows an empty state', async () => {
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('palette'));
    await user.type(await screen.findByRole('combobox'), 'zzzz');
    expect(screen.getByText('No matching commands')).toBeInTheDocument();
  });

  it('arrow keys + Enter run the selected command and close the palette', async () => {
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('palette'));
    await screen.findByRole('combobox');
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    await waitFor(() => expect(runs).toEqual(['run.compile']));
    expect(useUi.getState().overlay).toBeNull();
  });

  it('ArrowUp wraps around', async () => {
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('palette'));
    await screen.findByRole('combobox');
    await user.keyboard('{ArrowUp}{Enter}');
    await waitFor(() => expect(runs).toEqual(['run.compile']));
  });

  it('clicking an option runs it', async () => {
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('palette'));
    await user.click(await screen.findByText('Save with message…', { exact: false }));
    await waitFor(() => expect(runs).toEqual(['file.saveWithMessage']));
  });

  it('Escape closes without running', async () => {
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('palette'));
    await screen.findByRole('combobox');
    await user.keyboard('{Escape}');
    expect(useUi.getState().overlay).toBeNull();
    expect(runs).toEqual([]);
  });

  it('exposes the active option to assistive tech (aria-activedescendant)', async () => {
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('palette'));
    const input = await screen.findByRole('combobox');
    const options = screen.getAllByRole('option');
    expect(options[0].id).not.toBe('');
    expect(new Set(options.map((o) => o.id)).size).toBe(options.length);
    expect(input).toHaveAttribute('aria-activedescendant', options[0].id);
    await user.keyboard('{ArrowDown}');
    expect(input).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[1].id);
    expect(input).toHaveAttribute('aria-controls', screen.getByRole('listbox').id);
  });

  it('PageDown / Enter on an empty list do nothing', async () => {
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('palette'));
    const input = await screen.findByRole('combobox');
    await user.type(input, 'zzzzqqq');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(input).not.toHaveAttribute('aria-activedescendant');
    await user.keyboard('{PageDown}{PageUp}{ArrowDown}{Enter}');
    await user.clear(input);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(runs).toEqual(['file.save']));
  });

  it('keeps a valid selection when the list shrinks while open', async () => {
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('palette'));
    await screen.findByRole('combobox');
    await user.keyboard('{ArrowUp}'); // last item: Run: Compile
    // the selected command disappears (re-registered as hidden) while the palette is open
    act(() => void registerCommand({ id: 'run.compile', category: 'Run', title: 'Compile', run: () => {}, hidden: true }));
    expect(screen.getAllByRole('option')).toHaveLength(2);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(runs).toEqual(['file.saveWithMessage']));
  });

  it('recently used commands come first for an empty query', () => {
    recordRecentCommand('run.compile');
    const items = paletteItems(getCommands(), '');
    expect(items[0].id).toBe('run.compile');
    expect(items[0].detail).toBe('recently used');
  });
});

describe('QuickOpen', () => {
  beforeEach(() => {
    useStore.getState().createGraph('main', makeGraph());
    useStore.getState().createGraph('synth/voice', makeGraph());
    useStore.getState().createNodeType('audio/dac', makeNodeType({ description: 'Speakers' }));
  });

  it('lists graphs and node types and opens the picked one', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    const openNodeType = vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('quickOpen'));
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining('main'),
      expect.stringContaining('synth/voice'),
      expect.stringContaining('audio/dac'),
    ]);
    expect(options[2]).toHaveTextContent('Speakers');
    await user.type(screen.getByRole('combobox'), 'voice{Enter}');
    expect(openGraph).toHaveBeenCalledWith('synth/voice');
    act(() => useUi.getState().openOverlay('quickOpen'));
    await user.type(await screen.findByRole('combobox'), 'dac{Enter}');
    expect(openNodeType).toHaveBeenCalledWith('audio/dac');
    vi.restoreAllMocks();
  });

  it('picking an entry leaves focus to the opened editor (does not restore it to the old element)', async () => {
    vi.spyOn(workbench, 'openGraph').mockImplementation(() => {
      document.getElementById('editor-canvas')?.focus();
    });
    const user = userEvent.setup();
    const { container } = renderAll();
    const old = document.createElement('button');
    old.textContent = 'old focus';
    const canvas = document.createElement('div');
    canvas.id = 'editor-canvas';
    canvas.tabIndex = 0;
    container.append(old, canvas);
    old.focus();
    act(() => useUi.getState().openOverlay('quickOpen'));
    await user.type(await screen.findByRole('combobox'), 'voice{Enter}');
    await waitFor(() => expect(screen.queryByRole('combobox')).toBeNull());
    await new Promise((r) => setTimeout(r, 100));
    expect(document.activeElement).not.toBe(old);
    vi.restoreAllMocks();
  });

  it('Escape restores focus to where it was', async () => {
    const user = userEvent.setup();
    const { container } = renderAll();
    const old = document.createElement('button');
    container.append(old);
    old.focus();
    act(() => useUi.getState().openOverlay('quickOpen'));
    await screen.findByRole('combobox');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(old));
  });

  it('lists the functions of the programs that are open, and opens the program there', async () => {
    const files = ['env', 'other'].map((name) => ({ name, file: `atto/${name}.atto`, bytes: 1, version: 'v1' }));
    useStore.setState({ atto: { files, left: 0 } });
    const file = { info: files[0], shape: { functions: [{ name: 'shape_wave', key: 'k7', line: 4 }] } };
    useAtto.setState({ docs: { env: { file } as never }, tabs: {} });
    const openAtto = vi.spyOn(workbench, 'openAtto').mockImplementation(() => {});
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('quickOpen'));
    expect(await screen.findByRole('option', { name: /shape_wave/ })).toHaveTextContent('function in env, line 4');
    await user.type(screen.getByRole('combobox'), 'wave{Enter}');
    expect(openAtto).toHaveBeenCalledWith('env');
    expect(useAtto.getState().tabs.env.view.selected).toEqual(['k7']);
    act(() => useUi.getState().openOverlay('quickOpen'));
    await user.type(await screen.findByRole('combobox'), 'zzzz');
    expect(screen.getByText('No matching graphs, programs, functions of open programs or node types')).toBeInTheDocument();
    useAtto.setState({ docs: {}, tabs: {} });
    useStore.setState({ atto: null });
    vi.restoreAllMocks();
  });

  it('typing ">" switches to the command palette', async () => {
    const user = userEvent.setup();
    renderAll();
    act(() => useUi.getState().openOverlay('quickOpen'));
    await user.type(await screen.findByRole('combobox'), '>');
    await waitFor(() => expect(useUi.getState().overlay).toBe('palette'));
  });
});
