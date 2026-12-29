import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { DockviewApi } from 'dockview-react';
import type { NodeTypeDef } from '../../shared/types';
import { useStore, type DocState } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { attachDockApi, resetWorkbenchForTests, workbench } from '../state/workbench';
import { emitUiEvent } from '../state/events';
import { makeGraph, makeNodeType } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { DocsPanel } from './DocsPanel';
import { buildPages } from './docs/pages';

const initial = useStore.getState();
const THEMES = { dark: createAppTheme('dark'), light: createAppTheme('light') };
const setupUser = () => userEvent.setup({ delay: null });

const PAGES = buildPages({
  '/d/index.md': [
    '# Welcome',
    '',
    'Start with [Concepts](concepts.md) or [the wires](concepts.md#ports--wires).',
    'Also [docs link](docs:shortcuts) and [same page](#map).',
    'Open [the DAC](node:audio/dac), [missing type](node:nope/nope), [main graph](graph:main), [no graph](graph:nope).',
    'External: [site](https://example.com/). Broken: [gone](gone.md).',
    '',
    '## Map',
    '',
    'Press `Ctrl+S` to save and `F5` to compile.',
  ].join('\n'),
  '/d/concepts.md': ['# Concepts', '', 'Graphs hold nodes.', '', '## Ports & wires', '', 'Drag from an output to an input.', '', '### Fan-in', '', 'Many wires.'].join('\n'),
  '/d/shortcuts.md': ['# Shortcuts', '', 'Back to [home](index.md).', '', '## Canvas', '', 'Press `Delete`.'].join('\n'),
});

function docState(name: string, doc: NodeTypeDef): DocState<NodeTypeDef> {
  return { name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true };
}

function seedStore() {
  useStore.setState({
    ...initial,
    ready: true,
    nodeTypes: {
      'audio/dac': docState('audio/dac', makeNodeType({ description: 'Speakers', category: 'Audio', function: 'Plays **sound**.', inputs: [{ name: 'left' }, { name: 'right' }], outputs: [] })),
      'ui/button': docState('ui/button', makeNodeType({ description: 'A button', category: 'UI', outputs: [{ name: 'clicked' }] })),
      'fx/wobble': docState('fx/wobble', makeNodeType({ description: 'My own wobble', function: 'Wobbles things.' })),
    },
    graphs: {
      main: { name: 'main', doc: makeGraph(), base: makeGraph(), dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null },
    },
  });
}

function renderDocs(page?: string, mode: 'dark' | 'light' = 'dark') {
  return render(
    <ThemeProvider theme={THEMES[mode]}>
      <DocsPanel page={page} pages={PAGES} />
    </ThemeProvider>,
  );
}

const article = () => screen.getByRole('article');
const h1 = () => within(article()).getByRole('heading', { level: 1 });

let scrolled: string[] = [];

beforeEach(() => {
  useStore.setState(initial, true);
  resetUiForTests();
  resetWorkbenchForTests();
  vi.restoreAllMocks();
  seedStore();
  scrolled = [];
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
    scrolled.push(this.id);
  });
});

