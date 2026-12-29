/**
 * The main area never collapses (spec §7.1): its last group stays — empty, with the placeholder — when its last tab
 * closes or leaves, in real dockview (jsdom). The pure helpers are tested at the bottom.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { DockviewApi, DockviewGroupPanel } from 'dockview-react';
import { createAppTheme } from '../theme';
import { registerCommand } from '../commands/registry';
import { useStore } from '../state/store';
import { getDockApi, resetWorkbenchForTests, workbench } from '../state/workbench';
import { readLayout } from './persistence';
import { Workbench } from './Workbench';
import { MAIN_KEEPER_ID, holdsEditor, installMainArea, isMainAreaGroup } from './mainArea';
import { LAYOUT_STORAGE_KEY } from './persistence';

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

async function ready() {
  renderWorkbench();
  await waitFor(() => expect(getDockApi()).not.toBeNull());
}

const groupOf = (id: string): DockviewGroupPanel => dock().getPanel(id)!.group;
const placeholderIn = (g: DockviewGroupPanel) => g.element.querySelector('[data-testid="main-area-placeholder"]');
const gridGroups = () => dock().groups.filter((g) => g.api.location.type === 'grid');
const floatingGroups = () => dock().groups.filter((g) => g.api.location.type === 'floating');
/** The grid's structure — its groups and sizes — without their tabs (and whether their tab strip shows). */
const gridShape = () => JSON.stringify(dock().toJSON().grid, (k, v) => (k === 'views' || k === 'activeView' || k === 'hideHeader' ? undefined : v));
/** dockview's gesture to float a whole group: Shift+press on the empty part of its tab strip. */
const shiftPressStrip = (g: DockviewGroupPanel) =>
  act(async () => {
    fireEvent.pointerDown(g.element.querySelector('.dv-void-container')!, { shiftKey: true, button: 0 });
  });

beforeEach(() => {
  localStorage.clear();
  resetWorkbenchForTests();
  useStore.setState({ activeGraph: null, selection: { graph: null, nodes: [], edges: [] } });
});

