/**
 * The graph canvas (spec §7.3): @xyflow/react controlled from the store, plus everything xyflow
 * does not do for us — right-click vs right-drag, bulk rewire (useBulkRewire), quick-add, context
 * menus, the canvas keyboard, clipboard (useCanvasClipboard), library drops, add-node / reveal
 * requests, and *(M3)* attachments: OS files dropped on a node (attach) or on empty canvas (a node per
 * file), pasted screenshots (attach to the one selected node, else a sticky), inline audio stops when its
 * attachment or the editor goes away.
 *
 * Mouse map: left-drag node = move (one undo step), left-drag empty = box select (Shift adds),
 * middle/right-drag = pan (anywhere but on a port), wheel = zoom, right-click without travel = context menu,
 * port → port = new wire, wire end → port = re-assign (empty = delete), Shift+left / right-drag from
 * a port = carry ALL its wires (bulk rewire), double-click empty = quick-add.
 *
 * *(By touch, touch.ts)* one finger pans, also from a node; a tap selects; a selected node can be dragged; a tap on a port
 * of the selected node = the Connect sheet; a long press = the context menu. TouchBar has the actions.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { Box } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import {
  Background,
  BackgroundVariant,
  ConnectionMode,
  Controls,
  MiniMap,
  ReactFlow,
  useNodesInitialized,
  useReactFlow,
  type Connection,
  type EdgeChange,
  type FinalConnectionState,
  type NodeChange,
  type Viewport,
} from '@xyflow/react';
import { useStore as useZustand } from 'zustand';
import type { StoreApi } from 'zustand/vanilla';
import { SUBGRAPH_TYPE, acceptsCustomPorts, canConnect, isBuiltInType, type ClipboardData, type Edge, type Position, type PortRef, type Side } from '../../../shared';
import { isTextInputTarget } from '../../commands/keybindings';
import { IS_MAC, runCommand } from '../../commands/registry';
import { emitUiEvent, onUiEvent, takePendingAddNode, type UiEvents } from '../../state/events';
import { typeDefIn } from '../../state/mapRules';
import { mayFollow, noteCanvasTouched } from '../../state/follow';
import { useStore } from '../../state/store';
import { useView } from '../../state/view';
import { SHEET_SHARE } from '../../components/Sheet';
import { notify } from '../../state/ui';
import { takePendingNodes, takePendingReveal, workbench } from '../../state/workbench';
import {
  addNodeOfType,
  applyPositions,
  askAgentAboutNode,
  connectPorts,
  deleteEdges,
  deleteSelection,
  dropOnPlus,
  dropWireOnNode,
  disconnectNode,
  disconnectPortWires,
  docOf,
  duplicateSelection,
  editPortInline,
  extractSelectionToSubgraph,
  findEdge,
  newGesture,
  nudgeSelection,
  openNodeTarget,
  openSelectedSubgraph,
  pasteInto,
  promptRenameNode,
  promptRenamePort,
  promotePort,
  reconnectWire,
  removePortOf,
  select,
  selectAll,
  selectionOf,
  setNodeSize,
  type EditGesture,
  tidyGraph,
} from './actions';
import { goUp } from './graphPath';
import { DRAG_THRESHOLD_PX, startsBulkGesture, type Point } from './bulkRewire';
import { CanvasContextMenu, type MenuActions, type MenuRequest, type MenuTarget } from './ContextMenu';
import { UNKNOWN_TYPE_COLOR, nodeColor } from './colors';
import { createEdgeConverter, createNodeConverter, nodeIndex, type Size, type HlgFlowEdge, type HlgFlowNode } from './convert';
import { EDGE_TYPES } from './edges/HlgEdge';
import { GraphEditorContext, NO_NODES, type EditorUiState, type GraphEditorContextValue } from './editorContext';
import { GhostWires } from './GhostWires';
import { graphCanvasStyles } from './graphStyles';
import { handleUnder, parseHandleId, parsePlusHandleId, plusDrop, portRefFromHandle } from './handles';
import { canvasActionForEvent, keepsBrowserDefault } from './keymap';
import { DEFAULT_NODE_SIZE, MINIMAP_RESERVE_PX, boundsOf, findFreePositionInView, firstViewport, fitViewPadding, nearestInDirection, nodeRects, shiftIntoView, snapPosition, viewportShowing, type Rect } from './layout';
import { NODE_TYPES } from './nodes';
import { GRID, useGraphPrefs } from './prefs';
import { QuickAdd, type QuickAddPick, type QuickAddRequest } from './QuickAdd';
import { GraphSheets } from './GraphSheets';
import { remapSelection } from './selectionRemap';
import { TouchBar } from './TouchBar';
import { addPort, editByTouch, isTouch, openConnect, showByTouch, useSettled, useTouch } from './touch';
import { attrValue, portCenter, useBulkRewire } from './useBulkRewire';
import { useCanvasClipboard } from './useCanvasClipboard';

export { attrValue } from './useBulkRewire';
import { GRAPH_MIME, NODE_TYPE_MIME } from '../../state/dnd';
import { dragHasFiles, filesFromDataTransfer } from '../../state/attachments';
import { dropFilesOnCanvas, dropFilesOnNode, filePasteTarget } from './attachmentActions';
import { audioKey, fileDropTargetAt, type FileDropTarget } from './attachmentsView';
import { stopAudioWhere, useAudioPlayback } from './audioPlayback';
import { claimFileDrop } from '../../attachments/fileDropGuard';

/** dataTransfer types (spec §7.5) — defined once in state/dnd.ts; re-exported for existing importers. */
export { GRAPH_MIME, NODE_TYPE_MIME } from '../../state/dnd';

/** Viewports per graph for this session (reopening a tab keeps the view). */
const viewports = new Map<string, Viewport>();

/** A contextmenu event this soon after a right button release belongs to that click (Windows order). */
const MENU_SUPPRESS_MS = 700;

/** How long nodes that changed on disk glow (graphStyles.ts `hlg-glow`). */
const GLOW_MS = 2000;

const prefersReducedMotion = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Offset between consecutive pastes at the same spot. */
const PASTE_STEP = 40;

/** What a drag over the canvas would do on drop (drives the drop hint). */
type DropHint = { kind: 'add' } | { kind: 'files'; target: FileDropTarget };

/** Same hint (avoids a re-render per dragover event). */
function sameHint(a: DropHint | null, b: DropHint | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'add' || b.kind === 'add') return true;
  return a.target.kind === b.target.kind && (a.target.kind === 'canvas' || (b.target.kind === 'node' && a.target.nodeId === b.target.nodeId));
}

/** Label of a file drop hint. */
export function fileDropLabel(target: FileDropTarget, nodeName?: string): string {
  return target.kind === 'node' ? `Drop to attach to ${nodeName ?? target.nodeId}` : 'Drop to add a node for each file';
}

/** Screen-reader-only text. */
const visuallyHidden = { border: 0, clip: 'rect(0 0 0 0)', height: 1, width: 1, margin: -1, padding: 0, overflow: 'hidden', position: 'absolute', whiteSpace: 'nowrap' } as const;

/** Room kept for a node added without a drop point (a typical node with a few ports). */
const PLACEMENT_SIZE = { width: DEFAULT_NODE_SIZE.width + 24, height: DEFAULT_NODE_SIZE.height + 48 };

/** Where a new node goes relative to the point it was requested at. */
export function placeNewNode(at: Position, wire: PortRef | null | undefined): Position {
  if (!wire) return { x: at.x - 24, y: at.y - 18 };
  // put the first port row of the new node next to the pointer
  if (wire.side === 'output') return { x: at.x + 16, y: at.y - 52 };
  return { x: at.x - DEFAULT_NODE_SIZE.width - 16, y: at.y - 52 };
}

/** Screen-reader summary of a selection. */
export function selectionSummary(nodes: ReadonlySet<string>, edges: ReadonlySet<string>): string {
  const n = nodes.size;
  const e = edges.size;
  if (n === 0 && e === 0) return '';
  if (n === 1 && e === 0) return `${[...nodes][0]} selected`;
  return `${[n && `${n} node${n === 1 ? '' : 's'}`, e && `${e} wire${e === 1 ? '' : 's'}`].filter(Boolean).join(' and ')} selected`;
}

export interface GraphCanvasHandle {
  fitView(): void;
  /** Open quick-add at the pointer (when over the canvas) or the canvas center. */
  quickAdd(): void;
  tidy(): void;
  focus(): void;
  /** Copy / paste through the system clipboard API (menus, palette). */
  copy(): void;
  paste(): void;
}