describe('DocsPanel — basics', () => {
  it('has the data-tour root of its tab and shows the index by default', () => {
    const { container } = renderDocs();
    expect(container.querySelector('[data-tour="docs:index"]')).not.toBeNull();
    expect(h1()).toHaveTextContent('Welcome');
  });

  it('opens the page given by the tab', () => {
    const { container } = renderDocs('concepts');
    expect(container.querySelector('[data-tour="docs:concepts"]')).not.toBeNull();
    expect(h1()).toHaveTextContent('Concepts');
    expect(screen.getByTestId('docs-current-title')).toHaveTextContent('Concepts');
  });

  it('lists the pages (guide + node reference) and marks the current one', () => {
    renderDocs();
    const nav = screen.getByRole('list', { name: 'Pages' });
    const buttons = within(nav).getAllByRole('button').map((b) => b.textContent);
    expect(buttons).toEqual(['Welcome', 'Concepts', 'Shortcuts', 'Node reference']);
    expect(within(nav).getByRole('button', { name: 'Welcome' })).toHaveAttribute('aria-current', 'page');
  });

  it('navigates from the page list', async () => {
    const user = setupUser();
    renderDocs();
    await user.click(within(screen.getByRole('list', { name: 'Pages' })).getByRole('button', { name: 'Concepts' }));
    expect(h1()).toHaveTextContent('Concepts');
    expect(within(screen.getByRole('list', { name: 'Pages' })).getByRole('button', { name: 'Concepts' })).toHaveAttribute('aria-current', 'page');
  });

  it('shows a not-found page for unknown pages, with a way home', async () => {
    const user = setupUser();
    renderDocs('nope');
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Go to the documentation home' }));
    expect(h1()).toHaveTextContent('Welcome');
  });

  it('renders in the light theme', () => {
    renderDocs('concepts', 'light');
    expect(h1()).toHaveTextContent('Concepts');
  });

  it('gives headings anchor ids and section links', () => {
    renderDocs('concepts');
    expect(within(article()).getByRole('heading', { name: /Ports & wires/ })).toHaveAttribute('id', 'ports--wires');
    expect(within(article()).getByRole('heading', { name: /Fan-in/ })).toHaveAttribute('id', 'fan-in');
    expect(screen.getByRole('link', { name: 'Link to section Ports & wires' })).toHaveAttribute('href', '#ports--wires');
  });

  it('renders keyboard shortcuts in code spans as keycaps', () => {
    const { container } = renderDocs();
    const kbds = [...container.querySelectorAll('kbd')].map((k) => k.textContent);
    expect(kbds).toEqual(expect.arrayContaining(['Ctrl', 'S', 'F5']));
  });

  it('updates the tab title to the page title', async () => {
    const user = setupUser();
    const setTitle = vi.fn();
    const api = { setTitle, isActive: true, onDidActiveChange: () => ({ dispose: () => {} }) };
    attachDockApi({ getPanel: (id: string) => (id === 'docs:index' ? { api } : undefined) } as unknown as DockviewApi); // minimal fake: only getPanel is used
    renderDocs();
    expect(setTitle).toHaveBeenLastCalledWith('Documentation');
    await user.click(screen.getByRole('link', { name: 'Concepts' }));
    expect(setTitle).toHaveBeenLastCalledWith('Concepts');
  });
});

describe('DocsPanel — links', () => {
  it('follows page links inside the panel and scrolls to anchors', async () => {
    const user = setupUser();
    renderDocs();
    await user.click(screen.getByRole('link', { name: 'the wires' }));
    expect(h1()).toHaveTextContent('Concepts');
    expect(scrolled).toContain('ports--wires');
  });

  it('follows docs: links', async () => {
    const user = setupUser();
    renderDocs();
    await user.click(screen.getByRole('link', { name: 'docs link' }));
    expect(h1()).toHaveTextContent('Shortcuts');
  });

  it('same-page anchors scroll without a history entry', async () => {
    const user = setupUser();
    renderDocs();
    await user.click(screen.getByRole('link', { name: 'same page' }));
    expect(scrolled).toContain('map');
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
    expect(h1()).toHaveTextContent('Welcome');
  });

  it('opens node types and graphs; warns about missing ones', async () => {
    const user = setupUser();
    const openType = vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    renderDocs();
    await user.click(screen.getByRole('link', { name: 'the DAC' }));
    expect(openType).toHaveBeenCalledWith('audio/dac');
    await user.click(screen.getByRole('link', { name: 'main graph' }));
    expect(openGraph).toHaveBeenCalledWith('main');
    await user.click(screen.getByRole('link', { name: 'missing type' }));
    await user.click(screen.getByRole('link', { name: 'no graph' }));
    expect(openType).toHaveBeenCalledTimes(1);
    expect(openGraph).toHaveBeenCalledTimes(1);
    const messages = useUi.getState().toasts.map((t) => t.message);
    expect(messages).toEqual(expect.arrayContaining([expect.stringMatching(/nope\/nope/), expect.stringMatching(/graph "nope"/)]));
  });

  it('opens external links in a new tab and marks broken links', () => {
    renderDocs();
    const ext = screen.getByRole('link', { name: /site/ });
    expect(ext).toHaveAttribute('target', '_blank');
    expect(ext).toHaveAttribute('rel', 'noopener noreferrer');
    const broken = screen.getByText('gone');
    expect(broken.tagName).toBe('SPAN');
    expect(broken).toHaveAttribute('title', 'Link target not found: gone.md');
  });
});