describe('closing the last main-area tab keeps the area (VS Code: the editor area never disappears)', () => {
  it('keeps its group, empty, in the same place, and shows the placeholder in it', async () => {
    await ready();
    const main = groupOf('welcome');
    const groups = dock().groups.length;
    expect(placeholderIn(main)).toBeNull();
    await act(async () => dock().getPanel('welcome')!.api.close());
    expect(dock().groups).toContain(main);
    expect(dock().groups).toHaveLength(groups);
    expect(main.panels).toHaveLength(0);
    await waitFor(() => expect(placeholderIn(main)).not.toBeNull());
  });

  it('also for Close All (every tab of the group closed one by one) and dockview api removals', async () => {
    await ready();
    act(() => workbench.openGraph('main'));
    act(() => workbench.openDocs());
    const main = groupOf('welcome');
    await act(async () => [...main.panels].forEach((p) => p.api.close()));
    expect(dock().groups).toContain(main);
    act(() => workbench.openGraph('main'));
    expect(groupOf('graph:main')).toBe(main);
    await act(async () => dock().removePanel(dock().getPanel('graph:main')!));
    expect(dock().groups).toContain(main);
    expect(main.panels).toHaveLength(0);
  });

  it('opening a graph, a node type, docs or the Welcome page fills that same group again', async () => {
    await ready();
    const main = groupOf('welcome');
    await act(async () => dock().getPanel('welcome')!.api.close());
    act(() => workbench.openGraph('synth/voice'));
    expect(groupOf('graph:synth/voice')).toBe(main);
    await waitFor(() => expect(placeholderIn(main)).toBeNull());
    await act(async () => dock().getPanel('graph:synth/voice')!.api.close());
    act(() => workbench.showPanel('welcome'));
    expect(groupOf('welcome')).toBe(main);
    await act(async () => dock().getPanel('welcome')!.api.close());
    act(() => workbench.openNodeType('audio/dac'));
    expect(groupOf('node:audio/dac')).toBe(main);
    await act(async () => dock().getPanel('node:audio/dac')!.api.close());
    act(() => workbench.openDocs('getting-started'));
    expect(groupOf('docs:getting-started')).toBe(main);
  });

  it('a renamed doc whose tab was the last one reopens in the same group', async () => {
    await ready();
    act(() => workbench.openGraph('a'));
    await act(async () => dock().getPanel('welcome')!.api.close());
    const main = groupOf('graph:a');
    const { emitUiEvent } = await import('../state/events');
    act(() => emitUiEvent('docRenamed', { kind: 'graph', from: 'a', to: 'b' }));
    expect(groupOf('graph:b')).toBe(main);
  });

  it('a split of the main area closes when its last tab closes (another main-area group remains)', async () => {
    await ready();
    const main = groupOf('welcome');
    act(() => workbench.openGraph('main'));
    act(() => dock().getPanel('graph:main')!.api.moveTo({ group: main, position: 'right' }));
    const split = groupOf('graph:main');
    expect(split).not.toBe(main);
    await act(async () => dock().getPanel('graph:main')!.api.close());
    expect(dock().groups).not.toContain(split);
    expect(dock().groups).toContain(main);
  });

  it('the first group of a split main area closes too when it empties (VS Code merges it); the remaining one is then kept', async () => {
    await ready();
    const main = groupOf('welcome');
    act(() => workbench.openGraph('main'));
    act(() => dock().getPanel('graph:main')!.api.moveTo({ group: main, position: 'right' }));
    const split = groupOf('graph:main');
    await act(async () => dock().getPanel('welcome')!.api.close());
    expect(dock().groups).not.toContain(main);
    await act(async () => dock().getPanel('graph:main')!.api.close());
    expect(dock().groups).toContain(split);
    expect(split.panels).toHaveLength(0);
  });

  it('an editor in a group of tool panels (dragged into the bottom group) does not take over: the main area stays', async () => {
    await ready();
    const main = groupOf('welcome');
    act(() => workbench.openGraph('main'));
    act(() => dock().getPanel('graph:main')!.api.moveTo({ group: groupOf('problems') }));
    await act(async () => dock().getPanel('welcome')!.api.close());
    expect(dock().groups).toContain(main);
    expect(main.panels).toHaveLength(0);
  });

  it('tool panel groups still close when emptied (the right column goes, the bottom group goes)', async () => {
    await ready();
    const right = groupOf('inspector');
    const bottom = groupOf('problems');
    await act(async () => dock().getPanel('inspector')!.api.close());
    expect(dock().groups).not.toContain(right);
    await act(async () => [...bottom.panels].forEach((p) => p.api.close()));
    expect(dock().groups).not.toContain(bottom);
    expect(dock().groups).toContain(groupOf('welcome'));
  });

  it('a main area left with tool panels only (Problems dragged in, editors closed) keeps its place when they close too', async () => {
    await ready();
    const main = groupOf('welcome');
    act(() => dock().getPanel('problems')!.api.moveTo({ group: main }));
    await act(async () => dock().getPanel('welcome')!.api.close());
    expect(main.panels.map((p) => p.id)).toEqual(['problems']);
    await act(async () => dock().getPanel('problems')!.api.close());
    expect(dock().groups).toContain(main);
    expect(main.panels).toHaveLength(0);
  });

  it('a maximized main area is restored when its last tab closes (no full-window placeholder hiding everything)', async () => {
    await ready();
    const main = groupOf('welcome');
    act(() => main.api.maximize());
    expect(dock().hasMaximizedGroup()).toBe(true);
    await act(async () => dock().getPanel('welcome')!.api.close());
    expect(dock().groups).toContain(main);
    expect(dock().hasMaximizedGroup()).toBe(false);
  });

  it('the keeper never stays, never is the active panel afterwards and never reaches the saved layout', async () => {
    await ready();
    const main = groupOf('welcome');
    const active: string[] = [];
    const sub = dock().onDidActivePanelChange((e) => e.panel && active.push(e.panel.id));
    await act(async () => dock().getPanel('welcome')!.api.moveTo({ group: groupOf('inspector'), position: 'bottom' }));
    sub.dispose();
    expect(dock().getPanel(MAIN_KEEPER_ID)).toBeUndefined();
    expect(dock().activePanel?.id).toBe('welcome');
    expect(active[active.length - 1]).toBe('welcome');
    expect(JSON.stringify(dock().toJSON())).not.toContain(MAIN_KEEPER_ID);
    expect(main.panels).toHaveLength(0);
  });

  it('Reset layout from an empty main area builds the default layout (no stale group)', async () => {
    await ready();
    await act(async () => dock().getPanel('welcome')!.api.close());
    act(() => workbench.resetLayout());
    expect(dock().groups).toHaveLength(5);
    expect(dock().getPanel('welcome')).toBeDefined();
    expect(dock().groups.filter((g) => g.panels.length === 0)).toHaveLength(0);
  });
});

