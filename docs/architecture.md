# Architecture

How the pieces of vibegraph fit together. The binding contracts are in [`spec.md`](spec.md); each area has
its own `README.md` (what it does), `AGENTS.md` (rules for changing it) and `PROCESS.md` (how work on it is
done) — linked from the repository map in [`../AGENTS.md`](../AGENTS.md). This page describes the state
after milestone M2 (web UI, TypeScript app template, separate preview origin, seeded compile folders).

```
        ┌─────────────────────────────────── browser ──────────────────────────────────────────────┐
        │ vibegraph UI (src/ui) on http://127.0.0.1:4747/         Preview iframe / new tab         │
        │  zustand store ── REST (/api/*) ─┐   ┌─ WebSocket (/ws) ◀─┐   generated app on           │
        │  dockview workbench, graph       │   │ state/files/saved/ │   http://127.0.0.1:4748/     │
        │  editor, panels, commands,       │   │ notification/      │   (its OWN origin: no        │
        │  dialogs, toasts, tutorial       │   │ compile            │   API, UI or WebSocket)      │
        └──────────────────────────────────┼───┼────────────────────┼───────┬──────────────────────┘
                                           ▼   │                    │       ▼
┌───────────────────────── vibegraph server (src/server, one process per project) ──────────────────────┐
│ API listener :4747 (TCP) + unix socket util/vibegraph.sock — the same Express app:                    │
│   security guard (Host / Origin / Fetch Metadata / JSON; CORP; no framing of the UI)                  │
│   ├─ ProjectStore: graphs/, nodes/, .vg (atomic writes, own-write bookkeeping, save lock, case check) │
│   ├─ watcher: chokidar on the root (filtered), echo-suppressed, coalesced → 'files'                   │
│   ├─ Git: execFile only; add/commit/log scoped to the project folder when nested; commitPaths (init)  │
│   ├─ AgentBridge: event queue + FIFO long-poll waiters, presence, statuses, dialogs,                  │
│   │               agent diagnostics, notifications, log  ──▶ ServerState                              │
│   ├─ CompileManager: snapshot → <id>/input, seed copy of the previous app/, records, build/latest     │
│   ├─ instructions: the imperative text of every agent event                                           │
│   ├─ WebSocket hub: state on connect, coalesced state broadcasts (≤ 1 / 50 ms), relays                │
│   └─ / (dist/ui, SPA) · /preview/* → 302 to the preview origin                                        │
│ preview listener :4748 (TCP, preview.ts): /preview/<id>/ and /preview/latest/ (agents/compiles/build) │
│ instance.json + $VIBEGRAPH_HOME registry · start lock in the temp dir · graceful close                │
└───────────────────────────────────────────────▲───────────────────────────────────────────────────────┘
                                                │ HTTP over the unix socket (or TCP to this machine)
                             tools/cmd/vibegraph-client (python3, stdlib only)
                                                ▲
                              Claude Code agent (follows AGENTS.md, process/compile.md)
                                                │ writes
                  agents/compiles/<id>/app (TypeScript) → tsc → vite build → agents/compiles/build/<id>
```

## Modules

### `src/shared` — the isomorphic model library

Pure TypeScript (no `node:*`, no DOM, only the `yaml` dependency), used by the server, the UI and — as JSON
— the python client. Public entry point `index.ts`. Details: [`src/shared/README.md`](../src/shared/README.md).

| file | role |
|---|---|
| `types.ts`, `api.ts`, `version.ts` | the data model, the HTTP/WS contract (typed additive responses), `VIBEGRAPH_VERSION` |
| `names.ts` | name / node-id rules, id suggestions, `entityNameFromRelPath`, `defaultCategory` |
| `links.ts` | `parseLink`, `formatLink` (canonical spelling), `resolvePortIndex` |
| `coerce.ts` | the JSON boundary: `coerceGraphDoc` / `coerceGraphNode` / `coerceNodeTypeDef` / `coerceVgFile` |
| `yaml.ts` + internal `yamlRead.ts`, `yamlWrite.ts`, `fields.ts` | parse (never throws, diagnostics) / serialize (deterministic) graphs, node types, `.vg` |
| `graph.ts` + `graphQuery.ts`, `graphClipboard.ts`, `graphExtract.ts`, internal `graphDraft.ts` | immutable graph operations (symmetric, canonical links), queries, copy/paste, extract-to-subgraph; `graphDraft` is the copy-on-write working copy behind every op |
| `customPorts.ts` | custom (per-instance) ports, spec §7.3: defined vs custom (derived from the node type / subgraph interface), generated names and descriptions, `addDescribedPort` / `editPort` / `setPortDescription` / `addWiredPort` |
| internal `subgraphs.ts` | the project call graph: reachability, users, cycles, dependencies |
| `validate.ts` | `validateProject` / `validateGraph` / `validateNodeType` → `Diagnostic[]` (codes: spec Appendix A.1) |
| `resolve.ts` | `resolveProjectGraph`: a graph with inlined node definitions, edges, interface and resolved subgraphs — what the agent compiles from; ports carry `custom: true` when custom |
| `util.ts` | `deepEqual`, own-property lookup (`getOwn`, `defineKey`), deterministic `compareStrings` |
| `testHelpers.ts` (tests only) | seeded PRNG `makeRng`, `cpuMs` (CPU-time performance budgets), fixture builders, the invariant checker |

