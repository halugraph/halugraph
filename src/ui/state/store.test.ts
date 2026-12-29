import type { AssetInfo, CompileRecord, Diagnostic, GraphDoc, ProjectContext } from '../../shared/types';
import { ApiRequestError } from '../api/client';
import {
  T0,
  flushPromises,
  makeAll,
  makeCompile,
  makeDialog,
  makeFakeApi,
  makeFakeWs,
  makeGraph,
  makeNode,
  makeNodeType,
  makeServerState,
  makeTask,
  makeHlg,
} from '../test/fixtures';
import { onUiEvent } from './events';
import { liveActiveGraph } from './selectors';
import { UNLINK_GRACE_MS, createAppStore, type StoreDeps } from './store';
import { WS_CLOSE_ACCESS_REMOVED, WS_CLOSE_SIGNED_OUT, WS_CLOSE_WORKSPACE_STOPPING } from '../../shared/api';
import { reportSessionEnd, resetCloudSessionForTests, setSessionProbeForTests, useCloudSession } from '../cloud/session';

const setDesc = (d: string) => (g: GraphDoc): GraphDoc => ({ ...g, description: d });

function setup(opts: { api?: Parameters<typeof makeFakeApi>[0]; validate?: StoreDeps['validate'] } = {}) {
  const api = makeFakeApi(opts.api);
  const ws = makeFakeWs();
  const notify = vi.fn(() => 'toast-id');
  const validate = vi.fn(opts.validate ?? ((): Diagnostic[] => []));
  let now = 10_000;
  let onReconnect: (() => void) | undefined;
  let sessionCheck: ((code: number | null, opened: boolean) => boolean | Promise<boolean>) | undefined;
  const connectWs = vi.fn((o: { onReconnect?: () => void; sessionCheck?: (code: number | null, opened: boolean) => boolean | Promise<boolean> }) => {
    onReconnect = o.onReconnect;
    sessionCheck = o.sessionCheck;
    return ws.conn;
  });
  const store = createAppStore({ api, connectWs, notify, validate, now: () => now, validationDelay: 100 });
  return {
    store,
    api,
    ws,
    notify,
    validate,
    connectWs,
    advance: (ms: number) => {
      now += ms;
    },
    reconnect: () => onReconnect?.(),
    /** The UI socket closed (as the real connectWs reports it): resolves the store's verdict (true = stop for good). */
    socketClosed: async (code: number | null, opened = true) => (sessionCheck ? await sessionCheck(code, opened) : false),
  };
}

async function ready(opts: Parameters<typeof setup>[0] = {}) {
  const t = setup(opts);
  await t.store.getState().init();
  return t;
}

const all2 = () =>
  makeAll(
    {
      main: makeGraph([makeNode('app', 'output'), makeNode('sub1', 'subgraph', { graph: 'lib/voice' })]),
      'lib/voice': makeGraph([makeNode('btn', 'ui/button')]),
    },
    { 'ui/button': makeNodeType(), 'ui/label': makeNodeType() },
  );

describe('init', () => {
  it('loads docs, history and state, then connects the websocket', async () => {
    const { store, api, connectWs } = setup({
      api: {
        getAll: async () => all2(),
        history: async () => ({ commits: [{ sha: 's', short: 's', message: 'm', author: 'a', date: T0 }] }),
        getState: async () => makeServerState({ head: 'fff' }),
      },
    });
    expect(store.getState().ready).toBe(false);
    await store.getState().init();
    const s = store.getState();
    expect(s.ready).toBe(true);
    expect(s.loadError).toBeNull();
    expect(Object.keys(s.graphs).sort()).toEqual(['lib/voice', 'main']);
    expect(s.graphs.main).toMatchObject({ name: 'main', dirty: false, conflict: false, past: [], future: [] });
    expect(s.graphs.main.doc).toBe(s.graphs.main.base);
    expect(Object.keys(s.nodeTypes).sort()).toEqual(['ui/button', 'ui/label']);
    expect(s.hlg).toEqual(makeHlg());
    expect(s.hlgDirty).toBe(false);
    expect(s.history).toHaveLength(1);
    expect(s.server?.head).toBe('fff');
    expect(api.getAll).toHaveBeenCalledTimes(1);
    expect(connectWs).toHaveBeenCalledTimes(1);
  });

  it('keeps yaml diagnostics and file paths of loaded docs', async () => {
    const all = makeAll();
    const diag: Diagnostic = { id: 'yaml:x', severity: 'error', code: 'yaml-syntax', message: 'bad', source: 'yaml', graph: 'main' };
    all.graphs.main.diagnostics = [diag];
    const { store } = await ready({ api: { getAll: async () => all } });
    expect(store.getState().graphs.main.diagnostics).toEqual([diag]);
    expect(store.getState().graphs.main.file).toBe('graphs/main.yml');
  });

  it('records loadError when /api/all fails and can retry', async () => {
    let fail = true;
    const { store, api } = setup({
      api: {
        getAll: async () => {
          if (fail) throw new ApiRequestError(0, { error: 'cannot reach the halugraph server' });
          return makeAll();
        },
      },
    });
    await store.getState().init();
    expect(store.getState().ready).toBe(false);
    expect(store.getState().loadError).toMatch(/cannot reach/);
    fail = false;
    await store.getState().init();
    expect(store.getState().ready).toBe(true);
    expect(store.getState().loadError).toBeNull();
    expect(api.getAll).toHaveBeenCalledTimes(2);
  });

  it('is idempotent: concurrent and repeated calls load once and connect once', async () => {
    const { store, api, connectWs } = setup();
    await Promise.all([store.getState().init(), store.getState().init()]);
    await store.getState().init();
    expect(api.getAll).toHaveBeenCalledTimes(1);
    expect(connectWs).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an empty object', {}],
    ['null', null],
    ['graphs not an object', { hlg: makeHlg(), graphs: [], nodes: {} }],
    ['a graph entry without a graph', { hlg: makeHlg(), graphs: { main: { file: 'graphs/main.yml', text: '' } }, nodes: {} }],
    ['no hlg', { graphs: {}, nodes: {} }],
  ])('a malformed /api/all (%s) sets loadError instead of hanging, and can be retried', async (_label, body) => {
    let bad = true;
    const { store, connectWs } = setup({ api: { getAll: async () => (bad ? body : makeAll()) } });
    await expect(store.getState().init()).resolves.toBeUndefined();
    expect(store.getState().ready).toBe(false);
    expect(store.getState().loadError).toMatch(/unexpected|malformed/i);
    expect(connectWs).not.toHaveBeenCalled();
    bad = false;
    await store.getState().init();
    expect(store.getState().ready).toBe(true);
    expect(store.getState().loadError).toBeNull();
  });

  it('connects the websocket right after the docs are loaded (before history / state arrive)', async () => {
    let releaseHistory!: () => void;
    const { store, connectWs } = setup({
      api: { history: () => new Promise((r) => (releaseHistory = () => r({ commits: [] }))) },
    });
    const p = store.getState().init();
    await flushPromises(20);
    expect(store.getState().ready).toBe(true);
    expect(connectWs).toHaveBeenCalledTimes(1);
    releaseHistory();
    await p;
  });

  it('a websocket that cannot be created does not break loading', async () => {
    const api = makeFakeApi();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createAppStore({
      api,
      connectWs: () => {
        throw new Error('WebSocket is not supported');
      },
      notify: vi.fn(() => 'id'),
      validate: () => [],
      now: () => 0,
      validationDelay: 100,
    });
    await store.getState().init();
    warn.mockRestore();
    expect(store.getState().ready).toBe(true);
    expect(store.getState().wsConnected).toBe(false);
  });

  it('non-fatal: history / state failures do not break loading', async () => {
    const { store } = await ready({
      api: {
        history: async () => {
          throw new Error('no git');
        },
        getState: async () => {
          throw new Error('nope');
        },
      },
    });
    expect(store.getState().ready).toBe(true);
    expect(store.getState().history).toEqual([]);
  });
});

describe('updateGraph / undo / redo', () => {
  it('applies the change, marks dirty and records an undo step', async () => {
    const { store } = await ready();
    const before = store.getState().graphs.main.doc;
    store.getState().updateGraph('main', setDesc('hello'));
    const g = store.getState().graphs.main;
    expect(g.doc.description).toBe('hello');
    expect(g.dirty).toBe(true);
    expect(g.past).toEqual([before]);
    expect(store.getState().isDirty()).toBe(true);
  });

  it('is a no-op when fn returns the same reference or the graph is unknown', async () => {
    const { store } = await ready();
    const s0 = store.getState().graphs;
    store.getState().updateGraph('main', (g) => g);
    store.getState().updateGraph('nope', setDesc('x'));
    expect(store.getState().graphs).toBe(s0);
  });

  it('an edit that returns equal content (new object) records no undo step and keeps state identity', async () => {
    const { store } = await ready();
    store.getState().updateGraph('main', setDesc('a'));
    const graphs = store.getState().graphs;
    store.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => ({ ...n })) }));
    expect(store.getState().graphs).toBe(graphs);
    expect(store.getState().graphs.main.past).toHaveLength(1);
    // the redo stack survives a no-op edit too
    store.getState().undo('main');
    store.getState().updateGraph('main', (g) => ({ ...g }));
    expect(store.getState().graphs.main.future).toHaveLength(1);
  });

  it('dirty goes back to false when content equals the saved base again', async () => {
    const { store } = await ready();
    store.getState().updateGraph('main', setDesc('x'));
    store.getState().updateGraph('main', setDesc(''));
    expect(store.getState().graphs.main.dirty).toBe(false);
  });

  it('undo / redo move between versions and recompute dirty', async () => {
    const { store, advance } = await ready();
    store.getState().updateGraph('main', setDesc('a'));
    advance(1000);
    store.getState().updateGraph('main', setDesc('b'));
    store.getState().undo('main');
    expect(store.getState().graphs.main.doc.description).toBe('a');
    store.getState().undo('main');
    expect(store.getState().graphs.main.doc.description).toBe('');
    expect(store.getState().graphs.main.dirty).toBe(false);
    store.getState().undo('main'); // nothing left
    expect(store.getState().graphs.main.doc.description).toBe('');
    store.getState().redo('main');
    store.getState().redo('main');
    expect(store.getState().graphs.main.doc.description).toBe('b');
    expect(store.getState().graphs.main.dirty).toBe(true);
    store.getState().redo('main'); // nothing left
    expect(store.getState().graphs.main.doc.description).toBe('b');
  });

  it('a new edit after undo clears the redo stack', async () => {
    const { store } = await ready();
    store.getState().updateGraph('main', setDesc('a'));
    store.getState().undo('main');
    store.getState().updateGraph('main', setDesc('c'));
    expect(store.getState().graphs.main.future).toEqual([]);
    store.getState().redo('main');
    expect(store.getState().graphs.main.doc.description).toBe('c');
  });

  it('coalesces edits with the same key within 500 ms into one undo step', async () => {
    const { store, advance } = await ready();
    store.getState().updateGraph('main', setDesc('h'), { coalesce: 'desc' });
    advance(200);
    store.getState().updateGraph('main', setDesc('he'), { coalesce: 'desc' });
    advance(200);
    store.getState().updateGraph('main', setDesc('hey'), { coalesce: 'desc' });
    expect(store.getState().graphs.main.past).toHaveLength(1);
    store.getState().undo('main');
    expect(store.getState().graphs.main.doc.description).toBe('');
  });

  it('does not coalesce across the 500 ms window or different keys', async () => {
    const { store, advance } = await ready();
    store.getState().updateGraph('main', setDesc('a'), { coalesce: 'k' });
    advance(501);
    store.getState().updateGraph('main', setDesc('b'), { coalesce: 'k' });
    store.getState().updateGraph('main', setDesc('c'), { coalesce: 'other' });
    expect(store.getState().graphs.main.past).toHaveLength(3);
  });

  it('history:false changes the doc without an undo step', async () => {
    const { store } = await ready();
    store.getState().updateGraph('main', setDesc('dragging'), { history: false });
    expect(store.getState().graphs.main.past).toHaveLength(0);
    expect(store.getState().graphs.main.dirty).toBe(true);
  });

  it('undo history is per graph', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    store.getState().updateGraph('main', setDesc('m'));
    store.getState().updateGraph('lib/voice', setDesc('v'));
    store.getState().undo('main');
    expect(store.getState().graphs.main.doc.description).toBe('');
    expect(store.getState().graphs['lib/voice'].doc.description).toBe('v');
  });
});

