import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../theme';
import { __resetCommandsForTests, registerCommand, formatKeybinding } from '../commands/registry';
import { useStore } from '../state/store';
import { GRAPH_MIME, NODE_TYPE_MIME, explorerMime } from '../state/dnd';
import * as wb from '../state/workbench';
import { MainAreaPlaceholder, MainAreaWatermark, PLACEHOLDER_ACTIONS, ariaKeys, placeholderActions } from './MainAreaPlaceholder';

const renderIt = (mode: 'dark' | 'light' = 'dark', group?: { id: string }) =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <MainAreaPlaceholder groupId={group?.id} />
    </ThemeProvider>,
  );

const ran: string[] = [];
function registerAll(extra: Partial<Record<string, { when?: () => boolean; visible?: () => boolean }>> = {}) {
  const keys: Record<string, string | string[]> = {
    'edit.commandPalette': ['Ctrl+Shift+P', 'F1'],
    'file.quickOpen': 'Ctrl+P',
    'file.newGraph': 'Ctrl+N',
    'run.compile': ['F5', 'Ctrl+Enter'],
    'view.terminal': 'Ctrl+`',
  };
  for (const a of PLACEHOLDER_ACTIONS) {
    registerCommand({ id: a.command, title: a.command, category: 'Test', ...(keys[a.command] ? { keys: keys[a.command] } : {}), run: () => void ran.push(a.command), ...extra[a.command] });
  }
}

beforeEach(() => {
  __resetCommandsForTests();
  ran.length = 0;
  useStore.setState({ hlg: { name: 'p', main: 'main' } as never });
});