### `src/server` — one Node process per project

Two layers. Details: [`src/server/README.md`](../src/server/README.md).

| layer | file | role |
|---|---|---|
| core | `paths.ts` | layout constants, `findTemplatesDir` / `findUiDir`, safe path resolution, `StoreError` |
| core | `fsutil.ts` | `atomicWrite`, `copyDir`, `walkFiles`, `rmrf`, `sha1`, temp-file detection, `Mutex` |
| core | `templates.ts`, `init.ts` | seed `templates/project` into a folder; git policy and initial commit (only the created files, `Git.commitPaths`) |
| core | `git.ts` | `Git`: init / commitAll (`removed` paths dropped from the index first) / commitPaths / head / log / toplevel / isIgnored via `execFile` |
| core | `store.ts` | `ProjectStore`: read / write / list / delete graphs, node types, `.vg`; validate; save (deletes → writes → partial `.vg` merge → commit) under a lock shared with PUT / DELETE; case-only collision 409s; own-write bookkeeping (`isLatestOwnWrite`, `isWriting`, `ownWriteVersion`); `removedSinceCommit`; server diagnostics |
| core | `watcher.ts` | `watchProject`: chokidar → coalesced `FileChange[]`, own writes suppressed with an in-flight-aware re-check, polling on network / VM mounts or when forced |
| core | `instance.ts` | `util/instance.json` (incl. `previewPort`), socket path rule, local-only liveness probe (`isLocalUrl`), `$VIBEGRAPH_HOME` registry |
| core | `timestamp.ts`, `compiles.ts` | compile ids; `CompileManager` (snapshot, records, lifecycle, `build/latest`, `latestBuild()`, `previousFor()`, seeded app folders — preparing / cancel / `close()`, `remove()`) |
| core | `seedCopy.ts` | `copySeed`: the previous compile's `app/` → the new compile's `app/` (copy-on-write clone, symlinks as symlinks, exclusions, a bounded worker pool, abortable) |
| server | `bridge.ts` | `AgentBridge`: event queue + waiters, presence (counts only after hello / wait), statuses, notifications, log, agent diagnostics, dialogs |
| server | `instructions.ts` | the `instructions` text of every event and of `hello` (compile: type-check, then build; a seeded app is updated in place) |
| server | `security.ts` | Host / Origin / Fetch Metadata / content-type guard, CORP header, 10 MB JSON parser, WebSocket upgrade check |
| server | `state.ts` | `HeadTracker` (cached HEAD sha), `buildServerState` |
| server | `http.ts` | `createApp`: every `/api/*` route, `/preview/*` → 302 to the preview origin, the UI with SPA fallback (deep paths → 302 `/`) and `frame-ancestors 'self'` |
| server | `preview.ts` | `createPreviewApp`: the preview listener — builds, `latest`, the build index, 404 / 405 pages |
| server | `html.ts` | small self-contained HTML pages (UI not built, preview index and 404s), dark and light |
| server | `ws.ts` | `attachWebSocket`: `/ws` hub |
| server | `server.ts` | `startServer`: composition root — lock, init, instance detection, API + socket + preview listeners, wiring, watcher, `close()` |
| server | `cli.ts`, `open.ts` | the `vibegraph` command line (signal handlers before the first line), opening the browser |
| tests | `testSpawn.ts` | test-only `spawnNodeWatched`: a spawned server stops when the test runner dies (parent-watch) |

Around it: `bin/vibegraph.js` (launcher: bundled `dist/server/cli.mjs`, else sources via tsx),
`scripts/build.mjs` (Vite UI build + self-contained esbuild server bundle), `scripts/dev.mjs` (server from
source + Vite dev server with proxy, project `.dev-project/`), `scripts/make-wip.mjs` (wip builds),
`scripts/screenshots.mjs` (visual QA: every panel and state in both themes against a real server).

### `src/ui` — the web UI

