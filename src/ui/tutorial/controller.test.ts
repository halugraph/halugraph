import { addNode, connect, createNode } from '../../shared';
import type { GraphDoc } from '../../shared/types';
import { __resetCommandsForTests, getCommand, registerCommand, runCommand } from '../commands/registry';
import { findCommandForEvent } from '../commands/keybindings';
import { emitUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { VIEW_KEY, loadViews, resetViewForTests, saveView, useView } from '../state/view';
import { resetWorkbenchForTests, workbench } from '../state/workbench';
import { makeCompile, makeNode, makeServerState } from '../test/fixtures';
import { CHAT_STEPS } from './chatSteps';
import { LABEL_ACTION, SCRATCH_DESCRIPTION, TUTORIAL_GRAPH, hasNodeOfType, hasWire, labelHasAction, outputNodeId, tutorialGraphDoc } from './checks';
import {
  ADVANCE_DELAY_MS,
  STOP_COMMAND_ID,
  __resetTutorialForTests,
  bootTutorial,
  currentStep,
  dismissInvitation,
  doStepForMe,
  escapeDismisses,
  nextStep,
  previousStep,
  runStepAction,
  showStepTarget,
  skipStep,
  startChatTutorial,
  startTutorial,
  stopTutorial,
  useTutorial,
} from './controller';
import { PROGRESS_KEY } from './engine';
import { BUTTON_DEF, LABEL_DEF, MAIN_DOC, OUTPUT_DEF, graphState, loadProject } from './testing';
import { stepIndex } from './steps';

const initial = useStore.getState();

beforeEach(() => {
  vi.useRealTimers();
  useStore.setState(initial, true);
  resetUiForTests();
  resetWorkbenchForTests();
  resetViewForTests();
  __resetCommandsForTests();
  __resetTutorialForTests();
});

afterEach(() => {
  __resetTutorialForTests();
  vi.restoreAllMocks();
});

const tutorialDoc = (): GraphDoc | undefined => useStore.getState().graphs[TUTORIAL_GRAPH]?.doc;
const stepId = () => currentStep()?.id;
const stored = () => localStorage.getItem(PROGRESS_KEY);

function goTo(id: string) {
  const i = stepIndex(id);
  expect(i).toBeGreaterThanOrEqual(0);
  startTutorial(i);
  expect(stepId()).toBe(id);
}

function edit(fn: (g: GraphDoc) => GraphDoc) {
  useStore.getState().updateGraph(TUTORIAL_GRAPH, fn);
}

const button = () => createNode('ui/button', BUTTON_DEF, { id: 'button1' });
const label = () => createNode('ui/label', LABEL_DEF, { id: 'label1' });

describe('startTutorial', () => {
  it('creates and opens the scratch graph with an App node, and starts at step 1', () => {
    loadProject();
    const open = vi.spyOn(workbench, 'openGraph');
    startTutorial();
    expect(useTutorial.getState()).toMatchObject({ status: 'running', index: 0, graph: TUTORIAL_GRAPH, invite: false });
    expect(outputNodeId(tutorialDoc())).toBe('app');
    expect(open).toHaveBeenCalledWith(TUTORIAL_GRAPH);
    expect(stored()).toBe('welcome');
    expect(useTutorial.getState().focusRequest).toBe(1);
  });

  it('never touches the main graph', () => {
    loadProject();
    const before = useStore.getState().graphs.main;
    startTutorial();
    for (let i = 0; i < 12; i++) skipStep();
    expect(useStore.getState().graphs.main).toBe(before);
    expect(useStore.getState().graphs.main.dirty).toBe(false);
  });

  it('reuses an existing tutorial graph and gives it back an App node when it lost it', () => {
    loadProject({ graphs: { main: graphState('main', MAIN_DOC), tutorial: graphState('tutorial', { description: SCRATCH_DESCRIPTION, nodes: [button()] }) } });
    startTutorial();
    const doc = tutorialDoc()!;
    expect(doc.nodes.map((n) => n.id).sort()).toEqual(['app', 'button1']);
  });

  it('leaves a graph of the user called "tutorial" alone and patches in "tutorial-2" instead', () => {
    const mine: GraphDoc = { description: 'Workshop notes', nodes: [button()] };
    loadProject({ graphs: { main: graphState('main', MAIN_DOC), tutorial: graphState('tutorial', mine) } });
    const open = vi.spyOn(workbench, 'openGraph');
    startTutorial();
    expect(useTutorial.getState().graph).toBe('tutorial-2');
    expect(open).toHaveBeenCalledWith('tutorial-2');
    expect(open).not.toHaveBeenCalledWith('tutorial');
    expect(outputNodeId(useStore.getState().graphs['tutorial-2']?.doc)).toBe('app');
    // the button already in the user's graph does not count for the tour
    nextStep();
    nextStep();
    expect(stepId()).toBe('add-button');
    expect(useTutorial.getState().satisfied).toBe(false);
    doStepForMe();
    expect(hasNodeOfType(useStore.getState().graphs['tutorial-2']?.doc, 'ui/button')).toBe(true);
    expect(useStore.getState().graphs.tutorial.doc).toBe(mine);
    stopTutorial();
    expect(useStore.getState().graphs.tutorial.doc).toBe(mine);
  });

  it('resumes in "tutorial-2" after a reload when the user owns "tutorial"', () => {
    const mine: GraphDoc = { description: 'Workshop notes', nodes: [] };
    const scratch = tutorialGraphDoc(OUTPUT_DEF);
    localStorage.setItem(PROGRESS_KEY, 'add-label');
    loadProject({
      graphs: {
        main: graphState('main', MAIN_DOC),
        tutorial: graphState('tutorial', mine),
        'tutorial-2': graphState('tutorial-2', { ...scratch, nodes: [...scratch.nodes, button()] }),
      },
    });
    bootTutorial();
    expect(useTutorial.getState()).toMatchObject({ status: 'running', graph: 'tutorial-2' });
    expect(stepId()).toBe('add-label'); // the saved button in tutorial-2 counts: no rewind
    expect(useStore.getState().graphs.tutorial.doc).toBe(mine);
  });

  it('waits for the project to load', () => {
    const open = vi.spyOn(workbench, 'openGraph');
    startTutorial();
    expect(useTutorial.getState().status).toBe('idle');
    expect(open).not.toHaveBeenCalled();
    loadProject();
    expect(useTutorial.getState().status).toBe('running');
    expect(tutorialDoc()).toBeDefined();
  });

  it('a stop while waiting for the project cancels the start', () => {
    startTutorial();
    stopTutorial();
    loadProject();
    expect(useTutorial.getState().status).toBe('idle');
    expect(tutorialDoc()).toBeUndefined();
  });

  it('restarting while running goes back to step 1', () => {
    loadProject();
    goTo('save');
    startTutorial();
    expect(stepId()).toBe('welcome');
    expect(useTutorial.getState().completed).toEqual([]);
  });
});

describe('navigation and persistence', () => {
  it('next / back / skip move between steps and persist the current step id', () => {
    loadProject();
    startTutorial();
    nextStep();
    expect(stepId()).toBe('explorer');
    expect(stored()).toBe('explorer');
    nextStep();
    expect(stepId()).toBe('add-button');
    nextStep(); // blocked: requires a button
    expect(stepId()).toBe('add-button');
    skipStep();
    expect(stepId()).toBe('add-label');
    previousStep();
    expect(stepId()).toBe('add-button');
    expect(stored()).toBe('add-button');
  });

  it('entering a step runs its onEnter (shows its panel)', () => {
    loadProject();
    const show = vi.spyOn(workbench, 'showPanel');
    startTutorial();
    nextStep();
    expect(show).toHaveBeenCalledWith('explorer');
    goTo('agent');
    expect(show).toHaveBeenCalledWith('agent');
  });

  it('showStepTarget re-runs onEnter', () => {
    loadProject();
    goTo('agent');
    const show = vi.spyOn(workbench, 'showPanel');
    showStepTarget();
    expect(show).toHaveBeenCalledWith('agent');
  });

  it('showStepTarget recreates the scratch graph when it was deleted meanwhile', () => {
    loadProject();
    goTo('wire-click');
    useStore.getState().deleteGraph(TUTORIAL_GRAPH);
    const open = vi.spyOn(workbench, 'openGraph');
    showStepTarget();
    expect(outputNodeId(tutorialDoc())).toBe('app');
    expect(open).toHaveBeenCalledWith(TUTORIAL_GRAPH);
  });

  it('a throwing onEnter does not break the tutorial', () => {
    loadProject();
    vi.spyOn(workbench, 'showPanel').mockImplementation(() => {
      throw new Error('dock gone');
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    startTutorial();
    nextStep();
    expect(stepId()).toBe('explorer');
    expect(err).toHaveBeenCalled();
  });

  it('stop dismisses: idle, persisted, and store changes no longer drive it', () => {
    loadProject();
    goTo('add-button');
    stopTutorial();
    expect(useTutorial.getState().status).toBe('idle');
    expect(stored()).toBe('dismissed');
    edit((g) => addNode(g, button()));
    expect(useTutorial.getState().status).toBe('idle');
  });

  it('dismissing before patching anything leaves no trace (no unsaved scratch graph)', () => {
    loadProject();
    startTutorial();
    expect(useStore.getState().isDirty()).toBe(true);
    stopTutorial();
    expect(tutorialDoc()).toBeUndefined();
    expect(useStore.getState().isDirty()).toBe(false);
    expect(useStore.getState().pendingDeletes.graphs).toEqual([]);
  });

  it('dismissing keeps a scratch graph the user patched or saved', () => {
    loadProject();
    goTo('add-label');
    edit((g) => addNode(g, button()));
    stopTutorial();
    expect(tutorialDoc()).toBeDefined();
    loadProject({
      graphs: {
        main: graphState('main', MAIN_DOC),
        tutorial: graphState('tutorial', { description: SCRATCH_DESCRIPTION, nodes: [createNode('output', OUTPUT_DEF, { id: 'app' })] }),
      },
    });
    startTutorial();
    stopTutorial();
    expect(tutorialDoc()).toBeDefined(); // on disk: kept
  });

  it('stopTutorial when idle is a no-op', () => {
    loadProject();
    stopTutorial();
    expect(stored()).toBeNull();
  });

  it('the last step finishes as done', () => {
    loadProject();
    goTo('finish');
    nextStep();
    expect(useTutorial.getState().status).toBe('idle');
    expect(stored()).toBe('done');
  });
});

describe('requirements', () => {
  it('adding a button auto-advances after a short pause', () => {
    vi.useFakeTimers();
    loadProject();
    goTo('add-button');
    edit((g) => addNode(g, button()));
    expect(useTutorial.getState()).toMatchObject({ satisfied: true, pendingAdvance: true });
    expect(stepId()).toBe('add-button');
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('add-label');
  });

  it('removing the button during the pause cancels the advance', () => {
    vi.useFakeTimers();
    loadProject();
    goTo('add-button');
    edit((g) => addNode(g, button()));
    useStore.getState().undo(TUTORIAL_GRAPH);
    vi.advanceTimersByTime(ADVANCE_DELAY_MS * 2);
    expect(stepId()).toBe('add-button');
    expect(useTutorial.getState().satisfied).toBe(false);
  });

  it('writing the action: waits while the user is still typing, goes on once they leave the field', () => {
    vi.useFakeTimers();
    loadProject();
    goTo('label-action');
    edit((g) => addNode(g, label()));
    const field = document.createElement('textarea');
    document.body.appendChild(field);
    try {
      field.focus();
      edit((g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'label1' ? { ...n, action: 'S' } : n)) })); // first key
      expect(useTutorial.getState()).toMatchObject({ satisfied: true, pendingAdvance: true });
      vi.advanceTimersByTime(ADVANCE_DELAY_MS * 5);
      expect(stepId()).toBe('label-action'); // still typing: no jump to the next step
      field.blur();
      vi.advanceTimersByTime(ADVANCE_DELAY_MS);
      expect(stepId()).toBe('wire-app');
    } finally {
      field.remove();
    }
  });

  it('writing the action: Next works while the user is still in the field; clearing it cancels', () => {
    vi.useFakeTimers();
    loadProject();
    goTo('label-action');
    edit((g) => addNode(g, label()));
    const field = document.createElement('textarea');
    document.body.appendChild(field);
    try {
      field.focus();
      edit((g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'label1' ? { ...n, action: 'Count' } : n)) }));
      edit((g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'label1' ? { ...n, action: '' } : n)) }));
      field.blur();
      vi.advanceTimersByTime(ADVANCE_DELAY_MS * 3);
      expect(stepId()).toBe('label-action');
      expect(useTutorial.getState().satisfied).toBe(false);
      field.focus();
      edit((g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'label1' ? { ...n, action: 'Count' } : n)) }));
      nextStep();
      expect(stepId()).toBe('wire-app');
      vi.advanceTimersByTime(ADVANCE_DELAY_MS * 3);
      expect(stepId()).toBe('wire-app');
    } finally {
      field.remove();
    }
  });

  it('other steps are not held by a focused text field (Library search + Enter adds the button)', () => {
    vi.useFakeTimers();
    loadProject();
    goTo('add-button');
    const search = document.createElement('input');
    document.body.appendChild(search);
    try {
      search.focus();
      edit((g) => addNode(g, button()));
      vi.advanceTimersByTime(ADVANCE_DELAY_MS);
      expect(stepId()).toBe('add-label');
    } finally {
      search.remove();
    }
  });

  it('Next during the pause advances right away (the timer then does nothing)', () => {
    vi.useFakeTimers();
    loadProject();
    goTo('add-button');
    edit((g) => addNode(g, button()));
    nextStep();
    expect(stepId()).toBe('add-label');
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('add-label');
  });

  it('the whole patch: label, clicked→text, action, elements→content', () => {
    vi.useFakeTimers();
    loadProject();
    goTo('add-label');
    edit((g) => addNode(addNode(g, button()), label()));
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('wire-click');
    edit((g) => connect(g, { node: 'button1', index: 1 }, { node: 'label1', index: 0 }));
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('label-action');
    edit((g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'label1' ? { ...n, action: LABEL_ACTION } : n)) }));
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('wire-app');
    edit((g) => connect(g, { node: 'label1', index: 0 }, { node: 'app', index: 0 }));
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('wire-app'); // the button's element is still missing
    edit((g) => connect(g, { node: 'button1', index: 0 }, { node: 'app', index: 0 }));
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('rewire-tip');
  });

  it('save / compile steps advance on the UI events', () => {
    vi.useFakeTimers();
    loadProject();
    goTo('save');
    emitUiEvent('compileRequested', { id: 'c1', graph: 'main' });
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('save');
    emitUiEvent('saved', { commit: 'abc', message: 'Save' });
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('agent');
    goTo('compile');
    emitUiEvent('compileRequested', { id: 'c1', graph: 'main' });
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('watch');
  });

  it('the agent step goes on by itself when the agent connects, and Next works before', () => {
    vi.useFakeTimers();
    loadProject();
    goTo('agent');
    expect(useTutorial.getState().satisfied).toBe(false);
    useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: true, name: 'claude' } }) });
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('compile');
    previousStep();
    expect(useTutorial.getState().satisfied).toBe(true);
    nextStep();
    expect(stepId()).toBe('compile');
  });

  it('follows a rename of the tutorial graph', () => {
    vi.useFakeTimers();
    loadProject();
    goTo('add-button');
    expect(useStore.getState().renameGraph(TUTORIAL_GRAPH, 'my-counter')).toBe(true);
    expect(useTutorial.getState().graph).toBe('my-counter');
    useStore.getState().updateGraph('my-counter', (g) => addNode(g, button()));
    vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    expect(stepId()).toBe('add-label');
  });

  it('recreates the scratch graph when it was deleted meanwhile', () => {
    loadProject();
    goTo('explorer');
    useStore.getState().deleteGraph(TUTORIAL_GRAPH);
    nextStep();
    expect(outputNodeId(tutorialDoc())).toBe('app');
  });
});

