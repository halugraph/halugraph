import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { workbench } from '../state/workbench';
import { makeCompile, makeGraph, makeServerState, makeVg } from '../test/fixtures';
import { normalizeEntityInput, registerBuiltinCommands, suggestName } from './builtin';
import { DIVIDER, MENUS } from './menus';
import { __resetCommandsForTests, getCommand, getCommands, isCommandEnabled, runCommand } from './registry';

/** Answer the next local dialog. */
async function answerNextDialog(action: string, text?: string) {
  await vi.waitFor(() => expect(useUi.getState().localDialogs.length).toBeGreaterThan(0));
  const d = useUi.getState().localDialogs[0];
  useUi.getState().resolveLocalDialog(d.id, text === undefined ? { action } : { action, text });
}

let unregister: () => void;
const initial = useStore.getState();

beforeEach(() => {
  __resetCommandsForTests();
  resetUiForTests();
  useStore.setState(initial, true);
  unregister = registerBuiltinCommands();
});
afterEach(() => {
  unregister();
  vi.restoreAllMocks();
});

describe('builtin commands', () => {
  it('binds every global shortcut of spec §7.7', () => {
    const byKey = new Map<string, string>();
    for (const c of getCommands()) for (const k of ([] as string[]).concat(c.keys ?? [])) if (c.keyScope !== 'canvas') byKey.set(k, c.id);
    expect(byKey.get('Ctrl+S')).toBe('file.save');
    expect(byKey.get('Ctrl+Shift+S')).toBe('file.saveWithMessage');
    expect(byKey.get('F5')).toBe('run.compile');
    expect(byKey.get('Ctrl+Enter')).toBe('run.compile');
    expect(byKey.get('Ctrl+Shift+P')).toBe('edit.commandPalette');
    expect(byKey.get('F1')).toBe('edit.commandPalette');
    expect(byKey.get('Ctrl+P')).toBe('file.quickOpen');
    expect(byKey.get('Ctrl+`')).toBe('view.agent');
    expect(byKey.get('Ctrl+Shift+M')).toBe('view.problems');
    expect(byKey.get('Ctrl+/')).toBe('help.shortcuts');
    expect(byKey.get('Ctrl+N')).toBe('file.newGraph');
  });

  it('every menu item is a registered command', () => {
    for (const m of MENUS) for (const id of m.items) if (id !== DIVIDER) expect(getCommand(id), id).toBeDefined();
  });

  it('unregister removes them all', () => {
    unregister();
    expect(getCommands()).toHaveLength(0);
    unregister = () => {};
  });

  it('save calls store.save and reports the commit', async () => {
    const save = vi.fn(async () => ({ commit: 'abcdef1234', message: 'Save', written: [], deleted: [] }));
    useStore.setState({ save });
    expect(await runCommand('file.save')).toBe(true);
    expect(save).toHaveBeenCalledWith(undefined);
    expect(useUi.getState().toasts[0].message).toMatch(/abcdef1/);
  });

  it('save failures become error toasts', async () => {
    useStore.setState({
      save: async () => {
        throw new Error('git commit failed');
      },
    });
    expect(await runCommand('file.save')).toBe(false);
    expect(useUi.getState().toasts[0]).toMatchObject({ level: 'error', message: 'git commit failed' });
  });

  describe('saving over a file that changed on disk (conflict)', () => {
    const withConflict = () => {
      useStore.setState({ graphs: {}, nodeTypes: {} });
      useStore.getState().createGraph('main', makeGraph());
      useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, onDisk: true, conflict: true } } }));
    };

    it('asks before overwriting; Cancel keeps both versions', async () => {
      const save = vi.fn(async () => ({ commit: 'c', message: 'Save', written: [], deleted: [] }));
      withConflict();
      useStore.setState({ save });
      const p = runCommand('file.save');
      await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
      const d = useUi.getState().localDialogs[0];
      expect(d.markdown).toContain('main');
      expect(d.actions.at(-1)).toBe('Overwrite');
      await answerNextDialog('Cancel');
      expect(await p).toBe(true);
      expect(save).not.toHaveBeenCalled();
    });

    it('Overwrite saves', async () => {
      const save = vi.fn(async () => ({ commit: 'c', message: 'Save', written: [], deleted: [] }));
      withConflict();
      useStore.setState({ save });
      const p = runCommand('file.save');
      await answerNextDialog('Overwrite');
      await p;
      expect(save).toHaveBeenCalledTimes(1);
    });

    it('compile asks too (it saves first)', async () => {
      const compile = vi.fn(async () => makeCompile('c1'));
      withConflict();
      useStore.setState({ compile, server: makeServerState({ agent: { connected: true, waiting: true } }) });
      const p = runCommand('run.compile');
      await answerNextDialog('Cancel');
      await p;
      expect(compile).not.toHaveBeenCalled();
    });

    it('no prompt without conflicts', async () => {
      const save = vi.fn(async () => ({ commit: 'c', message: 'Save', written: [], deleted: [] }));
      useStore.setState({ save });
      await runCommand('file.save');
      expect(save).toHaveBeenCalledTimes(1);
      expect(useUi.getState().localDialogs).toHaveLength(0);
    });
  });

  it('save with message prompts and passes the message', async () => {
    const save = vi.fn(async () => ({ commit: null, message: 'x', written: [], deleted: [] }));
    useStore.setState({ save });
    const p = runCommand('file.saveWithMessage');
    await answerNextDialog('Save', '  Add reverb  ');
    await p;
    expect(save).toHaveBeenCalledWith('Add reverb');
  });

  it('save with message: cancel does nothing', async () => {
    const save = vi.fn();
    useStore.setState({ save });
    const p = runCommand('file.saveWithMessage');
    await answerNextDialog('Cancel');
    await p;
    expect(save).not.toHaveBeenCalled();
  });

  it('new graph prompts, creates and opens it', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    useStore.setState({ graphs: {}, ready: true });
    const p = runCommand('file.newGraph');
    await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
    expect(useUi.getState().localDialogs[0].input?.default).toBe('untitled');
    await answerNextDialog('Create', ' synth/voice.yml ');
    await p;
    expect(useStore.getState().graphs['synth/voice']).toBeDefined();
    expect(openGraph).toHaveBeenCalledWith('synth/voice');
  });

  it('new graph with an invalid or taken name shows an error', async () => {
    vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    useStore.setState({ graphs: {} });
    useStore.getState().createGraph('taken');
    let p = runCommand('file.newGraph');
    await answerNextDialog('Create', 'has spaces');
    expect(await p).toBe(false);
    expect(useUi.getState().toasts.at(-1)!.level).toBe('error');
    p = runCommand('file.newGraph');
    await answerNextDialog('Create', 'taken');
    expect(await p).toBe(false);
    expect(useUi.getState().toasts.at(-1)!.message).toMatch(/already exists/);
  });

  it('new node type creates and opens the editor', async () => {
    const openNodeType = vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    useStore.setState({ nodeTypes: {} });
    const p = runCommand('file.newNodeType');
    await answerNextDialog('Create', 'fx/glitch');
    await p;
    expect(useStore.getState().nodeTypes['fx/glitch']).toBeDefined();
    expect(openNodeType).toHaveBeenCalledWith('fx/glitch');
  });

  it('compile uses store.compile and warns when no agent is connected', async () => {
    const compile = vi.fn(async () => makeCompile('c1'));
    useStore.setState({ compile, server: makeServerState() });
    await runCommand('run.compile');
    expect(compile).toHaveBeenCalledWith(undefined);
    expect(useUi.getState().toasts[0]).toMatchObject({ level: 'warning' });
  });

  it('compile with a connected agent does not warn', async () => {
    useStore.setState({ compile: vi.fn(async () => makeCompile('c1')), server: makeServerState({ agent: { connected: true, waiting: true } }) });
    await runCommand('run.compile');
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('compile active graph is enabled only with an active graph', async () => {
    const compile = vi.fn(async () => makeCompile('c1', { graph: 'synth' }));
    useStore.setState({ compile, activeGraph: null, server: makeServerState({ agent: { connected: true, waiting: true } }) });
    expect(isCommandEnabled(getCommand('run.compileActive')!)).toBe(false);
    useStore.setState({ activeGraph: 'synth' });
    await runCommand('run.compileActive');
    expect(compile).toHaveBeenCalledWith('synth');
  });

  it('cancel compile targets the active compile', async () => {
    const cancelCompile = vi.fn(async () => {});
    useStore.setState({ cancelCompile, server: makeServerState({ compiles: [makeCompile('c2', { state: 'running' }), makeCompile('c1', { state: 'failed' })] }) });
    await runCommand('run.cancelCompile');
    expect(cancelCompile).toHaveBeenCalledWith('c2');
    useStore.setState({ server: makeServerState() });
    expect(isCommandEnabled(getCommand('run.cancelCompile')!)).toBe(false);
  });

  it('cancel compile prefers the running compile over newer queued ones', async () => {
    const cancelCompile = vi.fn(async () => {});
    useStore.setState({
      cancelCompile,
      server: makeServerState({ compiles: [makeCompile('c3', { state: 'queued' }), makeCompile('c2', { state: 'running' })] }),
    });
    await runCommand('run.cancelCompile');
    expect(cancelCompile).toHaveBeenCalledWith('c2');
    useStore.setState({ server: makeServerState({ compiles: [makeCompile('c5', { state: 'queued' }), makeCompile('c4', { state: 'queued' })] }) });
    await runCommand('run.cancelCompile');
    expect(cancelCompile).toHaveBeenLastCalledWith('c5');
  });

  it('undo / redo apply to the active graph and follow its history', async () => {
    useStore.setState({ graphs: {}, activeGraph: null });
    expect(isCommandEnabled(getCommand('edit.undo')!)).toBe(false);
    useStore.getState().createGraph('g', makeGraph());
    useStore.getState().updateGraph('g', (d) => ({ ...d, description: 'x' }));
    useStore.setState({ activeGraph: 'g' });
    expect(isCommandEnabled(getCommand('edit.redo')!)).toBe(false);
    await runCommand('edit.undo');
    expect(useStore.getState().graphs.g.doc.description).toBe('');
    await runCommand('edit.redo');
    expect(useStore.getState().graphs.g.doc.description).toBe('x');
    expect(getCommand('edit.undo')!.keyScope).toBe('canvas');
  });

  it('view commands show panels; reset layout; toggle theme', async () => {
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    const resetLayout = vi.spyOn(workbench, 'resetLayout').mockImplementation(() => {});
    await runCommand('view.problems');
    await runCommand('view.explorer');
    expect(showPanel.mock.calls).toEqual([['problems'], ['explorer']]);
    await runCommand('view.resetLayout');
    expect(resetLayout).toHaveBeenCalled();
    const before = useUi.getState().themeMode;
    await runCommand('view.toggleTheme');
    expect(useUi.getState().themeMode).not.toBe(before);
  });

  it('palette, quick open and shortcuts open their overlays', async () => {
    await runCommand('edit.commandPalette');
    expect(useUi.getState().overlay).toBe('palette');
    await runCommand('file.quickOpen');
    expect(useUi.getState().overlay).toBe('quickOpen');
    await runCommand('help.shortcuts');
    expect(useUi.getState().overlay).toBe('shortcuts');
  });

  it('open main graph / docs / preview', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    const openDocs = vi.spyOn(workbench, 'openDocs').mockImplementation(() => {});
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    useStore.setState({ vg: makeVg({ main: 'start' }), server: makeServerState() });
    await runCommand('file.openMain');
    expect(openGraph).toHaveBeenCalledWith('start');
    await runCommand('help.docs');
    expect(openDocs).toHaveBeenCalled();
    await runCommand('run.openPreview');
    expect(open).toHaveBeenCalledWith('http://127.0.0.1:4747/preview/latest/', '_blank', 'noopener');
  });

  it('message the agent sends text with graph context', async () => {
    const sendAgentMessage = vi.fn(async () => {});
    useStore.setState({ sendAgentMessage, activeGraph: 'main', selection: { graph: 'main', nodes: ['osc1'], edges: [] } });
    const p = runCommand('agent.message');
    await answerNextDialog('Send', 'make it louder');
    await p;
    expect(sendAgentMessage).toHaveBeenCalledWith('make it louder', { graph: 'main', nodes: ['osc1'] });
  });

  it('about escapes characters that would break its markdown table', async () => {
    useStore.setState({ vg: makeVg({ name: 'a | b\nc', main: 'm`x' }), server: makeServerState({ project: { ...makeServerState().project, root: '/tmp/x|y' } }) });
    const p = runCommand('help.about');
    await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
    const md = useUi.getState().localDialogs[0].markdown;
    expect(md).toContain('a \\| b c');
    expect(md).toContain('/tmp/x\\|y');
    expect(md).toContain('`` m`x ``'); // a backtick in a value gets a longer code fence
    expect(md.split('\n').filter((l) => l.startsWith('|')).every((l) => (l.match(/(?<!\\)\|/g) ?? []).length === 3)).toBe(true);
    await answerNextDialog('OK');
    await p;
  });

  it('about shows a dialog with the project info', async () => {
    useStore.setState({ vg: makeVg({ name: 'Grüße ✨' }), server: makeServerState() });
    const p = runCommand('help.about');
    await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
    expect(useUi.getState().localDialogs[0].markdown).toContain('Grüße ✨');
    await answerNextDialog('OK');
    await p;
  });
});

describe('helpers', () => {
  it('suggestName', () => {
    expect(suggestName('untitled', [])).toBe('untitled');
    expect(suggestName('untitled', ['untitled', 'untitled2'])).toBe('untitled3');
  });
  it('normalizeEntityInput', () => {
    expect(normalizeEntityInput('  synth/voice.yml ')).toBe('synth/voice');
    expect(normalizeEntityInput('/a/b/')).toBe('a/b');
    expect(normalizeEntityInput('a\\b.YAML')).toBe('a/b');
    expect(normalizeEntityInput('   ')).toBe('');
  });
});
