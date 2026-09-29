# Graph editor (`src/ui/editors/graph`)

The `graph:<name>` editor tab (spec §7.3): an @xyflow/react canvas **controlled from the store**, with
the toolbar, quick-add, context menus, bulk rewire, clipboard, YAML source view and the canvas keyboard.

```
GraphEditor ─ loading / not-found (Close) states, conflict banner, focus on tab activation
 ├ GraphToolbar        name + dirty dot, Undo/Redo, Add node, Fit, Tidy up, Snap, MiniMap, Source, problems, Compile this graph
 ├ GraphCanvas         ReactFlow + everything xyflow does not do (see the mouse map in its header)
 │  ├ nodes/*          VgNode (+ output / subgraph / freeform looks), CommentNode, IoNode (graph-input/-output pills)
 │  ├ edges/VgEdge     bezier colored like the source node
 │  ├ QuickAdd         fuzzy node-type picker (+ graph picker for subgraph nodes)
 │  ├ ContextMenu      canvas / node / wire / port menus
 │  ├ GhostWires       bulk-rewire overlay (useBulkRewire)
 │  └ useCanvasClipboard
 └ SourceView          CodeMirror YAML, applied on Ctrl/Cmd+Enter, blur, or right before a Save / Compile
```

## Module map

| file | what |
|---|---|
| `convert.ts` | GraphDoc → xyflow nodes/edges with per-id caches (a drag frame rebuilds only moved nodes, and a rebuilt node keeps its `data` object so the memoized node components skip it); `nodeIndex`, `edgesOf`, `connectedHandlesKey` (memoized per doc) |
| `handles.ts` | handle ids `in:<i>` / `out:<i>` ↔ PortRef, the `+` handles `in:+` / `out:+` (`plusHandleId`, `plusRefFromHandle`, `plusDrop`); `handleUnder` — the port a press is meant for, also when a raised wire lies over it |
| `actions.ts` | every edit (add, delete, paste, nudge, wire, bulk move, rename, extract…) as shared ops through `store.updateGraph`, one undo step each; `EditGesture` / `newGesture` make a whole drag or resize ONE step however long it pauses |
| `bulkRewire.ts` | pure state machine of the Shift/right-drag gesture (press → pending → dragging → drop / cancel / port menu) |
| `useBulkRewire.ts` | pointer plumbing for it: captures the press before xyflow, finds targets with `elementsFromPoint`, swallows the `click` after a left-button gesture (xyflow would take it as Shift+click = add the node to the selection); `portCenter` (handle center in canvas px, also used for the pending wire of quick-add) |
| `clipboard.ts` / `useCanvasClipboard.ts` | ClipboardData ↔ YAML text; copy/cut/paste ClipboardEvents + in-memory fallback |
| `keymap.ts` | canvas keys → actions (registry `parseKeybinding` / `matchKeybinding`, layout-safe) |
| `nodes/PortEditor.tsx` | inline name + description card of a port (custom ports, spec §7.3) |
| `layout.ts` | `firstViewport` (first open: fit, never below `READABLE_ZOOM`, else the graph's beginning), Tidy up (layered by depth, sinks last), free spot finders (`findFreePositionInView`: nearest free spot fully in view), `shiftIntoView`, `fitViewPadding` (fit view keeps clear of the minimap), neighbor finder (Alt+arrows) |
| `quickAddModel.ts` | items, fuzzy ranking (name › category › description words), wire compatibility |
| `problems.ts` | per-node / per-graph diagnostics with stable arrays (badges re-render only on change) |
| `colors.ts` | node color = the shared `nodeTypeColor` (components/NodeTypeIcon.tsx, same as Library / Inspector) + canvas fallbacks (special types without a file, grey for unknown types), text color on it, `withAlpha` |
| `selectionRemap.ts` | keeps `store.selection` on existing ids when the doc changes under it (undo / redo of a rename, agent edits, undoing an add) |
| `commands.ts` | the "Graph" commands for the palette (canvas-scoped keys), registered while an editor is mounted |
| `prefs.ts` | MiniMap / snap preferences (`vibegraph.graph.minimap`, `vibegraph.graph.snap`) |
| `editorContext.ts` | per-editor UI store (inline editing, reveal pulse, picked-up port) + context for nodes |
| `nodes/hooks.ts` | store selectors of node components; `useGraphNode` ignores position-only changes, so dragging (even 200 selected nodes) never re-renders node bodies |
| `graphStyles.ts` | one stylesheet (`.vg-*` classes, xyflow overrides, CSS variables) applied on the canvas root; `graphStyles.test.ts` guards it (idle `+` handles are dimmed through colours, never `opacity` — two per node, a layer each) |

## Contracts with the rest of the UI

* **Selection** is `store.selection` (`graph`, `nodes`, `edges`); xyflow's select changes are mapped into it.
* **Events**: consumes `addNode` (`takePendingAddNode` on ready + on each event; default position = the free
  spot nearest the viewport center that is fully in view and clear of the minimap / zoom controls — when none
  is, the view pans just enough to show the node; the new node is selected) and `revealNode` (`takePendingReveal`; centers,
  selects, pulses). Emits `focusInspector` (`id` on F2, `action` on Enter) after `workbench.showPanel('inspector')`.
* **Drops**: `application/x-vibegraph-node-type` (a node type, created at the drop point; `subgraph` asks for
  the graph) and `application/x-vibegraph-graph` (a graph name → a `subgraph` node calling it) — both defined
  once in `state/dnd.ts` (the Library and Explorer set them). While such a
  drag is over the canvas it shows a dashed "Drop to add it here" frame (`data-drop-target="true"` on the root).
* **Icons / colors** come from the shared `components/NodeTypeIcon.tsx` (`nodeTypeIcon`, `nodeTypeColor`), so a
  node looks the same on the canvas, in the Library, the Explorer and the Inspector.
* **Hooks others rely on**: the canvas root is `role="application"` + `tabIndex={0}` (the Inspector's Esc returns
  focus there) and nodes keep xyflow's `data-id` (the tutorial spotlights `[data-tour="graph:<name>"] [data-id="<node>"]`).
* **Selection follows renames**: a store subscription remaps selected node / wire ids when the doc changes under
  them (undo / redo of a rename from anywhere), and drops ids of nodes that are gone.
* New graph names (Ctrl+G) are refused when they differ only in letter case from a graph or folder (the server
  answers 409: they collide on macOS / Windows) — `state/newName.ts`, the check every create entry point uses.
* **Ports win over wires**: the wires of a selected node are raised above the other nodes (`elevateEdgesOnSelect`);
  a press on such a wire where it covers another node's port goes to the port (a new wire, or a Shift / right-drag
  bulk rewire). Wire-end anchors (`.react-flow__edgeupdater`) keep re-assigning their wire.
