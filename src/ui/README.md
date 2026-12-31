# halugraph web UI (`src/ui`)

The browser app of halugraph: a VS Code-like workbench (dark by default, light theme toggle) in
which artists patch graphs, answer the agent's questions and watch compiles. Built by Vite from this
folder into `dist/ui`; the halugraph server serves it at `/`.

Stack: React 19 · MUI 9 · dockview-react 8 (docking) · @xyflow/react 12 (graph canvas) · zustand 5
(state) · react-markdown + remark-gfm (dialogs, docs) · CodeMirror 6 via @uiw/react-codemirror
(YAML, node type definitions) · *(M5)* xterm.js 6 (`@xterm/xterm` + fit / search / unicode11 / web-links
addons, lazy-loaded on the first terminal).

```
┌ MenuBar: logo · project · File Edit View Run Help ·· [Save●] [Push] [▶ Compile] [● Agent] [☀] [🔔] ┐
├ Workbench (dockview) ─────────────────────────────────────────────────────────────────────────────┤
│ Agent (the         │ editors: Welcome, graph:<name>, node:<name>, docs:<page> │ Inspector          │
│ conversation)      │──────────────────────────────────────────────────────────│────────────────────│
│                    │ Problems | Compiles | History | terminal:<id>            │ Preview|Explorer|Library │
├ StatusBar: ● agent · ⟳ status 42% ··················· 2 questions · ⛔ 1 ⚠ 2 · a1b2c3d ↑2 · preview ┤
```

## Folder map

