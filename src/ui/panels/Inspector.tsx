/**
 * Inspector panel (spec §7.4) — where artists write each node's action.
 *
 * Follows the focused graph editor (`activeGraph`, else the selection's graph) and the selection:
 * one node → NodeInspector, several → MultiInspector, none → GraphInspector (graph properties),
 * no graph → a friendly empty state. `focusInspector` UI events (canvas Enter / F2) focus a field.
 * Undo / redo keys in its live fields and buttons undo the graph edit (one step per typing burst; the
 * selection follows nodes renamed by it; draft fields keep the browser's undo); Escape in a text field
 * returns focus to the graph canvas.
 */
import { useEffect, useMemo, type KeyboardEvent } from 'react';
import { Box } from '@mui/material';
import { IS_MAC, matchKeybinding, parseKeybinding, type Keybinding } from '../commands/registry';
import { onUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { EmptyInspector, LoadingInspector } from './inspector/EmptyInspector';
import { graphCanvasOf, requestFieldFocus } from './inspector/focus';
import { GraphInspector } from './inspector/GraphInspector';
import { followRenames, inspectorView, type InspectorView } from './inspector/model';
import { MultiInspector } from './inspector/MultiInspector';
import { NodeInspector } from './inspector/NodeInspector';

const SEP = '\u0000';

/** The view as a primitive (stable zustand selector result): kind, graph, ids joined by NUL. */
function viewKey(v: InspectorView): string {
  switch (v.kind) {
    case 'loading':
    case 'none':
      return v.kind;
    case 'graph':
      return ['graph', v.graph].join(SEP);
    case 'node':
      return ['node', v.graph, v.nodeId].join(SEP);
    case 'multi':
      return ['multi', v.graph, ...v.nodeIds].join(SEP);
  }
}

function parseViewKey(key: string): InspectorView {
  const [kind, graph = '', ...ids] = key.split(SEP);
  if (kind === 'graph') return { kind, graph };
  if (kind === 'node') return { kind, graph, nodeId: ids[0] ?? '' };
  if (kind === 'multi') return { kind, graph, nodeIds: ids };
  return kind === 'loading' ? { kind: 'loading' } : { kind: 'none' };
}

/** Undo / redo the graph; the selection follows renamed nodes, so the Inspector keeps showing them. */
function undoRedo(graph: string, which: 'undo' | 'redo') {
  const store = useStore.getState();
  const before = Object.hasOwn(store.graphs, graph) ? store.graphs[graph].doc : undefined;
  store[which](graph);
  const s = useStore.getState();
  const after = Object.hasOwn(s.graphs, graph) ? s.graphs[graph].doc : undefined;
  if (!before || !after || s.selection.graph !== graph) return;
  const nodes = followRenames(before, after, s.selection.nodes);
  if (nodes !== s.selection.nodes) s.setSelection({ nodes: [...nodes] });
}

const UNDO = [parseKeybinding('Ctrl+Z')].filter((b): b is Keybinding => b !== null);
const REDO = [parseKeybinding('Ctrl+Shift+Z'), parseKeybinding('Ctrl+Y')].filter((b): b is Keybinding => b !== null);

/** The Inspector panel. */
export function Inspector() {
  const key = useStore((s) => viewKey(inspectorView(s)));
  const view = useMemo(() => parseViewKey(key), [key]);
  const graph = view.kind === 'graph' || view.kind === 'node' || view.kind === 'multi' ? view.graph : null;

  useEffect(() => onUiEvent('focusInspector', ({ field }) => requestFieldFocus(field)), []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || graph === null) return;
    const target = e.target instanceof HTMLElement ? e.target : null;
    // Only the panel itself (menus and dialogs are portals: their events bubble here too).
    if (!target || !e.currentTarget.contains(target)) return;
    const isText = target.matches('input, textarea');
    if (isText && e.key === 'Escape' && !e.nativeEvent.isComposing && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      // Done typing: back to the graph (like Esc in a VS Code widget), else just leave the field.
      e.preventDefault();
      const canvas = graphCanvasOf(graph);
      canvas?.focus({ preventScroll: true });
      if (document.activeElement === target) target.blur();
      return;
    }
    // Live fields edit the graph directly: their undo is the graph's undo (native undo can't see it);
    // so is the undo of the panel's buttons (remove a port, delete…). Draft fields keep native undo.
    if (target.closest('[data-native-undo]')) return;
    if (UNDO.some((b) => matchKeybinding(b, e, IS_MAC))) {
      e.preventDefault();
      undoRedo(graph, 'undo');
    } else if (REDO.some((b) => matchKeybinding(b, e, IS_MAC))) {
      e.preventDefault();
      undoRedo(graph, 'redo');
    }
  };

  return (
    <Box
      data-tour="inspector"
      data-view={view.kind}
      // focusable from code only: it keeps the keyboard when what was focused in it goes away
      tabIndex={-1}
      onKeyDown={onKeyDown}
      sx={{ height: '100%', overflowY: 'auto', overflowX: 'hidden', bgcolor: 'hlg.sidebar', color: 'text.primary', '&:focus': { outline: 'none' } }}
    >
      {view.kind === 'loading' && <LoadingInspector />}
      {view.kind === 'none' && <EmptyInspector />}
      {view.kind === 'graph' && <GraphInspector key={view.graph} graph={view.graph} />}
      {view.kind === 'node' && <NodeInspector key={view.graph} graph={view.graph} nodeId={view.nodeId} />}
      {view.kind === 'multi' && <MultiInspector key={view.graph} graph={view.graph} nodeIds={view.nodeIds} />}
    </Box>
  );
}