describe('graph create / delete / rename', () => {
  it('createGraph adds a new dirty graph (default empty) and rejects duplicates / invalid names', async () => {
    const { store } = await ready();
    expect(store.getState().createGraph('synth/voice')).toBe(true);
    const g = store.getState().graphs['synth/voice'];
    expect(g.doc).toEqual({ description: '', nodes: [] });
    expect(g.dirty).toBe(true);
    expect(store.getState().createGraph('synth/voice')).toBe(false);
    for (const bad of ['', '../x', 'a//b', '/abs', 'a/', 'has space', 'ümlaut', 'a/../b']) {
      expect(store.getState().createGraph(bad), bad).toBe(false);
    }
  });

  it('createGraph accepts a given doc', async () => {
    const { store } = await ready();
    const doc = makeGraph([makeNode('x', 'ui/label')], 'd');
    store.getState().createGraph('other', doc);
    expect(store.getState().graphs.other.doc).toEqual(doc);
  });

  it('deleteGraph removes it; on-disk graphs become pending deletes, unsaved ones do not', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    const removed = vi.fn();
    const off = onUiEvent('docRemoved', removed);
    store.getState().setActiveGraph('lib/voice');
    store.getState().setSelection({ graph: 'lib/voice', nodes: ['btn'] });
    store.getState().deleteGraph('lib/voice');
    expect(store.getState().graphs['lib/voice']).toBeUndefined();
    expect(store.getState().pendingDeletes.graphs).toEqual(['lib/voice']);
    expect(store.getState().activeGraph).toBeNull();
    expect(store.getState().selection).toEqual({ graph: null, nodes: [], edges: [] });
    expect(removed).toHaveBeenCalledWith({ kind: 'graph', name: 'lib/voice' });
    store.getState().createGraph('tmp');
    store.getState().deleteGraph('tmp');
    expect(store.getState().pendingDeletes.graphs).toEqual(['lib/voice']);
    store.getState().deleteGraph('never-existed');
    expect(store.getState().isDirty()).toBe(true);
    off();
  });

  it('re-creating a pending-deleted graph cancels the delete', async () => {
    const { store } = await ready();
    store.getState().deleteGraph('main');
    expect(store.getState().pendingDeletes.graphs).toEqual(['main']);
    store.getState().createGraph('main');
    expect(store.getState().pendingDeletes.graphs).toEqual([]);
    expect(store.getState().graphs.main.dirty).toBe(true);
  });

  it('renameGraph moves the doc + history, rewrites subgraph references and updates main', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    const renamed = vi.fn();
    const off = onUiEvent('docRenamed', renamed);
    store.getState().updateGraph('lib/voice', setDesc('edited'));
    store.getState().setActiveGraph('lib/voice');
    expect(store.getState().renameGraph('lib/voice', 'lib/voice2')).toBe(true);
    const s = store.getState();
    expect(s.graphs['lib/voice']).toBeUndefined();
    expect(s.graphs['lib/voice2'].doc.description).toBe('edited');
    expect(s.graphs['lib/voice2'].past).toHaveLength(1);
    expect(s.graphs['lib/voice2'].dirty).toBe(true);
    expect(s.pendingDeletes.graphs).toEqual(['lib/voice']);
    expect(s.graphs.main.doc.nodes.find((n) => n.id === 'sub1')!.graph).toBe('lib/voice2');
    expect(s.graphs.main.dirty).toBe(true);
    expect(s.activeGraph).toBe('lib/voice2');
    expect(renamed).toHaveBeenCalledWith({ kind: 'graph', from: 'lib/voice', to: 'lib/voice2' });
    // the reference rewrite is undoable in the referencing graph
    store.getState().undo('main');
    expect(store.getState().graphs.main.doc.nodes.find((n) => n.id === 'sub1')!.graph).toBe('lib/voice');
    off();
  });

  it('renaming the main graph updates .hlg main', async () => {
    const { store } = await ready();
    expect(store.getState().renameGraph('main', 'start')).toBe(true);
    expect(store.getState().hlg!.main).toBe('start');
    expect(store.getState().hlgDirty).toBe(true);
  });

  it('renameGraph rejects unknown source, invalid / existing / identical target', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    expect(store.getState().renameGraph('nope', 'x')).toBe(false);
    expect(store.getState().renameGraph('main', 'lib/voice')).toBe(false);
    expect(store.getState().renameGraph('main', 'main')).toBe(false);
    expect(store.getState().renameGraph('main', 'bad name')).toBe(false);
    expect(store.getState().isDirty()).toBe(false);
  });

  it('renaming drops the YAML diagnostics of the old file (they point at the old name)', async () => {
    const all = all2();
    all.graphs['lib/voice'].diagnostics = [{ id: 'y1', severity: 'warning', code: 'yaml-dup', message: 'dup', source: 'yaml', graph: 'lib/voice', file: 'graphs/lib/voice.yml' }];
    all.nodes['ui/label'].diagnostics = [{ id: 'y2', severity: 'warning', code: 'yaml-dup', message: 'dup', source: 'yaml', nodeType: 'ui/label', file: 'nodes/ui/label.yaml' }];
    const { store } = await ready({ api: { getAll: async () => all } });
    store.getState().renameGraph('lib/voice', 'lib/voice2');
    store.getState().renameNodeType('ui/label', 'ui/text');
    expect(store.getState().graphs['lib/voice2'].diagnostics).toEqual([]);
    expect(store.getState().nodeTypes['ui/text'].diagnostics).toEqual([]);
  });

  it('renaming an unsaved graph does not create a pending delete', async () => {
    const { store } = await ready();
    store.getState().createGraph('draft');
    store.getState().renameGraph('draft', 'final');
    expect(store.getState().pendingDeletes.graphs).toEqual([]);
  });
});

describe('node types', () => {
  it('updateNodeType marks dirty; returning to base is clean', async () => {
    const { store } = await ready();
    store.getState().updateNodeType('ui/button', (d) => ({ ...d, description: 'Click me' }));
    expect(store.getState().nodeTypes['ui/button'].dirty).toBe(true);
    store.getState().updateNodeType('ui/button', (d) => {
      const { description: _omit, ...rest } = d;
      return rest;
    });
    expect(store.getState().nodeTypes['ui/button'].dirty).toBe(false);
    store.getState().updateNodeType('nope', (d) => d);
  });

  it('createNodeType / deleteNodeType', async () => {
    const { store } = await ready();
    expect(store.getState().createNodeType('fx/glitch')).toBe(true);
    expect(store.getState().nodeTypes['fx/glitch'].doc).toEqual({ function: '', approach: '', deliverables: '', preconditions: '' });
    expect(store.getState().createNodeType('fx/glitch')).toBe(false);
    expect(store.getState().createNodeType('bad name')).toBe(false);
    store.getState().deleteNodeType('ui/button');
    expect(store.getState().pendingDeletes.nodes).toEqual(['ui/button']);
    store.getState().deleteNodeType('fx/glitch');
    expect(store.getState().pendingDeletes.nodes).toEqual(['ui/button']);
  });

  it('renameNodeType rewrites type references in every graph', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    expect(store.getState().renameNodeType('ui/button', 'ui/big-button')).toBe(true);
    const s = store.getState();
    expect(s.nodeTypes['ui/big-button']).toBeDefined();
    expect(s.nodeTypes['ui/button']).toBeUndefined();
    expect(s.pendingDeletes.nodes).toEqual(['ui/button']);
    expect(s.graphs['lib/voice'].doc.nodes[0].type).toBe('ui/big-button');
    expect(s.graphs['lib/voice'].dirty).toBe(true);
    expect(s.graphs.main.dirty).toBe(false);
    expect(store.getState().renameNodeType('ui/big-button', 'ui/label')).toBe(false);
  });
});

describe('hlg', () => {
  it('setHlg patches and tracks dirty against the loaded version', async () => {
    const { store } = await ready();
    store.getState().setHlg({ description: 'new' });
    expect(store.getState().hlg!.description).toBe('new');
    expect(store.getState().hlgDirty).toBe(true);
    store.getState().setHlg({ description: 'A demo project' });
    expect(store.getState().hlgDirty).toBe(false);
  });
});