React 19, MUI 9, dockview-react 8, @xyflow/react 12, zustand 5, CodeMirror 6, built by Vite into
`dist/ui`. Details and the full folder map: [`src/ui/README.md`](../src/ui/README.md); contracts between
panels and editors: [`src/ui/AGENTS.md`](../src/ui/AGENTS.md).

| path | role |
|---|---|
| `main.tsx`, `bootstrap.ts`, `App.tsx` | entry, startup side effects (commands, keybindings, `store.init()`, dialog tracking, unsaved-changes guard, `window.__vibegraph`), shell |
| `theme.ts` | MUI themes (VS Code Dark / Light Modern tokens, text-grade status colours), dockview theme variables |
| `api/client.ts`, `api/ws.ts` | typed REST client (`ApiRequestError`), `/ws` client with backoff reconnect |
| `state/store.ts`, `history.ts`, `equal.ts`, `guards.ts` | the zustand store (spec §7.2: per-graph undo, multi-graph steps `updateGraphs`, `extractGraph`, `markForRewrite`, beforeSave flush), undo helpers, deep equality, response shape checks |
| `state/workbench.ts`, `events.ts`, `selectors.ts`, `ui.ts` | workbench API, typed UI event bus (`addNode`, `revealNode`, `focusInspector`, `openDocs` …), derived data (preview URLs, presence, problems), local UI state (toasts, toast avoidance, dialogs, theme) |
| `state/customPorts.ts`, `dnd.ts`, `names.ts`, `newName.ts`, `useBeforeSave.ts` | custom-port actions shared by canvas and Inspector (subgraph mirror), drag-and-drop MIME types, case-insensitive name checks, the beforeSave hook |
| `layout/` | `Workbench` (dockview), panel registry and ids, default layout / zones / renderers, persistence, tabs, `MenuBar`, `StatusBar` |
| `commands/` | command registry + keybinding matching, built-in commands (incl. `compileGraph`), menus, the global key listener, command palette, quick open, fuzzy search |
| `editors/graph/` | the graph editor: `GraphEditor`, `GraphCanvas` (xyflow controlled from the store), toolbar, quick-add, context menus, bulk rewire, clipboard, Source view, node / edge components, `+` handles and `PortEditor`, pure modules (convert, layout, handles, keymap, selectionRemap, colors …) — [README](../src/ui/editors/graph/README.md) |
| `editors/nodetype/` | the node type editor: form, CodeMirror markdown fields, ports, usages, YAML tab, per-type undo |
| `panels/` | Explorer, Library, Inspector (+ `inspector/`), Problems, Agent, Preview, Compiles, History, Welcome, Docs (+ one folder of pure models and parts each) |
| `components/` | shared components: `NodeTypeIcon` (icons + colours for every type), `AgentConnectCard`, `CopyButton`, `cssColor`, `Markdown`, `Picker`, `ErrorBoundary`, `Logo` |
| `dialogs/`, `notifications/`, `help/` | markdown dialogs (server + local), toasts (placement, avoidance) and bell, the searchable shortcuts dialog |
| `tutorial/` | the 13-step interactive tour in a scratch graph (pure engine, steps, geometry, overlay) — [README](../src/ui/tutorial/README.md) |
| `test/` | vitest setup, fixtures (fake API / WS, data factories), mock server and the older mock-server screenshot tool |

User documentation lives in `docs/user/*.md` (13 pages) and is bundled into the Docs panel.

### Project template, agent client, tests

