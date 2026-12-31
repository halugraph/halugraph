/**
 * Workbench API (spec §7.2): open editors, show panels, reveal nodes, reset the layout.
 * Backed by the dockview api that layout/Workbench.tsx registers; calls made before the workbench
 * is ready are queued and replayed in order.
 */
import type { DockviewApi, IDockviewPanel } from 'dockview-react';
import { editorId, isEditorAreaId, parseEditorId, type EditorKind, type PanelId } from '../layout/panelIds';
import { clearLayout } from '../layout/persistence';
import { STACKED_BELOW, buildDefaultLayout, dockWidth, openEditorIn, showPanelIn } from '../layout/placement';
import { revealBottomPanel } from '../layout/bottomPanel';
import { attoTab } from './attoNames';
import { emitUiEvent, onUiEvent } from './events';
import { useStore } from './store';
import { arrangementOf, availableParts, graphToOpen, useView } from './view';

export interface Workbench {
  openGraph(name: string): void;
  openNodeType(name: string): void;
  /** *(atto view, spec §15.4)* Open an atto program, or one function of it, in a tab. `example:<name>`: one that comes with halugraph. */
  openAtto(name: string, fn?: string): void;
  /** Open a documentation page (default: the index page), at the heading `anchor` of it when given. */
  openDocs(page?: string, anchor?: string): void;
  showPanel(id: PanelId): void;
  /** Open the graph (the simple view turns its Graph part on), select the node and ask the editor to center it. */
  revealNode(graph: string, nodeId: string): void;
  /** *(graphs by default)* Like `revealNode` for several nodes: select them and bring them into view. None: only open the graph. */
  revealNodes(graph: string, nodeIds: readonly string[]): void;
  /** *(graphs by default)* Open the graph because these nodes of it changed: they are marked, and the keyboard stays where it is. */
  followGraph(graph: string, nodeIds: readonly string[]): void;
  resetLayout(): void;
  closeEditor(kind: EditorKind, name: string): void;
}

/**
 * How long a reveal request waits for the graph editor to mount and take it. After that it is
 * dropped, so reopening that graph later does not jump to a node revealed long ago.
 */
export const REVEAL_TTL_MS = 10_000;

let dock: DockviewApi | null = null;
let queue: Array<(api: DockviewApi) => void> = [];
let lastEditorGroupId: string | null = null;
/** The heading a docs tab that is about to mount scrolls to. */
let pendingDocsAnchor: { page: string; anchor: string } | null = null;
let pendingReveal: { graph: string; nodeId: string; at: number } | null = null;
let pendingNodes: { graph: string; nodeIds: readonly string[]; follow: boolean; at: number } | null = null;
/** The graph `followGraph` just opened: its editor does not take the keyboard. */
let quietGraph: { name: string; until: number } | null = null;
/** How long an editor may take to mount after `followGraph`. */
const QUIET_OPEN_MS = 1500;

function run(fn: (api: DockviewApi) => void) {
  if (dock) fn(dock);
  else queue.push(fn);
}

/** The heading `openDocs(page, anchor)` asked for; consumed by the docs tab when it mounts or gets the `openDocs` event. */
export function takePendingDocsAnchor(page: string): string | null {
  const pending = pendingDocsAnchor?.page === page ? pendingDocsAnchor : null;
  if (pending) pendingDocsAnchor = null;
  return pending?.anchor ?? null;
}

/** Listeners for "this editor tab was opened / re-opened from code" (see onEditorOpened). */
const openedListeners = new Map<string, Set<() => void>>();

/**
 * Run `fn` every time the editor tab `panelId` is opened from code (`openGraph` / `openNodeType` /
 * `openDocs`, also when it is already open and active — dockview then re-renders it and the focus
 * inside falls to <body> without an activation event). Editors use it to take the keyboard focus.
 * Returns the unsubscribe function.
 */
export function onEditorOpened(panelId: string, fn: () => void): () => void {
  let set = openedListeners.get(panelId);
  if (!set) openedListeners.set(panelId, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0 && openedListeners.get(panelId) === set) openedListeners.delete(panelId);
  };
}

function notifyOpened(panelId: string): void {
  for (const fn of [...(openedListeners.get(panelId) ?? [])]) {
    try {
      fn();
    } catch (e) {
      console.error('halugraph: editor open listener failed', e);
    }
  }
}

/** Builds the dock again in the arrangement of now (the Workbench gives it): Reset layout outside the full editor. */
let rebuildDock: (() => void) | null = null;

/** Called by the Workbench component when dockview is ready (api) and on unmount (null). */
export function attachDockApi(api: DockviewApi | null, rebuild: (() => void) | null = null): void {
  dock = api;
  rebuildDock = rebuild;
  if (!api) return;
  const pending = queue;
  queue = [];
  for (const fn of pending) {
    try {
      fn(api);
    } catch (e) {
      console.error('halugraph: queued workbench call failed', e);
    }
  }
}

