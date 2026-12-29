/** *(chat first)* The three arrangements of the dock in real dockview (jsdom). */
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { DockviewApi } from 'dockview-react';
import type { CompileRecord, GraphDoc, TerminalInfo } from '../../shared/types';
import type { GraphState } from '../state/store';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { VIEW_KEY, installView, loadViews, resetViewForTests, useView, type Part } from '../state/view';
import { getDockApi, resetWorkbenchForTests, workbench } from '../state/workbench';
import { detachTerminal, resetTerminalsForTests, setTerminalDepsForTests, showTerminal, toggleTerminal } from '../terminal/terminals';
import { makeCompile, makeGraph, makeHlg, makeNode, makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { PANEL_IDS } from './panelIds';
import { LAYOUT_STORAGE_KEY } from './persistence';
import { resetPhoneShellForTests, showScreen, usePhoneShell } from './phone/shell';
import { setAutoCollapse } from './autoCollapse';
import { LAYOUT_SAVE_DELAY_MS, Workbench } from './Workbench';

vi.mock('../terminal/loadXterm', async () => {
  const m = await import('../terminal/fakeXterm');
  return { loadXterm: () => Promise.resolve(m.fakeXtermModule) };
});
vi.mock('../terminal/connection', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../terminal/connection')>();
  const m = await import('../terminal/fakeXterm');
  return { ...orig, connectTerminal: m.makeFakeConnect().connect };
});

const ROOT = '/home/ada/Grüße an alle';
const initial = useStore.getState();
const startWidth = window.innerWidth;
const confirm = vi.fn(async () => 'Cancel');
let offView = () => {};

const graphState = (name: string, doc: GraphDoc): GraphState => ({ name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null });
const appGraph = makeGraph([makeNode('start', 'ui/button'), makeNode('app', 'output')]);
const built = (id = '1') => makeCompile(id, { state: 'succeeded' });

function dock(): DockviewApi {
  const api = getDockApi();
  if (!api) throw new Error('not ready');
  return api;
}
const ids = () =>
  dock()
    .panels.map((p) => p.id)
    .sort();
