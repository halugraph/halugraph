/** The view state's pure functions (which view a project starts in, what it shows) and what the browser remembers. */
import { parseGraphYaml } from '../../shared/yaml';
import type { CompileRecord, Diagnostic, GraphDoc } from '../../shared/types';
import { makeCompile, makeGraph, makeHlg, makeNode, makeProject, makeServerState } from '../test/fixtures';
import { SEEDED_TEXTS } from './seeds';
import { useStore, type GraphState } from './store';
import {
  VIEW_KEY,
  VIEW_LIMIT,
  arrangementOf,
  availableParts,
  chatOnly,
  compileOffered,
  decideView,
  graphInView,
  graphToOpen,
  installView,
  isNewProject,
  isPhone,
  loadViews,
  parseViews,
  partsOnScreen,
  rememberView,
  resetViewForTests,
  saveView,
  startView,
  useView,
  type Form,
  type Part,
  type StoredViews,
  type View,
} from './view';

const seeded = import.meta.glob('../../../templates/project/graphs/**/*.yml', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

const graphState = (name: string, doc: GraphDoc, diagnostics: Diagnostic[] = []): GraphState => ({ name, doc, base: doc, dirty: false, diagnostics, conflict: false, onDisk: true, past: [], future: [], lastEdit: null });

/** The part of the store the functions read. */
const project = (graphs: Record<string, GraphDoc>, compiles: CompileRecord[] = [], main = 'main') => ({
  graphs: Object.fromEntries(Object.entries(graphs).map(([name, doc]) => [name, graphState(name, doc)])),
  server: makeServerState({ compiles }),
  hlg: makeHlg({ main }),
});

/** What halugraph seeds: a main graph with a comment and the App node, and the examples. */
const seededGraphs = (): Record<string, GraphDoc> =>
  Object.fromEntries(Object.entries(seeded).map(([file, text]) => [file.split('/templates/project/graphs/')[1].replace(/\.yml$/, ''), parseGraphYaml(text).value]));

const button = makeGraph([makeNode('b')]);
const appOnly = makeGraph([makeNode('note', 'comment'), makeNode('app', 'output')]);

class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem = (key: string): string | null => this.items.get(key) ?? null;
  setItem = (key: string, value: string): void => void this.items.set(key, value);
}
const blocked = {
  getItem: (): string | null => {
    throw new Error('blocked');
  },
  setItem: (): void => {
    throw new Error('quota');
  },
};

describe('isPhone', () => {
  /** A window whose media queries are answered from its width and pointer. */
  const win = (width: number, screen: [number, number], coarse: boolean) =>
    ({
      screen: { width: screen[0], height: screen[1] },
      matchMedia: (query: string) => {
        const max = /max-width:\s*([\d.]+)px/.exec(query);
        return { matches: max ? width <= Number(max[1]) : /pointer:\s*coarse/.test(query) && coarse };
      },
    }) as unknown as Window;

  it.each([
    ['a phone', win(390, [390, 844], true), true],
    ['a phone held sideways', win(844, [844, 390], true), true],
    ['a phone held sideways whose browser reports the upright screen', win(844, [390, 844], true), true],
    ['a tablet', win(820, [820, 1180], true), false],
    ['a tablet with its keyboard open (only the height changes)', win(1180, [1180, 820], true), false],
    ['a small tablet upright', win(744, [744, 1133], true), true],
    ['a narrow desktop window', win(767, [1920, 1080], false), true],
    ['a desktop window of exactly 768 px', win(768, [1920, 1080], false), false],
    ['a desktop with a very low screen and a mouse', win(1280, [1280, 480], false), false],
  ])('%s', (_name, w, phone) => {
    expect(isPhone(w)).toBe(phone);
  });

  it('without matchMedia: no', () => {
    expect(isPhone({ innerWidth: 320, screen: { width: 320, height: 480 } } as unknown as Window)).toBe(false);
  });
});