describe('canvas steps show every node', () => {
  /** A graph editor (xyflow pane at 300..1000 × 100..600) with nodes at the given rects. */
  function canvasWith(nodes: Record<string, [number, number, number, number]>) {
    const editor = document.createElement('div');
    editor.setAttribute('data-tour', `graph:${TUTORIAL_GRAPH}`);
    const pane = document.createElement('div');
    pane.className = 'react-flow';
    pane.getBoundingClientRect = () => new DOMRect(300, 100, 700, 500);
    editor.appendChild(pane);
    for (const [id, [x, y, w, h]] of Object.entries(nodes)) {
      const n = document.createElement('div');
      n.className = 'react-flow__node';
      n.setAttribute('data-id', id);
      n.getBoundingClientRect = () => new DOMRect(x, y, w, h);
      pane.appendChild(n);
    }
    document.body.appendChild(editor);
    return editor;
  }

  function setup(nodes: Record<string, [number, number, number, number]>) {
    const editor = canvasWith(nodes);
    const fit = vi.fn();
    registerCommand({ id: 'graph.fitView', title: 'Fit view', category: 'Graph', run: fit });
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    return { fit, done: () => editor.remove() };
  }

  it('fits the view when a node to wire is cut off by the edge of the canvas', () => {
    const { fit, done } = setup({ app: [500, 200, 200, 120], label1: [900, 520, 200, 100] });
    try {
      loadProject();
      goTo('wire-click');
      expect(fit).toHaveBeenCalledTimes(1);
      expect(useStore.getState().activeGraph).toBe(TUTORIAL_GRAPH);
    } finally {
      done();
    }
  });

  it('leaves the view alone when every node is in sight (the user may have arranged it)', () => {
    const { fit, done } = setup({ app: [500, 200, 200, 120], label1: [700, 400, 200, 100] });
    try {
      loadProject();
      for (const id of ['wire-click', 'label-action', 'wire-app']) goTo(id);
      expect(fit).not.toHaveBeenCalled();
    } finally {
      done();
    }
  });

  it('does so on every step that points at nodes on the canvas', () => {
    const { fit, done } = setup({ app: [100, 200, 200, 120] });
    try {
      loadProject();
      for (const id of ['wire-click', 'label-action', 'wire-app']) goTo(id);
      expect(fit).toHaveBeenCalledTimes(3);
      goTo('rewire-tip');
      goTo('add-label');
      expect(fit).toHaveBeenCalledTimes(3);
    } finally {
      done();
    }
  });
});