describe('MainAreaPlaceholder', () => {
  it('shows the faint mark and every command with its first key binding from the registry', () => {
    registerAll();
    renderIt();
    const ph = screen.getByTestId('main-area-placeholder');
    expect(ph.querySelector('svg')).not.toBeNull();
    const buttons = within(ph).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual([
      `Show all commands${formatKeybinding('Ctrl+Shift+P')}`,
      `Go to graph or node type${formatKeybinding('Ctrl+P')}`,
      'Open main graph',
      `New graph${formatKeybinding('Ctrl+N')}`,
      `Compile${formatKeybinding('F5')}`,
      `Toggle terminal${formatKeybinding('Ctrl+`')}`,
      'Welcome page',
    ]);
  });

  it('leaves out commands that are not registered, invisible or disabled, and Compile without a main graph', () => {
    registerAll({ 'file.openMain': { when: () => false }, 'view.terminal': { visible: () => false } });
    useStore.setState({ hlg: { name: 'p' } as never });
    renderIt();
    const names = within(screen.getByTestId('main-area-placeholder'))
      .getAllByRole('button')
      .map((b) => b.getAttribute('data-command'));
    expect(names).toEqual(['edit.commandPalette', 'file.quickOpen', 'file.newGraph', 'view.welcome']);
  });

  it('a click or Enter runs the command; the area it sits in becomes where editors open', async () => {
    registerAll();
    const prefer = vi.spyOn(wb, 'preferEditorGroup');
    const user = userEvent.setup();
    renderIt('dark', { id: 'g7' });
    await user.click(screen.getByRole('button', { name: /^New graph/ }));
    expect(ran).toEqual(['file.newGraph']);
    expect(prefer).toHaveBeenCalledWith('g7');
    screen.getByRole('button', { name: /^Go to graph or node type/ }).focus();
    await user.keyboard('{Enter}');
    expect(ran).toEqual(['file.newGraph', 'file.quickOpen']);
    prefer.mockRestore();
  });

  it('a press anywhere in it, not on a command, makes its area where editors open — nothing runs', () => {
    registerAll();
    const prefer = vi.spyOn(wb, 'preferEditorGroup');
    renderIt('dark', { id: 'g4' });
    fireEvent.pointerDown(screen.getByTestId('main-area-placeholder'), { button: 0 });
    expect(prefer).toHaveBeenCalledTimes(1);
    expect(prefer).toHaveBeenCalledWith('g4');
    expect(ran).toEqual([]);
    prefer.mockRestore();
  });

  it('so does the focus moving into it with Tab — nothing runs', async () => {
    registerAll();
    const prefer = vi.spyOn(wb, 'preferEditorGroup');
    const user = userEvent.setup();
    renderIt('dark', { id: 'g5' });
    await user.tab();
    expect(screen.getByRole('button', { name: /^Show all commands/ })).toHaveFocus();
    expect(prefer).toHaveBeenCalledWith('g5');
    expect(ran).toEqual([]);
    prefer.mockRestore();
  });

  it('is reachable with Tab', async () => {
    registerAll();
    const user = userEvent.setup();
    renderIt();
    await user.tab();
    expect(screen.getByRole('button', { name: /^Show all commands/ })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: /^Go to graph or node type/ })).toHaveFocus();
  });

  it('takes the theme’s editor colours (dark and light differ)', () => {
    registerAll();
    const dark = renderIt('dark');
    const bgDark = getComputedStyle(screen.getByTestId('main-area-placeholder')).backgroundColor;
    dark.unmount();
    renderIt('light');
    const bgLight = getComputedStyle(screen.getByTestId('main-area-placeholder')).backgroundColor;
    expect(bgDark).not.toBe('');
    expect(bgLight).not.toBe(bgDark);
  });

  it('a graph or node type dragged from the Explorer opens there', () => {
    registerAll();
    const openGraph = vi.spyOn(wb.workbench, 'openGraph').mockImplementation(() => {});
    const openNodeType = vi.spyOn(wb.workbench, 'openNodeType').mockImplementation(() => {});
    renderIt('dark', { id: 'g3' });
    const ph = screen.getByTestId('main-area-placeholder');
    const transfer = (data: Record<string, string>) => ({ types: Object.keys(data), getData: (t: string) => data[t] ?? '', dropEffect: 'none' });

    const graph = transfer({ [explorerMime('graph')]: JSON.stringify({ kind: 'leaf', path: 'synth/voice' }), [GRAPH_MIME]: 'synth/voice', 'text/plain': 'synth/voice' });
    expect(fireEvent.dragOver(ph, { dataTransfer: graph })).toBe(false); // accepted: default prevented
    fireEvent.drop(ph, { dataTransfer: graph });
    expect(openGraph).toHaveBeenCalledWith('synth/voice');

    const node = transfer({ [explorerMime('node')]: JSON.stringify({ kind: 'leaf', path: 'audio/dac' }), [NODE_TYPE_MIME]: 'audio/dac' });
    fireEvent.drop(ph, { dataTransfer: node });
    expect(openNodeType).toHaveBeenCalledWith('audio/dac');

    // a folder, a Library row (node type only, no Explorer row) and plain text are not taken
    const folder = transfer({ [explorerMime('graph')]: JSON.stringify({ kind: 'folder', path: 'synth' }) });
    const library = transfer({ [NODE_TYPE_MIME]: 'ui/slider' });
    const text = transfer({ 'text/plain': 'hello' });
    expect(fireEvent.dragOver(ph, { dataTransfer: library })).toBe(true);
    expect(fireEvent.dragOver(ph, { dataTransfer: text })).toBe(true);
    fireEvent.drop(ph, { dataTransfer: folder });
    fireEvent.drop(ph, { dataTransfer: library });
    expect(openGraph).toHaveBeenCalledTimes(1);
    expect(openNodeType).toHaveBeenCalledTimes(1);
    openGraph.mockRestore();
    openNodeType.mockRestore();
  });

  it('names each command by its label for assistive technology, with its keys as aria-keyshortcuts; the mark is decoration', () => {
    registerAll();
    renderIt();
    const ph = screen.getByTestId('main-area-placeholder');
    expect(ph.querySelector('svg')!.closest('[aria-hidden="true"]')).not.toBeNull();
    const palette = within(ph).getByRole('button', { name: 'Show all commands' });
    expect(palette).toHaveAttribute('aria-keyshortcuts', ariaKeys('Ctrl+Shift+P'));
    expect(within(ph).getByRole('button', { name: 'Open main graph' })).not.toHaveAttribute('aria-keyshortcuts');
  });

  it('ariaKeys: the portable binding in aria-keyshortcuts form (Meta for the primary modifier on macOS)', () => {
    expect(ariaKeys('Ctrl+Shift+P', false)).toBe('Control+Shift+P');
    expect(ariaKeys('Ctrl+Shift+P', true)).toBe('Meta+Shift+P');
    expect(ariaKeys('F5', false)).toBe('F5');
    expect(ariaKeys('Ctrl+`', false)).toBe('Control+`');
    expect(ariaKeys('Alt+Enter', false)).toBe('Alt+Enter');
    expect(ariaKeys('Ctrl+', false)).toBeUndefined();
  });

  it('follows the registry: a command registered later appears, an unregistered one goes', () => {
    registerAll();
    renderIt();
    const ph = screen.getByTestId('main-area-placeholder');
    const before = within(ph).getAllByRole('button').length;
    act(() => __resetCommandsForTests());
    expect(within(ph).queryAllByRole('button')).toHaveLength(0);
    act(() => registerAll());
    expect(within(ph).getAllByRole('button')).toHaveLength(before);
  });

  it('a drop whose name is empty opens nothing', () => {
    registerAll();
    const openGraph = vi.spyOn(wb.workbench, 'openGraph').mockImplementation(() => {});
    renderIt('dark', { id: 'g1' });
    const data: Record<string, string> = { [explorerMime('graph')]: '{}', [GRAPH_MIME]: '' };
    fireEvent.drop(screen.getByTestId('main-area-placeholder'), { dataTransfer: { types: Object.keys(data), getData: (t: string) => data[t] ?? '' } });
    expect(openGraph).not.toHaveBeenCalled();
    openGraph.mockRestore();
  });

  it('MainAreaWatermark (dockview): the placeholder of that group, or of an empty dock', async () => {
    registerAll();
    const prefer = vi.spyOn(wb, 'preferEditorGroup');
    const user = userEvent.setup();
    const r = render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <MainAreaWatermark containerApi={{} as never} group={{ id: 'g9' } as never} />
      </ThemeProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'New graph' }));
    expect(prefer).toHaveBeenCalledWith('g9');
    r.unmount();
    prefer.mockClear();
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <MainAreaWatermark containerApi={{} as never} />
      </ThemeProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'New graph' }));
    expect(prefer).not.toHaveBeenCalled();
    expect(ran).toEqual(['file.newGraph', 'file.newGraph']);
    prefer.mockRestore();
  });

  it('placeholderActions is the pure list (registry + main graph)', () => {
    registerAll();
    expect(placeholderActions(true).map((a) => a.command)).toContain('run.compile');
    expect(placeholderActions(false).map((a) => a.command)).not.toContain('run.compile');
  });
});
