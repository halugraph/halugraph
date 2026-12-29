import type { DockviewApi } from 'dockview-react';
import { makeGraph, makeServerState } from '../test/fixtures';
import { emitUiEvent } from './events';
import { FOLLOW_STORAGE_KEY, installFollow, mayFollow, noteCanvasTouched, QUIET_MS, resetFollowForTests, toggleFollow, useFollow } from './follow';
import { useStore } from './store';
import { useView } from './view';
import { attachDockApi, resetWorkbenchForTests, workbench } from './workbench';

const initial = useStore.getState();
let off: () => void;
let follow: ReturnType<typeof vi.spyOn>;

function front(id: string) {
  attachDockApi({ groups: [{ id: 'g', activePanel: { id } }], panels: [], getPanel: () => undefined } as unknown as DockviewApi);
}
async function reload(...graphs: string[]) {
  for (const graph of graphs) emitUiEvent('graphReloaded', { graph, added: ['a'], changed: ['b'] });
  await Promise.resolve();
}

beforeEach(() => {
  localStorage.clear();
  resetFollowForTests();
  resetWorkbenchForTests();
  useStore.setState(initial, true);
  useStore.getState().createGraph('main', makeGraph());
  useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: false } }) });
  useView.setState({ form: 'desk', view: 'full', shown: [] });
  follow = vi.spyOn(workbench, 'followGraph').mockImplementation(() => {});
  off = installFollow();
});
afterEach(() => {
  off();
  resetWorkbenchForTests();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Follow the agent', () => {
  it('opens the first of the graphs that changed together, from another graph or Welcome', async () => {
    for (const id of ['graph:main', 'welcome']) {
      front(id);
      await reload('fx/echo', 'fx/filter');
    }
    expect(follow.mock.calls).toEqual([['fx/echo', ['a', 'b']], ['fx/echo', ['a', 'b']]]);
  });

  it('not when the graph in front changed, nor from any other tab', async () => {
    front('graph:main');
    await reload('fx/echo', 'main');
    for (const id of ['node:ui/slider', 'docs:index', 'terminal:t1']) {
      front(id);
      await reload('fx/echo');
    }
    expect(follow).not.toHaveBeenCalled();
  });

  it('not without an agent, nor in the simple view while the graph is hidden', async () => {
    front('graph:main');
    useView.setState({ view: 'simple' });
    await reload('fx/echo');
    useView.setState({ view: 'full' });
    useStore.setState({ server: makeServerState() });
    await reload('fx/echo');
    expect(follow).not.toHaveBeenCalled();
  });

  it('not within 5 s of a touch of the canvas, nor while the user types anywhere but to the agent', () => {
    vi.useFakeTimers();
    expect(mayFollow()).toBe(true);
    noteCanvasTouched();
    expect(mayFollow()).toBe(false);
    vi.advanceTimersByTime(QUIET_MS);
    expect(mayFollow()).toBe(true);
    document.body.innerHTML = '<input id="x"><div data-tour="agent"><textarea id="y"></textarea></div>';
    document.getElementById('x')!.focus();
    expect(mayFollow()).toBe(false);
    document.getElementById('y')!.focus();
    expect(mayFollow()).toBe(true);
  });

  it('is on until turned off, and remembered', () => {
    expect(useFollow.getState().on).toBe(true);
    toggleFollow();
    expect(mayFollow()).toBe(false);
    expect(localStorage.getItem(FOLLOW_STORAGE_KEY)).toBe('0');
    resetFollowForTests();
    expect(useFollow.getState().on).toBe(false);
  });
});