| path | role |
|---|---|
| `templates/project/` | seeded into every project: agent manual, `process/*.md`, 75 node types, 8 graphs, the Vite + TypeScript app template (`process/templates/vite-app`, typed `vg-runtime.ts`), `.claude/settings.json` ([`templates/README.md`](../templates/README.md)) |
| `templates/project/tools/cmd/vibegraph-client` | the python3 agent client (stdlib only); reference doc `tools/doc/vibegraph-client.md` |
| `templates/*.test.ts` | template tests (seeding like init, validation against `src/shared`, spec tables, runtime, a real tsc + vite build, the compile procedure's commands and error tables) |
| `client/tests/` | python unittest suite of the client + `client-server.test.ts` (vitest, real server) ([`client/tests/README.md`](../client/tests/README.md)) |
| `client/client.integration.test.ts` | every client command against an in-process server, incl. a scripted fake-agent compile loop |
| `e2e/` | Playwright: `global-setup.ts` (UI build once per run), `fixtures.ts` (`vg` fixture, tutorial invitation dismissed), `project.ts` (harness, unit-tested in `src/server/e2e-project.test.ts`), `parent-watch.mjs` (servers stop when their runner dies), one spec per panel plus `journey.spec.ts` / `tutorial-real.spec.ts` ([`e2e/README.md`](../e2e/README.md)) |

## Key flows

* **Startup** (`server.ts`, `cli.ts`): canonical root → git available? → under the start lock: init when
  there is no `.vg` → detect a running instance (local-only probe; exit 3) or clean a stale one → load
  compile records (queued / running ones — and ones interrupted mid seed copy, whose partial `app/` is
  removed — become failed “interrupted”; `.deleted-*` leftovers are removed) → `createApp` on TCP (port retry,
  skipping an explicit preview port) and the unix socket → the preview listener (main+1 … or explicit /
  ephemeral) → WebSocket hub and event wiring → watcher ready → write `instance.json` and the registry entry
  (only now, so a half-started server is never reported as running) → the CLI installs its signal handlers,
  then prints its five lines.
* **UI load** (`store.init`): `GET /api/all` (shape-checked) + `/api/history` + `/api/state` → docs become
  `{doc, base}` pairs → the WebSocket connects → validation (validator + YAML diagnostics) runs debounced.
  After any WebSocket gap the store resyncs from `/api/all`. The tutorial boots (resume / invitation).
* **Edit**: canvas gestures, the Inspector and the node type editor call the pure ops of `src/shared` through
  `store.updateGraph` (one undo step per gesture or typing burst) or `store.updateGraphs` (several graphs as
  one step: a subgraph node's `+` port mirrored into the called graph); `extractGraph` makes Ctrl+G one step.
  Panels that add nodes emit `requestAddNode`; the graph editor places the node in view.
* **Save**: `file.save` command → `flushPendingEdits()` (editors apply buffered text) → Overwrite / Cancel for
  docs in conflict → `store.save()` → `POST /api/save` with dirty docs (and docs marked for rewrite),
  pending deletes and a partial `vg` (or `{}`) → `ProjectStore.save` checks everything first (names,
  shapes, case collisions), deletes, writes changed files atomically (recording each write for echo
  suppression), merges `.vg` → `git rm --cached` of files removed since the last commit, `git add -A -- .` +
  commit (pathspec on commit only when nested) → response `{commit, message, written, deleted}` → the UI
  marks the docs clean; the server broadcasts `{type:'saved'}` and refreshes HEAD / `.vg` → History refreshes.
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
  template files only for a new `VG_RUNTIME_VERSION` — `tsc --noEmit`, `vite build`; `compile start` /
  `progress` update the record and the
  derived status) → `compile done` → the server checks `build/<id>/index.html`, copies it to `build/latest`,
  notifies → WS `compile` + `state` + `notification` (success toast, placed clear of the Compiles row
  actions) → the preview listener serves `/preview/<id>/` and `/preview/latest/` (the last succeeded build,
  read directly); the Preview panel reloads its iframe.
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
  makes the agent's requests count as presence.
* **Questions**: `ask` → `POST /api/dialogs {wait}` → open dialog in `ServerState.dialogs` → the UI shows it
  (or the user postpones it with Later / Esc; the Agent panel lists it) → `POST /api/dialogs/:id/answer` →
  a blocked request gets the answered dialog (`ask` prints `answered`); without one an `answer` event is
  queued (`ask` had printed `pending`). A cancelled dialog releases the request (`cancelled`).
* **External edits**: the agent edits YAML directly → watcher (own writes filtered; a re-check after 80 ms
  compares with the latest own write, waits for an in-flight one and re-reads when one landed during its
  read) → `{type:'files'}`; or through `PUT` / `DELETE /api/graph|node` → the store emits `files` itself →
  the same broadcast, exactly once. The UI reloads clean docs silently and flags dirty ones as `conflict`
  (Reload / Keep mine).
* **Agent problems**: `error …` → `POST /api/diagnostics` (port names resolved to indexes from the graph on
  disk) → bridge → `ServerState.diagnostics` broadcast → Problems, Explorer counts and status-bar counts;
  `errors clear [--compile]` removes them; “Ask agent to fix” sends the visible list back as a message.
* **Preview isolation**: the iframe loads `<previewBaseUrl><id>/` from the preview listener (another port =
  another origin). The app's requests to the API fail the Origin check (CORS) or the Fetch Metadata check
  (no-cors), its WebSocket upgrades fail the Origin check, and the UI cannot be framed by it
  (`frame-ancestors 'self'`). Old `<url>preview/…` links get a 302 to the preview origin on the same host name.
* **Shutdown**: signal or `POST /api/shutdown` → blocked waits get `shutdown` → watcher, WebSocket, running
  seed copies (aborted; only in-flight file operations are awaited) and the three HTTP servers closed → `instance.json`, socket and registry entry removed (only while still ours)
  → exit 0.