describe('arrangementOf, chatOnly, graphInView', () => {
  const none: Part[] = [];
  it.each<[Form, View | null, readonly Part[], string, boolean, boolean]>([
    ['desk', 'full', none, 'full', false, true],
    ['desk', null, none, 'full', false, true],
    ['desk', 'simple', none, 'simple', true, false],
    ['desk', 'simple', ['preview'], 'simple', true, false],
    ['desk', 'simple', ['graph', 'preview'], 'simple', true, true],
    ['phone', 'full', none, 'phone', true, false],
    ['phone', 'simple', ['graph'], 'phone', true, false],
  ])('%s, %s, %j → %s', (form, view, shown, arrangement, chat, graph) => {
    expect(arrangementOf({ form, view })).toBe(arrangement);
    expect(chatOnly({ form, view })).toBe(chat);
    expect(graphInView({ form, view, shown })).toBe(graph);
  });
});

describe('availableParts and isNewProject', () => {
  it('an atto program makes Graph available, and does not end "new": its listing may come before or after the view is chosen', () => {
    const s = project(seededGraphs());
    const atto = { files: [{ name: 'env', file: 'atto/env.atto', bytes: 20, version: 'v1' }], left: 0 };
    expect(availableParts({ ...s, atto })).toEqual(['graph']);
    expect([isNewProject({ ...s, atto: null }), isNewProject({ ...s, atto })]).toEqual([true, true]);
  });

  it('the seeded project is new and has nothing to show; its examples do not count', () => {
    const graphs = seededGraphs();
    expect(Object.keys(graphs).length).toBeGreaterThan(5);
    expect(availableParts(project(graphs))).toEqual([]);
    expect(isNewProject(project(graphs))).toBe(true);
  });

  it('one added node: the graph, and not new', () => {
    const graphs = seededGraphs();
    const s = project({ ...graphs, main: { ...graphs.main, nodes: [...graphs.main.nodes, makeNode('b')] } });
    expect(availableParts(s)).toEqual(['graph']);
    expect(isNewProject(s)).toBe(false);
  });

  it('what the user wrote into the seeded main graph counts: the App text, a comment', () => {
    const graphs = seededGraphs();
    const main = (type: string, action: string) => project({ ...graphs, main: { ...graphs.main, nodes: graphs.main.nodes.map((n) => (n.type === type ? { ...n, action } : n)) } });
    for (const s of [main('output', 'A clock that counts down'), main('comment', 'My plan'), project({ ...graphs, main: { ...graphs.main, nodes: [...graphs.main.nodes, makeNode('own', 'comment', { action: 'a thought' })] } })]) {
      expect(availableParts(s)).toEqual(['graph']);
      expect(isNewProject(s)).toBe(false);
    }
    expect(compileOffered(main('output', 'A clock that counts down'))).toBe(true);
    expect(compileOffered(main('comment', 'My plan'))).toBe(false);
  });

  it('the main graph as earlier versions seeded it, or without its comment, is untouched', () => {
    const graphs = seededGraphs();
    const [comment, app] = graphs.main.nodes;
    expect(SEEDED_TEXTS.comment).toContain(comment.action.trim());
    expect(SEEDED_TEXTS.output).toContain(app.action.trim());
    expect(SEEDED_TEXTS.comment).toHaveLength(2);
    for (const nodes of [[{ ...comment, action: SEEDED_TEXTS.comment[1] }, app], [app], []]) expect(isNewProject(project({ main: { ...graphs.main, nodes } }))).toBe(true);
  });

  it('an app built from the App node alone: a compile makes the graph available, a succeeded one the preview', () => {
    for (const state of ['queued', 'running', 'failed', 'cancelled'] as const) {
      const s = project({ main: appOnly }, [makeCompile('1', { state })]);
      expect(availableParts(s), state).toEqual(['graph']);
      expect(isNewProject(s), state).toBe(false);
    }
    expect(availableParts(project({ main: appOnly }, [makeCompile('2', { state: 'failed' }), makeCompile('1', { state: 'succeeded' })]))).toEqual(['graph', 'preview']);
  });

  it('only a map, or an empty second graph: not new', () => {
    expect(availableParts(project({ main: appOnly, 'maps/main': makeGraph([makeNode('i', 'idea')]) }))).toEqual(['graph']);
    const empty = project({ main: appOnly, other: makeGraph() });
    expect([availableParts(empty), isNewProject(empty)]).toEqual([[], false]);
  });

  it('without a main graph: new while there is nothing else', () => {
    expect(isNewProject(project({ 'examples/synth': button }))).toBe(true);
    expect(isNewProject(project({ 'examples/synth': button, voice: button }))).toBe(false);
  });

  it('a main graph under examples/ is the user’s', () => {
    const s = project({ 'examples/synth': button }, [], 'examples/synth');
    expect([availableParts(s), isNewProject(s)]).toEqual([['graph'], false]);
  });

  it('a main graph that cannot be read whole is not a new project', () => {
    const s = project({ main: makeGraph() });
    const problem = (severity: Diagnostic['severity']): Diagnostic => ({ id: 'y', severity, code: 'yaml-syntax', message: 'bad', source: 'yaml', graph: 'main' });
    s.graphs.main = graphState('main', makeGraph(), [problem('error')]);
    expect(isNewProject(s)).toBe(false);
    s.graphs.main = graphState('main', makeGraph(), [problem('warning')]);
    expect(isNewProject(s)).toBe(true);
  });

  it('before the project is loaded: nothing to show, and not new', () => {
    expect(availableParts({ server: null, graphs: {}, hlg: null })).toEqual([]);
    expect(isNewProject({ server: null, graphs: {}, hlg: null })).toBe(false);
  });
});