const groupOf = (id: string) => dock().getPanel(id)!.group;
const savedLayout = () => localStorage.getItem(LAYOUT_STORAGE_KEY);
const terminal = (id: string): TerminalInfo => ({ id, title: 'bash', kind: 'shell', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-12-29T12:00:00Z' });

function project(patch: { compiles?: CompileRecord[]; terminals?: TerminalInfo[] } = {}) {
  useStore.setState({
    ready: true,
    hlg: makeHlg(),
    graphs: { main: graphState('main', appGraph), synth: graphState('synth', appGraph) },
    server: makeServerState({ project: makeProject({ root: ROOT, terminal: { available: true } }), compiles: patch.compiles ?? [], terminals: patch.terminals ?? [] }),
  });
}

function setWidth(width: number) {
  window.innerWidth = width;
  getDockApi()?.layout(width, 800);
  window.dispatchEvent(new Event('resize'));
}

async function open(view: 'simple' | 'full', chosen: Part[] = []) {
  useView.setState({ view, chosen, shown: chosen });
  offView = installView();
  const r = render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Workbench />
    </ThemeProvider>,
  );
  await waitFor(() => expect(getDockApi()).not.toBeNull());
  await act(async () => dock().layout(window.innerWidth, 800));
  return r;
}
const setView = (view: 'simple' | 'full') => act(async () => useView.getState().setView(view));
const setPart = (part: Part, on: boolean) => act(async () => useView.getState().setPart(part, on));

beforeEach(() => {
  localStorage.clear();
  resetWorkbenchForTests();
  resetPhoneShellForTests();
  resetTerminalsForTests();
  resetUiForTests();
  useStore.setState(initial, true);
  window.innerWidth = 1440;
  resetViewForTests();
  confirm.mockClear();
  setTerminalDepsForTests({ confirm });
});
afterEach(() => {
  offView();
  offView = () => {};
  setAutoCollapse(false);
  vi.useRealTimers();
  window.innerWidth = startWidth;
  resetViewForTests();
});

describe('full and simple', () => {
  it('simple holds the conversation alone, without a tab strip; full brings the saved layout back as it was', async () => {
    project();
    await open('full');
    await act(async () => {
      dock().getPanel('history')!.api.close();
      workbench.openGraph('synth');
    });
    const before = JSON.stringify(dock().toJSON());
    await setView('simple');
    expect(ids()).toEqual(['agent']);
    expect(groupOf('agent').header.hidden).toBe(true);
    expect(savedLayout()).toBe(before);
    await setView('full');
    expect(dock().toJSON()).toEqual(JSON.parse(before));
    expect(groupOf('agent').header.hidden).toBe(false);
    expect(useStore.getState().activeGraph).toBe('synth');
  });

  it('a layout change made right before the switch is saved', async () => {
    project();
    await open('full');
    await act(async () => {
      dock().getPanel('history')!.api.close();
      useView.getState().setView('simple');
    });
    expect(savedLayout()).not.toBeNull();
    expect(savedLayout()).not.toContain('history');
  });

  it('never writes the layout outside the full editor', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    project({ compiles: [built()] });
    const r = await open('simple', ['preview']);
    await setPart('graph', true);
    await act(async () => void workbench.openDocs());
    await act(async () => vi.advanceTimersByTimeAsync(LAYOUT_SAVE_DELAY_MS * 2));
    window.dispatchEvent(new Event('pagehide'));
    r.unmount();
    expect(savedLayout()).toBeNull();
  });

  it('a page that starts simple gets the default layout, once, when it goes to the full editor', async () => {
    project();
    await open('simple');
    await setView('full');
    expect(ids()).toEqual([...PANEL_IDS].sort());
  });

  it('an editor opened in the simple view is open in the full editor too, and active', async () => {
    project();
    await open('simple');
    await act(async () => workbench.openGraph('synth'));
    await setView('full');
    expect(dock().activePanel?.id).toBe('graph:synth');
  });

  it('Reset layout rebuilds the simple view and leaves the saved full layout alone', async () => {
    project();
    await open('full');
    await act(async () => dock().getPanel('history')!.api.close());
    await setView('simple');
    const saved = savedLayout();
    await act(async () => workbench.showPanel('problems'));
    expect(ids()).toEqual(['agent', 'problems']);
    await act(async () => workbench.resetLayout());
    expect(ids()).toEqual(['agent']);
    expect(savedLayout()).toBe(saved);
  });

  it('remembers the view and the parts for the project root', async () => {
    project({ compiles: [built()] });
    await open('full');
    await setView('simple');
    await setPart('preview', true);
    expect(loadViews().projects[ROOT]).toMatchObject({ view: 'simple', shown: ['preview'] });
    await setView('full');
    expect(loadViews().projects[ROOT]).toMatchObject({ view: 'full', shown: ['preview'] });
    expect(Object.keys(localStorage)).toContain(VIEW_KEY);
  });

  it('a collapsed bottom panel is saved at its expanded height when the view changes', async () => {
    project();
    await open('full');
    await act(async () => setAutoCollapse(true));
    await setView('simple');
    await setView('full');
    await act(async () => setAutoCollapse(false));
    await waitFor(() => expect(groupOf('problems').api.height).toBeGreaterThan(200));
  });
});

