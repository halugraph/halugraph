import { act, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { ThemeProvider } from '@mui/material/styles';
import type { DockviewApi } from 'dockview-react';
import { createAppTheme } from '../theme';
import { emitUiEvent, onUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { useUi } from '../state/ui';
import { REVEAL_TTL_MS, attachDockApi, getDockApi, resetWorkbenchForTests, takePendingReveal, takePendingDocsAnchor, workbench } from '../state/workbench';
import { LAYOUT_STORAGE_KEY, isValidLayout, readLayout } from './persistence';
import { LAYOUT_SAVE_DELAY_MS, Workbench, getTabContextMenuItems } from './Workbench';

function renderWorkbench() {
  return render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Workbench />
    </ThemeProvider>,
  );
}

function dock(): DockviewApi {
  const api = getDockApi();
  if (!api) throw new Error('workbench not ready');
  return api;
}

const groupOf = (id: string) => dock().getPanel(id)?.group.id;
const idsInGroupOf = (id: string) => dock().getPanel(id)!.group.panels.map((p) => p.id);

beforeEach(() => {
  localStorage.clear();
  resetWorkbenchForTests();
  useStore.setState({ activeGraph: null, selection: { graph: null, nodes: [], edges: [] } });
});

describe('Workbench default layout', () => {
  it('creates the spec §7.1 layout', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    expect(dock().panels.map((p) => p.id).sort()).toEqual(
      ['agent', 'compiles', 'explorer', 'history', 'inspector', 'library', 'preview', 'problems', 'welcome'].sort(),
    );
    expect(idsInGroupOf('agent')).toEqual(['agent']); // the conversation: a column of its own, always on screen
    expect(idsInGroupOf('preview')).toEqual(['preview', 'explorer', 'library']);
    expect(idsInGroupOf('problems')).toEqual(['problems', 'compiles', 'history']);
    for (const id of ['agent', 'inspector', 'preview', 'problems', 'welcome']) expect(dock().getPanel(id)!.api.isVisible, id).toBe(true);
    expect(idsInGroupOf('welcome')).toEqual(['welcome']);
    expect(groupOf('inspector')).not.toBe(groupOf('preview'));
    expect(dock().groups).toHaveLength(5);
    expect(dock().activePanel?.id).toBe('welcome');
  });

  it('renders the active panels with their data-tour roots', async () => {
    renderWorkbench();
    await waitFor(() => expect(document.querySelector('[data-tour="welcome"]')).not.toBeNull());
    expect(document.querySelector('[data-tour="agent"]')).not.toBeNull();
    expect(document.querySelector('[data-tour="inspector"]')).not.toBeNull();
    expect(document.querySelector('[data-tour="problems"]')).not.toBeNull();
    expect(screen.getAllByText('Explorer').length).toBeGreaterThan(0);
  });
});

