/**
 * *(chat first, spec §7.2)* Which arrangement the editor has — the full editor, the simple view (the conversation, plus
 * the parts shown so far) or the phone form —, what a project starts in, and what this browser remembers per project
 * root: pure functions, the storage access and the store {@link useView}. `layout/arrange.ts` builds the dock from it.
 *
 * `halugraph.view.v1` (per user, storageScope.ts) holds
 * `{"v":1,"projects":{"<root>":{"view":"simple","shown":["preview"],"at":<ms>}}}`, at most {@link VIEW_LIMIT} projects.
 * What cannot be read counts as empty; a storage that throws changes nothing.
 *
 * The form follows **Phone layout** (`shared/phoneLayout.ts`), and the page of the phone form does not zoom unless **Allow
 * zoom** is on (`shared/pageZoom.ts`): two choices per browser that the dashboard shares.
 */
import { create } from 'zustand';
import { hasAppNode } from '../../shared/graphQuery';
import { changesAllowZoom, readAllowZoom, storeAllowZoom } from '../../shared/pageZoom';
import { changesPhoneLayout, looksLikePhone, phoneForm, readPhoneLayout, storePhoneLayout, type PhoneLayout } from '../../shared/phoneLayout';
import { COMMENT_TYPE, OUTPUT_TYPE } from '../../shared/types';
import type { GraphDoc, GraphNode } from '../../shared/types';
import { SEEDED_TEXTS } from './seeds';
import { readStorageScope, scopedKey } from './storageScope';
import { useStore, type Store } from './store';

export type Form = 'desk' | 'phone';
export type View = 'simple' | 'full';
/** What the simple view shows besides the conversation. 'graph' brings the Inspector with it. */
export type Part = 'graph' | 'preview';
export type Arrangement = 'full' | 'simple' | 'phone';
export type Sheet = 'inspector' | 'library' | 'connect';

export interface ViewState {
  form: Form;
  /** The user's choice behind `form`. */
  phoneLayout: PhoneLayout;
  /** Remembers it; the form follows at once. */
  choosePhoneLayout(choice: PhoneLayout): void;
  /** The page of the phone form may zoom. */
  allowZoom: boolean;
  /** Remembers it. */
  setAllowZoom(on: boolean): void;
  /** null until the project is loaded and {@link decideView} ran. */
  view: View | null;
  /** On screen now (see {@link partsOnScreen}). Meaningful in 'simple' only. */
  shown: readonly Part[];
  /** What the user turned on, the newest last: what is remembered. */
  chosen: readonly Part[];
  /** The window is narrower than {@link ONE_PART_BELOW}: only one part fits beside the conversation. */
  narrow: boolean;
  /** 'connect' also on a tablet. */
  sheet: Sheet | null;
  /** A build finished that did not show itself: on a phone (it never does), or because the graph has the only place beside the conversation. */
  newBuild: boolean;
  /** Remembers it. */
  setView(view: View): void;
  /**
   * The view to go back to while the guide shows the simple one ({@link visitSimple}): that one is remembered, not the
   * visited one. `setView` ends the visit: the user chose.
   */
  back: View | null;
  /** Show the simple view for the guide. Nothing when it is shown already. */
  visitSimple(): void;
  /** Go back to where the visit began; nothing without one. */
  endVisit(): void;
  /** Remembers it. */
  setPart(part: Part, on: boolean): void;
  openSheet(sheet: Sheet | null): void;
}

/** A project's remembered view. `shown` may name a part that is not available now (its build was deleted): it is kept. */
export interface ViewChoice {
  view: View;
  shown: Part[];
}

export interface StoredViews {
  v: 1;
  /** By project root; `at`: when it was last chosen (ms). */
  projects: Record<string, ViewChoice & { at: number }>;
}

export const VIEW_KEY = 'halugraph.view.v1';
/** Projects remembered at most (the ones chosen longest ago are forgotten). */
export const VIEW_LIMIT = 50;

/** Below this window width (px) the simple view shows one part at a time. */
export const ONE_PART_BELOW = 1100;

/** In the order they are listed and shown. */
const PARTS: readonly Part[] = ['graph', 'preview'];
const EXAMPLES = 'examples/';

/** Whether the window looks like a phone's (`shared/phoneLayout.ts` has the rule). */
export const isPhone = (win: Window): boolean => looksLikePhone(win);

export const arrangementOf = (s: Pick<ViewState, 'form' | 'view'>): Arrangement => (s.form === 'phone' ? 'phone' : s.view === 'simple' ? 'simple' : 'full');

