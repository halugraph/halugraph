/**
 * Safe saves (spec §7.2): the store against a small server that checks `base` as the real one does (spec §5.5). An agent
 * writes files behind the store's back; `files` events are sent only where a test says so.
 */
import type { SaveRequest, WsMessage } from '../../shared/api';
import { deepEqual } from '../../shared/util';
import type { Diagnostic, FileChange, GraphDoc, HlgFile, NodeTypeDef, ProjectContext } from '../../shared/types';
import { validateProject } from '../../shared/validate';
import { parseGraphYaml, parseNodeTypeYaml, serializeGraphYaml, serializeNodeTypeYaml } from '../../shared/yaml';
import { ApiRequestError } from '../api/client';
import { flushPromises, makeFakeApi, makeFakeWs, makeGraph, makeHlg, makeNode, makeNodeType, makeProject } from '../test/fixtures';
import { MERGED_TEXT, STALE_RETRIES, SaveConflictError, conflictsOf, createAppStore } from './store';

type Toast = [string, string, { title?: string; persist?: boolean; actions?: { label: string; run: () => void }[] } | undefined];

/** `graphs/`, `nodes/` and `.hlg` as a server holds them. */
class Disk {
  graphs = new Map<string, string>();
  nodes = new Map<string, string>();
  hlg: HlgFile = makeHlg();
  saves: SaveRequest[] = [];
  /** Runs when a save arrives, before it is checked. */
  onSave: (n: number) => void | Promise<void> = () => {};

  graph(name: string): GraphDoc | null {
    const text = this.graphs.get(name);
    return text === undefined ? null : parseGraphYaml(text, name).value;
  }
  writeGraph(name: string, doc: GraphDoc) {
    this.graphs.set(name, serializeGraphYaml(doc));
  }
  editGraph(name: string, fn: (g: GraphDoc) => GraphDoc) {
    this.writeGraph(name, fn(this.graph(name)!));
  }
  writeNode(name: string, def: NodeTypeDef) {
    this.nodes.set(name, serializeNodeTypeYaml(def));
  }
  readGraph(name: string) {
    const text = this.graphs.get(name);
    if (text === undefined) throw new ApiRequestError(404, { error: 'unknown graph' });
    const parsed = parseGraphYaml(text, name);
    return { name, file: `graphs/${name}.yml`, text, graph: parsed.value, diagnostics: parsed.diagnostics };
  }
  readNode(name: string) {
    const text = this.nodes.get(name);
    if (text === undefined) throw new ApiRequestError(404, { error: 'unknown node type' });
    const parsed = parseNodeTypeYaml(text, name);
    return { name, file: `nodes/${name}.yaml`, text, nodeType: parsed.value, diagnostics: parsed.diagnostics };
  }
  all() {
    return {
      hlg: this.hlg,
      graphs: Object.fromEntries([...this.graphs.keys()].map((n) => [n, this.readGraph(n)])),
      nodes: Object.fromEntries([...this.nodes.keys()].map((n) => [n, this.readNode(n)])),
    };
  }
  async save(sent: SaveRequest) {
    const req = JSON.parse(JSON.stringify(sent)) as SaveRequest;
    this.saves.push(req);
    await this.onSave(this.saves.length);
    const next = {
      graphs: new Map<string, string | null>([...(req.deleted?.graphs ?? []).map((n) => [n, null] as const), ...Object.entries(req.graphs ?? {}).map(([n, d]) => [n, serializeGraphYaml(d)] as const)]),
      nodes: new Map<string, string | null>([...(req.deleted?.nodes ?? []).map((n) => [n, null] as const), ...Object.entries(req.nodes ?? {}).map(([n, d]) => [n, serializeNodeTypeYaml(d)] as const)]),
    };
    const stale: { graphs?: string[]; nodes?: string[]; hlg?: string[] } = {};
    for (const kind of ['graphs', 'nodes'] as const) {
      const names = [...next[kind]].filter(([n, text]) => {
        const base = req.base?.[kind];
        const now = this[kind].get(n) ?? null;
        return base && Object.hasOwn(base, n) && now !== base[n] && now !== text;
      });
      if (names.length) stale[kind] = names.map(([n]) => n);
    }
    const now = this.hlg as unknown as Record<string, unknown>;
    const base = (req.base?.hlg ?? {}) as Record<string, unknown>;
    const fields = Object.entries(req.hlg ?? {}).filter(([k, v]) => !deepEqual(now[k], base[k]) && !deepEqual(now[k], v));
    if (fields.length) stale.hlg = fields.map(([k]) => k);
    if (Object.keys(stale).length) throw new ApiRequestError(409, { error: 'changed on disk since you loaded it', code: 'stale', stale });
    for (const kind of ['graphs', 'nodes'] as const) {
      for (const [n, text] of next[kind]) {
        if (text === null) this[kind].delete(n);
        else this[kind].set(n, text);
      }
    }
    this.hlg = { ...this.hlg, ...req.hlg };
    return { commit: 'c0ffee', message: 'Save', written: [], deleted: [] };
  }
}

