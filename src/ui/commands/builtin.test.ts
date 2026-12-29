import { SaveConflictError, useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { resetViewForTests, useView } from '../state/view';
import { workbench } from '../state/workbench';
import { makeCompile, makeGraph, makeServerState, makeHlg } from '../test/fixtures';
import { compileGraph, confirmOverwrite, normalizeEntityInput, registerBuiltinCommands, sendToAgent, suggestName } from './builtin';
import { resetConnectForTests, useConnect } from '../launcher/connect';
import { DIVIDER, MENUS, MENU_CHECKS } from './menus';
import { AUTO_COLLAPSE_STORAGE_KEY, resetBottomPanelForTests, useBottomPanel } from '../layout/autoCollapse';
import { resetTerminalsForTests, useTerminalUi } from '../terminal/terminals';
import { ENABLED_STORAGE_KEY, resetPreviewUiForTests, usePreviewUi } from '../panels/preview/previewState';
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
  resetTerminalsForTests();
  resetPreviewUiForTests();
  resetBottomPanelForTests();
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
    expect(byKey.get('Ctrl+Shift+Y')).toBe('view.agent'); // M5: the Agent panel moved from Ctrl+`
    expect(byKey.get('Ctrl+`')).toBe('view.terminal');
    expect(byKey.get('Ctrl+Shift+`')).toBe('terminal.new');
    expect(byKey.get('Ctrl+Shift+M')).toBe('view.problems');
    expect(byKey.get('Ctrl+/')).toBe('help.shortcuts');
    expect(byKey.get('Ctrl+N')).toBe('file.newGraph');
  });

  it('no two global commands share a key (M5: Ctrl+` is only the terminal)', () => {
    const seen = new Map<string, string>();
    for (const c of getCommands()) {
      if (c.keyScope === 'canvas') continue;
      for (const k of ([] as string[]).concat(c.keys ?? [])) {
        expect(seen.get(k), `${k}: ${c.id} and ${seen.get(k)}`).toBeUndefined();
        seen.set(k, c.id);
      }
    }
  });

  it('View lists Terminal and New terminal after the panels (M5)', () => {
    const view = MENUS.find((m) => m.id === 'view')!.items;
    expect(view).toContain('view.terminal');
    expect(view.indexOf('terminal.new')).toBe(view.indexOf('view.terminal') + 1);
    expect(view.indexOf('view.terminal')).toBeGreaterThan(view.indexOf('view.welcome'));
    expect(getCommand('view.terminal')!.title).toBe('Terminal');
    expect(getCommand('terminal.new')!.title).toBe('New terminal');
  });

  it('the command palette toggles the terminal screen reader mode (a11y, M5)', async () => {
    const cmd = getCommand('terminal.screenReader')!;
    expect(cmd.title).toBe('Toggle terminal screen reader mode');
    expect(cmd.keys).toBeUndefined();
    expect(useTerminalUi.getState().screenReader).toBe(false);
    await runCommand('terminal.screenReader');
    expect(useTerminalUi.getState().screenReader).toBe(true);
    await runCommand('terminal.screenReader');
    expect(useTerminalUi.getState().screenReader).toBe(false);
  });

  it('View → Simple view: a checkable item before Phone layout… and Reset layout, on while the project shows the simple view (no key)', async () => {
    const view = MENUS.find((m) => m.id === 'view')!.items;
    expect(view.slice(view.indexOf('view.simple')).slice(0, 3)).toEqual(['view.simple', 'view.phoneLayout', 'view.resetLayout']);
    const cmd = getCommand('view.simple')!;
    expect(cmd).toMatchObject({ title: 'Simple view', category: 'View' });
    expect(cmd.keys).toBeUndefined();
    resetViewForTests();
    expect(isCommandEnabled(cmd)).toBe(false); // not before the project's view is decided
    useView.setState({ view: 'full' });
    expect(MENU_CHECKS['view.simple'].checked()).toBe(false);
    expect(cmd.description).toMatch(/^Off/);
    await runCommand('view.simple');
    expect(useView.getState().view).toBe('simple');
    expect(MENU_CHECKS['view.simple'].checked()).toBe(true);
    expect(getCommand('view.simple')!.description).toMatch(/^On/);
    await runCommand('view.simple');
    expect(useView.getState().view).toBe('full');
    resetViewForTests();
  });

  it('View → Auto-collapse bottom panel: a checkable item after Reset layout that toggles the setting (no key)', async () => {
    const view = MENUS.find((m) => m.id === 'view')!.items;
    expect(view.indexOf('view.autoCollapseBottom')).toBe(view.indexOf('view.resetLayout') + 1);
    const cmd = getCommand('view.autoCollapseBottom')!;
    expect(cmd.title).toBe('Auto-collapse bottom panel');
    expect(cmd.category).toBe('View');
    expect(cmd.keys).toBeUndefined();
    expect(MENU_CHECKS['view.autoCollapseBottom'].checked()).toBe(false);
    // the palette says whether it is on (the menu shows a check)
    expect(cmd.description).toMatch(/^Off/);
    await runCommand('view.autoCollapseBottom');
    expect(useBottomPanel.getState().autoCollapse).toBe(true);
    expect(MENU_CHECKS['view.autoCollapseBottom'].checked()).toBe(true);
    expect(getCommand('view.autoCollapseBottom')!.description).toMatch(/^On/);
    expect(localStorage.getItem(AUTO_COLLAPSE_STORAGE_KEY)).toBe('1');
    await runCommand('view.autoCollapseBottom');
    expect(useBottomPanel.getState().autoCollapse).toBe(false);
    expect(localStorage.getItem(AUTO_COLLAPSE_STORAGE_KEY)).toBe('0');
  });

  it('every checkable menu item is a registered command in a menu', () => {
    const items = new Set(MENUS.flatMap((m) => m.items));
    for (const id of Object.keys(MENU_CHECKS)) {
      expect(getCommand(id), id).toBeDefined();
      expect(items.has(id), id).toBe(true);
    }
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

  it('Save / Compile flush pending editor text before they look at dirty state (Ctrl+S from the Source view)', async () => {
    const save = vi.fn(async () => ({ commit: null, message: '', written: [], deleted: [] }));
    const compile = vi.fn(async () => makeCompile('c1'));
    useStore.setState({ graphs: {}, nodeTypes: {}, save, compile, server: makeServerState({ agent: { connected: true, waiting: true } }) });
    useStore.getState().createGraph('main', makeGraph());
    useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, onDisk: true, dirty: false, conflict: true } } }));
    // the flusher makes 'main' dirty: only then does the conflict need confirming
    const off = useStore.getState().onBeforeSave(() => useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'typed' })));
    let p = runCommand('file.save');
    await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?'));
    await answerNextDialog('Overwrite');
    await p;
    expect(save).toHaveBeenCalledTimes(1);
    // (Overwrite settled that conflict; the file changed once more)
    useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, doc: s.graphs.main.base, dirty: false, conflict: true } } }));
    p = runCommand('run.compile');
    await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?'));
    await answerNextDialog('Cancel');
    await p;
    expect(compile).not.toHaveBeenCalled();
    off();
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

    it('Overwrite counts for the version it named: changed again while the question is open, it asks again', async () => {
      const save = vi.fn(async () => ({ commit: 'c', message: 'Save', written: [], deleted: [] }));
      withConflict();
      useStore.setState((s) => ({ save, graphs: { ...s.graphs, main: { ...s.graphs.main, baseText: 'theirs 1' } } }));
      const p = runCommand('file.save');
      await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
      const first = useUi.getState().localDialogs[0].id;
      useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, baseText: 'theirs 2' } } }));
      await answerNextDialog('Overwrite');
      await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.id).not.toBe(first));
      expect(save).not.toHaveBeenCalled();
      await answerNextDialog('Overwrite');
      await p;
      expect(save).toHaveBeenCalledTimes(1);
    });

    it('names deletes and project settings too; Cancel shows their notifications again', async () => {
      useStore.setState({
        graphs: {},
        nodeTypes: {},
        pendingDeletes: { graphs: ['voice'], nodes: [] },
        deletedDocs: { graphs: { voice: { base: makeGraph(), baseText: 'theirs', diagnostics: [], conflict: true } }, nodes: {} },
        hlg: makeHlg({ name: 'mine' }),
        hlgBase: makeHlg(),
        hlgDirty: true,
        hlgConflict: true,
      });
      const p = confirmOverwrite();
      await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
      const { markdown } = useUi.getState().localDialogs[0];
      expect(markdown).toContain('- graph `voice` (you deleted or renamed it)\n- project settings\n');
      expect(markdown).toContain('**Reload** or **Keep it**');
      await answerNextDialog('Cancel');
      expect(await p).toBe(false);
      expect(useUi.getState().toasts.map((t) => t.actions?.map((a) => a.label))).toEqual([
        ['Delete anyway', 'Keep it'],
        ['Reload', 'Keep mine'],
      ]);
    });

    it('a conflict found while saving is an error toast; nothing is called saved', async () => {
      useStore.setState({
        graphs: {},
        nodeTypes: {},
        save: async () => {
          throw new SaveConflictError([{ kind: 'graph', name: 'main', deletedHere: false, version: 'x' }]);
        },
      });
      expect(await runCommand('file.save')).toBe(false);
      expect(useUi.getState().toasts).toHaveLength(1);
      expect(useUi.getState().toasts[0]).toMatchObject({ level: 'error', message: expect.stringMatching(/graph "main"\nNothing was saved/) });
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
    // only the letter case differs → refused with a clear message (one file on macOS / Windows)
    p = runCommand('file.newGraph');
    await answerNextDialog('Create', 'TAKEN');
    expect(await p).toBe(false);
    expect(useUi.getState().toasts.at(-1)!.message).toBe('A graph named “taken” already exists (names are not case-sensitive).');
    useStore.getState().createGraph('synth/voice');
    p = runCommand('file.newGraph');
    await answerNextDialog('Create', 'Synth/pad');
    expect(await p).toBe(false);
    expect(useUi.getState().toasts.at(-1)!.message).toMatch(/folder “Synth” differs only in letter case from “synth”/);
  });

  it('New graph / New app graph / New node type refuse names Windows cannot store, saying why', async () => {
    vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    useStore.setState({ graphs: {}, nodeTypes: {} });
    let p = runCommand('file.newGraph');
    await answerNextDialog('Create', 'con');
    expect(await p).toBe(false);
    expect(useUi.getState().toasts.at(-1)!.message).toBe('“con” is a reserved device name on Windows — pick another name, so the project also opens there.');
    p = runCommand('file.newAppGraph');
    await answerNextDialog('Create', 'apps/visuals.');
    await p;
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', message: expect.stringMatching(/“visuals\.” ends with a dot, which Windows drops/) });
    p = runCommand('file.newNodeType');
    await answerNextDialog('Create', 'fx/PRN.v2');
    expect(await p).toBe(false);
    expect(useUi.getState().toasts.at(-1)!.message).toMatch(/“PRN\.v2” is a reserved device name on Windows/);
    expect(Object.keys(useStore.getState().graphs)).toEqual([]);
    expect(Object.keys(useStore.getState().nodeTypes)).toEqual([]);
  });

  it('new node type refuses case-only clashes too', async () => {
    vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    useStore.setState({ nodeTypes: {} });
    useStore.getState().createNodeType('ui/slider');
    const p = runCommand('file.newNodeType');
    await answerNextDialog('Create', 'UI/knob');
    expect(await p).toBe(false);
    expect(useUi.getState().toasts.at(-1)!.message).toMatch(/folder “UI” differs only in letter case from “ui”/);
  });

  it('New app graph… (file.newAppGraph) sits next to New graph and creates a graph with an App node', async () => {
    const file = MENUS.find((m) => m.id === 'file')!;
    expect(file.items.indexOf('file.newAppGraph')).toBe(file.items.indexOf('file.newGraph') + 1);
    expect(getCommand('file.newAppGraph')!.title).toBe('New app graph…');
    const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    useStore.setState({ graphs: {} });
    useStore.getState().createGraph('main');
    let p = runCommand('file.newAppGraph');
    await answerNextDialog('Create', 'apps/visuals.yml');
    await p;
    expect(useStore.getState().graphs['apps/visuals'].doc.nodes.map((n) => [n.id, n.type])).toEqual([['app', 'output']]);
    expect(openGraph).toHaveBeenCalledWith('apps/visuals');
    p = runCommand('file.newAppGraph');
    await answerNextDialog('Create', 'MAIN');
    await p;
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', message: 'A graph named “main” already exists (names are not case-sensitive).' });
    expect(useStore.getState().graphs.MAIN).toBeUndefined();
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

  it('compile without an agent: How to connect asks for the launcher; in the chat it comes by itself, unless an agent runs', async () => {
    vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    const terminal = { id: 't', title: '', kind: 'agent' as const, agent: 'claude' as const, shell: 'default' as const, cols: 80, rows: 24, running: true, createdAt: '2026-12-29T12:00:00.000Z' };
    const compile = async (patch: Parameters<typeof makeServerState>[0] = {}) => {
      resetUiForTests();
      resetConnectForTests();
      useStore.setState({ hlg: makeHlg(), server: makeServerState(patch), compile: vi.fn(async () => makeCompile('c1')) });
      await compileGraph();
      return useUi.getState().toasts;
    };
    resetViewForTests();
    useView.setState({ view: 'full' });
    const [full] = await compile();
    expect(useConnect.getState().request).toBeNull();
    full.actions![0].run();
    expect(workbench.showPanel).toHaveBeenCalledWith('agent');
    expect(useConnect.getState().request).toMatchObject({ focus: true });
    useView.setState({ view: 'simple' });
    const toasts = await compile();
    expect(toasts).toMatchObject([{ title: 'Waiting for an AI', message: 'The build starts once an AI is connected.' }]);
    expect(useConnect.getState().request).toMatchObject({ focus: false });
    await compile({ terminals: [terminal] });
    expect(useConnect.getState().request).toBeNull();
    resetViewForTests();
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
    useStore.setState({ compile, graphs: {}, activeGraph: null, server: makeServerState({ agent: { connected: true, waiting: true } }) });
    expect(isCommandEnabled(getCommand('run.compileActive')!)).toBe(false);
    useStore.getState().createGraph('synth', makeGraph());
    useStore.setState({ activeGraph: 'synth' });
    await runCommand('run.compileActive');
    expect(compile).toHaveBeenCalledWith('synth');
  });

  it('compile active graph is disabled while the focused tab shows a graph deleted / renamed outside halugraph', async () => {
    const compile = vi.fn(async () => makeCompile('c1'));
    // the tab stays ("Graph not found") and stays the active editor, but the graph is gone
    useStore.setState({ compile, graphs: {}, activeGraph: 'examples/hello-button', server: makeServerState({ agent: { connected: true, waiting: true } }) });
    expect(isCommandEnabled(getCommand('run.compileActive')!)).toBe(false);
    await runCommand('run.compileActive');
    expect(compile).not.toHaveBeenCalled();
  });

  describe('compileGraph(graph) — the "Compile this graph" buttons (toolbar, Inspector)', () => {
    it('compiles exactly that graph (not the active one) and warns without an agent', async () => {
      const compile = vi.fn(async () => makeCompile('c1', { graph: 'synth' }));
      useStore.setState({ compile, activeGraph: 'other', server: makeServerState() });
      expect(await compileGraph('synth')).toBe(true);
      expect(compile).toHaveBeenCalledWith('synth');
      expect(useUi.getState().toasts[0]).toMatchObject({ level: 'warning', title: 'Waiting for an agent' });
      expect(useStore.getState().activeGraph).toBe('other');
    });

    it('does not warn with a connected agent', async () => {
      useStore.setState({ compile: vi.fn(async () => makeCompile('c1')), server: makeServerState({ agent: { connected: true, waiting: true } }) });
      expect(await compileGraph('main')).toBe(true);
      expect(useUi.getState().toasts).toHaveLength(0);
    });

    it('asks before overwriting docs changed on disk (same dialog as Save / F5); Cancel does not compile', async () => {
      const compile = vi.fn(async () => makeCompile('c1'));
      useStore.setState({ graphs: {}, nodeTypes: {}, compile, server: makeServerState({ agent: { connected: true, waiting: true } }) });
      useStore.getState().createGraph('main', makeGraph());
      useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, onDisk: true, conflict: true } } }));
      let p = compileGraph('main');
      await answerNextDialog('Cancel');
      expect(await p).toBe(false);
      expect(compile).not.toHaveBeenCalled();
      p = compileGraph('main');
      await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?'));
      await answerNextDialog('Overwrite');
      expect(await p).toBe(true);
      expect(compile).toHaveBeenCalledWith('main');
    });

    it('reports a failure with its hint as an error toast and never throws', async () => {
      const err = Object.assign(new Error('no output node'), { hint: 'Add an App node' });
      useStore.setState({ compile: vi.fn(async () => Promise.reject(err)), server: makeServerState() });
      await expect(compileGraph('main')).resolves.toBe(false);
      expect(useUi.getState().toasts[0]).toMatchObject({ level: 'error', title: 'Compile', message: 'no output node\nAdd an App node' });
    });

    it('F5 (run.compile) still compiles the MAIN graph whatever is active', async () => {
      const compile = vi.fn(async () => makeCompile('c1'));
      useStore.setState({ compile, activeGraph: 'synth', server: makeServerState({ agent: { connected: true, waiting: true } }) });
      await runCommand('run.compile');
      expect(compile).toHaveBeenCalledWith(undefined);
    });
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
    useStore.setState({ hlg: makeHlg({ main: 'start' }), server: makeServerState() });
    await runCommand('file.openMain');
    expect(openGraph).toHaveBeenCalledWith('start');
    await runCommand('help.docs');
    expect(openDocs).toHaveBeenCalled();
    await runCommand('run.openPreview');
    expect(open).toHaveBeenCalledWith('http://127.0.0.1:4747/preview/latest/', '_blank', 'noopener');
  });

  it('run.togglePreview is disabled until there is a build to preview, like the toolbar toggle (no silent, invisible switch)', async () => {
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    const cmd = () => getCommand('run.togglePreview')!;
    // no server state, no compiles, only a running / failed one: nothing the Preview could show
    expect(isCommandEnabled(cmd())).toBe(false);
    for (const compiles of [[], [makeCompile('c2', { state: 'running' }), makeCompile('c1', { state: 'failed' })]]) {
      useStore.setState({ server: makeServerState({ compiles }) });
      expect(isCommandEnabled(cmd())).toBe(false);
      await expect(runCommand('run.togglePreview')).resolves.toBe(false);
      expect(usePreviewUi.getState().enabled).toBe(true);
      expect(localStorage.getItem(ENABLED_STORAGE_KEY)).toBeNull();
    }
    expect(showPanel).not.toHaveBeenCalled();
    // a preview base that is not http(s): the panel shows no frame and no usable toggle either
    useStore.setState({
      server: makeServerState({ project: { ...makeServerState().project, previewBaseUrl: 'javascript:alert(1)//' }, compiles: [makeCompile('c1', { state: 'succeeded', previewUrl: '/preview/c1/' })] }),
    });
    expect(isCommandEnabled(cmd())).toBe(false);
    // a succeeded build: enabled
    useStore.setState({ server: makeServerState({ compiles: [makeCompile('c1', { state: 'succeeded', previewUrl: '/preview/c1/' })] }) });
    expect(isCommandEnabled(cmd())).toBe(true);
  });

  it('run.togglePreview turns the Preview off / on and shows its panel', async () => {
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    useStore.setState({ server: makeServerState({ compiles: [makeCompile('c1', { state: 'succeeded', previewUrl: '/preview/c1/' })] }) });
    expect(getCommand('run.togglePreview')).toMatchObject({ title: 'Turn preview off / on', category: 'Run' });
    expect(getCommand('run.togglePreview')!.keys).toBeUndefined();
    expect(isCommandEnabled(getCommand('run.togglePreview')!)).toBe(true);
    expect(usePreviewUi.getState().enabled).toBe(true);
    await runCommand('run.togglePreview');
    expect(usePreviewUi.getState().enabled).toBe(false);
    expect(localStorage.getItem(ENABLED_STORAGE_KEY)).toBe('0');
    expect(showPanel.mock.calls).toEqual([['preview']]);
    await runCommand('run.togglePreview');
    expect(usePreviewUi.getState().enabled).toBe(true);
    expect(localStorage.getItem(ENABLED_STORAGE_KEY)).toBe('1');
    expect(showPanel.mock.calls).toEqual([['preview'], ['preview']]);
  });

  it('the Run menu lists Turn preview off / on right after Open preview in new tab', () => {
    const run = MENUS.find((m) => m.id === 'run')!.items;
    expect(run.indexOf('run.togglePreview')).toBe(run.indexOf('run.openPreview') + 1);
  });

  describe('sendToAgent — every "message the agent" button saves unsaved edits first (spec §7.2)', () => {
    // the agent reads the files: it must see what the artist sees, and its edits then find clean docs,
    // which reload instead of turning into "changed on disk" conflicts
    const dirtyMain = () => {
      useStore.setState({ graphs: {}, nodeTypes: {} });
      useStore.getState().createGraph('main', makeGraph());
      useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, onDisk: true } } }));
      useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'unsaved' }));
    };

    it('saves (flushing editor text first), then sends', async () => {
      const order: string[] = [];
      const save = vi.fn(async () => {
        order.push(`save:${useStore.getState().graphs.main.doc.description}`);
        return { commit: 'c', message: 'Save', written: [], deleted: [] };
      });
      const sendAgentMessage = vi.fn(async () => void order.push('send'));
      useStore.setState({ graphs: {}, nodeTypes: {}, save, sendAgentMessage });
      useStore.getState().createGraph('main', makeGraph());
      useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, onDisk: true, dirty: false } } }));
      const off = useStore.getState().onBeforeSave(() => useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'typed' })));
      expect(await sendToAgent('make it louder', { graph: 'main', nodes: ['osc1'] })).toBe(true);
      expect(order).toEqual(['save:typed', 'send']);
      expect(sendAgentMessage).toHaveBeenCalledWith('make it louder', { graph: 'main', nodes: ['osc1'] });
      off();
    });

    it('nothing unsaved: no save (no empty commit), just the message', async () => {
      const save = vi.fn(async () => ({ commit: null, message: '', written: [], deleted: [] }));
      const sendAgentMessage = vi.fn(async () => {});
      useStore.setState({ graphs: {}, nodeTypes: {}, save, sendAgentMessage });
      expect(await sendToAgent('hi')).toBe(true);
      expect(save).not.toHaveBeenCalled();
      expect(sendAgentMessage).toHaveBeenCalledWith('hi', undefined);
    });

    it('asks before overwriting docs changed on disk; Cancel sends nothing and saves nothing', async () => {
      const save = vi.fn(async () => ({ commit: 'c', message: 'Save', written: [], deleted: [] }));
      const sendAgentMessage = vi.fn(async () => {});
      dirtyMain();
      useStore.setState((s) => ({ save, sendAgentMessage, graphs: { ...s.graphs, main: { ...s.graphs.main, conflict: true } } }));
      let p = sendToAgent('hi');
      await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?'));
      await answerNextDialog('Cancel');
      expect(await p).toBe(false);
      expect(save).not.toHaveBeenCalled();
      expect(sendAgentMessage).not.toHaveBeenCalled();
      p = sendToAgent('hi');
      await answerNextDialog('Overwrite');
      expect(await p).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
      expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    });

    it('a failed save sends nothing (the error is thrown to the caller)', async () => {
      const sendAgentMessage = vi.fn(async () => {});
      dirtyMain();
      useStore.setState({
        sendAgentMessage,
        save: async () => {
          throw new Error('git commit failed');
        },
      });
      await expect(sendToAgent('hi')).rejects.toThrow('git commit failed');
      expect(sendAgentMessage).not.toHaveBeenCalled();
    });

    it('(agent compiles) passes the origin of a generated message; a typed message has none (spec §7.2)', async () => {
      const sendAgentMessage = vi.fn(async () => {});
      useStore.setState({ graphs: {}, nodeTypes: {}, sendAgentMessage });
      expect(await sendToAgent('Please fix these problems', { graph: 'main' }, 'problems')).toBe(true);
      expect(sendAgentMessage).toHaveBeenLastCalledWith('Please fix these problems', { graph: 'main' }, 'problems');
      expect(await sendToAgent('Please review node "osc1"', { graph: 'main', nodes: ['osc1'] }, 'review')).toBe(true);
      expect(sendAgentMessage).toHaveBeenLastCalledWith('Please review node "osc1"', { graph: 'main', nodes: ['osc1'] }, 'review');
      // typed: exactly two arguments, so the server never sees an origin
      expect(await sendToAgent('make it pink and compile', { graph: 'main' })).toBe(true);
      expect(sendAgentMessage).toHaveBeenLastCalledWith('make it pink and compile', { graph: 'main' });
    });

    it('(agent compiles) confirmOverwrite is the shared Overwrite / Cancel question (exported for Save and compile again)', async () => {
      dirtyMain();
      expect(await confirmOverwrite()).toBe(true); // no conflict: nothing to ask
      useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, conflict: true } } }));
      let p = confirmOverwrite();
      await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?'));
      expect(useUi.getState().localDialogs[0].markdown).toContain('graph `main`');
      await answerNextDialog('Cancel');
      expect(await p).toBe(false);
      p = confirmOverwrite();
      await answerNextDialog('Overwrite');
      expect(await p).toBe(true);
    });

    it('the agent.message command saves first too', async () => {
      const order: string[] = [];
      dirtyMain();
      useStore.setState({
        save: vi.fn(async () => (order.push('save'), { commit: 'c', message: 'Save', written: [], deleted: [] })),
        sendAgentMessage: vi.fn(async () => void order.push('send')),
        activeGraph: 'main',
      });
      const p = runCommand('agent.message');
      await answerNextDialog('Send', 'make it louder');
      await p;
      expect(order).toEqual(['save', 'send']);
    });
  });

  it('message the agent sends text with graph context', async () => {
    const sendAgentMessage = vi.fn(async () => {});
    useStore.setState({ graphs: {}, nodeTypes: {} });
    useStore.getState().createGraph('main', makeGraph());
    useStore.setState((s) => ({
      sendAgentMessage,
      activeGraph: 'main',
      selection: { graph: 'main', nodes: ['osc1'], edges: [] },
      graphs: { ...s.graphs, main: { ...s.graphs.main, onDisk: true, dirty: false } },
    }));
    const p = runCommand('agent.message');
    await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.markdown).toContain('Context: graph `main`, nodes `osc1`'));
    await answerNextDialog('Send', 'make it louder');
    await p;
    expect(sendAgentMessage).toHaveBeenCalledWith('make it louder', { graph: 'main', nodes: ['osc1'] });
  });

  it('message the agent: a graph deleted / renamed outside halugraph (its tab still focused) is not the context', async () => {
    const sendAgentMessage = vi.fn(async () => {});
    useStore.setState({ graphs: {}, nodeTypes: {}, sendAgentMessage, activeGraph: 'examples/hello-button', selection: { graph: null, nodes: [], edges: [] } });
    const p = runCommand('agent.message');
    await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
    expect(useUi.getState().localDialogs[0].markdown).not.toContain('hello-button');
    await answerNextDialog('Send', 'rename it back');
    await p;
    expect(sendAgentMessage).toHaveBeenCalledWith('rename it back', undefined);
  });

  it('(chat first) Help has the Tutorial (the guide in the chat) and, after it, the Hands-on tour', () => {
    const help = MENUS.find((m) => m.id === 'help')!.items;
    expect(help.slice(0, 2)).toEqual(['help.tutorial', 'help.tour']);
  });

  it('(tracked prompts) sendToAgent passes keep: false on', async () => {
    const sendAgentMessage = vi.fn(async () => {});
    useStore.setState({ sendAgentMessage });
    await sendToAgent('secret', undefined, undefined, false);
    expect(sendAgentMessage).toHaveBeenCalledWith('secret', undefined, undefined, false);
  });

  it.each([
    [{ choice: 'on', files: 0 }, true],
    [{ choice: 'on', files: 0, problem: 'disk-full' }, true],
    [{ choice: 'on', files: 0, problem: 'full' }, false],
    [{ choice: 'off', files: 1 }, false],
    [{ choice: 'unset', files: 0 }, false],
    [undefined, false],
  ] as const)('(tracked prompts) the message dialog says it is stored: %j → %s', async (conversation, said) => {
    useStore.setState({ server: makeServerState(conversation ? { conversation: { ...conversation } } : {}) });
    const p = runCommand('agent.message');
    await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
    expect(useUi.getState().localDialogs[0].markdown.includes('This message is stored with the project.')).toBe(said);
    await answerNextDialog('Cancel');
    await p;
  });

  describe('message the agent: the typed text is never lost (agent.message)', () => {
    const conflictedMain = (patch: Partial<ReturnType<typeof useStore.getState>> = {}) => {
      useStore.setState({ graphs: {}, nodeTypes: {} });
      useStore.getState().createGraph('main', makeGraph());
      useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'unsaved' }));
      useStore.setState((s) => ({ ...patch, graphs: { ...s.graphs, main: { ...s.graphs.main, onDisk: true, conflict: true } } }));
    };

    it('Cancel on "Overwrite changes on disk?" sends nothing, saves nothing, and opens the message again with the text', async () => {
      const save = vi.fn(async () => ({ commit: 'c', message: 'Save', written: [], deleted: [] }));
      const sendAgentMessage = vi.fn(async () => {});
      conflictedMain({ save, sendAgentMessage });
      const p = runCommand('agent.message');
      await answerNextDialog('Send', '  make it louder\nand purple  ');
      await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?'));
      await answerNextDialog('Cancel');
      await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Message the agent'));
      const again = useUi.getState().localDialogs[0];
      expect(again.input).toMatchObject({ multiline: true, default: '  make it louder\nand purple  ' });
      expect(again.markdown).toMatch(/Not sent/);
      expect(save).not.toHaveBeenCalled();
      expect(sendAgentMessage).not.toHaveBeenCalled();
      // send again, this time overwriting
      await answerNextDialog('Send', '  make it louder\nand purple  ');
      await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?'));
      await answerNextDialog('Overwrite');
      await p;
      expect(save).toHaveBeenCalledTimes(1);
      expect(sendAgentMessage).toHaveBeenCalledWith('make it louder\nand purple', undefined);
      expect(useUi.getState().localDialogs).toHaveLength(0);
    });

    it('a failed save or send reports the error and opens the message again with the text; Cancel there discards it', async () => {
      const sendAgentMessage = vi.fn(async () => {});
      conflictedMain({
        sendAgentMessage,
        save: async () => {
          throw new Error('git commit failed');
        },
      });
      useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, conflict: false } } }));
      const p = runCommand('agent.message');
      await answerNextDialog('Send', 'make it louder');
      await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.input?.default).toBe('make it louder'));
      expect(useUi.getState().localDialogs[0].markdown).toContain('git commit failed');
      expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', title: 'Could not message the agent', message: 'git commit failed' });
      expect(sendAgentMessage).not.toHaveBeenCalled();
      await answerNextDialog('Cancel');
      await p;
      expect(useUi.getState().localDialogs).toHaveLength(0);
      expect(sendAgentMessage).not.toHaveBeenCalled();
    });
  });

  it('about escapes characters that would break its markdown table', async () => {
    useStore.setState({ hlg: makeHlg({ name: 'a | b\nc', main: 'm`x' }), server: makeServerState({ project: { ...makeServerState().project, root: '/tmp/x|y' } }) });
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

  it('(M7) about shows the public address of a project on halugraph.com, not the server inside the workspace', async () => {
    const { makeHosted, makeProject } = await import('../test/fixtures');
    useStore.setState({ hlg: makeHlg(), server: makeServerState({ project: makeProject({ url: 'http://127.0.0.1:41234/', hosted: makeHosted() }) }) });
    const p = runCommand('help.about');
    await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
    const md = useUi.getState().localDialogs[0].markdown;
    expect(md).toContain('| Address | https://halugraph.com/skmp/my-synth/ |');
    expect(md).not.toContain('127.0.0.1');
    await answerNextDialog('OK');
    await p;
  });

  it('about shows a dialog with the project info', async () => {
    useStore.setState({ hlg: makeHlg({ name: 'Grüße ✨' }), server: makeServerState() });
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

describe('(installers) File → Stop halugraph… (spec §7.7, §14.5)', () => {
  it('a File command at the end of the File menu, only in local mode with a loaded project; off once stopped', async () => {
    const fixtures = await import('../test/fixtures');
    const menus = await import('./menus');
    const stop = await import('./stop');
    stop.resetStoppedForTests();
    const cmd = getCommand('file.stopHalugraph')!;
    expect(cmd).toMatchObject({ title: 'Stop halugraph…', category: 'File' });
    expect(cmd.keys).toBeUndefined();
    const file = MENUS.find((m) => m.id === 'file')!;
    const byId = new Map(getCommands().map((c) => [c.id, c]));
    expect(menus.shownMenuItems(file.items, byId)).not.toContain('file.stopHalugraph'); // not loaded yet
    useStore.setState({ server: fixtures.makeServerState() });
    expect(menus.shownMenuItems(file.items, byId).slice(-3)).toEqual(['attachments.cleanup', DIVIDER, 'file.stopHalugraph']);
    expect(isCommandEnabled(cmd)).toBe(true);
    stop.useStopped.setState({ stopped: { root: '/r', disconnected: false } });
    expect(isCommandEnabled(cmd)).toBe(false);
    stop.resetStoppedForTests();
    useStore.setState({ server: fixtures.makeServerState({ project: fixtures.makeProject({ hosted: fixtures.makeHosted() }) }) });
    const cloud = menus.shownMenuItems(file.items, byId);
    expect(cloud).not.toContain('file.stopHalugraph');
    expect(cloud[cloud.length - 1]).toBe('cloud.restartWorkspace');
  });

  it('running it asks first (the confirmation of stop.ts)', async () => {
    const fixtures = await import('../test/fixtures');
    useStore.setState({ server: fixtures.makeServerState() });
    const run = runCommand('file.stopHalugraph');
    await answerNextDialog('Cancel');
    expect(await run).toBe(true);
    expect(useUi.getState().localDialogs).toEqual([]);
  });
});

describe('push, pull and the cloud commands (M7, spec §13.6, §13.8)', () => {
  // imported here: the git and cloud state are only touched by these tests
  const load = async () => ({
    git: await import('../git/state'),
    fixtures: await import('../test/fixtures'),
    menus: await import('./menus'),
  });

  it('git.push and git.pull exist, have no default keys and need git, a repository and a commit', async () => {
    const { git, fixtures } = await load();
    git.resetGitForTests();
    expect(getCommand('git.push')).toMatchObject({ title: 'Push', category: 'Git' });
    expect(getCommand('git.pull')).toMatchObject({ title: 'Pull and merge', category: 'Git' });
    expect(getCommand('git.push')!.keys).toBeUndefined();
    expect(getCommand('git.pull')!.keys).toBeUndefined();
    expect(isCommandEnabled(getCommand('git.push')!)).toBe(true); // not known yet: a click explains
    git.useGit.setState({ info: null, error: { code: 'no-git', status: 409, message: 'git is not installed' } });
    expect(isCommandEnabled(getCommand('git.push')!)).toBe(false);
    expect(isCommandEnabled(getCommand('git.pull')!)).toBe(false);
    git.useGit.setState({ info: fixtures.makeGitRemoteInfo({ repoRoot: null, head: null }), error: null });
    expect(isCommandEnabled(getCommand('git.push')!)).toBe(false);
    git.useGit.setState({ info: fixtures.makeGitRemoteInfo(), error: null, running: fixtures.makeGitOperation() });
    expect(isCommandEnabled(getCommand('git.push')!)).toBe(false);
    git.useGit.setState({ running: null });
    expect(isCommandEnabled(getCommand('git.push')!)).toBe(true);
    git.resetGitForTests();
  });

  it('File menu: Push after Save; Download .zip, Dashboard and Restart workspace only in the cloud, without a dangling divider locally', async () => {
    const { fixtures, menus } = await load();
    const file = MENUS.find((m) => m.id === 'file')!;
    expect(file.items.indexOf('git.push')).toBe(file.items.indexOf('file.saveWithMessage') + 1);
    const byId = new Map(getCommands().map((c) => [c.id, c]));
    const local = menus.shownMenuItems(file.items, byId);
    expect(local).not.toContain('cloud.dashboard');
    expect(local).not.toContain('cloud.restartWorkspace');
    expect(local).not.toContain('cloud.downloadZip');
    expect(local[local.length - 1]).toBe('attachments.cleanup');
    // *(M7, zip)* local mode's File menu is exactly what it was before Download .zip (spec §13.15: cloud only)
    expect(local).toEqual([
      'file.newGraph',
      'file.newAppGraph',
      'file.newNodeType',
      DIVIDER,
      'file.quickOpen',
      'file.openMain',
      DIVIDER,
      'file.save',
      'file.saveWithMessage',
      'git.push',
      DIVIDER,
      'attachments.cleanup',
    ]);
    expect(isCommandEnabled(getCommand('cloud.dashboard')!)).toBe(false);
    useStore.setState({ server: fixtures.makeServerState({ project: fixtures.makeProject({ hosted: fixtures.makeHosted() }) }) });
    const cloud = menus.shownMenuItems(file.items, byId);
    expect(cloud.slice(-4)).toEqual([DIVIDER, 'cloud.downloadZip', 'cloud.dashboard', 'cloud.restartWorkspace']);
    expect(isCommandEnabled(getCommand('cloud.dashboard')!)).toBe(true);
    expect(getCommand('cloud.dashboard')!.title).toBe('Dashboard');
  });

  it('(M7) once the cloud session ended, Push, Pull, Restart workspace and New terminal are off (they would fail); Save is not', async () => {
    const { git, fixtures } = await load();
    const session = await import('../cloud/session');
    try {
      git.useGit.setState({ info: fixtures.makeGitRemoteInfo(), error: null, running: null });
      useStore.setState({ server: fixtures.makeServerState({ project: fixtures.makeProject({ hosted: fixtures.makeHosted(), terminal: { available: true } }) }) });
      const off = ['git.push', 'git.pull', 'cloud.restartWorkspace', 'terminal.new'];
      for (const id of off) expect(isCommandEnabled(getCommand(id)!), id).toBe(true);
      session.reportSessionEnd('signed-out');
      for (const id of off) expect(isCommandEnabled(getCommand(id)!), id).toBe(false);
      // saving works again once the user signed in in another tab (docs/user/cloud.md); the dashboard link always works
      expect(isCommandEnabled(getCommand('file.save')!)).toBe(true);
      expect(isCommandEnabled(getCommand('cloud.dashboard')!)).toBe(true);
    } finally {
      session.resetCloudSessionForTests();
      git.resetGitForTests();
    }
  });

  it('(Publishing, spec §13.13) cloud.publish "Publish…": File menu before Dashboard, only where the gateway publishes; off with a problem, while a publish runs and after the session ended', async () => {
    const { fixtures, menus } = await load();
    const session = await import('../cloud/session');
    const usage = await import('../cloud/usage');
    const publish = await import('../cloud/publish');
    const file = MENUS.find((m) => m.id === 'file')!;
    // *(M7, zip)* Publish…, then Download project as .zip…, then Dashboard
    expect(file.items.indexOf('cloud.publish')).toBe(file.items.indexOf('cloud.downloadZip') - 1);
    expect(file.items.indexOf('cloud.downloadZip')).toBe(file.items.indexOf('cloud.dashboard') - 1);
    expect(getCommand('cloud.publish')).toMatchObject({ title: 'Publish…', category: 'File' });
    expect(getCommand('cloud.publish')!.keys).toBeUndefined();
    const byId = new Map(getCommands().map((c) => [c.id, c]));
    const info = { domain: 'halugraph.cc', siteUrl: 'https://skmp.halugraph.cc/', maxSites: 10, maxSiteBytes: 100 * 2 ** 20, maxSiteFiles: 5000, usedBytes: 0, sites: [] };
    try {
      expect(menus.shownMenuItems(file.items, byId)).not.toContain('cloud.publish'); // local mode
      window.history.replaceState(null, '', '/skmp/my-synth/');
      useStore.setState({ server: fixtures.makeServerState({ project: fixtures.makeProject({ hosted: fixtures.makeHosted({ publishUrl: 'https://skmp.halugraph.cc/my-synth/' }) }) }) });
      expect(menus.shownMenuItems(file.items, byId)).not.toContain('cloud.publish'); // HostedInfo alone never decides
      usage.useCloudMe.setState({ me: fixtures.makeCloudMe({ publish: info }), error: null });
      expect(menus.shownMenuItems(file.items, byId).slice(-5)).toEqual([DIVIDER, 'cloud.publish', 'cloud.downloadZip', 'cloud.dashboard', 'cloud.restartWorkspace']);
      expect(isCommandEnabled(getCommand('cloud.publish')!)).toBe(true);
      await runCommand('cloud.publish');
      expect(publish.usePublish.getState().open).toBe(true);
      publish.closePublishDialog();
      usage.useCloudMe.setState({ me: fixtures.makeCloudMe({ publish: { ...info, problem: { code: 'not-allowed' as const, text: 'x' } } }) });
      expect(isCommandEnabled(getCommand('cloud.publish')!)).toBe(false);
      usage.useCloudMe.setState({ me: fixtures.makeCloudMe({ publish: info }) });
      publish.usePublish.setState({ running: { slug: 'my-synth', opId: 'o', progress: null } });
      expect(isCommandEnabled(getCommand('cloud.publish')!)).toBe(false);
      publish.resetPublishForTests();
      expect(isCommandEnabled(getCommand('cloud.publish')!)).toBe(true);
      session.reportSessionEnd('signed-out');
      expect(isCommandEnabled(getCommand('cloud.publish')!)).toBe(false);
    } finally {
      window.history.replaceState(null, '', '/');
      session.resetCloudSessionForTests();
      usage.resetCloudMeForTests();
      publish.resetPublishForTests();
    }
  });

  it('(M7, zip; spec §13.15) cloud.downloadZip "Download project as .zip…": no key, hosted pages only (the meta or hosted), off after the session ended', async () => {
    const { fixtures, menus } = await load();
    const session = await import('../cloud/session');
    const file = MENUS.find((m) => m.id === 'file')!;
    const byId = new Map(getCommands().map((c) => [c.id, c]));
    const cmd = getCommand('cloud.downloadZip')!;
    expect(cmd).toMatchObject({ title: 'Download project as .zip…', category: 'File' });
    expect(cmd.keys).toBeUndefined();
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'halugraph-storage-scope');
    meta.setAttribute('content', '1234567.p1');
    try {
      // local: no storage-scope meta, no hosted → invisible (menus, palette, keys)
      expect(menus.shownMenuItems(file.items, byId)).not.toContain('cloud.downloadZip');
      expect(isCommandEnabled(cmd)).toBe(false);
      // the gateway's meta alone (the project not loaded yet, or hosted left out by the workspace) → visible
      document.head.appendChild(meta);
      expect(menus.shownMenuItems(file.items, byId)).toContain('cloud.downloadZip');
      expect(isCommandEnabled(cmd)).toBe(true);
      meta.remove();
      useStore.setState({ server: fixtures.makeServerState({ project: fixtures.makeProject({ hosted: fixtures.makeHosted() }) }) });
      expect(menus.shownMenuItems(file.items, byId)).toContain('cloud.downloadZip');
      expect(isCommandEnabled(cmd)).toBe(true);
      session.reportSessionEnd('signed-out');
      expect(isCommandEnabled(cmd)).toBe(false);
    } finally {
      meta.remove();
      session.resetCloudSessionForTests();
    }
  });

  it('shownMenuItems collapses dividers around hidden items', async () => {
    const { menus } = await load();
    const cmd = (id: string, visible = true) => [id, { id, title: id, category: 'x', run: () => {}, visible: () => visible }] as const;
    const byId = new Map([cmd('a'), cmd('b', false), cmd('c'), cmd('d', false)]);
    expect(menus.shownMenuItems([DIVIDER, 'b', DIVIDER, 'a', DIVIDER, DIVIDER, 'b', DIVIDER, 'c', DIVIDER, 'd', 'zz'], byId)).toEqual(['a', DIVIDER, 'c']);
    expect(menus.shownMenuItems(['b', DIVIDER, 'd'], byId)).toEqual([]);
  });
});