/** The registered dockview api (null before the workbench is ready). For tests / debugging. */
export function getDockApi(): DockviewApi | null {
  return dock;
}

/** True once the workbench is ready. */
export function isWorkbenchReady(): boolean {
  return dock !== null;
}

/** Track focus: remembers the editor group and keeps `activeGraph` in sync with the focused tab. */
export function noteActivePanel(panel: IDockviewPanel | undefined): void {
  if (!panel) return;
  if (isEditorAreaId(panel.id)) lastEditorGroupId = panel.group.id;
  const ed = parseEditorId(panel.id);
  if (ed?.kind === 'graph' && useStore.getState().activeGraph !== ed.name) useStore.getState().setActiveGraph(ed.name);
}

/**
 * Open the next editors in the group `groupId`: the main area's placeholder (spec §7.1) calls it before its commands
 * run and when it is clicked or focused, so what it opens fills that (empty) area.
 */
export function preferEditorGroup(groupId: string): void {
  lastEditorGroupId = groupId;
}

/** A graph editor tab closed: clear activeGraph if it pointed at a graph that no longer has a tab. */
export function noteRemovedPanel(panel: IDockviewPanel): void {
  const ed = parseEditorId(panel.id);
  if (ed?.kind !== 'graph') return;
  if (useStore.getState().activeGraph !== ed.name) return;
  const other = dock?.panels.find((p) => parseEditorId(p.id)?.kind === 'graph');
  useStore.getState().setActiveGraph(other ? (parseEditorId(other.id)?.name ?? null) : null);
}

/**
 * The graph editor consumes a reveal request made before it was mounted (call on mount, and from
 * the `revealNode` event handler so a handled request is not replayed later). Requests older than
 * REVEAL_TTL_MS are dropped.
 */
export function takePendingReveal(graph: string): string | null {
  if (!pendingReveal || pendingReveal.graph !== graph) return null;
  const { nodeId, at } = pendingReveal;
  pendingReveal = null;
  return Date.now() - at <= REVEAL_TTL_MS ? nodeId : null;
}

/** Like {@link takePendingReveal}, for `revealNodes` and `followGraph`. */
export function takePendingNodes(graph: string): { nodeIds: readonly string[]; follow: boolean } | null {
  if (pendingNodes?.graph !== graph) return null;
  const { nodeIds, follow, at } = pendingNodes;
  pendingNodes = null;
  return Date.now() - at <= REVEAL_TTL_MS ? { nodeIds, follow } : null;
}

/** Whether the graph's tab is opening by itself, while the keyboard is in use elsewhere. */
export function opensQuietly(graph: string): boolean {
  return quietGraph?.name === graph && Date.now() < quietGraph.until;
}

/** The id of the front tab of the editor area (null: there is none, or no workbench). */
export function frontEditorPanel(): string | null {
  const groups = dock?.groups ?? [];
  const front = (groups.find((g) => g.id === lastEditorGroupId) ?? groups.find((g) => g.activePanel && isEditorAreaId(g.activePanel.id)))?.activePanel;
  return front?.id ?? null;
}

/** Whether the keyboard is on something of its own: not on the page, nor in the canvas a new tab would cover. */
function keyboardInUse(): boolean {
  const active = document.activeElement;
  return active !== null && active !== document.body && active.closest('[data-testid="graph-canvas"]') === null;
}

function reopenEditors(api: DockviewApi, editors: Array<{ kind: EditorKind; name: string }>, activeId: string | null) {
  for (const e of editors) openEditorIn(api, e.kind, e.name, lastEditorGroupId);
  if (activeId) api.getPanel(activeId)?.api.setActive();
}

const isSimple = () => arrangementOf(useView.getState()) === 'simple';

function openGraphTab(name: string): void {
  run((api) => {
    const kinds = new Set(api.panels.map((p) => parseEditorId(p.id)?.kind));
    openEditorIn(api, 'graph', name, lastEditorGroupId);
    // the part was turned on by an atto program, which has no use for the Inspector
    if (isSimple() && kinds.has('atto') && !kinds.has('graph') && dockWidth() >= STACKED_BELOW && !api.getPanel('inspector')) {
      showPanelIn(api, 'inspector');
      api.getPanel(editorId('graph', name))?.api.setActive();
    }
    if (isSimple() && !useView.getState().shown.includes('graph')) useView.getState().setPart('graph', true);
    noteActivePanel(api.getPanel(editorId('graph', name)));
    notifyOpened(editorId('graph', name));
  });
}