interface QuickAddState {
  request: QuickAddRequest;
  /** Flow position the node will be created at. */
  at: Position;
  /** The dropped wire, drawn from its port to the popup until a node is picked (canvas-root px). */
  pending?: { from: Point; to: Point; side: Side };
}

interface PointerInfo {
  client: Point;
  inside: boolean;
  /** Pastes since the pointer last moved (each one is offset a bit more). */
  pastes: number;
}

function clientPoint(e: globalThis.MouseEvent | TouchEvent): Point | null {
  if ('clientX' in e) return { x: e.clientX, y: e.clientY };
  const t = e.changedTouches?.[0] ?? e.touches?.[0];
  return t ? { x: t.clientX, y: t.clientY } : null;
}

export interface GraphCanvasProps {
  graph: string;
  ui: StoreApi<EditorUiState>;
}

/** The canvas of one graph (needs a ReactFlowProvider and the per-editor UI store). */
export const GraphCanvas = forwardRef<GraphCanvasHandle, GraphCanvasProps>(function GraphCanvas({ graph, ui }, ref) {
  const theme = useTheme();
  const rf = useReactFlow<HlgFlowNode, HlgFlowEdge>();
  const rootRef = useRef<HTMLDivElement>(null);
  const doc = useStore((s) => s.graphs[graph]?.doc);
  const selection = useStore((s) => s.selection);
  const nodeTypes = useStore((s) => s.nodeTypes);
  const snap = useGraphPrefs((s) => s.snap);
  const phone = useView((s) => s.form === 'phone');
  const touch = useTouch(ui);
  // it would cover most of a small canvas, and fingers pan and zoom without it
  const minimap = useGraphPrefs((s) => s.minimap) && !touch;
  const minimapShown = useCallback(() => useGraphPrefs.getState().minimap && !isTouch(ui), [ui]);
  const pressed = useRef(false);
  const touchBar = useSettled(touch, pressed);
  /** The last press here, for a context menu: a long press or the keyboard's menu key. */
  const byFinger = useRef(false);
  const pickedUp = useZustand(ui, (s) => s.pickedUp);
  const styles = useMemo(() => graphCanvasStyles(theme), [theme]);

  // ---- store → xyflow -------------------------------------------------------
  const selNodes = useMemo(() => new Set(selection.graph === graph ? selection.nodes : []), [selection, graph]);
  const selEdges = useMemo(() => new Set(selection.graph === graph ? selection.edges : []), [selection, graph]);
  const measured = useRef(new Map<string, Size>());
  const [measureTick, setMeasureTick] = useState(0);
  const [nodeConv] = useState(createNodeConverter);
  const [edgeConv] = useState(createEdgeConverter);
  const nodes = useMemo(
    () => (doc ? nodeConv(doc, { graph, selected: selNodes, measured: measured.current, touch }) : []),
    // measureTick: re-run when a measured size changed (the map itself is mutable)
    [doc, graph, selNodes, measureTick, nodeConv, touch],
  );
  const colorOf = useMemo(() => {
    const idx = doc ? nodeIndex(doc) : new Map();
    return (id: string) => {
      const n = idx.get(id);
      if (!n) return UNKNOWN_TYPE_COLOR;
      const def = typeDefIn({ nodeTypes }, doc, n.type);
      return nodeColor(doc, n, def, def !== undefined || isBuiltInType(doc, n.type));
    };
  }, [doc, nodeTypes]);
  const edges = useMemo(() => (doc ? edgeConv(doc, { selected: selEdges, colorOf, pickedUp, touch }) : []), [doc, selEdges, colorOf, pickedUp, edgeConv, touch]);

  // ---- transient UI state ---------------------------------------------------
  const [ready, setReady] = useState(false);
  const [quickAdd, setQuickAdd] = useState<QuickAddState | null>(null);
  const [menu, setMenu] = useState<MenuRequest | null>(null);
  const [live, setLive] = useState('');
  const [dropHint, setDropHintState] = useState<DropHint | null>(null);
  const dropHintRef = useRef<DropHint | null>(null);
  /** Show / clear the drop hint (and the node highlight of a file drag); no re-render when unchanged. */
  const setDropHint = useCallback(
    (hint: DropHint | null) => {
      if (sameHint(dropHintRef.current, hint)) return;
      dropHintRef.current = hint;
      setDropHintState(hint);
      const node = hint?.kind === 'files' && hint.target.kind === 'node' ? hint.target.nodeId : null;
      if (ui.getState().fileDrop !== node) ui.setState({ fileDrop: node });
    },
    [ui],
  );
  const pointer = useRef<PointerInfo>({ client: { x: 0, y: 0 }, inside: false, pastes: 0 });
  const boxBaseline = useRef<{ nodes: readonly string[]; edges: readonly string[] } | null>(null);
  const reconnecting = useRef<{ edge: Edge; done: boolean } | null>(null);
  const suppressMouseDown = useRef(false);
  const rightGesture = useRef<{ target: Element; cleanup: () => void } | null>(null);
  const lastRightUp = useRef(0);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const glowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The node drag / comment resizes in progress (one undo step each). */
  const dragGesture = useRef<EditGesture | null>(null);
  const resizeGestures = useRef(new Map<string, EditGesture>());

  // Keep the selection on existing nodes when the doc changes under it (undo / redo of a rename from
  // anywhere — canvas, menu, toolbar, Inspector —, agent edits, undoing an add). Synchronous, so the
  // Inspector never sees the vanished id.
  useEffect(() => {
    let prev = useStore.getState().graphs[graph]?.doc;
    return useStore.subscribe((s) => {
      const next = s.graphs[graph]?.doc;
      if (next === prev) return;
      const before = prev;
      prev = next;
      if (!before || !next || s.selection.graph !== graph) return;
      const out = remapSelection(before, next, s.selection);
      if (out) s.setSelection(out);
    });
  }, [graph]);

  // A port made by `+` stays "fresh" (it pulses; F2 edits it) while its node is the only selected node.
  useEffect(
    () =>
      useStore.subscribe((s, prev) => {
        if (s.selection === prev.selection) return;
        const fresh = ui.getState().freshPort;
        if (!fresh) return;
        const sel = s.selection;
        if (sel.graph !== graph || sel.nodes.length !== 1 || sel.nodes[0] !== fresh.node || sel.edges.length) ui.setState({ freshPort: null });
      }),
    [graph, ui],
  );

  const selectionLabel = useMemo(() => selectionSummary(selNodes, selEdges), [selNodes, selEdges]);
  useEffect(() => setLive(selectionLabel), [selectionLabel]);

  const focusCanvas = useCallback(() => rootRef.current?.focus({ preventScroll: true }), []);
  const ctx = useMemo<GraphEditorContextValue>(() => ({ graph, ui, focusCanvas }), [graph, ui, focusCanvas]);

  const toFlow = useCallback((p: Point): Position => rf.screenToFlowPosition(p), [rf]);

  /** Screen-reader note for a port created by a drop on `+`. */
  const announceNewPort = useCallback((ref: PortRef | null) => {
    if (!ref) return;
    const node = docOf(graph)?.nodes.find((n) => n.id === ref.node);
    const name = (ref.side === 'input' ? node?.inputs : node?.outputs)?.[ref.index]?.name ?? '';
    setLive(`New ${ref.side} ${name} on ${ref.node} — F2 edits it`);
  }, [graph]);
  const snapIfNeeded = useCallback((p: Position): Position => (useGraphPrefs.getState().snap ? snapPosition(p, GRID) : { x: Math.round(p.x), y: Math.round(p.y) }), []);

  /** Screen center of the canvas. */
  const centerClient = useCallback((): Point => {
    const r = rootRef.current?.getBoundingClientRect();
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : { x: 0, y: 0 };
  }, []);

  // ---- xyflow change handlers -------------------------------------------------
  const applySelection = useCallback(
    (kind: 'nodes' | 'edges', changes: { id: string; selected: boolean }[]) => {
      const cur = selectionOf(graph);
      const list = [...(kind === 'nodes' ? cur.nodes : cur.edges)];
      for (const c of changes) {
        const i = list.indexOf(c.id);
        if (c.selected && i < 0) list.push(c.id);
        if (!c.selected && i >= 0) list.splice(i, 1);
      }
      // Shift + box select adds to what was selected before the box started
      const base = boxBaseline.current;
      if (base) for (const id of kind === 'nodes' ? base.nodes : base.edges) if (!list.includes(id)) list.push(id);
      if (kind === 'nodes') select(graph, list, cur.edges);
      else select(graph, cur.nodes, list);
    },
    [graph],
  );

  const onNodesChange = useCallback(
    (changes: NodeChange<HlgFlowNode>[]) => {
      const positions: Record<string, Position> = {};
      const resized = new Map<string, { size?: Size; position?: Position }>();
      // NodeResizer reports a resize as dimensions(resizing, setAttributes) + position of the node
      const resizing = new Set<string>();
      for (const c of changes) if (c.type === 'dimensions' && c.resizing && c.setAttributes && c.dimensions) resizing.add(c.id);
      let measuredChanged = false;
      const selects: { id: string; selected: boolean }[] = [];
      let dragging = false;
      const resizeEnded: string[] = [];
      for (const c of changes) {
        if (c.type === 'position' && c.position) {
          if (resizing.has(c.id)) resized.set(c.id, { ...resized.get(c.id), position: c.position });
          else {
            positions[c.id] = c.dragging ? c.position : { x: Math.round(c.position.x), y: Math.round(c.position.y) };
            if (c.dragging) dragging = true;
          }
        } else if (c.type === 'dimensions' && c.dimensions) {
          if (resizing.has(c.id)) resized.set(c.id, { ...resized.get(c.id), size: c.dimensions });
          else {
            const prev = measured.current.get(c.id);
            if (!prev || prev.width !== c.dimensions.width || prev.height !== c.dimensions.height) {
              measured.current.set(c.id, { width: c.dimensions.width, height: c.dimensions.height });
              measuredChanged = true;
            }
          }
          if (c.resizing === false) resizeEnded.push(c.id);
        } else if (c.type === 'dimensions' && c.resizing === false) resizeEnded.push(c.id);
        else if (c.type === 'select') selects.push({ id: c.id, selected: c.selected });
      }
      if (Object.keys(positions).length) {
        // one undo step per drag: the gesture lives from the first frame to the drop (dragging: false)
        const gesture = (dragGesture.current ??= newGesture());
        applyPositions(graph, positions, gesture);
        if (!dragging) dragGesture.current = null;
      }
      for (const [id, r] of resized) {
        if (!r.size) continue;
        let gesture = resizeGestures.current.get(id);
        if (!gesture) resizeGestures.current.set(id, (gesture = newGesture()));
        setNodeSize(graph, id, r.size, r.position, gesture);
      }
      for (const id of resizeEnded) resizeGestures.current.delete(id);
      if (measuredChanged) setMeasureTick((t) => t + 1);
      if (selects.length) applySelection('nodes', selects);
    },
    [graph, applySelection],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange<HlgFlowEdge>[]) => {
      const selects = changes.filter((c): c is Extract<EdgeChange<HlgFlowEdge>, { type: 'select' }> => c.type === 'select');
      if (selects.length) applySelection('edges', selects.map((c) => ({ id: c.id, selected: c.selected })));
    },
    [applySelection],
  );

  // ---- wiring -----------------------------------------------------------------
  const isValidConnection = useCallback(
    (c: Connection | HlgFlowEdge) => {
      const current = docOf(graph);
      if (!current) return false;
      // a `+` handle takes any wire from the other side (spec §7.3): the port is created on drop
      if (parsePlusHandleId(c.targetHandle) || parsePlusHandleId(c.sourceHandle)) {
        const drop = plusDrop(c);
        const plusNode = drop ? nodeIndex(current).get(drop.node) : undefined;
        return !!plusNode && acceptsCustomPorts(plusNode.type, current);
      }
      const s = parseHandleId(c.sourceHandle);
      const t = parseHandleId(c.targetHandle);
      if (!s || !t || s.side !== 'output' || t.side !== 'input') return false;
      // dropping a wire end back where it was is fine (no-op), not a duplicate
      const r = reconnecting.current;
      if (r && r.edge.source.node === c.source && r.edge.source.index === s.index && r.edge.target.node === c.target && r.edge.target.index === t.index) return true;
      return canConnect(current, { node: c.source, index: s.index }, { node: c.target, index: t.index });
    },
    [graph],
  );

  const onConnect = useCallback(
    (c: Connection) => {
      const s = parseHandleId(c.sourceHandle);
      const t = parseHandleId(c.targetHandle);
      if (s && t) connectPorts(graph, { node: c.source, index: s.index }, { node: c.target, index: t.index });
      else {
        // a new wire dropped on `+`: a port named after its peer, described, wired — one undo step
        const drop = plusDrop(c);
        if (drop) announceNewPort(dropOnPlus(graph, ui, drop.node, drop.side, { kind: 'connect', peer: drop.peer }));
      }
    },
    [graph, ui, announceNewPort],
  );

  const openQuickAdd = useCallback(
    (anchor: Point, opts: { wire?: PortRef | null; at?: Position; subgraphOnly?: boolean } = {}) => {
      const at = opts.at ?? toFlow(anchor);
      setMenu(null);
      const root = rootRef.current;
      const from = root && opts.wire ? portCenter(root, opts.wire) : null;
      const rr = root?.getBoundingClientRect();
      // the ghost path's `side` is the side of the far end: a wire from an output leaves it to the right
      const pending = from && rr && opts.wire ? { from, to: { x: anchor.x - rr.left, y: anchor.y - rr.top }, side: (opts.wire.side === 'output' ? 'input' : 'output') as Side } : undefined;
      setQuickAdd({ request: { anchor, wire: opts.wire ?? null, ...(opts.subgraphOnly ? { subgraphOnly: true } : {}) }, at, ...(pending ? { pending } : {}) });
    },
    [toFlow],
  );

  const onConnectStart = useCallback(() => setMenu(null), []);

  const onConnectEnd = useCallback(
    (e: globalThis.MouseEvent | TouchEvent, state: FinalConnectionState) => {
      if (reconnecting.current) return; // handled in onReconnectEnd
      if (state.isValid || state.toHandle) return; // connected, or dropped on a port that does not fit
      const from = state.fromHandle ? portRefFromHandle(state.fromHandle.nodeId, state.fromHandle.id) : null;
      const p = clientPoint(e);
      if (!from || !p || typeof document.elementFromPoint !== 'function') return;
      const el = document.elementFromPoint(p.x, p.y);
      const root = rootRef.current;
      if (!el || !root || !root.contains(el)) return;
      const nodeEl = el.closest<HTMLElement>('.react-flow__node');
      if (nodeEl?.dataset.id) {
        // dropped on a node's body: wire its first free compatible port (silent on the wire's own node)
        const notice = dropWireOnNode(graph, from, nodeEl.dataset.id);
        if (notice) notify(notice, 'info');
        return;
      }
      if (el.closest('.react-flow__pane')) openQuickAdd(p, { wire: from });
    },
    [graph, openQuickAdd],
  );

  const onReconnectStart = useCallback(
    (_e: unknown, edge: HlgFlowEdge) => {
      const e = findEdge(graph, edge.id);
      reconnecting.current = e ? { edge: e, done: false } : null;
    },
    [graph],
  );

  const onReconnect = useCallback(
    (oldEdge: HlgFlowEdge, c: Connection) => {
      const r = reconnecting.current;
      if (!r) return;
      r.done = true;
      const s = parseHandleId(c.sourceHandle);
      const t = parseHandleId(c.targetHandle);
      // a wire end dropped on `+`: the end moves onto a new port (named after the fixed end)
      const drop = plusDrop(c);
      if (drop) return void announceNewPort(dropOnPlus(graph, ui, drop.node, drop.side, { kind: 'reconnect', edge: r.edge }));
      if (!s || !t) return;
      if (c.source !== oldEdge.source || c.sourceHandle !== oldEdge.sourceHandle) reconnectWire(graph, r.edge, { node: c.source, side: 'output', index: s.index });
      else if (c.target !== oldEdge.target || c.targetHandle !== oldEdge.targetHandle) reconnectWire(graph, r.edge, { node: c.target, side: 'input', index: t.index });
    },
    [graph, ui, announceNewPort],
  );

  const onReconnectEnd = useCallback(
    (_e: unknown, edge: HlgFlowEdge, _type: unknown, state: FinalConnectionState) => {
      const r = reconnecting.current;
      reconnecting.current = null;
      if (!r || r.done) return;
      // dropped on empty canvas → the wire is deleted; dropped on a port that does not fit → kept
      if (!state.toHandle) deleteEdges(graph, [edge.id]);
    },
    [graph],
  );

  /** Safety net: xyflow reports the drop as a `dragging: false` frame first, then calls this. */
  const onDragStop = useCallback(() => {
    dragGesture.current = null;
  }, []);

  const onMoveEnd = useCallback((_e: unknown, vp: Viewport) => viewports.set(graph, vp), [graph]);

  const onInit = useCallback(() => {
    const saved = viewports.get(graph);
    if (saved) void rf.setViewport(saved);
    setReady(true);
  }, [graph, rf]);

  // ---- first open: fit, but never below a readable zoom (layout.firstViewport) ------------------
  // Until then the viewport is transparent, so a graph never flashes at the default 1:1 view.
  const [framing, setFraming] = useState(() => !viewports.get(graph) && (docOf(graph)?.nodes.length ?? 0) > 0);
  const nodesInitialized = useNodesInitialized();
  const frameFirstView = useCallback(() => {
    const root = rootRef.current;
    const current = docOf(graph);
    const bounds = current ? boundsOf(nodeRects(current, measured.current)) : null;
    if (!root || !bounds) return;
    const { width, height } = root.getBoundingClientRect();
    const share = (1 - 1 / 1.2) / 2; // xyflow's padding 0.2, per side
    const pad = { top: height * share, left: width * share, right: width * share, bottom: minimapShown() ? MINIMAP_RESERVE_PX : height * share };
    void rf.setViewport(firstViewport(bounds, { width, height }, pad));
  }, [graph, rf, minimapShown]);
  useEffect(() => {
    if (!framing || !ready) return;
    if (nodesInitialized) {
      frameFirstView();
      setFraming(false);
      return;
    }
    // very large graphs render only what is visible (never all measured): frame with default sizes
    const t = setTimeout(() => {
      frameFirstView();
      setFraming(false);
    }, 400);
    return () => clearTimeout(t);
  }, [framing, ready, nodesInitialized, frameFirstView]);

  // ---- creating nodes -----------------------------------------------------------
  const createAt = useCallback(
    (type: string, at: Position, opts: { wire?: PortRef | null; subgraph?: string } = {}) =>
      addNodeOfType(graph, type, {
        position: snapIfNeeded(placeNewNode(at, opts.wire)),
        ...(opts.wire ? { wire: opts.wire } : {}),
        ...(opts.subgraph ? { subgraph: opts.subgraph } : {}),
      }),
    [graph, snapIfNeeded],
  );

  const onQuickAddPick = useCallback(
    (pick: QuickAddPick) => {
      const q = quickAdd;
      setQuickAdd(null);
      if (!q) return;
      createAt(pick.type, q.at, { wire: q.request.wire, ...(pick.subgraph ? { subgraph: pick.subgraph } : {}) });
      requestAnimationFrame(focusCanvas);
    },
    [quickAdd, createAt, focusCanvas],
  );

  /** A free spot near the center of the visible canvas. */
  const freeSpotNearCenter = useCallback((): Position => {
    const current = docOf(graph);
    const c = toFlow(centerClient());
    const desired = { x: c.x - DEFAULT_NODE_SIZE.width / 2, y: c.y - DEFAULT_NODE_SIZE.height / 2 };
    if (!current) return snapIfNeeded(desired);
    // keep the new node in view and clear of the minimap / zoom controls (a small laptop canvas)
    const flowRect = (r: DOMRect, inset = 0): Rect => {
      const a = toFlow({ x: r.left + inset, y: r.top + inset });
      const b = toFlow({ x: r.right - inset, y: r.bottom - inset });
      return { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y };
    };
    const root = rootRef.current;
    const view = root ? flowRect(root.getBoundingClientRect(), 12) : null;
    const overlays = root ? [...root.querySelectorAll('.react-flow__minimap, .react-flow__controls')].map((el) => flowRect(el.getBoundingClientRect())) : [];
    return snapIfNeeded(findFreePositionInView([...nodeRects(current, measured.current), ...overlays], desired, view, PLACEMENT_SIZE));
  }, [graph, toFlow, centerClient, snapIfNeeded]);

  /** Pan the least needed so node `id` is fully visible on the canvas, above `limit` (client y) when given (no zoom change). */
  const showNode = useCallback(
    (id: string, limit = Infinity) => {
      const root = rootRef.current;
      const n = docOf(graph)?.nodes.find((x) => x.id === id);
      if (!root || !n) return;
      const vp = rf.getViewport();
      const el = root.querySelector(`.react-flow__node[data-id="${attrValue(id)}"]`);
      const size = measured.current.get(id) ?? DEFAULT_NODE_SIZE;
      const at = rf.flowToScreenPosition(n.position ?? { x: 0, y: 0 });
      const box = el?.getBoundingClientRect() ?? { left: at.x, top: at.y, width: size.width * vp.zoom, height: size.height * vp.zoom };
      const r = root.getBoundingClientRect();
      const inset = 12;
      // the minimap and the zoom controls sit in the bottom corners: keep the node above them
      const overlayTop = Math.min(r.bottom, limit, ...[...root.querySelectorAll('.react-flow__minimap, .react-flow__controls')].map((o) => o.getBoundingClientRect().top));
      const { dx, dy } = shiftIntoView(
        { x: box.left, y: box.top, width: box.width, height: box.height },
        { x: r.left + inset, y: r.top + inset, width: r.width - 2 * inset, height: overlayTop - r.top - 2 * inset },
      );
      if (dx === 0 && dy === 0) return;
      const next = { x: vp.x + dx, y: vp.y + dy, zoom: vp.zoom };
      void rf.setViewport(next, { duration: 200 });
      viewports.set(graph, next);
    },
    [graph, rf],
  );

  const handleAddRequest = useCallback(
    (req: UiEvents['addNode']) => {
      if (req.type === SUBGRAPH_TYPE) {
        const at = req.position ?? freeSpotNearCenter();
        openQuickAdd(req.position ? rf.flowToScreenPosition(req.position) : centerClient(), { at: { x: at.x + 24, y: at.y + 18 }, subgraphOnly: true });
        return;
      }
      const id = addNodeOfType(graph, req.type, { position: req.position ? snapIfNeeded(req.position) : freeSpotNearCenter() });
      // no room in view (a small canvas): pan just enough to show it, once it is measured
      if (id && !req.position) requestAnimationFrame(() => requestAnimationFrame(() => showNode(id)));
    },
    [graph, freeSpotNearCenter, openQuickAdd, rf, centerClient, snapIfNeeded, showNode],
  );

  useEffect(() => {
    if (!ready) return;
    const consume = () => {
      for (const req of takePendingAddNode(graph)) handleAddRequest(req);
    };
    consume();
    return onUiEvent('addNode', (req) => {
      if (req.graph === graph) consume();
    });
  }, [ready, graph, handleAddRequest]);

  // *(by touch)* a sheet covers the lower part: what it is about stays in view above it
  const sheet = useView((s) => s.sheet);
  useEffect(() => {
    if (!touch || (sheet !== 'inspector' && sheet !== 'connect') || useStore.getState().activeGraph !== graph) return;
    const { nodes: ids } = selectionOf(graph);
    if (ids.length === 1) showNode(ids[0], window.innerHeight * (1 - SHEET_SHARE));
  }, [touch, sheet, graph, showNode]);

  // ---- reveal ---------------------------------------------------------------------
  const reveal = useCallback(
    (nodeId: string) => {
      const current = docOf(graph);
      const n = current ? nodeIndex(current).get(nodeId) : undefined;
      if (!n) return;
      const size = measured.current.get(nodeId) ?? DEFAULT_NODE_SIZE;
      const p = n.position ?? { x: 0, y: 0 };
      void rf.setCenter(p.x + size.width / 2, p.y + size.height / 2, { zoom: Math.max(rf.getZoom(), 0.9), duration: 350 });
      select(graph, [nodeId]);
      ui.setState({ pulse: nodeId });
      if (pulseTimer.current) clearTimeout(pulseTimer.current);
      pulseTimer.current = setTimeout(() => ui.setState((s) => (s.pulse === nodeId ? { pulse: null } : s)), 2800);
    },
    [graph, rf, ui],
  );

  useEffect(() => {
    if (!ready) return;
    const pending = takePendingReveal(graph);
    // wait one frame so freshly mounted nodes are measured
    const raf = pending ? requestAnimationFrame(() => reveal(pending)) : 0;
    const off = onUiEvent('revealNode', ({ graph: g, nodeId }) => {
      if (g !== graph) return;
      takePendingReveal(graph);
      reveal(nodeId);
    });
    return () => {
      off();
      cancelAnimationFrame(raf);
    };
  }, [ready, graph, reveal]);

  // ---- changed on disk, and nodes to show (spec §7.3) ----------------------------------
  const rectsOf = useCallback(
    (ids: readonly string[]): Rect[] => {
      const byId = nodeIndex(docOf(graph) ?? { description: '', nodes: [] });
      return ids.flatMap((id) => {
        const n = byId.get(id);
        return n ? [{ x: n.position?.x ?? 0, y: n.position?.y ?? 0, ...(measured.current.get(id) ?? DEFAULT_NODE_SIZE) }] : [];
      });
    },
    [graph],
  );
  const panTo = useCallback(
    (ids: readonly string[], opts?: { whole: boolean }) => {
      const view = rootRef.current?.getBoundingClientRect();
      const next = view && view.width > 0 && view.height > 0 ? viewportShowing(rectsOf(ids), view, rf.getViewport(), opts) : null;
      if (!next) return;
      void rf.setViewport(next, { duration: prefersReducedMotion() ? 0 : 350 });
      viewports.set(graph, next);
    },
    [graph, rf, rectsOf],
  );
  const markChanged = useCallback(
    (ids: readonly string[]) => {
      ui.setState({ glow: new Set(ids) });
      if (glowTimer.current) clearTimeout(glowTimer.current);
      glowTimer.current = setTimeout(() => ui.setState({ glow: NO_NODES }), GLOW_MS);
      // a frame later new nodes are measured
      if (mayFollow()) requestAnimationFrame(() => requestAnimationFrame(() => panTo(ids)));
    },
    [ui, panTo],
  );

  useEffect(() => {
    if (!ready || framing) return;
    let raf = 0;
    const take = () => {
      const pending = takePendingNodes(graph);
      if (!pending) return;
      if (pending.follow) return markChanged(pending.nodeIds);
      const ids = pending.nodeIds.filter((id) => docOf(graph)?.nodes.some((n) => n.id === id));
      select(graph, ids);
      raf = requestAnimationFrame(() => panTo(ids, { whole: true }));
    };
    take();
    const offs = [
      onUiEvent('showNodes', (e) => {
        if (e.graph === graph) take();
      }),
      onUiEvent('graphReloaded', (e) => {
        if (e.graph === graph) markChanged([...e.added, ...e.changed]);
      }),
    ];
    return () => {
      offs.forEach((off) => off());
      cancelAnimationFrame(raf);
    };
  }, [ready, framing, graph, markChanged, panTo]);

  useEffect(
    () => () => {
      if (glowTimer.current) clearTimeout(glowTimer.current);
      if (pulseTimer.current) clearTimeout(pulseTimer.current);
      rightGesture.current?.cleanup();
    },
    [],
  );

  useEffect(() => {
    const released = () => (pressed.current = false);
    window.addEventListener('pointerup', released, true);
    window.addEventListener('pointercancel', released, true);
    return () => {
      window.removeEventListener('pointerup', released, true);
      window.removeEventListener('pointercancel', released, true);
    };
  }, []);

  // ---- clipboard --------------------------------------------------------------------
  const doPaste = useCallback(
    (data: ClipboardData | null) => {
      if (!data) return;
      const info = pointer.current;
      const k = info.pastes++;
      if (info.inside) {
        const at = toFlow(info.client);
        pasteInto(graph, data, snapIfNeeded({ x: at.x + PASTE_STEP * k, y: at.y + PASTE_STEP * k }));
      } else {
        pasteInto(graph, data, null, { x: PASTE_STEP * (k + 1), y: PASTE_STEP * (k + 1) });
      }
    },
    [graph, toFlow, snapIfNeeded],
  );
  /** Pasted files (a screenshot): attach to the one selected node, or a sticky holding it at the pointer. */
  const pasteFiles = useCallback(
    (files: File[]): boolean => {
      const target = filePasteTarget(selectionOf(graph).nodes);
      if (target.kind === 'none') return false;
      if (target.kind === 'attach') {
        setLive(`Attaching ${files.length === 1 ? 'the pasted file' : `${files.length} pasted files`} to ${target.nodeId}`);
        void dropFilesOnNode(graph, target.nodeId, files);
        return true;
      }
      const info = pointer.current;
      const k = info.pastes++;
      const at = placeNewNode(toFlow(info.inside ? info.client : centerClient()), null);
      setLive('Adding the pasted image as a note');
      void dropFilesOnCanvas(graph, files, snapIfNeeded({ x: at.x + PASTE_STEP * k, y: at.y + PASTE_STEP * k }), { asReference: true });
      return true;
    },
    [graph, toFlow, centerClient, snapIfNeeded],
  );
  const clipboard = useCanvasClipboard(graph, rootRef, doPaste, pasteFiles);

  // ---- inline audio: stop it when its attachment (or this editor) goes away ------------------
  useEffect(() => {
    const prefix = JSON.stringify([graph]).slice(0, -1) + ',';
    const mine = (key: string) => key.startsWith(prefix);
    const check = () => {
      const current = docOf(graph);
      // ours and its attachment is gone (or the whole graph is)
      stopAudioWhere((key) => mine(key) && !current?.nodes.some((n) => (n.attachments ?? []).some((a) => audioKey(graph, n.id, a.name) === key)));
    };
    const offStore = useStore.subscribe((st, prev) => {
      if (st.graphs[graph]?.doc !== prev.graphs[graph]?.doc && useAudioPlayback.getState().playing) check();
    });
    return () => {
      offStore();
      stopAudioWhere(mine);
    };
  }, [graph]);

  // ---- context menus ---------------------------------------------------------------
  const openMenuAt = useCallback(
    (target: Element, at: Point) => {
      const root = rootRef.current;
      if (!root || !root.contains(target)) return;
      if (target.closest('.react-flow__panel, .react-flow__controls, .react-flow__minimap')) return;
      let t: MenuTarget | null = null;
      const handle = target.closest<HTMLElement>('.react-flow__handle');
      const port = handle ? portRefFromHandle(handle.dataset.nodeid, handle.dataset.handleid) : null;
      const nodeEl = target.closest<HTMLElement>('.react-flow__node');
      const edgeEl = target.closest<Element>('.react-flow__edge');
      const onSelectionBox = !!target.closest('.react-flow__nodesselection');
      const selected = selectionOf(graph).nodes;
      if (port) t = { kind: 'port', port };
      else if (onSelectionBox && selected.length) t = { kind: 'node', nodeId: selected[0] };
      else if (nodeEl?.dataset.id) {
        const id = nodeEl.dataset.id;
        if (!selected.includes(id)) select(graph, [id]);
        t = { kind: 'node', nodeId: id };
      } else if (edgeEl) {
        const id = edgeEl.getAttribute('data-id');
        if (id) {
          select(graph, [], [id]);
          t = { kind: 'edge', edgeId: id };
        }
      } else if (target.closest('.react-flow__pane') || target === root) t = { kind: 'canvas' };
      if (!t) return;
      setQuickAdd(null);
      pointer.current = { client: at, inside: true, pastes: 0 };
      setMenu({ target: t, anchor: at });
    },
    [graph],
  );

  // ---- bulk rewire -------------------------------------------------------------------
  const bulk = useBulkRewire({
    graph,
    rootRef,
    ui,
    onPortMenu: (port, point) => setMenu({ target: { kind: 'port', port }, anchor: point }),
    onMoved: (n, to) => setLive(`Moved ${n} wire${n === 1 ? '' : 's'} to ${to.node}`),
    onRightUp: () => (lastRightUp.current = Date.now()),
  });

  // ---- pointer (capture on the root) --------------------------------------------------
  /**
   * Right button: a click (no travel) opens a menu on release; a drag pans. xyflow pans drags that start
   * on the empty pane; for drags that start on a node, a wire or the selection box we pan ourselves.
   */
  const trackRightClick = (target: Element, start: Point) => {
    rightGesture.current?.cleanup();
    let travel = 0;
    const panHere = !!target.closest('.react-flow__node, .react-flow__edge, .react-flow__nodesselection');
    let last = start;
    let panned = false;
    const onMove = (ev: PointerEvent) => {
      travel = Math.max(travel, Math.hypot(ev.clientX - start.x, ev.clientY - start.y));
      if (!panHere || travel <= DRAG_THRESHOLD_PX) return;
      ev.preventDefault();
      const vp = rf.getViewport();
      void rf.setViewport({ x: vp.x + ev.clientX - last.x, y: vp.y + ev.clientY - last.y, zoom: vp.zoom });
      last = { x: ev.clientX, y: ev.clientY };
      if (!panned) {
        panned = true;
        rootRef.current?.classList.add('hlg-panning');
      }
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.button !== 2) return;
      onMove(ev);
      g.cleanup();
      lastRightUp.current = Date.now();
      if (panned) viewports.set(graph, rf.getViewport());
      else if (travel <= DRAG_THRESHOLD_PX) openMenuAt(target, { x: ev.clientX, y: ev.clientY });
    };
    const g = {
      target,
      cleanup: () => {
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        rootRef.current?.classList.remove('hlg-panning');
        if (rightGesture.current === g) rightGesture.current = null;
      },
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    rightGesture.current = g;
  };

  /** A right button press outside an open menu: close it; a click (no travel) opens the menu of what is under it. */
  const onMenuBackdropRightDown = (point: Point) => {
    setMenu(null);
    const root = rootRef.current;
    if (!root || typeof document.elementsFromPoint !== 'function') return;
    const target = document.elementsFromPoint(point.x, point.y).find((el) => root.contains(el));
    if (target) trackRightClick(target, point);
  };

  /**
   * Swallow the mousedown of THIS press (xyflow must not see it). The browser sends it in the same task
   * as the pointerdown — or not at all when the pointerdown was prevented (a bulk gesture): so the flag
   * never outlives the task, or it would eat the next, unrelated press (the first click into a port
   * editor opened from the port menu).
   */
  const swallowMouseDown = () => {
    suppressMouseDown.current = true;
    setTimeout(() => (suppressMouseDown.current = false), 0);
  };

  const onPointerDownCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    noteCanvasTouched();
    const finger = e.pointerType === 'touch';
    pressed.current = true;
    byFinger.current = finger;
    if (ui.getState().touch !== finger) ui.setState({ touch: finger });
    const target = e.target;
    const root = rootRef.current;
    if (!root || !(target instanceof Element) || !root.contains(target)) return;
    if (useStore.getState().activeGraph !== graph) useStore.getState().setActiveGraph(graph);
    if (isTextInputTarget(target)) return;
    if (finger) {
      // d3 and xyflow follow the touch events; the gestures below are a mouse's
      if (!root.contains(document.activeElement)) root.focus({ preventScroll: true });
      return;
    }
    const handle = handleUnder(target, { x: e.clientX, y: e.clientY }, root);
    if (handle && startsBulkGesture(e.button, e.shiftKey) && bulk.begin(e, handle)) {
      // ours: keep xyflow from starting a connection (left) or a pan (right)
      e.stopPropagation();
      e.preventDefault();
      swallowMouseDown();
      setMenu(null);
      root.focus({ preventScroll: true });
      return;
    }
    if (handle && e.button === 0 && !target.closest('.react-flow__handle')) {
      // a wire lies over this port (a selected node's wires are raised): the press is the port's —
      // hand xyflow a press on the handle so a new wire starts from it, and keep the wire's own
      // mousedown away. No preventDefault: xyflow follows the drag with the mouse events that come.
      e.stopPropagation();
      handle.dispatchEvent(
        new window.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY, button: 0, buttons: 1, view: window }),
      );
      swallowMouseDown();
      setMenu(null);
      root.focus({ preventScroll: true });
      return;
    }
    if (e.button === 2) trackRightClick(target, { x: e.clientX, y: e.clientY });
    if (e.button === 0) boxBaseline.current = target.classList.contains('react-flow__pane') && e.shiftKey ? selectionOf(graph) : null;
    if (!root.contains(document.activeElement)) root.focus({ preventScroll: true });
  };

  const onMouseDownCapture = (e: MouseEvent<HTMLDivElement>) => {
    if (!suppressMouseDown.current) return;
    suppressMouseDown.current = false;
    e.stopPropagation();
    e.preventDefault();
  };

  const onPointerUpCapture = () => {
    // keep the Shift baseline until xyflow has delivered the last selection changes of the box
    if (boxBaseline.current) setTimeout(() => (boxBaseline.current = null), 0);
  };

  const onContextMenuCapture = (e: MouseEvent<HTMLDivElement>) => {
    if (isTextInputTarget(e.target)) return;
    e.preventDefault();
    if (byFinger.current && e.target instanceof Element) {
      openMenuAt(e.target, { x: e.clientX, y: e.clientY });
      return;
    }
    // Mouse right-clicks are handled on pointerup (to tell a click from a drag). A contextmenu without
    // a recent right button gesture comes from the keyboard (Menu key / Shift+F10).
    if (rightGesture.current || bulk.isActive() || Date.now() - lastRightUp.current < MENU_SUPPRESS_MS) return;
    const root = rootRef.current;
    if (!root) return;
    const sel = selectionOf(graph);
    const nodeEl = sel.nodes.length ? root.querySelector(`.react-flow__node[data-id="${attrValue(sel.nodes[0])}"]`) : null;
    if (nodeEl) {
      const r = nodeEl.getBoundingClientRect();
      openMenuAt(nodeEl, { x: r.left + 24, y: r.top + 24 });
    } else {
      const pane = root.querySelector('.react-flow__pane');
      if (pane) openMenuAt(pane, centerClient());
    }
  };

  /** By touch a node's text is edited in the Inspector: on the canvas the keyboard would cover it. */
  const onDoubleClickCapture = (e: MouseEvent<HTMLDivElement>) => {
    if (!touch || !(e.target instanceof Element) || e.target.closest('.react-flow__handle, button, .hlg-thumb, .hlg-sticky-image')) return;
    const id = e.target.closest<HTMLElement>('.react-flow__node')?.dataset.id;
    if (!id || docOf(graph)?.nodes.find((n) => n.id === id)?.type === SUBGRAPH_TYPE) return;
    e.stopPropagation();
    editByTouch(graph, id);
  };

  // xyflow adds to the selection it knows; a tap means this one
  const onNodeTap = (e: MouseEvent, node: HlgFlowNode) => {
    const handle = e.target instanceof Element ? e.target.closest<HTMLElement>('.react-flow__handle') : null;
    const port = handle ? portRefFromHandle(handle.dataset.nodeid, handle.dataset.handleid) : null;
    if (port) openConnect(graph, ui, node.id, port);
    else select(graph, [node.id]);
  };

  const onDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.target instanceof Element && e.target.classList.contains('react-flow__pane')) openQuickAdd({ x: e.clientX, y: e.clientY });
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.buttons) noteCanvasTouched(); // a long drag
    const p = pointer.current;
    if (p.client.x !== e.clientX || p.client.y !== e.clientY || !p.inside) pointer.current = { client: { x: e.clientX, y: e.clientY }, inside: true, pastes: 0 };
  };

  const onPointerLeave = () => {
    pointer.current = { ...pointer.current, inside: false };
  };

  // ---- drops from the Library / Explorer, and OS files (M3) ------------------------------
  const fileTargetOf = (e: DragEvent<HTMLDivElement>): FileDropTarget | null => {
    const root = rootRef.current;
    return root && e.target instanceof Element ? fileDropTargetAt(e.target, root) : null;
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    const types = Array.from(e.dataTransfer.types ?? []);
    if (types.includes(NODE_TYPE_MIME) || types.includes(GRAPH_MIME)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setDropHint({ kind: 'add' });
      return;
    }
    if (!dragHasFiles(e.dataTransfer)) return;
    // always ours: a file dropped where nothing takes it must not make the browser open it (and leave the app)
    e.preventDefault();
    const target = fileTargetOf(e);
    e.dataTransfer.dropEffect = target ? 'copy' : 'none';
    setDropHint(target ? { kind: 'files', target } : null);
  };

  useEffect(() => {
    if (!dropHint) return;
    // a drag cancelled with Esc or dropped somewhere else may never send us a dragleave
    const off = () => setDropHint(null);
    window.addEventListener('dragend', off);
    window.addEventListener('drop', off);
    return () => {
      window.removeEventListener('dragend', off);
      window.removeEventListener('drop', off);
    };
  }, [dropHint, setDropHint]);

  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    // leaving the canvas (not just moving between its children)
    if (!(e.relatedTarget instanceof Node) || !rootRef.current?.contains(e.relatedTarget)) setDropHint(null);
  };

  /** OS files dropped: on a node → attached to it; on empty canvas → a matching node per file (spec §12). */
  const dropFiles = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const target = fileTargetOf(e);
    const files = filesFromDataTransfer(e.dataTransfer);
    if (!target || files.length === 0) return;
    claimFileDrop(e.nativeEvent); // taken: no app-wide "drop files on a node" hint
    focusCanvas();
    const what = files.length === 1 ? `“${files[0].name || 'file'}”` : `${files.length} files`;
    if (target.kind === 'node') {
      setLive(`Attaching ${what} to ${target.nodeId}`);
      void dropFilesOnNode(graph, target.nodeId, files);
    } else {
      setLive(`Adding ${what}`);
      void dropFilesOnCanvas(graph, files, snapIfNeeded(placeNewNode(toFlow({ x: e.clientX, y: e.clientY }), null)));
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    setDropHint(null);
    const types = Array.from(e.dataTransfer.types ?? []);
    const type = types.includes(NODE_TYPE_MIME) ? e.dataTransfer.getData(NODE_TYPE_MIME).trim() : '';
    const graphName = types.includes(GRAPH_MIME) ? e.dataTransfer.getData(GRAPH_MIME).trim() : '';
    if (!type && !graphName) {
      if (dragHasFiles(e.dataTransfer)) dropFiles(e);
      return;
    }
    e.preventDefault();
    const at = toFlow({ x: e.clientX, y: e.clientY });
    focusCanvas();
    if (graphName) {
      if (graphName === graph) notify('A graph cannot call itself.', 'warning');
      else createAt(SUBGRAPH_TYPE, at, { subgraph: graphName });
    } else if (type === SUBGRAPH_TYPE) {
      openQuickAdd({ x: e.clientX, y: e.clientY }, { at, subgraphOnly: true });
    } else {
      createAt(type, at);
    }
  };

  // ---- keyboard ---------------------------------------------------------------------------
  const focusInspector = (field: 'action' | 'id') => {
    workbench.showPanel('inspector');
    requestAnimationFrame(() => emitUiEvent('focusInspector', { field }));
  };

  const fitView = useCallback(() => void rf.fitView({ padding: fitViewPadding(minimapShown(), 0.15), duration: 250, maxZoom: 1.25 }), [rf, minimapShown]);

  const quickAddAtPointer = useCallback(() => {
    const p = pointer.current;
    openQuickAdd(p.inside ? p.client : centerClient());
  }, [openQuickAdd, centerClient]);

  const tidy = useCallback(() => {
    if (tidyGraph(graph, measured.current)) requestAnimationFrame(() => void rf.fitView({ padding: fitViewPadding(minimapShown(), 0.15), duration: 300, maxZoom: 1.25 }));
  }, [graph, rf, minimapShown]);

  /** Alt+arrows: select the nearest node in that direction and keep it in view. */
  const selectNeighbor = (dx: number, dy: number) => {
    const current = docOf(graph);
    if (!current) return;
    const rects = new Map<string, Rect>();
    for (const n of current.nodes) {
      if (rects.has(n.id)) continue;
      const size = measured.current.get(n.id) ?? DEFAULT_NODE_SIZE;
      rects.set(n.id, { x: n.position?.x ?? 0, y: n.position?.y ?? 0, ...size });
    }
    const sel = selectionOf(graph).nodes;
    const fromId = sel.length ? sel[sel.length - 1] : null;
    const fromRect = fromId ? rects.get(fromId) : undefined;
    const from = fromRect ? { x: fromRect.x + fromRect.width / 2, y: fromRect.y + fromRect.height / 2 } : toFlow(centerClient());
    const next = nearestInDirection(rects, from, dx, dy, fromId ?? undefined) ?? (fromId ? null : ([...rects.keys()][0] ?? null));
    if (!next) return;
    select(graph, [next]);
    const r = rects.get(next)!;
    const { x, y, zoom } = rf.getViewport();
    const box = rootRef.current?.getBoundingClientRect();
    const sx = r.x * zoom + x;
    const sy = r.y * zoom + y;
    if (box && (sx < 0 || sy < 0 || sx + r.width * zoom > box.width || sy + r.height * zoom > box.height)) {
      void rf.setCenter(r.x + r.width / 2, r.y + r.height / 2, { zoom, duration: 200 });
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const root = rootRef.current;
    noteCanvasTouched();
    byFinger.current = false;
    // portaled popups (quick-add, menus) bubble through React but are not inside the root
    if (!root || !(e.target instanceof Node) || !root.contains(e.target) || isTextInputTarget(e.target) || e.nativeEvent.isComposing) return;
    if (e.key === 'Escape' && bulk.cancel()) {
      e.preventDefault();
      return;
    }
    const action = canvasActionForEvent(e.nativeEvent, IS_MAC);
    if (!action) return;
    // Enter / Space on a control inside a node (the paperclip badge, an audio row, "Open graph") press
    // that control — they must not edit the action or open quick add instead
    if ((action.kind === 'editAction' || (action.kind === 'quickAdd' && e.key === ' ')) && e.target !== root && e.target instanceof Element && e.target.closest('button, [role="button"], a[href]')) return;
    if (!keepsBrowserDefault(action)) e.preventDefault();
    const repeatable = action.kind === 'nudge' || action.kind === 'undo' || action.kind === 'redo';
    if (e.repeat && !repeatable) return;
    const sel = selectionOf(graph);
    switch (action.kind) {
      case 'delete':
        deleteSelection(graph);
        break;
      case 'undo':
        useStore.getState().undo(graph);
        break;
      case 'redo':
        useStore.getState().redo(graph);
        break;
      case 'copy':
        clipboard.keyCopy();
        break;
      case 'cut':
        clipboard.keyCut();
        break;
      case 'paste':
        clipboard.keyPaste();
        break;
      case 'duplicate':
        duplicateSelection(graph);
        break;
      case 'selectAll':
        selectAll(graph);
        break;
      case 'quickAdd':
        quickAddAtPointer();
        break;
      case 'rename': {
        // F2 right after a drop on `+` edits the new port; otherwise it renames the node (Inspector)
        const fresh = ui.getState().freshPort;
        const node = fresh ? docOf(graph)?.nodes.find((n) => n.id === fresh.node) : undefined;
        if (fresh && node && (fresh.side === 'input' ? node.inputs : node.outputs)[fresh.index] && sel.nodes.length === 1 && sel.nodes[0] === fresh.node) {
          editPortInline(ui, fresh);
          ui.setState({ freshPort: null });
        } else if (sel.nodes.length === 1) focusInspector('id');
        break;
      }
      case 'editAction':
        if (sel.nodes.length === 1) focusInspector('action');
        break;
      case 'extract':
        void extractSelectionToSubgraph(graph);
        break;
      case 'openSubgraph':
        openSelectedSubgraph(graph);
        break;
      case 'up':
        goUp(graph);
        break;
      case 'fitView':
        fitView();
        break;
      case 'escape':
        if (sel.nodes.length || sel.edges.length) select(graph, []);
        break;
      case 'nudge':
        if (!nudgeSelection(graph, action.dx, action.dy)) {
          // nothing selected: arrows pan the view instead
          const vp = rf.getViewport();
          void rf.setViewport({ ...vp, x: vp.x - action.dx * 4, y: vp.y - action.dy * 4 }, { duration: 90 });
        }
        break;
      case 'neighbor':
        selectNeighbor(action.dx, action.dy);
        break;
    }
  };

  // ---- imperative handle (toolbar, commands) ------------------------------------------------
  useImperativeHandle(
    ref,
    () => ({
      fitView,
      quickAdd: quickAddAtPointer,
      tidy,
      focus: focusCanvas,
      copy: clipboard.copyViaApi,
      paste: () => void clipboard.pasteViaApi(),
    }),
    [fitView, quickAddAtPointer, tidy, focusCanvas, clipboard],
  );

  const menuActions = useMemo<MenuActions>(
    () => ({
      addNode: () => openQuickAdd(menu ? menu.anchor : centerClient()),
      paste: () => void clipboard.pasteViaApi(),
      selectAll: () => selectAll(graph),
      fitView,
      tidy,
      openTarget: (id) => openNodeTarget(graph, id),
      editAction: (id) => (touch ? editByTouch(graph, id) : ui.setState({ editing: id })),
      renameNode: (id) => void promptRenameNode(graph, id),
      duplicate: () => duplicateSelection(graph),
      copy: clipboard.copyViaApi,
      deleteSelection: () => deleteSelection(graph),
      disconnectNode: (id) => disconnectNode(graph, id),
      extract: () => void extractSelectionToSubgraph(graph),
      askAgent: (id) => void askAgentAboutNode(graph, id),
      deleteEdge: (id) => deleteEdges(graph, [id]),
      disconnectPort: (port) => disconnectPortWires(graph, port),
      renamePort: (port) => void promptRenamePort(graph, port),
      removePort: (port) => removePortOf(graph, port),
      // next tick: the closing menu gives the focus back to the canvas first, then the port editor takes it
      addPort: (nodeId, side) => void setTimeout(() => addPort(graph, ui, nodeId, side), 0),
      editPort: (port) => {
        if (!touch) return void setTimeout(() => editPortInline(ui, port), 0);
        select(graph, [port.node]);
        showByTouch('inspector');
      },
      promotePort: (port) => void promotePort(graph, port),
      // the attachment commands act on the single selected node: make it this one
      runAttachmentCommand: (commandId, nodeId) => {
        select(graph, [nodeId]);
        void runCommand(commandId);
      },
      openAttachment: (nodeId, name) => emitUiEvent('openAttachment', { graph, nodeId, name }),
      drawOver: (nodeId, name) => emitUiEvent('openSketch', { graph, nodeId, name }),
    }),
    [graph, menu, openQuickAdd, centerClient, clipboard, fitView, tidy, ui, touch],
  );

  const miniMapColor = useCallback((n: HlgFlowNode) => colorOf(n.id), [colorOf]);
  const dropTarget = dropHint?.kind === 'files' ? dropHint.target : null;
  const dropNodeName = dropTarget?.kind === 'node' ? doc?.nodes.find((n) => n.id === dropTarget.nodeId)?.label?.trim() || undefined : undefined;
  const savedViewport = viewports.get(graph);
  const empty = (doc?.nodes.length ?? 0) === 0;

  return (
    <GraphEditorContext.Provider value={ctx}>
      <Box
        ref={rootRef}
        tabIndex={0}
        role="application"
        aria-label={touch ? `Graph canvas ${graph}` : `Graph canvas ${graph}. Space: add node. Right-click: menu.`}
        aria-roledescription="graph canvas"
        data-testid="graph-canvas"
        sx={[{ position: 'relative', flex: 1, minHeight: 0, width: '100%', outline: 'none', '&:focus-visible': { boxShadow: (t) => `inset 0 0 0 1px ${t.palette.primary.main}` } }, styles]}
        onKeyDown={onKeyDown}
        onPointerDownCapture={onPointerDownCapture}
        onMouseDownCapture={onMouseDownCapture}
        onPointerUpCapture={onPointerUpCapture}
        onWheelCapture={noteCanvasTouched}
        onContextMenuCapture={onContextMenuCapture}
        onDoubleClick={onDoubleClick}
        onDoubleClickCapture={onDoubleClickCapture}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        data-drop-target={dropHint && (dropHint.kind === 'add' || dropHint.target.kind === 'canvas') ? 'true' : undefined}
        data-file-drop={dropHint?.kind === 'files' ? dropHint.target.kind : undefined}
        data-touch={touch ? 'true' : undefined}
        data-phone={phone ? 'true' : undefined}
        data-framing={framing ? 'true' : undefined}
      >
        <ReactFlow<HlgFlowNode, HlgFlowEdge>
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onConnectStart={onConnectStart}
          onConnectEnd={onConnectEnd}
          onReconnect={onReconnect}
          onReconnectStart={onReconnectStart}
          onReconnectEnd={onReconnectEnd}
          isValidConnection={isValidConnection}
          onInit={onInit}
          onMoveEnd={onMoveEnd}
          onNodeDragStop={onDragStop}
          onSelectionDragStop={onDragStop}
          connectionMode={ConnectionMode.Strict}
          connectOnClick={false}
          panOnDrag={touch ? [0, 1, 2] : [1, 2]}
          selectionOnDrag={!touch}
          {...(touch
            ? {
                // a finger is never still: a tap must not move the node, nor start a wire
                nodeDragThreshold: 8,
                connectionDragThreshold: 8,
                onNodeClick: onNodeTap,
                onPaneClick: () => select(graph, []),
              }
            : {})}
          edgesReconnectable={!touch}
          selectionKeyCode={null}
          multiSelectionKeyCode={['Shift', 'Meta', 'Control']}
          panActivationKeyCode={null}
          deleteKeyCode={null}
          zoomOnDoubleClick={false}
          nodesFocusable={false}
          edgesFocusable={false}
          disableKeyboardA11y
          snapToGrid={snap}
          snapGrid={[GRID, GRID]}
          minZoom={0.1}
          maxZoom={2.5}
          reconnectRadius={16}
          connectionRadius={touch ? 44 : 24}
          // raised, the wide wires of touch would lie over the nodes
          elevateEdgesOnSelect={!touch}
          onlyRenderVisibleElements={nodes.length > 150}
          colorMode={theme.palette.mode}
          proOptions={{ hideAttribution: true }}
          {...(savedViewport ? { defaultViewport: savedViewport } : {})}
        >
          <Background variant={BackgroundVariant.Dots} gap={GRID} size={1.2} color={theme.palette.mode === 'dark' ? '#3a3a3a' : '#cfcfcf'} />
          <Controls position="bottom-left" showInteractive={false} showFitView={!touch} fitViewOptions={{ padding: fitViewPadding(minimap && !empty, 0.15), duration: 250, maxZoom: 1.25 }} aria-label="Zoom controls" />
          {minimap && !empty && (
            <MiniMap<HlgFlowNode>
              position="bottom-right"
              pannable
              zoomable
              nodeColor={miniMapColor}
              nodeStrokeWidth={0}
              nodeBorderRadius={4}
              ariaLabel="Mini map"
              style={{ width: 180, height: 120 }}
            />
          )}
        </ReactFlow>
        {bulk.ghost && <GhostWires peers={bulk.ghost.peers} pointer={bulk.ghost.pointer} side={bulk.ghost.side} valid={bulk.ghost.valid} />}
        {quickAdd?.pending && <GhostWires peers={[quickAdd.pending.from]} pointer={quickAdd.pending.to} side={quickAdd.pending.side} valid={false} />}
        {dropHint?.kind === 'add' && (
          <Box className="hlg-drop-hint" aria-hidden>
            Drop to add it here
          </Box>
        )}
        {dropHint?.kind === 'files' && dropHint.target.kind === 'canvas' && (
          <Box className="hlg-drop-hint hlg-drop-hint--files" aria-hidden data-testid="file-drop-hint">
            {fileDropLabel(dropHint.target)}
          </Box>
        )}
        {dropHint?.kind === 'files' && dropHint.target.kind === 'node' && (
          <Box className="hlg-drop-hint hlg-drop-hint--attach" aria-hidden data-testid="file-drop-hint">
            <span>{fileDropLabel(dropHint.target, dropNodeName)}</span>
          </Box>
        )}
        <Box role="status" aria-live="polite" data-testid="canvas-announcer" sx={visuallyHidden}>
          {live}
        </Box>
        {empty && (
          <Box
            aria-hidden
            sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', pointerEvents: 'none', color: 'text.secondary', fontSize: 13, textAlign: 'center', lineHeight: 1.8 }}
          >
            <div>
              <Box sx={{ fontSize: 15, fontWeight: 600, mb: 0.5 }}>An empty graph</Box>
              {touch ? (
                <>
                  Tap <b>Add</b> to choose a node
                </>
              ) : (
                <>
                  Double-click or press <b>Space</b> to add a node · drag one from the Library
                </>
              )}
            </div>
          </Box>
        )}
      </Box>
      {touchBar && (
        <TouchBar
          graph={graph}
          onAdd={() => showByTouch('library')}
          onFit={fitView}
          onEdit={() => showByTouch('inspector')}
          onConnect={(id) => openConnect(graph, ui, id)}
          onMore={(nodeId, anchor) => setMenu({ target: { kind: 'node', nodeId }, anchor })}
        />
      )}
      <GraphSheets graph={graph} ui={ui} />
      <QuickAdd graph={graph} request={quickAdd?.request ?? null} onPick={onQuickAddPick} onClose={() => setQuickAdd(null)} />
      <CanvasContextMenu graph={graph} request={menu} actions={menuActions} onClose={() => setMenu(null)} onBackdropRightDown={onMenuBackdropRightDown} />
    </GraphEditorContext.Provider>
  );
});