describe('graphToOpen', () => {
  const open = (graphs: Record<string, GraphDoc>, activeGraph: string | null = null) => graphToOpen({ ...project(graphs), activeGraph });

  it('the active graph while it exists, else main with a real node, else the first other one with a real node, else main', () => {
    expect(open({ main: button, voice: button }, 'voice')).toBe('voice');
    expect(open({ main: button, voice: button }, 'gone')).toBe('main');
    expect(open({ main: appOnly, 'examples/synth': button, 'maps/main': button, voice: button })).toBe('maps/main');
    expect(open({ main: appOnly, 'examples/synth': button })).toBe('main');
    expect(graphToOpen({ server: null, graphs: {}, hlg: null, activeGraph: null })).toBe('main');
  });
});

describe('decideView', () => {
  const stored = (root: string, view: View, shown: Part[]): StoredViews => rememberView({ v: 1, projects: {} }, root, { view, shown }, 1);

  it('a stored view wins, whatever the project is; else new → simple with nothing shown, not new → full', () => {
    const views = stored('/p', 'simple', ['preview']);
    for (const isNew of [true, false]) expect(decideView('/p', views, isNew)).toEqual({ view: 'simple', shown: ['preview'] });
    expect(decideView('/p', stored('/p', 'full', ['graph']), true)).toEqual({ view: 'full', shown: ['graph'] });
    expect(decideView('/q', views, true)).toEqual({ view: 'simple', shown: [] });
    expect(decideView('/q', views, false)).toEqual({ view: 'full', shown: [] });
  });

  it('new, stored at once, a node added, reload: still simple; Full editor in one project says nothing about the next new one', () => {
    const storage = new MemoryStorage();
    saveView('/a', decideView('/a', loadViews(storage), true), 1, storage);
    expect(decideView('/a', loadViews(storage), false).view).toBe('simple');
    saveView('/a', { view: 'full', shown: [] }, 2, storage);
    expect(decideView('/a', loadViews(storage), false).view).toBe('full');
    expect(decideView('/b', loadViews(storage), true).view).toBe('simple');
  });

  it('a root named like an object member is not stored', () => {
    for (const root of ['constructor', '__proto__', 'toString']) {
      expect(decideView(root, { v: 1, projects: {} }, true)).toEqual({ view: 'simple', shown: [] });
      const views = parseViews(JSON.stringify(rememberView({ v: 1, projects: {} }, root, { view: 'full', shown: [] }, 1)));
      expect(decideView(root, views, true).view, root).toBe('full');
    }
  });
});