* **Fit view** (F, Ctrl+0, the zoom controls, Tidy, the first open) keeps a 150 px band at the bottom free while the
  minimap is shown, so no node ends up under the minimap (pressing a port there would drag the minimap instead).
* **First open** (no saved view this session): `layout.firstViewport` fits the graph at most 1:1 but never below
  `READABLE_ZOOM` (0.6 — 11–12 px canvas text stays ≈ 7 px). A graph too wide / tall for that shows its
  **beginning** — the left edge (signal flow runs left → right: sources and controls, where editing starts) and
  the top; an axis that fits stays centred. F / the minimap show the rest. The viewport stays transparent
  (`data-framing`) until it is placed, so it never flashes at 1:1.
* **Custom ports** (spec §7.3): every node except comment / graph-input / graph-output has a `+` handle per side
  (`in:+` / `out:+`, `handles.plusHandleId`) in the row after its last port — dimmed until the node is hovered or
  selected, highlighted (`connectionindicator`, bulk classes) while a wire is dragged. It never starts a wire
  (`isConnectableStart={false}`). Click (or the node / port menu "Add input" / "Add output") → `addPortInteractive`:
  a free `in1` / `out1` … port and the inline `nodes/PortEditor` (Enter / blur confirm, Esc on the just-added port
  removes it; confirming amends the add → ONE undo step). A new wire, a re-assigned wire end or a bulk rewire
  dropped on `+` (`handles.plusDrop`, `plusRefFromHandle`) → `dropOnPlus`: generated name + description, wired,
  ONE undo step; the node is selected, the port pulses (`freshPort`) and F2 edits it. The store-level work
  (mirroring a subgraph node's new port as a graph-input / graph-output of the called graph in the same
  multi-document undo step, `store.updateGraphs`) lives in `state/customPorts.ts`, shared with the Inspector.
  Custom ports have a dashed handle ring, an italic name and a description tooltip; double-click the name edits
  it. Their port menu: "Edit name & description…", "Add input/output", "Add to node type defaults" (not for
  built-in special types or unknown types), "Remove port".