async function open(prepare: (d: Disk) => void = () => {}, validate: (ctx: ProjectContext) => Diagnostic[] = () => []) {
  const disk = new Disk();
  disk.writeGraph('main', makeGraph([makeNode('app', 'output'), makeNode('knob')], 'start'));
  disk.writeGraph('voice', makeGraph([makeNode('osc')]));
  disk.writeNode('ui/button', makeNodeType());
  prepare(disk);
  const api = makeFakeApi({
    getAll: async () => disk.all(),
    getGraph: async (name: string) => disk.readGraph(name),
    getNode: async (name: string) => disk.readNode(name),
    getProject: async () => makeProject({ hlg: disk.hlg }),
    save: async (req: SaveRequest) => disk.save(req),
  });
  const ws = makeFakeWs();
  let shown = 0;
  const notify = vi.fn(() => `toast${++shown}`);
  const dismissed: string[] = [];
  let onReconnect = () => {};
  const store = createAppStore({
    api,
    connectWs: (o) => {
      onReconnect = o.onReconnect ?? onReconnect;
      return ws.conn;
    },
    notify,
    dismiss: (id) => void dismissed.push(id),
    validate,
    now: () => 0,
    validationDelay: 100,
  });
  await store.getState().init();
  const s = () => store.getState();
  const toasts = () => notify.mock.calls as unknown as Toast[];
  return {
    disk,
    api,
    s,
    toasts,
    dismissed,
    reconnect: () => onReconnect(),
    press: (label: string) => {
      const toast = toasts().findLast(([, , o]) => o?.actions?.some((a) => a.label === label));
      expect(toast, `a toast with ${label}`).toBeDefined();
      toast![2]!.actions!.find((a) => a.label === label)!.run();
    },
    event: async (...changes: FileChange[]) => {
      ws.emit({ type: 'files', changes } as WsMessage);
      await flushPromises(30);
    },
  };
}

const changed = (name: string, kind: FileChange['kind'] = 'graph'): FileChange => ({ kind, name, event: 'change' });
const describeIt = (description: string) => (g: GraphDoc): GraphDoc => ({ ...g, description });
const act = (id: string, action: string) => (g: GraphDoc): GraphDoc => ({ ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, action } : n)) });
const addNode = (id: string) => (g: GraphDoc): GraphDoc => ({ ...g, nodes: [...g.nodes, makeNode(id)] });
const ids = (g: GraphDoc | null | undefined) => g?.nodes.map((n) => n.id);