describe('Workbench layout persistence', () => {
  it('saves the layout (debounced) and restores it on the next mount', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const r = renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => dock().getPanel('history')!.api.close());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LAYOUT_SAVE_DELAY_MS + 50);
    });
    const saved = readLayout();
    expect(saved).not.toBeNull();
    expect(Object.keys(saved!.panels)).not.toContain('history');
    r.unmount();
    expect(getDockApi()).toBeNull();
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    expect(dock().getPanel('history')).toBeUndefined();
    expect(dock().getPanel('problems')).toBeDefined();
    vi.useRealTimers();
  });

  it('flushes a pending layout save on pagehide and on unmount (a quick reload keeps the change)', async () => {
    const r = renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    // dockview reports layout changes in a microtask: the async act lets it arrive (no timers advance)
    await act(async () => dock().getPanel('history')!.api.close());
    window.dispatchEvent(new Event('pagehide'));
    expect(Object.keys(readLayout()!.panels)).not.toContain('history');
    await act(async () => dock().getPanel('compiles')!.api.close());
    r.unmount();
    expect(Object.keys(readLayout()!.panels)).not.toContain('compiles');
    // after unmount the listener is gone: nothing is written any more
    localStorage.clear();
    window.dispatchEvent(new Event('pagehide'));
    expect(readLayout()).toBeNull();
  });

  it.each([
    ['garbage', 'not json {'],
    ['wrong shape', JSON.stringify({ hello: 1 })],
    ['empty panels', JSON.stringify({ grid: { root: { type: 'leaf', data: { views: [], id: '1' } }, height: 1, width: 1, orientation: 'HORIZONTAL' }, panels: {} })],
    [
      'unknown component',
      JSON.stringify({
        grid: { root: { type: 'leaf', data: { views: ['x'], id: '1' } }, height: 1, width: 1, orientation: 'HORIZONTAL' },
        panels: { x: { id: 'x', contentComponent: 'mystery' } },
      }),
    ],
  ])('falls back to the default layout for an invalid saved layout (%s)', async (_label, raw) => {
    localStorage.setItem(LAYOUT_STORAGE_KEY, raw);
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    expect(dock().panels).toHaveLength(9);
  });

  it('falls back when fromJSON throws on a structurally valid but broken layout', async () => {
    localStorage.setItem(
      LAYOUT_STORAGE_KEY,
      JSON.stringify({
        grid: { root: { type: 'leaf', data: { views: ['explorer'], id: 'g1' } }, height: 100, width: 100, orientation: 'SIDEWAYS' },
        panels: { explorer: { id: 'explorer', contentComponent: 'explorer' } },
      }),
    );
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    spy.mockRestore();
    expect(dock().panels.length).toBeGreaterThan(0);
  });

  it('isValidLayout rejects mismatched ids / components', () => {
    const base = { grid: { root: { type: 'leaf', data: { views: [], id: '1' } }, height: 1, width: 1, orientation: 'HORIZONTAL' } };
    expect(isValidLayout({ ...base, panels: { 'graph:main': { id: 'graph:main', contentComponent: 'graph' } } })).toBe(true);
    expect(isValidLayout({ ...base, panels: { 'graph:main': { id: 'graph:main', contentComponent: 'node' } } })).toBe(false);
    expect(isValidLayout({ ...base, panels: { explorer: { id: 'explorer', contentComponent: 'library' } } })).toBe(false);
    expect(isValidLayout({ ...base, panels: { explorer: { id: 'other', contentComponent: 'explorer' } } })).toBe(false);
    expect(isValidLayout(null)).toBe(false);
    expect(isValidLayout([])).toBe(false);
  });

  it('resetLayout rebuilds the default layout and keeps open editors', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => {
      workbench.openGraph('main');
      dock().getPanel('explorer')!.api.close();
      dock().getPanel('inspector')!.api.close();
    });
    act(() => workbench.resetLayout());
    expect(dock().getPanel('explorer')).toBeDefined();
    expect(dock().getPanel('inspector')).toBeDefined();
    expect(dock().getPanel('graph:main')).toBeDefined();
    expect(groupOf('graph:main')).toBe(groupOf('welcome'));
    expect(dock().activePanel?.id).toBe('graph:main');
  });
});

describe('the bottom group starts taller (defaultBottomHeight)', () => {
  /** Give every element a size, so dockview lays out the first layout at 1280 × `height`. */
  function sized(height: number) {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
  }
  afterEach(() => vi.restoreAllMocks());
  const bottomHeight = () => dock().getPanel('problems')!.group.api.height;

  it.each([
    [740, 320],
    [940, 329],
  ])('a fresh layout in a %i px workbench: %i px (was 220)', async (height, expected) => {
    sized(height);
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    expect(dock().height).toBe(height);
    expect(bottomHeight()).toBe(expected);
  });

  it('Reset layout gets the new default for the current size', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => dock().layout(1280, 940));
    act(() => dock().getPanel('problems')!.group.api.setSize({ height: 150 }));
    expect(bottomHeight()).toBe(150);
    act(() => workbench.resetLayout());
    expect(bottomHeight()).toBe(329);
  });

  it('re-opening a closed bottom group uses the default height too', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => dock().layout(1280, 740));
    act(() => {
      for (const id of ['problems', 'compiles', 'history']) dock().getPanel(id)!.api.close();
    });
    act(() => workbench.showPanel('compiles'));
    expect(dock().getPanel('compiles')!.group.api.height).toBe(320);
  });

  it('a saved layout keeps its own bottom height (no layout version bump)', async () => {
    sized(940);
    const r = renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    await act(async () => dock().getPanel('problems')!.group.api.setSize({ height: 200 }));
    r.unmount();
    expect(localStorage.getItem(LAYOUT_STORAGE_KEY)).not.toBeNull();
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    expect(bottomHeight()).toBe(200);
  });
});

