# Architecture

How the pieces of halugraph fit together. The binding contracts are in [`spec.md`](spec.md); each area has
its own `README.md` (what it does), `AGENTS.md` (rules for changing it) and `PROCESS.md` (how work on it is
done) — linked from the repository map in [`../AGENTS.md`](../AGENTS.md). This page describes the state
after milestone M6 (M2: web UI, TypeScript app template, separate preview origin, seeded compile folders;
M3: node attachments — content-addressed `assets/`, uploads, the sketch pad, snapshots of attached files;
M4: Windows support — see [Platform layer](#platform-layer-m4); M5: terminal tabs and the agent launcher —
see [Terminal layer](#terminal-layer-m5); M6: the agent protocol over MCP — see
[MCP layer](#mcp-layer-m6); M7: cloud mode, many users on one host behind a gateway — see
[Cloud mode](#cloud-mode-m7); *(installers)* desktop packages, halugraph installed without a checkout — see
[Desktop packages](#desktop-packages-installers)).

```
        ┌─────────────────────────────────── browser ──────────────────────────────────────────────┐
        │ halugraph UI (src/ui) on http://127.0.0.1:4747/         Preview iframe / new tab         │
        │  zustand store ── REST (/api/*) ─┐   ┌─ WebSocket (/ws) ◀─┐   generated app on           │
        │  dockview workbench, graph       │   │ state/files/saved/ │   http://127.0.0.1:4748/     │
        │  editor, panels, commands,       │   │ notification/      │   (its OWN origin: no        │
        │  dialogs, toasts, tutorial       │   │ compile            │   API, UI or WebSocket)      │
        │  terminal tabs (xterm.js, lazy) ─┼───┼─ /ws/terminal/<id>?token= (PTY bytes + control)   │
        │  agent launcher                  │   │  /api/terminals*, /api/agents/* + token header    │
        └──────────────────────────────────┼───┼────────────────────┼───────┬──────────────────────┘
                                           ▼   │                    │       ▼
┌───────────────────────── halugraph server (src/server, one process per project) ──────────────────────┐
│ API listener :4747 (TCP) + agent socket (unix socket; Windows: named pipe) — the same Express app:    │
│   security guard (Host / Origin / Fetch Metadata / JSON; CORP; no framing of the UI)                  │
│   ├─ ProjectStore: graphs/, nodes/, .hlg (atomic writes, own-write tracking, save lock, case check)   │
│   ├─ AssetIndex (assets.ts): assets/ — streamed uploads, sniffing, listing; /api/assets routes        │
│   ├─ watcher: chokidar on the root (filtered), echo-suppressed, coalesced → 'files'                   │
│   ├─ Git: execFile only; add/commit/log scoped to the project folder when nested; commitPaths (init)  │
│   ├─ AgentBridge: event queue + FIFO long-poll waiters, presence, statuses, dialogs,                  │
│   │               agent diagnostics, notifications, log  ──▶ ServerState                              │
│   ├─ CompileManager: snapshot → <id>/input (+ attached files), seed copy of the app/, build/latest    │
│   ├─ instructions: the imperative text of every agent event (agent-aware waiting, M5)                 │
│   ├─ WebSocket hub: state on connect, coalesced state broadcasts (≤ 1 / 50 ms), relays                │
│   ├─ terminal/ (M5, TCP only + token): TerminalManager → PTY sessions (login shell / Git Bash) in the │
│   │            root, replay, kill trees; agent launcher (claude / codex / opencode, type the prompt)  │
│   ├─ mcp/ (M6, TCP + agent socket; never the preview): GET /mcp upgrade → session → MCP core → tools, │
│   │       resources, prompts — over the same AgentBridge / store / compiles / AgentOps as /api       │
│   └─ / (dist/ui, SPA; the page carries the terminal token) · /preview/* → 302 to the preview origin   │
│ preview listener :4748 (TCP, preview.ts): /preview/<id>/ and /preview/latest/ (agents/compiles/build) │
│ instance.json + $HALUGRAPH_HOME registry · start lock in the temp dir · graceful close                │
└──────────────▲───────────────────────────────────────────────▲────────────────────────────────────────┘
               │ HTTP /api: the agent socket (unix             │ (M6) GET /mcp, Upgrade: halugraph-mcp,
               │ socket), else TCP (TCP on Windows)            │ then MCP's stdio framing (JSON-RPC
               │                                               │ lines): agent socket / pipe, else TCP
 tools/cmd/halugraph-client                      tools/cmd/halugraph-mcp.mjs (M6: the project's relay —
 (python ≥ 3.8; sh launcher / .cmd)              Node ≥ 18, no dependencies, a byte pipe)
               ▲ Bash tool                                     ▲ stdio, started from .mcp.json /
               │                                               │ .codex/config.toml / opencode.json
                Claude Code, Codex or OpenCode agent (follows AGENTS.md, process/compile.md; the MCP tools when
                present, else the client) — in a terminal tab of the UI (a PTY of the server) or in the
                user's own terminal
                                                │ writes
                  agents/compiles/<id>/app (TypeScript) → tsc → vite build → agents/compiles/build/<id>
```

## Modules

### `src/shared` — the isomorphic model library

Pure TypeScript (no `node:*`, no DOM, only the `yaml` dependency), used by the server, the UI and — as JSON
— the python client. Public entry point `index.ts`. Details: [`src/shared/README.md`](../src/shared/README.md).

| file | role |
|---|---|
| `types.ts`, `api.ts`, `version.ts` | the data model, the HTTP/WS contract (typed additive responses), `HALUGRAPH_VERSION` |
| `names.ts` | name / node-id rules, id suggestions, `entityNameFromRelPath`, `defaultCategory`; *(M4)* `WINDOWS_RESERVED_NAMES` / `nonPortableNameProblem` (names Windows cannot store — the one rule of the server's 400 and every UI dialog) |
| `shellCommands.ts` | *(M4)* terminal commands per shell: `osFamilyOf(project, browserPlatform)`, the shells to offer, `quotePosix` / `quoteCmd` / `quotePowerShell`, `toGitBashPath`, `cdCommand`, `startAgentCommand`, `joinNativePath` — used by the UI's connect card and the server's “Start your agent” line |
| `links.ts` | `parseLink`, `formatLink` (canonical spelling), `resolvePortIndex` |
| `coerce.ts` | the JSON boundary: `coerceGraphDoc` / `coerceGraphNode` / `coerceNodeTypeDef` / `coerceHlgFile` |
| `yaml.ts` + internal `yamlRead.ts`, `yamlWrite.ts`, `fields.ts` | parse (never throws, diagnostics) / serialize (deterministic) graphs, node types, `.hlg` |
| `graph.ts` + `graphQuery.ts`, `graphClipboard.ts`, `graphExtract.ts`, internal `graphDraft.ts` | immutable graph operations (symmetric, canonical links), queries, copy/paste, extract-to-subgraph; `graphDraft` is the copy-on-write working copy behind every op |
| `graphEdit.ts`, `graphLayout.ts` | *(graphs by default)* the agent's graph edits (spec §3.5): `applyGraphEdit` applies a batch of operations to a whole project in memory, all or nothing; node positions without a DOM: `tidyLayout`, `placeNodes` |
| `customPorts.ts` | custom (per-instance) ports, spec §7.3: defined vs custom (derived from the node type / subgraph interface), generated names and descriptions, `addDescribedPort` / `editPort` / `setPortDescription` / `addWiredPort` |
| internal `subgraphs.ts` | the project call graph: reachability, users, cycles, dependencies |
| `attachments.ts` + internal `attachmentRules.ts` | *(M3)* node attachments (spec §12): asset names and paths (`sanitizeAssetName`, `assetFileName`, strict `isAssetPath`), `attachmentKind`, `acceptsMime` / `defaultAttachmentRole`, `suggestAttachmentName`, the ops `addAttachments` / `updateAttachment` / `removeAttachment` / `moveAttachment`, `nodeTypeForMime` (drop target), `referencedAssets` / `unusedAssets` / `looseAssetKey` (conservative "used"); `attachmentRules.ts` holds the normalization shared by the ops, the YAML reader and `coerce.ts` (`nameKey` = trimmed + NFC + lower case) |
| `validate.ts` | `validateProject` / `validateGraph` / `validateNodeType` → `Diagnostic[]` (codes: spec Appendix A.1; attachment codes when `ProjectContext.assets` is given) |
| `resolve.ts` | `resolveProjectGraph`: a graph with inlined node definitions, edges, interface and resolved subgraphs — what the agent compiles from; ports carry `custom: true` when custom; attachments carry file facts (invalid paths left out) |
| `graphMerge.ts` | *(safe saves)* `mergeGraph`: the user's and the agent's change of one graph brought together, or null (spec §7.2) |
| `conversation.ts` | *(tracked prompts)* the stored conversation's Markdown format (spec §6.7): `formatEntry`, `parseConversation` (tolerant, linear), `removeEntries`, the limits |
| `util.ts` | `deepEqual`, own-property lookup (`getOwn`, `defineKey`), deterministic `compareStrings` |
| `testHelpers.ts` (tests only) | seeded PRNG `makeRng`, `cpuMs` (CPU-time performance budgets; *(M4)* repeats `fn` until the thread clock moved ≥ 10 steps — Windows' clock ticks 15.6 ms), fixture builders, the invariant checker |

### `src/server` — one Node process per project

Two layers. Details: [`src/server/README.md`](../src/server/README.md).

| layer | file | role |
|---|---|---|
| core | `paths.ts` | layout constants, `findTemplatesDir` / `findUiDir`, safe path resolution (*(M4)* `isInside` / `safeJoin` take a `platform`: case-insensitive, both separators, drive / UNC / `\\?\`; no `:` or `\`), exact-spelling `existingEntityFiles`, `canonicalRoot` (Windows: on-disk case, subst / mapped drives keep their letter), `StoreError` |
| core | `fsutil.ts` | `atomicWrite` (*(M4)* rename / mkdir retried on Windows — `transientRetryDelay`; read-only attribute replaced like a 0444 file), `copyDir` (never `fs.cp`), `walkFiles`, `rmrf` (whole-tree bounded retry), `sha1`, temp-file detection, `Mutex` |
| core | `templates.ts`, `init.ts` | seed `templates/project` into a folder; git policy and initial commit (only the created files, `Git.commitPaths`) |
| core | `git.ts` | `Git`: init / commitAll (`removed` paths dropped from the index first; *(M3)* `leaveUntracked` keeps unreferenced uploads out) / commitPaths / tracked / head / log / toplevel / isIgnored via `execFile`; *(M4)* every call with `PORTABLE_CONFIG` (`core.safecrlf=false`, `core.longpaths=true`, `core.quotepath=false`), `executable` paths committed as 100755 |
| core | `store.ts` | `ProjectStore`: read / write / list / delete graphs, node types, `.hlg`; validate (with the asset listing as `ProjectContext.assets`); save (deletes → writes → partial `.hlg` merge → commit of the referenced assets, unreferenced uploads left untracked) under a lock shared with PUT / DELETE and asset clean-up; case-only collision 409s; own-write bookkeeping (`isLatestOwnWrite`, `isWriting`, `ownWriteVersion`); `removedSinceCommit`; `assetList` / `cleanupAssets` (conservative: loose matching, graph files with errors); server diagnostics |
| core | `assets.ts` | *(M3)* `AssetIndex`: `assets/` — uploads streamed to `agents/tmp/` while hashed, renamed into place under a lock (dedup, case-insensitive reuse), 413 / 507, the listing of content-addressed files with a facts cache, `pausePlacements` (a save's commit window), `remove`, `sweepStaleUploads` |
| core | `assetSniff.ts` | *(M3)* pure MIME sniffing from magic bytes (images, SVG / HTML / XML, PDF, fonts, archives, audio, video; text by extension), image size and audio / video duration; `isPassiveType` (served without the CSP sandbox) |
| core | `watcher.ts` | `watchProject`: chokidar → coalesced `FileChange[]`, own writes suppressed with an in-flight-aware re-check, polling on network / VM mounts (*(M4)* Windows: UNC / mapped / WSL paths, `windowsPollingReason`) or when forced; *(M3)* files directly in `assets/` → `onAssets` (the listing is re-read) |
| core | `instance.ts` | `util/instance.json` (incl. `previewPort`), socket path rule (`chooseSocketPath`: unix socket, *(M4)* Windows named pipe), `sameRoot` (case-insensitive on Windows), local-only liveness probe (`isLocalUrl`), `$HALUGRAPH_HOME` registry |
| core | `timestamp.ts`, `compiles.ts` | compile ids; `CompileManager` (snapshot incl. the referenced attachment files in `input/assets/`, records, lifecycle, `build/latest`, `latestBuild()`, `previousFor()`, seeded app folders — preparing / cancel / `close()`, `remove()`) |
| core | `conversation.ts` | *(tracked prompts, spec §6.7)* `ConversationStore`: the only writer of `agents/conversation/` — the user's choice in the clone's git config, a queue that no request waits for, a new file once git tracks the current one, retry, deletion |
| core | `seedCopy.ts` | `copySeed`: the previous compile's `app/` → the new compile's `app/` (copy-on-write clone, symlinks as symlinks — *(M4)* without the Windows symlink privilege: file links copied, folder links as junctions, dangling ones skipped, reported in `unlinked` —, exclusions, a bounded worker pool, abortable) |
| server | `bridge.ts` | `AgentBridge`: event queue + waiters, presence (counts only after hello / wait), statuses, notifications, log, agent diagnostics, dialogs; *(M6)* `AgentPresence.transport` (`cli` / `mcp`, set by every hello / wait), presence holds of open MCP pipes (`holdPresence`; the last one closing drops an MCP agent at once), waits withdrawn without activity (`cancel({activity:false})`), event texts per dialect (`enqueue(e, {mcpInstructions})`, `inDialect`), `answerUndelivered` (an answer that reached no one becomes an `answer` event exactly once), a `'log'` event |
| server | `instructions.ts` | the `instructions` text of every event and of `hello` (compile: type-check, then build; a seeded app is updated in place; references vs embeds when the graph has attachments); *(M6)* two dialects — `cli` (unchanged) and `mcp` (tool calls with JSON arguments, `MCP_PROCESS_NOTE`) — and `mcpServerInstructions` |
| server | `security.ts` | Host / Origin / Fetch Metadata / content-type guard (the raw `PUT /api/assets` upload is the one non-JSON mutation: no CORS-safelisted type), CORP header, 10 MB JSON parser (skipped for the upload), upgrade check (`checkUpgrade`: `/ws`, *(M5)* `/ws/terminal/*`, *(M6)* `/mcp`); *(M5)* `isTcpRequest` (fails closed), `isLoopbackHost` |
| server | `assetRoutes.ts` | *(M3)* `/api/assets`: `PUT` (streamed upload, 413 / 415 / 507, the refused body drained), `GET` (listing), `GET|HEAD /<file>` (inert serving: nosniff, CSP sandbox for anything but media / fonts, ETag, immutable caching, Range), `POST /cleanup` |
| server | `state.ts` | `HeadTracker` (cached HEAD sha), `UncommittedTracker`, `buildServerState` |
| server | `graphChanges.ts` | *(graphs by default, spec §5.5)* `GraphChanges`: the agent's graph changes as the user's cards show them, and their undo, which never costs later work |
| server | `http.ts` | `createApp`: every `/api/*` route (*(M5)* incl. the terminal routes), `/preview/*` → 302 to the preview origin, the UI with SPA fallback (deep paths → 302 `/`) and `frame-ancestors 'self'`; *(M5)* the terminal token injected into every UI page served over TCP (`no-store`); *(M6)* `createAgentOps` — hello, the compile lifecycle with its status and notifications, resolved graphs, agent diagnostics: one implementation for the routes and the MCP tools —, events queued with their MCP text, a plain `/mcp` request → 426 |
| server | `preview.ts` | `createPreviewApp`: the preview listener — builds, `latest`, the build index, 404 / 405 pages |
| server | `staticGuard.ts` | *(M4)* `isCanonicalRequest`: a static file (preview builds, the UI) is served only under its real name — no 8.3 short names, streams, trailing dots, device names or junctions on Windows |
| server | `platform.ts` | *(M4)* platform differences of transport and process: `rootKey`, `pipePath` / `isPipePath`, `stopSignals`, `userShell` / `userShellQuote` / `agentStartLine` (built on `src/shared/shellCommands.ts`), `reservedPort` / `deniedPortProblem` (Windows excluded port ranges) |
| server | `html.ts` | small self-contained HTML pages (UI not built, preview index and 404s), dark and light; *(M5)* `injectMeta` |
| server | `ws.ts` | `attachWebSocket`: `/ws` hub (leaves `/ws/terminal/*` upgrades to `terminal/routes.ts` and *(M6)* `/mcp` to `mcp/endpoint.ts`) |
| server | `server.ts` | `startServer`: composition root — lock, init, instance detection, stale upload sweep, API + socket + preview listeners (*(M4)* `claimTcp`: an answering port is busy on Windows; excluded ranges skipped; the agent socket or named pipe), wiring (`ProjectInfo.maxAttachmentBytes`, `platform`, *(M5)* `terminal`; `prepareTerminals`, the `TerminalManager` with the reaper, the token, the terminal WebSocket on the TCP server only, session changes → state broadcasts; *(M6)* `createAgentOps` once for both transports, the MCP hub on the TCP server and the agent socket, file / compile / asset / `.hlg` changes and server log lines → MCP notifications, `StartOptions.mcp` limits for tests), watcher, `close()` (*(M6)* `mcp.close()` after `bridge.shutdown()`) |
| server | `cli.ts`, `open.ts` | the `halugraph` command line (signal handlers before the first line; *(M4)* `stopSignals`, the per-shell start line; *(M5)* `--no-terminal`, `--allow-remote-terminal`, `HALUGRAPH_NO_TERMINAL`, `terminalLines` on stderr), opening the browser (*(M4)* `$BROWSER` `;` lists on Windows, `%` escaped for cmd.exe) |
| terminal | `terminal/` | *(M5)* integrated terminals and the agent launcher (spec §11; [README](../src/server/terminal/README.md)): `backend.ts` (PTY backend loader: `@lydell/node-pty` → `node-pty` → `pyhelper.ts` → unavailable; input back-pressure hooks), `shells.ts` (which shell, its environment), `stream.ts` (UTF-8 framing, OSC titles, replay ring buffer), `sessions.ts` (`TerminalManager`: sessions, replay, flow control, typed `initialCommand`, caps, kill), `killTree.ts` (process trees per OS, the Windows orphan sweep), `reaper.ts` (POSIX: ends the trees when the server is killed hard), `token.ts`, `config.ts` (on / off at startup), `routes.ts` (REST + `/ws/terminal/<id>`, the guard, `TerminalRoutePlugin`), `agents.ts` (CLI detection, the per-shell launch line, `agentLauncher()`) |
| mcp | `mcp/` | *(M6)* the MCP transport (spec §6.5; [README](../src/server/mcp/README.md)): `endpoint.ts` (`createMcpHub`: the `/mcp` upgrade on TCP and the agent socket, refusals, at most 64 sessions, resource change notifications, log forwarding, `close()`), `session.ts` (`McpSession`: socket ↔ framing ↔ core, the presence hold, the `initialize` deadline, the 64 MB output bound, shutdown), `framing.ts` (`LineDecoder`: lines split on `0x0A`, the 11 MB limit), `protocol.ts` (`createMcpConnection`: the hand-rolled JSON-RPC / MCP core — lifecycle, version negotiation, tools, progress, cancellation, `onDropped`, resources, prompts, logging), `schema.ts` (argument checks → -32602), `tools.ts` (the 30 tools — *(graphs by default)* `edit_graphs`, *(agent compiles)* `compile_request`, *(background tasks)* `task_*` —, `awaitWaiter`, result helpers, `mcpHint`, `agentNameFor`), `resources.ts`, `prompts.ts`, `waitCaps.ts` (the per-client caps, the env header), `testTransport.ts` (tests: an SDK `Transport` over the upgrade) |
| tests | `testSpawn.ts` | test-only `spawnNodeWatched`: a spawned server stops when the test runner dies (parent-watch); *(M4)* Windows: detached by default, `signalChild` sends a real Ctrl+C / Ctrl+Break, `forceKill` = `taskkill /T /F`, `removeTree` (≤ 10 s), `pythonCommand` |
| tests | `testSocket.ts`, `testWindows.ts` | *(M4)* test-only: a socket address per platform (a unique named pipe on Windows); 8.3 short names of real files (`shortNameOf`) for the static-guard tests |

Around it: `bin/halugraph.js` (launcher: bundled `dist/server/cli.mjs`, else sources via tsx),
*(M4)* `bin/halugraph.cmd` (the same for cmd.exe / PowerShell), `scripts/build.mjs` (Vite UI build +
self-contained esbuild server bundle — built on Linux, it runs on Windows Node), `scripts/dev.mjs` (server
from source + Vite dev server with proxy, project `.dev-project/`; on Windows it stops the server with
`POST /api/shutdown`), `scripts/make-wip.mjs` (wip builds, with the Windows launcher and README lines; *(M5)* refuses a build
without all PTY packages), *(M5)* `scripts/viteTerminalToken.mjs` (the dev server's page gets the backend's
terminal token), `scripts/build.mjs` also ships `@lydell/node-pty` and its six platform packages into
`dist/server/node_modules/`,
`scripts/screenshots.mjs` (visual QA: every panel and state in both themes against a real server),
*(M4)* `scripts/win-test.mjs` (run any command on real Windows from WSL, in a Windows-side checkout),
`scripts/test-py.mjs` (`npm run test:py` with a probed python on every OS) and
`scripts/repo-hygiene.test.ts` (the repository stays checkout-able on Windows / macOS).

### `src/ui` — the web UI

React 19, MUI 9, dockview-react 8, @xyflow/react 12, zustand 5, CodeMirror 6, built by Vite into
`dist/ui`. Details and the full folder map: [`src/ui/README.md`](../src/ui/README.md); contracts between
panels and editors: [`src/ui/AGENTS.md`](../src/ui/AGENTS.md).

| path | role |
|---|---|
| `main.tsx`, `bootstrap.ts`, `App.tsx` | entry, startup side effects (commands, keybindings, `store.init()`, dialog tracking, unsaved-changes guard, `window.__halugraph`), shell |
| `theme.ts` | MUI themes (VS Code Dark / Light Modern tokens, text-grade status colours), dockview theme variables |
| `api/client.ts`, `api/ws.ts` | typed REST client (`ApiRequestError`; *(M3)* `uploadAsset` with progress / abort over XHR and a non-safelisted content type, `listAssets`, `cleanupAssets`, `assetFileUrl`; *(M5)* `listTerminals` / `createTerminal` / `deleteTerminal` / `agentsAvailable` / `launchAgent` with the token header — a 403 re-reads the token from the server's page and retries once), `/ws` client with backoff reconnect |
| `state/store.ts`, `history.ts`, `equal.ts`, `guards.ts` | the zustand store (spec §7.2: per-graph undo, multi-graph steps `updateGraphs`, `extractGraph`, `markForRewrite`, beforeSave flush; *(M6)* the compile request's answer only adds a compile the live stream has not shown — `addRequestedCompile`), undo helpers, deep equality, response shape checks |
| `state/follow.ts` | *(graphs by default)* View → Follow the agent: the changed graph comes to the front, never while the user works |
| `state/workbench.ts`, `events.ts`, `selectors.ts`, `ui.ts` | workbench API, typed UI event bus (`addNode`, `revealNode`, `focusInspector`, `openDocs` …), derived data (preview URLs, presence, problems), local UI state (toasts, toast avoidance, dialogs, theme) |
| `state/customPorts.ts`, `dnd.ts`, `names.ts`, `newName.ts`, `useBeforeSave.ts` | custom-port actions shared by canvas and Inspector (subgraph mirror), drag-and-drop MIME types, case-insensitive name checks (*(M4)* and `portableNameProblem`: names Windows cannot store), the beforeSave hook |
| `state/terminalShell.ts` | *(M4)* the server's OS family and the remembered Windows shell (PowerShell / Command Prompt / Git Bash) for every copyable terminal command (`useTerminalShell`) |
| `state/attachments.ts` | *(M3)* the attachment actions everyone calls: `uploadAsset`, `attachFiles`, `replaceAttachmentFile`, `createNodesForFiles`, `filesFromDataTransfer`, `assetUrl` — one gesture = one undo step, uploads refused over the limit, cancellable, noted in `store.assets` at once, run as asset gestures (no `unused-asset` flash) |
| `attachments/` | *(M3)* `AttachmentsHost` (mounted once: viewer, capture dialogs, upload progress, sketch pad host, the window-level file drop guard), `Viewer` (+ `ImageStage`, `TextPreview`), `capture/` (record audio, take photo), `actions.ts` (commands, clean-up), `exclusiveMedia.ts` (one sound at a time), `duration.ts`, `uploads.ts`, `waveform.ts`, `model.ts` — [README](../src/ui/attachments/README.md) |
| `attachments/sketch/` | *(M3)* the sketch pad: pure model / history / input / render (damage-region repaint), `png.ts` (PNG chunks + iTXt), `file.ts`, `session.ts` (open / save / draw over), `SketchPad` (one modal-key-scope dialog), `SketchPadHost` — [README](../src/ui/attachments/sketch/README.md) |
| `layout/` | `Workbench` (dockview), panel registry and ids, default layout / zones / renderers, persistence, tabs, `MenuBar`, `StatusBar` |
| `commands/` | command registry + keybinding matching, built-in commands (incl. `compileGraph`), menus, the global key listener, command palette, quick open, fuzzy search |
| `editors/graph/` | the graph editor: `GraphEditor`, `GraphCanvas` (xyflow controlled from the store), toolbar, quick-add, context menus, bulk rewire, clipboard, Source view, node / edge components, `+` handles and `PortEditor`, pure modules (convert, layout, handles, keymap, selectionRemap, colors …); *(M3)* `nodes/Attachments.tsx` (badge, thumbnail, inline audio, sticky image), `attachmentsView.ts`, `attachmentActions.ts` (file drops and paste), `audioPlayback.ts` (the app-wide player) — [README](../src/ui/editors/graph/README.md) |
| `editors/nodetype/` | the node type editor: form, CodeMirror markdown fields, ports, usages, YAML tab, per-type undo |
| `panels/` | Explorer, Library, Inspector (+ `inspector/`, incl. *(M3)* `AttachmentsSection.tsx`), Problems (*(M3)* Open / Clean up… on attachment problems), Agent, Preview, Compiles, History, Welcome, Docs (+ one folder of pure models and parts each); *(M6)* `agent/transport.tsx` — how the agent is connected (`shownTransport`, `transportSentence`, `transportExplanation`, `<TransportNote/>`), used by the Agent panel, Welcome, the status bar and the menu bar's agent chip |
| `terminal/` | *(M5)* terminal tabs ([README](../src/ui/terminal/README.md)): `terminals.ts` (the tab manager — `ServerState.terminals` → `terminal:<id>` tabs, Ended after a restart, close / restart, `openTerminal`, `launchAgentTerminal`, screen reader mode), `TerminalView.tsx` (xterm + addons, modal key scope, find, menu, status strip), `TerminalPanel.tsx`, `connection.ts` (WebSocket, reconnect, 256 KiB input frames, debounced resize), `replayGate.ts`, `keys.ts`, `links.ts`, `theme.ts`, `token.ts`, `loadXterm.ts` / `xtermBundle.ts` (the lazy chunk) |
| `launcher/` | *(M5)* the agent launcher ([README](../src/ui/launcher/README.md)): `model.ts` (pure: statuses, install commands, remembered choice, `launchPhase`, `quickStartBlocker`), `state.ts` (`useLauncher`, `startAgent`, `quickStartAgent`), `AgentLauncher.tsx` — in the Agent panel, Welcome, Preview's empty state, the status bar and tutorial step 10 |
| `components/` | shared components: `NodeTypeIcon` (icons + colours for every type), `AgentConnectCard` (*(M4)* per-shell commands with a shell chooser on a Windows server; *(M5)* `embedded` = the launcher's Manual option), `CopyButton`, `cssColor`, `Markdown`, `Picker`, `ErrorBoundary`, `Logo` |
| `dialogs/`, `notifications/`, `help/` | markdown dialogs (server + local), toasts (placement, avoidance) and bell, the searchable shortcuts dialog |
| `tutorial/` | the guide in the chat and the 13-step hands-on tour in a scratch graph (pure engine, steps of both, geometry, overlay) — [README](../src/ui/tutorial/README.md) |
| `test/` | vitest setup, fixtures (fake API / WS, data factories), mock server and the older mock-server screenshot tool |

User documentation lives in `docs/user/*.md` (an index and 14 pages, *(M5)* `terminal-and-agents.md` among them) and is bundled into the Docs panel.

### Project template, agent client, tests

| path | role |
|---|---|
| `templates/project/` | seeded into every project: agent manual (*(M5)* §12 Codex, *(M6)* §13 MCP tools), `process/*.md`, 75 node types (8 with an attachment hint), 9 graphs, `assets/` (the example's sketch PNG and WAV + a README for artists), the Vite + TypeScript app template (`process/templates/vite-app`, typed `hlg-runtime.ts` 2.2.0 with `ctx.attachment`, a web app manifest), `.claude/settings.json`, *(M5)* `.codex/config.toml` + `.codex/rules/halugraph.rules`, *(M6)* `.mcp.json` (from `_mcp.json`), *(OpenCode)* `opencode.json` (MCP server, `"shell": "bash"`, permissions like `.claude/settings.json`, subagent limits) ([`templates/README.md`](../templates/README.md)) |
| `templates/example-assets.ts` | *(M3)* deterministic generator of the seeded example's `assets/` files (a sketch-pad PNG with its iTXt chunk, a WAV) — `npx tsx templates/example-assets.ts` |
| `templates/project/tools/cmd/halugraph-client` | the agent client (python ≥ 3.8, stdlib only); *(M4)* its first lines are its own sh launcher (finds a working python, converts Git Bash paths), `halugraph-client.cmd` next to it for cmd.exe / PowerShell; reference doc `tools/doc/halugraph-client.md` |
| `templates/project/tools/cmd/halugraph-mcp.mjs` | *(M6)* the MCP relay (Node ≥ 18, no dependencies): finds its project from its own location, trusts `util/instance.json` like the client, upgrades `GET /mcp` on the agent socket / pipe (else local TCP) and copies the bytes both ways; answers the handshake itself while halugraph is down, reconnects with backoff, replays the session and sends `list_changed`; reference doc `tools/doc/halugraph-mcp.md` (spec §6.5) |
| `templates/testPlatform.ts` | *(M4)* test helpers for the template tests on both OSes: Git Bash via `git --exec-path`, a command-verbatim `sh()`, `findPython()`, junctions, a `copyDir` that avoids `fs.cpSync` |
| `templates/*.test.ts` | template tests (seeding like init, validation against `src/shared`, spec tables, runtime, a real tsc + vite build, the compile procedure's commands and error tables — run through Git Bash on Windows; *(M4)* opt-in `toolchain-install.test.ts`: a real `npm install` of the agent toolchain; *(M6)* `mcp-relay.test.ts` — the relay against a fake halugraph (`mcpRelayHarness.ts`) — and `mcp-template.test.ts` — the MCP config files against spec §6.5, opt-in real `claude` / `codex` without a model; *(OpenCode)* `opencode.test.ts` — `opencode.json` against the spec literal, a schema subset and the §11.10 verdicts (`opencodeRules.ts`: OpenCode's matcher, copied with its MIT notice), opt-in a real `opencode` against a scripted fake model (`opencodeFakeModel.ts`)) |
| `client/tests/` | python unittest suite of the client (*(M4)* `test_launcher.py`: the sh / `.cmd` launchers with fake and real interpreters, real Git Bash / cmd.exe / PowerShell on Windows; `test_platform.py`) + `client-server.test.ts` (vitest, real server) ([`client/tests/README.md`](../client/tests/README.md)) |
| `client/client.integration.test.ts` | every client command against an in-process server, incl. a scripted fake-agent compile loop |
| `e2e/` | Playwright: `global-setup.ts` (UI build once per run; *(M5)* the leftover guard at teardown; *(M6)* `prepareRun`: a failed build leaves no temp folders), `fixtures.ts` (`hlg` fixture, tutorial invitation dismissed, *(M5)* `fakeAgents`), `project.ts` (harness, unit-tested in `src/server/e2e-project.test.ts`; *(M6)* `hlg.restart()`, `recordProcess`), `parent-watch.mjs` (servers stop when their runner dies; main thread only), *(M5)* `fake-agents/` (fake `claude` / `codex` / *(OpenCode)* `opencode` CLIs; *(M6)* `mcp-agent.mjs` + `mcp-agent-driver.ts`: a scripted MCP agent on the official client, through the project's relay — *(OpenCode)* also as OpenCode connects), *(OpenCode)* every server with the OpenCode guards (`worldEnv`), *(M6)* `transient.ts` (`recordTexts`: short-lived texts recorded in the page), one spec per panel plus `journey.spec.ts` / `tutorial-real.spec.ts` / *(M5)* `terminal.spec.ts`, `terminal-real-use.spec.ts`, `launcher.spec.ts` / *(M6)* `mcp-compile-loop.spec.ts`, `mcp-fake-agent.spec.ts` / *(OpenCode)* opt-in `opencode-tui.spec.ts` (the real OpenCode in a terminal tab, against a fake model) ([`e2e/README.md`](../e2e/README.md)) |

## Platform layer (M4)

halugraph runs on Linux, Windows and (untested) macOS from one code base. Platform differences are kept in
a few pure helpers that take the platform as an argument, so both variants are unit-tested on every OS;
everything else calls them. Binding details: [spec §10](spec.md#10-platform-support).

| concern | POSIX | Windows | where |
|---|---|---|---|
| agent socket | unix socket `util/halugraph.sock` (or the tmp socket), 0600 | named pipe `\\.\pipe\halugraph-<sha1(lower-cased root)[0:12]>`; nothing stale to delete | `platform.ts` `pipePath`, `instance.ts` `chooseSocketPath`, `server.ts` `listenSocket` |
| python client transport | the unix socket, else TCP | TCP only (a pipe `socket` is skipped); requests in a worker thread so Ctrl+C / Ctrl+Break interrupt `wait` | `tools/cmd/halugraph-client` |
| launching the client | `tools/cmd/halugraph-client` (its sh part picks python3 / python / py -3) | the same file in Git Bash (paths converted with `cygpath`, MSYS argument conversion off), `halugraph-client.cmd` in cmd.exe / PowerShell | template `tools/cmd/` |
| *(M6)* the MCP relay | `node tools/cmd/halugraph-mcp.mjs` (no shell) over the unix socket, else TCP | the same command, no `.cmd`; over the **named pipe** (unlike the python client), else TCP; instance.json's root compared ignoring case; exits on Ctrl+Break too | template `tools/cmd/halugraph-mcp.mjs` |
| launching halugraph | `node bin/halugraph.js` (shebang) | `bin\halugraph.cmd` | `bin/` |
| ports | EADDRINUSE → next port | also “something answers” → busy (no shadowing of wildcard listeners); excluded ranges (EACCES) skipped | `server.ts` `claimTcp`, `platform.ts` `reservedPort` |
| stopping | SIGINT / SIGTERM / SIGHUP | SIGINT (Ctrl+C) / SIGBREAK / SIGHUP (console closed); other processes use `POST /api/shutdown` | `platform.ts` `stopSignals`, `cli.ts` |
| commands for the user | `cd '<root>' && claude` | PowerShell / cmd.exe / Git Bash forms, quoted per shell | `src/shared/shellCommands.ts`, `platform.ts` `agentStartLine`, `AgentConnectCard` |
| file writes | rename | rename / mkdir / unlink retried ≈ 2.8 s on EPERM / EBUSY / EACCES; read-only attribute handled | `fsutil.ts` |
| paths | exact | containment case-insensitive, both separators, drive / UNC / `\\?\`; root in its on-disk case | `paths.ts` |
| names | — | device names and trailing dots refused on **every** platform | `src/shared/names.ts` |
| static files | express.static rules | one real name per file (8.3, streams, trailing dots, device names, junctions refused) | `staticGuard.ts` |
| git | `PORTABLE_CONFIG` flags everywhere; `.gitattributes` keeps LF | same; launchers committed 100755 without an executable bit | `git.ts`, template `_gitattributes` |
| watching | native, polling on network / VM mounts (`/proc/mounts`) | native on drives, polling on UNC / mapped / WSL paths | `watcher.ts` |
| symlinks in seed copies | symlinks | without the privilege: copies / junctions | `seedCopy.ts` |

The agent (Claude Code) runs its commands in **Git Bash** on Windows (its Bash tool), so the seeded
procedures stay POSIX shell commands; the seeded AGENTS.md §11 keeps it off the PowerShell tool.
*(OpenCode)* OpenCode too: the seeded `opencode.json` sets `"shell": "bash"`, and halugraph's terminals set
`OPENCODE_GIT_BASH_PATH` to the Git Bash they found (`terminalEnv`), so OpenCode never falls back to WSL's
`bash`.

Verification runs on real Windows from WSL: `scripts/win-test.mjs` syncs the working tree to a
Windows-side checkout per `--key`, installs with Windows Node and runs any command there (cmd.exe or Git
Bash; `--playwright` for e2e). Test harnesses are Windows-aware (`src/server/testSpawn.ts`,
`e2e/parent-watch.mjs`: detached servers, real console Ctrl+C, `taskkill`, bounded removals).

## Terminal layer (M5)

Terminal tabs are real shells on the server's machine, in the project root, shown with xterm.js; the agent
launcher starts Claude Code, Codex or *(OpenCode)* OpenCode in one. A terminal is code execution as the user, so every way in is
guarded several times. Binding details: [spec §11](spec.md#11-integrated-terminal--agent-launcher-m5--implemented).

```
 browser (UI origin only)                                 halugraph server (one process)
 ┌───────────────────────────────┐                        ┌─────────────────────────────────────────────────┐
 │ terminal/terminals.ts         │ POST /api/terminals    │ security guard (Host / Origin / Fetch Metadata) │
 │  tab manager ◀── state.       │ DELETE /api/terminals/ │ terminalGuard: TCP only (404) → token (403) →   │
 │  terminals (/ws state)        │ ──────────────────────▶│   available? (503; not for /api/agents/*)       │
 │ launcher/ ── POST /api/agents/│ x-halugraph-terminal-  │ agents.ts: find claude / codex / opencode (PATH,│
 │  launch, GET …/available      │ token (from the page's │   --version, model?, 10 s cache) → createSession│
 │ TerminalView (xterm, lazy)    │ <meta>; 403 → re-read) │   ({initialCommand}) · TerminalManager ─ change▶│
 │  connection.ts ◀────────────▶ │ /ws/terminal/<id>      │   state broadcast (ServerState.terminals)       │
 │  binary = PTY bytes,          │  ?token=  (TCP only)   │  session: PtyProcess (backend.ts)               │
 │  text = control (resize,      │                        │    @lydell/node-pty / node-pty / python helper  │
 │  replay start/end, exit,      │                        │    ConPTY on Windows; login shell / Git Bash    │
 │  title); input ≤ 256 KiB      │                        │  replay ring buffer 1 MiB · flow control ·      │
 │  frames; replayGate drops     │                        │  input back-pressure · kill tree (killTree.ts)  │
 │  query answers in replays     │                        │  reaper.ts (POSIX hard kill) · orphan sweep (W) │
 └───────────────────────────────┘                        └─────────────────────────────────────────────────┘
       the preview origin and the agent socket / pipe never reach any of it
```

* **Startup**: `prepareTerminals(host, {enabled, allowRemote})` decides once — off with `--no-terminal`,
  off for a non-loopback host without `--allow-remote-terminal`, else the backend loader (lazy
  `createRequire`: from the bundle it finds `dist/server/node_modules/@lydell/…` first) → `TerminalManager`
  (with the reaper on POSIX) + a fresh 32-byte token → routes on the TCP app (`createApp({terminals})`) and
  `attachTerminalWebSocket` on the TCP server only → `ProjectInfo.terminal` → the CLI prints a WARNING or
  the reason on stderr.
* **Open a terminal**: `` Ctrl+` `` / View → Terminal / *Open a terminal* → `newTerminal()` → `POST
  /api/terminals {cols, rows}` (with the token) → `resolveShell` + `terminalEnv` → `backend.spawn` in the
  root → `TerminalInfo` → `'change'` → a state broadcast → the tab manager adds `terminal:<id>` →
  `TerminalView` loads xterm (once) and opens `/ws/terminal/<id>?token=` → attach: replay (empty) → live
  bytes both ways; resizes are debounced and never equal.
* **Launch the agent**: launcher Start → `launchAgentTerminal(cli)` → `POST /api/agents/launch` →
  detection (cached, re-checked before a 409) → `createSession({kind:'agent', initialCommand})` → the
  login shell starts → first output + 200 ms quiet → the server types `claude "Read AGENTS.md and strictly
  follow it."` (quoted and program word chosen for that shell; *(OpenCode)* `opencode --prompt "…"`, or plain
  `opencode` while no model is set up — `opencodeModelSetUp`, checked again at launch; the UI then shows the
  prompt to type) → the agent CLI asks its trust question once (answered in the tab; OpenCode asks none and
  loads `opencode.json`) → it runs `hello --name …` → presence → the launcher shows *connected*.
* **Reload / second tab**: the page reloads → the state lists the sessions → tabs come back → each attaches
  → `replay start` + the whole buffer (≤ 64 KiB frames) + `replay end` (+ `exit` for an ended session) →
  the replay gate drops xterm's answers until xterm has parsed the replay.
* **Server restart with the page open**: the WebSocket drops → the UI reconnects with backoff → the new
  server has new ids and a new token: tabs whose sessions are gone stay **Ended** (pid changed); Restart
  → `POST` → 403 with the old token → the API client re-reads `GET /`, takes the new token, retries.
* **Paste flood**: input frames ≤ 256 KiB → `session.input` → over 1 MiB pending → the WebSocket is paused
  (TCP pushes back to the browser) until below 256 KiB; output over 1 MiB unsent to a client pauses the PTY.
* **Close / shutdown**: `DELETE` or `close()` → the session takes no input → POSIX: collect the tree, SIGHUP
  + SIGCONT, SIGKILL after 800 ms; Windows: list the console's processes, `taskkill /T /F` the tree, end
  the rest, close the pseudo console, then the orphan sweep (background after DELETE; awaited ≤ 2.8 s on
  shutdown) → sockets closed with 1000 → `'change'`. A server killed hard: the reaper (POSIX) ends the
  registered trees when its stdin pipe closes; on Windows the pseudo consoles die with the server.
* **Dev mode** (`npm run dev`): Vite serves `index.html`; `scripts/viteTerminalToken.mjs` copies the
  backend's token tag into it (cached per backend pid).

## MCP layer (M6)

The agent protocol of §6 is also served over the Model Context Protocol, so Claude Code, Codex and
*(OpenCode)* OpenCode see halugraph's operations as their own tools. It is a **second adapter, not a second implementation**: every
tool calls the function the HTTP route of its client command calls. Binding details:
[spec §6.5](spec.md#65-mcp-transport-m6--implemented); the server side in full:
[`src/server/mcp/README.md`](../src/server/mcp/README.md).

```
 agent CLI (Claude / Codex / OpenCode)  project folder                halugraph server (one process)
 ┌───────────────────────────┐   stdio  ┌──────────────────────┐      ┌───────────────────────────────────────────┐
 │ MCP client                │ ───────▶ │ tools/cmd/           │ GET  │ endpoint.ts: /mcp on TCP + agent socket   │
 │  .mcp.json / .codex/      │ ◀─────── │  halugraph-mcp.mjs   │ /mcp │  checkUpgrade + no Origin / Sec-Fetch-*,  │
 │  config.toml / opencode.  │ JSON-RPC │  (the relay: a byte  │ ───▶ │  ≤ 64 sessions → 101                      │
 │  json: `node tools/cmd/   │  lines   │  pipe; offline hand- │ 101  │ session.ts: framing (11 MB lines) ↔       │
 │  halugraph-mcp.mjs`       │          │  shake, reconnect,   │ ◀─── │  protocol.ts (JSON-RPC, lifecycle, tools, │
 └───────────────────────────┘          │  replay, -32000)     │      │  progress, cancel, resources, prompts)    │
                                        └──────────────────────┘      │ tools.ts / resources.ts / prompts.ts      │
                                          util/instance.json ─▶ which │   └▶ AgentBridge · ProjectStore ·          │
                                          socket / url to use         │      CompileManager · AgentOps (http.ts)  │
                                                                      └───────────────────────────────────────────┘
```

* **The relay** is seeded into every project and frozen there, so the server's MCP implementation can move
  on: it never interprets the protocol beyond request ids, the handshake and subscriptions (for a replay).
  The server keeps negotiating every version of `MCP_PROTOCOL_VERSIONS` and uses 503 only for “retry
  later” (shutting down, 64 connections open): the relay retries a 503 and reports any other refusal as
  "halugraph may be older".
* **Connect**: the CLI starts the relay in the folder the agent was started in → the relay finds its
  project from its own path → reads `util/instance.json` (a small regular file naming this project, a live
  pid) → `GET /mcp` + `Upgrade: halugraph-mcp` on the agent socket / named pipe, else local TCP, with
  `x-halugraph-mcp-env` (the CLI's timeout settings) → `endpoint.ts` checks and answers `101` → an
  `McpSession` owns the socket → the client's `initialize` negotiates the version; its `clientInfo.name`
  and the env header fix the cap of blocking calls (`waitCaps.ts`).
* **Greet and wait**: `hello` → `AgentOps.hello(name, 'mcp')` (presence, transport `mcp`, the log line,
  instructions in the MCP dialect) and the session takes a presence hold → `wait_for_event` →
  `bridge.wait(ms, {alive, transport: 'mcp', name})` → `awaitWaiter`: progress every 15 s, the cap, a
  cancel or a closed pipe withdraws the waiter → the event is returned as `bridge.inDialect(event, 'mcp')`
  in `structuredContent` (+ its text). A result that cannot be delivered runs `ctx.onDropped`: the event
  goes back to the front of the queue — the same queue the HTTP long-poll uses, so both transports may wait
  at once.
* **Questions**: `ask_user` → `createDialog` + a dialog waiter (capped like a wait) → the UI answers → the
  waiter gets it; cut short → `pending`, the answer becomes an `answer` event. An answer whose waiters all
  failed to deliver it is queued once (`bridge.answerUndelivered`).
* **Changes**: store / watcher file changes, compile records, the asset listing, `.hlg` → `McpHub` →
  `notifications/resources/updated` for subscriptions matching by meaning, `list_changed` when things
  appear or disappear; server log lines → `notifications/message`.
* **Quit, restart, shutdown**: the CLI closes the relay's stdin → the relay exits → the session ends
  (everything in flight cancelled, the hold released; the last hold of an MCP agent → disconnected at
  once). Server shutdown → `bridge.shutdown()` answers blocked waits with `shutdown` → `mcp.close()` lets
  in-flight answers out (≤ 1 s) and ends the sockets (≤ 1 s more) → the relay fails what is still in flight
  with -32000, answers the handshake itself and retries (250 ms … 5 s) → the server starts again → the relay
  replays the session with private ids and sends the three `list_changed` → the agent says `hello` again
  (or just waits: a known client names the agent, whatever it says).
* **Tests**: the official `@modelcontextprotocol/client` (a devDependency, never imported by product code)
  drives the server in-process (`integration.test.ts`), through the seeded relay (`relay.test.ts`), the relay
  against a fake halugraph (`templates/mcp-relay.test.ts`) and the whole loop in the browser
  (`e2e/mcp-compile-loop.spec.ts` with `e2e/fake-agents/mcp-agent.mjs`).

## Cloud mode (M7)

The same product for many invited artists on one internet host (spec §13): they sign in with GitHub and each
gets an isolated **workspace** (a Docker container with their own disk image) that runs the unchanged §5 server
per project. Local mode is untouched; cloud mode is a second binary, `halugraph-cloud` (`bin/halugraph-cloud.js`
→ `src/cloud/cli.ts`, bundled as `dist/server/cloud.mjs`). The first deployment is ornio
([`deploy/ornio/README.md`](../deploy/ornio/README.md), the operator runbook).

```
 browser ── https ──▶ Cloudflare (halugraph.com, *.<preview_domain>; Full (strict), Authenticated Origin Pulls)
                         │ https + the operator's origin-pull client certificate
                         ▼
                      Apache (vhosts; sets X-Halugraph-Client-IP from CF-Connecting-IP)
                         │ HTTP + WebSocket over unix:/run/halugraph/gateway.sock
 ════════════ trust boundary 1: the internet ═══════════▼═══════════════════════════════════════════════════
  gateway  (src/cloud/gateway, src/cloud/auth; user halugraph, NOT in the docker group, never runs user code)
    request checks (exact Origin, JSON, Fetch Metadata, no CORS) · login + ACL + sessions · rate limits ·
    dashboard (src/dashboard) and the UI's files · routing (/<login>/<slug>/…) · response policy · previews ·
    operations · audit log
        │ one JSON line per verb over /run/halugraph-wsd/wsd.sock          │ HTTP + WebSocket to <ip>:7070,
        ▼ (fixed verbs, ids it issued)                                       │ x-halugraph-workspace-key
 ═══ trust boundary 2: privilege ═══                                          │
  wsd  (src/cloud/wsd; root, no network listener)                            │
    Docker Engine API · loop images (fallocate, mkfs, e2fsck, losetup,       │
    mount) · statfs · iptables · the GitHub App key · push / pull jobs       │
        │ creates / stops                                                    │
        ▼                                                                    ▼
 ═══ trust boundary 3: user code (every workspace is hostile) ═══════════════════════════════════════════
  workspace container hlg-ws-<n>: own uid, own /28 network, own 50 GiB ext4 image at /home/artist,
  read-only root, no capabilities, cgroup limits under halugraph-ws.slice
    supervisor (src/cloud/workspace; :7070) ── /p/<slug>/* ──▶ project server (the §5 server, hosted mode)
                                            ── /pv/<slug>/* ─▶ its preview listener
    terminals, agents (claude / codex / opencode), git, npm, compiles, the MCP relay — all inside
  job container hlg-job-<n>-<k>: one push / pull / import; no volume; the token on stdin; removed afterwards
```

**Components.**

| component | where | runs as | does |
|---|---|---|---|
| gateway | `src/cloud/gateway/*`, `src/cloud/auth/*`, `src/cloud/config.ts` | `halugraph` (systemd socket from Apache) | everything web-facing; asks wsd for anything privileged, reaches a workspace only over TCP with its key |
| dashboard | `src/dashboard` → `dist/dashboard` | the browser | `/<login>/` and `/_/admin/`; talks only to `/_/api/…` (`CLOUD_ROUTES`) |
| wsd | `src/cloud/wsd/*`, `src/cloud/job/*` | root | the only privileged component; fixed verbs (`ensure_workspace`, `stop_workspace`, `usage`, `job`, `firewall_check` …); never connects to a workspace, never `docker exec` |
| supervisor | `src/cloud/workspace/*` | the user, inside the container | project lifecycle (create, rename, trash, start ≤ `max_running_projects`), proxies `/p/` and `/pv/`, activity, bundles, *(zip)* the `.zip` stream and import (`projectZip.ts`, `zipImport.ts`, the codec `src/cloud/zip/`) |
| project server | `src/server` with `StartOptions.hosted` | the user, inside the container | the §5 server unchanged, plus `ProjectInfo.hosted`, the public preview URL (for the artist's browser), its own preview listener for the agent (`hosted.localPreviewBaseUrl`, `http://127.0.0.1:<previewPort>/preview/`: the agent texts and the API listener's `/preview*` redirect name it), a bundle as pull source |
| job | `src/cloud/job/job.ts` | nobody (65534) in a fresh container | one `git fetch` / `git push` with an installation token for one repository |
| process backend | `src/cloud/wsd/local.ts`, `src/cloud/testing/*` | the developer | no Docker, no root: the supervisor and jobs are child processes; `halugraph-cloud dev` and every test |

**Trust boundaries.** (1) Everything from the internet is checked by the gateway before routing: identity
comes from the session cookie alone (`__Host-` cookies, 72 h idle / 14 days absolute), access to `/<login>/…`
is decided before any workspace is contacted, and only the owner may open it (admins included get 404). (2) The
gateway holds no host privilege: Docker, loop devices, the firewall and the GitHub App key are behind wsd's
socket, and wsd checks a push itself (the user token's owner and push permission) before minting a token, so a
compromised gateway cannot push for anyone without a live session. (3) Everything a workspace sends is
untrusted: no privileged process opens a path inside a user's volume or runs git on a user's repository; the
gateway drops every response header outside an allowlist, turns any 3xx into 502, and serves the UI's HTML,
JS and CSS from its own install (`/_/ui/<version>/`) — never from a workspace. No secret enters a workspace that
is not the user's own; the kernel bounds every resource (cgroups, one fixed-size filesystem, the `HLG-*`
iptables chains).

**The request path** (`GET /skmp/my-synth/api/graphs`): Cloudflare → Apache (client IP header) → gateway: host
check (`halugraph.com`, else a preview host, else 421) → `parseCloudPath` (strict first two segments) → request
checks → session → owner check → rate limit → workspace manager: running? (else start it through wsd with
admission — capacity, memory, disk — and answer "Starting your workspace…" / 503 `Retry-After: 2`) → project
server running? (else start it through the supervisor) → proxy to `<ip>:7070/p/my-synth/api/graphs` with the
workspace key and an allowlist of request headers, body streamed with size limits → the response policy
(allowlisted headers, JSON only for `api/…`, `nosniff`, `no-store`) → the browser. The project page itself
(`GET /skmp/my-synth/`) is the gateway's own `index.html` of the workspace's version with the terminal token and
the storage scope injected, under the strict CSP; WebSockets are upgraded after the same checks and piped
frame for frame (pings every 30 s, closes 4401 / 4403 / 4503). Previews (`https://<id>.<preview_domain>/…`) are
GET / HEAD only, never start anything, and keep the app's own headers except cookies and service workers.

**The preview path** (`GET https://<id>.<preview_domain>/preview/latest/`, spec §13.7 Preview access): rate limit →
canonical host → method → the callback `/_/preview-auth` → a service-worker script gets the fixed retiring worker
(at any other path, `/_` included) → path (every `/_` path is the gateway's: the denied page, else 404) → a foreign
subresource gets 401 → the **preview access cookie**: one HMAC and a JSON parse per distinct value (a verified value
is remembered), `p` = the host's id, not expired, the session alive (an in-memory map, the session store read at most
once a minute per session, `onEnded` marks it at once), `UserStore.ownPreview` (one `stat` of the owner's profile)
and the ACL. Without a valid cookie the request is answered **before any lookup**, the same for every
well-formed id: a navigation starts a **hand-off** — 302 with a signed state cookie to the main site's
`/_/preview-handoff`, which knows the session and checks the owner (another user, admins included: 404) → 302 with a
single-use 60 s token bound to that state cookie → the preview host's callback sets the access cookie
(`SameSite=None; Partitioned`, 12 h, renewed by `Set-Cookie` while the session lives) → 302 to the build; anything
else gets 401. In a cross-site Preview frame that carried no session, the hand-off rests on a main-site page and the
UI completes it (`POST /_/api/preview-handoff`). With a cookie: asleep → 503, else the proxy to `/pv/<slug>/…`
(never a `Cookie` header), and every answer is `private, no-store`, `Cross-Origin-Resource-Policy: same-origin`,
`no-referrer`.

**The job path** (Push): the UI's `POST /skmp/my-synth/api/git/push` is served by the gateway itself
(`gitRoutes.ts`): it needs the session's in-memory GitHub user token (else `auth-required`, one-click
re-authorization) and the project's target → asks the supervisor for the branch (validated) and a
`git bundle` of it (streamed, ≤ 2 GiB) → `wsd job {kind: push, …, userToken}` + the bundle → wsd verifies the
user token against GitHub, mints an installation token for that one repository (≤ 1 h), runs a job container
with the token and the bundle on stdin → the job fetches the bundle into a fresh bare repository
(`transfer.fsckObjects`) and pushes with no hooks, no user config, no credential helper → one JSON result line
→ wsd revokes the token and audits → the gateway records `refs/remotes/github/<branch>` in the workspace. Pull
and import run the same job the other way (a bundle out of the job, into the supervisor, merged by the project
server under its save lock). User-controlled git metadata never reaches a process that holds a token.

**The archive paths** *(zip, spec §13.15; cloud only — `cli.mjs` holds no `src/cloud/` module, the UI's dialog is a
lazy chunk only hosted pages import)*. **Download .zip**: the dashboard's ⋮ or the project page's File menu →
`POST /_/api/projects/<slug>/download/check` → the gateway makes the workspace ready and asks the supervisor
(`zipCheck`: two `git ls-files` listings, `lstat` only, the history's allowlist, `agentFilesCheck`), keeps only the
fields `asZipCheck` accepts and remembers the answer 10 minutes → `POST …/download {history}`: the limits on that
answer, the stream slots (2 per user, 6 in all), the hourly `download` bucket, a **peek** at `download-bytes`, the
audit start line → a single-use 60 s token bound to the session → the browser navigates to `GET
/_/api/downloads/<token>` (a download, never `fetch` + Blob) → the gateway streams the supervisor's `POST
/control/projects/<slug>/zip` (`projectZip.ts` → `src/cloud/zip/write.ts`: one top folder, the working tree as git
sees it, the `.git` allowlist with a rewritten `config` and no hooks, the end record last) as an attachment under
`sandbox; default-src 'none'`, **never parsing it**: it counts bytes, cuts on silence, a throughput floor, 6 hours, the
content limit + 512 MiB and the budget, which it **charges** with what it sent (every 64 MiB and at the end), so the
workspace's numbers never decide the cost; a cut destroys the response (no valid end record). **New project →
Upload a .zip**: `POST /_/api/projects {upload: {file, bytes}}` → an operation that starts the workspace, probes
`GET /control/zip`, then sets `uploadUrl` → the browser's raw `PUT /_/api/operations/<id>/upload` (the second
exception to "mutating requests are JSON") is counted and streamed, never buffered, into `POST /control/uploads` (a
0600 file in `~/.halugraph-tmp/upload-*`) → `POST /control/projects/zip` (`zipImport.ts`, in a staging folder
`~/projects/.upload-<slug>-<hex>` under the slug's lock): `openZip` decides every rule from the central directory and
the local headers before a byte is written, the layout finds `.hlg`, `extract.ts` writes only through folders it made
itself (`O_EXCL | O_NOFOLLOW`), ignored files and `node_modules` are left out, an uploaded `.git` is never used as a
repository — its loose objects and packs go into a fresh `git init --template=` through `cappedGit` (2 GiB address
space, the OOM killer's first pick), refs and HEAD are written by halugraph, `fsck --strict` and HEAD's tree checked —
→ the agent-files record when its agent files differ → renamed into place; the gateway turns the structured
refusals and warnings into its own sentences (`src/shared/zipText.ts`). The hosted launcher reads the record through
`HostedStartOptions.agentFiles` and shows its note until **Hide this note**.

**Development and tests.** `halugraph-cloud dev` (`src/cloud/dev.ts`, `npm run dev:cloud`) starts the fake
GitHub (`src/cloud/testing/fakeGithub.ts`, with smart HTTP) and a gateway with the process backend on
`http://hlg.localhost:<port>/`, previews on `http://<id>.hlgpv.localhost:<port>` (another site, like production; with
`--preview-same-site` on `<id>.hlg.localhost`, the same site, like ornio), users alice (admin) and bob; `--brand <dir>` shows it in a brand pack's name and look. The gateway, supervisor and wsd tests run against fakes of each other's side
(`src/cloud/contracts.ts`); a fake Docker Engine records wsd's requests; e2e specs in `e2e/cloud/` drive real
browsers through the harness. What needs Docker, loop devices or the real network runs only on ornio, opt-in
(spec §13.11).

## Desktop packages (installers)

halugraph can be installed without a checkout (spec §14). The packages hold **only halugraph** — the same tree as a
checkout's built files (`bin/`, `dist/server/cli.mjs`, `dist/ui/`, the PTY prebuilds of one OS, `templates/`) plus a
`desktop/` folder of launchers and templates — so `findTemplatesDir` / `findUiDir` work unchanged, and a server
started from an installed copy is the same program as from a checkout. Node.js, git, Python and the agents are
checked and linked, never installed.

```
 dev machine (never ornio)                                  ornio                          a user's computer
 npm run build ─▶ npm run package ─▶ npm run sign-release ─▶ release.sh ─▶ gateway ─────▶ setup.exe / install.sh
                  scripts/package.mjs  (the owner, at a      downloads     /_/download,      │
                  zig: halugraph.exe   terminal: the         --check       /_/dl/…,          ▼
                  makensis: setup.exe  release key)          (step 1)      /install.sh   <B>/versions/<R>/  current
                  tar+gzip: 3 archives                                                   <B>/halugraph(.exe)  ─┐
                  dist/downloads/latest.json(.sig)                                       install.json          │
                                                                                                               ▼
                                     the icon ─▶ launcher ─▶ node <B>/versions/<R>/bin/halugraph.js --desktop
                                                              picker ─▶ classifyFolder ─▶ startServer ─▶ browser
                                                              update --auto (daily, detached) ─▶ versions/<R2>/
```

* **Shared rules** (`src/shared/desktop.ts`, pure): the dependency table, every text (`DESKTOP_TEXT`,
  `DOWNLOADS_TEXT`), install paths per platform (`installPaths`), the manifest and signature formats
  (`parseManifest`, `parseSignatureLine`, `keyIdOf`), templates (`renderTemplate`, `installTimeValues`, the quoting
  of sh / Desktop Entry / NSIS / cmd), `updateDue`, `idleStep`; `src/shared/releaseKeys.ts` holds the trusted public
  keys. Spec tables are parsed against them (`desktop.test.ts`).
* **Node side** (`src/server/desktop/`): `install.ts` (what an install folder is, `install.json`, `current`,
  `appDir`), `classify.ts` (the folder rules), `flow.ts` (`--desktop`: logs, the login-shell PATH of `shellEnv.ts` in
  parallel with the picker of `picker.ts`, the verdict, the dialogs of `dialogs.ts`, the start, `recent.ts`),
  `startPage.ts` (the browser fallback when no native picker exists), `detach.ts` (`--detach`, POSIX), `idle.ts` (the
  30-minute stop), `deps.ts` (`halugraph check`, `GET /api/dependencies`), the updater `update.ts` with `lock.ts`,
  `manifest.ts`, `unpack.ts` (the system `tar`) and `versions.ts` (switch, stable files, clean-up), and
  `commands.ts` (`check`, `update`, `uninstall`, `stop --all --app-under`). `cli.ts` reaches the heavy parts through
  `hooks.ts` (tests inject fakes there); `instance.json` records `app`, the canonical app folder.
* **Native and shell parts** (`packaging/`): `windows/launcher.c` → `halugraph.exe` (a GUI-subsystem launcher that
  also is the folder picker, the dialogs, the PATH editor, the dependency checker, the shortcut reader and the
  `install.json` reader / writer for NSIS), `windows/installer.nsi` (per user, an allow-list uninstaller),
  `windows/halugraph.cmd`; `posix/install.sh` (the one-liner), `posix/halugraph` (the POSIX launcher),
  `posix/uninstall.sh`, the Linux `.desktop` entry and the macOS `.app`. Nothing there repeats a text: placeholders
  are filled from `desktop.ts` at the build.
* **Side by side.** An install folder `<B>` holds `versions/<R>/` payloads, a `current` pointer and stable launchers
  outside them. The updater never writes into an existing version folder or the one a live server runs from: a new
  release starts with the next start of a project, and the clean-up keeps every folder a live instance's `app` lies
  in (none at all while an instance has no `app`).
* **Trust.** The first install trusts halugraph.com (HTTPS; the SHA-256 values only catch damage). Updates are
  ed25519-signed manifests with a rising `seq` (no downgrade; a freeze is possible), verified with the keys built into
  the running copy; the key is encrypted on the build machine and used only by the owner at a terminal. No check of
  a download outside halugraph.com exists while the repository is private (spec §14.11).
* **On halugraph.com** (`src/cloud/gateway/downloads.ts`): the gateway reads the release's `dist/downloads/` once at
  start and serves it from memory — accepted only as a whole (signature, manifest, every file's size and SHA-256,
  this release) — on the landing page, `/_/download` and the dashboard's account link (the password sign-in page
  shows only the sign-in);
  `release.sh` runs the same reader (`halugraph-cloud downloads --check`) before a release goes live.

## Key flows

* **Startup** (`server.ts`, `cli.ts`): canonical root → git available? → under the start lock: init when
  there is no `.hlg` → detect a running instance (local-only probe; exit 3) or clean a stale one → load
  compile records (queued / running ones — and ones interrupted mid seed copy, whose partial `app/` is
  removed — become failed “interrupted”; `.deleted-*` leftovers are removed) → `createApp` on TCP (port retry,
  skipping an explicit preview port; on Windows an answering port counts as busy and excluded ranges are
  skipped) and the agent socket (unix socket, or the named pipe on Windows) → the preview listener (main+1 … or explicit /
  ephemeral) → WebSocket hub and event wiring → watcher ready → write `instance.json` and the registry entry
  (only now, so a half-started server is never reported as running) → the CLI installs its signal handlers,
  then prints its five lines (the fourth for the user's shell), *(M5)* plus a terminal WARNING or reason
  on stderr (Terminal layer above).
* **UI load** (`store.init`): `GET /api/all` (shape-checked) + `/api/history` + `/api/state` → docs become
  `{doc, base}` pairs → the WebSocket connects → validation (validator + YAML diagnostics) runs debounced.
  After any WebSocket gap the store resyncs from `/api/all`. The tutorial boots (resume / invitation).
* **Edit**: canvas gestures, the Inspector and the node type editor call the pure ops of `src/shared` through
  `store.updateGraph` (one undo step per gesture or typing burst) or `store.updateGraphs` (several graphs as
  one step: a subgraph node's `+` port mirrored into the called graph); `extractGraph` makes Ctrl+G one step.
  Panels that add nodes emit `requestAddNode`; the graph editor places the node in view.
* **Save**: `file.save` command → `flushPendingEdits()` (editors apply buffered text) → Overwrite / Cancel for
  docs in conflict → `store.save()` → `POST /api/save` with dirty docs (and docs marked for rewrite),
  pending deletes and a partial `hlg` (or `{}`) → `ProjectStore.save` checks everything first (names,
  shapes, case collisions), deletes, writes changed files atomically (recording each write for echo
  suppression), merges `.hlg` → `git rm --cached` of files removed since the last commit, `git add -A -- .` +
  commit (pathspec on commit only when nested) → response `{commit, message, written, deleted}` → the UI
  marks the docs clean; the server broadcasts `{type:'saved'}` and refreshes HEAD / `.hlg` → History refreshes.
* **Compile**: F5 (`run.compile`, the main graph) or “Compile this graph” (`compileGraph(name)`) → flush,
  conflict prompt, save → `POST /api/compile` → `CompileManager.request` (id, snapshot into
  `agents/compiles/<id>/input`, `compile.json`, snapshot validation narrowed to the graph; `previous` =
  the succeeded compile of the same graph that finished last, else the build `/preview/latest/` serves) →
  the response goes out at once. **Seeded** (the previous compile's `app/` exists): the record carries
  `preparingFrom`, the status says “Preparing <id> from <previous>…”, and `copySeed` copies that app
  (with its `node_modules` and caches, without `dist/` and logs) into the new `app/` in the background;
  when it ends the record gets `seededFrom` (or, on a failure, a `seed-copy-failed` warning and no app) →
  a `compile` event with instructions is queued (after any earlier compile's, so events keep request
  order; a warning toast when no agent is connected) → `compile` status “Waiting for agent…” → the agent's
  `wait` returns it → the agent runs `process/compile.md` (generate the
  TypeScript app — or update the seeded one in place: keep reused modules, delete stale ones, refresh the
  template files only for a new `HLG_RUNTIME_VERSION` — `tsc --noEmit`, `vite build`; `compile start` /
  `progress` update the record and the
  derived status) → `compile done` → the server checks `build/<id>/index.html`, copies it to `build/latest`,
  notifies → WS `compile` + `state` + `notification` (success toast, placed clear of the Compiles row
  actions) → the preview listener serves `/preview/<id>/` and `/preview/latest/` (the last succeeded build,
  read directly); the Preview panel reloads its iframe.
* **Compile the agent requests** *(agent compiles, spec §5.6)*: while the agent handles a `message` the artist
  typed (its *turn*, kept per consumer in `AgentBridge`), `compile request` / MCP `compile_request` →
  `POST /api/compile/request` → `AgentOps.requestCompile` — the same path as the UI's `POST /api/compile`, minus the
  UI's save: the snapshot is the files on disk, taken under the store's save lock (attachment names held until
  copied); the record gets `requestedBy: 'agent'`, the reason and the message's first line, replaces the turn's
  undelivered compiles of that graph, and the answer tells the agent to reply and `wait` → the ordinary `compile`
  event follows → each tab's `commands/agentCompiles.ts` shows the toast (Cancel compile, or the unsaved-edits
  warning with Save and compile again). Refusals (no typed turn, a generated message, a compile in progress, no
  App node, 4 per turn, *(hosted)* the disk gate) are 4xx / 507 with a hint; `projectManual.ts` decides whether the
  `message` text offers the capability (an older project's client cannot request).
* **Attachments** *(M3, spec §12)* — upload → `assets/` → save / commit → snapshot → app:
  1. *Attach*: the Inspector (picker, drop, Ctrl+V, Record audio, Take photo, Sketch…) or the canvas (file drop
     on a node / empty canvas, Ctrl+V) calls `state/attachments.ts` → the file is refused at once when it is
     over `ProjectInfo.maxAttachmentBytes` → `PUT /api/assets?name=` with the raw bytes (XHR, progress,
     cancellable) → `AssetIndex.upload` streams them into `agents/tmp/` while hashing, sniffs the MIME type,
     size and duration, and renames the file to `assets/<sha256[0:16]>-<name>` (or finds it already there) →
     `AssetUploadResponse` + a `state` broadcast with the new listing → `store.noteAssets` → one
     `updateGraph` step adds the attachment (`addAttachments`; role from the node type's hint). While the
     gesture runs, the new file is *pending*, so Problems never flashes `unused-asset`.
  2. *Save*: `POST /api/save` writes the graph YAML (`attachments` list) → under the save lock and with asset
     placement paused, the store lists the unreferenced uploads (loose matching; files mentioned by graph
     files with errors count as used) → `git add -A`, then `git rm --cached` of the unreferenced, untracked
     uploads → one commit with the graph and its referenced assets.
  3. *Compile*: `CompileManager` snapshots `.hlg`, `graphs/`, `nodes/`, then copies the files the compiled
     graph's closure references into `input/assets/` → the snapshot is validated against them
     (`missing-attachment`) → the `compile` event's instructions mention references vs embeds → the agent
     reads `graph --resolved --compile` (attachments with file facts), opens references with its Read tool,
     copies embeds to `app/public/assets/<nodeId>/<file>` and lists them in the node's `g.add` meta →
     Vite copies `public/` into `build/<id>/assets/<nodeId>/` → the module reads `ctx.attachment(name)` →
     the preview origin serves the built file (it never serves `assets/` itself).
  4. *Show*: the UI loads `GET /api/assets/<file>` for thumbnails, waveforms, the viewer and the sketch pad
     (inert headers: nosniff, CSP sandbox for anything but media and fonts; immutable caching).
  5. *Clean up*: File → Clean up unused attachments… → files unreferenced on the server AND in the open
     graphs (minus pending) → confirm → re-check → `POST /api/assets/cleanup {files}` → 409s for files that
     are (or may still be) used leave those out → the tracked removals are committed alone → `saved` +
     `state` → `store.forgetAssets`. External changes in `assets/` reach the UI through the watcher
     (`onAssets` → listing re-read → `state`).
* **Sketch**: `openSketch {graph, nodeId, name?}` → `SketchPadHost` loads the pad (lazy) → a new sketch, a
  `*.sketch.png` read back from its `halugraph-sketch` iTXt chunk, or "Draw over it…" (a picture as the
  background of a new sketch) → the pad (a modal key scope) → `exportSketchPng` (canvas `toBlob` + iTXt) →
  `attachFiles` (new, reference) or `replaceAttachmentFile` (edit) → the canvas gets the keyboard back.
* **Cancel**: `POST /api/compile/cancel` → record cancelled → a still-undelivered `compile` event is
  withdrawn, a `cancel` event queued → the agent stops and waits again; its late `compile start` /
  `progress` get 409 (with a hint to `wait`), its late `compile done` is a no-op. A cancel while the app
  is being seeded aborts the copy and removes the partial `app/` before it answers; no `compile` event is
  ever queued for it.
* **Delete compile**: Compiles panel → `DELETE /api/compiles/<id>` → `CompileManager.remove` refuses
  (409) active compiles, the latest build, a compile being copied or just chosen as a seed, and the
  `previous` of an active compile → renames `agents/compiles/<id>/` and `build/<id>/` aside (`.deleted-*`),
  drops the record, emits `removed` (→ a `state` broadcast; the row disappears) and clears the compile's
  diagnostics → removes the renamed folders (leftovers go at the next start).
* **Agent wait**: `POST /api/agent/wait` → the oldest queued event at once, else a FIFO waiter until an
  event, the timeout or shutdown. A waiter whose connection closed is dropped (the event stays queued);
  an event resolved into a just-died connection is requeued at the front. The first `hello` or `wait`
  makes the agent's requests count as presence. *(M6)* `wait_for_event` over MCP joins the same FIFO
  (MCP layer above); the transport of the last `hello` / `wait` is `AgentPresence.transport`. On one MCP
  connection a new waiting call (`wait_for_event`, or a waiting `ask_user` / `show_dialog` / `dialog_wait`)
  supersedes the call still blocked there: that call answers its time-is-up result and gives back what it
  held, so a call a client abandoned without a cancel (Codex up to 0.160) never takes the next event (spec §6.5
  "Superseded calls"); *(OpenCode)* a late `notifications/cancelled` for a call already answered (OpenCode
  sends one after every call) changes nothing. The relay in the project bounds its own buffers and ends with its agent (a 2 s
  watchdog: parent gone, a stalled stdout or halugraph, memory over 1 GiB).
* **Questions**: `ask` → `POST /api/dialogs {wait}` → open dialog in `ServerState.dialogs` → the UI shows it
  (or the user postpones it with Later / Esc; the Agent panel lists it) → `POST /api/dialogs/:id/answer` →
  a blocked request gets the answered dialog (`ask` prints `answered`); without one an `answer` event is
  queued (`ask` had printed `pending`). A cancelled dialog releases the request (`cancelled`).
* **External edits**: the agent edits YAML directly → watcher (own writes filtered; a re-check after 80 ms
  compares with the latest own write, waits for an in-flight one and re-reads when one landed during its
  read) → `{type:'files'}`; or through `PUT` / `DELETE /api/graph|node` → the store emits `files` itself →
  the same broadcast, exactly once. The UI reloads clean docs silently, merges the change into an unsaved graph when
  both fit (`mergeGraph`) and flags the rest as `conflict` (Reload / Keep mine). A save carries the file texts it is
  based on; one that is too old gets 409 `stale`, and the UI merges and sends it again, or asks (spec §7.2).
* **Agent problems**: `error …` → `POST /api/diagnostics` (port names resolved to indexes from the graph on
  disk) → bridge → `ServerState.diagnostics` broadcast → Problems, Explorer counts and status-bar counts;
  `errors clear [--compile]` removes them; “Ask agent to fix” sends the visible list back as a message.
* **Preview isolation**: the iframe loads `<previewBaseUrl><id>/` from the preview listener (another port =
  another origin). The app's requests to the API fail the Origin check (CORS) or the Fetch Metadata check
  (no-cors), its WebSocket upgrades fail the Origin check, and the UI cannot be framed by it
  (`frame-ancestors 'self'`). Old `<url>preview/…` links get a 302 to the preview origin on the same host name.
* **Shutdown**: signal or `POST /api/shutdown` → blocked waits get `shutdown` (HTTP and *(M6)* MCP) →
  watcher, WebSocket, running seed copies (aborted; only in-flight file operations are awaited), *(M5)*
  every terminal's process tree (≤ ~2.2 s, in parallel), *(M6)* the MCP sessions (in-flight answers ≤ 1 s,
  then the sockets end) and the three HTTP servers closed → `instance.json`, socket and registry entry removed (only while still ours)
  → exit 0.
