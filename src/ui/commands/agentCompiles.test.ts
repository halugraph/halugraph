/**
 * *(agent compiles, spec §7.6)* The toasts of a compile the agent requested: info in a clean tab, a lasting warning
 * that lists what is left out in a tab with unsaved edits, one per graph, updated when the compile ends, and
 * **Save and compile again** (F5's path: flush → Overwrite / Cancel → save → cancel the agent's compile → compile).
 */
import { createElement } from 'react';
import { act, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { CompileRecord } from '../../shared/types';
import { TOAST_AUTO_HIDE_MS, Toasts } from '../notifications/Toasts';
import { emitUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { MAX_VISIBLE_TOASTS, notify, resetUiForTests, useUi, type ToastEntry } from '../state/ui';
import { makeCompile, makeGraph, makeHlg, makeNodeType, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import {
  AGENT_COMPILE_LABELS,
  cancelAgentCompile,
  formatChangeList,
  installAgentCompileToasts,
  recompileAfterAgent,
  resetAgentCompileToastsForTests,
  unsavedChanges,
} from './agentCompiles';

const initial = useStore.getState();

const agentRec = (id: string, patch: Partial<CompileRecord> = {}): CompileRecord =>
  makeCompile(id, { requestedBy: 'agent', requestReason: 'Made the title pink', requestMessage: 'make the title pink and compile', ...patch });

/** A saved project: graphs main, synth, lib/voice, old; node type ui/button; clean. */
function seedProject() {
  useStore.setState({ graphs: {}, nodeTypes: {}, pendingDeletes: { graphs: [], nodes: [] }, hlg: makeHlg(), hlgBase: makeHlg(), hlgDirty: false });
  for (const name of ['main', 'synth', 'lib/voice', 'old']) useStore.getState().createGraph(name, makeGraph());
  useStore.getState().createNodeType('ui/button', makeNodeType());
  markClean();
  setCompiles([]);
}

/** What a successful save leaves: every doc on disk and clean, nothing pending. */
function markClean() {
  useStore.setState((s) => ({
    graphs: Object.fromEntries(Object.entries(s.graphs).map(([n, g]) => [n, { ...g, base: g.doc, onDisk: true, dirty: false, conflict: false }])),
    nodeTypes: Object.fromEntries(Object.entries(s.nodeTypes).map(([n, d]) => [n, { ...d, base: d.doc, onDisk: true, dirty: false, conflict: false }])),
    pendingDeletes: { graphs: [], nodes: [] },
    hlgDirty: false,
    hlgBase: s.hlg,
  }));
}

function setCompiles(compiles: CompileRecord[]) {
  useStore.setState((s) => ({ server: makeServerState({ ...(s.server ?? {}), agent: { connected: true, waiting: true }, compiles }) }));
}

let edits = 0;
const edit = (graph: string) => useStore.getState().updateGraph(graph, (g) => ({ ...g, description: `unsaved ${graph} ${++edits}` }));
const conflict = (graph: string) => useStore.setState((s) => ({ graphs: { ...s.graphs, [graph]: { ...s.graphs[graph], conflict: true } } }));

/** What the store does (state/store.ts): the record is in `server.compiles`, then the event. */
function request(rec: CompileRecord, resync = false) {
  const others = useStore.getState().server?.compiles.filter((c) => c.id !== rec.id) ?? [];
  setCompiles([rec, ...others]);
  emitUiEvent('agentCompileRequested', { record: rec, resync });
}
/** A later update of a record (the WebSocket's `compile` message, merged by the store). */
function update(rec: CompileRecord) {
  setCompiles((useStore.getState().server?.compiles ?? []).map((c) => (c.id === rec.id ? rec : c)));
}

const toasts = () => useUi.getState().toasts;
const labels = (t: ToastEntry | undefined) => (t?.actions ?? []).map((a) => a.label);
const toastFor = (id: string) => toasts().find((t) => (t.title ?? '').includes(id) || t.message.includes(`compile ${id}`) || t.message.includes(`Compile ${id}`));
/** Click a toast's action as the Toasts component does: the toast closes, then the action runs. */
function click(t: ToastEntry | undefined, label: string) {
  const action = t?.actions?.find((a) => a.label === label);
  if (!t || !action) throw new Error(`no action ${label} on ${t?.title}`);
  useUi.getState().dismissToast(t.id);
  action.run();
}

/** Answer the next local dialog. */
async function answerNextDialog(action: string) {
  await vi.waitFor(() => expect(useUi.getState().localDialogs.length).toBeGreaterThan(0));
  const d = useUi.getState().localDialogs[0];
  useUi.getState().resolveLocalDialog(d.id, { action });
}

let uninstall: () => void;
beforeEach(() => {
  resetUiForTests();
  useStore.setState(initial, true);
  seedProject();
  uninstall = installAgentCompileToasts();
});
afterEach(() => {
  uninstall();
  resetAgentCompileToastsForTests();
  vi.restoreAllMocks();
});

describe('the toast of a compile the agent requested (spec §7.6)', () => {
  it('a clean tab: one info toast — the reason, the id, the artist\'s message line — with Cancel compile', () => {
    request(agentRec('c1'));
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({
      level: 'info',
      title: 'The agent requested a compile of "main"',
      message: 'Made the title pink — compile c1\nFor: “make the title pink and compile”',
    });
    expect(toasts()[0].persist).toBeUndefined();
    expect(labels(toasts()[0])).toEqual(['Cancel compile']);
  });

  it('without a reason: "Compile <id> is queued."; without the message line: no For line', () => {
    request(agentRec('c2', { graph: 'synth', requestReason: undefined, requestMessage: undefined }));
    expect(toasts()[0]).toMatchObject({ title: 'The agent requested a compile of "synth"', message: 'Compile c2 is queued.' });
    request(agentRec('c3', { graph: 'lib/voice', requestReason: undefined }));
    expect(toastFor('c3')?.message).toBe('Compile c3 is queued.\nFor: “make the title pink and compile”');
  });

  it('Cancel compile cancels it at once, like Run › Cancel compile', async () => {
    const cancelCompile = vi.fn(async () => {});
    useStore.setState({ cancelCompile });
    request(agentRec('c1'));
    click(toasts()[0], 'Cancel compile');
    await vi.waitFor(() => expect(toasts().at(-1)).toMatchObject({ level: 'info', message: 'Compile c1 cancelled' }));
    expect(cancelCompile).toHaveBeenCalledWith('c1');
  });

  it('Cancel compile: a refusal is an error toast with the hint; a compile that already finished is not cancelled', async () => {
    const cancelCompile = vi.fn(async () => {
      throw Object.assign(new Error('compile c1 is finishing'), { hint: 'Try again in a moment.' });
    });
    useStore.setState({ cancelCompile });
    request(agentRec('c1'));
    await cancelAgentCompile('c1');
    expect(toasts().at(-1)).toMatchObject({ level: 'error', title: 'Could not cancel the compile', message: 'compile c1 is finishing\nTry again in a moment.' });
    cancelCompile.mockClear();
    update(agentRec('c1', { state: 'succeeded', finishedAt: '2026-09-28T12:01:00.000Z' }));
    await cancelAgentCompile('c1');
    expect(cancelCompile).not.toHaveBeenCalled();
    expect(toasts().at(-1)?.message).toBe('Compile c1 already finished (succeeded) — nothing to cancel.');
  });

  it('a dirty tab: one warning that stays, says what is left out, with Save and compile again and Keep it', () => {
    edit('main');
    useStore.getState().updateNodeType('ui/button', (d) => ({ ...d, function: 'glows' }));
    useStore.getState().setHlg({ description: 'a neon synth' });
    request(agentRec('c1'));
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({
      level: 'warning',
      persist: true,
      title: 'Compile c1 leaves out your unsaved changes',
      message: 'Compile c1 uses the files on disk — your unsaved changes to graph "main", node type "ui/button" and project settings are not in it.',
    });
    expect(labels(toasts()[0])).toEqual(['Save and compile again', 'Keep it']);
  });

  it('Keep it closes the warning and changes nothing', () => {
    const save = vi.fn();
    const cancelCompile = vi.fn();
    const compile = vi.fn();
    useStore.setState({ save, cancelCompile, compile });
    edit('main');
    request(agentRec('c1'));
    click(toasts()[0], 'Keep it');
    expect(toasts()).toHaveLength(0);
    expect(save).not.toHaveBeenCalled();
    expect(cancelCompile).not.toHaveBeenCalled();
    expect(compile).not.toHaveBeenCalled();
  });

  it('no toast for a compile the artist requested', () => {
    request(makeCompile('u1'));
    edit('main');
    request(makeCompile('u2'), true);
    expect(toasts()).toEqual([]);
  });

  it('after a resync: a dirty tab warns, a clean tab shows nothing', () => {
    request(agentRec('c1'), true);
    expect(toasts()).toEqual([]);
    edit('synth');
    request(agentRec('c2', { graph: 'synth', state: 'running' }), true);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ level: 'warning', title: 'Compile c2 leaves out your unsaved changes', persist: true });
  });

  it('one toast per graph: a newer agent compile of the graph replaces the older toast; the same compile is shown once', () => {
    request(agentRec('c1'));
    request(agentRec('c1'));
    expect(toasts()).toHaveLength(1);
    request(agentRec('c2'));
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].message).toContain('compile c2');
    request(agentRec('c3', { graph: 'synth' }));
    expect(toasts().map((t) => t.title)).toEqual(['The agent requested a compile of "main"', 'The agent requested a compile of "synth"']);
    // a dirty tab's warnings too, and the stack shows at most five (R4)
    edit('old');
    for (let i = 0; i < 8; i++) {
      useStore.getState().createGraph(`g${i}`, makeGraph());
      request(agentRec(`w${i}`, { graph: `g${i}` }));
      request(agentRec(`x${i}`, { graph: `g${i}` }));
    }
    expect(toasts()).toHaveLength(MAX_VISIBLE_TOASTS);
    expect(toasts().every((t) => t.message.startsWith('Compile x'))).toBe(true);
    expect(new Set(toasts().map((t) => t.title)).size).toBe(MAX_VISIBLE_TOASTS);
  });

  it('the warnings stay until closed or used: newer toasts (the agent\'s notify) never push them out, and they change in place when the compile ends', () => {
    edit('main');
    request(agentRec('c1'));
    request(agentRec('c2', { graph: 'synth' }));
    for (let i = 0; i < MAX_VISIBLE_TOASTS; i++) notify(`Step ${i} done`, 'info', { source: 'agent' });
    expect(toasts().filter((t) => t.persist).map((t) => t.title)).toEqual(['Compile c1 leaves out your unsaved changes', 'Compile c2 leaves out your unsaved changes']);
    expect(toasts()).toHaveLength(MAX_VISIBLE_TOASTS);
    update(agentRec('c1', { state: 'succeeded', finishedAt: '2026-09-28T12:03:00.000Z' }));
    expect(toastFor('c1')?.title).toBe('Compile c1 was built without your unsaved changes');
    expect(labels(toastFor('c1'))).toEqual(['Save and compile', 'Keep it']);
  });
});