describe('a save says what it is based on', () => {
  it('the text of every file it writes or deletes, null for a new one, the former project settings', async () => {
    const { disk, s } = await open();
    const [main, voice, button] = [disk.graphs.get('main'), disk.graphs.get('voice'), disk.nodes.get('ui/button')];
    s().updateGraph('main', describeIt('mine'));
    s().renameGraph('voice', 'lead');
    s().deleteNodeType('ui/button');
    s().createNodeType('ui/new');
    s().setHlg({ description: 'v' });
    await s().save();
    expect(disk.saves[0].base).toEqual({ graphs: { main, voice, lead: null }, nodes: { 'ui/button': button, 'ui/new': null }, hlg: { description: 'A demo project' } });
    expect(disk.saves[0].hlg).toEqual({ description: 'v' });
    expect(s().isDirty()).toBe(false);
  });

  it('after a save the text that was sent; after a reload, a merge or an event the new one', async () => {
    const { disk, s, event } = await open();
    s().updateGraph('main', describeIt('one'));
    await s().save();
    expect(s().graphs.main.baseText).toBe(disk.graphs.get('main'));
    s().updateGraph('main', describeIt('two'));
    await s().save();
    disk.editGraph('main', addNode('agent'));
    await event(changed('main'));
    expect(s().graphs.main.baseText).toBe(disk.graphs.get('main'));
    s().updateGraph('main', describeIt('three'));
    await s().save();
    disk.graphs.set('main', `# written by hand\n${disk.graphs.get('main')}`); // the same content, another text
    await event(changed('main'));
    s().updateGraph('main', describeIt('four'));
    await s().save();
    expect(disk.saves).toHaveLength(4); // none was refused
    expect(disk.graph('main')?.description).toBe('four');
  });

  it('a graph made again under a name whose delete is pending replaces that file', async () => {
    const { disk, s } = await open();
    s().deleteGraph('voice');
    expect(s().createGraph('voice', makeGraph([], 'again'))).toBe(true);
    await s().save();
    expect(disk.saves).toHaveLength(1);
    expect(disk.graph('voice')?.description).toBe('again');
    s().deleteGraph('voice');
    s().renameGraph('main', 'voice');
    await s().save();
    expect([...disk.graphs.keys()]).toEqual(['voice']);
    expect(disk.saves).toHaveLength(2);
  });

  it('a graph brought back by redo after its delete was saved is written again', async () => {
    const { disk, s } = await open();
    s().extractGraph('main', describeIt('calls part')(s().graphs.main.doc), 'part', makeGraph([], 'part'));
    await s().save();
    s().undo('main');
    await s().save();
    expect(disk.graph('part')).toBeNull();
    s().redo('main');
    await s().save();
    expect(disk.graph('part')?.description).toBe('part');
    expect(disk.graph('main')?.description).toBe('calls part');
    expect(disk.saves).toHaveLength(3);
  });
});