describe('Do it for me', () => {
  it('performs each graph step', () => {
    vi.useFakeTimers();
    loadProject();
    goTo('add-button');
    for (const id of ['add-button', 'add-label', 'wire-click', 'label-action', 'wire-app']) {
      expect(stepId()).toBe(id);
      doStepForMe();
      vi.advanceTimersByTime(ADVANCE_DELAY_MS);
    }
    expect(stepId()).toBe('rewire-tip');
    const doc = tutorialDoc();
    expect(hasNodeOfType(doc, 'ui/button') && hasNodeOfType(doc, 'ui/label')).toBe(true);
    expect(hasWire(doc, { type: 'ui/button', port: 'clicked' }, { type: 'ui/label', port: 'text' })).toBe(true);
    expect(labelHasAction(doc)).toBe(true);
    expect(useStore.getState().selection).toMatchObject({ graph: TUTORIAL_GRAPH, nodes: ['label1'] });
    expect(useStore.getState().graphs.main.doc).toBe(MAIN_DOC);
  });

  it('is a no-op for steps without it', () => {
    loadProject();
    startTutorial();
    doStepForMe();
    expect(stepId()).toBe('welcome');
  });
});

describe('step actions', () => {
  it('Keep finishes as done and keeps the graph', async () => {
    loadProject();
    goTo('finish');
    const keep = currentStep()!.actions!.find((a) => a.id === 'keep-graph')!;
    await runStepAction(keep);
    expect(useTutorial.getState().status).toBe('idle');
    expect(stored()).toBe('done');
    expect(tutorialDoc()).toBeDefined();
  });

  it('Delete removes an unsaved scratch graph without saving', async () => {
    loadProject();
    const save = vi.fn();
    useStore.setState({ save });
    goTo('finish');
    await runStepAction(currentStep()!.actions!.find((a) => a.id === 'delete-graph')!);
    expect(tutorialDoc()).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
    expect(useStore.getState().isDirty()).toBe(false);
    expect(stored()).toBe('done');
  });

  it('Delete of a saved scratch graph commits the delete when nothing else is unsaved', async () => {
    loadProject();
    goTo('finish');
    // pretend it was saved in step 9
    useStore.setState((s) => ({
      graphs: { ...s.graphs, tutorial: { ...s.graphs.tutorial, onDisk: true, dirty: false, base: s.graphs.tutorial.doc } },
    }));
    const save = vi.fn(async () => ({ commit: 'abc', message: 'Remove the tutorial graph', written: [], deleted: ['graphs/tutorial.yml'] }));
    useStore.setState({ save });
    await runStepAction(currentStep()!.actions!.find((a) => a.id === 'delete-graph')!);
    expect(save).toHaveBeenCalledWith('Remove the tutorial graph');
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/deleted/);
  });

  it('Delete leaves the delete pending when the user has other unsaved work', async () => {
    loadProject();
    goTo('finish');
    useStore.setState((s) => ({
      graphs: { ...s.graphs, tutorial: { ...s.graphs.tutorial, onDisk: true, dirty: false, base: s.graphs.tutorial.doc } },
    }));
    useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'edited' }));
    const save = vi.fn();
    useStore.setState({ save });
    const action = currentStep()!.actions!.find((a) => a.id === 'delete-graph')!;
    await runStepAction(action);
    expect(save).not.toHaveBeenCalled();
    expect(useStore.getState().pendingDeletes.graphs).toEqual([TUTORIAL_GRAPH]);
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/next save/);
  });

  it('a failing action is reported as a toast', async () => {
    loadProject();
    goTo('agent');
    await runStepAction({ id: 'x', label: 'Explode', run: () => Promise.reject(new Error('boom')) });
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error' });
    expect(useUi.getState().toasts.at(-1)?.message).toContain('boom');
    expect(stepId()).toBe('agent');
  });

  it('Keep / Delete are hidden when the scratch graph is gone', () => {
    loadProject();
    goTo('finish');
    useStore.getState().deleteGraph(TUTORIAL_GRAPH);
    const s = useStore.getState();
    for (const a of currentStep()!.actions!.filter((x) => x.finish)) expect(a.visible?.(s, { graph: TUTORIAL_GRAPH })).toBe(false);
  });
});