describe('what the browser remembers', () => {
  it('round trip, with spaces, umlauts and backslashes in the path; the format', () => {
    const storage = new MemoryStorage();
    const roots = ['/home/ada/my synth', '/home/jörg/Übung ✨', 'C:\\Users\\Ada\\My "Synth"', '123'];
    roots.forEach((root, i) => saveView(root, { view: 'simple', shown: ['preview'] }, i, storage));
    for (const root of roots) expect(decideView(root, loadViews(storage), false)).toEqual({ view: 'simple', shown: ['preview'] });
    expect([...storage.items.keys()]).toEqual([VIEW_KEY]);
    expect(VIEW_KEY).toBe('halugraph.view.v1');
    const one = new MemoryStorage();
    saveView('/p', { view: 'simple', shown: ['preview'] }, 1767000000000, one);
    expect(one.getItem(VIEW_KEY)).toBe('{"v":1,"projects":{"/p":{"view":"simple","shown":["preview"],"at":1767000000000}}}');
  });

  it('per user behind the cloud gateway', () => {
    const meta = document.createElement('meta');
    meta.name = 'halugraph-storage-scope';
    meta.content = '1234567.p1';
    document.head.append(meta);
    try {
      const storage = new MemoryStorage();
      saveView('/p', { view: 'full', shown: [] }, 1, storage);
      expect([...storage.items.keys()]).toEqual([`${VIEW_KEY}@1234567`]);
      expect(Object.keys(loadViews(storage).projects)).toEqual(['/p']);
    } finally {
      meta.remove();
    }
  });

  it('at most 50 projects, the oldest out; choosing again makes a project the newest', () => {
    let views: StoredViews = { v: 1, projects: {} };
    for (let i = 0; i < VIEW_LIMIT; i++) views = rememberView(views, `/p${i}`, { view: 'full', shown: [] }, i);
    views = rememberView(views, '/p0', { view: 'simple', shown: [] }, 100);
    views = rememberView(views, '/new', { view: 'full', shown: [] }, 101);
    expect(VIEW_LIMIT).toBe(50);
    expect(Object.keys(views.projects)).toHaveLength(50);
    expect(Object.keys(views.projects)).toEqual(expect.arrayContaining(['/p0', '/new']));
    expect(views.projects).not.toHaveProperty(['/p1']);
  });

  it('the project just chosen stays, also when the clock went back', () => {
    let views: StoredViews = { v: 1, projects: {} };
    for (let i = 0; i < VIEW_LIMIT; i++) views = rememberView(views, `/p${i}`, { view: 'full', shown: [] }, 1000 + i);
    expect(rememberView(views, '/new', { view: 'simple', shown: [] }, 1).projects['/new']).toMatchObject({ view: 'simple' });
  });

  it('remembering does not change its argument', () => {
    const before = rememberView({ v: 1, projects: {} }, '/p', { view: 'full', shown: [] }, 1);
    const copy = structuredClone(before);
    rememberView(before, '/p', { view: 'simple', shown: ['graph'] }, 2);
    expect(before).toEqual(copy);
  });

  it.each([null, '', 'x', 'null', '[]', '1', '{}', '{"v":1}', '{"v":1,"projects":[]}', '{"v":1,"projects":null}', '{"v":2,"projects":{"/p":{"view":"simple","shown":[],"at":1}}}'])('malformed or foreign %j counts as empty', (text) => {
    expect(parseViews(text)).toEqual({ v: 1, projects: {} });
  });

  it('drops entries it cannot use, and unknown or repeated parts of the others', () => {
    const projects = { '/a': { view: 'huge', shown: [], at: 1 }, '/b': null, '/c': { view: 'simple' }, '/d': { view: 'simple', shown: ['preview', 'graph', 'preview', 'moon', 3], at: 'x' }, '/e': { view: 'full', shown: ['graph'], at: 5 } };
    expect(parseViews(JSON.stringify({ v: 1, projects }))).toEqual({
      v: 1,
      projects: { '/c': { view: 'simple', shown: [], at: 0 }, '/d': { view: 'simple', shown: ['graph', 'preview'], at: 0 }, '/e': { view: 'full', shown: ['graph'], at: 5 } },
    });
  });

  it('a storage that throws, or none: empty, and saving does nothing', () => {
    for (const storage of [blocked, null]) {
      expect(loadViews(storage)).toEqual({ v: 1, projects: {} });
      expect(() => saveView('/p', { view: 'full', shown: [] }, 1, storage)).not.toThrow();
    }
  });
});

describe('partsOnScreen', () => {
  it.each<[string, Part[], boolean, boolean, Part[]]>([
    ['nothing chosen', [], false, true, []],
    ['both, in their order', ['preview', 'graph'], false, true, ['graph', 'preview']],
    ['the Preview only while there is a build', ['graph', 'preview'], false, false, ['graph']],
    ['narrow: the newest', ['graph', 'preview'], true, true, ['preview']],
    ['narrow: the newest that can be shown', ['graph', 'preview'], true, false, ['graph']],
  ])('%s', (_title, chosen, narrow, ready, expected) => {
    expect(partsOnScreen(chosen, narrow, ready)).toEqual(expected);
  });
});