describe('the file of an unsaved graph changed', () => {
  it('its event is held back: the save is refused, both changes end up on disk in one commit, as one undo step', async () => {
    const { disk, s, toasts } = await open();
    s().updateGraph('main', act('knob', 'mine'));
    const mine = s().graphs.main;
    disk.editGraph('main', addNode('agent'));
    await s().save('msg');
    expect(disk.saves).toHaveLength(2);
    expect(disk.saves[1].message).toBe('msg');
    expect(ids(disk.graph('main'))).toEqual(['app', 'knob', 'agent']);
    expect(disk.graph('main')!.nodes[1].action).toBe('mine');
    expect(s().graphs.main).toMatchObject({ dirty: false, conflict: false });
    expect(s().graphs.main.past).toHaveLength(mine.past.length + 1);
    expect(toasts()).toEqual([[MERGED_TEXT, 'info', { title: 'Graph "main"' }]]);
    s().undo('main');
    expect(s().graphs.main.doc).toBe(mine.doc);
  });

  it('an event: merged at once, still unsaved, on the new base', async () => {
    const { disk, s, toasts, event } = await open();
    s().updateGraph('main', act('knob', 'mine'));
    disk.editGraph('main', addNode('agent'));
    await event(changed('main'));
    expect(s().graphs.main).toMatchObject({ dirty: true, conflict: false });
    expect(ids(s().graphs.main.doc)).toEqual(['app', 'knob', 'agent']);
    expect(toasts().map((t) => t[0])).toEqual(["Merged the agent's change into your edits"]);
    await s().save();
    expect(disk.saves).toHaveLength(1);
  });

  it('a real clash: the save throws, nothing is written, and the user is asked; Keep mine saves theirs away', async () => {
    const { disk, s, toasts, press } = await open();
    s().updateGraph('main', describeIt('mine'));
    s().updateGraph('voice', describeIt('voice'));
    disk.editGraph('main', describeIt('theirs'));
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
    expect(disk.graph('main')?.description).toBe('theirs');
    expect(disk.graph('voice')?.description).toBe('');
    expect(s().graphs.main).toMatchObject({ dirty: true, conflict: true });
    expect(s().saving).toBe(false);
    expect(toasts()).toHaveLength(1);
    await expect(s().save()).rejects.toThrow('graph "main"');
    expect(disk.saves).toHaveLength(1); // nothing in conflict is ever sent
    press('Keep mine');
    await s().save();
    expect(disk.graph('main')?.description).toBe('mine');
  });

  it('Keep mine counts for the version it was asked about: changed once more, it is asked again', async () => {
    const { disk, s, toasts, event } = await open();
    s().updateGraph('main', describeIt('mine'));
    disk.editGraph('main', describeIt('theirs 1'));
    await event(changed('main'));
    const shown = conflictsOf(s());
    const keepOld = toasts()[0][2]!.actions![1].run;
    disk.editGraph('main', describeIt('theirs 2'));
    await event(changed('main'));
    keepOld();
    s().overwrite(shown);
    expect(s().graphs.main.conflict).toBe(true);
    s().overwrite(conflictsOf(s()));
    expect(s().graphs.main.conflict).toBe(false);
    disk.editGraph('main', describeIt('theirs 3')); // no event
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
    expect(disk.graph('main')?.description).toBe('theirs 3');
  });

  it('while in conflict nothing is merged: the first change would be undone without a word', async () => {
    const { disk, s, event } = await open();
    s().updateGraph('main', describeIt('mine'));
    disk.editGraph('main', (g) => describeIt('theirs')(addNode('a')(g)));
    await event(changed('main'));
    disk.editGraph('main', (g) => describeIt('theirs')(addNode('b')(g)));
    await event(changed('main'));
    expect(s().graphs.main.conflict).toBe(true);
    expect(ids(s().graphs.main.doc)).toEqual(['app', 'knob']);
  });

  it.each([
    ['the new file has YAML errors', false],
    ['the known file had YAML errors', true],
  ])('%s: no merge', async (_what, first) => {
    const broken = 'description: start\nnodes:\n  - id: app\n    type: output\n  - id: [\n';
    const { disk, s, event } = await open((d) => void (first && d.graphs.set('main', broken)));
    s().updateGraph('main', act('app', 'mine'));
    if (first) disk.writeGraph('main', makeGraph([makeNode('app', 'output')], 'repaired'));
    else disk.graphs.set('main', broken);
    await event(changed('main'));
    expect(s().graphs.main.conflict).toBe(true);
  });

  it('a file that is now broken but reads the same is a conflict too: a save would drop the broken part', async () => {
    const { disk, s, event } = await open();
    s().updateGraph('main', describeIt('mine'));
    disk.graphs.set('main', `${disk.graphs.get('main')}broken: [\n`);
    await event(changed('main'));
    expect(deepEqual(s().graphs.main.base.nodes.map((n) => n.id), ['app', 'knob'])).toBe(true);
    expect(s().graphs.main.conflict).toBe(true);
  });

  it('a merge with more errors than either side is a conflict', async () => {
    const two = (ctx: ProjectContext): Diagnostic[] =>
      ctx.graphs.main?.nodes.some((n) => n.id === 'a') && ctx.graphs.main.nodes.some((n) => n.id === 'b') ? [{ id: 'x', severity: 'error', code: 'c', message: 'm', source: 'validator' }] : [];
    const { disk, s } = await open(undefined, two);
    s().updateGraph('main', addNode('a'));
    disk.editGraph('main', addNode('b'));
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
    expect(ids(disk.graph('main'))).toEqual(['app', 'knob', 'b']);
  });

  it('a merge that repairs one error and brings another is a conflict', async () => {
    const io = (id: string) => (g: GraphDoc): GraphDoc => ({ ...g, nodes: [...g.nodes, makeNode(id, 'graph-input', { outputs: [{ name: 'freq', connection: [] }] })] });
    const { disk, s } = await open((d) => d.editGraph('main', (g) => ({ ...g, nodes: [...g.nodes, { ...makeNode('sub', 'subgraph'), graph: 'gone' }] })), validateProject);
    s().updateGraph('main', io('a'));
    disk.editGraph('main', (g) => io('b')({ ...g, nodes: g.nodes.filter((n) => n.id !== 'sub') }));
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
  });

  it('the same change on disk already: nothing to do', async () => {
    const { disk, s, toasts } = await open();
    s().updateGraph('main', describeIt('same'));
    disk.editGraph('main', describeIt('same'));
    await s().save();
    expect(disk.saves).toHaveLength(1);
    expect(toasts()).toEqual([]);
  });

  it('deleted on disk: a conflict, and Keep mine writes it again', async () => {
    const { disk, s, press } = await open();
    s().updateGraph('main', describeIt('mine'));
    disk.graphs.delete('main');
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
    expect(disk.graph('main')).toBeNull();
    press('Keep mine');
    await s().save();
    expect(disk.graph('main')?.description).toBe('mine');
  });

  it('a new graph whose name the agent used meanwhile: a conflict', async () => {
    const { disk, s } = await open();
    s().createGraph('echo', makeGraph([], 'mine'));
    disk.writeGraph('echo', makeGraph([], 'theirs'));
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
    expect(disk.graph('echo')?.description).toBe('theirs');
  });
});

