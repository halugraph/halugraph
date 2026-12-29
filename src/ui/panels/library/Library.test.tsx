import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { __resetPendingAddNodesForTests, takePendingAddNode } from '../../state/events';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetWorkbenchForTests, workbench } from '../../state/workbench';
import { makeGraph, makeNode, makeNodeType } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { seedStore } from '../explorer/testing';
import { Library } from '../Library';
import { NODE_TYPE_MIME } from './addNode';
import { LIBRARY_PREFS_KEY } from './prefs';
import { RECENT_KEY, reloadRecentTypesForTests, useRecentTypes } from './recent';

const initial = useStore.getState();
const S = () => useStore.getState();

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  __resetPendingAddNodesForTests();
  reloadRecentTypesForTests();
  useStore.setState(initial, true);
  seedStore({
    graphs: { main: makeGraph([makeNode('app', 'output')]), other: makeGraph() },
    nodes: {
      output: makeNodeType({ category: 'Core', description: 'The application itself', icon: 'web' }),
      'ui/button': makeNodeType({ category: 'UI', description: 'A clickable button', icon: 'smart_button', inputs: [{ name: 'label' }], outputs: [{ name: 'clicked' }, { name: '' }] }),
      'ui/slider': makeNodeType({ category: 'UI', description: 'Pick a number by dragging', icon: 'tune' }),
      'audio/oscillator': makeNodeType({ category: 'Audio', description: 'Sine/square oscillator', function: 'Generates a periodic signal.', icon: 'waves' }),
      'audio/adc': makeNodeType({ category: 'Audio', description: 'Microphone input', icon: 'mic' }),
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const renderLibrary = (mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <div style={{ height: 700 }}>
        <Library />
      </div>
    </ThemeProvider>,
  );

const tree = () => screen.getByRole('tree', { name: 'Node library' });
const search = () => screen.getByRole('combobox', { name: 'Search node types' });
const visible = () =>
  within(tree())
    .queryAllByRole('treeitem')
    .map((el) => el.getAttribute('data-item'));
const entry = (type: string) => {
  const el = tree().querySelector<HTMLElement>(`[data-type="${type}"]`);
  if (!el) throw new Error(`no entry ${type}`);
  return el;
};
const activeOf = (el: HTMLElement) => {
  const id = el.getAttribute('aria-activedescendant');
  return id ? document.getElementById(id) : null;
};

function makeDataTransfer() {
  const data = new Map<string, string>();
  return {
    data,
    dropEffect: 'none',
    effectAllowed: 'all',
    get types() {
      return [...data.keys()];
    },
    setData: (t: string, v: string) => void data.set(t, v),
    getData: (t: string) => data.get(t) ?? '',
    clearData: () => data.clear(),
    setDragImage: vi.fn(),
  };
}

describe('Library — browsing', () => {
  it('shows categories in palette order with counts and entries', () => {
    renderLibrary();
    expect(document.querySelector('[data-tour="library"]')).not.toBeNull();
    expect(visible()).toEqual([
      'h:cat:core',
      'e:cat:core:output',
      'h:cat:ui',
      'e:cat:ui:ui/button',
      'e:cat:ui:ui/slider',
      'h:cat:audio',
      'e:cat:audio:audio/adc',
      'e:cat:audio:audio/oscillator',
    ]);
    expect(screen.getByRole('treeitem', { name: 'UI, 2 node types' })).toHaveAttribute('aria-expanded', 'true');
    expect(entry('ui/button')).toHaveTextContent('button');
    expect(entry('ui/button')).toHaveTextContent('ui');
    expect(entry('ui/button')).toHaveTextContent('A clickable button');
    expect(entry('ui/button').querySelector('[data-testid="SmartButtonIcon"]')).not.toBeNull();
    expect(screen.getByText(/drag to add to/i)).toHaveTextContent('Double-click, Enter or drag to add to main');
  });

  it('collapses categories on click and remembers it', async () => {
    const { unmount } = renderLibrary();
    await userEvent.click(screen.getByRole('treeitem', { name: 'UI, 2 node types' }));
    expect(visible()).not.toContain('e:cat:ui:ui/button');
    expect(JSON.parse(localStorage.getItem(LIBRARY_PREFS_KEY) ?? '{}')).toEqual({ collapsed: ['cat:ui'] });
    unmount();
    renderLibrary();
    expect(visible()).not.toContain('e:cat:ui:ui/slider');
    expect(screen.getByRole('treeitem', { name: 'UI, 2 node types' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows a Recent section with the last used types that still exist', () => {
    localStorage.setItem(RECENT_KEY, JSON.stringify(['audio/adc', 'gone/type', 'ui/button']));
    reloadRecentTypesForTests();
    renderLibrary();
    expect(visible().slice(0, 3)).toEqual(['h:recent', 'e:recent:audio/adc', 'e:recent:ui/button']);
    expect(screen.getByRole('treeitem', { name: 'Recent, 2 node types' })).toBeInTheDocument();
  });

  it('keeps a category called “Recent” apart from the Recent section', () => {
    seedStore({ graphs: { main: makeGraph() }, nodes: { 'x/a': makeNodeType({ category: 'Recent', description: 'a' }), 'ui/button': makeNodeType({ category: 'UI' }) } });
    localStorage.setItem(RECENT_KEY, JSON.stringify(['ui/button']));
    reloadRecentTypesForTests();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderLibrary();
    const keys = visible();
    expect(new Set(keys).size).toBe(keys.length);
    expect(error).not.toHaveBeenCalled(); // React warns about duplicate keys
    const headers = within(tree()).getAllByRole('treeitem', { name: 'Recent, 1 node type' });
    expect(headers).toHaveLength(2);
    fireEvent.click(headers[1]); // the category
    expect(visible()).toContain('e:recent:ui/button');
    expect(visible().filter((k) => k?.endsWith(':x/a'))).toEqual([]);
    expect(headers[0]).toHaveAttribute('aria-expanded', 'true');
  });

  it('survives categories named like Object members', () => {
    seedStore({ graphs: { main: makeGraph() }, nodes: { 'x/a': makeNodeType({ category: 'constructor' }), 'x/b': makeNodeType({ category: 'toString' }) } });
    renderLibrary();
    expect(screen.getByRole('treeitem', { name: 'constructor, 1 node type' })).toBeInTheDocument();
    expect(screen.getByRole('treeitem', { name: 'toString, 1 node type' })).toBeInTheDocument();
  });

  it('hides node types pending deletion and follows store changes', () => {
    renderLibrary();
    act(() => S().deleteNodeType('ui/slider'));
    expect(visible()).not.toContain('e:cat:ui:ui/slider');
    act(() => void S().createNodeType('fx/glow', makeNodeType({ description: 'Glow effect' })));
    expect(visible()).toContain('e:cat:fx:fx/glow');
  });

  it('renders in the light theme', () => {
    renderLibrary('light');
    expect(visible()).toHaveLength(8);
  });

  it('says so when the project has no node types', () => {
    seedStore({ graphs: { main: makeGraph() }, nodes: {} });
    renderLibrary();
    expect(screen.getByText(/no node types in this project/i)).toBeInTheDocument();
  });
});

describe('Library — search', () => {
  it('filters into a ranked flat list with highlights and selects the best hit', async () => {
    renderLibrary();
    await userEvent.type(search(), 'osc');
    expect(visible()[0]).toBe('e:search:audio/oscillator');
    expect(screen.getByText(/\d+ results?/)).toBeInTheDocument();
    expect(activeOf(search())).toBe(entry('audio/oscillator'));
    const title = entry('audio/oscillator').querySelector('span span');
    expect(title?.textContent).toBe('osc');
  });

  it('searches descriptions too', async () => {
    renderLibrary();
    await userEvent.type(search(), 'microphone');
    expect(visible()).toEqual(['e:search:audio/adc']);
  });

  it('shows an empty state that leads back to all node types', async () => {
    renderLibrary();
    await userEvent.type(search(), 'zzzz');
    expect(screen.getByText('No node types match “zzzz”.')).toBeInTheDocument();
    expect(screen.getByText('0 results')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show all node types' }));
    expect(search()).toHaveValue('');
    expect(visible()).toHaveLength(8);
  });

  it('Escape clears the query', async () => {
    renderLibrary();
    await userEvent.type(search(), 'osc{Escape}');
    expect(search()).toHaveValue('');
  });

  it('the clear button clears', async () => {
    renderLibrary();
    await userEvent.type(search(), 'osc');
    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(search()).toHaveValue('');
  });
});

describe('Library — adding nodes', () => {
  it('Enter in the search box adds the best hit to the main graph (opened first)', async () => {
    const open = vi.spyOn(workbench, 'openGraph');
    renderLibrary();
    await userEvent.type(search(), 'slider{Enter}');
    expect(open).toHaveBeenCalledWith('main');
    expect(takePendingAddNode('main')).toEqual([{ graph: 'main', type: 'ui/slider' }]);
    expect(useRecentTypes.getState().recent[0]).toBe('ui/slider');
  });

  it('Enter that finishes an IME composition does not add a node', async () => {
    renderLibrary();
    await userEvent.type(search(), 'slider');
    fireEvent.keyDown(search(), { key: 'Enter', isComposing: true });
    fireEvent.keyDown(search(), { key: 'Enter', keyCode: 229 });
    expect(takePendingAddNode('main')).toEqual([]);
  });

  it('arrows move the selection from the search box', async () => {
    renderLibrary();
    await userEvent.type(search(), 'u');
    const first = activeOf(search());
    await userEvent.keyboard('{ArrowDown}');
    expect(activeOf(search())).not.toBe(first);
    await userEvent.keyboard('{ArrowUp}');
    expect(activeOf(search())).toBe(first);
  });

  it('double-click adds to the active graph', async () => {
    const open = vi.spyOn(workbench, 'openGraph');
    act(() => S().setActiveGraph('other'));
    renderLibrary();
    await userEvent.dblClick(entry('audio/adc'));
    expect(takePendingAddNode('other')).toEqual([{ graph: 'other', type: 'audio/adc' }]);
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByText(/drag to add to/i)).toHaveTextContent('other');
  });

  it('the + button adds', async () => {
    renderLibrary();
    await userEvent.click(within(entry('ui/button')).getByRole('button', { name: 'Add ui/button to main' }));
    expect(takePendingAddNode('main')).toEqual([{ graph: 'main', type: 'ui/button' }]);
  });

  it('without graphs: hint, disabled +, warning on Enter', async () => {
    seedStore({ graphs: {}, nodes: { 'ui/button': makeNodeType({ description: 'x' }) } });
    renderLibrary();
    expect(screen.getByText('Create a graph to add nodes to it')).toBeInTheDocument();
    expect(within(entry('ui/button')).getByRole('button', { name: 'Add ui/button' })).toBeDisabled();
    await userEvent.type(search(), 'button{Enter}');
    expect(useUi.getState().toasts.at(-1)?.title).toBe('No graph to add to');
  });
});

describe('Library — keyboard in the list', () => {
  it('focus selects the first item; arrows, Home/End; Left/Right collapse/expand', async () => {
    renderLibrary();
    act(() => tree().focus());
    expect(activeOf(tree())).toBe(screen.getByRole('treeitem', { name: 'Core, 1 node type' }));
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(activeOf(tree())?.getAttribute('data-item')).toBe('h:cat:ui');
    await userEvent.keyboard('{ArrowLeft}');
    expect(visible()).not.toContain('e:cat:ui:ui/button');
    await userEvent.keyboard('{ArrowRight}');
    expect(visible()).toContain('e:cat:ui:ui/button');
    await userEvent.keyboard('{ArrowRight}');
    expect(activeOf(tree())?.getAttribute('data-item')).toBe('e:cat:ui:ui/button');
    await userEvent.keyboard('{ArrowLeft}');
    expect(activeOf(tree())?.getAttribute('data-item')).toBe('h:cat:ui');
    await userEvent.keyboard('{End}');
    expect(activeOf(tree())?.getAttribute('data-item')).toBe('e:cat:audio:audio/oscillator');
    await userEvent.keyboard('{Home}');
    expect(activeOf(tree())?.getAttribute('data-item')).toBe('h:cat:core');
  });

  it('Enter adds an entry, Enter on a header toggles', async () => {
    renderLibrary();
    act(() => tree().focus());
    await userEvent.keyboard('{Enter}');
    expect(visible()).not.toContain('e:cat:core:output');
    await userEvent.keyboard('{Enter}{ArrowDown}{Enter}');
    expect(takePendingAddNode('main')).toEqual([{ graph: 'main', type: 'output' }]);
  });

  it('typing jumps into the search box', async () => {
    renderLibrary();
    act(() => tree().focus());
    await userEvent.keyboard('s');
    expect(search()).toHaveFocus();
    expect(search()).toHaveValue('s');
  });
});

describe('Library — drag & drop', () => {
  it('sets the node type data, a copy/move effect and a custom drag image', () => {
    renderLibrary();
    const dt = makeDataTransfer();
    fireEvent.dragStart(entry('audio/oscillator'), { dataTransfer: dt });
    expect(dt.data.get(NODE_TYPE_MIME)).toBe('audio/oscillator');
    expect(dt.data.get('text/plain')).toBe('audio/oscillator');
    expect(dt.effectAllowed).toBe('copyMove');
    expect(dt.setDragImage).toHaveBeenCalledTimes(1);
    const [img] = dt.setDragImage.mock.calls[0] as unknown as [HTMLElement];
    expect(img.textContent).toContain('oscillator');
    expect(img.querySelector('svg')).not.toBeNull();
  });

  it('removes the drag image again', async () => {
    renderLibrary();
    fireEvent.dragStart(entry('audio/oscillator'), { dataTransfer: makeDataTransfer() });
    await waitFor(() => expect(document.querySelector('.hlg-drag-image')).toBeNull());
  });

  it('headers are not draggable payloads', () => {
    renderLibrary();
    const dt = makeDataTransfer();
    fireEvent.dragStart(screen.getByRole('treeitem', { name: 'UI, 2 node types' }), { dataTransfer: dt });
    expect(dt.data.size).toBe(0);
  });

  it('records the type as recent only when it was dropped', () => {
    renderLibrary();
    const dt = makeDataTransfer();
    fireEvent.dragStart(entry('ui/slider'), { dataTransfer: dt });
    fireEvent.dragEnd(entry('ui/slider'), { dataTransfer: dt });
    expect(useRecentTypes.getState().recent).toEqual([]);
    fireEvent.dragStart(entry('ui/slider'), { dataTransfer: dt });
    dt.dropEffect = 'copy';
    fireEvent.dragEnd(entry('ui/slider'), { dataTransfer: dt });
    expect(useRecentTypes.getState().recent).toEqual(['ui/slider']);
  });
});

describe('Library — hover card', () => {
  it('shows the function and the ports', async () => {
    renderLibrary();
    await userEvent.hover(entry('ui/button'));
    const tip = await screen.findByRole('tooltip', {}, { timeout: 2000 });
    expect(tip).toHaveTextContent('A clickable button');
    expect(tip).toHaveTextContent('Inputs');
    expect(tip).toHaveTextContent('label');
    expect(tip).toHaveTextContent('clicked');
    expect(tip).toHaveTextContent('ui/button');
  });

  it('closes when the list scrolls (the row moved away from a pointer that did not) and reopens only after the pointer moves', async () => {
    renderLibrary();
    await userEvent.hover(entry('ui/button'));
    await screen.findByRole('tooltip', {}, { timeout: 2000 });
    const tree = screen.getByRole('tree', { name: 'Node library' });
    fireEvent.scroll(tree);
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    // the data-item hook the tutorial relies on stays
    expect(entry('ui/button')).toHaveAttribute('data-item', expect.stringMatching(/^e:.+:ui\/button$/));
    fireEvent.pointerMove(tree);
    await userEvent.hover(entry('ui/slider'));
    await screen.findByRole('tooltip', {}, { timeout: 2000 });
  });
});

describe('Library — context menu', () => {
  const openMenu = async (el: HTMLElement) => {
    fireEvent.contextMenu(el, { clientX: 20, clientY: 30 });
    return screen.findByRole('menu');
  };
  const pick = async (name: RegExp | string) => {
    await userEvent.click(screen.getByRole('menuitem', { name }));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
  };

  it('offers Add, Open definition and Copy name on an entry', async () => {
    renderLibrary();
    const menu = await openMenu(entry('ui/button'));
    expect(menu).toHaveAccessibleName('Actions for ui/button');
    expect(within(menu).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Add to “main”Enter', 'Open definition', 'Copy name']);
    // (the modal menu hides the rest of the page from the accessibility tree)
    expect(document.querySelector('[data-type="ui/button"]')).toHaveAttribute('aria-selected', 'true');
  });

  it('Add adds to the target graph; Open definition opens the node type editor', async () => {
    const openNode = vi.spyOn(workbench, 'openNodeType');
    renderLibrary();
    await openMenu(entry('audio/adc'));
    await pick(/^Add to “main”/);
    expect(takePendingAddNode('main')).toEqual([{ graph: 'main', type: 'audio/adc' }]);
    await openMenu(entry('audio/adc'));
    await pick('Open definition');
    expect(openNode).toHaveBeenCalledWith('audio/adc');
  });

  it('Copy name writes the clipboard', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderLibrary();
    await openMenu(entry('ui/slider'));
    await pick('Copy name');
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('ui/slider'));
    await waitFor(() => expect(useUi.getState().toasts.at(-1)?.message).toBe('Copied “ui/slider”'));
  });

  it('Add is disabled without a graph', async () => {
    seedStore({ graphs: {}, nodes: { 'ui/button': makeNodeType({ description: 'x' }) } });
    renderLibrary();
    const menu = await openMenu(entry('ui/button'));
    expect(within(menu).getByRole('menuitem', { name: /^Add to graph/ })).toHaveAttribute('aria-disabled', 'true');
  });

  it('opens from the keyboard (Shift+F10 / ContextMenu key) on the active entry, from the list and the search box', async () => {
    renderLibrary();
    act(() => tree().focus());
    await userEvent.keyboard('{ArrowDown}'); // first entry below the Core header
    await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    expect(await screen.findByRole('menu', { name: 'Actions for output' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await userEvent.type(search(), 'slider');
    fireEvent.keyDown(search(), { key: 'ContextMenu' });
    expect(await screen.findByRole('menu', { name: 'Actions for ui/slider' })).toBeInTheDocument();
  });

  it('no menu on headers or the empty area', async () => {
    renderLibrary();
    fireEvent.contextMenu(tree().querySelector('[data-item="h:cat:ui"]')!, { clientX: 5, clientY: 5 });
    fireEvent.contextMenu(tree(), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('Library — focus', () => {
  // the order of a mouse press and of a tap (whose pointerup comes before the mousedown that focuses)
  it.each([['mouse', ['pointerDown', 'mouseDown']], ['touch', ['pointerDown', 'pointerUp', 'mouseDown']]] as const)(
    'a %s press on a row of a scrolled list does not jump to the first row (it would land on another one); keyboard focus selects it',
    async (_kind, events) => {
      const scrolledTo: string[] = [];
      vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
        scrolledTo.push(this.getAttribute('data-item') ?? '');
      });
      renderLibrary();
      for (const e of events) fireEvent[e](entry('ui/slider'));
      act(() => tree().focus());
      expect(scrolledTo).toEqual([]);
      expect(activeOf(tree())).toBeNull();
      await new Promise((r) => setTimeout(r, 5));
      act(() => tree().blur());
      act(() => tree().focus());
      expect(activeOf(tree())).not.toBeNull();
      expect(scrolledTo).toHaveLength(1);
    },
  );
});