describe('bootTutorial', () => {
  it('invites first-time visitors once the project has loaded', () => {
    const off = bootTutorial();
    expect(useTutorial.getState().invite).toBe(false);
    loadProject();
    expect(useTutorial.getState().invite).toBe(true);
    off();
  });

  it('does not invite when done or dismissed', () => {
    for (const v of ['done', 'dismissed']) {
      __resetTutorialForTests();
      localStorage.setItem(PROGRESS_KEY, v);
      loadProject();
      const off = bootTutorial();
      expect(useTutorial.getState()).toMatchObject({ invite: false, status: 'idle' });
      off();
    }
  });

  it('resumes the stored step after a reload (without stealing focus)', () => {
    localStorage.setItem(PROGRESS_KEY, 'explorer');
    loadProject();
    const off = bootTutorial();
    expect(stepId()).toBe('explorer');
    expect(useTutorial.getState().focusRequest).toBe(0);
    expect(tutorialDoc()).toBeDefined();
    off();
  });

  it('rewinds to the first graph step whose result was lost with the unsaved graph', () => {
    localStorage.setItem(PROGRESS_KEY, 'save');
    loadProject();
    const off = bootTutorial();
    expect(stepId()).toBe('add-button');
    off();
  });

  it('resumes exactly when the saved graph still has everything', () => {
    let doc: GraphDoc = { description: SCRATCH_DESCRIPTION, nodes: [button(), label(), createNode('output', OUTPUT_DEF, { id: 'app' })] };
    doc = connect(doc, { node: 'button1', index: 1 }, { node: 'label1', index: 0 });
    doc = connect(doc, { node: 'button1', index: 0 }, { node: 'app', index: 0 });
    doc = connect(doc, { node: 'label1', index: 0 }, { node: 'app', index: 0 });
    doc = { ...doc, nodes: doc.nodes.map((n) => (n.id === 'label1' ? { ...n, action: 'count' } : n)) };
    localStorage.setItem(PROGRESS_KEY, 'compile');
    loadProject({ graphs: { main: graphState('main', MAIN_DOC), tutorial: graphState('tutorial', doc) } });
    const off = bootTutorial();
    expect(stepId()).toBe('compile');
    off();
  });

  it('invites again for an unknown stored step', () => {
    localStorage.setItem(PROGRESS_KEY, 'step-from-the-future');
    loadProject();
    const off = bootTutorial();
    expect(useTutorial.getState()).toMatchObject({ invite: true, status: 'idle' });
    off();
  });

  it('checks only once per page (remounts do not re-invite or restart)', () => {
    loadProject();
    const off = bootTutorial();
    dismissInvitation();
    off();
    localStorage.clear();
    const off2 = bootTutorial();
    expect(useTutorial.getState().invite).toBe(false);
    off2();
  });

  it('dismissInvitation persists dismissed; starting hides the invitation', () => {
    loadProject();
    const off = bootTutorial();
    dismissInvitation();
    expect(stored()).toBe('dismissed');
    expect(useTutorial.getState().invite).toBe(false);
    __resetTutorialForTests();
    localStorage.clear();
    const off2 = bootTutorial();
    expect(useTutorial.getState().invite).toBe(true);
    startTutorial();
    expect(useTutorial.getState().invite).toBe(false);
    off();
    off2();
  });
});