describe('save', () => {
  it('sends dirty docs, pending deletes, hlg and the message; marks everything clean', async () => {
    const { store, api } = await ready({ api: { getAll: async () => all2() } });
    store.getState().updateGraph('main', setDesc('m'));
    store.getState().updateNodeType('ui/label', (d) => ({ ...d, color: '#fff' }));
    store.getState().deleteNodeType('ui/button');
    store.getState().setHlg({ description: 'v' });
    const res = await store.getState().save('my message');
    expect(res.commit).toBe('c0ffee');
    expect(api.save).toHaveBeenCalledTimes(1);
    const body = api.save.mock.calls[0][0];
    expect(body).toEqual({
      message: 'my message',
      graphs: { main: store.getState().graphs.main.doc },
      nodes: { 'ui/label': store.getState().nodeTypes['ui/label'].doc },
      deleted: { nodes: ['ui/button'] },
      hlg: { description: 'v' }, // only what changed
      base: { graphs: { main: '' }, nodes: { 'ui/label': '', 'ui/button': '' }, hlg: { description: 'A demo project' } }, // (the fixtures' files have no text)
    });
    const s = store.getState();
    expect(s.graphs.main.dirty).toBe(false);
    expect(s.graphs.main.base).toBe(s.graphs.main.doc);
    expect(s.nodeTypes['ui/label'].dirty).toBe(false);
    expect(s.pendingDeletes).toEqual({ graphs: [], nodes: [] });
    expect(s.hlgDirty).toBe(false);
    expect(s.isDirty()).toBe(false);
    expect(api.history).toHaveBeenCalledTimes(2); // init + after save
  });

  it('keeps the undo history after saving', async () => {
    const { store } = await ready();
    store.getState().updateGraph('main', setDesc('m'));
    await store.getState().save();
    expect(store.getState().graphs.main.past).toHaveLength(1);
    store.getState().undo('main');
    expect(store.getState().graphs.main.dirty).toBe(true);
  });

  it('with nothing dirty it still posts (commits external changes) without doc payload', async () => {
    const { store, api } = await ready();
    await store.getState().save();
    expect(api.save.mock.calls[0][0]).toEqual({});
  });

  it('edits made while the save is in flight stay dirty', async () => {
    let resolveSave!: (v: unknown) => void;
    const { store } = await ready({
      api: { save: () => new Promise((r) => (resolveSave = r)) },
    });
    store.getState().updateGraph('main', setDesc('one'));
    const p = store.getState().save();
    await flushPromises();
    expect(store.getState().saving).toBe(true);
    store.getState().updateGraph('main', setDesc('two'));
    resolveSave({ commit: 'x', message: 'Save', written: [], deleted: [] });
    await p;
    expect(store.getState().saving).toBe(false);
    expect(store.getState().graphs.main.doc.description).toBe('two');
    expect(store.getState().graphs.main.dirty).toBe(true);
    expect(store.getState().graphs.main.base.description).toBe('one');
  });

  it('a failed save keeps everything dirty and rejects', async () => {
    const { store } = await ready({
      api: {
        save: async () => {
          throw new ApiRequestError(500, { error: 'git failed' });
        },
      },
    });
    store.getState().updateGraph('main', setDesc('x'));
    store.getState().deleteGraph('main');
    await expect(store.getState().save()).rejects.toThrow('git failed');
    expect(store.getState().pendingDeletes.graphs).toEqual(['main']);
    expect(store.getState().saving).toBe(false);
  });

  it('concurrent saves are serialized', async () => {
    const order: string[] = [];
    let n = 0;
    const { store } = await ready({
      api: {
        save: async () => {
          const i = ++n;
          order.push(`start${i}`);
          await flushPromises();
          order.push(`end${i}`);
          return { commit: null, message: '', written: [], deleted: [] };
        },
      },
    });
    await Promise.all([store.getState().save(), store.getState().save()]);
    expect(order).toEqual(['start1', 'end1', 'start2', 'end2']);
  });

  it('a new doc becomes a regular on-disk doc after save (delete then creates a pending delete)', async () => {
    const { store } = await ready();
    store.getState().createGraph('fresh');
    await store.getState().save();
    expect(store.getState().graphs.fresh.dirty).toBe(false);
    store.getState().deleteGraph('fresh');
    expect(store.getState().pendingDeletes.graphs).toEqual(['fresh']);
  });

  it('clears yaml diagnostics of saved docs and emits saved', async () => {
    const all = makeAll();
    all.graphs.main.diagnostics = [{ id: 'y', severity: 'error', code: 'yaml', message: 'm', source: 'yaml' }];
    const { store } = await ready({ api: { getAll: async () => all } });
    const saved = vi.fn();
    const off = onUiEvent('saved', saved);
    store.getState().updateGraph('main', setDesc('x'));
    await store.getState().save();
    expect(store.getState().graphs.main.diagnostics).toEqual([]);
    expect(saved).toHaveBeenCalledWith({ commit: 'c0ffee', message: 'Save' });
    off();
  });
});

describe('compile', () => {
  it('saves first when dirty, then requests the compile', async () => {
    const calls: string[] = [];
    const { store, api } = await ready({
      api: {
        save: async () => {
          calls.push('save');
          return { commit: 'c', message: 'Save', written: [], deleted: [] };
        },
        compile: async () => {
          calls.push('compile');
          return { compile: makeCompile('c1', { graph: 'main' }) };
        },
      },
    });
    store.getState().updateGraph('main', setDesc('x'));
    const rec = await store.getState().compile('main');
    expect(calls).toEqual(['save', 'compile']);
    expect(api.compile).toHaveBeenCalledWith({ graph: 'main' });
    expect(rec.id).toBe('c1');
  });

  it('does not save when clean; omits the graph when not given', async () => {
    const { store, api } = await ready();
    await store.getState().compile();
    expect(api.save).not.toHaveBeenCalled();
    expect(api.compile).toHaveBeenCalledWith({});
  });

  it('does not compile when the save fails', async () => {
    const { store, api } = await ready({
      api: {
        save: async () => {
          throw new Error('disk full');
        },
      },
    });
    store.getState().updateGraph('main', setDesc('x'));
    await expect(store.getState().compile()).rejects.toThrow('disk full');
    expect(api.compile).not.toHaveBeenCalled();
  });

  it('merges the new record into server.compiles and emits compileRequested', async () => {
    const { store, ws } = await ready();
    ws.emit({ type: 'state', state: makeServerState({ compiles: [makeCompile('old', { state: 'succeeded' })] }) });
    const ev = vi.fn();
    const off = onUiEvent('compileRequested', ev);
    await store.getState().compile();
    expect(store.getState().server!.compiles.map((c) => c.id)).toEqual(['20260928-120000', 'old']);
    expect(ev).toHaveBeenCalledWith({ id: '20260928-120000', graph: 'main' });
    off();
  });

  // The POST's answer and the live updates travel on different connections: on a loaded machine the agent's
  // `compile start` reached the page first, then the answer (the record as created: queued) took the button
  // back to "Queued…" while the agent worked (e2e compile-loop, under load). The live stream is never older.
  for (const [what, live] of [
    ['running (compile start came first)', makeCompile('c9', { state: 'running', startedAt: T0 })],
    ['running with progress', makeCompile('c9', { state: 'running', startedAt: T0, progress: { text: 'Generating', value: 0.5 } })],
    ['succeeded (the whole compile came first)', makeCompile('c9', { state: 'succeeded', startedAt: T0, finishedAt: T0, previewUrl: '/preview/c9/' })],
    ['queued, prepared (preparingFrom removed)', makeCompile('c9')],
  ] as const) {
    it(`an answer that arrives after the live update of its compile does not take it back: ${what}`, async () => {
      let answer!: () => void;
      const created = makeCompile('c9', { preparingFrom: 'old' });
      const { store, ws } = await ready({ api: { compile: () => new Promise((r) => (answer = () => r({ compile: created }))) } });
      ws.emit({ type: 'state', state: makeServerState({ compiles: [makeCompile('old', { state: 'succeeded' })] }) });
      const requested = store.getState().compile();
      await flushPromises();
      ws.emit({ type: 'compile', compile: live });
      answer();
      expect(await requested).toEqual(created);
      expect(store.getState().server!.compiles).toEqual([live, makeCompile('old', { state: 'succeeded' })]);
    });
  }

  it('the answer still adds a compile the live stream has not shown yet (and a state snapshot that has it wins)', async () => {
    let answer!: () => void;
    const { store, ws } = await ready({ api: { compile: () => new Promise((r) => (answer = () => r({ compile: makeCompile('c9') }))) } });
    ws.emit({ type: 'state', state: makeServerState({ compiles: [] }) });
    const first = store.getState().compile();
    await flushPromises();
    answer();
    await first;
    expect(store.getState().server!.compiles.map((c) => [c.id, c.state])).toEqual([['c9', 'queued']]);
    // a snapshot (resync, reconnect) that already has the compile further along is not undone by a late answer
    const second = store.getState().compile();
    await flushPromises();
    ws.emit({ type: 'state', state: makeServerState({ compiles: [makeCompile('c9', { state: 'failed', finishedAt: T0 })] }) });
    answer();
    await second;
    expect(store.getState().server!.compiles.map((c) => [c.id, c.state])).toEqual([['c9', 'failed']]);
  });
});

describe('agent & dialogs', () => {
  it('cancelTask calls the API and says whether the task was still open', async () => {
    const { store, api } = await ready({ api: { cancelTask: async () => ({ task: makeTask('task-1', { state: 'done' }), cancelled: false }) } });
    expect(await store.getState().cancelTask('task-1')).toBe(false);
    expect(api.cancelTask).toHaveBeenCalledWith('task-1');
  });

  it('cancelCompile / sendAgentMessage / dismissDiagnostic / clearAgentDiagnostics call the API', async () => {
    const { store, api, ws } = await ready();
    ws.emit({
      type: 'state',
      state: makeServerState({
        diagnostics: [
          { id: 'a1', severity: 'error', code: 'x', message: 'm', source: 'agent' },
          { id: 's1', severity: 'error', code: 'x', message: 'm', source: 'server' },
        ],
      }),
    });
    await store.getState().cancelCompile('c1');
    expect(api.cancelCompile).toHaveBeenCalledWith('c1');
    await store.getState().sendAgentMessage('make it pink', { graph: 'main', nodes: ['app'] });
    expect(api.agentMessage).toHaveBeenCalledWith({ text: 'make it pink', context: { graph: 'main', nodes: ['app'] } });
    await store.getState().sendAgentMessage('plain');
    expect(api.agentMessage).toHaveBeenLastCalledWith({ text: 'plain' });
    await store.getState().dismissDiagnostic('a1');
    expect(api.dismissDiagnostic).toHaveBeenCalledWith('a1');
    expect(store.getState().server!.diagnostics.map((d) => d.id)).toEqual(['s1']);
    await store.getState().clearAgentDiagnostics();
    expect(api.clearDiagnostics).toHaveBeenCalled();
  });

  it('(agent compiles) sendAgentMessage passes the origin of a generated message, and none for a typed one', async () => {
    const { store, api } = await ready();
    await store.getState().sendAgentMessage('fix these', { graph: 'main' }, 'problems');
    expect(api.agentMessage).toHaveBeenLastCalledWith({ text: 'fix these', context: { graph: 'main' }, origin: 'problems' });
    await store.getState().sendAgentMessage('review it', undefined, 'review');
    expect(api.agentMessage).toHaveBeenLastCalledWith({ text: 'review it', origin: 'review' });
    await store.getState().sendAgentMessage('make it pink and compile', { graph: 'main' });
    expect(api.agentMessage).toHaveBeenLastCalledWith({ text: 'make it pink and compile', context: { graph: 'main' } });
  });

  it('(chat first) sendAgentMessage says when it was written where no graph is in view', async () => {
    const { store, api } = await ready();
    await store.getState().sendAgentMessage('a drum machine', undefined, undefined, undefined, 'chat');
    expect(api.agentMessage).toHaveBeenLastCalledWith({ text: 'a drum machine', view: 'chat' });
  });

  it('answerDialog posts the answer and removes the dialog locally', async () => {
    const { store, api, ws } = await ready();
    ws.emit({ type: 'state', state: makeServerState({ dialogs: [makeDialog('d1'), makeDialog('d2')] }) });
    await store.getState().answerDialog('d1', 'Yes', 'because');
    expect(api.answerDialog).toHaveBeenCalledWith('d1', { action: 'Yes', text: 'because' });
    expect(store.getState().server!.dialogs.map((d) => d.id)).toEqual(['d2']);
    await store.getState().answerDialog('d2', 'No');
    expect(api.answerDialog).toHaveBeenLastCalledWith('d2', { action: 'No' });
  });

  it('answerDialog failure keeps the dialog and rejects', async () => {
    const { store, ws } = await ready({
      api: {
        answerDialog: async () => {
          throw new ApiRequestError(409, { error: 'dialog is not open' });
        },
      },
    });
    ws.emit({ type: 'state', state: makeServerState({ dialogs: [makeDialog('d1')] }) });
    await expect(store.getState().answerDialog('d1', 'Yes')).rejects.toThrow('not open');
    expect(store.getState().server!.dialogs).toHaveLength(1);
  });
});