/** The Agent panel as a plain chat: the simple view, and always on a phone. */
export const chatOnly = (s: Pick<ViewState, 'form' | 'view'>): boolean => arrangementOf(s) !== 'full';

/** Whether the user sees a graph while writing: `full`, or `simple` with the part 'graph'. Never on a phone. */
export const graphInView = (s: Pick<ViewState, 'form' | 'view' | 'shown'>): boolean =>
  arrangementOf(s) === 'full' || (arrangementOf(s) === 'simple' && s.shown.includes('graph'));

type ProjectFacts = Pick<Store, 'server' | 'graphs' | 'hlg'> & Partial<Pick<Store, 'atto'>>;

const mainOf = (s: Pick<Store, 'hlg'>): string => s.hlg?.main ?? 'main';

/** The user's own graphs: all but the examples; the main graph always is one. */
const ownGraphs = (s: ProjectFacts): string[] => Object.keys(s.graphs).filter((name) => name === mainOf(s) || !name.startsWith(EXAMPLES));

/** A node the user or the agent added: neither a comment nor the App node, which every new project has. */
export const hasRealNode = (doc: GraphDoc | undefined): boolean => doc !== undefined && doc.nodes.some((n) => n.type !== COMMENT_TYPE && n.type !== OUTPUT_TYPE);

/** Whether somebody wrote the text of this comment or App node: it is not empty and not one that halugraph seeds. */
const isWritten = (n: GraphNode): boolean => (n.type === COMMENT_TYPE || n.type === OUTPUT_TYPE) && n.action.trim() !== '' && !SEEDED_TEXTS[n.type].includes(n.action.trim());

/** Whether the main graph holds the user's work without a real node: an App text or a comment of their own. */
const mainWritten = (s: ProjectFacts): boolean => Object.hasOwn(s.graphs, mainOf(s)) && s.graphs[mainOf(s)].doc.nodes.some(isWritten);

/**
 * What the simple view can show: `graph` when an own graph (a map too) has a real node, the main graph has an App text or a
 * comment that halugraph did not seed, or a compile exists; `preview`
 * when a compile has succeeded. *(atto view)* An atto program counts as a graph.
 */
export function availableParts(s: ProjectFacts): Part[] {
  const compiles = s.server?.compiles ?? [];
  const graph = compiles.length > 0 || (s.atto?.files.length ?? 0) > 0 || mainWritten(s) || ownGraphs(s).some((name) => hasRealNode(s.graphs[name].doc));
  const preview = compiles.some((c) => c.state === 'succeeded');
  return PARTS.filter((part) => (part === 'graph' ? graph : preview));
}

/** Whether the simple view offers **Compile**: the main graph has an App node, and a real node, an App text of the user or a compile exists. */
export function compileOffered(s: ProjectFacts): boolean {
  const main = mainOf(s);
  const doc = Object.hasOwn(s.graphs, main) ? s.graphs[main].doc : undefined;
  return doc !== undefined && hasAppNode(doc) && (hasRealNode(doc) || doc.nodes.some((n) => n.type === OUTPUT_TYPE && isWritten(n)) || (s.server?.compiles.length ?? 0) > 0);
}

/**
 * The chosen parts that are on screen: the Preview only while there is a build, and in a narrow window only the newest.
 * A chosen graph always counts: deleting its last node must not take the canvas away.
 */
export function partsOnScreen(chosen: readonly Part[], narrow: boolean, previewReady: boolean): Part[] {
  const usable = chosen.filter((p) => p === 'graph' || previewReady);
  const fitting = narrow ? usable.slice(-1) : usable;
  return PARTS.filter((p) => fitting.includes(p));
}

/**
 * Nothing made yet: no compile, no own graph except the main one, and in that no real node and no text but the seeded ones. A project that is not loaded,
 * or whose main graph has YAML errors (its nodes may be missing here), is not called new. *(atto view)* Atto programs do not count: their listing
 * comes on its own, so the view would depend on which is faster.
 */
export function isNewProject(s: ProjectFacts): boolean {
  if (!s.server || !s.hlg) return false;
  const main = mainOf(s);
  if (ownGraphs(s).some((name) => name !== main)) return false;
  if (Object.hasOwn(s.graphs, main) && s.graphs[main].diagnostics.some((d) => d.severity === 'error')) return false;
  return !availableParts({ ...s, atto: null }).includes('graph');
}

