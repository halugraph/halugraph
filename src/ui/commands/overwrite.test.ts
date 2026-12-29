/** The questions before a save: which conflicts Cancel brings up again, and text of a Source view that does not fit. */
import type { DockviewApi } from 'dockview-react';
import { serializeGraphYaml } from '../../shared/yaml';
import { resetSourceDraftsForTests, setDraft, useSourceDrafts } from '../editors/graph/sourceDrafts';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { attachDockApi, resetWorkbenchForTests } from '../state/workbench';
import { makeGraph, makeNode } from '../test/fixtures';
import { sendToAgent } from './builtin';
import { confirmOverwrite } from './overwrite';

const initial = useStore.getState();
const base = makeGraph([makeNode('a')], 'start');
const graph = () => useStore.getState().graphs.main;

async function answer(action: string, title: string) {
  await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe(title));
  useUi.getState().resolveLocalDialog(useUi.getState().localDialogs[0].id, { action });
}
const TEXT_TITLE = 'Use the text of the Source view?';

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  resetSourceDraftsForTests();
  useStore.setState(initial, true);
  useStore.setState({
    graphs: { main: { name: 'main', doc: base, base, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null } },
  });
});

describe('Cancel on "Overwrite changes on disk?"', () => {
  const conflict = () => useStore.setState({ graphs: { main: { ...graph(), dirty: true, conflict: true } } });
  const cancel = async () => {
    const p = confirmOverwrite();
    await answer('Cancel', 'Overwrite changes on disk?');
    expect(await p).toBe(false);
  };

  it('brings the notification back, and it stays, when no editor shows the graph; once only', async () => {
    conflict();
    await cancel();
    await cancel();
    const [toast, ...more] = useUi.getState().toasts;
    expect(more).toEqual([]);
    expect(toast).toMatchObject({ title: 'External change', persist: true });
    expect(toast.actions!.map((a) => a.label)).toEqual(['Reload', 'Keep mine']);
    toast.actions![1].run();
    expect(useUi.getState().toasts).toEqual([]);
  });

  it('nothing for a graph on screen: its editor has the banner; a tab behind another one does not count', async () => {
    conflict();
    const panel = { api: { isVisible: true } };
    attachDockApi({ getPanel: (id: string) => (id === 'graph:main' ? panel : undefined), panels: [] } as unknown as DockviewApi);
    await cancel();
    expect(useUi.getState().toasts).toEqual([]);
    panel.api.isVisible = false;
    await cancel();
    expect(useUi.getState().toasts).toHaveLength(1);
  });
});

describe('text of a Source view that does not fit', () => {
  beforeEach(() => {
    const text = serializeGraphYaml(base);
    setDraft('main', { text: text.replace('start', 'typed'), base: text, clash: false });
    const theirs = { ...base, description: 'theirs' };
    useStore.setState({ graphs: { main: { ...graph(), doc: theirs, base: theirs } } });
  });

  it('is asked about although nothing else is unsaved; Cancel stops a message to the agent', async () => {
    const send = vi.fn(async () => {});
    useStore.setState({ sendAgentMessage: send });
    const p = sendToAgent('hello');
    await answer('Cancel', TEXT_TITLE);
    expect(await p).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(useSourceDrafts.getState().drafts.has('main')).toBe(true);
  });

  it('Leave it out goes on and keeps the text; Use my text replaces the graph', async () => {
    let p = confirmOverwrite();
    await answer('Leave it out', TEXT_TITLE);
    expect(await p).toBe(true);
    expect(graph().doc.description).toBe('theirs');
    expect(useSourceDrafts.getState().drafts.has('main')).toBe(true);
    p = confirmOverwrite();
    await answer('Use my text', TEXT_TITLE);
    expect(await p).toBe(true);
    expect(graph()).toMatchObject({ doc: { description: 'typed' }, dirty: true });
    expect(useSourceDrafts.getState().drafts.size).toBe(0);
  });

  it('the graph changed once more while the question was open: asked again', async () => {
    const p = confirmOverwrite();
    await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
    useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'newer' }));
    await answer('Use my text', TEXT_TITLE);
    await answer('Cancel', TEXT_TITLE);
    expect(await p).toBe(false);
    expect(graph().doc.description).toBe('newer');
  });
});