describe('Esc', () => {
  const esc = () => new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true });

  it('registers a hidden Help command bound to Escape, enabled only while running', async () => {
    loadProject();
    const off = bootTutorial();
    const cmd = getCommand(STOP_COMMAND_ID)!;
    expect(cmd).toMatchObject({ keys: 'Escape', category: 'Help', hidden: true });
    expect(cmd.when!()).toBe(false);
    startTutorial();
    expect(cmd.when!()).toBe(true);
    expect(findCommandForEvent(esc(), { isMac: false, inTextInput: false })?.id).toBe(STOP_COMMAND_ID);
    await runCommand(STOP_COMMAND_ID);
    expect(useTutorial.getState().status).toBe('idle');
    expect(stored()).toBe('dismissed');
    off();
    expect(getCommand(STOP_COMMAND_ID)).toBeUndefined();
  });

  it('escapeDismisses: body, panels and the card yes; editors, dialogs, menus, text fields no', () => {
    document.body.innerHTML = `
      <div data-tutorial-card><button id="next">Next</button></div>
      <div data-tour="explorer"><button id="tree">item</button></div>
      <div data-tour="graph:tutorial"><div id="canvas" tabindex="0"></div></div>
      <div data-tour="node:ui/button"><div id="nodeeditor" tabindex="0"></div></div>
      <div role="dialog"><button id="dlg">OK</button></div>
      <ul role="menu"><li id="menuitem" tabindex="0">x</li></ul>
      <ul role="listbox"><li id="option" tabindex="0">x</li></ul>
      <input id="text" type="text" />
      <input id="check" type="checkbox" />
      <textarea id="area"></textarea>`;
    const el = (id: string) => document.getElementById(id);
    expect(escapeDismisses(null)).toBe(true);
    expect(escapeDismisses(document.body)).toBe(true);
    expect(escapeDismisses(el('next'))).toBe(true);
    expect(escapeDismisses(el('tree'))).toBe(true);
    expect(escapeDismisses(el('check'))).toBe(true);
    for (const id of ['canvas', 'nodeeditor', 'dlg', 'menuitem', 'option', 'text', 'area']) expect(escapeDismisses(el(id)), id).toBe(false);
    document.body.innerHTML = '';
  });
});