describe('reloadFromDisk', () => {
  it('replaces doc and base, clears dirty/conflict, keeps an undo step', async () => {
    const disk = makeGraph([makeNode('new1')], 'from disk');
    const { store } = await ready({
      api: { getGraph: async () => ({ name: 'main', file: 'graphs/main.yml', text: '', graph: disk, diagnostics: [] }) },
    });
    store.getState().updateGraph('main', setDesc('mine'));
    await store.getState().reloadFromDisk('graph', 'main');
    const g = store.getState().graphs.main;
    expect(g.doc).toEqual(disk);
    expect(g.dirty).toBe(false);
    expect(g.conflict).toBe(false);
    store.getState().undo('main');
    expect(store.getState().graphs.main.doc.description).toBe('mine');
  });

  it('removes the doc when it is gone on disk (404)', async () => {
    const { store } = await ready({
      api: {
        getNode: async () => {
          throw new ApiRequestError(404, { error: 'not found' });
        },
      },
    });
    await store.getState().reloadFromDisk('node', 'ui/button');
    expect(store.getState().nodeTypes['ui/button']).toBeUndefined();
    expect(store.getState().pendingDeletes.nodes).toEqual([]);
  });

  it('rethrows other errors', async () => {
    const { store } = await ready({
      api: {
        getGraph: async () => {
          throw new ApiRequestError(500, { error: 'boom' });
        },
      },
    });
    await expect(store.getState().reloadFromDisk('graph', 'main')).rejects.toThrow('boom');
    expect(store.getState().graphs.main).toBeDefined();
  });
});

