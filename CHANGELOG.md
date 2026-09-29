# Changelog

## Unreleased

### M2 — web UI

The whole web UI is built on the M1 foundation: artists can patch, describe, save, compile and preview
without leaving the browser. Generated apps are TypeScript, and previews run on their own origin. The
contract changes are recorded in `docs/spec.md` (marked *(M2)*). Test status at the end of M2 (fresh
runs, including the seeded-compiles addendum): typecheck clean; vitest 174 files, 5243 passed + 1 skipped;
python 244; Playwright 143/143.

**Graph editor (`src/ui/editors/graph`)**
- @xyflow/react canvas controlled from the store: node looks for every special type, problem badges,
  port tooltips, wires coloured like their source, shared node type icons and colours.
- Every §7.3 gesture: right-click vs right-drag (4 px), middle / right-drag pan (also from nodes and wires),
  new wires, wire-end re-assign, Shift / right-drag bulk rewire with ghost wires, quick-add on double-click
  and on a dropped wire (auto-wired), Library / Explorer drops with a drop frame, context menus (also from
  the Menu key / Shift+F10), canvas keys incl. Alt+arrows to walk between nodes.
- Toolbar (undo / redo, add, fit, tidy up, snap, minimap, Source view in CodeMirror, Compile this graph),
  clipboard as YAML, Ctrl+G extract as one undo step, selection that follows renames through undo / redo.
- **Custom ports** (spec §7.3): a `+` after the last port of each side — click to add and name a port, or
  drop a new wire, a wire end or a bulk rewire on it for a named, described and wired port (one undo step
  each; subgraph nodes mirror the port into the called graph in the same step). Dashed ring, description
  tooltip, port menu (Edit name & description…, Add to node type defaults). Resolved graphs mark them
  `custom: true`.
- First open of a graph: fit, but never below zoom 0.6 (wide graphs open at their left edge); nodes added
  without a drop point land in view; Fit view keeps clear of the minimap.

**Inspector** — node / multi-selection / graph views: action editor with Write / Preview and counts, live id
check with a one-click fix, label, ports editor (defined and custom groups, descriptions, wire chips,
reorder), freeform fields, subgraph target with New graph… and Sync ports, graph port names, notes,
“What this node type does”, Ask the agent; align / extract / delete for selections; description, main
graph, Compile this graph and top problems for the graph; Enter / F2 / Esc keyboard loop with the canvas.

**Panels**
- Explorer: graph and node type trees with folders, inline create / rename, drag to move (also folders),
  context menus, reveal usages, problem counts, New app graph.
- Library: ranked search, categories, Recent, hover cards, right-click menu, drag or Enter to add.
- Problems: grouped keyboard tree, filters, navigation, dismiss / clear, Ask agent to fix.
- Agent: presence, connect card, statuses, open questions, a timeline with answered dialogs, a composer
  with quick prompts.
- Preview: build selector, device presets, auto-reload, building banner, copy / open URL.
- Compiles: states, progress, live durations, filters, Preview / open / Cancel / copy folder.
- History: commits by day with HEAD marker and copyable sha. Welcome: editable project name and
  description, quick actions, how-it-works, examples gallery, recent compiles.
- Node type editor: form with a live node preview, CodeMirror markdown fields, default ports, usages, Add
  to graph, a YAML tab with inline diagnostics (repairs broken files), per-type undo.
- Docs panel: the bundled user guide (13 pages in `docs/user`) with search, anchors, back / forward and a
  generated Node reference. Keyboard shortcuts dialog (Ctrl+/): searchable, every command, key and gesture.
- Interactive tutorial (13 steps) in a scratch graph `tutorial`, with a non-blocking spotlight card,
  “Do it for me”, resume after reload and a first-visit invitation.
- Store: `updateGraphs` (one undo step over several graphs), `extractGraph`, `markForRewrite`,
  `onBeforeSave` / `flushPendingEdits` (Ctrl+S while typing saves what is on screen), case-insensitive name
  checks everywhere. Commands: File → New app graph…; F5 always compiles the main graph, “Compile this
  graph” buttons compile theirs (`compileGraph`).

**Server (`src/server`)**
- Security: previews are served from their own origin, a second port of the same server
  (`--preview-port` / `VIBEGRAPH_PREVIEW_PORT`; default the first free port after `--port`; 5th startup
  line `vibegraph: previews on <url>`). The API origin redirects `/preview/*` there (keeping the host name)
  and refuses requests and WebSocket upgrades from it; Fetch Metadata blocks no-cors requests from other
  origins; `Cross-Origin-Resource-Policy: same-origin`; the UI cannot be framed by other origins.
