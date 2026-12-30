# AGENTS.md — working on the web UI (`src/ui`)

Read the repo-level [`../../AGENTS.md`](../../AGENTS.md) and `docs/spec.md` §7 first, then
[`README.md`](README.md) (module map, store, data flow). This file is the contract for everyone
changing the UI: what to build on, the hooks others rely on, and the rules learned in M2 to M5.

## Contracts you build on (don't re-invent them)

| need | use |
|---|---|
| project data, edits, save, compile, dialog answers | `useStore` from `state/store.ts` (spec §7.2; extra actions in README › The store) |
| graph edits | `useStore.getState().updateGraph(name, fn, { coalesce?, history? })` with the pure ops from `src/shared` (`import { connect, moveNodes, … } from '../../shared'`) |
| typing | pass a `coalesce` key (`action:<nodeId>`, `label:<nodeId>`, `freeform:<field>:<nodeId>`, `graph:description`) so one typing burst is ONE undo step; never mutate docs |
| drag-like gestures | one undo step per **gesture**, never per time window: the first frame that changes the doc records, later frames amend with `history: false` (`editors/graph/actions.ts` `newGesture` / `EditGesture`) |
| several graphs in ONE undo step | `store.updateGraphs(edits, { amend? })` — undo / redo in any of them applies to all |
| Ctrl+G (extract) | `store.extractGraph(parent, next, child, childDoc)` — one step of the parent that also removes / restores the child |
| custom ports (add, edit, cancel, promote, subgraph mirror) | `state/customPorts.ts` (`addCustomPort`, `editCustomPort`, `cancelNewPort`, `portNameProblem`, `promotePortToType`, `promoteProblem`, `customFlagsKey`) — shared by canvas and Inspector; the pure ops live in `src/shared/customPorts.ts` |
| an editor that buffers text until blur / apply | `useBeforeSave(flush, active)` from `state/useBeforeSave.ts` (store `onBeforeSave` / `flushPendingEdits`), so Ctrl+S / F5 while typing saves what is on screen. Used by the graph Source view, Inspector `CommitField`, Welcome `InlineEdit`, node type colour field and the canvas port editor. Name fields that create / rename things (Explorer inline input) are deliberately not flushed |
| write a doc on Save although it equals disk | `store.markForRewrite(kind, name)` (a repaired broken file) |
| a name for a new graph / node type | `newNameProblem(kind, name)` from `state/newName.ts` — case-insensitive, incl. folder prefixes and pending deletes; low level in `state/names.ts`. *(M4)* It also refuses names Windows cannot store (`portableNameProblem`: device names like `con` / `Aux.v2`, a segment ending in `.` — the shared `nonPortableNameProblem` of the server's save); the Explorer's `checkName` does both. The server answers 409 for the same collisions (macOS / Windows); check client-side in every create / rename |
| open editors / panels | `workbench` from `state/workbench.ts` (`openGraph`, `openNodeType`, `openDocs`, `showPanel`, `revealNode`, `revealNodes`, `resetLayout`, `closeEditor`) — calls are queued until the workbench is ready |
| *(chat first)* which arrangement the window has, the simple view's parts | `useView` with `arrangementOf` / `chatOnly` / `graphInView` (`state/view.ts`); change it with `setView` / `setPart` only. The dock follows (`layout/arrange.ts`); while `isArranging()` panels come and go without the user's doing. Something that must work in every view is mounted by `App`, never by `MenuBar` or `StatusBar`: the simple view has neither. Tests: `resetViewForTests()` |
| the bottom panel (height, auto-collapse) | show a bottom panel only through `workbench.showPanel` (or by activating its dockview panel) — that also expands a collapsed bottom area; never resize the bottom group yourself. Its starting height is `defaultBottomHeight(workbenchHeight)` (`layout/placement.ts`); the setting and state are `useBottomPanel` / `setAutoCollapse` / `toggleAutoCollapse` (`layout/autoCollapse.ts`, with the pure rule `autoCollapseStep`); which groups form the bottom area: `findBottomArea(grid)` (`layout/bottomArea.ts`); the controller (`layout/bottomPanel.ts`) is installed by the Workbench, `workbench.showPanel` calls `revealBottomPanel`. A checkable menu item goes into `MENU_CHECKS` (`commands/menus.ts`). The pin (`layout/BottomPanelPin.tsx`, dockview's right header-actions slot) only toggles the same setting and shows on `pinGroupOf(area)` (`useBottomPanel().pinGroup`) |
| center a node on reveal | `takePendingReveal(graph)` on mount **and** inside your `onUiEvent('revealNode', …)` handler (consumes it; requests expire after `REVEAL_TTL_MS`) |
| add a node of type T from anywhere | `addNodeToGraph(type, { graph?, position? })` from `panels/library/addNode.ts`: picks the active graph, else main, else the first; opens it; emits `requestAddNode`; applies the request itself if no editor takes it within 1.5 s (`takePendingAddNode` is atomic — never twice) |
| the canvas takes add requests | `takePendingAddNode(name)` on mount and in the `addNode` handler; no position = the free spot nearest the view centre that is fully in view |
| move focus into the Inspector | `workbench.showPanel('inspector')`, then `emitUiEvent('focusInspector', { field })`. `'action'` puts the caret at the END (switching Preview → Write); `'id'` / `'label'` select all. Requests are held `FOCUS_REQUEST_TTL_MS` (1.5 s), so the event may arrive before the node view mounts |
| a docs tab should show a page again | `workbench.openDocs(page, anchor?)` — an open docs tab gets the `openDocs { panelId, page, anchor? }` event; a new one takes the heading with `takePendingDocsAnchor(page)` |
| keyboard focus of an editor tab | `useFocusOnActivate(panelId, rootRef[, withinRef])` from `editors/nodetype/useFocusOnActivate.ts` — focuses on open and every activation, never from inside the editor or from dialogs / menus (`mayTakeFocus(within, { keepTextFields? })`). Quick open / palette / reveal leave focus to you. *(M3)* Opening the **already active** editor from code re-renders its dockview panel without an activation event: listen to `onEditorOpened(panelId, fn)` from `state/workbench.ts` too (the graph editor and `useFocusOnActivate` do) |
| drag and drop types | `NODE_TYPE_MIME` (`application/x-halugraph-node-type`, a type name), `GRAPH_MIME` (`application/x-halugraph-graph`, a graph name → subgraph node), `explorerMime(kind)` (moves inside the Explorer) from `state/dnd.ts` — never redefine them |
| compile a specific graph from a button | `compileGraph(graph)` from `commands/builtin.ts` — the same conflict prompt and no-agent warning as F5, errors become toasts, never throws. F5 / `run.compile` stays the MAIN graph |
| send a message to the agent | `sendToAgent(text, context?)` from `commands/builtin.ts` — saves unsaved edits first (the conflict prompt too; false = cancelled, nothing sent), then `store.sendAgentMessage`. Never call `sendAgentMessage` from a button: the agent reads the files, and its edits must find clean docs. A dialog that asks for the text: `messageAgentInDialog(dialog, context)` — it opens again with the typed text when it could not be sent |
| the graph of the focused editor, to act on | `liveActiveGraph(s)` from `state/selectors.ts` — `activeGraph` may name a graph whose file was deleted / renamed outside halugraph (its tab stays, "Graph not found"); message context, quick prompts and Compile active graph use `liveActiveGraph` |
| a new graph with an App node | `newAppGraph()` from `commands/builtin.ts` (File menu, Welcome) |
| preview URLs | `previewBaseOf(server)` / `latestPreviewUrl(server)` from `state/selectors.ts` + `compilePreviewUrl(record, base)` from `panels/compiles/model.ts` — never build `/preview/...` by hand. Previews are another origin: the frame is cross-origin (no DOM access; postMessage if ever needed); requests from it to `/api` or `/ws` get 403 |
| show a build in the Preview panel | `showBuildInPreview(buildOrLatest)` from `panels/preview/previewState.ts` (`usePreviewUi`: build, device, reload, on / off `enabled`) — it also turns a Preview that is off on again; off = no frame mounted (`preview-off` placeholder), toggled by `setEnabled` / `toggleEnabled` or the command `run.togglePreview` |
| bring a compile into view | `panels/compiles/focus.ts` (used by the Problems compile chip and the Welcome page) |
| node type icons and colours | `<NodeTypeIcon type def/>`, `nodeTypeIcon`, `nodeTypeColor`, `categoryColor` (palette colour, else a stable hashed hue), `readableTint` from `components/NodeTypeIcon.tsx`; `editors/graph/colors.ts` only adds special / unknown-type fallbacks and `withAlpha` (color-mix). A type looks the same on the canvas, Library, Explorer, Inspector and node type editor |
| colour maths on user / agent colours | `resolveCssColor` / `CSS_NAMED_COLORS` (`components/cssColor.ts`) first. Never pass a node type's `color:` to MUI `alpha` / `darken` / `lighten` / `getContrastRatio` directly — they throw on keywords like `tomato` |
| copy to the clipboard | `CopyButton` / `copyText` from `components/CopyButton.tsx` (`shellQuote` is POSIX-only quoting) |
| how to start the agent | *(M5)* `<AgentLauncher dense?/>` from `launcher/AgentLauncher.tsx` (Claude Code / Codex / *(OpenCode)* OpenCode / Manual; it embeds `<AgentConnectCard embedded/>` as the manual option and shows only that when terminals are off) — the Agent panel, Welcome, the Preview's empty state and tutorial step 10 use it. `<AgentConnectCard root variant/>` (`components/AgentConnectCard.tsx`) stays the copyable manual commands. `<AgentTerminalButton/>` links the running agent terminal. See [`launcher/README.md`](launcher/README.md) |
| *(M5)* start the agent from code | `startAgent(cli)` (`launcher/state.ts`, `Promise<void>`: calls the terminal feature's `launchAgentTerminal` and keeps its explicit result in `useLauncher.pending`), `quickStartAgent({ explain? })` (one click: the remembered choice; shows an agent terminal that is already running instead of starting a second agent; `explain` notifies why it cannot start), `quickStartBlocker(choice, status, terminalsAvailable)` (`launcher/model.ts`, the plain-words reason). Never `POST /api/agents/launch` yourself: the launch phase (`launchPhase`) is shared by every placement |
| *(M6)* how the agent is connected | `shownTransport(agent)` (null while no agent is connected, for an older server and for a value outside the contract), `TRANSPORT_TEXT`, `transportSentence` / `transportExplanation` and `<TransportNote agent/>` from `panels/agent/transport.tsx`; the menu-bar chip's tooltip is `agentChipTip(agent)` (`layout/MenuBar.tsx`), the status bar's `agentItemTooltip(agent, pending)` (`layout/StatusBar.tsx`). Presence texts come from `state/selectors.ts` (`presenceLabel`, `presenceTitle`, `AGENT_CONNECTED`, `NOTHING_HEARD`) and never show `agent.name`: the user sees "agent", not the program (spec §7.1). Never word the transport yourself: every place that shows presence says the same, and the user docs quote it (`panels/docs/mcp.test.ts`) |
| *(M5)* which agent CLIs exist | `useAgentsAvailable(enabled)` / `refreshAgents({ force? })` (`launcher/state.ts`; `force` sends `?refresh=1`, past the server's 10 s cache); install / update commands only from `installCommand(cli, status)` (`launcher/model.ts`) — the user docs quote them (`panels/docs/terminal.test.ts`) |
| *(M5)* open or show a terminal | `emitUiEvent('openTerminal', {})` (a shell), `{ agent }` (launch an agent), `{ id }` (show that session), or `newTerminal({ shell? })` / `launchAgentTerminal(agent)` / `showTerminal(id)` / `toggleTerminal()` / `closeTerminal(id)` / `restartTerminal(id)` / *(chat first)* `detachTerminal(id)` (the tab goes, the session runs on, nothing is asked) / *(terminal button)* `hideTerminals()`, `showHiddenTerminals()` (the user's Hide and Show) from `terminal/terminals.ts`; whether terminals work: `terminalAvailability(server)` (or `terminalsOf(project)` in `launcher/model.ts`). See [`terminal/README.md`](terminal/README.md) |
| *(M5)* terminal REST calls | `api.listTerminals` / `createTerminal` / `deleteTerminal` / `agentsAvailable` / `launchAgent` (`api/client.ts`) — they send the page's token (`x-halugraph-terminal-token`, from `<meta name="halugraph-terminal-token">`) and, on a 403, read `GET /` again for a restarted server's token and retry once (`refreshTerminalToken` option of `createApiClient`; tests inject it or pass `null`) |
| *(M5)* xterm.js | only through `loadXterm()` (`terminal/loadXterm.ts`, the lazy chunk); `terminal/xtermBundle.ts` is the one module that imports `@xterm/*` (`terminal/bundle.test.ts` guards the main bundle) |
| *(M4)* a command for the user's terminal | `useTerminalShell()` (`state/terminalShell.ts`) for the shell, then `cdCommand(shell, root)` / `startAgentCommand(shell, root)` / `andThen` from `src/shared/shellCommands.ts` — never build `cd …` by hand: Windows servers get PowerShell / cmd / Git Bash with their own quoting (`%` in cmd, `’` in PowerShell) |
| *(M4)* an absolute path on the server's disk | `joinNativePath(osFamilyOf(project), root, …parts)` (`\` on Windows) — project-relative paths (`agents/compiles/x`, entity names) stay `/`-separated |
| toasts / prompts | `notify(message, level, { title, actions })` and `await showDialog({ title, markdown, actions, input })` from `state/ui.ts`; *(chat first)* `inChat: true` for news the conversation shows too: no toast while the plain chat is on screen |
| buttons a toast must not cover | spread `toastAvoidProps` from `notifications/toastAvoidDom.ts` on their container (the Compiles row actions do); hard obstacles (the tutorial) go through `useUi.setToastAvoid(rects)` |
| show a postponed dialog again | `useUi.getState().unhideDialog(id)` |
| answered dialogs for the Agent timeline | `ensureDialogTracking()` (`panels/agent/dialogHistory.ts`, started by `bootstrap`); tests call `resetDialogHistoryForTests()` |
| *(tracked prompts)* the stored conversation | `panels/agent/storedConversation.ts`: `useStoredConversation` (entries read from the server), `ensureStoredConversation()` (started by the Agent panel), `chooseStore`, `askToStore` / `askToStop` / `askToDelete` / `askToDeleteAll`, every sentence in `STORAGE_TEXT`; tests call `resetStoredConversationForTests()`. Something stored in the timeline gets `<DeleteStored id/>` with `deleteStoredSx` on its container. A message or answer the user leaves out carries `keep: false` through `sendToAgent(text, context, origin, keep)` / `store.answerDialog(id, action, text, keep)`; a new place to type a message without that choice says when it is stored (`messageAgentInDialog` does) |
| the product's name in a new visible sentence | `say('… halugraph …')` from `brand.ts`, or `BRAND.name` / `BRAND.aiName`; with a user's words in it as a tag, say`“${name}” … halugraph`, which leaves them alone. Never bare (`brandWords.test.ts`), never around a command to type |
| a new colour of the page's own look | a token in `theme.palette.hlg` with a value for halugraph (`theme.ts`) and one made from a brand's colours (`brandTokens.ts`); text on the accent is `primary.contrastText`, on a state colour `hlg.onError` … |
| derived data | `state/selectors.ts` (`allProblems`, `problemCounts`, `isBusy`, `visibleStatuses`, `activeCompiles`, `currentCompile`, `presenceOf`, `presenceLabel`, `splitDialogs`, preview URLs) |
| user actions with shortcuts | `registerCommand({ id, title, category, keys, run, when })` — never add your own global `keydown` listener |
| canvas-only keys | handle them in the focused canvas element with `parseKeybinding` + `matchKeybinding(b, e, IS_MAC)` from `commands/registry.ts` (Cmd/Ctrl and layout safe); the global listener ignores commands with `keyScope: 'canvas'` |
| fuzzy search | `fuzzyFilter(items, query, getText)` / `fuzzyMatch` from `commands/fuzzy.ts` (+ `HighlightedText` from `components/Picker.tsx`); a `Picker` runs `onPick` after it closed, so don't close it yourself |
| markdown | `<Markdown>{text}</Markdown>` from `components/Markdown.tsx` (GFM, safe links, no raw HTML); docs pages use `panels/docs/DocMarkdown.tsx` (anchors, keycaps, copyable code) |
| CodeMirror editors | `cmTheme(theme, { variant: 'prose' \| 'code' })` + `highlightStyle(dark)` from `editors/nodetype/codemirror.ts` (cached: every `EditorView.theme()` mounts new CSS). Keep the `onChange` passed to `@uiw/react-codemirror` stable (a ref wrapper) — a new identity reconfigures the whole editor |
| REST not covered by the store | `api` from `api/client.ts` (typed, throws `ApiRequestError`; *(M7)* its `code` is the server's machine-readable reason, e.g. a `GitErrorCode`) — prefer store actions |
| *(M7)* any URL of the project server | `appBase()` / `appUrl(path)` / `wsOrigin()` / `fallbackPreviewBase()` and `API_PREFIX` / `WS_PATH` / `PREVIEW_PATH` from `api/base.ts` — never a literal `/api…`, `/ws…` or `/preview…` (in the cloud the UI lives under `/<login>/<slug>/`; `api/paths.test.ts` fails on one outside `api/client.ts` and `api/base.ts`). No `<base>` element |
| *(M7)* browser storage | read and write a project or user key only as `localStorage.getItem(scopedKey(KEY))` (`state/storageScope.ts`); a NEW key needs a decision in `STORAGE_KEY_SCOPES` (project / user / browser) and, when not per browser, in spec §13.6 — `state/storageKeys.test.ts` lists every key in `src/ui` |
| *(M7)* cloud mode | `useHosted()` / `currentHosted()` / `hostedOf(project)` (`cloud/hosted.ts`; null locally) for **wording only**; whether the page is hosted for a security decision: `useHostedPage()` (meta OR hosted); links out of the page via `signInHref()` / `dashboardHref({ target? })` (built from the page — never a URL from the server). A new loop that talks to the server (polling, a socket) must stop when the session ends: check `sessionEnded()` before each try and subscribe with `onSessionEnded`; a new socket asks `sessionEndedByClose(code, opened)` after every close (`cloud/session.ts`). A server string in Markdown: `mdInlineCode` (`state/mdText.ts`); a server hint with `` `code` ``: `<InlineCodeText>` (`components/InlineCodeText.tsx`) |
| *(M7)* a URL from the server in an `href`, an iframe `src` or `window.open` | `safeHttpUrl(url)` (`state/safeUrl.ts`; preview URLs already go through it in `previewBaseOf` / `compilePreviewUrl`) — in the cloud the project server is the user's untrusted workspace and the UI runs on the main origin |
| *(M7)* a toast that shows work in progress | `const id = notify(text, 'info', { progress: true })`, then `updateToast(id, { message })` per step and `updateToast(id, { progress: false, level, message, actions })` for the result (`state/ui.ts`) |
| *(M7)* push / pull | `pushFlow()` / `pullFlow()` (`git/flows.ts`, or `runCommand('git.push' \| 'git.pull')`), the state `useGit` (`git/state.ts`: `info`, `error`, `running`), the words in `git/model.ts` — never call `api.gitPush` yourself |
| *(M7)* a command of one mode only | `visible: () => boolean` on the command (`commands/registry.ts`): invisible = out of menus (their dividers collapse, `shownMenuItems`), the palette and the keys |
| *(M3)* attach / upload files | `attachFiles(graph, nodeId, files, opts?)`, `createNodesForFiles(graph, files, position, { asReference? })`, `replaceAttachmentFile(…)`, `uploadAsset(blob, name)`, `assetUrl(file)`, `filesFromDataTransfer`, `dragHasFiles` from `state/attachments.ts` — one gesture = one undo step; `attachFiles` / `createNodesForFiles` notify and never reject, `uploadAsset` / `replaceAttachmentFile` reject; the size limit (`ProjectInfo.maxAttachmentBytes`), cancelling and the big-file warning are built in. Never upload or attach by hand |
| *(M3)* asset facts, pending uploads | `store.assets[file]` (`null` = unknown); `store.beginAssetGesture()` / `isPendingAsset(file)` — wrap any new upload-then-attach flow in a gesture, or the fresh file flashes as `unused-asset` |
| *(M3)* attachment paths and names | `isAssetPath`, `referencedAssets`, `unusedAssets` (NFC / case conservative), `looseAssetKey`, `suggestAttachmentName` (numbering before the extension), `attachmentKind`, `defaultAttachmentRole`, `acceptsMime`, `nodeTypeForMime` from `src/shared` — check `isAssetPath` before handing an attachment's `file` to any request; decide "unused" only with `unusedAssets` |
| *(M3)* show an attachment | `emitUiEvent('openAttachment', { graph, nodeId, name })` (the viewer; name case-insensitive) |
| *(M3)* capture / sketch | `openCapture('audio' \| 'photo', graph, nodeId)` (`attachments/capture/captureState.ts`); `emitUiEvent('openSketch', { graph, nodeId, name? })` — no name = a new sketch, a `*.sketch.png` = edit it, any other picture = **Draw over it…** (a NEW sketch with the picture as background; the picture stays). One pad at a time; `SketchPadHost` is mounted once inside `AttachmentsHost` |
| *(M3)* read / write sketch PNGs | `attachments/sketch/png.ts` (`readPngChunks`, `withITxt`, `readITxt`, `readITxtText`, `SKETCH_KEYWORD`) and `file.ts` (`readSketchFile`, `decodeSketchFile`, `encodeSketchPng`, `sketchFileName`, `isSketchFileName`) — never re-implement the chunk format; never parse a picture that is not `*.sketch.png` as a sketch |
| *(M3)* sound | one sound at a time across the app: inline players go through `toggleAudio(key, url, label)` / `stopAudio()` / `stopAudioWhere(match)` / `useAudioPlayback((s) => s.playing === key)` from `editors/graph/audioPlayback.ts` with `audioKey(graph, node, name)`; a component's own `<audio>` / `<video>` uses `useExclusiveMedia()` (`attachments/exclusiveMedia.ts`) |
| *(M3)* canvas attachment view | `canvasAttachmentView`, `attachmentSummary`, `attachmentDisplayName`, `assetInfoOf`, `fileDropTargetAt` from `editors/graph/attachmentsView.ts`; durations only through `formatDuration` / `formatClock` (`attachments/duration.ts`: "0.8 s", "0:05", "1:02:03") |
| *(M3)* a file drop target | call `claimFileDrop(e.nativeEvent)` (`attachments/fileDropGuard.ts`) in your drop (and dragover) handler — the window-level guard shows *Drop files on a node or on the canvas* for every file drop nobody claimed. `defaultPrevented` does not mean "taken": dockview cancels file drags over its panels |
| *(M3)* a modal editor with its own keys | spread `MODAL_KEYSCOPE_PROPS` (`commands/keybindings.ts`) on the Dialog **root** and on every portaled popup (`slotProps.root`); the global listener then runs nothing inside; `preventDefault` the global keys yourself (the sketch pad's `swallowGlobalKey`) so the browser's F5 / Ctrl+S / Ctrl+P cannot fire. *(M5)* Terminal tabs are modal key scopes too (`terminalKeyAction` in `terminal/keys.ts` decides the few keys the terminal keeps) |

## Hooks others rely on (keep them)

* **`data-tour` roots**: every panel root carries its panel id (`explorer`, `library`, `inspector`,
  `problems`, `agent`, `preview`, `compiles`, `history`, `welcome`); editors carry `graph:<name>`,
  `node:<name>`, `docs:<first page>`; *(M5)* terminal tabs `terminal:<id>` (the placeholder `terminal`);
  plus `menubar`, `save-button`, `compile-button`, `statusbar`
  and `inspector-action` (the Inspector's action editor). `layout/panels.test.tsx` fails if a panel
  loses its root.
* **Graph canvas**: the canvas root inside `[data-tour="graph:<name>"]` is `role="application"` +
  `tabIndex=0` (focus target for Esc from the Inspector); nodes keep xyflow's
  `.react-flow__node[data-id]` (tutorial spotlight); the xyflow pane `.react-flow`; while a drag with
  a node type or graph is over it, `data-drop-target="true"` and a *Drop to add it here* frame.
* **Library rows** carry `data-item="e:<section>:<type>"` (tutorial).
* *(M3)* **Attachments on the canvas**: while OS files are dragged over it the canvas root has
  `data-file-drop="node" | "canvas"` (and `data-drop-target="true"`); nodes carry
  `data-testid="node-attachments"` (paperclip), `"node-thumbnail"`, `"node-audio"` (`data-missing` when
  the file is gone), comments `"sticky-image"`. The Inspector: `attachments-section`, `attachment-row`
  (`data-name`), `attachments-dropzone`, `attachment-input`, `attachment-meta`, `attachment-role`; the
  sketch pad `sketch-stage`.
* **Commands** the tutorial runs: `run.compileActive`, `graph.fitView`, `help.tutorial` (the guide in the chat), `help.tour`; the canvas
  extract command is `graph.extract` (the Inspector runs it). The tutorial registers the hidden
  `help.stopTutorial` (Escape) — components that need Esc themselves are safe while focus is in a text
  field, a `[role=dialog|menu|listbox]` or an editor root.
* **Selection follows renames**: while a graph editor is mounted, `store.selection` follows node
  renames of that graph across undo / redo (`editors/graph/selectionRemap.ts`) and drops vanished ids.
* *(M5)* **Terminal and launcher test ids** (e2e): `terminal-status`, `terminal-state`, `terminal-host`
  (`[data-terminal-id]`), `terminal-unavailable-reason`, the tab class `.hlg-terminal-tab`;
  `agent-launcher` (`data-choice`), option rows `[role=radio][data-choice][data-status]`,
  `launcher-progress` (`data-phase`), `launcher-install`, `launcher-trust`, `launcher-running`,
  `launcher-unavailable`, `agent-terminal-button`, `status-start-agent`, `agent-connect-card`
  (`data-embedded`), `agent-connect-codex`; *(OpenCode)* `agent-connect-opencode`, `launcher-sign-in` (a ready
  CLI's hint: OpenCode's no-config / older / no-model / sign-in texts), `launcher-type-prompt` (started without
  the first prompt; in the progress, and again in `launcher-slow` after 25 s), `launcher-slow`.
* *(M6)* **Presence and transport test ids** (e2e `mcp-compile-loop.spec.ts`): `agent-presence`
  (`data-presence` = `none` / `connected` / `waiting`, `data-transport` = `mcp` / `cli` while connected),
  `agent-transport` (the *Connected via …* line inside the presence card and the Welcome box
  `welcome-agent`, `data-transport`), `status-agent` (`data-transport`) with the tag
  `status-agent-transport` (text `MCP`, only for `mcp`), `agent-chip` (`data-transport`). No agent
  connected → no `data-transport` attribute and no `agent-transport` element anywhere.
* *(M7)* **Push and cloud test ids** (e2e `local-push`, `e2e/cloud/*`): `push-button` (also
  `data-tour="push-button"`), `status-git` (`data-state` = `ahead` / `running`), `history-pushed`,
  `status-session` (`data-ended`), `session-dialog` (`data-ended`), `cloud-usage-banner` (`data-level`),
  `cloud-outdated-banner`, `launcher-sign-in` (the launcher's sign-in hint for a ready CLI).
* *(installers)* **Desktop test ids** (screenshots, e2e): `welcome-missing` (the Missing on this computer card, local
  mode only; one `li[data-row]` per missing row, `data-row` = `node` / `git` / `python` / `agent`),
  `welcome-install-footer` (an installed copy's release and update setting), `status-stopped` (after File → Stop
  halugraph…, in place of `Reconnecting…`; the command id is `file.stopHalugraph`).
* **Main area** (spec §7.1): an empty main area (its last tab closed or dragged away) keeps its group and shows
  `[data-testid="main-area-placeholder"]` (`role="group"`, name *Nothing open*) over the whole group — its tab strip
  (`.dv-tabs-and-actions-container`) is hidden until a tab arrives; its commands are buttons named by their label
  (*Show all commands*, *Go to graph or node type*, *Open main graph*, *New graph*, *Compile*, *Toggle terminal*,
  *Welcome page*) with `data-command="<command id>"` and `aria-keyshortcuts`; the key shows as `<kbd>` text. Code
  that looks for "the editor group" must accept an empty grid group (`placement.ts` `findEditorGroup`,
  `bottomArea.ts`): dockview keeps no other group empty. `mainArea.ts` wraps three methods of dockview's component
  (internals), so `dockview-react` is pinned exactly (`dockview` / `dockview-core` through `overrides`): upgrade
  them only with `mainArea.test.tsx` and `e2e/main-area.spec.ts` green.
* **Bottom panel** (auto-collapse, spec §7.1): the workbench root `[data-testid="workbench"]` carries
  `data-bottom-panel="collapsed" | "expanded"`; the bottom area's tabs (`role="tab"`) carry `aria-expanded` while
  View → Auto-collapse bottom panel is on; the View menu item is a `menuitemcheckbox` (`aria-checked`).
* `window.__halugraph = { store, ui, workbench, runCommand, notify }` (set by `bootstrap()`; *(M7)* also `git`,
  `cloudSession`, `cloudMe`, `view`) — e2e tests and humans drive the UI from it; not a public API for projects.

Panels render inside a frame that fills the dock area (flex column, `overflow: hidden`, sidebar or
editor background) and an error boundary — make your root `height: 100%` and scroll inside.

## Rules

* **TDD**: write the failing `*.test.tsx` next to your module first. Use `test/fixtures.ts`
  (`makeServerState`, `makeGraph`, `makeNode`, `makeAll`, `makeFakeApi`, `makeFakeWs`, …).
* Reset global state in `beforeEach`: `useStore.setState(initialState, true)` (capture
  `useStore.getState()` at module load), `resetUiForTests()`, `resetWorkbenchForTests()`,
  `__resetCommandsForTests()`, `__resetPendingAddNodesForTests()` when you request nodes. localStorage
  is cleared after each test by `test/setup.ts`.
* dockview renders fine in jsdom — render `<Workbench />` inside a `ThemeProvider` and use
  `getDockApi()` to inspect panels/groups (see `layout/Workbench.test.tsx`).
* No `any`; no `as` casts without a reason in a comment. JSDoc on exported functions.
* UI code must not import `node:*`. Relative imports, no extensions. `src/shared` is imported via
  `'../../shared'` (or deeper relative paths).
* **Styling**: theme tokens (`bgcolor: 'hlg.sidebar'`, `theme.palette.hlg.border`, `monoFont`), compact
  sizes (12–13 px text, 22–30 px rows), `sx` only. Both themes must look right — check light mode
  (`node scripts/screenshots.mjs`). Status colours (`error/warning/info/success.main`) are text-grade
  in both themes (≥ 4.5:1 on editor, sidebar and widget backgrounds; `theme.test.ts`); single-line
  inputs end overflowing text with an ellipsis (theme override).
* Colors that sit on the status bar / accent surfaces must work on *three* backgrounds: dark, light
  and busy (accent). Prefer theme tokens; see `statusHoverColor()` for the pattern.
* **Never block the UI**: long work shows progress (status bar / inline spinners), dialogs can be
  postponed.
* **Performance**:
  * Zustand selectors must return stable values: select primitives or existing objects; wrap derived
    arrays in `useMemo` or `useShallow` (`zustand/react/shallow`) to avoid render loops.
  * Node components must not re-render on a move: `convert.ts` keeps each node's `data` object and
    `nodes/hooks.ts` `useGraphNode` ignores position-only changes. The Inspector subscribes with
    positions ignored plus a structure key, so canvas drags don't re-render it.
  * A closed popup must not subscribe to docs (see QuickAdd `graphKey`, ContextMenu open-only selectors).
  * Elements that exist once per node or port (handles, `+`) must not use `opacity` — dim them through
    colours (`editors/graph/graphStyles.test.ts`); 400 composited layers made wire drags ~40 % slower.
* **Accessibility**: every interactive element is reachable by keyboard and has a name; ids inside
  reusable components come from `useId()`; lists with a moving selection use
  `aria-activedescendant` (see `Picker`); toasts use `role="alert"` for errors only. Context menus
  open from the keyboard with `Menu` / `Shift+F10` too (canvas, Explorer, Library).
* **Sticky headers inside a scroller**: set `scrollPaddingTop` on the scroller to the header height,
  or `scrollIntoView({ block: 'nearest' })` puts the active row under the header (Explorer
  `SECTION_HEADER_HEIGHT`, Library `HEADER_HEIGHT`, History `DAY_HEADING_HEIGHT`).
* **Undo inside fields**: live fields bound to the store (action, label, descriptions, freeform
  fields) route Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y to the graph's undo; draft fields and free text boxes
  keep the browser's undo — mark them `data-native-undo`. Esc in an Inspector text field returns to
  the canvas (a draft reverts first); after Delete in the Inspector focus goes to the canvas.
* A collapsible `Section` opens itself when one of its header actions is used
  (`panels/inspector/Section.tsx`, `openForAction`).
* **Docs links** in `docs/user/*.md`: pages as `page.md#anchor` (GitHub-compatible anchors); the Docs
  panel also routes `docs:<page>`, `node:<type>`, `graph:<name>`. `panels/docs/content.test.ts` checks
  every link and anchor, diagram width / alignment, and that `keyboard-and-mouse.md` lists every
  keybinding of `builtinCommands()` and `editors/graph/keymap.ts`. Keep the static gesture lists in
  `help/shortcuts.ts` in step with that page. *(M4)* `panels/docs/windows.test.ts` generates the
  commands, startup lines and messages the Windows docs quote (connect card, `agentStartLine`,
  `portableNameProblem`, `fileAccessProblem`, `deniedPortProblem`) and requires them verbatim — change
  one of those and update `docs/user/getting-started.md` / `troubleshooting.md` in the same change.
  *(M5)* `panels/docs/terminal.test.ts` does the same for `docs/user/terminal-and-agents.md`: the
  launcher's labels, states, install / update commands (`installCommand`), trust answers and slow-hello
  text (read from `launcher/AgentLauncher.tsx`), the terminal keys (`view.terminal`, `terminal.new`), the
  *Close terminal?* / *Ended — …* wording, the session cap, the server's unavailability reasons
  (`TERMINAL_OFF_REASON`, `prepareTerminals`) and the default shells (`resolveShell`). Reword one of those
  and update the page in the same change. *(M6)* `panels/docs/mcp.test.ts` pins the MCP parts of
  `agent.md`, `troubleshooting.md`, `terminal-and-agents.md`, `editor.md`, `getting-started.md` and the
  FAQ: the transport words (`TRANSPORT_TEXT`, `agentChipTip` — every quote of the chip's sentence on any
  page —, the status bar's `MCP` tag), the files the template seeds (`.mcp.json`, the relay, the
  `.claude/settings.json` / `.codex/config.toml` entries), the presence rule (`PRESENCE_WINDOW_MS`; an
  MCP agent drops at once), the wait caps those settings give (`waitCapSeconds`) and the two Codex
  numbers. *(OpenCode)* The same files pin OpenCode's words (`OPENCODE_MODEL_NOTE`, `OPENCODE_TYPE_PROMPT`,
  `outdatedSentence`, `installCommand`, `agentLaunchCommand`, `waitCapSeconds('opencode', …)`,
  `OPENCODE_GIT_BASH_VAR`), and `panels/docs/opencode.test.ts` computes what `agent.md` says OpenCode may do
  from the seeded `opencode.json` (`templates/opencodeRules.ts`): change the template's rules and the page
  together. A new docs page also goes into `PAGE_ORDER` (`panels/docs/pages.ts`). *(M7)*
  `panels/docs/cloud.test.ts` pins `docs/user/cloud.md` and `git-and-history.md` › Push to the product: the
  session dialog titles (`SESSION_END_TEXT`), `OUTDATED_TEXT`, `HOSTED_NETWORK_HINT`, `hostedTerminalStep()`,
  the usage levels, the push dialogs' buttons, `uncommittedNote`, `pushResultText`, `↑N`, `PUSHED`, the
  new-branch name and the refused remote addresses.
* *(M3)* **Modal editors** (the sketch pad) are ONE Dialog for loading / error / editing (swapping
  Dialogs lets MUI's focus restore send keys behind it for a moment); keys go through `padKey(e)`
  (the typed Latin letter, else the physical key); canvases that cache strokes repaint the damaged
  region (`render.ts` `damage` / `renderRegion`), never the whole paper per frame.
* *(M3)* **A dialog opened from a menu item** has no opener to restore focus to when it closes: after it
  changed the graph, hand the keyboard to the canvas (`SketchPadHost.handBackKeyboard`, guarded by
  `mayTakeFocus`), like Delete in the Inspector — or `Ctrl+Z` does nothing.
* *(M3)* **Project-level diagnostics** computed in the UI (`unused-asset`) must respect the saved graphs
  (`base`) and pending uploads, not just the in-memory docs — or Problems contradicts Clean up and the
  server.
* *(M4)* **Windows**: the server's OS is `ProjectInfo.platform` (undefined on older servers: `osFamilyOf`
  guesses from the root, then the browser). Keyboard labels stay Ctrl on Windows (`IS_MAC` is about the
  *browser*). Module names must differ in more than letter case (`scripts/repo-hygiene.test.ts`: a
  `Foo.tsx` next to `foo.ts` breaks the build on a case-insensitive disk; so does a `Foo/index.ts` next
  to `foo.ts`, and a file `Guide` next to a folder `guide/`), and no file name may use
  `< > : " | ? * \` or a device name (`con`, `nul`, `conin$`, …). Graph / node type names the user
  types are held to the same rule at create / rename time (`portableNameProblem`, see the table above).
* *(M5)* **Terminals never cost the main bundle**: xterm and its addons load on the first terminal.
  Keys inside a terminal belong to the shell; a new global command must not assume it runs while a
  terminal has focus (only `` Ctrl+` `` / `` Ctrl+Shift+` `` are handled there, by the terminal itself).
  Input goes out in frames of ≤ 256 KiB (`inputFrames`): the server closes a connection on a frame over
  1 MiB.
* *(M5)* **Agent wording for artists**: trust answers are the CLIs' exact words (*Yes, I trust this
  folder*, chosen with the arrow keys — Claude Code 2.1.285 preselects *No, exit* (2.1.76 preselected *Yes*); Codex *1. Trust and
  continue*); no "PATH", "PTY" or "409" in visible text.
* *(M7)* **Cloud mode is inert locally and treats the workspace as untrusted.** Behind the gateway the
  project server runs in the user's own workspace (agents, npm, generated code), while the UI runs on the
  main origin with the user's session: data from the server never becomes a `javascript:` link, a frame of a
  foreign scheme or a same-origin navigation it chose (`safeHttpUrl`); links out of the page (sign in again,
  the dashboard, the push target picker) are built from the page only (`signInHref()`, `dashboardHref()`),
  never from `ProjectInfo.hosted` / `GitRemoteInfo`; hosted info is shape-checked (`hostedOf`) and used for
  wording only — a security decision (the preview sandbox) uses `useHostedPage()` (the gateway's
  storage-scope meta OR `hosted`). A server string inside halugraph's own Markdown goes through
  `mdInlineCode` (`state/mdText.ts`), and a server hint with `` `code` `` is shown with `<InlineCodeText>` —
  never `<Markdown>`. The UI never long-polls (the gateway cuts requests at 95 s). A 401 or a close 4401 /
  4403 from the project scope ends the cloud session only once the gateway's `GET /_/api/me` confirms it
  (`confirmSessionEnd`, `sessionEndedByClose` — so does, on a hosted page, a socket attempt that never
  opened); 4503 ends it at once: every loop stops, `SessionDialog` explains.
* **Names**: built-in node types (`output`, `freeform`, `graph-input`, `graph-output`, `subgraph`,
  `comment`) are never renamed, moved or deleted from the UI (`panels/explorer/actions.ts`
  `lockedReason`); duplicating is fine.

## Testing gotchas

* The store's debounced validation (100 ms) overwrites a hand-set `validation` after tests seed
  `graphs`. Seed docs under `vi.useFakeTimers()` + `vi.runOnlyPendingTimers()` first (see
  `panels/problems/Problems.test.tsx` `seedDocs`). With fake timers and async effects,
  `await act(async () => {})` flushes effects before advancing time.
* Undo-merge tests: freeze the clock — typing under load can be slower than the 500 ms window.
* CodeMirror in jsdom needs `Range.getClientRects` / `getBoundingClientRect` stubs
  (`installRangePolyfill` in `editors/nodetype/testUtils.tsx`).
* jsdom has no `DragEvent`: build a `MouseEvent` with a fake `dataTransfer` (see
  `editors/graph/GraphEditor.test.tsx`); real drags are covered by e2e (`locator.dragTo` does native
  HTML5 drag and drop in headless Chromium).
* *(M3)* jsdom has no `DataTransfer` / `ClipboardEvent`: use `fileTransfer(files)` and `testFile` from
  `editors/graph/test-attachments.ts`; mock `state/attachments` with `fakeUiAttachments()`. Double-click
  draggable node parts with `fireEvent` (user-event's mousedown has no `view`; d3-drag throws).
* *(M3)* Capture dialogs need fakes for `navigator.mediaDevices.getUserMedia`, `MediaRecorder`,
  `URL.createObjectURL`, canvas `getContext` / `toBlob` and `HTMLVideoElement.videoWidth`
  (`attachments/capture/capture.test.tsx`); inline audio: `__setAudioFactoryForTests`. Real capture is
  e2e with `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`.
* *(M3)* Playwright cannot start OS file drags: dispatch a synthetic `DragEvent` carrying real `File`s
  (`e2e/graph-attachments.spec.ts`). Headless Chromium sends no key events to the page while native
  `<audio controls>` have focus — close such a viewer with its Close button. The inline players are
  `new Audio()` outside the DOM and flip their label before the sound starts: record
  `HTMLMediaElement.prototype.play` in an init script to prove "one sound at a time"
  (`e2e/attachments-journey.spec.ts`).

* *(M4)* **Windows timers**: Node's timers tick every ~15.6 ms there. `@uiw/react-codemirror` holds an
  external `value` for 200 ticks of a 1 ms interval after the last edit (~3 s on Windows): a test that
  types into CodeMirror and then expects a programmatic change on screen needs a `waitFor` timeout of
  several seconds (`NodeTypeEditor.actions.test.tsx` › reformat).

## MUI 9 / library gotchas

* Removed in MUI 9: Box/Typography system props (`<Box display="flex">` → `sx`), `TextField`
  `InputProps/inputProps` (→ `slotProps.input / htmlInput`), `PaperProps`/`TransitionProps` on
  Dialog/Menu/Popover (→ `slotProps.paper / transition`), `Typography paragraph`, legacy `*Outline`
  icons (use `*Outlined`, e.g. `ErrorOutlined`, `CheckCircleOutlined`, `HelpOutlined`).
* MUI `Select` clones EVERY child with `role="option"` and click / key handlers, so a
  `ListSubheader` becomes an announced option. Wrap it in a component that ignores the injected props
  (`FolderHeader` in `panels/inspector/SubgraphFields.tsx`); give short options an `aria-label` with
  the full name.
* A MUI `Tooltip` with a string title sets the child's `aria-label` when the child has none (e.g. a
  clickable Chip). Give the child an explicit `aria-label` or use `describeChild`.
* MUI `FocusTrap` (Dialog, Menu) reads `disableRestoreFocus` only when it opens; to move focus after a
  dialog closes, do it on the next tick (as `Picker` does). A Menu restores focus after it closed —
  an inline editor opened from a menu item must take focus after that (see the canvas port editor).
* dockview: import from `dockview-react` only (the CSS is imported once in `main.tsx`). The theme is
  `dockviewTheme(mode)`; colors come from CSS variables set in `theme.ts → dockviewGlobalStyles`.
  `onDidLayoutChange` fires in a **microtask** — in tests use `await act(async () => …)` before
  asserting on saved layouts. A panel whose content must survive being hidden in a group needs
  `renderer: 'always'` (the Preview).
* `@xyflow/react` CSS is imported once in `main.tsx` — don't import it again. xyflow needs `measured`
  sizes on node objects we rebuild (see `editors/graph/README.md` › Gotchas).
* react-markdown 10 has no `className` prop — wrap it (see `components/Markdown.tsx`).