describe('websocket messages', () => {
  it('state → server; status → wsConnected', async () => {
    const { store, ws } = await ready();
    ws.setConnected(true);
    expect(store.getState().wsConnected).toBe(true);
    const st = makeServerState({ head: '1234567' });
    ws.emit({ type: 'state', state: st });
    expect(store.getState().server).toEqual(st);
    ws.setConnected(false);
    expect(store.getState().wsConnected).toBe(false);
  });

  it('files: clean docs are reloaded silently', async () => {
    const disk = makeGraph([makeNode('agentNode')], 'agent edit');
    const { store, api, ws, notify } = await ready({
      api: { getGraph: async () => ({ name: 'main', file: 'graphs/main.yml', text: '', graph: disk, diagnostics: [] }) },
    });
    ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'change' }] });
    await flushPromises(20);
    expect(api.getGraph).toHaveBeenCalledWith('main');
    expect(store.getState().graphs.main.doc).toEqual(disk);
    expect(store.getState().graphs.main.dirty).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('files: tells which nodes changed on disk, once all graphs of the message are in the store', async () => {
    const disk: Record<string, GraphDoc> = { main: makeGraph([makeNode('new'), makeNode('moved', 'ui/button', { position: { x: 9, y: 9 } })]), other: makeGraph([makeNode('o')]), same: makeGraph([makeNode('s')]) };
    const { store, ws } = await ready({ api: { getGraph: async (name: string) => ({ name, file: `graphs/${name}.yml`, text: '', graph: disk[name], diagnostics: [] }) } });
    for (const [name, doc] of [['main', makeGraph([makeNode('moved'), makeNode('gone')])], ['same', disk.same]] as const) {
      store.setState((s) => ({ graphs: { ...s.graphs, [name]: { ...s.graphs.main, name, doc, base: doc } } }));
    }
    const seen: unknown[] = [];
    const off = onUiEvent('graphReloaded', (e) => seen.push([e, Object.hasOwn(store.getState().graphs, 'other')]));
    ws.emit({ type: 'files', changes: Object.keys(disk).map((name) => ({ kind: 'graph', name, event: 'change' })) });
    await flushPromises(20);
    off();
    expect(seen).toEqual([
      [{ graph: 'main', added: ['new'], changed: ['moved'] }, true],
      [{ graph: 'other', added: ['o'], changed: [] }, true],
    ]);
  });

  it.each([
    ['a network error', () => new ApiRequestError(0, { error: 'cannot reach the halugraph server' })],
    ['a conflict (409)', () => new ApiRequestError(409, { error: 'stale', code: 'stale', stale: { graphs: ['main'] } } as never)],
  ])('files: while a save that then ends with %s has a doc, it is changed on disk afterwards, not deleted', async (_what, error) => {
    const main = makeGraph([makeNode('agentNode')], 'agent edit');
    let failSave: (e: unknown) => void = () => {};
    let readEcho: () => void = () => {};
    const { store, ws, notify } = await ready({
      api: {
        save: () => new Promise((_, reject) => (failSave = reject)),
        getProject: async () => ({ hlg: { ...makeHlg(), description: 'from disk' } }) as never,
        getGraph: async (name: string) => {
          if (name === 'echo') await new Promise<void>((resolve) => (readEcho = resolve));
          return { name, file: `graphs/${name}.yml`, text: 'new', graph: main, diagnostics: [] };
        },
      },
    });
    store.getState().updateGraph('main', setDesc('mine'));
    store.getState().setHlg({ name: 'Mine' });
    const saved = store.getState().save().catch(() => undefined);
    await flushPromises(5);
    ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'change' }, { kind: 'graph', name: 'echo', event: 'add' }, { kind: 'project', name: '', event: 'change' }] });
    await flushPromises(5);
    failSave(error());
    await saved;
    for (let i = 0; i < 3; i++) {
      readEcho();
      await flushPromises(20);
    }
    const s = store.getState();
    expect(s.graphs.main).toMatchObject({ onDisk: true, conflict: true, dirty: true });
    expect(s.graphs.echo).toBeDefined();
    expect(s.hlg).toMatchObject({ name: 'Mine', description: 'from disk' });
    const said = notify.mock.calls.map((c) => (c as unknown[])[0] as string);
    expect(said.filter((m) => m.includes('deleted'))).toEqual([]);
    expect(said.filter((m) => m.includes('main') && m.includes('changed on disk'))).toHaveLength(1);
  });

  it('files: dirty docs get conflict + a warning toast with Reload / Keep mine', async () => {
    const disk = makeGraph([], 'agent edit');
    const { store, ws, notify } = await ready({
      api: { getGraph: async () => ({ name: 'main', file: 'graphs/main.yml', text: '', graph: disk, diagnostics: [] }) },
    });
    store.getState().updateGraph('main', setDesc('mine'));
    ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'change' }] });
    await flushPromises(20);
    const g = store.getState().graphs.main;
    expect(g.conflict).toBe(true);
    expect(g.doc.description).toBe('mine');
    expect(g.dirty).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    const [message, level, opts] = notify.mock.calls[0] as unknown as [string, string, { actions: { label: string; run: () => void }[] }];
    expect(message).toMatch(/main/);
    expect(level).toBe('warning');
    expect(opts.actions.map((a) => a.label)).toEqual(['Reload', 'Keep mine']);
    // Keep mine
    opts.actions[1].run();
    expect(store.getState().graphs.main.conflict).toBe(false);
    expect(store.getState().graphs.main.dirty).toBe(true);
    // Reload
    store.getState().resolveConflict('graph', 'main', 'reload');
    await flushPromises(20);
    expect(store.getState().graphs.main.doc).toEqual(disk);
    expect(store.getState().graphs.main.dirty).toBe(false);
  });

  it('files: a dirty doc whose disk version equals mine becomes clean without conflict', async () => {
    const { store, ws, notify, api } = await ready();
    store.getState().updateGraph('main', setDesc('same'));
    const same = store.getState().graphs.main.doc;
    api.getGraph.mockImplementation(async () => ({ name: 'main', file: '', text: '', graph: same, diagnostics: [] }));
    ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'change' }] });
    await flushPromises(20);
    expect(store.getState().graphs.main.dirty).toBe(false);
    expect(store.getState().graphs.main.conflict).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('files: unlink flags dirty docs at once; clean docs are removed after the grace period (docRemoved external)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const gone = async () => {
        throw new ApiRequestError(404, { error: 'not found' });
      };
      const { store, ws, notify, api } = await ready({ api: { getAll: async () => all2(), getGraph: gone, getNode: gone } });
      const removed = vi.fn();
      const off = onUiEvent('docRemoved', removed);
      store.getState().setActiveGraph('main');
      store.getState().setSelection({ graph: 'main', nodes: ['app'] });
      store.getState().updateGraph('lib/voice', setDesc('mine'));
      ws.emit({
        type: 'files',
        changes: [
          { kind: 'graph', name: 'main', event: 'unlink' },
          { kind: 'graph', name: 'lib/voice', event: 'unlink' },
          { kind: 'node', name: 'ui/label', event: 'unlink' },
        ],
      });
      await flushPromises(20);
      expect(store.getState().graphs['lib/voice'].conflict).toBe(true);
      expect(notify).toHaveBeenCalledTimes(1);
      // clean docs wait: a file deleted and written again (a save by delete + create, git stash / pop) is a change
      expect(store.getState().graphs.main).toBeDefined();
      expect(store.getState().nodeTypes['ui/label']).toBeDefined();
      expect(api.getGraph).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(UNLINK_GRACE_MS - 1);
      expect(store.getState().graphs.main).toBeDefined();
      await vi.advanceTimersByTimeAsync(1);
      await flushPromises(20);
      expect(api.getGraph).toHaveBeenCalledWith('main');
      expect(api.getNode).toHaveBeenCalledWith('ui/label');
      expect(store.getState().graphs.main).toBeUndefined();
      expect(store.getState().nodeTypes['ui/label']).toBeUndefined();
      expect(store.getState().graphs['lib/voice'].conflict).toBe(true);
      expect(store.getState().pendingDeletes).toEqual({ graphs: [], nodes: [] });
      expect(notify).toHaveBeenCalledTimes(1);
      // deleted outside halugraph: open tabs stay (they show the doc again when the file comes back), so the
      // active editor is still main's tab — but no graph to message or compile; its selection is gone with the doc
      expect(store.getState().activeGraph).toBe('main');
      expect(liveActiveGraph(store.getState())).toBeNull();
      expect(store.getState().selection).toEqual({ graph: null, nodes: [], edges: [] });
      expect(removed.mock.calls.map(([e]) => e)).toEqual([
        { kind: 'graph', name: 'main', external: true },
        { kind: 'node', name: 'ui/label', external: true },
      ]);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it('files: a clean doc deleted and written again within the grace period reloads as ONE undo step and is never removed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const back = makeGraph([makeNode('app', 'output'), makeNode('agentNode')], 'written again');
      const { store, ws, api, notify } = await ready({
        api: { getGraph: async () => ({ name: 'main', file: 'graphs/main.yml', text: '', graph: back, diagnostics: [] }) },
      });
      const removed = vi.fn();
      const off = onUiEvent('docRemoved', removed);
      const before = store.getState().graphs.main.doc;
      store.getState().setActiveGraph('main');
      store.getState().setSelection({ graph: 'main', nodes: ['app'] });
      ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'unlink' }] });
      await flushPromises(20);
      await vi.advanceTimersByTimeAsync(UNLINK_GRACE_MS / 2);
      ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'add' }] });
      await flushPromises(20);
      const g = store.getState().graphs.main;
      expect(g.doc).toEqual(back);
      expect(g).toMatchObject({ dirty: false, conflict: false, onDisk: true });
      expect(g.past).toEqual([before]);
      expect(store.getState().activeGraph).toBe('main');
      expect(store.getState().selection).toMatchObject({ graph: 'main', nodes: ['app'] });
      // the grace timer was cancelled by the add: no second fetch, no removal later
      await vi.advanceTimersByTimeAsync(2 * UNLINK_GRACE_MS);
      await flushPromises(20);
      expect(api.getGraph).toHaveBeenCalledTimes(1);
      expect(store.getState().graphs.main.doc).toEqual(back);
      expect(removed).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      store.getState().undo('main');
      expect(store.getState().graphs.main.doc).toEqual(before);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it('files: a clean doc whose file is back at the end of the grace period (no event) is reloaded, not removed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const back = makeGraph([makeNode('agentNode')], 'back');
      const { store, ws } = await ready({
        api: { getGraph: async () => ({ name: 'main', file: 'graphs/main.yml', text: '', graph: back, diagnostics: [] }) },
      });
      ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'unlink' }] });
      await flushPromises(20);
      await vi.advanceTimersByTimeAsync(UNLINK_GRACE_MS);
      await flushPromises(20);
      expect(store.getState().graphs.main.doc).toEqual(back);
      expect(store.getState().graphs.main).toMatchObject({ dirty: false, conflict: false, onDisk: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('files: a doc edited during the grace period gets the "deleted on disk" conflict (the edits are kept)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { store, ws, notify } = await ready({
        api: {
          getGraph: async () => {
            throw new ApiRequestError(404, { error: 'not found' });
          },
        },
      });
      ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'unlink' }] });
      await flushPromises(20);
      store.getState().updateGraph('main', setDesc('mine'));
      await vi.advanceTimersByTimeAsync(UNLINK_GRACE_MS);
      await flushPromises(20);
      expect(store.getState().graphs.main).toMatchObject({ dirty: true, conflict: true, onDisk: false });
      expect(store.getState().graphs.main.doc.description).toBe('mine');
      expect(notify).toHaveBeenCalledWith(expect.stringMatching(/main.*deleted on disk/), 'warning', expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });

  it('files: dispose cancels pending grace checks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { store, ws, api } = await ready();
      ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'unlink' }] });
      await flushPromises(20);
      store.getState().dispose();
      await vi.advanceTimersByTimeAsync(2 * UNLINK_GRACE_MS);
      await flushPromises(20);
      expect(api.getGraph).not.toHaveBeenCalled();
      expect(store.getState().graphs.main).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('files: new docs on disk are loaded; pending deletes are left alone', async () => {
    const { store, ws } = await ready({
      api: {
        getNode: async () => ({ name: 'fx/new', file: 'nodes/fx/new.yaml', text: '', nodeType: makeNodeType({ description: 'new' }), diagnostics: [] }),
        getGraph: async () => ({ name: 'main', file: 'graphs/main.yml', text: '', graph: makeGraph(), diagnostics: [] }),
      },
    });
    store.getState().deleteGraph('main');
    ws.emit({
      type: 'files',
      changes: [
        { kind: 'node', name: 'fx/new', event: 'add' },
        { kind: 'graph', name: 'main', event: 'change' },
      ],
    });
    await flushPromises(20);
    expect(store.getState().nodeTypes['fx/new'].doc.description).toBe('new');
    expect(store.getState().nodeTypes['fx/new'].dirty).toBe(false);
    expect(store.getState().graphs.main).toBeUndefined();
    expect(store.getState().pendingDeletes.graphs).toEqual(['main']); // (a real change of it: safeSaves.test.ts)
    ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'unlink' }] });
    await flushPromises(20);
    expect(store.getState().pendingDeletes.graphs).toEqual([]);
  });

  it('files: a message is applied as a whole: nothing shows before its last file is read, and a file that fails holds nothing back', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { store, ws, api } = await ready({
      api: {
        getAll: async () => all2(),
        getGraph: async (name: string) => {
          if (name === 'echo') await held;
          if (name === 'lib/voice') throw new ApiRequestError(500, { error: 'x' });
          return { name, file: `graphs/${name}.yml`, text: '', graph: makeGraph([], `new ${name}`), diagnostics: [] };
        },
      },
    });
    api.getProject.mockImplementation(async () => ({ ...(await makeFakeApi().getProject()), hlg: makeHlg({ name: 'renamed' }) }));
    const before = store.getState();
    const seen = vi.fn();
    const off = store.subscribe(seen);
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    ws.emit({
      type: 'files',
      changes: [
        { kind: 'graph', name: 'main', event: 'change' },
        { kind: 'graph', name: 'lib/voice', event: 'change' },
        { kind: 'graph', name: 'echo', event: 'add' },
        { kind: 'project', name: '', event: 'change' },
      ],
    });
    await flushPromises(20);
    expect(api.getGraph.mock.calls.map(([name]) => name)).toEqual(['main', 'lib/voice', 'echo']); // read at the same time
    expect(seen).not.toHaveBeenCalled();
    expect(store.getState()).toBe(before);
    release();
    await flushPromises(20);
    expect(store.getState().graphs.main.doc.description).toBe('new main');
    expect(store.getState().graphs.echo.doc.description).toBe('new echo');
    expect(store.getState().graphs['lib/voice']).toBe(before.graphs['lib/voice']);
    expect(store.getState().hlg!.name).toBe('renamed');
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    off();
  });

  it('files: project (.hlg) reloads when clean', async () => {
    const { store, ws, api } = await ready();
    api.getProject.mockImplementation(async () => ({ ...(await makeFakeApi().getProject()), hlg: makeHlg({ name: 'renamed' }) }));
    ws.emit({ type: 'files', changes: [{ kind: 'project', name: '', event: 'change' }] });
    await flushPromises(20);
    expect(store.getState().hlg!.name).toBe('renamed');
    expect(store.getState().hlgDirty).toBe(false);
  });

  it('conflict toast actions report failures as an error toast (no unhandled rejection)', async () => {
    let failReload = false;
    const disk = makeGraph([], 'agent edit');
    const { store, ws, notify, api } = await ready({
      api: { getGraph: async () => ({ name: 'main', file: 'graphs/main.yml', text: '', graph: disk, diagnostics: [] }) },
    });
    store.getState().updateGraph('main', setDesc('mine'));
    ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'change' }] });
    await flushPromises(20);
    // the notify mock is typed without parameters; the store calls it as (message, level, opts)
    const [, , opts] = notify.mock.calls[0] as unknown as [string, string, { actions: { label: string; run: () => void }[] }];
    failReload = true;
    api.getGraph.mockImplementation(async () => {
      if (failReload) throw new ApiRequestError(0, { error: 'cannot reach the halugraph server' });
      return { name: 'main', file: '', text: '', graph: disk, diagnostics: [] };
    });
    opts.actions[0].run(); // Reload
    await flushPromises(20);
    expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/cannot reach/), 'error', expect.anything());
    expect(store.getState().graphs.main.doc.description).toBe('mine');
    expect(store.getState().graphs.main.conflict).toBe(true);
  });

  it('files: unknown change kinds are ignored', async () => {
    const { store, ws, api } = await ready();
    const before = store.getState().graphs;
    ws.emit({ type: 'files', changes: [{ kind: 'mystery' as 'graph', name: 'main', event: 'change' }] });
    await flushPromises(20);
    expect(api.getGraph).not.toHaveBeenCalled();
    expect(api.getNode).not.toHaveBeenCalled();
    expect(store.getState().graphs).toBe(before);
  });

  it('files: fetch errors are tolerated', async () => {
    const { store, ws } = await ready({
      api: {
        getGraph: async () => {
          throw new ApiRequestError(500, { error: 'x' });
        },
      },
    });
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    ws.emit({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'change' }] });
    await flushPromises(20);
    spy.mockRestore();
    expect(store.getState().graphs.main).toBeDefined();
  });

  it('saved → history refresh; notification → toast; compile → merged record', async () => {
    const { store, ws, api, notify } = await ready();
    ws.emit({ type: 'state', state: makeServerState({ compiles: [makeCompile('c1')] }) });
    ws.emit({ type: 'saved', commit: 'abc', message: 'Save' });
    await flushPromises();
    expect(api.history).toHaveBeenCalledTimes(2);
    ws.emit({
      type: 'notification',
      notification: { id: 'n1', level: 'success', title: 'Build', message: 'Build c1 ready', source: 'server', createdAt: T0 },
    });
    expect(notify).toHaveBeenCalledWith('Build c1 ready', 'success', expect.objectContaining({ id: 'n1', title: 'Build', source: 'server' }));
    ws.emit({ type: 'compile', compile: makeCompile('c1', { state: 'running' }) });
    expect(store.getState().server!.compiles[0].state).toBe('running');
    ws.emit({ type: 'compile', compile: makeCompile('c2') });
    expect(store.getState().server!.compiles.map((c) => c.id)).toEqual(['c2', 'c1']);
  });

  it('reconnect resyncs docs from /api/all', async () => {
    const { store, api, reconnect } = await ready();
    api.getAll.mockImplementation(async () =>
      makeAll({ main: makeGraph([], 'changed while offline'), extra: makeGraph() }, { 'ui/button': makeNodeType() }),
    );
    reconnect();
    await flushPromises(20);
    expect(api.getAll).toHaveBeenCalledTimes(2);
    expect(store.getState().graphs.main.doc.description).toBe('changed while offline');
    expect(store.getState().graphs.extra).toBeDefined();
  });

  it('overlapping history refreshes keep the newest answer (no stale overwrite)', async () => {
    const pending: Array<(v: unknown) => void> = [];
    const commit = (sha: string) => ({ sha, short: sha, message: sha, author: 'a', date: T0 });
    const { store, api } = await ready();
    api.history.mockImplementation(() => new Promise((r) => pending.push(r)));
    const first = store.getState().refreshHistory();
    const second = store.getState().refreshHistory();
    pending[1]({ commits: [commit('new')] });
    await second;
    pending[0]({ commits: [commit('old')] });
    await first;
    expect(store.getState().history.map((c) => c.sha)).toEqual(['new']);
  });

  it('dispose closes the websocket', async () => {
    const { store, ws } = await ready();
    store.getState().dispose();
    expect(ws.closed).toBe(true);
  });
});