describe('the parts of the simple view', () => {
  it('the graph brings the Inspector; the Preview goes under it and keeps its frame', async () => {
    project({ compiles: [built()] });
    await open('simple', ['preview']);
    expect(ids()).toEqual(['agent', 'preview']);
    const preview = dock().getPanel('preview')!;
    const frame = await waitFor(() => {
      const el = document.querySelector('[data-panel="preview"] iframe');
      expect(el).not.toBeNull();
      return el;
    });
    await setPart('graph', true);
    expect(ids()).toEqual(['agent', 'graph:main', 'inspector', 'preview']);
    expect(dock().getPanel('preview')).toBe(preview);
    expect(document.querySelector('[data-panel="preview"] iframe')).toBe(frame);
    const x = (id: string) => groupOf(id).api.width;
    expect([x('agent'), x('preview'), x('inspector')]).toEqual([360, 432, 432]);
    await setPart('graph', false);
    expect(ids()).toEqual(['agent', 'preview']);
    expect(document.querySelector('[data-panel="preview"] iframe')).toBe(frame);
    expect(groupOf('agent').api.width).toBe(461);
  });

  it('Graph shows the graph that was open before it was hidden', async () => {
    project();
    await open('simple');
    await act(async () => workbench.openGraph('synth'));
    expect(useView.getState().shown).toEqual(['graph']);
    await setPart('graph', false);
    expect(ids()).toEqual(['agent']);
    await setPart('graph', true);
    expect(ids()).toEqual(['agent', 'graph:synth', 'inspector']);
  });

  it('turning the Preview on does not bring back a graph tab or Inspector the user closed', async () => {
    project({ compiles: [built()] });
    await open('simple', ['graph']);
    await act(async () => dock().getPanel('inspector')!.api.close());
    await act(async () => dock().getPanel('graph:main')!.api.close());
    expect(document.querySelector('[data-testid="main-area-placeholder"]')).not.toBeNull();
    await setPart('preview', true);
    expect(ids()).toEqual(['agent', 'preview']);
    await setPart('graph', false);
    expect(dock().groups).toHaveLength(2);
  });

  it('docs open beside the conversation and give their room back', async () => {
    project();
    await open('simple');
    await act(async () => workbench.openDocs());
    expect(dock().groups).toHaveLength(2);
    expect(groupOf('docs:index').header.hidden).toBe(false);
    await act(async () => dock().getPanel('docs:index')!.api.close());
    expect(dock().groups).toHaveLength(1);
  });

  it('closing the Preview by its tab turns the part off; showPanel turns it on', async () => {
    project({ compiles: [built()] });
    await open('simple', ['preview']);
    await act(async () => dock().getPanel('preview')!.api.close());
    expect(useView.getState().shown).toEqual([]);
    await act(async () => workbench.showPanel('preview'));
    expect(useView.getState().shown).toEqual(['preview']);
  });

  it('the Preview goes with the only build and comes back with the next', async () => {
    project({ compiles: [built()] });
    await open('simple', ['preview']);
    await act(async () => project());
    expect(ids()).toEqual(['agent']);
    await act(async () => project({ compiles: [built('2')] }));
    expect(ids()).toEqual(['agent', 'preview']);
  });

  it('below 1100 px one part at a time, the newest; wider both are back', async () => {
    project({ compiles: [built()] });
    await open('simple', ['preview', 'graph']);
    await act(async () => setWidth(1024));
    expect(ids()).toEqual(['agent', 'graph:main', 'inspector']);
    await act(async () => setWidth(1440));
    expect(ids()).toEqual(['agent', 'graph:main', 'inspector', 'preview']);
    await act(async () => setWidth(1024));
    await setPart('preview', true);
    expect(ids()).toEqual(['agent', 'preview']);
    await act(async () => setWidth(1440));
    expect(ids()).toEqual(['agent', 'preview']);
  });

  it('below 640 px the part is above the conversation, without the Inspector; wider it is beside it again', async () => {
    project({ compiles: [built()] });
    window.innerWidth = 390;
    await open('simple', ['graph']);
    expect(ids()).toEqual(['agent', 'graph:main']);
    expect([groupOf('agent').api.width, groupOf('graph:main').api.width]).toEqual([390, 390]);
    await setPart('preview', true);
    expect(ids()).toEqual(['agent', 'preview']);
    await act(async () => setWidth(1440));
    expect(groupOf('agent').api.width).toBe(461);
    await setPart('graph', true);
    expect(ids()).toEqual(['agent', 'graph:main', 'inspector', 'preview']);
  });

  it('the first build this page saw shows the Preview, the next one does not bring a hidden one back', async () => {
    project({ compiles: [makeCompile('1', { state: 'running' })] });
    await open('simple');
    const focused = document.createElement('textarea');
    document.body.append(focused);
    focused.focus();
    await act(async () => project({ compiles: [built()] }));
    expect(ids()).toEqual(['agent', 'preview']);
    expect(document.activeElement).toBe(focused);
    focused.remove();
    await setPart('preview', false);
    await act(async () => project({ compiles: [built(), makeCompile('2', { state: 'running' })] }));
    await act(async () => project({ compiles: [built(), built('2')] }));
    expect(ids()).toEqual(['agent']);
  });
});