describe('moving the last main-area tab elsewhere keeps the area', () => {
  it('into another group (a drop on its tabs or its middle): the main group stays, empty; dragged back it fills it', async () => {
    await ready();
    const main = groupOf('welcome');
    const bottom = groupOf('problems');
    await act(async () => dock().getPanel('welcome')!.api.moveTo({ group: bottom }));
    expect(groupOf('welcome')).toBe(bottom);
    expect(dock().groups).toContain(main);
    expect(main.panels).toHaveLength(0);
    await waitFor(() => expect(placeholderIn(main)).not.toBeNull());
    await act(async () => dock().getPanel('welcome')!.api.moveTo({ group: main }));
    expect(groupOf('welcome')).toBe(main);
    await waitFor(() => expect(placeholderIn(main)).toBeNull());
  });

  it('onto an edge of another group: a new group there takes the tab, the main group stays in place, no helper panel is left', async () => {
    await ready();
    const main = groupOf('welcome');
    const explorer = groupOf('explorer');
    const groups = dock().groups.length;
    await act(async () => dock().getPanel('welcome')!.api.moveTo({ group: explorer, position: 'right' }));
    const beside = groupOf('welcome');
    expect(beside).not.toBe(main);
    expect(beside).not.toBe(explorer);
    expect(dock().groups).toContain(main);
    expect(dock().groups).toHaveLength(groups + 1);
    expect(main.panels).toHaveLength(0);
    expect(dock().getPanel(MAIN_KEEPER_ID)).toBeUndefined();
    // the main group kept its place: still the first child of the middle column, above the bottom group
    const middle = (dock().toJSON().grid.root.data as Array<{ type: string; data: unknown }>).find(
      (n) => n.type === 'branch' && JSON.stringify(n.data).includes('"problems"'),
    );
    expect(middle).toBeDefined();
    expect((middle!.data as Array<{ data: { id: string } }>)[0].data.id).toBe(main.id);
  });

  /** The main area emptied by its tab dragged onto the Explorer's right edge: the editor beside it is the last focused one. */
  async function emptiedBeside() {
    await ready();
    const main = groupOf('welcome');
    await act(async () => dock().getPanel('welcome')!.api.moveTo({ group: groupOf('explorer'), position: 'right' }));
    const beside = groupOf('welcome');
    // the editor beside it focused (another panel first, so dockview reports the change)
    act(() => dock().getPanel('explorer')!.api.setActive());
    act(() => dock().getPanel('welcome')!.api.setActive());
    const ph = await waitFor(() => {
      const el = placeholderIn(main);
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    // without a gesture in the empty area, editors open next to the last focused one
    act(() => workbench.openGraph('a'));
    expect(groupOf('graph:a')).toBe(beside);
    return { main, beside, ph };
  }

  it('a command run from the placeholder opens in that empty area, not next to the editor that left it', async () => {
    const off = registerCommand({ id: 'file.openMain', title: 'Open main graph', category: 'File', run: () => workbench.openGraph('main') });
    const { main } = await emptiedBeside();
    expect(dock().activePanel?.id).toBe('graph:a');
    const button = [...placeholderIn(main)!.querySelectorAll('button')].find((b) => b.getAttribute('data-command') === 'file.openMain')!;
    await act(async () => button.click()); // a click only: no press, no focus
    await waitFor(() => expect(dock().getPanel('graph:main')).toBeDefined());
    expect(groupOf('graph:main')).toBe(main);
    off();
  });

  it('a press in the empty area (not on a command) makes it where editors open next (Ctrl+N, Quick Open, the Explorer …)', async () => {
    const { main, ph } = await emptiedBeside();
    act(() => {
      fireEvent.pointerDown(ph, { button: 0 });
    });
    act(() => workbench.openGraph('b'));
    expect(groupOf('graph:b')).toBe(main);
  });

  it('so does the focus reaching it with Tab (no command run)', async () => {
    const ran: string[] = [];
    const off = registerCommand({ id: 'file.openMain', title: 'Open main graph', category: 'File', run: () => void ran.push('file.openMain') });
    const user = userEvent.setup();
    const { main, ph } = await emptiedBeside();
    act(() => document.body.focus());
    for (let i = 0; i < 200 && !ph.contains(document.activeElement); i++) await user.tab();
    expect(ph.contains(document.activeElement)).toBe(true);
    expect(ran).toEqual([]);
    act(() => workbench.openGraph('b'));
    expect(groupOf('graph:b')).toBe(main);
    off();
  });

  it('Float takes the tab out and leaves the main group', async () => {
    await ready();
    const main = groupOf('welcome');
    await act(async () => dock().addFloatingGroup(dock().getPanel('welcome')!));
    expect(dock().groups).toContain(main);
    expect(main.panels).toHaveLength(0);
    await act(async () => dock().getPanel('welcome')!.api.moveTo({ group: main }));
    expect(groupOf('welcome')).toBe(main);
  });

  it('the whole main group dropped into another group: its tabs go there, the group stays; an empty one has nothing to give', async () => {
    await ready();
    act(() => workbench.openGraph('main'));
    const main = groupOf('welcome');
    const bottom = groupOf('problems');
    await act(async () => main.api.moveTo({ group: bottom, position: 'center' }));
    expect(dock().groups).toContain(main);
    expect(main.panels).toHaveLength(0);
    expect(bottom.panels.map((p) => p.id)).toEqual(expect.arrayContaining(['welcome', 'graph:main', 'problems']));
    expect(dock().activePanel?.id).toBe('graph:main');
    const groups = dock().groups.length;
    await act(async () => main.api.moveTo({ group: groupOf('explorer'), position: 'center' }));
    expect(dock().groups).toContain(main);
    expect(dock().groups).toHaveLength(groups);
    expect(groupOf('explorer').panels.map((p) => p.id)).toEqual(['preview', 'explorer', 'library']);
  });

  it('the whole main group dropped onto an edge moves there (the user moved the area) and stays the main area', async () => {
    await ready();
    const main = groupOf('welcome');
    await act(async () => main.api.moveTo({ group: groupOf('inspector'), position: 'bottom' }));
    expect(groupOf('welcome')).toBe(main);
    await act(async () => dock().getPanel('welcome')!.api.close());
    expect(dock().groups).toContain(main);
  });

  it('a tab that is not the last one moves as before (no helper panel)', async () => {
    await ready();
    act(() => workbench.openGraph('main'));
    const main = groupOf('welcome');
    const explorer = groupOf('explorer');
    const added: string[] = [];
    const sub = dock().onDidAddPanel((p) => added.push(p.id));
    await act(async () => dock().getPanel('graph:main')!.api.moveTo({ group: explorer, position: 'right' }));
    sub.dispose();
    expect(added).not.toContain(MAIN_KEEPER_ID);
    expect(groupOf('welcome')).toBe(main);
  });
});

describe('floating the main group (Shift+press on its tab strip: dockview floats a whole group)', () => {
  it('an empty main area has nothing to float: it stays in the grid, in place, and nothing floats', async () => {
    await ready();
    const main = groupOf('welcome');
    await act(async () => dock().getPanel('welcome')!.api.close());
    const shape = gridShape();
    const groups = dock().groups.length;
    await shiftPressStrip(main); // the gesture
    await act(async () => dock().addFloatingGroup(main)); // and the api
    expect(main.api.location.type).toBe('grid');
    expect(floatingGroups()).toHaveLength(0);
    expect(dock().groups).toHaveLength(groups);
    expect(gridShape()).toBe(shape);
    expect(dock().toJSON().floatingGroups ?? []).toHaveLength(0);
    await waitFor(() => expect(placeholderIn(main)).not.toBeNull());
  });

  it('nor does an empty main area next to another group of editors (its tab dragged onto an edge)', async () => {
    await ready();
    const main = groupOf('welcome');
    await act(async () => dock().getPanel('welcome')!.api.moveTo({ group: groupOf('explorer'), position: 'right' }));
    expect(main.panels).toHaveLength(0);
    await shiftPressStrip(main);
    expect(main.api.location.type).toBe('grid');
    expect(floatingGroups()).toHaveLength(0);
  });

  it('with tabs: they float together as one new floating group (order and active tab kept); the main group stays in place, empty', async () => {
    await ready();
    act(() => workbench.openGraph('main'));
    act(() => workbench.openDocs());
    const main = groupOf('welcome');
    act(() => dock().getPanel('graph:main')!.api.setActive());
    const ids = main.panels.map((p) => p.id);
    expect(ids).toHaveLength(3);
    const shape = gridShape();
    const added: string[] = [];
    const sub = dock().onDidAddPanel((p) => added.push(p.id));
    await shiftPressStrip(main);
    sub.dispose();
    expect(main.api.location.type).toBe('grid');
    expect(main.panels).toHaveLength(0);
    expect(gridShape()).toBe(shape);
    expect(floatingGroups()).toHaveLength(1);
    const floated = floatingGroups()[0];
    expect(floated).not.toBe(main);
    expect(floated.panels.map((p) => p.id)).toEqual(ids);
    expect(floated.activePanel?.id).toBe('graph:main');
    expect(dock().activePanel?.id).toBe('graph:main');
    expect(added).not.toContain(MAIN_KEEPER_ID);
    expect(dock().getPanel(MAIN_KEEPER_ID)).toBeUndefined();
    await waitFor(() => expect(placeholderIn(main)).not.toBeNull());
    // a tab dragged back fills it again
    await act(async () => dock().getPanel('welcome')!.api.moveTo({ group: main }));
    expect(groupOf('welcome')).toBe(main);
  });

  it('a single tab floats on its own (the api too); the main group stays in place, empty', async () => {
    await ready();
    const main = groupOf('welcome');
    const shape = gridShape();
    await act(async () => dock().addFloatingGroup(main));
    expect(main.api.location.type).toBe('grid');
    expect(main.panels).toHaveLength(0);
    expect(gridShape()).toBe(shape);
    expect(groupOf('welcome').api.location.type).toBe('floating');
    expect(dock().getPanel(MAIN_KEEPER_ID)).toBeUndefined();
  });

  it('any other group still floats as a whole (dockview’s own behaviour)', async () => {
    await ready();
    const right = groupOf('inspector');
    await shiftPressStrip(right);
    expect(right.api.location.type).toBe('floating');
    expect(right.panels.map((p) => p.id)).toEqual(['inspector']);
  });
});

describe('the empty main area shows no tab strip (VS Code: an empty editor area has none)', () => {
  const strip = (g: DockviewGroupPanel) => g.element.querySelector<HTMLElement>(':scope > .dv-tabs-and-actions-container')!;
  const shown = (g: DockviewGroupPanel) => !g.header.hidden && strip(g).style.display !== 'none';

  it('hidden while it is empty — closed, dragged out, floated —, back when a tab arrives; every other group keeps its strip', async () => {
    await ready();
    const main = groupOf('welcome');
    expect(dock().groups.every(shown)).toBe(true);
    await act(async () => dock().getPanel('welcome')!.api.close());
    expect(main.header.hidden).toBe(true);
    expect(strip(main).style.display).toBe('none');
    expect(dock().groups.filter((g) => g !== main).every(shown)).toBe(true);
    act(() => workbench.openGraph('main'));
    expect(shown(main)).toBe(true);
    await act(async () => dock().getPanel('graph:main')!.api.moveTo({ group: groupOf('problems') }));
    expect(main.header.hidden).toBe(true);
    await act(async () => dock().getPanel('graph:main')!.api.moveTo({ group: main }));
    expect(shown(main)).toBe(true);
    await act(async () => dock().getPanel('graph:main')!.api.moveTo({ group: groupOf('explorer'), position: 'right' }));
    expect(main.header.hidden).toBe(true);
    expect(shown(groupOf('graph:main'))).toBe(true);
    await act(async () => dock().getPanel('graph:main')!.api.moveTo({ group: main }));
    await shiftPressStrip(main);
    expect(main.header.hidden).toBe(true);
    expect(dock().groups.filter((g) => g !== main).every(shown)).toBe(true);
    act(() => workbench.resetLayout());
    expect(dock().groups.every(shown)).toBe(true);
  });

  it('the group is laid out again at once when its strip goes or comes (its content gets the strip’s height)', async () => {
    await ready();
    const main = groupOf('welcome');
    const relayout = vi.spyOn(main, 'relayout');
    await act(async () => dock().getPanel('welcome')!.api.close());
    expect(relayout).toHaveBeenCalledTimes(1);
    act(() => workbench.openGraph('main'));
    expect(relayout).toHaveBeenCalledTimes(2);
    relayout.mockRestore();
  });

  it('an empty group added after the start (`api.addGroup`, as the old-layout repair does) shows no strip either', async () => {
    await ready();
    const added = dock().addGroup({ referenceGroup: groupOf('problems'), direction: 'above', skipSetActive: true });
    expect(added.header.hidden).toBe(true);
    expect(dock().groups.filter((g) => g !== added).every(shown)).toBe(true);
  });

  it('a layout loaded after the start (`fromJSON`): the empty group without a strip, the others with theirs — whatever it says', async () => {
    await ready();
    // every group saved with its strip hidden, then the empty main area saved with it shown (an earlier build)
    const saved = JSON.parse(JSON.stringify(dock().toJSON()).replace(/"views":/g, '"hideHeader":true,"views":')) as ReturnType<DockviewApi['toJSON']>;
    await act(async () => dock().getPanel('welcome')!.api.close());
    const emptied = JSON.parse(JSON.stringify(dock().toJSON()), (k, v) => (k === 'hideHeader' ? undefined : v)) as typeof saved;
    act(() => dock().fromJSON(saved)); // every tab back
    expect(dock().groups.every(shown)).toBe(true);
    act(() => dock().fromJSON(emptied));
    const empty = dock().groups.filter((g) => g.panels.length === 0);
    expect(empty).toHaveLength(1);
    expect(empty[0].header.hidden).toBe(true);
    expect(dock().groups.filter((g) => g !== empty[0]).every(shown)).toBe(true);
  });

  it('after a reload with no tabs it is still hidden; a saved group with tabs whose strip was hidden shows it', async () => {
    const layout = {
      grid: {
        root: {
          type: 'branch',
          data: [
            { type: 'leaf', data: { views: ['explorer'], activeView: 'explorer', id: '1', hideHeader: true }, size: 260 },
            {
              type: 'branch',
              data: [
                { type: 'leaf', data: { views: [], id: '2' }, size: 480 },
                { type: 'leaf', data: { views: ['problems'], activeView: 'problems', id: '3' }, size: 320 },
              ],
              size: 610,
            },
          ],
          size: 800,
        },
        width: 870,
        height: 800,
        orientation: 'HORIZONTAL',
      },
      panels: {
        explorer: { id: 'explorer', contentComponent: 'explorer', tabComponent: 'panel', title: 'Explorer' },
        problems: { id: 'problems', contentComponent: 'problems', tabComponent: 'panel', title: 'Problems' },
      },
      activeGroup: '1',
    };
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout));
    await ready();
    const empty = dock().groups.find((g) => g.id === '2')!;
    expect(empty.header.hidden).toBe(true);
    expect(dock().groups.filter((g) => g !== empty).every(shown)).toBe(true);
  });
});