describe('validation', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const diag = (id: string): Diagnostic => ({ id, severity: 'warning', code: 'c', message: id, source: 'validator' });

  it('is debounced and computed from in-memory docs', async () => {
    const { store, validate } = setup({ api: { getAll: async () => all2() }, validate: () => [diag('v1')] });
    await store.getState().init();
    await vi.advanceTimersByTimeAsync(150);
    validate.mockClear();
    store.getState().updateGraph('main', setDesc('a'));
    store.getState().updateGraph('main', setDesc('b'));
    store.getState().updateGraph('main', setDesc('c'));
    expect(validate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(validate).toHaveBeenCalledTimes(1);
    const ctx = validate.mock.calls[0][0] as ProjectContext;
    expect(ctx.graphs.main.description).toBe('c');
    expect(Object.keys(ctx.nodeTypes).sort()).toEqual(['ui/button', 'ui/label']);
    expect(ctx.main).toBe('main');
    expect(store.getState().validation.map((d) => d.id)).toEqual(['v1']);
  });

  it('includes yaml diagnostics of loaded docs (deduplicated by id)', async () => {
    const all = makeAll();
    all.graphs.main.diagnostics = [{ ...diag('y1'), source: 'yaml' }];
    const { store } = setup({ api: { getAll: async () => all }, validate: () => [diag('v1'), diag('v1')] });
    await store.getState().init();
    await vi.advanceTimersByTimeAsync(150);
    expect(store.getState().validation.map((d) => d.id).sort()).toEqual(['v1', 'y1']);
  });

  it('a throwing validator keeps the previous result', async () => {
    let fail = false;
    const { store } = setup({
      validate: () => {
        if (fail) throw new Error('not implemented: validateProject');
        return [diag('ok')];
      },
    });
    await store.getState().init();
    await vi.advanceTimersByTimeAsync(150);
    expect(store.getState().validation.map((d) => d.id)).toEqual(['ok']);
    fail = true;
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.getState().updateGraph('main', setDesc('x'));
    await vi.advanceTimersByTimeAsync(150);
    spy.mockRestore();
    expect(store.getState().validation.map((d) => d.id)).toEqual(['ok']);
  });
});

describe('selection', () => {
  it('setSelection merges; setActiveGraph sets', async () => {
    const { store } = await ready();
    store.getState().setSelection({ graph: 'main', nodes: ['app'] });
    store.getState().setSelection({ edges: ['e1'] });
    expect(store.getState().selection).toEqual({ graph: 'main', nodes: ['app'], edges: ['e1'] });
    store.getState().setActiveGraph('main');
    expect(store.getState().activeGraph).toBe('main');
    store.getState().setActiveGraph(null);
    expect(store.getState().activeGraph).toBeNull();
  });
});

describe('beforeSave flushers (editors with pending text, e.g. the graph Source view)', () => {
  it('save() runs them first, so their edit is part of this save', async () => {
    const { store, api } = await ready();
    const off = store.getState().onBeforeSave(() => store.getState().updateGraph('main', setDesc('from the source view')));
    await store.getState().save();
    expect(api.save.mock.calls[0][0].graphs?.main.description).toBe('from the source view');
    expect(store.getState().graphs.main.dirty).toBe(false);
    off();
  });

  it('compile() runs them before deciding whether to save', async () => {
    const { store, api } = await ready();
    const off = store.getState().onBeforeSave(() => store.getState().updateGraph('main', setDesc('pending')));
    await store.getState().compile();
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.save.mock.calls[0][0].graphs?.main.description).toBe('pending');
    expect(api.compile).toHaveBeenCalledTimes(1);
    off();
  });

  it('flushPendingEdits runs every flusher once; unsubscribed ones are gone; a throwing one does not stop the others', async () => {
    const { store } = await ready();
    const a = vi.fn();
    const b = vi.fn(() => {
      throw new Error('boom');
    });
    const c = vi.fn();
    const offA = store.getState().onBeforeSave(a);
    store.getState().onBeforeSave(b);
    store.getState().onBeforeSave(c);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    store.getState().flushPendingEdits();
    expect([a, b, c].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
    offA();
    store.getState().flushPendingEdits();
    expect([a, b, c].map((f) => f.mock.calls.length)).toEqual([1, 2, 2]);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('flushers are per store (an isolated test store does not see the app store’s)', async () => {
    const one = await ready();
    const two = await ready();
    const f = vi.fn();
    one.store.getState().onBeforeSave(f);
    two.store.getState().flushPendingEdits();
    expect(f).not.toHaveBeenCalled();
  });
});

describe('markForRewrite (write a doc on Save even though its content equals the disk version)', () => {
  it('marks a clean node type dirty; Save sends it and it is clean afterwards', async () => {
    const { store, api } = await ready({ api: { getAll: async () => all2() } });
    expect(store.getState().isDirty()).toBe(false);
    store.getState().markForRewrite('node', 'ui/button');
    expect(store.getState().nodeTypes['ui/button'].dirty).toBe(true);
    expect(store.getState().isDirty()).toBe(true);
    await store.getState().save();
    expect(api.save.mock.calls[0][0].nodes).toEqual({ 'ui/button': store.getState().nodeTypes['ui/button'].doc });
    expect(store.getState().nodeTypes['ui/button'].dirty).toBe(false);
    expect(store.getState().isDirty()).toBe(false);
  });

  it('stays dirty through edits that return to the disk content (the file still needs rewriting)', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    store.getState().markForRewrite('node', 'ui/label');
    store.getState().updateNodeType('ui/label', (d) => ({ ...d, color: '#123456' }));
    store.getState().updateNodeType('ui/label', (d) => {
      const { color: _c, ...rest } = d;
      return rest;
    });
    expect(store.getState().nodeTypes['ui/label'].dirty).toBe(true);
    store.getState().markForRewrite('graph', 'main');
    store.getState().updateGraph('main', setDesc('x'));
    store.getState().undo('main');
    expect(store.getState().graphs.main.dirty).toBe(true);
  });

  it('a reload from disk clears it; unknown names are ignored', async () => {
    const { store, api } = await ready({ api: { getAll: async () => all2() } });
    store.getState().markForRewrite('node', 'nope/nope');
    expect(store.getState().isDirty()).toBe(false);
    store.getState().markForRewrite('node', 'ui/button');
    api.getNode.mockResolvedValueOnce({ name: 'ui/button', nodeType: store.getState().nodeTypes['ui/button'].doc, diagnostics: [], file: 'nodes/ui/button.yaml', text: '' });
    await store.getState().reloadFromDisk('node', 'ui/button');
    expect(store.getState().nodeTypes['ui/button'].dirty).toBe(false);
    expect(store.getState().isDirty()).toBe(false);
  });
});

describe('extractGraph (Ctrl+G): one undo step across the parent and the new child graph', () => {
  const parentAfter = (g: GraphDoc): GraphDoc => ({ ...g, description: 'extracted', nodes: g.nodes.filter((n) => n.id !== 'btn') });
  const child = makeGraph([makeNode('btn', 'ui/button')]);

  it('creates the child and edits the parent as one step; undo removes the child, redo brings it back', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    const before = store.getState().graphs['lib/voice'].doc;
    expect(store.getState().extractGraph('lib/voice', parentAfter(before), 'lib/voice-part', child)).toBe(true);
    expect(store.getState().graphs['lib/voice-part'].doc).toEqual(child);
    expect(store.getState().graphs['lib/voice'].doc.description).toBe('extracted');
    expect(store.getState().graphs['lib/voice'].past).toHaveLength(1);
    const removed = vi.fn();
    const off = onUiEvent('docRemoved', removed);
    store.getState().undo('lib/voice');
    expect(store.getState().graphs['lib/voice'].doc).toBe(before);
    expect(store.getState().graphs['lib/voice-part']).toBeUndefined();
    expect(store.getState().pendingDeletes.graphs).toEqual([]); // it never reached the disk
    expect(removed).toHaveBeenCalledWith({ kind: 'graph', name: 'lib/voice-part' });
    store.getState().redo('lib/voice');
    expect(store.getState().graphs['lib/voice'].doc.description).toBe('extracted');
    expect(store.getState().graphs['lib/voice-part'].doc).toEqual(child);
    off();
  });

  it('redo restores the child as the user left it (edits and its own undo history)', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    store.getState().extractGraph('main', parentAfter(store.getState().graphs.main.doc), 'part', child);
    store.getState().updateGraph('part', setDesc('edited child'));
    store.getState().undo('main');
    expect(store.getState().graphs.part).toBeUndefined();
    store.getState().redo('main');
    expect(store.getState().graphs.part.doc.description).toBe('edited child');
    expect(store.getState().graphs.part.past).toHaveLength(1);
  });

  it('a child saved in the meantime becomes a pending delete on undo (and redo cancels it)', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    store.getState().extractGraph('main', parentAfter(store.getState().graphs.main.doc), 'part', child);
    await store.getState().save();
    store.getState().undo('main');
    expect(store.getState().pendingDeletes.graphs).toEqual(['part']);
    store.getState().redo('main');
    expect(store.getState().graphs.part).toBeDefined();
    expect(store.getState().pendingDeletes.graphs).toEqual([]);
  });

  it('follows a rename of the child; skips the restore when the name was taken meanwhile', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    store.getState().extractGraph('main', parentAfter(store.getState().graphs.main.doc), 'part', child);
    expect(store.getState().renameGraph('part', 'renamed')).toBe(true);
    // the rename rewrote references in main (its own undo step): undo it first, then the extract
    store.getState().undo('main');
    store.getState().undo('main');
    expect(store.getState().graphs.renamed).toBeUndefined();
    expect(store.getState().graphs.part).toBeUndefined();
    store.getState().createGraph('renamed', makeGraph());
    store.getState().redo('main');
    expect(store.getState().graphs.renamed.doc).toEqual(makeGraph()); // the user's new graph is not replaced
  });

  it('rejects an invalid / taken child name or an unknown parent without changing anything', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    const s0 = store.getState();
    expect(store.getState().extractGraph('main', parentAfter(s0.graphs.main.doc), 'lib/voice', child)).toBe(false);
    expect(store.getState().extractGraph('main', parentAfter(s0.graphs.main.doc), 'bad name', child)).toBe(false);
    expect(store.getState().extractGraph('nope', parentAfter(s0.graphs.main.doc), 'part', child)).toBe(false);
    expect(store.getState().graphs).toBe(s0.graphs);
  });
});