/** The graph a **Graph** button opens: the active one while it exists, else main, else another own graph, with a real node. */
export function graphToOpen(s: ProjectFacts & Pick<Store, 'activeGraph'>): string {
  if (s.activeGraph !== null && Object.hasOwn(s.graphs, s.activeGraph)) return s.activeGraph;
  const main = mainOf(s);
  return [main, ...ownGraphs(s)].find((name) => Object.hasOwn(s.graphs, name) && hasRealNode(s.graphs[name].doc)) ?? main;
}

/** *(atto view, spec §15.4)* The atto program a **Graph** button opens instead: while no graph has a real node, and none is open. */
export function programToOpen(s: ProjectFacts & Pick<Store, 'activeGraph'>): string | null {
  const files = (s.atto?.files ?? []).filter((f) => f.refused === undefined);
  if (files.length === 0 || (s.activeGraph !== null && Object.hasOwn(s.graphs, s.activeGraph))) return null;
  if (mainWritten(s) || ownGraphs(s).some((name) => hasRealNode(s.graphs[name].doc))) return null;
  return (files.find((f) => f.name === 'main') ?? files[0]).name;
}

/**
 * The view a project starts in: the remembered one, else `simple` for a new project and `full` for any other. The caller
 * remembers it at once: the agent's first node ends "new", and a reload must not change the view. `shown` can name a
 * part that is not available now: show only those of {@link availableParts}.
 */
export function decideView(root: string, stored: StoredViews, isNew: boolean): ViewChoice {
  if (Object.hasOwn(stored.projects, root)) {
    const { view, shown } = stored.projects[root];
    return { view, shown: [...shown] };
  }
  return { view: isNew ? 'simple' : 'full', shown: [] };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What `VIEW_KEY` holds; anything malformed is left out. */
export function parseViews(text: string | null): StoredViews {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text ?? 'null');
  } catch {
    parsed = null;
  }
  const entries: [string, StoredViews['projects'][string]][] = [];
  if (isRecord(parsed) && parsed.v === 1 && isRecord(parsed.projects)) {
    for (const [root, e] of Object.entries(parsed.projects)) {
      if (!isRecord(e) || (e.view !== 'simple' && e.view !== 'full')) continue;
      const shown: unknown[] = Array.isArray(e.shown) ? e.shown : [];
      entries.push([root, { view: e.view, shown: PARTS.filter((p) => shown.includes(p)), at: typeof e.at === 'number' ? e.at : 0 }]);
    }
  }
  return { v: 1, projects: Object.fromEntries(entries) };
}

/** `stored` with this project's choice, made at `at` (ms). */
export function rememberView(stored: StoredViews, root: string, choice: { view: View; shown: readonly Part[] }, at: number): StoredViews {
  const others = Object.entries(stored.projects)
    .filter(([r]) => r !== root)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, VIEW_LIMIT - 1);
  return { v: 1, projects: Object.fromEntries([...others, [root, { view: choice.view, shown: PARTS.filter((p) => choice.shown.includes(p)), at }]]) };
}

type ViewStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): ViewStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadViews(storage: ViewStorage | null = defaultStorage()): StoredViews {
  let text: string | null = null;
  try {
    text = storage?.getItem(scopedKey(VIEW_KEY)) ?? null;
  } catch {
    // blocked: nothing is remembered
  }
  return parseViews(text);
}

export function saveView(root: string, choice: { view: View; shown: readonly Part[] }, at: number, storage: ViewStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(scopedKey(VIEW_KEY), JSON.stringify(rememberView(loadViews(storage), root, choice, at)));
  } catch {
    // full or blocked: the choice holds until the page is loaded again
  }
}

const isNarrow = (): boolean => typeof window !== 'undefined' && window.innerWidth < ONE_PART_BELOW;
const sameParts = (a: readonly Part[], b: readonly Part[]): boolean => a.length === b.length && a.every((p, i) => p === b[i]);

/** `shown` for these parts; the old array when nothing changes. */
function shownFor(chosen: readonly Part[], narrow: boolean, old: readonly Part[]): readonly Part[] {
  const next = partsOnScreen(chosen, narrow, availableParts(useStore.getState()).includes('preview'));
  return sameParts(next, old) ? old : next;
}

/** Remember the view of this project (nothing while its root is not known). */
function remember({ view: now, back, chosen }: Pick<ViewState, 'view' | 'back' | 'chosen'>): void {
  const view = back ?? now;
  const root = useStore.getState().server?.project.root;
  if (root && view) saveView(root, { view, shown: chosen }, Date.now());
}