describe('compileOffered', () => {
  const app = makeNode('app', 'output');
  it('needs an App node in the main graph, and a real node or a compile', () => {
    expect(compileOffered(project({ main: makeGraph([app]) }))).toBe(false);
    expect(compileOffered(project({ main: makeGraph([app, makeNode('b')]) }))).toBe(true);
    expect(compileOffered(project({ main: makeGraph([app]) }, [makeCompile('1')]))).toBe(true);
    expect(compileOffered(project({ main: button }, [makeCompile('1')]))).toBe(false);
    expect(compileOffered(project({ constructor: button }, [], 'toString'))).toBe(false);
  });
});

describe('the store', () => {
  const ROOT = '/home/ada/my project';
  const fresh = useStore.getState();
  const load = (graphs: Record<string, GraphDoc>, compiles: CompileRecord[] = []) =>
    useStore.setState({ ...project(graphs, compiles), server: makeServerState({ compiles, project: makeProject({ root: ROOT }) }), ready: true });
  const built = makeCompile('1', { state: 'succeeded' });
  const width = window.innerWidth;

  beforeEach(() => {
    localStorage.clear();
    window.innerWidth = 1440;
    useStore.setState(fresh, true);
    resetViewForTests();
  });
  afterEach(() => {
    window.innerWidth = width;
    vi.restoreAllMocks();
  });

  it('a new project opens in the chat and stays there: remembered at once', () => {
    load(seededGraphs());
    startView();
    expect(useView.getState()).toMatchObject({ view: 'simple', shown: [] });
    resetViewForTests();
    load({ main: button });
    startView();
    expect(useView.getState().view).toBe('simple');
  });

  it('any other project opens in the full editor, and nothing is remembered before a choice', () => {
    load({ main: button });
    startView();
    expect(useView.getState()).toMatchObject({ view: 'full', shown: [] });
    expect(localStorage.getItem(VIEW_KEY)).toBeNull();
  });

  describe('an empty project this browser already had in the full editor keeps it', () => {
    const LAYOUT = 'halugraph.layout.v1';
    const asked = (choice: 'on' | 'unset') => {
      load(seededGraphs());
      useStore.setState((s) => ({ server: { ...s.server!, conversation: { choice, files: 0 } as never } }));
      startView();
      return useView.getState().view;
    };
    it('on this computer: a layout of the port, and a project from before', () => {
      localStorage.setItem(LAYOUT, '{}');
      expect(asked('unset')).toBe('full');
      resetViewForTests();
      expect(asked('on')).toBe('simple');
      resetViewForTests();
      localStorage.clear();
      expect(asked('unset')).toBe('simple');
    });
    it('in the cloud: the layout of this project, not of another', () => {
      const meta = document.head.appendChild(Object.assign(document.createElement('meta'), { name: 'halugraph-storage-scope', content: '7.p1' }));
      try {
        localStorage.setItem(`${LAYOUT}@7.p2`, '{}');
        expect(asked('on')).toBe('simple');
        resetViewForTests();
        localStorage.clear();
        localStorage.setItem(`${LAYOUT}@7.p1`, '{}');
        expect(asked('on')).toBe('full');
      } finally {
        meta.remove();
      }
    });
  });

  it('starts with what was remembered: a graph that is not there does not open later by itself', () => {
    saveView(ROOT, { view: 'simple', shown: ['graph', 'preview'] }, 1);
    load({ main: appOnly });
    startView();
    expect(useView.getState()).toMatchObject({ view: 'simple', shown: [], chosen: ['preview'] });
    const off = installView();
    load({ main: button }, [built]);
    expect(useView.getState().shown).toEqual(['preview']);
    off();
  });

  it('decides once per page', () => {
    load({ main: button });
    startView();
    saveView(ROOT, { view: 'simple', shown: [] }, 1);
    startView();
    expect(useView.getState().view).toBe('full');
  });

  it('without the server state: the full editor, nothing remembered', () => {
    startView();
    useView.getState().setView('simple');
    expect(useView.getState().view).toBe('simple');
    expect(localStorage.getItem(VIEW_KEY)).toBeNull();
  });

  it('a blocked storage: the choice holds for the page', () => {
    load({ main: button });
    startView();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    useView.getState().setView('simple');
    useView.getState().setPart('graph', true);
    expect(useView.getState()).toMatchObject({ view: 'simple', shown: ['graph'] });
  });

  it('a visit to the simple view is not remembered as the choice, and ends where it began', () => {
    const remembered = () => loadViews().projects[ROOT]?.view;
    load({ main: button }, [built]);
    startView();
    useView.getState().visitSimple();
    expect(useView.getState().view).toBe('simple');
    useView.getState().setPart('preview', true);
    expect(remembered()).toBe('full');
    useView.getState().endVisit();
    expect(useView.getState().view).toBe('full');
    useView.getState().visitSimple();
    useView.getState().setView('simple'); // the user stays
    useView.getState().endVisit();
    expect([useView.getState().view, remembered()]).toEqual(['simple', 'simple']);
    useView.getState().visitSimple();
    useView.getState().endVisit();
    expect(useView.getState().view).toBe('simple');
  });

  it('narrow: showing one part hides the other, hiding it shows none', () => {
    load({ main: button }, [built]);
    startView();
    useView.getState().setPart('graph', true);
    useView.getState().setPart('preview', true);
    expect(useView.getState().shown).toEqual(['graph', 'preview']);
    const off = installView();
    window.innerWidth = 1000;
    window.dispatchEvent(new Event('resize'));
    expect(useView.getState().shown).toEqual(['preview']);
    useView.getState().setPart('preview', false);
    expect(useView.getState().shown).toEqual([]);
    off();
    window.innerWidth = 1440;
    window.dispatchEvent(new Event('resize'));
    expect(useView.getState().narrow).toBe(true); // uninstalled
  });

  it('shown keeps its identity while nothing changes', () => {
    load({ main: button }, [built]);
    startView();
    useView.getState().setPart('preview', true);
    const off = installView();
    const { shown } = useView.getState();
    load({ main: button }, [built]);
    window.dispatchEvent(new Event('resize'));
    expect(useView.getState().shown).toBe(shown);
    off();
  });
});