describe('the first build while only one part fits', () => {
  it('leaves the graph on screen and marks the Preview button; showing the Preview takes the mark away', async () => {
    window.innerWidth = 1024;
    project({ compiles: [makeCompile('1', { state: 'running' })] });
    await open('simple', ['graph']);
    await act(async () => project({ compiles: [built()] }));
    expect(ids()).toEqual(['agent', 'graph:main', 'inspector']);
    expect(useView.getState().newBuild).toBe(true);
    await setPart('preview', true);
    expect(ids()).toEqual(['agent', 'preview']);
    expect(useView.getState().newBuild).toBe(false);
  });

  it('shows the Preview when the conversation is alone', async () => {
    window.innerWidth = 1024;
    project({ compiles: [makeCompile('1', { state: 'running' })] });
    await open('simple');
    await act(async () => project({ compiles: [built()] }));
    expect(ids()).toEqual(['agent', 'preview']);
    expect(useView.getState().newBuild).toBe(false);
  });
});

describe('terminals', () => {
  const tabs = () => ids().filter((id) => id.startsWith('terminal'));

  it('are detached in the simple view without a question, and are back in the full editor', async () => {
    project({ terminals: [terminal('t1'), terminal('t2')] });
    await open('full');
    expect(tabs()).toEqual(['terminal:t1', 'terminal:t2']);
    await setView('simple');
    await act(async () => project({ terminals: [terminal('t1'), terminal('t2'), terminal('t3')] })); // a state, and one opened elsewhere
    expect(tabs()).toEqual([]);
    await setView('full');
    expect(tabs()).toEqual(['terminal:t1', 'terminal:t2', 'terminal:t3']);
    expect(confirm).not.toHaveBeenCalled();
    expect(useUi.getState().toasts).toEqual([]);
  });

  it('open below the conversation when shown, and detach again', async () => {
    project({ terminals: [terminal('t1')] });
    await open('simple');
    expect(tabs()).toEqual([]);
    await act(async () => void showTerminal('t1'));
    expect(tabs()).toEqual(['terminal:t1']);
    expect(groupOf('terminal:t1').api.height).toBe(320);
    await act(async () => detachTerminal('t1'));
    expect(tabs()).toEqual([]);
    await act(async () => toggleTerminal()); // Ctrl+`: the detached one, not a new one
    expect(tabs()).toEqual(['terminal:t1']);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('stay on screen when the window gets narrower than 640 px, and wider again', async () => {
    project({ compiles: [built()], terminals: [terminal('t1'), terminal('t2')] });
    window.innerWidth = 700;
    await open('simple', ['preview']);
    await act(async () => void showTerminal('t1'));
    for (const width of [600, 700]) {
      await act(async () => setWidth(width));
      expect(tabs()).toEqual(['terminal:t1']);
      expect(dock().activePanel?.id).toBe('terminal:t1');
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it('closing a tab by hand still asks', async () => {
    project({ terminals: [terminal('t1')] });
    await open('simple');
    await act(async () => void showTerminal('t1'));
    await act(async () => dock().getPanel('terminal:t1')!.api.close());
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('forgets a detached session that ended', async () => {
    project({ terminals: [terminal('t1')] });
    await open('simple');
    await act(async () => project());
    expect(showTerminal('t1')).toBe(false);
  });
});

describe('phone', () => {
  it('is one group without a strip, whatever opens', async () => {
    project({ compiles: [built()], terminals: [terminal('t1')] });
    await open('full');
    await act(async () => useView.setState({ form: 'phone' }));
    expect(ids()).toEqual(['agent']);
    await act(async () => {
      for (const id of PANEL_IDS) workbench.showPanel(id);
      workbench.openGraph('synth');
      workbench.openDocs();
      showTerminal('t1');
    });
    expect(dock().groups).toHaveLength(1);
    expect(dock().groups[0].header.hidden).toBe(true);
    // the Inspector and the Library are sheets there, over a graph
    expect(ids()).toEqual([...PANEL_IDS.filter((id) => id !== 'inspector' && id !== 'library'), 'docs:index', 'graph:main', 'graph:synth', 'terminal:t1'].sort());
    expect(useView.getState().sheet).toBe('inspector'); // the last of the two shown
  });

  it('says which panel is on screen, and forgets it with the form', async () => {
    project({ compiles: [built()] });
    await open('full');
    await act(async () => useView.getState().choosePhoneLayout('always'));
    const panel = () => usePhoneShell.getState().panel;
    expect(panel()).toBe('agent');
    await act(async () => workbench.openGraph('synth'));
    expect(panel()).toBe('graph:synth');
    await act(async () => showScreen('more'));
    expect(panel()).toBe('more');
    await act(async () => showScreen('graph')); // the one that was open
    expect(panel()).toBe('graph:synth');
    await act(async () => workbench.showPanel('library')); // no second graph for the sheet
    expect(ids()).toEqual(['agent', 'graph:synth', 'more']);
    await act(async () => useView.getState().choosePhoneLayout('auto'));
    expect(panel()).toBe('agent');
    expect(dock().getPanel('more')).toBeUndefined();
  });

  it('no build takes the screen: it marks the Preview until that is shown', async () => {
    project();
    await open('simple');
    await act(async () => useView.getState().choosePhoneLayout('always'));
    const build = async (id: string) => {
      const { server } = useStore.getState();
      await act(async () => useStore.setState({ server: { ...server!, compiles: [makeCompile(id, { state: 'running' })] } }));
      await act(async () => useStore.setState({ server: { ...server!, compiles: [built(id)] } }));
    };
    await build('1');
    expect(usePhoneShell.getState().panel).toBe('agent');
    expect(useView.getState().newBuild).toBe(true);
    await act(async () => showScreen('preview'));
    expect(useView.getState().newBuild).toBe(false);
    await build('2');
    expect(useView.getState().newBuild).toBe(false);
  });
});

describe('a resized window changes the form while somebody types', () => {
  const box = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message to the agent"]')!;

  it('the message box keeps the text, the keyboard and the caret, both ways', async () => {
    await open('full');
    await waitFor(() => expect(box()).not.toBeNull());
    for (const choice of ['always', 'never'] as const) {
      const before = box();
      await act(async () => {
        before.focus();
        if (choice === 'always') fireEvent.change(before, { target: { value: 'a synth' } });
        before.setSelectionRange(3, 3);
      });
      await act(async () => useView.getState().choosePhoneLayout(choice));
      await waitFor(() => expect(box()).toHaveFocus());
      expect(box()).not.toBe(before);
      expect(box()).toHaveValue('a synth');
      expect(box().selectionStart).toBe(3);
    }
  });

  it('takes nothing from what the user went to meanwhile', async () => {
    await open('full');
    await waitFor(() => expect(box()).not.toBeNull());
    const other = document.body.appendChild(document.createElement('button'));
    try {
      await act(async () => box().focus());
      await act(async () => {
        useView.getState().choosePhoneLayout('always');
        other.focus();
      });
      await act(async () => new Promise((r) => setTimeout(r, 80)));
      expect(other).toHaveFocus();
    } finally {
      other.remove();
    }
  });
});