describe('(chat first) the guide in the chat', () => {
  const said = { id: 'u', level: 'info' as const, text: 'a metronome', source: 'user' as const, createdAt: '2026-12-29T12:00:00.000Z' };
  const success = makeCompile('1', { state: 'succeeded' });
  const root = () => useStore.getState().server!.project.root;
  const boot = (server: Parameters<typeof makeServerState>[0] = {}, view: 'simple' | 'full' = 'simple') => {
    useView.setState({ view });
    loadProject({ server: makeServerState(server) });
    return bootTutorial();
  };
  const running = () => (useTutorial.getState().status === 'running' ? `${useTutorial.getState().chapter}:${stepId()}` : null);

  it('starts by itself in a new project that opens in the chat; it makes no graph and leaves nothing to save', () => {
    const before = useStore.getState().graphs;
    const off = boot();
    expect(running()).toBe('chat:chat-say');
    expect(stored()).toBe('chat-say');
    expect(useTutorial.getState()).toMatchObject({ focusRequest: 0, invite: false, graph: 'main' });
    expect(Object.keys(useStore.getState().graphs)).toEqual(['main']);
    expect(useStore.getState().isDirty()).toBe(false);
    stopTutorial();
    expect(Object.keys(useStore.getState().graphs)).toEqual(['main']);
    expect(stored()).toBe('dismissed');
    expect(before).toEqual({});
    off();
  });

  it('waits until the view is decided', () => {
    useStore.setState({ ready: true });
    const off = bootTutorial();
    expect(useTutorial.getState().invite).toBe(false);
    loadProject();
    expect(useTutorial.getState().invite).toBe(true);
    off();
  });

  it('not for a user who had a tutorial before, nor in a project that has something', () => {
    for (const progress of ['done', 'dismissed']) {
      localStorage.setItem(PROGRESS_KEY, progress);
      boot()();
      expect(running(), progress).toBeNull();
      __resetTutorialForTests();
    }
    localStorage.clear();
    boot({ compiles: [success] })();
    expect(running()).toBeNull();
    expect(useTutorial.getState().invite).toBe(false);
  });

  it('follows what happens: message, agent, build', () => {
    const off = boot();
    const set = (patch: Parameters<typeof makeServerState>[0]) => useStore.setState({ server: makeServerState(patch) });
    set({ log: [said] });
    expect(stepId()).toBe('chat-connect');
    set({ log: [said], agent: { connected: true, waiting: false } });
    expect(stepId()).toBe('chat-talk');
    set({ log: [said], agent: { connected: true, waiting: false }, compiles: [success] });
    expect(stepId()).toBe('chat-result');
    expect(useView.getState().shown).toEqual(['preview']);
    off();
  });

  it('a reload resumes at the stored step and does not show again what the user hid', () => {
    localStorage.setItem(PROGRESS_KEY, 'chat-result');
    const off = boot({ compiles: [success] });
    expect(running()).toBe('chat:chat-result');
    expect(useView.getState().shown).toEqual([]);
    nextStep();
    expect(useView.getState().shown).toEqual([]); // openGraph waits for a workbench
    previousStep();
    expect(useView.getState().shown).toEqual(['preview']);
    off();
  });

  it('does not follow the user into another project that has its editor; in one with a remembered view it does', () => {
    localStorage.setItem(PROGRESS_KEY, 'chat-nodes');
    boot({ compiles: [success] }, 'full')();
    expect(running()).toBeNull();
    expect(useTutorial.getState().invite).toBe(false);
    expect(stored()).toBe('chat-nodes');
    __resetTutorialForTests();
    saveView(root(), { view: 'full', shown: [] }, 1);
    boot({ compiles: [success] }, 'full')();
    expect(running()).toBe('chat:chat-nodes');
  });

  it('started from the Help menu: the simple view, the keyboard on the card, and what happened is skipped', () => {
    useView.setState({ view: 'full' });
    loadProject({ server: makeServerState({ compiles: [success] }) });
    startChatTutorial();
    expect(useView.getState().view).toBe('simple');
    expect(localStorage.getItem(VIEW_KEY)).not.toContain('"simple"');
    expect(running()).toBe('chat:chat-result');
    expect(useTutorial.getState().focusRequest).toBe(1);
  });

  it.each([
    ['skipped', () => stopTutorial(), 'full'],
    ['enough after the first build', () => void runStepAction(CHAT_STEPS.find((s) => s.id === 'chat-result')!.actions!.find((a) => a.id === 'enough')!), 'full'],
    ['stay', () => void runStepAction(CHAT_STEPS.at(-1)!.actions!.find((a) => a.id === 'stay')!), 'simple'],
    ['the user chose the simple view meanwhile', () => (useView.getState().setView('simple'), stopTutorial()), 'simple'],
  ])('started in the full editor, %s: the view after it, also after a reload', (_n, end, view) => {
    useView.setState({ view: 'full' });
    loadProject({ server: makeServerState({ compiles: [success] }) });
    startChatTutorial();
    startChatTutorial(); // again: it still knows where it began
    end();
    expect(running()).toBeNull();
    expect(useView.getState().view).toBe(view);
    expect(loadViews().projects[root()].view).toBe(view);
  });

  it('one chapter at a time', () => {
    const off = boot();
    startTutorial();
    expect(running()).toBe('tour:welcome');
    expect(useStore.getState().graphs[TUTORIAL_GRAPH]).toBeDefined();
    startChatTutorial();
    expect(running()).toBe('chat:chat-say');
    expect(useStore.getState().graphs[TUTORIAL_GRAPH]).toBeUndefined(); // the tour took its untouched graph away
    expect(stored()).toBe('chat-say');
    off();
  });

  it('a step of the tour still resumes the tour, in a new project too', () => {
    localStorage.setItem(PROGRESS_KEY, 'explorer');
    boot()();
    expect(running()).toBe('tour:explorer');
  });

  it('without a main graph it explains another one', () => {
    const doc: GraphDoc = { description: '', nodes: [makeNode('b', 'ui/button')] };
    useView.setState({ view: 'simple' });
    loadProject({ graphs: { app: graphState('app', doc) }, server: makeServerState({ compiles: [success] }) });
    startChatTutorial();
    expect(useTutorial.getState().graph).toBe('app');
  });
});