const browserStorage = (): Storage => window.localStorage;
const formOf = (choice: PhoneLayout): Form => (typeof window !== 'undefined' && phoneForm(choice, window) ? 'phone' : 'desk');
const storedForm = (): Pick<ViewState, 'form' | 'phoneLayout'> => {
  const phoneLayout = readPhoneLayout(browserStorage);
  return { phoneLayout, form: formOf(phoneLayout) };
};

const initialView = (): Omit<ViewState, 'setView' | 'visitSimple' | 'endVisit' | 'setPart' | 'openSheet' | 'choosePhoneLayout' | 'setAllowZoom'> => ({
  ...storedForm(),
  allowZoom: readAllowZoom(browserStorage),
  view: null,
  back: null,
  shown: [],
  chosen: [],
  narrow: isNarrow(),
  sheet: null,
  newBuild: false,
});

export const useView = create<ViewState>()((set, get) => ({
  ...initialView(),
  setView(view) {
    set((s) => ({ view, back: null, shown: shownFor(s.chosen, s.narrow, s.shown) }));
    remember(get());
  },
  visitSimple() {
    if (get().view === 'simple') return;
    set((s) => ({ view: 'simple', back: s.view, shown: shownFor(s.chosen, s.narrow, s.shown) }));
    remember(get());
  },
  endVisit() {
    set((s) => (s.back === null ? s : { view: s.back, back: null }));
  },
  setPart(part, on) {
    set((s) => {
      const others = s.narrow ? [] : s.chosen.filter((p) => p !== part);
      const chosen = on ? [...others, part] : others;
      return { chosen, shown: shownFor(chosen, s.narrow, s.shown), ...(on && part === 'preview' ? { newBuild: false } : {}) };
    });
    remember(get());
  },
  openSheet(sheet) {
    set({ sheet });
  },
  choosePhoneLayout(phoneLayout) {
    storePhoneLayout(phoneLayout, browserStorage);
    set({ phoneLayout, form: formOf(phoneLayout) });
  },
  setAllowZoom(allowZoom) {
    storeAllowZoom(allowZoom, browserStorage);
    set({ allowZoom });
  },
}));

/**
 * Whether this browser has had the project in the full editor before projects could open in the chat: an empty project
 * keeps the view it had. In the cloud the saved layout belongs to the project. On this computer it belongs to the port, so
 * it counts only for a project older than the stored conversation, which every project made since is asked about or keeps.
 */
function knownInFull(facts: Pick<Store, 'server'>): boolean {
  try {
    if (defaultStorage()?.getItem(scopedKey('halugraph.layout.v1')) == null) return false;
  } catch {
    return false;
  }
  return readStorageScope() !== null || facts.server?.conversation?.choice === 'unset';
}

/** Decide the view of the loaded project, once per page: a new one opens in the chat, and that is remembered at once. */
export function startView(): void {
  if (useView.getState().view !== null) return;
  const facts = useStore.getState();
  const root = facts.server?.project.root;
  const stored = loadViews();
  const { view, shown } = root ? decideView(root, stored, isNewProject(facts) && !knownInFull(facts)) : { view: 'full' as const, shown: [] };
  if (root && view === 'simple' && !Object.hasOwn(stored.projects, root)) saveView(root, { view, shown }, Date.now());
  const available = availableParts(facts);
  // a graph that is not there yet must not open by itself later; a missing build only hides the Preview
  const chosen = shown.filter((p) => p !== 'graph' || available.includes('graph'));
  useView.setState((s) => ({ view, chosen, shown: shownFor(chosen, s.narrow, s.shown) }));
}

/** Follow the window's width, the project's builds and the choices made in another tab (App installs it). Returns the uninstall function. */
export function installView(): () => void {
  const update = () => {
    const s = useView.getState();
    const narrow = isNarrow();
    const shown = shownFor(s.chosen, narrow, s.shown);
    const form = formOf(s.phoneLayout);
    if (narrow !== s.narrow || shown !== s.shown || form !== s.form) useView.setState({ narrow, shown, form });
  };
  const onStorage = (e: StorageEvent) => {
    if (changesPhoneLayout(e)) useView.setState(storedForm());
    if (changesAllowZoom(e)) useView.setState({ allowZoom: readAllowZoom(browserStorage) });
  };
  update();
  window.addEventListener('storage', onStorage);
  window.addEventListener('resize', update);
  const off = useStore.subscribe((s, prev) => {
    if (s.server?.compiles !== prev.server?.compiles) update();
  });
  return () => {
    window.removeEventListener('resize', update);
    window.removeEventListener('storage', onStorage);
    off();
  };
}

/** Test helper: the state of a fresh page. */
export function resetViewForTests(): void {
  useView.setState(initialView());
}