describe('markForRewrite and file events', () => {
  it('a file event with the same content keeps the rewrite while the file still has YAML errors, and drops it once it is valid', async () => {
    const { store, api, ws } = await ready({ api: { getAll: async () => all2() } });
    store.getState().markForRewrite('node', 'ui/button');
    const doc = store.getState().nodeTypes['ui/button'].doc;
    const broken: Diagnostic = { id: 'y1', severity: 'error', source: 'yaml', message: 'bad indentation' } as Diagnostic;
    api.getNode.mockResolvedValueOnce({ name: 'ui/button', nodeType: doc, diagnostics: [broken], file: 'nodes/ui/button.yaml', text: '' });
    ws.emit({ type: 'files', changes: [{ kind: 'node', name: 'ui/button', event: 'change' }] });
    await flushPromises();
    await flushPromises();
    expect(store.getState().nodeTypes['ui/button'].dirty).toBe(true);
    api.getNode.mockResolvedValueOnce({ name: 'ui/button', nodeType: doc, diagnostics: [], file: 'nodes/ui/button.yaml', text: '' });
    ws.emit({ type: 'files', changes: [{ kind: 'node', name: 'ui/button', event: 'change' }] });
    await flushPromises();
    await flushPromises();
    expect(store.getState().nodeTypes['ui/button'].dirty).toBe(false);
    expect(store.getState().isDirty()).toBe(false);
  });
});

describe('names that differ only in letter case (one file on macOS / Windows)', () => {
  it('create / rename / extract refuse case-only and folder-case clashes', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    const s = () => store.getState();
    expect(s().createGraph('Main')).toBe(false);
    expect(s().createGraph('Lib/drums')).toBe(false); // folder “Lib” vs “lib”
    expect(s().createGraph('lib/drums')).toBe(true);
    expect(s().createNodeType('UI/knob')).toBe(false);
    expect(s().createNodeType('ui/Button')).toBe(false);
    expect(s().createNodeType('ui/knob')).toBe(true);
    expect(s().renameGraph('lib/drums', 'MAIN')).toBe(false);
    expect(s().renameGraph('main', 'Main')).toBe(false); // case-only rename
    expect(s().renameNodeType('ui/knob', 'UI/knob2')).toBe(false);
    expect(s().renameNodeType('ui/knob', 'ui/Label')).toBe(false);
    expect(s().extractGraph('main', s().graphs.main.doc, 'LIB/part', makeGraph())).toBe(false);
    expect(Object.keys(s().graphs).sort()).toEqual(['lib/drums', 'lib/voice', 'main']);
  });

  it('create / rename / extract refuse names Windows cannot store (the server refuses them at save)', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    const s = () => store.getState();
    expect(s().createGraph('con')).toBe(false);
    expect(s().createGraph('lib/Aux.v2')).toBe(false);
    expect(s().createGraph('drums.')).toBe(false);
    expect(s().createNodeType('ui/nul')).toBe(false);
    expect(s().createNodeType('com0')).toBe(false);
    expect(s().renameGraph('lib/voice', 'lpt1')).toBe(false);
    expect(s().renameNodeType(Object.keys(s().nodeTypes)[0], 'prn')).toBe(false);
    expect(s().extractGraph('main', s().graphs.main.doc, 'parts/con', makeGraph())).toBe(false);
    expect(Object.keys(s().graphs).sort()).toEqual(['lib/voice', 'main']);
    expect(s().createGraph('console')).toBe(true);
  });

  it('a pending delete frees only its exact name (a case variant would be deleted by the same save)', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    store.getState().deleteGraph('lib/voice');
    expect(store.getState().createGraph('Lib/Voice')).toBe(false);
    expect(store.getState().createGraph('lib/voice')).toBe(true);
    expect(store.getState().pendingDeletes.graphs).toEqual([]);
  });
});

describe('updateGraphs: one undo step across several graphs (custom ports on subgraph nodes, spec §7.3)', () => {
  it('edits both graphs; undo / redo in EITHER graph undoes / redoes both', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    const m0 = store.getState().graphs.main.doc;
    const v0 = store.getState().graphs['lib/voice'].doc;
    expect(store.getState().updateGraphs({ main: setDesc('m1'), 'lib/voice': setDesc('v1') })).toBe(true);
    expect(store.getState().graphs.main.doc.description).toBe('m1');
    expect(store.getState().graphs['lib/voice'].doc.description).toBe('v1');
    store.getState().undo('main');
    expect(store.getState().graphs.main.doc).toBe(m0);
    expect(store.getState().graphs['lib/voice'].doc).toBe(v0);
    store.getState().redo('lib/voice');
    expect(store.getState().graphs.main.doc.description).toBe('m1');
    expect(store.getState().graphs['lib/voice'].doc.description).toBe('v1');
    store.getState().undo('lib/voice');
    expect(store.getState().graphs.main.doc).toBe(m0);
    expect(store.getState().graphs['lib/voice'].doc).toBe(v0);
    expect(store.getState().graphs.main.dirty).toBe(false);
  });

  it('amend folds a follow-up edit into the same step (still one undo step in each graph)', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    const m0 = store.getState().graphs.main.doc;
    const v0 = store.getState().graphs['lib/voice'].doc;
    store.getState().updateGraphs({ main: setDesc('m1'), 'lib/voice': setDesc('v1') });
    expect(store.getState().updateGraphs({ main: setDesc('m2'), 'lib/voice': setDesc('v2') }, { amend: true })).toBe(true);
    expect(store.getState().graphs.main.past).toHaveLength(1);
    expect(store.getState().graphs['lib/voice'].past).toHaveLength(1);
    store.getState().undo('lib/voice');
    expect(store.getState().graphs.main.doc).toBe(m0);
    expect(store.getState().graphs['lib/voice'].doc).toBe(v0);
    store.getState().redo('main');
    expect(store.getState().graphs.main.doc.description).toBe('m2');
    expect(store.getState().graphs['lib/voice'].doc.description).toBe('v2');
  });

  it('amend without a matching step records a new one; a graph missing from the step joins it', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    store.getState().updateGraphs({ main: setDesc('m1') }, { amend: true });
    expect(store.getState().graphs.main.past).toHaveLength(1);
    store.getState().updateGraphs({ main: setDesc('m2'), 'lib/voice': setDesc('v2') }, { amend: true });
    expect(store.getState().graphs.main.past).toHaveLength(1);
    expect(store.getState().graphs['lib/voice'].past).toHaveLength(1);
    store.getState().undo('main');
    expect(store.getState().graphs.main.doc.description).not.toBe('m2');
    expect(store.getState().graphs['lib/voice'].doc.description).not.toBe('v2');
  });

  it('an edit in one graph afterwards unlinks: undo then only affects that graph', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    store.getState().updateGraphs({ main: setDesc('m1'), 'lib/voice': setDesc('v1') });
    store.getState().updateGraph('lib/voice', setDesc('v-later'));
    store.getState().undo('main');
    expect(store.getState().graphs.main.doc.description).not.toBe('m1');
    expect(store.getState().graphs['lib/voice'].doc.description).toBe('v-later');
  });

  it('no change → false and no undo step; unknown graphs are ignored', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    const s0 = store.getState().graphs;
    expect(store.getState().updateGraphs({ main: (g) => g, nope: setDesc('x') })).toBe(false);
    expect(store.getState().graphs).toBe(s0);
  });

  it('follows a rename of a member graph', async () => {
    const { store } = await ready({ api: { getAll: async () => all2() } });
    const v0 = store.getState().graphs['lib/voice'].doc;
    store.getState().updateGraphs({ main: setDesc('m1'), 'lib/voice': setDesc('v1') });
    // a rename rewrites references in main (its own step): undo that first
    expect(store.getState().renameGraph('lib/voice', 'lib/voice2')).toBe(true);
    store.getState().undo('main');
    store.getState().undo('main');
    expect(store.getState().graphs['lib/voice2'].doc.description).toBe(v0.description);
  });
});

