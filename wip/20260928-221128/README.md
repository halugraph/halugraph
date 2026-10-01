# halugraph wip build 20260928-221128 — M1 headless core + UI shell

Built from commit `f967c25` on 2026-09-28T19:11:28.456Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8. No `npm install` needed — the server is a single bundled file.

```bash
node wip/20260928-221128/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Then open the printed URL. To attach the AI compiler, in another terminal:

```bash
cd ~/halugraph-test/my-project && claude
> Read AGENTS.md and strictly follow it.
```

## What's in this build

**Milestone M1 — headless core + UI shell.** Everything below the graph editor works end to end; the
editor panels themselves (graph canvas, inspector, explorer, library, problems, agent, preview…) are
placeholders that M2 replaces.

### Works now

- `halugraph <folder>` initializes a project (git repo + initial commit): `.hlg`, `graphs/` (main + 7
  examples), `nodes/` (75 node types: UI, audio, media, graphics, data, math, logic, time, text, MIDI, input +
  output/freeform/graph-input/graph-output/subgraph/comment), `agents/`, `process/compile.md`,
  `tools/cmd/halugraph-client`, `util/`, `AGENTS.md`, `CLAUDE.md`, `.claude/settings.json`.
- One server per project (a second start prints "already running" and exits 3); many projects at once
  (`halugraph list`, `halugraph stop <folder>`).
- The agent protocol: `tools/cmd/halugraph-client hello | wait | ask | dialog | notify | status | error |
  errors | log | compile … | graph | validate | events | ping` over the unix socket in `util/`.
- The web UI shell: VS-Code-like workbench (dockable panels, layout persisted), menus, command palette
  (Ctrl+Shift+P), quick open (Ctrl+P), status bar with agent presence, live busy/progress bar, problem
  counts, git head, preview link; markdown dialogs from the agent with action buttons; toasts.
- Compile pipeline without a real agent: Run → Compile (F5) snapshots graphs/nodes into
  `agents/compiles/<timestamp>/input/` and queues an event; builds are served at `/preview/<id>/` and
  `/preview/latest/`.

### Try this

1. Start it on a new folder, open the printed URL.
2. In a second terminal inside the project, play the agent by hand:
   ```bash
   tools/cmd/halugraph-client hello
   tools/cmd/halugraph-client status agent "Thinking hard" --state busy --progress 0.4   # watch the status bar
   tools/cmd/halugraph-client notify "Agent ready" --level success                    # toast
   tools/cmd/halugraph-client ask "Which colour scheme?" --choice Dark --choice Neon    # dialog in the UI
   tools/cmd/halugraph-client error "Slider is not wired to anything" --graph main --node app --severity warning
   tools/cmd/halugraph-client wait        # then press Compile (F5) in the UI → the compile event arrives
   ```
3. Or attach Claude Code for real: `claude` in the project, then "Read AGENTS.md and strictly follow it."
   (The compile process currently generates JavaScript; the TypeScript template lands in M2.)

### Known gaps (next: M2)

- Graph editor, inspector, explorer, library, problems/agent/preview/compiles/history panels, node type
  editor, tutorial and in-app docs are placeholders.
- Previews are served from the same origin as the API (moving to a separate origin in M2).
- MCP transport (M3) and Windows (M4) are planned.

### Test status

2861 vitest + 217 python + 5 Playwright tests green; typecheck clean.