- `/preview/latest/` serves the last succeeded build directly, so it never 404s while `build/latest` is
  swapped.
- API writes (`PUT` / `DELETE` of graphs and node types) reach the UI as exactly one `files` message.
- Case-only name collisions (also folders) → 409; `POST /api/compile` with an empty graph compiles main; a
  partial `vg` in a save is merged into `.vg`; typed additive responses in `api.ts`.
- Stale-instance probes only contact this machine; deep UI paths redirect to `/`.
- `--poll` / `--no-poll` / `VIBEGRAPH_POLL` force watcher polling.
- Presence: only an agent that said `hello` (or waits) counts; a user's own `ping` / `graphs` in a terminal
  no longer shows the agent as working.
- The compile event tells the agent to type-check with tsc before building.

**Project template & client**
- The generated app is TypeScript: strict `tsconfig.json`, typed `vg-runtime.ts` 2.0.0 (typed ports,
  `ctx.listen` infers events of any Web API target), a type-check step (compile.md Step 8) with a table of
  real tsc / Vite errors, TS conventions (compile.md §4.4), the hello-button reference compile in `.ts`.
- `vibegraph-client ping --wait S` waits for vibegraph to come up (AGENTS.md uses it instead of `sleep`);
  AGENTS.md no longer makes the agent read the 38 KB client reference at startup.
- Example graphs re-laid out so no nodes overlap; template docs describe previews on their own origin.
- Custom ports: AGENTS.md / compile.md / node-authoring.md say how to implement and when to promote them.

**Tests & tooling**
- `scripts/screenshots.mjs`: visual QA of every panel, state and tutorial step in dark and light against
  a real server.
- `cpuMs` (best-of-N thread CPU time) for performance budgets, so they hold on a loaded machine.
- Servers started by tests stop by themselves (and remove their temp project) when the runner dies, even
  by SIGKILL (`e2e/parent-watch.mjs`, `src/server/testSpawn.ts`).
- `PW_OUTPUT_DIR` / `--output` for parallel Playwright runs; the `vg` fixture dismisses the tutorial
  invitation (opt out with `test.use({ tutorialInvitation: true })`); `e2e/harness.spec.ts`.
- New e2e specs for every panel, plus `journey.spec.ts` (the whole artist journey with the real mouse and
  keyboard) and `tutorial-real.spec.ts` (all 13 tutorial steps at desktop and laptop size).
- `@codemirror/language`, `@codemirror/lint` and `@lezer/highlight` are direct dependencies.

**Notable fixes from reviews and integration**
- Server: a generated app could still send no-cors requests to the API; the UI could be framed
  (clickjacking); echo suppression swallowed real external reverts and deletes, and reported phantom
  changes for the server's own in-flight writes; Ctrl+C right after `listening on` killed the server
  without cleanup; `vibegraph init` in an existing repository swept the user's pending work into its commit;
  case-only renames dropped out of git under `core.ignorecase` (macOS / Windows); a busy main port could
  take the explicit preview port.
- Canvas: a drag with a pause was two undo steps; dragging many nodes re-rendered every node body; Shift+drag
  bulk rewire added the node to the selection; ports under a raised wire could not be wired; nodes added on
  small canvases landed off-screen or under the minimap; the first click after a port menu was ignored; a
  drop on `+` that revived a dangling link did nothing; the `+` handles made wire drags on big graphs ~40%
  slower (now dimmed through colours, not opacity).
- Inspector / node type editor: colour keywords like `tomato` crashed them (and raw colours could inject
  CSS); broken YAML files could not be repaired; built-in types could be deleted from the editor.
- Panels: the Agent timeline stopped following at the 500-line log cap; Preview reloaded the app on device
  switches and whenever its tab was hidden; toasts covered the tutorial card and the Compiles row actions;
  light-theme status colours were below WCAG AA; sticky headers hid the active row during keyboard
  navigation.
- Tests: wall-clock performance budgets flaked under load; a leaked add-node timer crossed UI tests;
  orphaned e2e servers outlived their runner.