describe('the phone form', () => {
  const real = window.matchMedia;
  /** The window's width as media queries see it. */
  let width = 1440;
  const resize = (to: number) => {
    width = to;
    window.dispatchEvent(new Event('resize'));
  };
  const fromOtherTab = (key: string, value: string) => {
    localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent('storage', { key }));
  };
  let off = () => {};
  beforeEach(() => {
    width = 1440;
    window.matchMedia = ((query: string) => ({ matches: Number(/max-width:\s*([\d.]+)px/.exec(query)?.[1] ?? 0) >= width })) as unknown as typeof window.matchMedia;
    resetViewForTests();
    off = installView();
  });
  afterEach(() => {
    off();
    window.matchMedia = real;
    localStorage.clear();
    resetViewForTests();
  });

  it('automatic: a narrow window has it, also after a resize', () => {
    expect(useView.getState().form).toBe('desk');
    resize(390);
    expect(useView.getState().form).toBe('phone');
    resize(1440);
    expect(useView.getState().form).toBe('desk');
  });

  it('the choice works at once, is one per browser, and wins over the width', () => {
    useView.getState().choosePhoneLayout('always');
    expect(useView.getState()).toMatchObject({ form: 'phone', phoneLayout: 'always' });
    expect(localStorage.getItem('halugraph.phone.v1')).toBe('always');
    resize(390);
    useView.getState().choosePhoneLayout('never');
    expect(useView.getState().form).toBe('desk');
    resetViewForTests(); // a new page
    expect(useView.getState()).toMatchObject({ form: 'desk', phoneLayout: 'never' });
    useView.getState().choosePhoneLayout('auto');
    expect(useView.getState().form).toBe('phone');
    expect(localStorage.getItem('halugraph.phone.v1')).toBeNull();
  });

  it('follows both switches from another tab, the dashboard say', () => {
    fromOtherTab('halugraph.phone.v1', 'always');
    expect(useView.getState().form).toBe('phone');
    expect(useView.getState().allowZoom).toBe(false);
    fromOtherTab('halugraph.zoom.v1', '1');
    expect(useView.getState().allowZoom).toBe(true);
    useView.getState().setAllowZoom(false);
    expect(localStorage.getItem('halugraph.zoom.v1')).toBeNull();
  });
});
