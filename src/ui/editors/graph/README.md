# Graph editor (`src/ui/editors/graph`)

The `graph:<name>` editor tab (spec §7.3): an @xyflow/react canvas **controlled from the store**, with
the toolbar, quick-add, context menus, bulk rewire, clipboard, YAML source view and the canvas keyboard.

```
GraphEditor ─ loading / not-found (Close) states, conflict banner, focus on tab activation and on re-open from code
 ├ GraphToolbar        Breadcrumb (path of the graph, used in N places) + dirty dot, Undo/Redo, Add node, Fit, Tidy up, Snap, MiniMap, thumbnails, Source, problems, Compile this graph
 ├ GraphCanvas         ReactFlow + everything xyflow does not do (see the mouse map in its header)
 │  ├ nodes/*          HlgNode (+ output / subgraph / freeform looks), CommentNode, IoNode (graph-input/-output pills)
 │  ├ nodes/Attachments  paperclip badge, thumbnail + hover preview, inline audio, sticky image (M3)
 │  ├ edges/HlgEdge    bezier colored like the source node
 │  ├ QuickAdd         fuzzy node-type picker (+ graph picker for subgraph nodes)
 │  ├ ContextMenu      canvas / node / wire / port menus
 │  ├ GhostWires       bulk-rewire overlay (useBulkRewire)
 │  ├ TouchBar         by touch: the actions of the selection, below the canvas
 │  ├ GraphSheets      by touch: Inspector, Library and ConnectSheet as bottom sheets (components/Sheet)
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
| `layout.ts` | `firstViewport` (first open: fit, never below `READABLE_ZOOM`, else the graph's beginning), Tidy up (layered by depth, sinks last: `tidyLayout` of `src/shared/graphLayout.ts`, re-exported), free spot finders (`findFreePositionInView`: nearest free spot fully in view), `shiftIntoView`, `fitViewPadding` (fit view keeps clear of the minimap), neighbor finder (Alt+arrows) |
| `quickAddModel.ts` | items (in a map: what a map holds, spec §3.2), fuzzy ranking (name › category › description words), wire compatibility |
| `problems.ts` | per-node / per-graph diagnostics with stable arrays (badges re-render only on change) |
| `colors.ts` | node color = the shared `nodeTypeColor` (components/NodeTypeIcon.tsx, same as Library / Inspector) + canvas fallbacks (special types without a file, grey for unknown types), `nodeColor` (an idea of a map by its status, `IDEA_COLORS`), text color on it, `withAlpha` |
| `selectionRemap.ts` | keeps `store.selection` on existing ids when the doc changes under it (undo / redo of a rename, agent edits, undoing an add) |
| `touch.ts` | *(by touch, spec §7.3)* `isTouch` / `useTouch`, `useSettled` (a bar must not move the canvas under a press), `showByTouch` (the panel on screen, else a sheet), `openConnect`, `addPort` |
| `connectModel.ts` | *(by touch)* pure: what the Connect sheet offers for a port (`connectTargets`: the ports of the other side), names and wire counts |
| `commands.ts` | the "Graph" commands for the palette (canvas-scoped keys), registered while an editor is mounted |
| `graphPath.ts` / `Breadcrumb.tsx` | *(graphs by default, spec §7.3)* where a graph is among the graphs that call each other: `pathTo` (the way the user came in, `useEntered`, else the shortest from the main graph), `callersOf`, `goUp`; the path and the places menu in the toolbar |
| `prefs.ts` | MiniMap / snap / attachment thumbnail preferences (`halugraph.graph.minimap`, `halugraph.graph.snap`, `halugraph.graph.thumbnails` — default on) |
| `nodes/Attachments.tsx` | *(M3)* `AttachmentBadge` (paperclip + count in the header; tooltip = names + roles; click opens the only one, or a menu), `AttachmentImage` (`thumb` under the action / `sticky` in a comment: lazy, async, size attributes from `store.assets`, hover → larger preview, double-click → viewer, a missing file → a calm placeholder), `AudioRow` (inline play / pause), `NodeAttachments` (the strip under the action) |
| `attachmentsView.ts` | *(M3)* pure: `canvasAttachmentView` (count, first image / sketch, ≤ 2 inline audio rows; memoized per attachments array), `attachmentSummary`, `roleLabel`, `formatDuration`, `assetInfoOf` (`store.assets`), `audioKey`, `fileDropTargetAt` (node / canvas / nothing under a file drag) |
| `attachmentActions.ts` | *(M3)* where files go: `dropFilesOnNode` (attachFiles + select), `dropFilesOnCanvas` (createNodesForFiles + select the new nodes), `filePasteTarget` (1 selected → attach, 0 → sticky, more → node paste), `clipboardImageFiles` (Clipboard API images for the menu Paste), `attachmentCommand` (the `attachments.*` commands of the node menu) |
| `audioPlayback.ts` | *(M3)* the app-wide inline audio player: ONE audio at a time (`toggleAudio(key, url, label)`, `stopAudio`, `stopAudioWhere`, `useAudioPlayback((s) => s.playing === key)`); a file the browser cannot play → a warning toast |
| `test-attachments.ts` | *(M3)* test doubles: `fakeUiAttachments()` for `vi.mock('…/state/attachments')`, `fileTransfer` (a DataTransfer with files), `testFile`, `att` |
| `editorContext.ts` | per-editor UI store (inline editing, reveal pulse, the glow of nodes changed on disk, picked-up port) + context for nodes |
| `nodes/hooks.ts` | store selectors of node components; `useGraphNode` ignores position-only changes, so dragging (even 200 selected nodes) never re-renders node bodies |
| `graphStyles.ts` | one stylesheet (`.hlg-*` classes, xyflow overrides, CSS variables) applied on the canvas root; `graphStyles.test.ts` guards it (idle `+` handles are dimmed through colours, never `opacity` — two per node, a layer each) |

## Contracts with the rest of the UI

* **Selection** is `store.selection` (`graph`, `nodes`, `edges`); xyflow's select changes are mapped into it.
* **Events**: consumes `addNode` (`takePendingAddNode` on ready + on each event; default position = the free
  spot nearest the viewport center that is fully in view and clear of the minimap / zoom controls — when none
  is, the view pans just enough to show the node; the new node is selected) and `revealNode` (`takePendingReveal`; centers,
  selects, pulses). Emits `focusInspector` (`id` on F2, `action` on Enter) after `workbench.showPanel('inspector')`.
* *(graphs by default)* **`graphReloaded`** makes the changed nodes glow for 2 s and, with *Follow the agent*, pans to them when
  none is visible (`viewportShowing` of `layout.ts`); **`showNodes`** (`takePendingNodes`) selects several nodes and brings them
  into view as a whole.
* **Drops**: `application/x-halugraph-node-type` (a node type, created at the drop point; `subgraph` asks for
  the graph) and `application/x-halugraph-graph` (a graph name → a `subgraph` node calling it) — both defined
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
* **By touch** (`data-touch` on the root, `data-phone` in the phone form): xyflow pans only from what is not `nopan`, so unselected
  nodes are not draggable and `convert.ts` replaces the class of edges. The canvas selects on a tap itself. The sheet that is
  open is `useView().sheet`; only the active graph's editor draws it, and closes it when it goes away.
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
* **Attachments (M3, spec §12 Canvas)**:
  * A node with attachments shows a muted paperclip + count in its header (comments: top right; graph-input /
    output pills: next to the problems badge). Its tooltip lists names and roles; a click emits `openAttachment`
    for the only one, or opens a small menu to pick one.
  * The first image or sketch shows as a thumbnail under the action while **Show attachment thumbnails** is on
    (toolbar, palette `graph.toggleThumbnails`, remembered per browser). The `<img>` is `loading="lazy"`,
    `decoding="async"`, carries the asset's size from `store.assets` (≤ 320 px wide) so loading never resizes the
    node, and never widens the node (`.hlg-thumb`: `width: 0; min-width: 100%`). Hover → a larger preview (name,
    role, pixel size, description); double-click → the viewer (`openAttachment`); a missing file → "<name> is
    missing".
  * Audio attachments get inline play rows (at most 2, then "+N more audio"); one audio plays at a time across
    the app (`audioPlayback.ts`); the audio stops when its attachment goes away or its editor closes.
  * A **comment** with an image / sketch is "a sticky with a screenshot": the image fills the note (fitted, the
    note stays resizable), the text is its caption. Shown whatever the thumbnails toggle says.
  * **OS files dragged over the canvas**: over a node it gets a dashed outline and a pill says "Drop to attach to
    <label>"; over empty canvas the dashed frame says "Drop to add a node for each file" (`data-drop-target`,
    plus `data-file-drop="node" | "canvas"` on the root). A drop on a node → `attachFiles` (one undo step) and the
    node is selected; on empty canvas → `createNodesForFiles` at the drop point (snapped when snapping is on) and
    the new nodes are selected. Every file drag is `preventDefault`ed on the canvas, also over the minimap /
    controls (`dropEffect: none` there), so the browser never opens a dropped file and leaves the app.
  * **Ctrl+V** (and the menu's Paste): halugraph nodes on the clipboard paste as nodes, as before. Otherwise
    pasted files / images: exactly one node selected → attached to it; nothing selected → a `comment` holding it
    as a reference at the pointer (`asReference`), offset on repeats; several selected → a hint what to select
    (never the in-memory clipboard: files on the system clipboard mean it was overwritten after the last copy in
    halugraph, so its nodes are stale). Pasted files are named like the Inspector names them (`namePastedFile`
    from `attachments/model.ts`: Chrome's "image.png" → "screenshot.png"). The menu's Paste reads images with
    `navigator.clipboard.read()`.
  * **Missing audio file** (the asset list is known and lacks it): no play button — a dashed `missing` row
    (`data-missing`) whose click opens the viewer (Replace file…), consistent with the Inspector.
  * **Node menu › Draw over “<picture>”…** (one picture) or a *Draw over a picture* submenu: pictures that are
    not sketches and not missing → `openSketch` with the picture's name (`MenuActions.drawOver`).
  * **Durations** come from `attachments/duration.ts` ("0.8 s", "0:05", "1:02:03"), the same text as the Inspector
    and the viewer.
  * **Keyboard**: Enter / Space on a focused control inside a node (paperclip badge, audio row, "Open graph")
    press that control; the canvas's Enter (edit action) and Space (quick add) do not run there. The canvas's Tab
    is quick add, so the keyboard way to an attachment is the node menu (Menu / Shift+F10 → Open attachment).
  * The **node menu** has Attach file… / Sketch… / Record audio… / Take photo… (the `attachments.*` commands of
    `commands/builtin.ts`, run after selecting just this node; hidden while not registered) and "Open “name”" or
    an **Open attachment ▸** submenu (click, Enter or ArrowRight; Esc / ArrowLeft go back).
  * Performance: the node reads its own attachments (via `useGraphNode`), the thumbnails preference and per-key
    primitives (`playing === key`, one asset record); a move re-renders no node body, starting audio re-renders
    only the playing node (`nodes/Attachments.test.tsx`).

## Gotchas

* xyflow needs `measured` sizes on node objects we rebuild, otherwise it re-measures (flicker): the canvas keeps
  a measured map from `dimensions` changes and `convert.ts` copies it onto nodes.
* Wire ends are grabbed on xyflow's reconnect anchors, just **outside** the port; the handle hit area is
  enlarged towards the node only so the anchors stay reachable.
* A right-DRAG pans wherever it starts: xyflow pans those that start on the empty pane; nodes, wires and the
  selection box are `nopan` for it, so `trackRightClick` pans them itself (`hlg-panning` cursor class).
* A right button press on the backdrop of an open context menu closes it; a click (no travel) then opens the
  menu of whatever is under the pointer (VS Code behaviour) — before, the menu stayed and Esc stopped working.
* Undo steps of pointer gestures are per gesture, not per time window: the store's 500 ms coalesce window would
  split a drag whose pointer rests mid-way. The first frame that changes the doc records the step, later frames
  amend it (`history: false`); xyflow's `dragging: false` frame (and `onNodeDragStop`) ends the gesture.
* A right-click opens a menu on **pointerup** when the pointer travelled ≤ 4 px; `contextmenu` events are always
  prevented (Linux fires them on mousedown, Windows on mouseup) and only open a menu when no right-button gesture
  is in flight or just ended (keyboard Menu key / Shift+F10). A right-drag cancelled with Esc still ends at the
  button's release (`useBulkRewire.cancel` waits for it).
* Unapplied Source view text is applied by the store's beforeSave flush (`useBeforeSave`), so Ctrl/Cmd+S or F5
  while typing there saves / compiles the edited YAML; text with parse errors is not applied (the problems bar
  says so) and the save writes the last valid version. The text lives in `sourceDrafts.ts`, not in the component, so it
  outlives the view; applying it goes through `applyDraft`, which merges what changed in the graph since the typing began.
  Its base is the text the editor showed before the first keystroke, not the graph's: CodeMirror takes a new text only
  after a pause in typing.
* Pasted ids are renumbered by `pasteNodes` (`knob` → `knob1`).

## Tests

```bash
npx vitest run src/ui/editors/graph              # ~530 unit/component tests (jsdom)
npx playwright test e2e/graph-editor.spec.ts e2e/graph-rewire.spec.ts e2e/graph-keyboard.spec.ts \
  e2e/graph-ports.spec.ts e2e/graph-attachments.spec.ts e2e/graph-touch.spec.ts e2e/journey.spec.ts --workers=3 --output <private dir>