describe('a name changed here, used once more on disk', () => {
  const calls = (id: string, graph: string) => (g: GraphDoc): GraphDoc => ({ ...g, nodes: [...g.nodes, { ...makeNode(id, 'subgraph'), graph }] });
  const project = (d: Disk) => {
    d.writeNode('output', makeNodeType());
    d.writeNode('ui/knob', makeNodeType());
    d.editGraph('main', calls('one', 'voice'));
    d.editGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'knob' ? { ...n, type: 'ui/button' } : n)) }));
    d.writeGraph('voice', makeGraph([]));
    d.writeGraph('other', makeGraph([]));
  };
  const targets = (g: GraphDoc | null | undefined) => g?.nodes.flatMap((n) => (n.type === 'subgraph' ? [`${n.id}:${n.graph}`] : []));
  const noErrors = (d: Disk) =>
    expect(
      validateProject({ graphs: Object.fromEntries([...d.graphs.keys()].map((n) => [n, d.graph(n)!])), nodeTypes: Object.fromEntries([...d.nodes.keys()].map((n) => [n, parseNodeTypeYaml(d.nodes.get(n)!, n).value])), main: 'main' }).filter((x) => x.severity === 'error'),
    ).toEqual([]);

  it('a renamed graph: the new call follows the new name, after a stale save and after an event', async () => {
    for (const byEvent of [false, true]) {
      const { disk, s, toasts, event } = await open(project, validateProject);
      s().renameGraph('voice', 'lead');
      disk.editGraph('main', calls('two', 'voice'));
      if (byEvent) await event(changed('main'));
      await s().save();
      expect(targets(disk.graph('main'))).toEqual(['one:lead', 'two:lead']);
      expect([...disk.graphs.keys()].sort()).toEqual(['lead', 'main', 'other']);
      expect(toasts().map(([m]) => m)).toEqual([MERGED_TEXT]);
      noErrors(disk);
    }
  });

  it('a graph without unsaved edits, and a new one, follow too', async () => {
    const { disk, s, event } = await open(project, validateProject);
    s().renameGraph('voice', 'tmp');
    s().renameGraph('tmp', 'lead');
    disk.editGraph('other', calls('two', 'voice'));
    disk.writeGraph('new', calls('three', 'voice')(makeGraph([])));
    await event(changed('other'), changed('new'));
    await s().save();
    expect([targets(disk.graph('other')), targets(disk.graph('new'))]).toEqual([['two:lead'], ['three:lead']]);
    noErrors(disk);
    // the rename is on disk now: a later use of the old name is what it says
    disk.editGraph('other', calls('four', 'voice'));
    await event(changed('other'));
    expect(targets(s().graphs.other.doc)).toEqual(['two:lead', 'four:voice']);
  });

  it('two graphs that changed names with each other', async () => {
    const { disk, s } = await open(project, validateProject);
    s().renameGraph('voice', 'tmp');
    s().renameGraph('other', 'voice');
    s().renameGraph('tmp', 'other');
    disk.editGraph('main', (g) => calls('three', 'other')(calls('two', 'voice')(g)));
    await s().save();
    expect(targets(disk.graph('main'))).toEqual(['one:other', 'two:other', 'three:voice']);
  });

  it('a renamed node type', async () => {
    const { disk, s } = await open(project, validateProject);
    s().renameNodeType('ui/button', 'ui/push');
    disk.editGraph('main', (g) => ({ ...g, nodes: [...g.nodes, makeNode('more', 'ui/button')] }));
    await s().save();
    expect(disk.graph('main')?.nodes.filter((n) => n.type === 'ui/push').map((n) => n.id)).toEqual(['knob', 'more']);
    noErrors(disk);
  });

  it('a deleted graph or node type: the user is asked', async () => {
    for (const what of ['graph', 'type'] as const) {
      const { disk, s } = await open(project, validateProject);
      s().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.filter((n) => n.id !== 'one' && n.id !== 'knob') }));
      if (what === 'graph') s().deleteGraph('voice');
      else s().deleteNodeType('ui/button');
      disk.editGraph('main', what === 'graph' ? calls('two', 'voice') : (g) => ({ ...g, nodes: [...g.nodes, makeNode('more', 'ui/button')] }));
      const before = new Map([...disk.graphs, ...disk.nodes]);
      await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
      expect(new Map([...disk.graphs, ...disk.nodes])).toEqual(before);
    }
  });

  it('a delete that was dropped: the old name is a graph of its own again', async () => {
    const { disk, s, event, press } = await open(project, validateProject);
    s().renameGraph('voice', 'lead');
    disk.editGraph('voice', describeIt('theirs'));
    await event(changed('voice'));
    press('Keep it');
    await flushPromises(30);
    disk.editGraph('other', calls('two', 'voice'));
    await event(changed('other'));
    expect(targets(s().graphs.other.doc)).toEqual(['two:voice']);
  });
});