| path | what |
|---|---|
| `main.tsx` | entry: CSS imports (dockview, xyflow), `bootstrap()`, render `<App/>` |
| `brand.ts` | `BRAND`: the product's and its AI's name, look, mark and texts; `say`: one of our sentences in the words of the site. *(brands, spec §13.18)* read once from the block the gateway wrote into the page; without one halugraph's. The dashboard uses it too. `brandWords.test.ts` finds a sentence that spells the name out |
| `brandTokens.ts` | *(brands)* the theme's tokens from a brand's colours; `lookBaseline.test.ts` + `lookBaseline.json`: halugraph's own look is the one from before brands |
| `panels/docs/siteGuide.ts`, `siteGuideEdits.ts` | *(brands)* the guide in a site's words, and the passages that would not be true there, by list of AIs: names, offered AIs, drawings, the sections that keep halugraph's name; the note above each page. A changed line of `docs/user` that it replaces fails `siteLeaks.test.tsx` |
| `bootstrap.ts` | startup side effects: built-in commands, global keybindings, store `init()`, unsaved-changes guard, `window.__halugraph` debug handle |
| `App.tsx` | shell: theme + global styles, MenuBar, loading/error banner, Workbench, StatusBar, overlays (dialogs, toasts, palette, shortcuts, tutorial, `AttachmentsHost`: viewer, capture dialogs, upload card, sketch pad, file drop guard) |
| `theme.ts` | MUI theme (VS Code Dark/Light Modern tokens in `theme.palette.hlg`, or the brand's; status colours text-grade in both themes, `theme.test.ts`), `monoFont`, dockview theme + CSS variables |
| `api/client.ts` · `api/ws.ts` | typed REST client for every endpoint of `src/shared/api.ts` (`api`, `createApiClient`, `ApiRequestError`; *(M5)* the terminal routes send the page's terminal token and refresh it once on a 403 — `terminalToken` / `refreshTerminalToken` options; *(M7)* the base path by default, `ApiError.code` kept, a 401 → `onUnauthorized`, the hosted network hint, the push routes `gitRemote` / `setGitRemote` / `gitPush` / `gitPull` / `gitOperation`, `isHostedPage`; *(installers)* `dependencies(refresh?)` = `GET /api/dependencies[?refresh=1]`) · `/ws` client with typed dispatch and exponential-backoff reconnect (*(M7)* under the base path; after every close `sessionCheck` — the store passes `cloud/session.ts` `sessionEndedByClose` — decides whether the cloud session ended and the loop stops for good; nothing reconnects while it is asked) |
| `api/base.ts` | *(M7, spec §13.6 item 1)* `appBase(loc)` (the page's directory: `''` locally, `/<login>/<slug>` in the cloud), `appUrl`, `wsOrigin`, `fallbackPreviewBase`, `API_PREFIX` / `WS_PATH` / `PREVIEW_PATH`. `api/paths.test.ts` fails on a `/api`, `/ws` or `/preview` literal anywhere else (except `api/client.ts`) |
| **`state/`** | |
| `state/store.ts` | **the** zustand store (spec §7.2): docs, dirty tracking, undo/redo (incl. multi-graph steps), save/compile, server state, validation — see [Store](#the-store) |
| `state/history.ts` · `state/equal.ts` | pure undo/redo + 500 ms coalescing (`recordEdit`, `undoStep`, `redoStep`) · `deepEqual` |
| `state/mapRules.ts` | maps (spec §3.2): `graphIsMap`, `typeDefIn` (a node's definition in its graph), `fitProblem` (why a new node does not belong in a graph), `openMapLink` / `mapLinkExists` for `became` |
| `state/customPorts.ts` | custom-port actions shared by the canvas and the Inspector: `addCustomPort` (mirrors a subgraph node's new port into the called graph, one `updateGraphs` step), `editCustomPort`, `cancelNewPort`, `portNameProblem`, `promotePortToType` / `promoteProblem`, `customFlagsKey` / `declaredOf` |
| `state/workbench.ts` | `workbench.openGraph / openNodeType / openAtto / openDocs / showPanel / revealNode / resetLayout / closeEditor` (queued until dockview is ready), `takePendingReveal`, *(graphs by default)* `revealNodes` / `takePendingNodes`, `followGraph` (opens a graph without the keyboard), `frontEditorPanel`, `onEditorOpened(panelId, fn)` (an editor opened / re-opened from code — also when it already was the active tab, where dockview fires no activation) |
| `state/atto.ts` · `state/attoNames.ts` · `state/attoExamples.ts` | *(atto view, spec §15)* the open atto programs: text, shape and report of each, what a person did to each tab, following the listing (`useStore` `atto`), renamed files, changed types until **Seen** · names of tabs (`env#average`, `example:same`) · the programs that come with halugraph |
| `state/attachments.ts` | *(M3)* the attachment actions every area calls: `assetUrl`, `uploadAsset`, `attachFiles`, `replaceAttachmentFile`, `createNodesForFiles`, `filesFromDataTransfer`, `dragHasFiles` — one gesture = one undo step; see [`attachments/README.md`](attachments/README.md) |
| `state/ui.ts` | local UI state: `notify()`, `showDialog()`, toasts, bell history, hidden ("Later") dialogs + `unhideDialog`, `toastAvoid`, theme mode, overlays |
| `state/events.ts` | typed event bus: `revealNode`, `docRenamed`, `docRemoved`, `saved`, `compileRequested`, `addNode` (+ `requestAddNode` / `takePendingAddNode` / `scheduleAddFallback`), `focusInspector`, `openDocs`, *(M3)* `openAttachment` (the viewer), `openSketch` (the sketch pad), *(M5)* `openTerminal` (`{}` a shell, `{ agent }` launch an agent, `{ id }` show a session), *(graphs by default)* `graphReloaded` (nodes that changed on disk), `showNodes` |
| `state/follow.ts` | *(graphs by default, spec §7.3)* View → Follow the agent: `useFollow`, `toggleFollow`, `mayFollow` (not while the user works), `noteCanvasTouched`, `installFollow` |
| `state/selectors.ts` | derived data: busy, statuses, *(background tasks)* `openTasks` / `tasksLabel`, problems, counts, presence (+ label), dialogs split, preview URLs (`previewBaseOf`, `latestPreviewUrl`, `resolvePreviewBase`) |
| `state/dnd.ts` | drag-and-drop MIME types: `NODE_TYPE_MIME`, `GRAPH_MIME`, `explorerMime(kind)` |
| `state/names.ts` · `state/newName.ts` | case-insensitive name collisions (`caseCollision`, `nameTakenProblem`, `collisionMessage`), *(M4)* `portableNameProblem` (Windows device names / trailing dot, from shared `nonPortableNameProblem`) · `newNameProblem(kind, name)` against the store |
| `state/useBeforeSave.ts` | `useBeforeSave(flush, active)` — apply an editor's buffered text before Save / Compile |
| `state/terminalShell.ts` | *(M4)* which shell copyable commands are written for: `useTerminalShell()` (OS family of the server from `ProjectInfo.platform`, the chosen shell, the choices, `setShell`), `currentTerminalShell()`, the remembered Windows shell (`useTerminalShellPref`, localStorage `halugraph.terminalShell.v1`, default PowerShell) |
| `state/guards.ts` | runtime shape checks for server responses the store cannot survive malformed (`isAllResponse`) |
| `state/storageScope.ts` | *(M7, spec §13.6 item 2)* browser storage scopes: `scopedKey(key)` (project keys `<key>@<userId>.<projectId>`, user keys `<key>@<userId>`, unchanged locally), `STORAGE_KEY_SCOPES` (the decision for every key; `state/storageKeys.test.ts` lists every key in `src/ui` and requires one), `touchStorageScope` (30 project scopes, LRU, index `halugraph.scopes.v1`) |
| `state/view.ts` | *(chat first, spec §7.2)* the full editor, the simple view and the phone form: types and pure functions (`decideView`, `isNewProject`, `availableParts`, `graphToOpen`, `isPhone`, `graphInView`), and the view remembered per project root (`loadViews`, `saveView`); the store `useView` (`setView`, `setPart`, `shown` = the parts on screen, `chosen` = what is remembered; `visitSimple` / `endVisit` for the guide), `state/seeds.ts` (the texts of the seeded main graph: a new template text is added there, old ones stay), `startView` (once per page: a new project opens in the simple view, unless this browser had it in the full editor: `knownInFull`), `installView` (follows the window's width and the builds), `resetViewForTests` |
| `state/safeUrl.ts` | *(M7)* `safeHttpUrl(url)`: only http(s) URLs from the server reach an `href`, a frame or `window.open` (in the cloud they come from the untrusted workspace; preview URLs go through it in `selectors.ts` / `compiles/model.ts`) |
| **`layout/`** | *(mobile first)* `keepFocus.ts` (a change to or from the phone form gives the same field focus and caret again); *(chat first)* `arrange.ts` (the three arrangements of the dock: `applyArrangement` rebuilds, `syncSimpleParts` adds or removes a part without rebuilding, `isArranging` = the changes are not the user's, `stripHidden`), `StripActions.tsx` (*(terminal button)* the right end of every tab strip: Hide of a terminal, the pin), `SimpleBar.tsx` (the simple view's top bar, with a line below it for the connection where the bar has no room), `Workbench.tsx` (dockview; memoized; follows `state/view.ts`, writes the layout only in `full`; Preview rendered `always`; *(M5)* installs the terminal tab manager), `panels.tsx` (component registry), `panelIds.ts` (*(M5)* `terminalPanelId`, `parseTerminalPanelId`, `isTerminalPanelId`), `panelIcons.ts`, `placement.ts` (default layout / zones; *(M5)* `terminalPanelOptions`, `terminalPosition`, `onDefaultLayoutBuilt`; `defaultBottomHeight`: 35% of the workbench, 320–420 px, was 220 px; `onDefaultLayoutStart`), `bottomArea.ts` (which groups form the bottom area, from the serialized grid; a collapsed area is saved at its expanded height), `autoCollapse.ts` (View → Auto-collapse bottom panel: setting `halugraph.bottomPanel.autoCollapse.v1`, per browser; `useBottomPanel`; the pure rule `autoCollapseStep`), `bottomPanel.ts` (the controller the Workbench installs: collapse to the tab strip with the contents kept at their expanded size so a terminal is never fitted to the strip, expand to the last height, 140 ms / reduced motion, `aria-expanded`, `data-bottom-panel`; names the pin's group, `pinGroup`), `BottomPanelPin.tsx` (the pushpin at the far right of the bottom strip, dockview's right header-actions slot: pinned = stays open = auto-collapse off; a click only toggles that setting; `aria-pressed`, keeps the keyboard focus), `persistence.ts` (localStorage; saved layouts may hold terminal tabs; a restored layout without a main area gets an empty one and loses a tab-less floating group, `ensureMainArea`), `mainArea.ts` (the main area never collapses, spec §7.1: `installMainArea` wraps dockview's `removePanel` / `moveGroupOrPanel` / `addFloatingGroup` — internals, so `dockview-react` is pinned exactly and `dockview` / `dockview-core` through `overrides` — so the main area's group stays, empty, when its last tab closes, is dragged into another group or onto an edge, or floats — `removeEmptyGroup: false`, `keepEmptyGroups`, or a keeper panel for one call; the whole main group floated (Shift+press on its strip) floats its tabs and stays, an empty one never floats; a split of it and tool-panel groups still close; the empty main area hides its tab strip, VS Code's empty editor area; `isMainAreaGroup`, `holdsEditor`, `findMainAreaGroup`), `MainAreaPlaceholder.tsx` (what an empty main area shows — dockview's watermark of an empty group: the faint mark and `PLACEHOLDER_ACTIONS` with their keys from the registry, `placeholderActions`; clickable, keyboard-reachable, takes Explorer drops; container queries keep it inside a small area; test id `main-area-placeholder`, `data-command` per row), `tabs.tsx` (editor / panel tab renderers), `MenuBar.tsx` (*(M6)* the agent chip's tooltip says how the agent is connected: `agentChipTip`, `data-transport`), `StatusBar.tsx` (*(M5)* **Start agent** while no agent is connected; *(M6)* a tiny **MCP** tag `status-agent-transport` and the transport sentence in the agent item's tooltip, `data-transport`; *(installers)* `status-stopped` — `stoppedStatus` in place of `Reconnecting…` after File → Stop halugraph…, cleared when the connection comes back after it dropped; `ConnectionStatus`, also in the simple view's bar; `useUpdateNotice`, mounted by `App`: the `updateReady` info toast once per page load for an installed copy whose `current` moved on, `resetUpdateNoticeForTests`) |
| **`commands/`** | `registry.ts` (commands + keybinding parse/match/format), `builtin.ts` (all global commands, `compileGraph`, `sendToAgent`, `newAppGraph`), *(safe saves)* `overwrite.ts` (`confirmOverwrite`, `conflictedDocs`: the questions before a save — Overwrite / Cancel, and Source view text that does not fit its graph any more; call it before every save, also when nothing is unsaved), `menus.ts`, *(installers)* `stop.ts` (File → Stop halugraph…, `file.stopHalugraph`, local mode only — `stopVisible`, `stopHalugraph`: the confirmation, unsaved changes saved first, `POST /api/shutdown`; `useStopped`, `nextStopped`, `stoppedText` / `rootArg` — the root quoted for the user's shell), `keybindings.ts` (the one global listener), `CommandPalette.tsx`, `QuickOpen.tsx`, `fuzzy.ts` |
| `dialogs/` | `DialogHost.tsx` (server + local dialogs, one at a time; *(chat first)* leaves the agent's to the plain chat while `useUi.chatOnScreen`), `MarkdownDialog.tsx`, *(chat first)* `serverDialog.ts` (`useServerDialog`: text, busy, error and answer of a server dialog, shared with `DialogCard`) |
| **`layout/phone/`** | *(mobile first, spec §7.1 The phone form)* `model.ts` (pure: `screenOf`, `navScreens`, `backFrom`, `moreGroups`; a new menu item is in More by itself, or in `NOT_IN_MORE` with its reason), `shell.ts` (`usePhoneShell`: the panel on screen; `showScreen`, `goBack`), `PhoneBar.tsx`, `PhoneNav.tsx` (also `ScreenFoot`), `MorePanel.tsx`, `PhoneShell.tsx` (Back, question notifications), `PhoneLayoutSettings.tsx` (the settings, their dialog, the way back from **Never**), `look.ts` (sizes, `phoneGlobalStyles`: 44 px and 16 px for every panel and dialog), `page.ts` (what the form changes about the page, and takes back), `modalBack.ts` (Back closes MUI menus and dialogs) |
| `notifications/` | `Toasts.tsx`, `NotificationBell.tsx`, `LevelIcon.tsx`, `toastPlacement.ts` (which corner: `toastCorner`), `toastAvoidDom.ts` (`toastAvoidProps`, `collectToastAvoidRects`) |
| **`components/`** | `Markdown`, `Picker` (quick-pick list + `HighlightedText`; above the keyboard in the phone form), `Sheet.tsx` (a bottom sheet for touch: title, Done, drag or tap its top for full height, keeps clear of the on-screen keyboard and scrolls to the field in use), `backCloses.ts` (`useBackCloses`, `pageBackStack`: the browser's Back closes the newest open layer instead of leaving the page; over `src/shared/backStack.ts`), `ErrorBoundary`, `Logo`, `time.ts` (`timeAgo`), `NodeTypeIcon.tsx` (icons + colours of node types: `NodeTypeIcon`, `nodeTypeIcon`, `nodeTypeColor`, `categoryColor`, `readableTint`, `safeCssColor`, `CATEGORY_COLORS`), `cssColor.ts` (`resolveCssColor`, `CSS_NAMED_COLORS`, `hashedHueColor`), `CopyButton.tsx` (`CopyButton`, `copyText`, `shellQuote` = POSIX quoting), `AgentConnectCard.tsx` (how to start Claude Code yourself; `variant='compact'`; *(M4)* a PowerShell / Command Prompt / Git Bash chooser on a Windows server; *(M5)* `embedded` inside the launcher as its *Manual instructions*, with a Codex line — *(OpenCode)* and an OpenCode line, `agent-connect-opencode`), *(M4)* `shellCommands.real.test.ts` (runs the commands of `src/shared/shellCommands.ts` — `osFamilyOf`, `cdCommand` / `startAgentCommand` / `quotePosix` / `quoteCmd` / `quotePowerShell` / `toGitBashPath` per shell, `joinNativePath`; moved to shared so the server's startup line can use them — through the real shells of the OS it runs on) |
| **`editors/graph/`** | the `graph:<name>` editor: `GraphEditor`, `GraphCanvas` (xyflow controlled from the store), `Toolbar`, `SourceView`, `QuickAdd`, `ContextMenu`, `GhostWires`, `nodes/` (`HlgNode`, `CommentNode`, `IoNode`, `PortEditor`, `Attachments` — badge, thumbnail, audio rows, sticky image — `hooks`), `edges/HlgEdge`, pure modules (`convert`, `handles`, `actions`, `layout`, `bulkRewire`, `clipboard`, `useCanvasClipboard`, `keymap`, `quickAddModel`, `problems`, `selectionRemap`, `colors`, `graphStyles`, *(M3)* `attachmentsView`, `attachmentActions`, `audioPlayback`) — see [`editors/graph/README.md`](editors/graph/README.md) |
| **`editors/nodetype/`** | the `node:<name>` editor: `NodeTypeEditor` (form + YAML tab), `fields.tsx` (colour / icon / category), `MarkdownField`, `NodePreview`, `PortsEditor`, `Usages`, `YamlTab` (shows the file's own text when it is broken), `history.ts` (per-type undo), `codemirror.ts` (`cmTheme`, `highlightStyle`, `toCmDiagnostics`), `model.ts`, `nodeIcons.tsx`, `useFocusOnActivate.ts` (shared with the Docs panel) |
| **`panels/`** | one file per panel (`Explorer`, `Library`, `Inspector`, `Problems`, `AgentPanel`, `PreviewPanel`, `CompilesPanel`, `HistoryPanel`, `WelcomePanel`, `DocsPanel`) plus a folder of parts per panel: |
| `panels/explorer/` | `tree.ts` (pure: `buildTree`, `flattenTree`, `treeNav`, `typeAhead`, `checkName`, `planMove`, `planFolderRename`), `actions.ts` (create / rename / duplicate / delete with Undo, usages, set main, `lockedReason`), `ExplorerSection`, `ExplorerRow`, `InlineNameInput`, `ContextMenu` (also used by the Library), `prefs.ts`, `clipboard.ts`, `testing.ts` (test seeding) |
| `panels/library/` | `model.ts` (`libraryEntries`, `groupByCategory`, `searchLibrary` ranking), `addNode.ts` (`addNodeToGraph`, `targetGraph`), `recent.ts` (Recent, max 8), `dragImage.ts`, `LibraryRows.tsx`, `prefs.ts` |
| `panels/inspector/` | `model.ts` (pure: `inspectorView`, `checkNodeId`, `portWires`, `alignPositions`, `subgraphMismatch`, …), `focus.ts` (focus requests, `graphCanvasOf`, `focusAfterDelete`), *(M3)* `AttachmentsSection` (+ `useAttachmentPaste`: Ctrl+V anywhere in the node view), `Section`, `fields.tsx` (`CommitField` / `LiveField`), `NodeHeader`, `ActionEditor`, `PortsEditor` (+ wire chips, defined / custom groups, descriptions), `TypeSummary`, `FreeformFields`, `IdeaFields` (status and `became` of an idea in a map), `SubgraphFields`, `GraphPortField`, `AskAgent`, `NodeInspector`, `MultiInspector`, `GraphInspector`, `EmptyInspector`, `ink.ts`, `problems.ts`, `testUtils.tsx` |
| `panels/problems/` | `model.ts` (filter, group, locations, targets, fix message), `rows.tsx` |
| `panels/agent/` | *(graphs by default, spec §7.5)* `ChangeCard.tsx` (`timeline-change`: a graph change with Show, Undo, Undo all N, Save; `changeText`, `undoableTogether`; `buildTimeline(…, changes)` puts it where the log line with its `changeId` was); *(chat first, spec §7.8)* `GuideCard.tsx` (the tutorial's chapter in the chat; `useGuide`); `lostMessage.ts` (pure: the user's message that no AI answered before a restart) + `LostNotice.tsx`; *(chat first, spec §7.5)* the plain chat of the simple view: `ChatLayout.tsx` (the panel, its launcher, unsent answers), `DialogCard.tsx` (an open question as a card), `AgentLine.tsx` + `lineState.ts` (pure: the line below the box), `ClampedMarkdown.tsx`, `chatItems` in `timeline.ts` (which lines it leaves out); *(tracked prompts, spec §7.5)* `ConversationStorage.tsx` (what is stored, above the message box: `conversation-storage` with `data-state` = `unset` / `on` / `off` / the problem, `data-leave-out`), `storedConversation.ts` (reading, choosing, deleting, the texts), `DeleteStored.tsx` (the delete button of a stored item), restored items (`data-restored`, `timeline-older`); `timeline.ts` (`buildTimeline`, `timelineEntryIds`, `quickPrompts`), `dialogHistory.ts` (answered dialogs for the timeline), `AgentInfo` (presence, statuses, open questions), `AgentTimeline`, `Composer` (draft, quick prompts, context chip), *(compile updates, spec §7.5)* the **compile cards**: `buildTimeline(…, compiles)` groups the log lines with a `compileId` into one `compile` item per compile — live (queued / running) cards come last, an ended card sits at its `finishedAt`, the done notification is folded into it — `compileGroup.ts` (the pure view model: header, latest 3 updates, *Waiting for the agent…* / *Preparing — copying the app of <prev>…* (`preparingText` of `compiles/model.ts`, shared with the Compiles panel), outcome, *Show details (N)*), `CompileCard.tsx` (the card: `timeline-compile` with `data-compile-id` / `data-state`, `role="group"`, `aria-live="off"`; `compile-update` rows with `data-latest`, `compile-system`, `compile-preparing`, `compile-outcome` with `data-kind`, `compile-id`, `compile-started`, `compile-duration`; also exports the timeline's `Time`), `compileGroupState.ts` (expanded cards per session; `resetCompileGroupsForTests`), `compileAnnouncer.ts` + `CompileUpdatesAnnouncer.tsx` (one hidden polite `compile-announcer` region, at most one update per 30 s; primed by the first server state (`loaded`), so a reload speaks no old update; a held update is dropped when its card ends); while a card is live `AgentPanel` leaves the server's `compile` status out of the status list, *(background tasks, spec §6.6)* `buildTimeline(…, compiles, tasks)`: a task without a compile is one `task` item, `TaskCard.tsx` (`timeline-task` with `data-task-id` / `data-state`, `task-update` rows, `task-question`, `task-outcome`, `task-kind`, `task-started`, **Cancel** asks first, then `cancelTask`; expanded state shared with `compileGroupState.ts` under `task:<id>`), open ones after every other item and before the live compile cards, an ended one at its `finishedAt`; a compile's open task is `CompileItem.task`, the `compile-task` chip on its card, *(M6)* `transport.tsx` — how the agent is connected (`AgentPresence.transport`, shown only while connected): `shownTransport`, `transportSentence`, `transportExplanation`, `<TransportNote/>` ("Connected via MCP" / "via the command-line client", test id `agent-transport`) used by the presence card, the Welcome agent box, the status bar and the menu-bar chip |
| `panels/compiles/` | `model.ts` (`compilePreviewUrl`, `latestServedCompile`, durations, filters, `compileFolder`; seeded compiles and deleting: `isPreparingCompile`, `deleteBlockReason`, `oldCompilesToDelete`, `parseKeepCount`, `KEEP_SUCCEEDED_DEFAULT`), `deleteCompiles.ts` (Delete compile / Delete old compiles… with their confirmations; `DELETE /api/compiles/<id>` through `api.deleteCompile`), `focus.ts` (bring a compile into view), `CompileStateChip` (+ `useNow`) |
| `panels/preview/` | `model.ts` (`previewTarget`, `canShowPreview` — the frame, the on / off toggle and `run.togglePreview` follow it, `DEVICES`, `fitScale`), `previewState.ts` (`usePreviewUi`: build, device, reload, on / off `enabled` + `setEnabled` / `toggleEnabled`; `showBuildInPreview`, which also turns it on, as does the tutorial's *Watch it build*). Off unmounts the frame (the app stops running in the panel) and shows the `preview-off` placeholder; the toolbar toggle (named *Run the app in the Preview*, `aria-pressed` = on, a tooltip with the action) and the command `run.togglePreview`. *(M7, spec §13.7 Preview access)* `hostedFrame.ts`: `handoffFromFrame` (the frame rests on the main site's `/_/preview-handoff` for its own preview id → `{id, h, r}`) and `useHostedFrame(url, {hosted, frameKey})` → `{src, onLoad, state}`: `src` is the plain URL from the first render, held per `frameKey` (one frame mount: the panel's key changes with the target, Reload, a new build and every off → on), never on the page's own origin; on a hosted page, a rest on the hand-off page runs the completion once per mount (`POST /_/api/preview-handoff`; its `url` is used only on the frame's own preview origin at `/_/preview-auth`), meanwhile "Opening the preview…" covers the frame and the loading bar stays; 404 / 429 are said over the frame (`HOSTED_FRAME_TEXT`), 401 is left to the session dialog. Local mode: the plain URL and no call |
| `panels/welcome/` | `model.ts` (`listExamples`, thumbnails; *(installers)* `missingRows` / `missingDetail` / `missingLinks`, `installFooter`, `updateReadyText`), `InlineEdit`, `visuals.tsx`, *(installers)* `DependenciesCard.tsx` (**Missing on this computer**, test id `welcome-missing`, rows `[data-row]`: above the Agent section, local mode only, only when a required row or the agent row is not ok; **Check again** = `?refresh=1`; `useDependencies`, `loadDependencies`, `setDependenciesFetchForTests`) |
| `panels/docs/` | `content.ts` (bundled `docs/user/*.md`), `pages.ts` (order, titles, anchors, link routing), `search.ts`, `nodeReferenceModel.ts` / `NodeReference.tsx` (generated Node reference), `DocMarkdown.tsx`; `content.test.ts` guards the pages; *(M4)* `windows.test.ts` pins the Windows parts of `docs/user` to the code (start lines from `agentStartLine`, the connect card's commands from `shellCommands`, the name / held-file / reserved-port messages); *(M5)* `terminal.test.ts` pins `terminal-and-agents.md` (launcher labels, states, install commands, trust answers, terminal keys and wording, the session cap, the server's unavailability reasons, the default shells) and the Codex / launcher lines of the other pages; *(M6)* `mcp.test.ts` pins the MCP parts (`agent.md` › *Connected via MCP*, troubleshooting › *MCP*, the trust section, editor, getting-started, FAQ) to the transport words, the seeded MCP files and settings, the presence rule and the wait caps; *(OpenCode)* `terminal.test.ts` / `mcp.test.ts` / `windows.test.ts` also pin OpenCode's launch lines (`agentLaunchCommand`, with and without the first prompt), install command, outdated sentence, model note, type-the-prompt text, wait cap, `opencode.json` numbers and `OPENCODE_GIT_BASH_PATH`; `opencode.test.ts` computes `agent.md` › *OpenCode's permissions* from `templates/project/opencode.json` with OpenCode's matcher (`templates/opencodeRules.ts`) and requires its paste block to equal the template |
| `panels/history/` | `format.ts` (day groups, commit subject/body) |
| **`attachments/`** | *(M3, spec §12)* the node attachments UI: `AttachmentsHost` (mounted once), `Viewer` + `ImageStage` + `TextPreview`, `capture/` (Record audio, Take photo), `actions.ts` (commands, Clean up unused attachments), `fileDropGuard.ts`, `AttachmentThumb`, `waveform`, `uploads` + `UploadProgress`, `exclusiveMedia` (one sound at a time), `duration`, `pickFiles`, `model` — see [`attachments/README.md`](attachments/README.md) |
| `attachments/sketch/` | the built-in sketch pad: `SketchPadHost` (lazy), `SketchPad` (one dialog, modal key scope), `SketchStage`, `tools`, pure `model` / `editorState` / `history` / `input` / `render`, `png.ts` (PNG + iTXt `halugraph-sketch`), `file.ts`, `session.ts` — see [`attachments/sketch/README.md`](attachments/sketch/README.md) and [`PROCESS.md`](attachments/sketch/PROCESS.md) |
| **`terminal/`** | *(M5, spec §11)* the integrated terminal: the tab manager (`terminals.ts`: `ServerState.terminals` → `terminal:<id>` tabs, new / launch / show / toggle / close / restart, screen reader mode), `TerminalView` (xterm + addons, modal key scope, replay gate, find, links, right-click menu, status strip), `TerminalPanel`, `connection.ts` (the `/ws/terminal/<id>` socket: binary I/O, control frames, reconnect, ≤ 256 KiB input frames, debounced resize), `keys.ts`, `links.ts`, `theme.ts`, `token.ts`, the lazy `loadXterm` / `xtermBundle` — see [`terminal/README.md`](terminal/README.md) and [`PROCESS.md`](terminal/PROCESS.md) |
| **`cloud/`** | *(M7, spec §13.6)* the UI behind the cloud gateway, inert locally: `session.ts` (signed out / access removed / workspace stopped; every loop stops), `hosted.ts` (`useHosted`, same-origin links, `openDashboard`: back to the dashboard without a second entry), `client.ts` (`/_/api/me`, restart, operations), `usage.ts` (banner levels, polling), `restart.ts`, `CloudBanner`, `SessionDialog`, `install.ts` — see [`cloud/README.md`](cloud/README.md) |
| **`git/`** | *(M7, spec §13.8)* Push and pull: `model.ts` (pure words and checks), `state.ts` (`useGit`, refresh, operation polling, `installGitTracking`), `flows.ts` (`pushFlow`, `pullFlow`), `PushButton` — see [`git/README.md`](git/README.md) |
| **`launcher/`** | *(M5, spec §11)* the agent launcher: `<AgentLauncher/>` (Claude Code / Codex / *(OpenCode)* OpenCode / Manual — only the CLIs the server lists, once loaded —, install help, launch progress, trust notes and OpenCode's model note, the *type the prompt* progress when OpenCode started without the first prompt), `state.ts` (`useLauncher`, `startAgent`, `quickStartAgent`, `refreshAgents`), pure `model.ts` (`launchPhase`, `installCommand`, `quickStartBlocker`, the remembered choice) — see [`launcher/README.md`](launcher/README.md) |
| `tutorial/` | the guide in the chat (its card: `panels/agent/GuideCard.tsx`) and the hands-on tour (spec §7.8) — see [`tutorial/README.md`](tutorial/README.md) |
| `help/` | `shortcuts.ts` (pure model: registry commands + static canvas keys / mouse gestures, platform formatting, search) + `ShortcutsDialog.tsx` (searchable, grouped, `<kbd>`, ⌘ on macOS, "Full reference" → docs) |
| `test/` | vitest setup, fixtures (`makeFakeApi`, `makeFakeWs`, data factories; *(M7)* `makeHosted`, `makeGitRemoteInfo`, `makeGitOperation`, `makeCloudMe`), `sourceLiterals.ts` (*(M7)* the UI's modules and their string literals, parsed with Vite's parser — for the guards that read the source), `mock-server.mjs` + `screenshots.mjs` (older mock-server screenshots; the real-server tool is `scripts/screenshots.mjs`) |

## The store

`useStore` (`state/store.ts`) holds every document as a `DocState` — `doc` (in memory), `base` (last
known disk version), `baseText?` (its file's text), `dirty`, `conflict`, `onDisk`, `diagnostics`, `file?`, `rewrite?`; graphs also
`past` / `future` / `lastEdit`. Beyond spec §7.2 it has:

| action | what |
|---|---|
| `updateGraph(name, fn, { coalesce?, history? })` | one edit; identical results are ignored; `history: false` amends the last step (pointer gestures) |
| `updateGraphs(edits, { amend? })` | several graphs as **one** undo step — undo / redo in any of them applies to all while none was edited since (custom ports on subgraph nodes) |
| `extractGraph(parent, next, child, childDoc)` | Ctrl+G as one undo step of the parent; undo removes the child (kept aside), redo restores it |
| `markForRewrite(kind, name)` | Save writes the doc even when it equals disk (`DocState.rewrite`; a repaired broken file) |
| `onBeforeSave(fn)` / `flushPendingEdits()` | editors with buffered text apply it before `save()` / `compile()` (use `useBeforeSave`) |
| `resolveConflict(kind, name, 'reload' \| 'keep')`, `refreshHistory()`, `dispose()` | conflicts, History, tests |
| `createGraph` / `renameGraph` / `createNodeType` / `renameNodeType` | return `false` for invalid names, *(M4)* names Windows cannot store (`nonPortableNameProblem`), and for names that differ only in letter case from an existing name, a folder or a pending delete (and for case-only renames) |
| `assets` · `noteAssets(infos)` · `forgetAssets(files)` | *(M3)* the files in `assets/` keyed by project path, from `/api/all`, WS `state` and uploads (noted at once, before the server's push); `null` = unknown (older server: no `missing-attachment` / `unused-asset`). The object keeps its identity while the content is unchanged |
| `compile(graph?)` | saves first when dirty, then `POST /api/compile`. *(M6)* The answer (the record as created: queued) only **adds** a compile the live stream has not shown yet — the WebSocket is another connection and can be faster (under load the agent's `compile start` came first, and merging the answer took the button back to *Queued…*) |
| `beginAssetGesture()` → `end()` · `isPendingAsset(file)` | *(M3)* an upload-then-attach gesture (`attachFiles`, `replaceAttachmentFile`, `createNodesForFiles`): files that appear in `assets` while one runs are *pending* — never `unused-asset`, never offered for clean-up — until it ends (which re-validates). Not reset by `setState(initial, true)`: tests end their gestures |

## How data flows

```
 REST (api/client.ts) ──▶ store.init(): GET /api/all + /api/history + /api/state
                            │
 WebSocket (api/ws.ts) ──▶ 'state' → store.server         'files' → reload clean docs / flag conflicts
                           'saved' → refresh history       'notification' → toast   'compile' → merge record
                            │
 components ◀── useStore(selector) ── actions: updateGraph(s)/undo/redo/save/compile/answerDialog/…
```

* Every document keeps `doc` and `base`; `dirty` = differs (or not on disk yet). Deletes and renames
  are pending until **Save** (one `POST /api/save` = one git commit).
* Undo/redo is per graph; edits sharing a `coalesce` key within 500 ms merge into one step. Pointer
  gestures are one step per gesture however long they pause (`history: false` amends). Edits that do
  not change the content (e.g. a 0 px "move") are ignored — no undo step, no re-render.
* **Save / Compile flush first**: `save()` and `compile()` run every `onBeforeSave` flusher, so text
  still being typed (graph Source view, Inspector draft fields, Welcome name, node type colour, the
  canvas port editor) is what gets saved.
* `validation` = `validateProject(in-memory docs, { assets })` + YAML diagnostics, debounced 100 ms.
  *(M3)* `unused-asset` is held back for pending files (above) and for files the **saved** version
  (`base`) of an edited, on-disk graph still references — the rule of Clean up and the server, so the
  Problems panel never calls a file unused that Undo can still bring back.
* External edits (the agent editing YAML): clean docs reload silently; a change is merged into a dirty graph when both
  fit (`mergeGraph`; one undo step and a toast); other dirty docs get `conflict: true` and a toast with **Reload / Keep
  mine**. Deletes and project settings can be in conflict too (`conflictsOf`). Saving (or compiling, which saves first)
  while something is in conflict asks **Overwrite / Cancel** first, so the agent's version is never replaced silently.
* **Safe saves** (spec §7.2): `save()` sends the file texts it is based on (`baseText`). On 409 `stale` it fetches, merges and
  sends again, at most three times, then leaves a conflict. It **throws `SaveConflictError`** and sends nothing while
  something is in conflict: code that saves calls `confirmOverwrite()` (`commands/overwrite.ts`) first.
  A clean doc deleted on disk waits `UNLINK_GRACE_MS` (1.5 s) before it goes: written back meanwhile it
  reloads with its tab, undo history and selection; removed, it emits `docRemoved { external: true }` and
  its tab stays open (not found) until the file comes back — still `activeGraph`, so code that acts on
  the graph (message context, quick prompts, Compile active graph) uses `liveActiveGraph()`
  (`state/selectors.ts`). Messages to the agent go through `sendToAgent` (`commands/builtin.ts`), which
  saves unsaved edits first (the agent reads the files), so the agent's edits reload instead of becoming
  conflicts; the message dialogs use `messageAgentInDialog`, which opens again with the typed text when it
  could not be sent (Overwrite cancelled, a failed save).
* Loading: the WebSocket connects as soon as the docs are loaded; whenever it (re)connects after a gap
  the store reconciles everything with `/api/all`, so file events missed while offline are caught up.
  A malformed `/api/all` shows the error banner with **Retry** instead of hanging.
* Previews live on their **own origin** (`ProjectInfo.previewBaseUrl`, another port). Build every
  preview URL with `previewBaseOf` / `latestPreviewUrl` (`state/selectors.ts`) and
  `compilePreviewUrl(record, base)`; opened from another machine (`--host 0.0.0.0`), a loopback
  preview host is swapped for the page's host.

## Workbench

Default layout (spec §7.1): Agent (the conversation) in its own column on the left, editor area (Welcome) in the
center with Problems|Compiles|History below it, Inspector over Preview|Explorer|Library on the right. *(M5)* Terminal tabs
(`terminal:<id>`) join the bottom group (next to the last terminal tab, wherever it was dragged); they
are rendered `always` (xterm keeps its screen while hidden) and come back after **Reset layout**. The layout is saved to
`localStorage["halugraph.layout.v1"]` (debounced) and restored on load; an invalid/unknown layout falls
back to the default. **View → Reset layout** rebuilds it (open editors are kept). The Preview panel is
rendered `always` (dockview), so the running app never reloads when its tab is hidden in a group; the
Workbench is memoized, so App re-renders cause no dockview layout.

Editor tabs: `graph:<name>`, `node:<name>`, `docs:<page>` (and *(M5)* the `terminal:<id>` panel tabs); opening an open editor focuses it (an open
docs tab is sent back to the page asked for through the `openDocs` event). Tabs show a dirty dot
(orange when the file changed on disk) that turns into a close button on hover; middle-click closes.
Panel tabs close via middle-click / right-click menu and reopen from **View**.

Browser storage keys: `halugraph.layout.v1`, `halugraph.theme`, `halugraph.tutorial.v1`,
`halugraph.explorer.v1`, `halugraph.library.v1`, `halugraph.library.recent.v1`,
`halugraph.inspector.sections`, `halugraph.graph.minimap`, `halugraph.graph.snap`, `halugraph.graph.thumbnails`, *(graphs by default)* `halugraph.graph.follow` (`'0'` = View → Follow the agent is off),
`halugraph.preview.device`, `halugraph.agent.draft`, *(tracked prompts)* `halugraph.agent.draft.keep` (`'0'` = the next message is left out of the stored conversation), `halugraph.push.conversation` (the destination confirmed for pushing it), `halugraph.problems.filters.v1`, *(M4)*
`halugraph.terminalShell.v1`, *(M5)* `halugraph.launcher.v1` (the agent choice per project root), *(chat first)* `halugraph.view.v1` (the view per project root) and
`halugraph.terminal.screenReader.v1`; *(M7)* `halugraph.scopes.v1` (the project scopes seen, cloud only) and
`halugraph.preview.enabled` (the Preview on / off, `'0'` = off). In the cloud the layout, Explorer, Library
recent, Agent draft and Preview on / off keys are per project and the tutorial, launcher and view keys per user
(`scopedKey`, `state/storageScope.ts`); a new key needs a decision in `STORAGE_KEY_SCOPES`.

## Commands & shortcuts

All actions are commands (`commands/builtin.ts`) — the menus, the palette and the global keys use the
same registry. `Ctrl` means Cmd on macOS.

| keys | command |
|---|---|
| Ctrl+S / Ctrl+Shift+S | Save / Save with message… |
| F5 or Ctrl+Enter | Compile the **main** graph (saves first); Run → Compile active graph and the "Compile this graph" buttons use `compileGraph(name)` |
| Ctrl+Shift+P or F1 | Command palette |
| Ctrl+P | Go to graph or node type (type `>` for commands) |
| Ctrl+N | New graph (browsers may reserve Ctrl+N — use File → New graph); File → **New app graph…** (`file.newAppGraph`, no key) starts with an App node |
| Ctrl+Shift+Y · Ctrl+Shift+M | Agent panel · Problems panel *(M5: the Agent panel moved from Ctrl+`)* |
| Ctrl+` · Ctrl+Shift+` | *(M5)* `view.terminal` (show the last terminal, open one when none; inside a terminal: back to the previous panel) · `terminal.new` |
| — | *(M5)* `terminal.screenReader` (*Toggle terminal screen reader mode*, palette and the terminal's right-click menu) |
| Ctrl+/ | Keyboard shortcuts (searchable list of every shortcut and mouse gesture) |
| Esc | Stop the tutorial (`help.stopTutorial`, hidden; only while it runs and focus is not in a text field, dialog / menu / list or an editor) |
| — | *(M3)* `attachments.attachFile` / `recordAudio` / `takePhoto` / `sketch` (palette and node menu; the one selected node), `attachments.cleanup` (File → Clean up unused attachments…), `graph.toggleThumbnails` (canvas toolbar) — no keys |
| — | *(M7)* `git.push` (toolbar **Push**, File → Push, the status bar `↑N`) and `git.pull` (*Pull and merge*, palette); cloud only (`Command.visible`): `cloud.publish` (File → Publish…, the toolbar's **Publish**; only where the gateway publishes, spec §13.13), *(zip)* `cloud.downloadZip` (File → Download project as .zip…; hosted pages only, a lazy chunk, spec §13.15), `cloud.dashboard` (File → Dashboard), `cloud.restartWorkspace` — no keys |

While typing in a text field / CodeMirror only Ctrl+S, Ctrl+Shift+S, F5, Ctrl+Shift+P and F1 work.
Inside a **modal key scope** (`MODAL_KEYSCOPE_PROPS` from `commands/keybindings.ts` — the sketch pad
and its popups, *(M5)* every terminal tab) no global command runs at all; the pad handles its own keys (`padKey`) and
`preventDefault`s the global ones so the browser's F5 / Ctrl+S / Ctrl+P never fire either.
Canvas keys (Delete, Ctrl+Z, Ctrl+C, Alt+arrows, Menu / Shift+F10 …) belong to the focused graph
editor (`editors/graph/keymap.ts`), not the global listener. `docs/user/keyboard-and-mouse.md` must
list every key of both (`panels/docs/content.test.ts`); keep the static lists in `help/shortcuts.ts`
in step with it.

Keyboard layouts: letters match the key *label* (`event.key`), so Ctrl+Z on a German keyboard is
Undo, never Ctrl+Y. The physical key (`event.code`) is only used when the label is not a Latin letter
(Cyrillic/Greek layouts, dead keys like `` ` ``, macOS Option characters, AZERTY digits). Browsers
reserve a few combinations (Chrome: Ctrl+N/T/W; Firefox: Ctrl+Shift+P) — use the menu or F1 there.

## Dialogs & notifications

* Agent/server dialogs (`server.dialogs`) are shown one at a time, oldest first, with a markdown body,
  optional text input (default placeholder *Type your answer…*) and buttons (last = primary).
  **Later** (or Esc) postpones one into the status bar badge ("1 question") and the Agent panel's
  *Open questions* (**Answer** shows it again) — work is never blocked. *(Agent says)* The chip follows the
  dialog's `kind` (`selectors.dialogKind`): **Agent asks** or **Agent says** (a message to read); postponed
  messages count apart (`waitingDialogs`: "1 question · 1 message"), are listed as *Messages to read* with
  **Read**, and the timeline says "You read it" for one acknowledged with its only button. *(assistants, spec §13.19)* What came
  through the user's assistant adds "via <name>": live from `LogEntry.via` / `answer.via`, restored from the stored entry.
* `showDialog({title, markdown, actions, input})` shows the same dialog locally and resolves with
  `{action, text}` (`action: ''` when dismissed).
* `notify(message, level, {title, actions})` → toast (bottom-right, max 5, auto-hide 6 s except
  errors, paused on hover) + the bell's history. *(chat first)* `source: 'agent'` or `inChat: true`: no toast while the
  plain chat is on screen and the page visible (spec §7.6). Toasts sit below dialogs and menus. The stack moves
  to the first free corner (bottom-left, top-right, top-left) while the tutorial card / spotlight
  (`useUi.toastAvoid`, hard) or controls marked with `{...toastAvoidProps}` (soft — the Compiles row
  actions; re-measured every 400 ms while toasts are up) sit under it (`notifications/toastPlacement.ts`).
  Errors are announced to screen readers as alerts, everything else politely (`role="status"`). A
  failing command shows its error *and* the server's hint (e.g. "Start it again with: halugraph <folder>").
* Quick open / command palette close first and then run the picked action, so an editor that
  focuses itself keeps the focus; other commands leave focus where it was (like VS Code).

## Develop

```bash
npm run dev                          # server + Vite dev server (proxy to the server; terminals work: scripts/viteTerminalToken.mjs copies the backend's token into Vite's page)
npx vitest run --project ui          # UI tests (jsdom); or: npx vitest run src/ui/<area>
node scripts/win-test.mjs --key <k> -- npx vitest run --project ui   # the same on real Windows (M4, from WSL)
npx tsc --noEmit -p tsconfig.json    # typecheck
npx vite build --outDir /tmp/hlg-ui  # production build check
node scripts/screenshots.mjs /tmp/hlg-shots           # visual QA: real server, every panel, dark + light
```

See [`AGENTS.md`](AGENTS.md) for the rules and contracts when changing this folder and
[`PROCESS.md`](PROCESS.md) for the workflow.
