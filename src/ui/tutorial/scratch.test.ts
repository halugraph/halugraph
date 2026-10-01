import { createNode } from '../../shared';
import { useStore } from '../state/store';
import { resetUiForTests } from '../state/ui';
import { resetWorkbenchForTests } from '../state/workbench';
import { makeGraph, makeNode } from '../test/fixtures';
import { TUTORIAL_GRAPH, outputNodeId } from './checks';
import { deleteTutorialGraph, discardUntouchedTutorialGraph, ensureTutorialGraph, hasOtherUnsavedChanges } from './scratch';
import { BUTTON_DEF, MAIN_DOC, OUTPUT_DEF, graphState, loadProject } from './testing';

const initial = useStore.getState();

beforeEach(() => {
  useStore.setState(initial, true);
  resetUiForTests();
  resetWorkbenchForTests();
});

const doc = () => useStore.getState().graphs[TUTORIAL_GRAPH];

describe('ensureTutorialGraph', () => {
  it('does nothing before the project is loaded', () => {
    expect(ensureTutorialGraph(useStore, TUTORIAL_GRAPH)).toBe(false);
    expect(doc()).toBeUndefined();
  });

  it('creates an unsaved graph with an App node', () => {
    loadProject();
    expect(ensureTutorialGraph(useStore, TUTORIAL_GRAPH)).toBe(true);
    expect(doc()).toMatchObject({ onDisk: false, dirty: true });
    expect(outputNodeId(doc().doc)).toBe('app');
    expect(doc().doc.nodes[0].inputs.map((p) => p.name)).toEqual(['content', 'title', 'style']);
  });

  it('keeps an existing graph (idempotent) and only adds a missing App node', () => {
    loadProject();
    ensureTutorialGraph(useStore, TUTORIAL_GRAPH);
    const first = doc().doc;
    ensureTutorialGraph(useStore, TUTORIAL_GRAPH);
    expect(doc().doc).toBe(first);
    loadProject({ graphs: { main: graphState('main', MAIN_DOC), tutorial: graphState('tutorial', makeGraph([makeNode('b', 'ui/button')])) } });
    ensureTutorialGraph(useStore, TUTORIAL_GRAPH);
    expect(doc().doc.nodes.map((n) => n.type)).toEqual(['ui/button', 'output']);
  });

  it('refuses invalid names', () => {
    loadProject();
    expect(ensureTutorialGraph(useStore, '../evil')).toBe(false);
  });
});

describe('hasOtherUnsavedChanges', () => {
  it('ignores the scratch graph itself but sees everything else', () => {
    loadProject();
    ensureTutorialGraph(useStore, TUTORIAL_GRAPH);
    const s = () => useStore.getState();
    expect(hasOtherUnsavedChanges(s(), TUTORIAL_GRAPH)).toBe(false);
    s().updateGraph('main', (g) => ({ ...g, description: 'x' }));
    expect(hasOtherUnsavedChanges(s(), TUTORIAL_GRAPH)).toBe(true);
    s().undo('main');
    expect(hasOtherUnsavedChanges(s(), TUTORIAL_GRAPH)).toBe(false);
    s().setHlg({ description: 'changed' });
    expect(hasOtherUnsavedChanges(s(), TUTORIAL_GRAPH)).toBe(true);
  });

  it('counts pending deletes of other docs and dirty node types', () => {
    loadProject();
    useStore.getState().deleteGraph('main');
    expect(hasOtherUnsavedChanges(useStore.getState(), TUTORIAL_GRAPH)).toBe(true);
    loadProject({ pendingDeletes: { graphs: [], nodes: [] } });
    useStore.getState().updateNodeType('ui/button', (d) => ({ ...d, description: 'changed' }));
    expect(hasOtherUnsavedChanges(useStore.getState(), TUTORIAL_GRAPH)).toBe(true);
  });
});

describe('deleteTutorialGraph', () => {
  it('none when there is no scratch graph', async () => {
    loadProject();
    expect(await deleteTutorialGraph(useStore, TUTORIAL_GRAPH)).toBe('none');
  });

  it('removed: never saved → just gone, nothing to save', async () => {
    loadProject();
    ensureTutorialGraph(useStore, TUTORIAL_GRAPH);
    expect(await deleteTutorialGraph(useStore, TUTORIAL_GRAPH)).toBe('removed');
    expect(doc()).toBeUndefined();
    expect(useStore.getState().isDirty()).toBe(false);
  });

  it('saved: on disk and nothing else unsaved → committed right away', async () => {
    const save = vi.fn(async () => ({ commit: 'abc', message: 'm', written: [], deleted: [] }));
    loadProject({ graphs: { main: graphState('main', MAIN_DOC), tutorial: graphState('tutorial', makeGraph()) }, save });
    expect(await deleteTutorialGraph(useStore, TUTORIAL_GRAPH)).toBe('saved');
    expect(save).toHaveBeenCalledWith('Remove the tutorial graph');
  });

  it('pending: other unsaved work is not committed behind the user’s back', async () => {
    const save = vi.fn();
    loadProject({ graphs: { main: graphState('main', MAIN_DOC), tutorial: graphState('tutorial', makeGraph()) }, save });
    useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'mine' }));
    expect(await deleteTutorialGraph(useStore, TUTORIAL_GRAPH)).toBe('pending');
    expect(save).not.toHaveBeenCalled();
    expect(useStore.getState().pendingDeletes.graphs).toEqual([TUTORIAL_GRAPH]);
  });

  it('propagates a failing save', async () => {
    const save = vi.fn(async () => {
      throw new Error('server gone');
    });
    loadProject({ graphs: { main: graphState('main', MAIN_DOC), tutorial: graphState('tutorial', makeGraph()) }, save });
    await expect(deleteTutorialGraph(useStore, TUTORIAL_GRAPH)).rejects.toThrow('server gone');
  });
});

describe('discardUntouchedTutorialGraph', () => {
  it('removes an unsaved graph with only App nodes', () => {
    loadProject();
    ensureTutorialGraph(useStore, TUTORIAL_GRAPH);
    expect(discardUntouchedTutorialGraph(useStore, TUTORIAL_GRAPH)).toBe(true);
    expect(doc()).toBeUndefined();
    expect(discardUntouchedTutorialGraph(useStore, TUTORIAL_GRAPH)).toBe(false);
  });

  it('keeps it once something was patched or it was saved', () => {
    loadProject();
    ensureTutorialGraph(useStore, TUTORIAL_GRAPH);
    useStore.getState().updateGraph(TUTORIAL_GRAPH, (g) => ({ ...g, nodes: [...g.nodes, createNode('ui/button', BUTTON_DEF, { id: 'b' })] }));
    expect(discardUntouchedTutorialGraph(useStore, TUTORIAL_GRAPH)).toBe(false);
    loadProject({ graphs: { tutorial: graphState('tutorial', makeGraph([createNode('output', OUTPUT_DEF, { id: 'app' })])) } });
    expect(discardUntouchedTutorialGraph(useStore, TUTORIAL_GRAPH)).toBe(false);
  });
});