describe('asked again after Cancel', () => {
  it('about every conflict without a banner on screen; the notification stays until it is settled', async () => {
    const { disk, s, toasts, event, dismissed } = await open();
    s().updateGraph('main', describeIt('mine'));
    disk.editGraph('main', describeIt('theirs'));
    await event(changed('main'));
    const first = toasts().length;
    s().remindConflicts((c) => c.kind === 'graph' && c.name === 'main');
    expect(toasts()).toHaveLength(first);
    s().remindConflicts();
    expect(toasts()).toHaveLength(first + 1);
    expect(toasts().at(-1)![2]).toMatchObject({ title: 'External change', persist: true });
    expect(dismissed).toEqual(['toast1']);
    await s().resolveConflict('graph', 'main', 'reload');
    expect(dismissed).toEqual(['toast1', 'toast2']);
    expect(s().graphs.main.doc.description).toBe('theirs');
  });
});

describe('changes during the retry', () => {
  it('a second and a third change are merged too', async () => {
    const { disk, s } = await open();
    s().updateGraph('main', act('knob', 'mine'));
    disk.onSave = (n) => void (n <= STALE_RETRIES && disk.editGraph('main', addNode(`a${n}`)));
    await s().save();
    expect(disk.saves).toHaveLength(STALE_RETRIES + 1);
    expect(ids(disk.graph('main'))).toEqual(['app', 'knob', 'a1', 'a2', 'a3']);
    expect(disk.graph('main')!.nodes[1].action).toBe('mine');
  });

  it('a file that never rests: after three retries the user is asked, with everything merged so far', async () => {
    const { disk, s, toasts, press } = await open();
    s().updateGraph('main', act('knob', 'mine'));
    disk.onSave = (n) => disk.editGraph('main', addNode(`a${n}`));
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
    expect(disk.saves).toHaveLength(STALE_RETRIES + 1);
    expect(s().graphs.main.conflict).toBe(true);
    expect(toasts().at(-1)![2]!.actions!.map((a) => a.label)).toEqual(['Reload', 'Keep mine']);
    disk.onSave = () => {};
    press('Keep mine');
    await s().save();
    expect(ids(disk.graph('main'))).toEqual(['app', 'knob', 'a1', 'a2', 'a3', 'a4']);
  });

  it('the new version cannot be fetched: the save fails and everything stays unsaved', async () => {
    const { disk, api, s } = await open();
    s().updateGraph('main', act('knob', 'mine'));
    disk.editGraph('main', addNode('agent'));
    api.getGraph.mockRejectedValueOnce(new ApiRequestError(0, { error: 'cannot reach the halugraph server' }));
    await expect(s().save()).rejects.toThrow('cannot reach');
    expect(s().graphs.main).toMatchObject({ dirty: true, conflict: false });
    expect(s().saving).toBe(false);
    await s().save();
    expect(ids(disk.graph('main'))).toEqual(['app', 'knob', 'agent']);
  });

  it('a change the agent makes right after the save, seen before its answer, is taken once the answer is there', async () => {
    const { disk, s, toasts, event } = await open();
    s().updateGraph('main', describeIt('mine'));
    let answer = () => {};
    const save = disk.save.bind(disk);
    disk.save = async (req) => {
      const res = await save(req);
      disk.editGraph('main', describeIt('theirs, on top of mine'));
      await new Promise<void>((r) => (answer = r));
      return res;
    };
    const p = s().save();
    await flushPromises(20);
    await event(changed('main'));
    expect(s().graphs.main).toMatchObject({ conflict: false, dirty: true });
    answer();
    await p;
    await flushPromises(30);
    expect(s().graphs.main).toMatchObject({ conflict: false, dirty: false });
    expect(s().graphs.main.doc.description).toBe('theirs, on top of mine');
    expect(toasts()).toEqual([]);
  });

  it('a read that began before a save and ends after it does not bring the old version back', async () => {
    const { disk, api, s, event } = await open();
    const old = disk.readGraph('main');
    let answer = (_v: unknown) => {};
    api.getGraph.mockImplementationOnce(() => new Promise((r) => (answer = r)) as never);
    await event(changed('main'));
    s().updateGraph('main', describeIt('mine'));
    await s().save();
    answer(old);
    await flushPromises(30);
    expect(s().graphs.main.doc.description).toBe('mine');
  });
});