describe('workbench API', () => {
  it('queues calls made before the workbench is ready', async () => {
    workbench.openGraph('synth/voice');
    workbench.showPanel('agent');
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    expect(dock().getPanel('graph:synth/voice')).toBeDefined();
    expect(dock().getPanel('agent')!.api.isActive).toBe(true);
  });

  it('opens editors in the editor group with titles; opening again focuses instead of duplicating', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => workbench.openGraph('synth/voice'));
    act(() => workbench.openNodeType('audio/dac'));
    act(() => workbench.openDocs());
    act(() => workbench.openDocs('getting-started'));
    expect(groupOf('graph:synth/voice')).toBe(groupOf('welcome'));
    expect(groupOf('node:audio/dac')).toBe(groupOf('welcome'));
    expect(dock().getPanel('graph:synth/voice')!.title).toBe('voice');
    expect(dock().getPanel('node:audio/dac')!.title).toBe('dac');
    expect(dock().getPanel('docs:index')!.title).toBe('Documentation');
    expect(dock().getPanel('docs:getting-started')).toBeDefined();
    const count = dock().panels.length;
    act(() => workbench.openGraph('synth/voice'));
    expect(dock().panels.length).toBe(count);
    expect(dock().activePanel?.id).toBe('graph:synth/voice');
    expect(useStore.getState().activeGraph).toBe('synth/voice');
  });

  it('opens editors next to the side panels when the editor area was closed', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => dock().getPanel('welcome')!.api.close());
    act(() => workbench.openGraph('main'));
    const g = groupOf('graph:main');
    expect(g).toBeDefined();
    expect(g).not.toBe(groupOf('explorer'));
    expect(g).not.toBe(groupOf('inspector'));
    expect(g).not.toBe(groupOf('problems'));
  });

  it('showPanel re-adds a closed panel in its zone and focuses an open one', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => dock().getPanel('compiles')!.api.close());
    act(() => workbench.showPanel('compiles'));
    expect(groupOf('compiles')).toBe(groupOf('problems'));
    act(() => dock().getPanel('library')!.api.close());
    act(() => dock().getPanel('explorer')!.api.close());
    act(() => workbench.showPanel('library'));
    expect(dock().getPanel('library')).toBeDefined();
    expect(groupOf('library')).not.toBe(groupOf('welcome'));
    act(() => dock().getPanel('preview')!.api.close());
    act(() => workbench.showPanel('preview'));
    expect(groupOf('preview')).not.toBe(groupOf('inspector'));
    act(() => workbench.showPanel('problems'));
    expect(dock().getPanel('problems')!.api.isActive).toBe(true);
  });

  it('a layout saved with Explorer|Library on the left: a re-opened Preview goes under the Inspector, not into that column', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => {
      dock().getPanel('explorer')!.api.moveTo({ group: dock().getPanel('welcome')!.group, position: 'left' });
      dock().getPanel('library')!.api.close();
      dock().getPanel('preview')!.api.close();
    });
    // jsdom has no layout: place the two groups where the grid shows them
    const at = (id: string, left: number) => vi.spyOn(dock().getPanel(id)!.group.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, 0, 200, 700));
    at('explorer', 0);
    at('welcome', 260);
    at('inspector', 900);
    act(() => workbench.showPanel('preview'));
    expect(idsInGroupOf('preview')).toEqual(['preview']);
    expect(idsInGroupOf('explorer')).toEqual(['explorer']);
    vi.restoreAllMocks();
  });

  it('that layout: a closed Explorer goes back beside the Library, wherever that is', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => {
      dock().getPanel('library')!.api.moveTo({ group: dock().getPanel('welcome')!.group, position: 'left' });
      dock().getPanel('explorer')!.api.close();
    });
    act(() => workbench.showPanel('explorer'));
    expect(idsInGroupOf('explorer')).toEqual(['library', 'explorer']);
    expect(idsInGroupOf('preview')).toEqual(['preview']);
  });

  it('a floating Explorer does not capture a re-opened Inspector or Preview', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => dock().addFloatingGroup(dock().getPanel('explorer')!));
    for (const id of ['inspector', 'preview'] as const) {
      act(() => dock().getPanel(id)!.api.close());
      act(() => workbench.showPanel(id));
      expect(dock().getPanel(id)!.group.api.location.type, id).toBe('grid');
    }
    expect(idsInGroupOf('explorer')).toEqual(['explorer']);
  });

  it('the Agent panel alone below the editors (an older layout): Problems joins it instead of adding a row', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => {
      dock().getPanel('agent')!.api.moveTo({ group: dock().getPanel('problems')!.group });
      for (const id of ['problems', 'compiles', 'history']) dock().getPanel(id)!.api.close();
    });
    act(() => workbench.showPanel('problems'));
    expect(idsInGroupOf('problems')).toEqual(['agent', 'problems']);
  });

  it('the closed conversation comes back as its own column, not into another panel group', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => dock().getPanel('agent')!.api.close());
    act(() => workbench.showPanel('agent'));
    expect(idsInGroupOf('agent')).toEqual(['agent']);
    const [first] = (dock().toJSON().grid.root as unknown as { data: Array<{ data: { views?: string[] } }> }).data;
    expect(first.data.views).toEqual(['agent']); // leftmost
  });

  it('revealNode opens the graph, selects the node and emits revealNode', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    const h = vi.fn();
    const off = onUiEvent('revealNode', h);
    act(() => workbench.revealNode('main', 'osc1'));
    expect(dock().getPanel('graph:main')).toBeDefined();
    expect(useStore.getState().selection).toEqual({ graph: 'main', nodes: ['osc1'], edges: [] });
    expect(h).toHaveBeenCalledWith({ graph: 'main', nodeId: 'osc1' });
    expect(takePendingReveal('other')).toBeNull();
    expect(takePendingReveal('main')).toBe('osc1');
    expect(takePendingReveal('main')).toBeNull();
    off();
  });

  it('an unconsumed reveal request expires, so a later mount of that graph does not jump to a stale node', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    workbench.revealNode('main', 'osc1');
    now.mockReturnValue(1_000_000 + REVEAL_TTL_MS + 1);
    expect(takePendingReveal('main')).toBeNull();
    now.mockReturnValue(2_000_000);
    workbench.revealNode('main', 'osc2');
    now.mockReturnValue(2_000_000 + REVEAL_TTL_MS - 1);
    expect(takePendingReveal('main')).toBe('osc2');
    now.mockRestore();
  });

  it('a newer reveal replaces an older one', () => {
    workbench.revealNode('a', 'n1');
    workbench.revealNode('b', 'n2');
    expect(takePendingReveal('a')).toBeNull();
    expect(takePendingReveal('b')).toBe('n2');
  });

  it('closeEditor closes an open editor; removed / renamed docs update their tabs', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => {
      workbench.openGraph('a');
      workbench.openGraph('b');
      workbench.openNodeType('t');
    });
    act(() => workbench.closeEditor('graph', 'a'));
    expect(dock().getPanel('graph:a')).toBeUndefined();
    act(() => emitUiEvent('docRemoved', { kind: 'node', name: 't' }));
    expect(dock().getPanel('node:t')).toBeUndefined();
    act(() => emitUiEvent('docRenamed', { kind: 'graph', from: 'b', to: 'lib/b2' }));
    expect(dock().getPanel('graph:b')).toBeUndefined();
    expect(dock().getPanel('graph:lib/b2')).toBeDefined();
    expect(dock().getPanel('graph:lib/b2')!.title).toBe('b2');
  });

  it('a doc deleted outside halugraph (docRemoved external) keeps its tab: it shows the doc again when the file comes back', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => {
      workbench.openGraph('a');
      workbench.openNodeType('t');
    });
    act(() => emitUiEvent('docRemoved', { kind: 'graph', name: 'a', external: true }));
    act(() => emitUiEvent('docRemoved', { kind: 'node', name: 't', external: true }));
    expect(dock().getPanel('graph:a')).toBeDefined();
    expect(dock().getPanel('node:t')).toBeDefined();
    // removed in halugraph (delete, undo of an extract, "Discard mine") → the tab closes
    act(() => emitUiEvent('docRemoved', { kind: 'graph', name: 'a' }));
    expect(dock().getPanel('graph:a')).toBeUndefined();
  });

  it('closing the active graph editor moves activeGraph to another open graph or null', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => {
      workbench.openGraph('a');
      workbench.openGraph('b');
    });
    expect(useStore.getState().activeGraph).toBe('b');
    act(() => dock().getPanel('graph:b')!.api.close());
    expect(useStore.getState().activeGraph).toBe('a');
    act(() => dock().getPanel('graph:a')!.api.close());
    expect(useStore.getState().activeGraph).toBeNull();
  });

  it('a failing queued call does not block the others', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fake = {
      getPanel: () => {
        throw new Error('broken');
      },
    } as unknown as DockviewApi;
    workbench.openGraph('x');
    attachDockApi(fake);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('Preview panel keeps its iframe alive (renderer "always")', () => {
  it('the default layout renders Preview always, so dockview never detaches (reloads) the running app', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    expect(dock().getPanel('preview')!.api.renderer).toBe('always');
    // the others keep the cheaper default
    expect(dock().getPanel('inspector')!.api.renderer).toBe('onlyWhenVisible');
  });

  it('also after Preview was closed and re-opened, moved into another group, or restored from an older saved layout', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const r = renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    act(() => dock().getPanel('preview')!.api.close());
    act(() => workbench.showPanel('preview'));
    await waitFor(() => expect(dock().getPanel('preview')).toBeDefined());
    expect(dock().getPanel('preview')!.api.renderer).toBe('always');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LAYOUT_SAVE_DELAY_MS + 50);
    });
    // an older saved layout without the renderer field
    const saved = JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY)!) as { panels: Record<string, { renderer?: string }> };
    delete saved.panels.preview.renderer;
    r.unmount();
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(saved));
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    expect(dock().getPanel('preview')!.api.renderer).toBe('always');
    vi.useRealTimers();
  });

  it('the iframe element survives switching to another tab of the same group', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    // put Preview into the Inspector's group, as a user dragging it there would
    act(() => dock().getPanel('preview')!.api.moveTo({ group: dock().getPanel('inspector')!.group, position: 'center' }));
    await waitFor(() => expect(document.querySelector('[data-tour="preview"]')).not.toBeNull());
    const root = document.querySelector('[data-tour="preview"]');
    act(() => dock().getPanel('inspector')!.api.setActive());
    expect(document.querySelector('[data-tour="preview"]')).toBe(root);
    expect(root!.isConnected).toBe(true);
    act(() => dock().getPanel('preview')!.api.setActive());
    expect(document.querySelector('[data-tour="preview"]')).toBe(root);
  });
});