describe('the unsaved changes the warning lists', () => {
  it('at most three, then "and <n> more"', () => {
    expect(formatChangeList(['graph "a"'])).toBe('graph "a"');
    expect(formatChangeList(['graph "a"', 'graph "b"'])).toBe('graph "a" and graph "b"');
    expect(formatChangeList(['graph "a"', 'graph "b"', 'project settings'])).toBe('graph "a", graph "b" and project settings');
    expect(formatChangeList(['1', '2', '3', '4'])).toBe('1, 2, 3 and 1 more');
    expect(formatChangeList(['1', '2', '3', '4', '5', '6'])).toBe('1, 2, 3 and 3 more');
  });

  it('graphs (the compiled one first), node types, project settings; a doc in conflict says which version the compile has; deletes and renames count', () => {
    edit('synth');
    edit('main');
    conflict('main');
    useStore.getState().deleteGraph('old');
    expect(useStore.getState().renameGraph('lib/voice', 'lib/voice2')).toBe(true);
    useStore.getState().updateNodeType('ui/button', (d) => ({ ...d, function: 'glows' }));
    useStore.setState((s) => ({ nodeTypes: { ...s.nodeTypes, 'ui/button': { ...s.nodeTypes['ui/button'], conflict: true } } }));
    useStore.getState().setHlg({ description: 'a neon synth' });
    expect(unsavedChanges(useStore.getState(), 'synth')).toEqual([
      'graph "synth"',
      'graph "lib/voice"',
      'graph "lib/voice2"',
      'graph "main" (your version — the compile has the one on disk)',
      'graph "old"',
      'node type "ui/button" (your version — the compile has the one on disk)',
      'project settings',
    ]);
    request(agentRec('c1', { graph: 'synth' }));
    expect(toasts()[0].message).toBe(
      'Compile c1 uses the files on disk — your unsaved changes to graph "synth", graph "lib/voice", graph "lib/voice2" and 4 more are not in it.',
    );
  });

  it('a deleted node type counts; nothing unsaved lists nothing', () => {
    expect(unsavedChanges(useStore.getState())).toEqual([]);
    useStore.getState().deleteNodeType('ui/button');
    expect(unsavedChanges(useStore.getState())).toEqual(['node type "ui/button"']);
  });
});