describe('assets (M3, spec §12): ServerState.assets / AllResponse.assets → store.assets → validation', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const asset = (name: string, patch: Partial<AssetInfo> = {}): AssetInfo => ({
    file: `assets/0123456789abcdef-${name}`,
    size: 10,
    mime: 'image/png',
    sha256: 'ab'.repeat(32),
    ...patch,
  });

  it('is null (unknown) until the server tells, so the validator skips asset checks', async () => {
    const { store, validate } = setup();
    await store.getState().init();
    await vi.advanceTimersByTimeAsync(150);
    expect(store.getState().assets).toBeNull();
    const ctx = validate.mock.calls.at(-1)![0] as ProjectContext;
    expect(ctx.assets).toBeUndefined();
  });

  it('loads from /api/all and passes them to the validator keyed by file', async () => {
    const all = makeAll();
    all.assets = [asset('b.png'), asset('a.png')];
    const { store, validate } = setup({ api: { getAll: async () => all } });
    await store.getState().init();
    await vi.advanceTimersByTimeAsync(150);
    expect(Object.keys(store.getState().assets!)).toEqual(['assets/0123456789abcdef-a.png', 'assets/0123456789abcdef-b.png']);
    const ctx = validate.mock.calls.at(-1)![0] as ProjectContext;
    expect(Object.keys(ctx.assets!).sort()).toEqual(['assets/0123456789abcdef-a.png', 'assets/0123456789abcdef-b.png']);
    expect(ctx.assets!['assets/0123456789abcdef-a.png']).toEqual(asset('a.png'));
  });

  it('WS state with assets replaces them and re-validates; identical lists keep the same object (no re-validation)', async () => {
    const { store, ws, validate } = setup();
    await store.getState().init();
    await vi.advanceTimersByTimeAsync(150);
    validate.mockClear();
    ws.emit({ type: 'state', state: makeServerState({ assets: [asset('a.png')] }) });
    await vi.advanceTimersByTimeAsync(150);
    expect(validate).toHaveBeenCalledTimes(1);
    const first = store.getState().assets;
    expect(Object.keys(first!)).toEqual(['assets/0123456789abcdef-a.png']);
    ws.emit({ type: 'state', state: makeServerState({ assets: [asset('a.png')], head: 'other' }) });
    await vi.advanceTimersByTimeAsync(150);
    expect(store.getState().assets).toBe(first);
    expect(validate).toHaveBeenCalledTimes(1);
    ws.emit({ type: 'state', state: makeServerState({ assets: [asset('a.png', { size: 11 })] }) });
    await vi.advanceTimersByTimeAsync(150);
    expect(store.getState().assets).not.toBe(first);
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it('a WS state without assets (older server) keeps what we know', async () => {
    const all = makeAll();
    all.assets = [asset('a.png')];
    const { store, ws } = setup({ api: { getAll: async () => all } });
    await store.getState().init();
    const before = store.getState().assets;
    ws.emit({ type: 'state', state: makeServerState() });
    expect(store.getState().assets).toBe(before);
  });

  it('getState at load fills assets when /api/all had none', async () => {
    const { store } = setup({ api: { getState: async () => makeServerState({ assets: [asset('z.png')] }) } });
    await store.getState().init();
    expect(Object.keys(store.getState().assets ?? {})).toEqual(['assets/0123456789abcdef-z.png']);
  });

  it('resync after a reconnect takes the assets of /api/all', async () => {
    let assets = [asset('a.png')];
    const { store, reconnect } = setup({ api: { getAll: async () => ({ ...makeAll(), assets }) } });
    await store.getState().init();
    assets = [asset('a.png'), asset('b.png')];
    reconnect();
    await flushPromises(20);
    expect(Object.keys(store.getState().assets!).sort()).toEqual(['assets/0123456789abcdef-a.png', 'assets/0123456789abcdef-b.png']);
  });

  it('noteAssets merges uploads at once (no missing-attachment flash); forgetAssets drops removed files', async () => {
    const { store, validate } = setup();
    await store.getState().init();
    store.getState().noteAssets([asset('up.png')]);
    expect(Object.keys(store.getState().assets!)).toEqual(['assets/0123456789abcdef-up.png']);
    const same = store.getState().assets;
    store.getState().noteAssets([asset('up.png')]);
    expect(store.getState().assets).toBe(same);
    store.getState().noteAssets([]);
    expect(store.getState().assets).toBe(same);
    store.getState().noteAssets([asset('b.png'), asset('up.png', { size: 99 })]);
    expect(store.getState().assets!['assets/0123456789abcdef-up.png'].size).toBe(99);
    expect(Object.keys(store.getState().assets!)).toEqual(['assets/0123456789abcdef-b.png', 'assets/0123456789abcdef-up.png']);
    store.getState().forgetAssets(['assets/0123456789abcdef-up.png', 'assets/nope']);
    expect(Object.keys(store.getState().assets!)).toEqual(['assets/0123456789abcdef-b.png']);
    const kept = store.getState().assets;
    store.getState().forgetAssets(['assets/nope']);
    expect(store.getState().assets).toBe(kept);
    await vi.advanceTimersByTimeAsync(150);
    const ctx = validate.mock.calls.at(-1)![0] as ProjectContext;
    expect(Object.keys(ctx.assets!)).toEqual(['assets/0123456789abcdef-b.png']);
  });

  it('ignores malformed asset entries from the server', async () => {
    const all = makeAll();
    (all as { assets: unknown }).assets = [asset('ok.png'), null, { file: 3 }, 'x', { ...asset('p.png'), file: '__proto__' }];
    const { store } = setup({ api: { getAll: async () => all } });
    await store.getState().init();
    expect(Object.keys(store.getState().assets!)).toEqual(['assets/0123456789abcdef-ok.png']);
  });
});

describe('cloud session (M7, spec §13.6 item 3)', () => {
  beforeEach(() => resetCloudSessionForTests());
  afterEach(() => resetCloudSessionForTests());

  it('a gateway close code on the UI socket, confirmed by the gateway, ends the session with its reason', async () => {
    const t = await ready();
    setSessionProbeForTests(async () => 401);
    await expect(t.socketClosed(WS_CLOSE_ACCESS_REMOVED)).resolves.toBe(true);
    expect(useCloudSession.getState().ended).toBe('access-removed');
  });

  it('(finding 16) a 4401 the gateway does not confirm (GET /_/api/me → 200): not signed out, the socket reconnects', async () => {
    const t = await ready();
    setSessionProbeForTests(async () => 200);
    await expect(t.socketClosed(WS_CLOSE_SIGNED_OUT)).resolves.toBe(false);
    expect(useCloudSession.getState().ended).toBeNull();
  });

  it('4503 ends it at once; an ordinary drop reconnects', async () => {
    const t = await ready();
    await expect(t.socketClosed(1006)).resolves.toBe(false);
    await expect(t.socketClosed(WS_CLOSE_WORKSPACE_STOPPING)).resolves.toBe(true);
    expect(useCloudSession.getState().ended).toBe('workspace-stopped');
  });

  it('when the session ends (e.g. a 401 elsewhere), the UI socket is closed for good', async () => {
    const t = await ready();
    expect(t.ws.closed).toBe(false);
    reportSessionEnd('signed-out');
    expect(t.ws.closed).toBe(true);
  });

  it('a store disposed before the end does not touch its old socket', async () => {
    const t = await ready();
    t.store.getState().dispose();
    expect(t.ws.closed).toBe(true);
    expect(() => reportSessionEnd('signed-out')).not.toThrow();
  });
});

describe('(agent compiles) agentCompileRequested (spec §7.2, §7.6)', () => {
  const agentRec = (id: string, patch: Partial<CompileRecord> = {}): CompileRecord =>
    makeCompile(id, { requestedBy: 'agent', requestReason: 'Made the title pink', requestMessage: 'make the title pink and compile', ...patch });

  /** Record every event, with what the store held when it was emitted. */
  function listen(store: ReturnType<typeof setup>['store']) {
    const events: Array<{ record: CompileRecord; resync: boolean; merged: boolean }> = [];
    const off = onUiEvent('agentCompileRequested', (e) => events.push({ ...e, merged: store.getState().server?.compiles.some((c) => c.id === e.record.id) ?? false }));
    return { events, off };
  }
  const dirty = (store: ReturnType<typeof setup>['store']) => store.getState().updateGraph('main', setDesc('unsaved'));

  it('a compile message with a new agent record (queued) emits once, after the record is merged; later updates of it do not', async () => {
    const { store, ws } = await ready();
    const { events, off } = listen(store);
    ws.emit({ type: 'compile', compile: agentRec('a1') });
    expect(events).toEqual([{ record: agentRec('a1'), resync: false, merged: true }]);
    ws.emit({ type: 'compile', compile: agentRec('a1', { state: 'running', startedAt: T0 }) });
    ws.emit({ type: 'compile', compile: agentRec('a1', { state: 'succeeded', finishedAt: T0 }) });
    ws.emit({ type: 'state', state: makeServerState({ compiles: [agentRec('a1', { state: 'succeeded' })] }) });
    expect(events).toHaveLength(1);
    off();
  });

  it('a dirty tab gets the event from the compile message too (the handler decides info or warning)', async () => {
    const { store, ws } = await ready();
    dirty(store);
    const { events, off } = listen(store);
    ws.emit({ type: 'compile', compile: agentRec('a1') });
    expect(events.map((e) => [e.record.id, e.resync])).toEqual([['a1', false]]);
    off();
  });

  it('no event for a compile the artist requested, nor for an agent record first seen running or ended', async () => {
    const { store, ws } = await ready();
    dirty(store);
    const { events, off } = listen(store);
    ws.emit({ type: 'compile', compile: makeCompile('u1') });
    ws.emit({ type: 'compile', compile: agentRec('a2', { state: 'running' }) });
    ws.emit({ type: 'compile', compile: agentRec('a3', { state: 'cancelled', summary: 'replaced by compile a4' }) });
    expect(events).toEqual([]);
    off();
  });

  it("no event for the page's first state — from GET /api/state — nor later for an id it held", async () => {
    const { store, ws } = await ready({ api: { getState: async () => makeServerState({ compiles: [agentRec('a1'), agentRec('a2', { state: 'running' })] }) } });
    dirty(store);
    const { events, off } = listen(store);
    ws.emit({ type: 'state', state: makeServerState({ compiles: [agentRec('a1'), agentRec('a2', { state: 'running' })] }) });
    ws.emit({ type: 'compile', compile: agentRec('a1') });
    expect(events).toEqual([]);
    off();
  });

  it("no event for the page's first state when it is the WebSocket's (it came before GET /api/state)", async () => {
    let answerState: (s: unknown) => void = () => {};
    const t = setup({ api: { getState: () => new Promise((r) => (answerState = r)) } });
    const { events, off } = listen(t.store);
    const init = t.store.getState().init();
    await vi.waitFor(() => expect(t.connectWs).toHaveBeenCalled());
    t.ws.emit({ type: 'state', state: makeServerState({ compiles: [agentRec('a1')] }) });
    answerState(makeServerState({ compiles: [agentRec('a1')] }));
    await init;
    t.ws.emit({ type: 'compile', compile: agentRec('a1') });
    expect(events).toEqual([]);
    off();
  });

  it('after a reconnect, a dirty tab gets a resync event for each unseen agent compile that is queued or running — once', async () => {
    const t = await ready();
    t.ws.emit({ type: 'compile', compile: agentRec('k1') }); // announced before the drop
    dirty(t.store);
    const { events, off } = listen(t.store);
    t.reconnect();
    t.ws.emit({
      type: 'state',
      state: makeServerState({
        compiles: [
          agentRec('a1'),
          agentRec('a2', { state: 'running', startedAt: T0 }),
          agentRec('a3', { state: 'succeeded', finishedAt: T0 }),
          makeCompile('u1'),
          agentRec('k1', { state: 'running' }),
        ],
      }),
    });
    expect(events.map((e) => [e.record.id, e.resync, e.merged])).toEqual([
      ['a1', true, true],
      ['a2', true, true],
    ]);
    t.ws.emit({ type: 'compile', compile: agentRec('a1', { state: 'running' }) });
    t.ws.emit({ type: 'state', state: makeServerState({ compiles: [agentRec('a1', { state: 'running' }), agentRec('a2', { state: 'running' })] }) });
    expect(events).toHaveLength(2);
    off();
  });

  it('after a reconnect, a clean tab shows nothing — not even when a later message of that compile arrives', async () => {
    const t = await ready();
    const { events, off } = listen(t.store);
    t.reconnect();
    t.ws.emit({ type: 'state', state: makeServerState({ compiles: [agentRec('a1')] }) });
    t.ws.emit({ type: 'compile', compile: agentRec('a1') }); // e.g. its preparation ended, still queued
    expect(events).toEqual([]);
    off();
  });

  it('a later state (no reconnect) that brings an unseen agent compile: a dirty tab warns at once; a clean tab leaves it to its compile message', async () => {
    const t = await ready();
    dirty(t.store);
    const { events, off } = listen(t.store);
    t.ws.emit({ type: 'state', state: makeServerState({ compiles: [agentRec('a1')] }) });
    expect(events.map((e) => [e.record.id, e.resync])).toEqual([['a1', true]]);
    t.ws.emit({ type: 'compile', compile: agentRec('a1') });
    expect(events).toHaveLength(1);
    off();

    const c = await ready();
    const clean = listen(c.store);
    c.ws.emit({ type: 'state', state: makeServerState({ compiles: [agentRec('b1')] }) });
    expect(clean.events).toEqual([]);
    c.ws.emit({ type: 'compile', compile: agentRec('b1') });
    expect(clean.events.map((e) => [e.record.id, e.resync])).toEqual([['b1', false]]);
    clean.off();
  });

  it("the artist's own compile (the POST answer) is never announced, also when its record arrives later", async () => {
    const { store, ws } = await ready({ api: { compile: async () => ({ compile: makeCompile('u9') }) } });
    const { events, off } = listen(store);
    await store.getState().compile();
    ws.emit({ type: 'compile', compile: makeCompile('u9', { state: 'running' }) });
    expect(events).toEqual([]);
    off();
  });
});