describe('node types are not merged', () => {
  it('a stale one goes straight to the question', async () => {
    const { disk, s } = await open();
    s().updateNodeType('ui/button', (d) => ({ ...d, color: '#fff' }));
    disk.writeNode('ui/button', makeNodeType({ description: 'theirs' }));
    await expect(s().save()).rejects.toThrow('node type "ui/button"');
    expect(disk.readNode('ui/button').nodeType.description).toBe('theirs');
    expect(s().nodeTypes['ui/button'].conflict).toBe(true);
    await s().resolveConflict('node', 'ui/button', 'reload');
    expect(s().nodeTypes['ui/button'].doc.description).toBe('theirs');
  });
});

describe('deleted here, changed on disk', () => {
  it.each(['event', 'save'])('found by the %s: Delete anyway / Keep it', async (by) => {
    const { disk, s, toasts, press, event } = await open();
    s().deleteGraph('voice');
    disk.editGraph('voice', describeIt('theirs'));
    if (by === 'event') await event(changed('voice'));
    else await expect(s().save()).rejects.toThrow('graph "voice" (deleted here)');
    expect(toasts().at(-1)![2]!.actions!.map((a) => a.label)).toEqual(['Delete anyway', 'Keep it']);
    expect(disk.graph('voice')?.description).toBe('theirs');
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
    press('Keep it');
    await flushPromises(20);
    expect(s().pendingDeletes.graphs).toEqual([]);
    expect(s().graphs.voice).toMatchObject({ dirty: false, conflict: false });
    expect(s().graphs.voice.doc.description).toBe('theirs');
  });

  it('Delete anyway deletes the version it was asked about, not a later one', async () => {
    const { disk, s, press, event } = await open();
    s().deleteNodeType('ui/button');
    disk.writeNode('ui/button', makeNodeType({ description: 'theirs' }));
    await event(changed('ui/button', 'node'));
    press('Delete anyway');
    disk.writeNode('ui/button', makeNodeType({ description: 'theirs 2' }));
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
    expect(disk.nodes.has('ui/button')).toBe(true);
    press('Delete anyway');
    await s().save();
    expect(disk.nodes.has('ui/button')).toBe(false);
  });

  it('a rename: the old name is asked about, and neither half is written before', async () => {
    const { disk, s, press } = await open();
    s().renameGraph('voice', 'lead');
    disk.editGraph('voice', describeIt('theirs'));
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
    expect([...disk.graphs.keys()]).toEqual(['main', 'voice']);
    press('Keep it');
    await flushPromises(20);
    await s().save();
    expect(disk.graph('voice')?.description).toBe('theirs');
    expect(ids(disk.graph('lead'))).toEqual(['osc']);
  });

  it('a graph in conflict that is deleted here stays a question', async () => {
    const { disk, s, event } = await open();
    s().updateGraph('voice', describeIt('mine'));
    disk.editGraph('voice', describeIt('theirs'));
    await event(changed('voice'));
    s().deleteGraph('voice');
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
    expect(disk.graph('voice')?.description).toBe('theirs');
  });

  it('gone on disk as well, or only written differently: no question', async () => {
    const { disk, s, toasts, event } = await open();
    s().deleteGraph('voice');
    disk.graphs.set('voice', `# a comment\n${disk.graphs.get('voice')}`);
    await event(changed('voice'));
    expect(toasts()).toEqual([]);
    disk.graphs.delete('voice');
    await s().save();
    expect(s().pendingDeletes.graphs).toEqual([]);
  });

  it('deleted while the save is writing it: the next save deletes what that one wrote', async () => {
    const { disk, s, toasts } = await open();
    s().updateGraph('voice', describeIt('mine'));
    disk.onSave = () => s().deleteGraph('voice');
    await s().save();
    disk.onSave = () => {};
    await s().save();
    expect(disk.graph('voice')).toBeNull();
    expect(toasts()).toEqual([]);
  });
});

