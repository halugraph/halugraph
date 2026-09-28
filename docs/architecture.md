# Architecture

```
                 ┌──────────────────────────── browser ─────────────────────────────┐
                 │ React UI (src/ui)                                                 │
                 │  zustand store ── REST (/api/*) ──┐      ┌── WebSocket (/ws) ◀──┐ │
                 │  dockview workbench, xyflow graph │      │  state/files/notify  │ │
                 └───────────────────────────────────┼──────┼──────────────────────┼─┘
                                                     ▼      │                      │
┌──────────────────────── vibegraph server (src/server, one per project) ─────────────────────┐
│ Express app (same routes on TCP :4747 and unix socket util/vibegraph.sock)                   │
│  ├─ ProjectStore: graphs/, nodes/, .vg  (atomic writes, echo-suppressed chokidar watcher)    │
│  ├─ Git: commit on save, history                                                             │
│  ├─ AgentBridge: event queue + long-poll waiters, presence, statuses, dialogs, diagnostics,  │
│  │               notifications, log  ──▶ broadcasts ServerState                             │
│  ├─ CompileManager: snapshot → agents/compiles/<id>/input, records, build/latest copy       │
│  └─ static: /preview/<id>/ (agents/compiles/build/<id>), / (dist/ui)                         │
└───────────────────────────────────────────────▲──────────────────────────────────────────────┘
                                                │ HTTP over unix socket (or TCP)
                             tools/cmd/vibegraph-client (python3, stdlib)
                                                ▲
                              Claude Code agent (follows AGENTS.md, process/compile.md)
                                                │ writes
                            agents/compiles/<id>/app → vite build → build/<id>
```

## Modules

* **src/shared** — pure TypeScript used by both server and UI: `types.ts` (data model), `api.ts` (wire
  contract), `yaml.ts` (parse/serialize with diagnostics, never throws), `links.ts` (`node.port` links),
  `graph.ts` (immutable graph operations keeping connections symmetric), `validate.ts` (diagnostics),
  `resolve.ts` (graph + inlined node definitions for the agent), `names.ts`.
* **src/server** — `cli.ts` (commands), `init.ts` (project seeding from `templates/project`), `store.ts`,
  `watcher.ts`, `git.ts`, `instance.ts` (lock + registry), `bridge.ts` (agent bridge), `compiles.ts`,
  `http.ts` (routes), `ws.ts`, `server.ts` (composition, listen, shutdown).
* **src/ui** — `state/` (store, workbench API, local dialogs), `api/` (REST + WS clients), `layout/`
  (menu bar, workbench, status bar), `editors/graph` (canvas, nodes, wiring interactions, quick-add),
  `editors/nodetype`, `panels/` (explorer, library, inspector, problems, agent, preview, compiles,
  history, welcome, docs), `dialogs/`, `commands/`, `tutorial/`.

## Key flows

* **Save**: UI → `POST /api/save` (dirty docs) → store writes atomically → `git add -A && git commit` →
  WS `saved` → UI marks docs clean.
* **Compile**: UI → `POST /api/compile` → snapshot to `agents/compiles/<id>/input` → `compile` event queued →
  agent's `wait` returns it with instructions → agent runs `process/compile.md` → `compile done` → server
  copies build to `build/latest` → WS state/notification → Preview reloads.
* **Questions**: agent `ask` → dialog broadcast → user answers in UI → blocked `ask` returns (or an
  `answer` event is queued if it timed out).
* **External edits** (agent edits YAML): watcher → WS `files` → UI reloads clean docs / flags conflicts.