export const workbench: Workbench = {
  openGraph(name) {
    if (quietGraph?.name === name) quietGraph = null;
    openGraphTab(name);
  },
  openNodeType(name) {
    run((api) => {
      openEditorIn(api, 'node', name, lastEditorGroupId);
      notifyOpened(editorId('node', name));
    });
  },
  openAtto(name, fn) {
    run((api) => {
      const tab = attoTab({ file: name, fn: fn ?? null });
      openEditorIn(api, 'atto', tab, lastEditorGroupId);
      if (isSimple() && !useView.getState().shown.includes('graph')) useView.getState().setPart('graph', true);
      noteActivePanel(api.getPanel(editorId('atto', tab)));
      notifyOpened(editorId('atto', tab));
    });
  },
  openDocs(page = 'index', anchor) {
    run((api) => {
      const id = editorId('docs', page);
      const open = api.getPanel(id) !== undefined;
      pendingDocsAnchor = anchor ? { page, anchor } : null;
      openEditorIn(api, 'docs', page, lastEditorGroupId);
      // An open tab may show another page by now (links inside it): bring it back to `page`.
      if (open) emitUiEvent('openDocs', { panelId: id, page, ...(anchor ? { anchor } : {}) });
      notifyOpened(id);
    });
  },
  showPanel(id) {
    run((api) => {
      const { form, shown, setPart, openSheet } = useView.getState();
      if (form === 'phone' && (id === 'inspector' || id === 'library')) {
        // the sheets lie over a graph, which draws them
        const at = api.activePanel && parseEditorId(api.activePanel.id);
        if (at?.kind !== 'graph') openGraphTab(graphToOpen(useStore.getState()));
        openSheet(id);
        return;
      }
      if (id === 'preview' && isSimple() && !shown.includes('preview') && availableParts(useStore.getState()).includes('preview')) setPart('preview', true);
      revealBottomPanel(showPanelIn(api, id, lastEditorGroupId).id);
    });
  },
  revealNode(graph, nodeId) {
    pendingReveal = { graph, nodeId, at: Date.now() };
    useStore.getState().setSelection({ graph, nodes: [nodeId], edges: [] });
    workbench.openGraph(graph);
    emitUiEvent('revealNode', { graph, nodeId });
  },
  revealNodes(graph, nodeIds) {
    pendingNodes = nodeIds.length ? { graph, nodeIds, follow: false, at: Date.now() } : null;
    if (nodeIds.length) useStore.getState().setSelection({ graph, nodes: [...nodeIds], edges: [] });
    workbench.openGraph(graph);
    emitUiEvent('showNodes', { graph });
  },
  followGraph(graph, nodeIds) {
    pendingNodes = { graph, nodeIds, follow: true, at: Date.now() };
    quietGraph = keyboardInUse() ? { name: graph, until: Date.now() + QUIET_OPEN_MS } : null;
    openGraphTab(graph);
    emitUiEvent('showNodes', { graph });
  },
  resetLayout() {
    run((api) => {
      if (rebuildDock && arrangementOf(useView.getState()) !== 'full') {
        rebuildDock(); // the saved layout is the full editor's: it stays
        return;
      }
      const editors = api.panels.map((p) => parseEditorId(p.id)).filter((e): e is { kind: EditorKind; name: string } => e !== null);
      const activeId = api.activePanel && parseEditorId(api.activePanel.id) ? api.activePanel.id : null;
      clearLayout();
      api.clear();
      lastEditorGroupId = null;
      buildDefaultLayout(api);
      reopenEditors(api, editors, activeId);
    });
  },
  closeEditor(kind, name) {
    run((api) => api.getPanel(editorId(kind, name))?.api.close());
  },
};

/**
 * Keep editor tabs in sync with the store: renamed docs keep their tab (re-opened under the new
 * name in the same place), removed docs close their tab — except docs whose file was deleted outside
 * halugraph (`external`): that tab stays and shows the doc again when the file comes back (an agent's
 * `rm` + write, `git stash` / `pop`). Returns an uninstall function.
 */
export function installDocSync(): () => void {
  const follow = (kind: EditorKind, from: string, to: string) =>
    run((api) => {
      const old = api.getPanel(editorId(kind, from));
      if (!old) return;
      const prevActive = api.activePanel;
      const wasActive = prevActive?.id === old.id;
      const groupId = old.group.id;
      old.api.close();
      openEditorIn(api, kind, to, groupId);
      if (!wasActive && prevActive) prevActive.api.setActive();
    });
  const offRename = onUiEvent('docRenamed', ({ kind, from, to }) => follow(kind, from, to));
  const offAtto = onUiEvent('attoRenamed', ({ tabs }) => {
    for (const [from, to] of tabs) follow('atto', from, to);
  });
  const offRemove = onUiEvent('docRemoved', ({ kind, name, external }) => {
    if (external) return;
    run((api) => api.getPanel(editorId(kind, name))?.api.close());
  });
  return () => {
    offRename();
    offAtto();
    offRemove();
  };
}

/** Test helper: forget the dockview api and any queued calls. */
export function resetWorkbenchForTests(): void {
  dock = null;
  rebuildDock = null;
  queue = [];
  lastEditorGroupId = null;
  pendingReveal = null;
  pendingNodes = null;
  quietGraph = null;
}