```

The e2e specs drive a real mouse (`page.mouse` with left / middle / right buttons and Shift) and assert
through `window.__halugraph.store`; `graph-touch.spec.ts` drives fingers over CDP. `test-utils.ts` seeds the store for unit tests.

Attachment tests replace the upload module at its boundary:
`vi.mock('../../state/attachments', async () => (await import('./test-attachments')).fakeUiAttachments())` and read
the calls from `uiAttachmentsMock()`. jsdom has no DataTransfer / ClipboardEvent: `fileTransfer(files)` builds one;
double-click draggable node parts with `fireEvent` (user-event's mousedown has no `view`, which d3-drag needs).
`e2e/graph-attachments.spec.ts` drops real `File`s with synthetic DragEvents (Playwright cannot start OS drags)
and pastes with a real Ctrl+V after `navigator.clipboard.write` of a PNG.

## Review log

* **M5 Windows e2e pass (key `win-e2e`).** `graph-rewire.spec.ts` › "a bulk drag … cancelled with Esc changes
  nothing" failed once on real Windows: the canvas menu opened at the canvas centre. Windows fires `contextmenu`
  on the RELEASE of the right button (Linux on the press, while the gesture is still active); after Esc had ended
  the bulk gesture nothing claimed that release, so the canvas took the contextmenu for the keyboard's Menu key.
  It passed before only because the test's earlier drags had set `lastRightUp` less than 700 ms before — a slow
  run crossed it. Real use: Esc during a right-drag from a port, then release → an unexpected menu. Fix:
  `useBulkRewire.cancel()` keeps waiting for that button's release and reports it as the gesture's `onRightUp`
  (once; a cancelled pointer or a lost focus ends the wait). Test first (`useBulkRewire.test.tsx` › "Esc during
  a right-drag…", red before; mutation-checked).
* **M3 adversarial review (canvas attachments).** Checked in the real app, dark + light, zoomed in / out: badges,
  thumbnails, hover preview, badge menu, inline audio, stickies with images (resize), missing files, file drag
  highlights, node menu + submenu, viewer from the node menu (AttachmentsHost is mounted). 200 nodes with
  thumbnails vs 200 without (4× CPU throttle, CDP metrics, dragging one node / the whole selection): no measurable
  difference in script / style / layout time. Found and fixed (each with a failing test first, mutation-checked):
  * a pasted screenshot was named "image.png" on the canvas but "screenshot.png" in the Inspector →
    `namePastedFile` in `useCanvasClipboard` (unit + e2e);
  * Enter / Space on a focused badge or audio row ran the canvas's edit-action / quick-add and swallowed the
    press → the canvas leaves them to the control (`GraphCanvas.attachments.test.tsx` › keyboard, e2e inline audio);
  * a screenshot pasted with several nodes selected pasted nodes copied BEFORE the screenshot (stale in-memory
    clipboard) → a hint instead, for Ctrl+V and the menu's Paste (unit + e2e);
  * long names wrapped the badge tooltip rows out of line → one line with an ellipsis.

### Focus when a graph is opened from code (M3 finish)

`workbench.openGraph` on the graph that is ALREADY active re-renders its dockview panel: the focus fell to
`<body>` without an activation event, so canvas keys (Ctrl+Z) did nothing until a click (quick open, reveal,
Problems). The workbench now notifies `onEditorOpened(panelId, fn)` on every open; `GraphEditor` focuses the
canvas on open, activation and re-open — never from a dialog / menu / picker or a text field elsewhere
(`mayTakeFocus(within, { keepTextFields: true })` from `editors/nodetype/useFocusOnActivate.ts`, which also
listens to `onEditorOpened`). Tests: `GraphEditor.focus.test.tsx` (real Workbench), e2e
`attachments-finish.spec.ts` › opening the graph that is already open.