describe('project settings', () => {
  it('another setting changed on disk: both stay', async () => {
    const { disk, s, toasts, event } = await open();
    s().setHlg({ name: 'mine' });
    disk.hlg = makeHlg({ description: 'theirs' });
    await s().save(); // (no event yet: only the changed setting is sent, so nothing is stale)
    expect(disk.saves).toHaveLength(1);
    expect(disk.hlg).toMatchObject({ name: 'mine', description: 'theirs' });
    s().setHlg({ name: 'mine 2' });
    await event(changed('', 'project'));
    expect(s().hlg).toMatchObject({ name: 'mine 2', description: 'theirs' });
    expect(s()).toMatchObject({ hlgDirty: true, hlgConflict: false });
    expect(toasts()).toEqual([[MERGED_TEXT, 'info', { title: 'Project settings' }]]);
  });

  it('the same setting: Reload / Keep mine, and nothing is saved before', async () => {
    const { disk, s, press } = await open();
    s().setHlg({ name: 'mine' });
    disk.hlg = makeHlg({ name: 'theirs' });
    await expect(s().save()).rejects.toThrow('project settings');
    expect(disk.hlg.name).toBe('theirs');
    expect(s().hlgConflict).toBe(true);
    press('Keep mine');
    disk.hlg = makeHlg({ name: 'theirs 2' });
    await expect(s().save()).rejects.toBeInstanceOf(SaveConflictError);
    press('Keep mine');
    await s().save();
    expect(disk.hlg.name).toBe('mine');
  });

  it('Reload takes the settings on disk; an event asks as well', async () => {
    const { disk, s, press, event } = await open();
    s().setHlg({ name: 'mine' });
    disk.hlg = makeHlg({ name: 'theirs', description: 'theirs too' });
    await event(changed('', 'project'));
    expect(s().hlgConflict).toBe(true);
    press('Reload');
    expect(s().hlg).toEqual(disk.hlg);
    expect(s()).toMatchObject({ hlgDirty: false, hlgConflict: false });
  });
});

describe('after a reconnect', () => {
  it('graphs are merged and deletes asked about like after an event', async () => {
    const { disk, s, toasts, reconnect } = await open();
    s().updateGraph('main', act('knob', 'mine'));
    s().deleteGraph('voice');
    disk.editGraph('main', addNode('agent'));
    disk.editGraph('voice', describeIt('theirs'));
    reconnect();
    await flushPromises(30);
    expect(ids(s().graphs.main.doc)).toEqual(['app', 'knob', 'agent']);
    expect(conflictsOf(s()).map((c) => [c.name, c.deletedHere])).toEqual([['voice', true]]);
    expect(toasts()).toHaveLength(2);
  });
});

it('compile() saves first, so a conflict stops it', async () => {
  const { disk, api, s } = await open();
  s().updateGraph('main', describeIt('mine'));
  disk.editGraph('main', describeIt('theirs'));
  await expect(s().compile()).rejects.toBeInstanceOf(SaveConflictError);
  expect(api.compile).not.toHaveBeenCalled();
});

it('an ordinary 409 (a name that differs only in case) is no retry', async () => {
  const { disk, s } = await open();
  s().updateGraph('main', describeIt('mine'));
  disk.onSave = () => {
    throw new ApiRequestError(409, { error: 'differs only in upper/lower case' });
  };
  await expect(s().save()).rejects.toThrow('upper/lower case');
  expect(disk.saves).toHaveLength(1);
});