describe('Workbench re-render cost', () => {
  /** Count DockviewComponent.updateOptions calls (each one re-lays out the whole grid). */
  function spyUpdateOptions() {
    // DockviewApi keeps its DockviewComponent in `component`; dockview-react calls updateOptions on it
    // whenever one of its props changes identity.
    const component = (dock() as unknown as { component: { updateOptions(o: unknown): void } }).component;
    return vi.spyOn(component, 'updateOptions');
  }

  it('re-rendering the App around it does not push options into dockview (no forced layout per App render)', async () => {
    let bump: () => void = () => {};
    function Parent() {
      const [n, setN] = useState(0);
      bump = () => setN((x) => x + 1);
      return (
        <ThemeProvider theme={createAppTheme('dark')}>
          <span data-n={n} />
          <Workbench />
        </ThemeProvider>
      );
    }
    render(<Parent />);
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    const spy = spyUpdateOptions();
    for (let i = 0; i < 10; i++) act(() => bump());
    expect(spy).toHaveBeenCalledTimes(0);
  });

  it('a theme change still reaches dockview', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    const spy = spyUpdateOptions();
    act(() => useUi.getState().toggleTheme());
    expect(spy).toHaveBeenCalled();
    expect(spy.mock.calls.some(([o]) => typeof o === 'object' && o !== null && 'theme' in o)).toBe(true);
    for (const [o] of spy.mock.calls) expect(Object.keys(o as object)).not.toContain('getTabContextMenuItems');
    act(() => useUi.getState().toggleTheme());
  });
});