describe('when the compile ends (the toast changes in place)', () => {
  const T1 = '2026-09-28T12:03:00.000Z';

  it.each([
    ['succeeded', 'Compile c1 was built without your unsaved changes'],
    ['failed', 'Compile c1 failed; it did not include your unsaved changes'],
  ] as const)('%s → the warning reads "%s", with Save and compile (no cancel)', (state, title) => {
    edit('main');
    request(agentRec('c1'));
    const id = toasts()[0].id;
    const message = toasts()[0].message;
    update(agentRec('c1', { state: 'running', startedAt: T1 }));
    expect(toasts()[0].title).toBe('Compile c1 leaves out your unsaved changes');
    update(agentRec('c1', { state, finishedAt: T1 }));
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ id, level: 'warning', persist: true, title, message });
    expect(labels(toasts()[0])).toEqual(['Save and compile', 'Keep it']);
    expect(useUi.getState().notifications.find((n) => n.id === id)?.title).toBe(title);
  });

  it('a failed compile\'s warning keeps its text when it comes back (Cancel in the confirmation)', async () => {
    edit('main');
    conflict('main');
    request(agentRec('c1'));
    update(agentRec('c1', { state: 'failed', finishedAt: T1 }));
    click(toastFor('c1'), 'Save and compile');
    await answerNextDialog('Cancel');
    await vi.waitFor(() => expect(toasts()).toHaveLength(2));
    expect(toasts()[1]).toMatchObject({ level: 'warning', persist: true, title: 'Compile c1 failed; it did not include your unsaved changes' });
    expect(labels(toasts()[1])).toEqual(['Save and compile', 'Keep it']);
  });

  it.each([
    ['cancelled', (r: CompileRecord) => update({ ...r, state: 'cancelled', finishedAt: T1, summary: 'replaced by compile c2' })],
    ['deleted', () => setCompiles([])],
  ])('%s → the warning closes', (_what, end) => {
    edit('main');
    request(agentRec('c1'));
    expect(toasts()).toHaveLength(1);
    end(agentRec('c1'));
    expect(toasts()).toHaveLength(0);
  });

  it.each(['succeeded', 'failed'] as const)('%s → the info toast loses Cancel compile (in place, also in the bell); cancelled → it closes', (state) => {
    request(agentRec('c1'));
    request(agentRec('c2', { graph: 'synth' }));
    const before = toastFor('c1')!;
    expect(labels(before)).toEqual(['Cancel compile']);
    update(agentRec('c1', { state: 'running', startedAt: T1 }));
    expect(labels(toastFor('c1'))).toEqual(['Cancel compile']);
    update(agentRec('c1', { state, finishedAt: T1 }));
    expect(toastFor('c1')).toMatchObject({ id: before.id, level: 'info', title: before.title, message: before.message });
    expect(labels(toastFor('c1'))).toEqual([]);
    expect(useUi.getState().notifications.find((n) => n.id === before.id)?.actions).toBeUndefined();
    update(agentRec('c2', { state: 'cancelled', finishedAt: T1 }));
    expect(toastFor('c2')).toBeUndefined();
  });

  it('a clean window, rendered (fake timers): Cancel compile goes when the compile ends; the toast still hides 6 s after it showed', () => {
    vi.useFakeTimers();
    const view = render(createElement(ThemeProvider, { theme: createAppTheme('dark') }, createElement(Toasts)));
    try {
      act(() => request(agentRec('c1')));
      expect(screen.getByRole('button', { name: 'Cancel compile' })).toBeInTheDocument();
      act(() => void vi.advanceTimersByTime(2000));
      act(() => update(agentRec('c1', { state: 'succeeded', finishedAt: T1 })));
      expect(screen.queryByRole('button', { name: 'Cancel compile' })).toBeNull();
      expect(screen.getByText('The agent requested a compile of "main"')).toBeInTheDocument();
      act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS - 2000 + 10));
      expect(toasts()).toHaveLength(0);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('a warning the artist closed is not shown again', () => {
    edit('main');
    request(agentRec('c1'));
    useUi.getState().dismissToast(toasts()[0].id);
    update(agentRec('c1', { state: 'succeeded', finishedAt: T1 }));
    expect(toasts()).toHaveLength(0);
  });

  it('a record not seen yet is not taken for a deleted one', () => {
    edit('main');
    setCompiles([]);
    emitUiEvent('agentCompileRequested', { record: agentRec('c1'), resync: false }); // the record is not in the list (yet)
    setCompiles([makeCompile('u1')]);
    expect(toasts()).toHaveLength(1);
  });
});

