/**
 * "Graph" commands (command palette / menus / shortcuts overlay) acting on the focused graph editor
 * (`store.activeGraph`). Their keys are canvas-scoped: the canvas handles them itself while focused;
 * the registry only displays them. Registered while at least one graph editor is mounted.
 */
import { registerCommand, type Command } from '../../commands/registry';
import { emitUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { deleteSelection, duplicateSelection, extractSelectionToSubgraph, openSelectedSubgraph, selectAll, selectedSubgraph, selectionOf } from './actions';
import { canGoUp, goUp } from './graphPath';
import { useGraphPrefs } from './prefs';

/** What a mounted graph editor offers to commands. */
export interface GraphEditorHandle {
  graph: string;
  fitView(): void;
  quickAdd(): void;
  tidy(): void;
  toggleSource(): void;
  copy(): void;
  paste(): void;
}

const editors = new Map<string, GraphEditorHandle>();
let mounted = 0;
let unregisterAll: (() => void) | null = null;

/** The editor of the active graph, if it is mounted. */
export function activeGraphEditor(): GraphEditorHandle | null {
  const g = useStore.getState().activeGraph;
  return g ? (editors.get(g) ?? null) : null;
}

function withEditor(fn: (h: GraphEditorHandle) => unknown): () => unknown {
  return () => {
    const h = activeGraphEditor();
    return h ? fn(h) : undefined;
  };
}

const hasEditor = () => activeGraphEditor() !== null;
const hasNodes = () => {
  const h = activeGraphEditor();
  return !!h && selectionOf(h.graph).nodes.length > 0;
};
const hasAnything = () => {
  const h = activeGraphEditor();
  if (!h) return false;
  const s = selectionOf(h.graph);
  return s.nodes.length + s.edges.length > 0;
};
const oneNode = () => {
  const h = activeGraphEditor();
  return !!h && selectionOf(h.graph).nodes.length === 1;
};

const subgraphSelected = (graph: string | undefined) => graph !== undefined && selectedSubgraph(graph) !== null;

function focusInspector(field: 'id' | 'action') {
  workbench.showPanel('inspector');
  requestAnimationFrame(() => emitUiEvent('focusInspector', { field }));
}

/** The Graph commands. */
export function graphCommands(): Command[] {
  const c = (cmd: Omit<Command, 'category'>): Command => ({ category: 'Graph', ...cmd });
  return [
    c({ id: 'graph.addNode', title: 'Add node…', keys: ['Space', 'Tab'], keyScope: 'canvas', when: hasEditor, run: withEditor((h) => h.quickAdd()) }),
    c({ id: 'graph.fitView', title: 'Fit view', keys: ['F', 'Ctrl+0'], keyScope: 'canvas', when: hasEditor, run: withEditor((h) => h.fitView()) }),
    c({ id: 'graph.tidy', title: 'Tidy up', description: 'Lay out the selection (or the whole graph) left to right', when: hasEditor, run: withEditor((h) => h.tidy()) }),
    c({ id: 'graph.selectAll', title: 'Select all', keys: 'Ctrl+A', keyScope: 'canvas', when: hasEditor, run: withEditor((h) => selectAll(h.graph)) }),
    c({ id: 'graph.copy', title: 'Copy', keys: 'Ctrl+C', keyScope: 'canvas', when: hasNodes, run: withEditor((h) => h.copy()) }),
    c({
      id: 'graph.cut',
      title: 'Cut',
      keys: 'Ctrl+X',
      keyScope: 'canvas',
      when: hasNodes,
      run: withEditor((h) => {
        h.copy();
        deleteSelection(h.graph);
      }),
    }),
    c({ id: 'graph.paste', title: 'Paste', keys: 'Ctrl+V', keyScope: 'canvas', when: hasEditor, run: withEditor((h) => h.paste()) }),
    c({ id: 'graph.duplicate', title: 'Duplicate', keys: 'Ctrl+D', keyScope: 'canvas', when: hasNodes, run: withEditor((h) => duplicateSelection(h.graph)) }),
    c({ id: 'graph.delete', title: 'Delete selection', keys: ['Delete', 'Backspace'], keyScope: 'canvas', when: hasAnything, run: withEditor((h) => deleteSelection(h.graph)) }),
    c({ id: 'graph.extract', title: 'Extract selection to subgraph…', keys: 'Ctrl+G', keyScope: 'canvas', when: hasNodes, run: withEditor((h) => extractSelectionToSubgraph(h.graph)) }),
    c({ id: 'graph.renameNode', title: 'Rename node', keys: 'F2', keyScope: 'canvas', when: oneNode, run: () => focusInspector('id') }),
    c({ id: 'graph.editAction', title: 'Edit action in the Inspector', keys: 'Enter', keyScope: 'canvas', when: oneNode, run: () => focusInspector('action') }),
    c({
      id: 'graph.openSubgraph',
      title: 'Open subgraph',
      description: 'Open the graph the selected subgraph node calls',
      keys: 'Ctrl+Down',
      keyScope: 'canvas',
      when: () => subgraphSelected(activeGraphEditor()?.graph),
      run: withEditor((h) => openSelectedSubgraph(h.graph)),
    }),
    c({
      id: 'graph.up',
      title: 'Up to the calling graph',
      description: 'Open the graph that calls this one, at the calling node',
      keys: 'Ctrl+Up',
      keyScope: 'canvas',
      when: () => canGoUp(activeGraphEditor()?.graph ?? ''),
      run: withEditor((h) => goUp(h.graph)),
    }),
    c({ id: 'graph.toggleSource', title: 'Toggle YAML source', when: hasEditor, run: withEditor((h) => h.toggleSource()) }),
    c({ id: 'graph.toggleMinimap', title: 'Toggle MiniMap', run: () => useGraphPrefs.getState().setMinimap(!useGraphPrefs.getState().minimap) }),
    c({ id: 'graph.toggleSnap', title: 'Toggle snap to grid', run: () => useGraphPrefs.getState().setSnap(!useGraphPrefs.getState().snap) }),
    c({
      id: 'graph.toggleThumbnails',
      title: 'Toggle attachment thumbnails',
      description: 'Show the first image or sketch attached to a node under its action',
      run: () => useGraphPrefs.getState().setThumbnails(!useGraphPrefs.getState().thumbnails),
    }),
  ];
}

/** Register a mounted editor (commands exist while ≥ 1 editor is mounted). Returns the unregister. */
export function registerGraphEditor(handle: GraphEditorHandle): () => void {
  editors.set(handle.graph, handle);
  if (mounted++ === 0) {
    const offs = graphCommands().map(registerCommand);
    unregisterAll = () => offs.forEach((off) => off());
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (editors.get(handle.graph) === handle) editors.delete(handle.graph);
    if (--mounted === 0) {
      unregisterAll?.();
      unregisterAll = null;
    }
  };
}

/** Test helper. */
export function resetGraphEditorsForTests(): void {
  unregisterAll?.();
  unregisterAll = null;
  editors.clear();
  mounted = 0;
}