describe('workbench.openDocs', () => {
  it('opens a docs tab; on an already open tab it focuses it and asks it to show the page again', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    const seen: Array<{ panelId: string; page: string }> = [];
    const off = onUiEvent('openDocs', (e) => seen.push(e));
    act(() => workbench.openDocs('agent'));
    expect(dock().getPanel('docs:agent')).toBeDefined();
    expect(seen).toEqual([]); // a new tab starts on its page anyway
    act(() => dock().getPanel('welcome')!.api.setActive());
    act(() => workbench.openDocs('agent'));
    expect(dock().activePanel?.id).toBe('docs:agent');
    expect(seen).toEqual([{ panelId: 'docs:agent', page: 'agent' }]);
    act(() => workbench.openDocs());
    expect(dock().getPanel('docs:index')).toBeDefined();
    off();
  });

  it('(tracked prompts) a new tab starts at the heading asked for, once', async () => {
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    const scrolled: string[] = [];
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.id);
    };
    try {
      act(() => workbench.openDocs('agent', 'what-is-stored'));
      await waitFor(() => expect(scrolled).toContain('what-is-stored'));
      expect(takePendingDocsAnchor('agent')).toBeNull();
    } finally {
      Element.prototype.scrollIntoView = before;
    }
  });
});

describe('tab context menu (M5)', () => {
  const menu = (id: string) => getTabContextMenuItems({ panel: { id } as Parameters<typeof getTabContextMenuItems>[0]['panel'] });

  it('panels and editors get the dockview items', () => {
    expect(menu('graph:main')).toEqual(['close', 'closeOthers', 'closeAll', 'separator', 'maximize', 'float']);
    expect(menu('terminal')).toEqual(['close', 'closeOthers', 'closeAll', 'separator', 'maximize', 'float']);
  });

  it('a terminal tab closes through the terminal (asks while its process runs)', () => {
    const items = menu('terminal:t1');
    expect(items[0]).toMatchObject({ label: 'Close terminal' });
    expect(typeof (items[0] as { action: unknown }).action).toBe('function');
    expect(items.slice(1)).toEqual(['closeOthers', 'closeAll', 'separator', 'maximize', 'float']);
  });
});

describe('terminal tabs in the workbench (M5)', () => {
  it('a restored layout with terminal tabs mounts them with the always renderer', async () => {
    localStorage.setItem(
      LAYOUT_STORAGE_KEY,
      JSON.stringify({
        grid: { root: { type: 'branch', data: [{ type: 'leaf', data: { views: ['welcome'], id: '1', activeView: 'welcome' }, size: 500 }, { type: 'leaf', data: { views: ['problems', 'terminal:t1'], id: '2', activeView: 'problems' }, size: 200 }], size: 800 }, width: 800, height: 700, orientation: 'VERTICAL' },
        panels: {
          welcome: { id: 'welcome', contentComponent: 'welcome', tabComponent: 'editor', title: 'Welcome' },
          problems: { id: 'problems', contentComponent: 'problems', tabComponent: 'panel', title: 'Problems' },
          'terminal:t1': { id: 'terminal:t1', contentComponent: 'terminal', tabComponent: 'terminal', title: 'bash', params: { id: 't1' } },
        },
        activeGroup: '1',
      }),
    );
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    expect(dock().getPanel('terminal:t1')).toBeDefined();
    expect(dock().getPanel('terminal:t1')!.api.renderer).toBe('always');
  });
});