describe('DocsPanel — history', () => {
  it('goes back and forward with the buttons, restoring pages', async () => {
    const user = setupUser();
    renderDocs();
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
    await user.click(screen.getByRole('link', { name: 'Concepts' }));
    await user.click(screen.getByRole('link', { name: 'Link to section Fan-in' }));
    await user.click(within(screen.getByRole('list', { name: 'Pages' })).getByRole('button', { name: 'Shortcuts' }));
    expect(h1()).toHaveTextContent('Shortcuts');
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(h1()).toHaveTextContent('Concepts');
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(h1()).toHaveTextContent('Welcome');
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Forward' }));
    expect(h1()).toHaveTextContent('Concepts');
    await user.click(screen.getByRole('button', { name: 'Forward' }));
    expect(h1()).toHaveTextContent('Shortcuts');
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled();
  });

  it('Alt+← / Alt+→ go back and forward (not while typing)', async () => {
    const user = setupUser();
    renderDocs();
    await user.click(screen.getByRole('link', { name: 'Concepts' }));
    article().focus();
    fireEvent.keyDown(article(), { key: 'ArrowLeft', altKey: true });
    expect(h1()).toHaveTextContent('Welcome');
    fireEvent.keyDown(article(), { key: 'ArrowRight', altKey: true });
    expect(h1()).toHaveTextContent('Concepts');
    fireEvent.keyDown(screen.getByLabelText('Search documentation'), { key: 'ArrowLeft', altKey: true });
    expect(h1()).toHaveTextContent('Concepts');
  });

  it('a new navigation clears forward history', async () => {
    const user = setupUser();
    renderDocs();
    await user.click(screen.getByRole('link', { name: 'Concepts' }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('link', { name: 'docs link' }));
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled();
  });

  it('the breadcrumb goes home and prev / next walk the page order', async () => {
    const user = setupUser();
    renderDocs('concepts');
    await user.click(screen.getByRole('button', { name: 'Next: Shortcuts' }));
    expect(h1()).toHaveTextContent('Shortcuts');
    await user.click(screen.getByRole('button', { name: 'Next: Node reference' }));
    expect(h1()).toHaveTextContent('Node reference');
    expect(screen.queryByRole('button', { name: /^Next:/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Previous: Shortcuts' }));
    expect(h1()).toHaveTextContent('Shortcuts');
    await user.click(screen.getByRole('button', { name: 'Documentation' }));
    expect(h1()).toHaveTextContent('Welcome');
    expect(screen.queryByRole('button', { name: /^Previous:/ })).toBeNull();
  });
});

describe('DocsPanel — search', () => {
  it('searches pages and node types; clicking a result opens it at the section', async () => {
    const user = setupUser();
    renderDocs();
    await user.type(screen.getByLabelText('Search documentation'), 'wires');
    const results = screen.getByRole('list', { name: 'Search results' });
    expect(within(results).getAllByRole('button').length).toBeGreaterThan(0);
    expect(screen.queryByRole('list', { name: 'Pages' })).toBeNull();
    await user.click(within(results).getAllByRole('button')[0]);
    expect(h1()).toHaveTextContent('Concepts');
    expect(scrolled).toContain('ports--wires');
  });

  it('highlights matches in the snippets', async () => {
    const user = setupUser();
    const { container } = renderDocs();
    await user.type(screen.getByLabelText('Search documentation'), 'output');
    expect([...container.querySelectorAll('mark')].map((m) => m.textContent?.toLowerCase())).toContain('output');
  });

  it('finds node types from the store and opens them on the node reference', async () => {
    const user = setupUser();
    renderDocs();
    await user.type(screen.getByLabelText('Search documentation'), 'wobble');
    const results = screen.getByRole('list', { name: 'Search results' });
    await user.click(within(results).getByText('fx/wobble'));
    expect(h1()).toHaveTextContent('Node reference');
    expect(scrolled).toContain('node-fx-wobble');
  });

  it('Enter opens the best match; Esc clears; no results says so', async () => {
    const user = setupUser();
    renderDocs();
    const box = screen.getByLabelText('Search documentation');
    await user.type(box, 'zzzqqq');
    expect(screen.getByRole('status')).toHaveTextContent('No results for “zzzqqq”');
    await user.clear(box);
    await user.type(box, 'Fan-in{Enter}');
    expect(h1()).toHaveTextContent('Concepts');
    expect(scrolled).toContain('fan-in');
    await user.keyboard('{Escape}');
    expect(box).toHaveValue('');
    expect(screen.getByRole('list', { name: 'Pages' })).toBeInTheDocument();
  });

  it('↓ moves from the search box into the results and between them', async () => {
    const user = setupUser();
    renderDocs();
    await user.type(screen.getByLabelText('Search documentation'), 'a');
    await user.keyboard('{ArrowDown}');
    const hits = within(screen.getByRole('list', { name: 'Search results' })).getAllByRole('button');
    expect(hits[0]).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(hits[1]).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(hits[0]).toHaveFocus();
  });

  it('Ctrl+F and / focus the search box', async () => {
    renderDocs();
    fireEvent.keyDown(article(), { key: 'f', ctrlKey: true });
    await waitFor(() => expect(screen.getByLabelText('Search documentation')).toHaveFocus());
    act(() => article().focus());
    fireEvent.keyDown(article(), { key: '/' });
    await waitFor(() => expect(screen.getByLabelText('Search documentation')).toHaveFocus());
  });

  it('the clear button empties the search', async () => {
    const user = setupUser();
    renderDocs();
    await user.type(screen.getByLabelText('Search documentation'), 'x');
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByLabelText('Search documentation')).toHaveValue('');
  });
});

describe('DocsPanel — keyboard focus', () => {
  const scroller = () => screen.getByRole('region', { name: 'Documentation page' });

  it('the page is a labelled, focusable scroll region that takes the focus when the docs open', async () => {
    renderDocs();
    expect(scroller()).toHaveAttribute('tabindex', '0');
    await waitFor(() => expect(scroller()).toHaveFocus());
  });

  it('after clicking into the text, Alt+← / Alt+→ and Ctrl+F work (not the browser’s)', async () => {
    const user = setupUser();
    renderDocs();
    await user.click(screen.getByRole('link', { name: 'Concepts' }));
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await user.click(within(article()).getByText('Graphs hold nodes.'));
    expect(scroller()).toHaveFocus();
    const back = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true });
    act(() => {
      document.activeElement!.dispatchEvent(back);
    });
    expect(back.defaultPrevented).toBe(true);
    expect(h1()).toHaveTextContent('Welcome');
    await user.click(within(article()).getByText(/to save and/));
    await user.keyboard('{Alt>}{ArrowRight}{/Alt}');
    expect(h1()).toHaveTextContent('Concepts');
    await user.click(within(article()).getByText('Graphs hold nodes.'));
    await user.keyboard('{Control>}f{/Control}');
    await waitFor(() => expect(screen.getByLabelText('Search documentation')).toHaveFocus());
  });

  it('activation never pulls the focus out of the search box (clicking it is what activates the tab)', async () => {
    let listener: ((e: { isActive: boolean }) => void) | null = null;
    const panel = { api: { isActive: false, setTitle: () => {}, onDidActiveChange: (cb: (e: { isActive: boolean }) => void) => ((listener = cb), { dispose: () => {} }) } };
    // A minimal stand-in for dockview: only getPanel(id) is used by the panel.
    attachDockApi({ getPanel: (id: string) => (id === 'docs:index' ? panel : undefined) } as unknown as DockviewApi);
    try {
      renderDocs();
      const search = screen.getByLabelText('Search documentation');
      act(() => search.focus());
      act(() => listener!({ isActive: true }));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      expect(search).toHaveFocus();
    } finally {
      attachDockApi(null);
    }
  });

  it('takes the focus again when its tab becomes active', async () => {
    let listener: ((e: { isActive: boolean }) => void) | null = null;
    const panel = { api: { isActive: false, setTitle: () => {}, onDidActiveChange: (cb: (e: { isActive: boolean }) => void) => ((listener = cb), { dispose: () => {} }) } };
    // A minimal stand-in for dockview: only getPanel(id) is used by the panel.
    attachDockApi({ getPanel: (id: string) => (id === 'docs:index' ? panel : undefined) } as unknown as DockviewApi);
    try {
      renderDocs();
      const outside = document.createElement('button');
      document.body.appendChild(outside);
      outside.focus();
      act(() => listener!({ isActive: true }));
      await waitFor(() => expect(scroller()).toHaveFocus());
      outside.remove();
    } finally {
      attachDockApi(null);
    }
  });
});

describe('DocsPanel — node reference', () => {
  it('lists node types grouped by category with ports and function', async () => {
    const user = setupUser();
    renderDocs();
    await user.click(within(screen.getByRole('list', { name: 'Pages' })).getByRole('button', { name: 'Node reference' }));
    const sections = within(article()).getAllByRole('region').map((r) => r.getAttribute('aria-label'));
    expect(sections).toEqual(['UI', 'Audio', 'FX']);
    const dac = article().querySelector('[data-node-type="audio/dac"]') as HTMLElement;
    expect(dac).toHaveTextContent('Speakers');
    expect(dac).toHaveTextContent('left');
    expect(within(dac).getByText('sound').tagName).toBe('STRONG');
    expect(dac.id).toBe('node-audio-dac');
  });

  it('opens a type in the node type editor and jumps to categories', async () => {
    const user = setupUser();
    const openType = vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    renderDocs();
    await user.click(within(screen.getByRole('list', { name: 'Pages' })).getByRole('button', { name: 'Node reference' }));
    await user.click(screen.getByRole('button', { name: 'Open node type fx/wobble' }));
    expect(openType).toHaveBeenCalledWith('fx/wobble');
    await user.click(within(screen.getByRole('navigation', { name: 'Categories' })).getByText('Audio · 1'));
    expect(scrolled).toContain('category-audio');
  });

  it('follows store changes (new and edited types)', async () => {
    const user = setupUser();
    renderDocs();
    await user.click(within(screen.getByRole('list', { name: 'Pages' })).getByRole('button', { name: 'Node reference' }));
    act(() => {
      useStore.getState().createNodeType('time/tick', makeNodeType({ description: 'Ticks', category: 'Time' }));
    });
    expect(article().querySelector('[data-node-type="time/tick"]')).not.toBeNull();
  });

  it('says so when no node types are loaded', async () => {
    const user = setupUser();
    useStore.setState({ nodeTypes: {} });
    renderDocs();
    await user.click(within(screen.getByRole('list', { name: 'Pages' })).getByRole('button', { name: 'Node reference' }));
    expect(screen.getByText('No node types are loaded.')).toBeInTheDocument();
  });
});

describe('DocsPanel — layout', () => {
  it('the page list can be hidden and shown again', async () => {
    const user = setupUser();
    renderDocs();
    await user.click(screen.getByRole('button', { name: 'Hide page list' }));
    expect(screen.queryByRole('list', { name: 'Pages' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show page list' }));
    expect(screen.getByRole('list', { name: 'Pages' })).toBeInTheDocument();
  });

  /** Pretend the panel has `width` px (jsdom never measures). Returns a restore function. */
  function fakeWidth(width: number): () => void {
    const original = globalThis.ResizeObserver;
    class SizedObserver {
      constructor(private cb: ResizeObserverCallback) {}
      observe(el: Element) {
        this.cb([{ target: el, contentRect: { width } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver); // only contentRect.width is read
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = SizedObserver as unknown as typeof ResizeObserver; // test stub with the used subset
    return () => {
      globalThis.ResizeObserver = original;
    };
  }

  it('on a narrow panel the page list is an overlay, closed by default, that closes after picking', async () => {
    const user = setupUser();
    const restore = fakeWidth(500);
    try {
      renderDocs();
      expect(screen.queryByRole('list', { name: 'Pages' })).toBeNull();
      // Compact typography (smaller headings) on a narrow panel.
      expect(article()).toHaveAttribute('data-compact', 'true');
      await user.click(screen.getByRole('button', { name: 'Show page list' }));
      await user.click(within(screen.getByRole('list', { name: 'Pages' })).getByRole('button', { name: 'Concepts' }));
      expect(h1()).toHaveTextContent('Concepts');
      expect(screen.queryByRole('list', { name: 'Pages' })).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Show page list' }));
      fireEvent.keyDown(screen.getByRole('list', { name: 'Pages' }), { key: 'Escape' });
      expect(screen.queryByRole('list', { name: 'Pages' })).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Show page list' }));
      fireEvent.mouseDown(screen.getByTestId('docs-scroll'));
      expect(screen.queryByRole('list', { name: 'Pages' })).toBeNull();
      fireEvent.keyDown(article(), { key: 'f', ctrlKey: true });
      await waitFor(() => expect(screen.getByLabelText('Search documentation')).toHaveFocus());
    } finally {
      restore();
    }
  });

  it('shows an "On this page" outline when the panel is wide', () => {
    const restore = fakeWidth(1400);
    try {
      renderDocs('concepts');
      expect(article()).not.toHaveAttribute('data-compact');
      const outline = screen.getByRole('navigation', { name: 'On this page' });
      expect(within(outline).getAllByRole('button').map((b) => b.textContent)).toEqual(['Ports & wires', 'Fan-in']);
      fireEvent.click(within(outline).getByRole('button', { name: 'Fan-in' }));
      expect(scrolled).toContain('fan-in');
    } finally {
      restore();
    }
  });
});

describe('DocsPanel — the bundled documentation', () => {
  it('shows the real index page and follows its links', async () => {
    const user = setupUser();
    render(
      <ThemeProvider theme={THEMES.dark}>
        <DocsPanel />
      </ThemeProvider>,
    );
    expect(h1()).toHaveTextContent('Welcome to halugraph');
    await user.click(within(article()).getAllByRole('link', { name: 'Getting started' })[0]);
    expect(h1()).toHaveTextContent('Getting started');
    expect(within(screen.getByRole('list', { name: 'Pages' })).getAllByRole('button').length).toBeGreaterThan(12);
  });
});

describe('DocsPanel — workbench.openDocs on an open tab', () => {
  it('navigates this tab back to its page (the tab kept its id while the user browsed elsewhere)', async () => {
    const user = setupUser();
    renderDocs('index');
    await user.click(within(article()).getAllByRole('link', { name: 'Concepts' })[0]);
    expect(h1()).toHaveTextContent('Concepts');
    act(() => emitUiEvent('openDocs', { panelId: 'docs:index', page: 'index' }));
    expect(h1()).toHaveTextContent('Welcome');
    // a normal navigation: Back returns to where the user was
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(h1()).toHaveTextContent('Concepts');
  });

  it('(tracked prompts) goes to the heading the request names', () => {
    const scrolled: string[] = [];
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.id);
    };
    try {
      renderDocs('concepts');
      act(() => emitUiEvent('openDocs', { panelId: 'docs:concepts', page: 'concepts', anchor: 'fan-in' }));
      expect(scrolled).toEqual(['fan-in']);
    } finally {
      Element.prototype.scrollIntoView = before;
    }
  });

  it('ignores requests for other docs tabs', async () => {
    const user = setupUser();
    renderDocs('index');
    await user.click(within(article()).getAllByRole('link', { name: 'Concepts' })[0]);
    act(() => emitUiEvent('openDocs', { panelId: 'docs:shortcuts', page: 'shortcuts' }));
    expect(h1()).toHaveTextContent('Concepts');
  });
});