describe('Save and compile again (F5\'s path for that graph)', () => {
  function stubs(order: string[], opts: { failSave?: boolean } = {}) {
    const save = vi.fn(async () => {
      order.push('save');
      if (opts.failSave) throw Object.assign(new Error('git commit failed'), { hint: 'Check the disk.' });
      markClean();
      return { commit: 'c0ffee', message: 'Save', written: [], deleted: [] };
    });
    const cancelCompile = vi.fn(async (id: string) => void order.push(`cancel:${id}`));
    const compile = vi.fn(async (graph?: string) => (order.push(`compile:${graph}`), makeCompile('u1', { graph: graph ?? 'main' })));
    useStore.setState({ save, cancelCompile, compile });
    const off = useStore.getState().onBeforeSave(() => order.push('flush'));
    return { save, cancelCompile, compile, off };
  }

  it('applies typed text, asks Overwrite / Cancel, saves, cancels the queued compile, then compiles the graph', async () => {
    const order: string[] = [];
    const s = stubs(order);
    edit('synth');
    conflict('synth');
    request(agentRec('c1', { graph: 'synth' }));
    click(toasts()[0], 'Save and compile again');
    await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?'));
    order.push('overwrite');
    await answerNextDialog('Overwrite');
    await vi.waitFor(() => expect(order).toContain('compile:synth'));
    expect(order).toEqual(['flush', 'overwrite', 'save', 'cancel:c1', 'flush', 'compile:synth']);
    expect(toasts().some((t) => t.level === 'warning')).toBe(false);
    s.off();
  });

  it('a running compile is cancelled too; an ended one is not (Save and compile after the end)', async () => {
    const order: string[] = [];
    const s = stubs(order);
    edit('main');
    request(agentRec('c1'));
    update(agentRec('c1', { state: 'running' }));
    await expect(recompileAfterAgent('c1', 'main')).resolves.toBe('compiled');
    expect(order).toEqual(['flush', 'save', 'cancel:c1', 'flush', 'compile:main']);
    order.length = 0;
    edit('main');
    update(agentRec('c1', { state: 'failed', finishedAt: '2026-09-28T12:03:00.000Z' }));
    click(toasts().find((t) => t.title === 'Compile c1 failed; it did not include your unsaved changes'), 'Save and compile');
    await vi.waitFor(() => expect(order).toContain('compile:main'));
    expect(order).toEqual(['flush', 'save', 'flush', 'compile:main']);
    s.off();
  });

  it('Cancel in the confirmation changes nothing, and the warning comes back', async () => {
    const order: string[] = [];
    const s = stubs(order);
    edit('main');
    conflict('main');
    request(agentRec('c1'));
    const before = toasts()[0];
    click(before, 'Save and compile again');
    await answerNextDialog('Cancel');
    await vi.waitFor(() => expect(toasts().map((t) => t.title)).toEqual(['External change', before.title])); // no editor shows the graph
    expect(order).toEqual(['flush']);
    expect(s.save).not.toHaveBeenCalled();
    expect(s.cancelCompile).not.toHaveBeenCalled();
    expect(s.compile).not.toHaveBeenCalled();
    expect(toasts()[1]).toMatchObject({ level: 'warning', persist: true, title: before.title, message: before.message });
    s.off();
  });

  it('a failed save cancels nothing and compiles nothing (an error toast; the warning comes back)', async () => {
    const order: string[] = [];
    const s = stubs(order, { failSave: true });
    edit('main');
    request(agentRec('c1'));
    await expect(recompileAfterAgent('c1', 'main')).resolves.toBe('unchanged');
    expect(order).toEqual(['flush', 'save']);
    expect(s.cancelCompile).not.toHaveBeenCalled();
    expect(s.compile).not.toHaveBeenCalled();
    expect(toasts().find((t) => t.level === 'error')).toMatchObject({ message: 'git commit failed\nCheck the disk.' });
    click(toasts().find((t) => t.level === 'warning'), 'Save and compile again');
    await vi.waitFor(() => expect(order).toEqual(['flush', 'save', 'flush', 'save']));
    await vi.waitFor(() => expect(toasts().filter((t) => t.level === 'warning')).toHaveLength(1));
    s.off();
  });

  it('the agent\'s compile finished meanwhile (the cancel is refused): it still compiles', async () => {
    const order: string[] = [];
    const s = stubs(order);
    s.cancelCompile.mockImplementation(async () => {
      update(agentRec('c1', { state: 'succeeded', finishedAt: '2026-09-28T12:03:00.000Z' }));
      throw new Error('compile c1 is not active');
    });
    edit('main');
    request(agentRec('c1'));
    await expect(recompileAfterAgent('c1', 'main')).resolves.toBe('compiled');
    expect(order).toEqual(['flush', 'save', 'flush', 'compile:main']);
    expect(toasts().some((t) => t.level === 'error')).toBe(false);
    s.off();
  });

  it('a refused cancel of a compile still active stops before compiling (an error toast)', async () => {
    const order: string[] = [];
    const s = stubs(order);
    s.cancelCompile.mockImplementation(async () => {
      throw new Error('halugraph is shutting down');
    });
    edit('main');
    request(agentRec('c1'));
    await expect(recompileAfterAgent('c1', 'main')).resolves.toBe('unchanged');
    expect(s.compile).not.toHaveBeenCalled();
    expect(toasts().find((t) => t.level === 'error')?.message).toBe('halugraph is shutting down');
    s.off();
  });

  it('the labels are the spec\'s (T7)', () => {
    expect(AGENT_COMPILE_LABELS).toEqual({ cancel: 'Cancel compile', again: 'Save and compile again', afterEnd: 'Save and compile', keep: 'Keep it' });
  });
});