describe('persistence', () => {
  it('an empty main area is saved and restored in its place (a reload with no tabs)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const r = renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    await act(async () => dock().getPanel('welcome')!.api.close());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    const saved = readLayout();
    expect(saved).not.toBeNull();
    expect(Object.keys(saved!.panels)).not.toContain('welcome');
    expect(JSON.stringify(saved!.grid)).toContain('"views":[]');
    r.unmount();
    vi.useRealTimers();
    resetWorkbenchForTests();
    await ready();
    expect(dock().groups).toHaveLength(5);
    const empty = gridGroups().filter((g) => g.panels.length === 0);
    expect(empty).toHaveLength(1);
    await waitFor(() => expect(placeholderIn(empty[0])).not.toBeNull());
    // and it still is the main area: an editor opens in it, closing it keeps it
    act(() => workbench.openGraph('main'));
    expect(groupOf('graph:main')).toBe(empty[0]);
    await act(async () => dock().getPanel('graph:main')!.api.close());
    expect(dock().groups).toContain(empty[0]);
  });

  it('a layout saved by an older version without a main area gets an empty one back, above the bottom group', async () => {
    // Explorer | Problems | Inspector: what an older version saved after the last editor closed
    const layout = {
      grid: {
        root: {
          type: 'branch',
          data: [
            { type: 'leaf', data: { views: ['explorer'], activeView: 'explorer', id: '1' }, size: 260 },
            { type: 'leaf', data: { views: ['problems'], activeView: 'problems', id: '2' }, size: 610 },
            { type: 'leaf', data: { views: ['inspector'], activeView: 'inspector', id: '3' }, size: 330 },
          ],
          size: 800,
        },
        width: 1200,
        height: 800,
        orientation: 'HORIZONTAL',
      },
      panels: {
        explorer: { id: 'explorer', contentComponent: 'explorer', tabComponent: 'panel', title: 'Explorer' },
        problems: { id: 'problems', contentComponent: 'problems', tabComponent: 'panel', title: 'Problems' },
        inspector: { id: 'inspector', contentComponent: 'inspector', tabComponent: 'panel', title: 'Inspector' },
      },
      activeGroup: '1',
    };
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout));
    await ready();
    const empty = gridGroups().filter((g) => g.panels.length === 0);
    expect(empty).toHaveLength(1);
    // the middle column is now the main area over the bottom group
    const middle = (dock().toJSON().grid.root.data as Array<{ type: string; data: Array<{ data: { id: string; views: string[] } }> }>)[1];
    expect(middle.type).toBe('branch');
    expect(middle.data.map((n) => n.data.views)).toEqual([[], ['problems']]);
    expect(middle.data[0].data.id).toBe(empty[0].id);
    act(() => workbench.openGraph('main'));
    expect(groupOf('graph:main')).toBe(empty[0]);
  });

  describe('a layout saved with the main area floating (Shift+press on its empty strip, a build before that was fixed)', () => {
    const panelState = (id: string, tabComponent = 'panel') => ({ id, contentComponent: id.split(':')[0], tabComponent, title: id });
    const leaf = (id: string, views: string[], size: number) => ({ type: 'leaf', data: { views, ...(views[0] ? { activeView: views[0] } : {}), id }, size });
    const saved = (middle: unknown, floating: unknown[], extraPanels: Record<string, unknown> = {}) => ({
      grid: {
        root: { type: 'branch', data: [leaf('1', ['explorer'], 260), middle, leaf('3', ['inspector'], 330)], size: 800 },
        width: 1200,
        height: 800,
        orientation: 'HORIZONTAL',
      },
      panels: { explorer: panelState('explorer'), problems: panelState('problems'), inspector: panelState('inspector'), ...extraPanels },
      activeGroup: '4',
      floatingGroups: floating,
    });
    const floatingEmpty = { data: { views: [], id: '4' }, position: { top: 40, left: 60, width: 400, height: 300 } };
    const middleViews = () =>
      (dock().toJSON().grid.root.data as Array<{ type: string; data: Array<{ data: { id: string; views: string[] } }> }>)[1].data.map((n) => n.data.views);

    it('comes back with the main area in the grid, above the bottom group, and no tab-less floating group', async () => {
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(saved(leaf('2', ['problems'], 610), [floatingEmpty])));
      await ready();
      expect(floatingGroups()).toHaveLength(0);
      expect(dock().groups.filter((g) => g.panels.length === 0)).toHaveLength(1);
      expect(middleViews()).toEqual([[], ['problems']]);
      await waitFor(() => expect(document.querySelectorAll('[data-testid="main-area-placeholder"]')).toHaveLength(1));
      act(() => workbench.openGraph('main'));
      expect(groupOf('graph:main').api.location.type).toBe('grid');
      expect(middleViews()).toEqual([['graph:main'], ['problems']]);
    });

    it('also when the repair had already added an empty main area to the grid (two placeholders): the grid one is left', async () => {
      const middle = { type: 'branch', data: [leaf('5', [], 420), leaf('2', ['problems'], 380)], size: 610 };
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(saved(middle, [floatingEmpty])));
      await ready();
      expect(floatingGroups()).toHaveLength(0);
      const empty = dock().groups.filter((g) => g.panels.length === 0);
      expect(empty.map((g) => g.id)).toEqual(['5']);
      expect(middleViews()).toEqual([[], ['problems']]);
      await waitFor(() => expect(document.querySelectorAll('[data-testid="main-area-placeholder"]')).toHaveLength(1));
    });

    it('a floating group of editors (the main group floated with its tabs) stays floating; the grid gets an empty main area', async () => {
      const floatingEditors = { data: { views: ['graph:main'], activeView: 'graph:main', id: '4' }, position: { top: 40, left: 60, width: 400, height: 300 } };
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(saved(leaf('2', ['problems'], 610), [floatingEditors], { 'graph:main': panelState('graph:main', 'editor') })));
      await ready();
      expect(groupOf('graph:main').api.location.type).toBe('floating');
      expect(middleViews()).toEqual([[], ['problems']]);
    });
  });
});