**Addendum — seeded compile folders and deleting compiles** (spec §5.6 “Seeded compile folders”)
- A new compile starts from the previous successful compile's app: the server copies its `app/` — sources,
  config, lockfiles, `node_modules` and the Vite / TypeScript caches, not `dist/`, logs or temp files — into
  the new compile's `app/` in the background (`src/server/seedCopy.ts`). It clones copy-on-write where the
  file system supports it, never hard-links, and recreates symlinks as symlinks without following them.
  `POST /api/compile` still answers at once; the record carries `preparingFrom` and the status bar says
  *Preparing <id> from <previous>…*; the agent's `compile` event is queued after the copy, with
  `seededFrom`. Cancel during the copy, a failed copy (a `seed-copy-failed` warning, the compile goes on
  unseeded), shutdown during the copy and the restart after it are handled.
- `previous` is now the latest successful compile of the **same graph** (else of any graph), and “latest”
  means *finished last* everywhere, like `/preview/latest/` (M1's `previous` was the newest request).
- `process/compile.md` Steps 6–7: a seeded app is updated in place — keep the reused modules, delete stale
  modules and wiring files with a documented `node -e` one-liner, re-copy the template files only when
  `VG_RUNTIME_VERSION` changed. `templates/compile-procedure.test.ts` runs these commands verbatim on an app
  seeded by the real copy code.
- `DELETE /api/compiles/<id>` and, in the Compiles panel, **Delete compile** (per row) and **Delete old
  compiles…** (keeps the newest N successful builds, default 5). The latest build, active compiles, a
  compile being copied and the compile an active compile builds on are refused with a reason.
- Contract (additive): `CompileEvent.seededFrom`, `CompileRecord.seededFrom`, `CompileRecord.preparingFrom`,
  `CompileDeleteResponse`; diagnostic code `seed-copy-failed` (Appendix A.3).
- Review fixes: a delete could race a new compile's seed choice or an agent resuming an interrupted
  compile; the compile an active compile builds on could be deleted (also by “Delete old compiles…”); a
  request in flight during shutdown still started its copy; a top-level `dist` symlink was copied; the copy
  of a 100k-file folder stalled the event loop for 0.7 s and used +340 MB (now a bounded worker pool:
  under 2 ms, +5 MB, about twice as fast); an undeletable leftover folder stopped the server from
  starting; the toolbar read “Delete oldcompiles…”.
- Docs and tests: the client reference now says that `graph --resolved` marks custom ports with
  `"custom": true`; e2e specs no longer dismiss the tutorial invitation themselves (the fixture does).
- Test status after the addendum (fresh runs): typecheck clean; vitest 174 files, 5242 passed + 1 skipped; python 244;
  Playwright 143/143 (23 spec files, `--workers=3`).

**Known gaps carried into M3+**
- Other subgraph nodes calling the same graph are not synced when one of them gets a `+` port (they show
  the mismatch warning with Sync ports). “Add to node type defaults” is not a graph undo step.
- Wire drags on very large graphs (200 nodes at fit zoom) are slow inside xyflow (~45 ms per move).
- The `+` handle and ports have no Tab stop (keyboard: node / port menus). Ports reorder by buttons only.
- With `--host 0.0.0.0` `previewBaseUrl` names 127.0.0.1 (the UI swaps in its own host); all builds of a
  project share one preview origin.
- The Explorer has single selection only; Problems, Compiles and Explorer are not virtualized.
- Old compiles are deleted only by hand (Compiles panel), and the bulk delete does not show the disk
  space it frees. Seed copies are only tested on ext4 / WSL2 (copy-on-write never actually ran; btrfs,
  XFS, APFS untested), and the stale-module one-liner and symlink creation were not run on Windows. The
  *Preparing…* row has no e2e test (it needs a deliberately slow copy).
- Not verified on macOS / Windows (Windows is M5) or with a real Claude Code session running the
  TypeScript compile procedure end to end.

### M1 — headless core + UI foundation

Everything below the graph editor works end to end: a project can be created, served, edited through the
API, saved into git and compiled by an agent speaking the protocol. The contract changes are recorded in
`docs/spec.md` (§2–§7, Appendix A). Test status at the end of M1: 2861 vitest + 217 python + 5 Playwright
tests green; typecheck clean.

**Shared model library (`src/shared`)**
- YAML parse/serialize for graphs, node types and `.vg` that never throws (diagnostics with line/column),
  keeps unknown keys at graph, node and port level (`Port.extra`, `PortSpec.extra`), keeps scalars' exact
  source text and round-trips (`parse(serialize(x))` deep-equals `x`).
- Deterministic, canonical output: fixed key order, `|` blocks for multi-line text, and double quotes for
  strings a YAML 1.1 reader (PyYAML) would misread (`yes`, `y`, `0x10`, dates …).
- Canonical links: `#index` whenever a port name would not resolve back to the same port; port names are
  trimmed; `__proto__` is reserved as a name segment and node id.
- Immutable graph operations that keep links symmetric and canonical and return the same reference on a
  no-op: bulk rewire, reconnect, port editing with re-indexing, copy/paste with fresh ids, extract to
  subgraph (graph-input/graph-output/output stay in the parent), rename helpers.
- Dangling links left by hand edits become real wires as soon as their node or port appears.
- `coerce*` functions as the JSON boundary for request bodies, clipboard payloads and agent output.
- Validator with deterministic diagnostic ids (25 codes) and a resolver that inlines definitions for the agent.
- About 770 tests, including seeded random-op invariant suites cross-checked against the validator and
  a fuzzed JSON boundary.

**Server core (`src/server`)**
- Paths, atomic file writes, template seeding and `init`, including a git policy for nested repositories:
  no nested `git init`, and a project's own repository when a parent repository ignores it.
- `.gitignore` rules are topped up when the folder already had one; re-running init never commits pending changes.
- Git via `execFile` only. Add/commit/log are scoped to the project folder when it is nested; the
  vibegraph identity is used only for the missing half of the user's identity; retries on `index.lock`.
- `ProjectStore`: validated all-or-nothing saves with default commit messages, echo bookkeeping, and the
  server diagnostics `invalid-file-name`, `duplicate-file`, `missing-vg` and `read-error`.
- File watcher: echo suppression plus an 80 ms re-check; polling on network / VM mounts (WSL2 `/mnt/c`, NFS, SMB).
- Instance detection, the registry, and the 100-byte socket-path rule.
- `CompileManager`: snapshots, a state machine with 409s and idempotent `done`, restart recovery
  ("interrupted"), and a race-free `build/latest` copy.

**Server layer**
- Agent bridge: FIFO queue and waiters, requeue on dead connections, presence, statuses, notifications,
  log, agent diagnostics and dialogs.
- Imperative event instructions.
- Transport security: 415 for non-JSON mutations; 403 for a foreign Origin or Host (DNS-rebinding guard);
  10 MB body limit; `--allow-origin`.
- Every §5.4 route, plus `GET /api/dialogs`.
- Compile routes: a derived `compile` status; cancel withdraws a still-queued compile event; a warning
  when no agent is connected.
- `/preview/<id>/` static serving; the UI with SPA fallback.
- WebSocket hub: state on connect and coalesced broadcasts.
- `startServer`: start lock, port retry, unix socket (0600), and a graceful close in under 3 s.
- CLI: `vibegraph [path]`, `init`, `list [--json]` and `stop`; bare `help` / `version`; exit codes
  0/1/3; duplicate-signal handling; browser opening, including WSL.
- `bin/vibegraph.js` launcher.
- `scripts/build.mjs`: self-contained server bundle, runs without `node_modules`.
- `scripts/dev.mjs` and `scripts/make-wip.mjs`.

**Python agent client (`templates/project/tools/cmd/vibegraph-client`)**
- Stdlib-only python ≥ 3.8 client implementing every command of spec §6.1: root discovery, unix socket
  with TCP fallback, pretty JSON output, `{error, hint}` errors, and exit codes 0/1/2/3 (130 on Ctrl+C).
- `ask` returns `answered`, `cancelled` or `pending`; `ping` reports the transport.
- Trust rules: `util/instance.json` must name this project, and the TCP fallback only connects to this machine.
- Limits: `--timeout` capped at 3600; bodies over 10 MB refused before sending.
- Non-UTF-8 arguments handled; unexpected failures still print JSON.
- Agent reference doc `tools/doc/vibegraph-client.md`.
- 217 python tests (`client/tests`), including `test_spec.py`, which enforces the spec §6.1 table.
- Real-server tests: `client/tests/client-server.test.ts` and `client/client.integration.test.ts`.

**Project template (`templates/project`)**
- The compiler agent's manual (`AGENTS.md`): the endless `wait` loop, an event table, the ask/answer
  flow and recovery rules.
- Procedures `process/compile.md`, `review.md` and `node-authoring.md`, with commands verified word for word by a test.
- `.claude/settings.json` with pre-approved permissions, and deny rules for compile snapshots.
- The `vg-runtime` dataflow runtime and the vite-app template, including a reference compile of
  `examples/hello-button`. It is JavaScript in M1; the switch to TypeScript per spec §8 is under way.
- 75 node types (69 library + 6 special), each with an icon and category colours.
- `main.yml` plus 7 example graphs, all in canonical form; they validate with zero errors and one
  documented warning.
- `templates/seed.test.ts` seeds the template like `init` and checks it against `src/shared` and against
  the tables in `docs/spec.md` itself.

**UI foundation (`src/ui`)**
- VS Code-like workbench: a dockview layout with persistence and reset; a menu bar and a status bar with
  a busy indicator, problem counts, git head and preview link; dark and light themes.
- zustand store:
  - dirty tracking by deep compare, per-graph undo/redo with coalescing;
  - save and compile, WebSocket sync with resync after any gap;
  - conflict handling (Reload / Keep mine; Overwrite / Cancel before save/compile);
  - debounced validation including YAML diagnostics.
- Typed REST and WebSocket clients.
- Command registry with palette, quick open and one global key listener. Shortcuts are input-safe and
  handle keyboard layouts (letters by `event.key`).
- Markdown dialogs for agent questions with Later / Esc, toasts and a notification bell (accessible roles).
- Typed UI event bus, including `addNode` / `focusInspector` for the M2 panels.
- Panels, editors and tutorial are placeholders with fixed export names and `data-tour` roots.

**Tests & tooling**
- vitest projects `node` and `ui`; `npm run typecheck` also checks `templates/tsconfig.json`; `client/`
  is included in the root tsconfig.
- Playwright global setup builds the UI once per run. The `vg` fixture starts one temp project and server
  per test and never leaks.
- `e2e/smoke.spec.ts` and `e2e/compile-loop.spec.ts`: the compile loop in the browser with a scripted
  fake agent, plus cancel.
- The first wip build: `wip/20260928-221128/`.

**Notable fixes from the adversarial reviews**
- Shared: one-sided or non-canonical links when dangling links came alive; serializers crashing on
  mistyped JSON; extract-to-subgraph reordering fan-in; O(n²) paste (283 ms → 14 ms); `__proto__` names.
- Server core:
  - saves failed during a merge (`commit -- .`);
  - projects inside an ignoring parent repository could never commit;
  - a missing `.gitignore` top-up;
  - re-init swept pending changes into a commit;
  - cancel/done races around `build/latest`;
  - `ENAMETOOLONG` temp names;
  - WSL `/mnt` edits never seen.
- Server layer:
  - the watcher lost an external edit made within 50 ms of a server write;
  - a stopped server lingered for 10 s;
  - Ctrl+C under `npm run dev` force-exited without cleanup;
  - the unix-socket check failed open;
  - `--open` did nothing on WSL without `wslview`;
  - the e2e harness leaked servers;
  - `vibegraph help` created a folder called `help`.
- Client:
  - a foreign or committed `instance.json` could route the agent to another (even remote) server;
  - `--compile ""` cleared all problems;
  - crashes on non-UTF-8 arguments, huge timeouts and closed stdio.
- Templates:
  - audio never unlocked on touch devices;
  - page theming set the wrong variable;
  - a fragile `cd` in the build step;
  - no identifier rules for generated code;
  - "exit 2: do not retry" would have ended the agent's loop.
- UI:
  - a malformed `/api/all` hung the loading bar;
  - save/compile silently overwrote docs changed on disk;
  - missed file events before the first WebSocket open;
  - Ctrl+Z on QWERTZ matched Ctrl+Y;
  - focus stolen after quick open;
  - no-op edits created undo steps;
  - several accessibility gaps.

**Known gaps carried into M2+** (the first two were closed in M2)
- Graph editor, inspector and panels, node type editor, tutorial and in-app docs are placeholders.
- Previews are served from the same origin as the API.
- Old compile folders are never pruned.
- Not verified on macOS / Windows (Windows is planned for M5) or with a real Claude Code session end to end.

### M0 — scaffold & contracts
- Toolchain: Node 22, TypeScript 7, Vite 8, React 19, MUI 9, dockview-react 8, @xyflow/react 12, zustand 5, vitest 5, Playwright 1.63.
- Binding spec (`docs/spec.md`), shared types (`src/shared/types.ts`) and API contract (`src/shared/api.ts`).
- Repo docs: README, AGENTS, PROCESS, architecture.