* **Ctrl+G is ONE undo step** (`store.extractGraph`): Ctrl+Z in the parent also removes the new child graph
  (kept aside with its edits and history), Ctrl+Shift+Z brings both back.
* **Compile this graph** calls `compileGraph(name)` from `commands/builtin.ts` (the Inspector's button too): the
  same conflict prompt and no-agent warning as F5, for THIS graph; the active graph is left alone. F5 keeps
  compiling the main graph.
* A wire dropped on another node's body wires its first free compatible port ("No free input on …" when there
  is none); dropped on its own node it does nothing, silently (`dropWireOnNode`).
* Canvas-scoped keys are handled by the focused canvas root; the global listener never sees them.
* A mouse click on a canvas tool (Undo, Redo, Fit, Tidy up, Snap, MiniMap) gives the keyboard back to the canvas;
  keyboard activation (Enter / Space on the button) keeps the focus on the toolbar.
* A wire dropped on empty canvas stays drawn (dashed, `data-testid="ghost-wires"`) from its port to the quick-add
  popup until a node is picked or Esc; for a wire pulled out of an input the popup opens leftwards.
* The Source view uses the node type editor's YAML highlight colors (`editors/nodetype/codemirror.ts`
  `highlightStyle`), readable in both themes.

## Gotchas

* xyflow needs `measured` sizes on node objects we rebuild, otherwise it re-measures (flicker): the canvas keeps
  a measured map from `dimensions` changes and `convert.ts` copies it onto nodes.
* Wire ends are grabbed on xyflow's reconnect anchors, just **outside** the port; the handle hit area is
  enlarged towards the node only so the anchors stay reachable.
* A right-DRAG pans wherever it starts: xyflow pans those that start on the empty pane; nodes, wires and the
  selection box are `nopan` for it, so `trackRightClick` pans them itself (`vg-panning` cursor class).
* A right button press on the backdrop of an open context menu closes it; a click (no travel) then opens the
  menu of whatever is under the pointer (VS Code behaviour) — before, the menu stayed and Esc stopped working.
* Undo steps of pointer gestures are per gesture, not per time window: the store's 500 ms coalesce window would
  split a drag whose pointer rests mid-way. The first frame that changes the doc records the step, later frames
  amend it (`history: false`); xyflow's `dragging: false` frame (and `onNodeDragStop`) ends the gesture.
* A right-click opens a menu on **pointerup** when the pointer travelled ≤ 4 px; `contextmenu` events are always
  prevented (Linux fires them on mousedown) and only open a menu when no right-button gesture is in flight
  (keyboard Menu key / Shift+F10).
* Unapplied Source view text is applied by the store's beforeSave flush (`useBeforeSave`), so Ctrl/Cmd+S or F5
  while typing there saves / compiles the edited YAML; text with parse errors is not applied (the problems bar
  says so) and the save writes the last valid version.
* Pasted ids are renumbered by `pasteNodes` (`knob` → `knob1`).

## Tests

```bash
npx vitest run src/ui/editors/graph              # ~360 unit/component tests (jsdom)
npx playwright test e2e/graph-editor.spec.ts e2e/graph-rewire.spec.ts e2e/graph-keyboard.spec.ts \
  e2e/graph-ports.spec.ts e2e/journey.spec.ts --workers=3 --output <private dir>
```

The e2e specs drive a real mouse (`page.mouse` with left / middle / right buttons and Shift) and assert
through `window.__vibegraph.store`. `test-utils.ts` seeds the store for unit tests.