describe('installMainArea', () => {
  it('the uninstall function (the workbench unmounted) gives dockview its own behaviour back', async () => {
    const r = renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    const api = dock();
    const component = (api as unknown as { component: Record<string, unknown> }).component;
    expect(Object.prototype.hasOwnProperty.call(component, 'removePanel')).toBe(true);
    r.unmount();
    for (const k of ['removePanel', 'moveGroupOrPanel', 'addFloatingGroup']) expect(Object.prototype.hasOwnProperty.call(component, k)).toBe(false);
  });

  it('without the dockview internals it expects it warns once and changes nothing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = { component: { removePanel() {} }, groups: [] } as unknown as DockviewApi;
    installMainArea(fake)();
    installMainArea(fake)();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(Object.keys((fake as unknown as { component: object }).component)).toEqual(['removePanel']);
    warn.mockRestore();
  });
});

describe('ensureMainArea (layouts without a main area)', () => {
  const panelState = (id: string) => ({ id, contentComponent: id, tabComponent: 'panel', title: id });
  it('without a bottom group the empty main area goes right of the left column', async () => {
    const layout = {
      grid: {
        root: {
          type: 'branch',
          data: [
            { type: 'leaf', data: { views: ['explorer'], activeView: 'explorer', id: '1' }, size: 260 },
            { type: 'leaf', data: { views: ['inspector'], activeView: 'inspector', id: '3' }, size: 940 },
          ],
          size: 800,
        },
        width: 1200,
        height: 800,
        orientation: 'HORIZONTAL',
      },
      panels: { explorer: panelState('explorer'), inspector: panelState('inspector') },
      activeGroup: '1',
    };
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout));
    await ready();
    const cols = (dock().toJSON().grid.root.data as Array<{ data: { views: string[] } }>).map((n) => n.data.views);
    expect(cols).toEqual([['explorer'], [], ['inspector']]);
  });

  it('a layout with its editors in a group with tool panels is left as it is', async () => {
    const layout = {
      grid: {
        root: { type: 'branch', data: [{ type: 'leaf', data: { views: ['explorer', 'welcome'], activeView: 'welcome', id: '1' }, size: 1200 }], size: 800 },
        width: 1200,
        height: 800,
        orientation: 'HORIZONTAL',
      },
      panels: { explorer: panelState('explorer'), welcome: { ...panelState('welcome'), tabComponent: 'editor' } },
      activeGroup: '1',
    };
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout));
    await ready();
    expect(dock().groups).toHaveLength(1);
    // and it is the main area: its last editor closed, it stays
    await act(async () => dock().getPanel('explorer')!.api.close());
    await act(async () => dock().getPanel('welcome')!.api.close());
    expect(dock().groups).toHaveLength(1);
    await waitFor(() => expect(placeholderIn(dock().groups[0])).not.toBeNull());
  });
});

describe('isMainAreaGroup / holdsEditor', () => {
  const g = (...ids: string[]) => ({ panels: ids.map((id) => ({ id })) }) as unknown as DockviewGroupPanel;
  it('a group of editors, Welcome or nothing is the main area; a tool panel makes it a mixed group', () => {
    expect(isMainAreaGroup(g())).toBe(true);
    expect(isMainAreaGroup(g('welcome', 'graph:main', 'node:audio/dac', 'docs:index'))).toBe(true);
    expect(isMainAreaGroup(g('graph:main', 'problems'))).toBe(false);
    expect(isMainAreaGroup(g('terminal:abc'))).toBe(false);
    expect(holdsEditor(g('graph:main', 'problems'))).toBe(true);
    expect(holdsEditor(g('problems'))).toBe(false);
    expect(holdsEditor(g())).toBe(false);
  });
});
