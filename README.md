# vibegraph

**Patch your app as a graph. Let an AI be the compiler.**

vibegraph is a visual, node-based environment — in the spirit of VVVV and plugdata — for building
*vibe-coded* web applications. You place nodes (Slider, Oscillator, Shader, Image, File, Math, DAC, …),
wire them together and describe in plain words what each node should do. An AI coding agent
(Claude Code) running next to vibegraph reads your graph and generates a real single-page application
(Vite), which you try instantly in the built-in preview.

It is made for artists: the graph is the program, the node **action** text is the source code, and the
agent replaces the compiler.

```
 ┌────────────┐   wires + actions    ┌───────────────┐   events (wait)    ┌──────────────┐
 │  you, in   │ ───────────────────▶ │   vibegraph   │ ◀────────────────▶ │  Claude Code │
 │  the web UI│ ◀─── preview, errors,│    server     │  vibegraph-client  │  (compiler)  │
 └────────────┘      dialogs, status └───────────────┘                    └──────────────┘
                                        │ git commit on save   │ agents/compiles/<ts>/…
```

> **Status:** early development. Milestones M1 (headless core), M2 (the web UI), M3 (node attachments:
> sketches, screenshots, sounds, files) and M4 (Windows support) are done: you can patch, sketch, attach,
> save, compile and preview entirely in the browser, on Linux or Windows. Next: an integrated terminal with
> an agent launcher — Claude Code or Codex — (M5) and an MCP transport (M6) — see [`PROCESS.md`](PROCESS.md)
> and [`CHANGELOG.md`](CHANGELOG.md).

## What you can do

* **Patch** on a canvas: drag node types from the Library, wire ports, carry all wires of a port to
  another with Shift- or right-drag, quick-add with a double-click, undo everything.
* **Describe** each node in plain words in the Inspector — the action text is the source code. Invent your
  own inputs and outputs on any node with the **+** after its last port.
* **Show, don't tell** with attachments on any node. A **reference** guides the agent — a layout sketch, a
  screenshot of an app you like, a mood board, an example sound; an **embed** ships inside your app — the
  sample a `media/audio` node plays, the picture a `media/image` node shows, a CSV, a font. Drop files on a
  node, paste a screenshot with Ctrl+V (on empty canvas it becomes a sticky note), record a sound, take a
  webcam photo, or draw in the built-in **sketch pad** (pen with stylus pressure, shapes, arrows, text, trace
  over a screenshot — saved as a PNG the agent can look at, and still editable). Nodes show a paperclip, a
  thumbnail and a play button; File → Clean up unused attachments tidies `assets/`. Try the
  `examples/sketch-to-app` graph.
* **Organize** graphs and node types in the Explorer; wrap a selection into a subgraph (Ctrl+G); edit or
  create node types in the node type editor.
* **Save** (Ctrl+S) — every save is a git commit, listed in History.
* **Compile** (F5) — Claude Code, running in the project folder, turns the graph into a Vite + TypeScript
  app; follow it in the status bar, Compiles and Agent panels, answer its questions in the UI, and see
  its findings in Problems. Each compile starts from a copy of the previous app (libraries included), so
  the agent only rewrites what changed; old compiles can be deleted from the Compiles panel.
* **Try** the result in the Preview panel (phone / tablet / desktop sizes) or its own browser tab.
  Generated apps run on their own origin, so they cannot reach the vibegraph API.
* **Learn** with the interactive tutorial (Help → Tutorial), the built-in user guide (Help →
  Documentation) and the shortcuts overview (Ctrl+/). Dark and light themes.

## Quick start

```bash
npm install && npm run build
node bin/vibegraph.js ~/art/my-first-app        # initializes the folder and opens the UI
# in another terminal:
cd ~/art/my-first-app && claude
> Read AGENTS.md and strictly follow it.
```

`vibegraph` prints where it listens (the UI on `http://127.0.0.1:4747/`, previews on
`http://127.0.0.1:4748/preview/` — the next free ports when those are busy). Then patch in the browser,
press **Ctrl+S** to save (every save is a git commit) and **F5** to compile the main graph. The build
appears in the Preview panel and at `http://127.0.0.1:4748/preview/latest/`.

### On Windows

You need **Node.js 22** or newer, **Git for Windows** (it brings Git Bash — Claude Code runs its commands
there, so install it even if you use PowerShell) and **Python 3.8** or newer from python.org (tick *Add
python.exe to PATH*; the `python3` that opens the Microsoft Store is not needed — vibegraph's agent client
finds a working python by itself, or set `VIBEGRAPH_PYTHON`). In Command Prompt:

```bat
npm install && npm run build
bin\vibegraph.cmd "%USERPROFILE%\art\my-first-app"
```

or in PowerShell (`npm.cmd`, because Windows' default setting refuses PowerShell's `npm` script with
*running scripts is disabled*):

```powershell
npm.cmd install; npm.cmd run build
.\bin\vibegraph.cmd "$env:USERPROFILE\art\my-first-app"
```

(`node bin/vibegraph.js <folder>` works in every shell, Git Bash included.) vibegraph then prints the
command that starts the agent in *your* shell, for example `Start your agent (PowerShell):  Set-Location
-LiteralPath 'C:\Users\you\art\my-first-app'; claude`, and the Agent panel offers the same for
PowerShell, Command Prompt and Git Bash. Start `claude` there and say *Read AGENTS.md and strictly follow
it.* Claude Code uses Git Bash (its Bash tool) for vibegraph's procedures; the project's `AGENTS.md` tells
it so. Ctrl+C (or closing the window) stops vibegraph cleanly. Details: [getting started](docs/user/getting-started.md),
[troubleshooting](docs/user/troubleshooting.md), and [spec §10](docs/spec.md#10-platform-support) for the
exact behaviour.

New here? The UI offers a 3-minute interactive tutorial on first launch (Help → Tutorial); it patches a
scratch graph and leaves your own graphs alone. The user guide starts at
[`docs/user/index.md`](docs/user/index.md).

Useful commands (`vibegraph` = `node bin/vibegraph.js` unless you `npm link` it):

```bash
vibegraph <folder>             # init if needed + start (one server per project; port 4747, +1… when busy)
vibegraph init <folder>        # init only
vibegraph list                 # running servers on this machine
vibegraph stop <folder>        # stop the server of that project
vibegraph --help               # all options (--port, --preview-port, --host, --no-open, --poll, --max-attachment-mb, …)
```

## What `vibegraph <folder>` creates

```
.vg            project marker (YAML: version, name, description, main graph)
graphs/        your graphs (YAML), folders allowed — main.yml + examples/
nodes/         node type definitions (YAML), seeded with a standard library of 75 types
assets/        files attached to nodes (sketches, screenshots, sounds …), content-addressed and immutable
agents/        the agent's notes, memory, compiles and builds
process/       compile.md & friends — the procedures the agent follows
tools/         cmd/vibegraph-client (python ≥ 3.8; + a .cmd for cmd.exe / PowerShell) + doc/vibegraph-client.md
util/          runtime files (unix socket, instance info)
AGENTS.md      the agent's operating manual   (CLAUDE.md points Claude Code at it)
README.md      what the project is, for people opening the folder
.claude/       pre-approved permissions for the agent
.gitignore     keeps node_modules, builds and runtime files out of git
.gitattributes keeps text files LF (also on Windows) and attachments binary
```

The folder becomes a git repository with an initial commit. Inside an existing repository vibegraph
never creates a nested one: saves are committed to that repository, limited to the project folder
(unless that repository ignores the folder — then the project gets its own).

## Documentation

* User guide (also inside the app: Help → Documentation): [start here](docs/user/index.md) ·
  [getting started](docs/user/getting-started.md) · [concepts](docs/user/concepts.md) ·
  [the editor](docs/user/editor.md) · [attachments & sketches](docs/user/attachments.md) ·
  [keyboard & mouse](docs/user/keyboard-and-mouse.md) ·
  [the agent](docs/user/agent.md) · [compiling & preview](docs/user/compiling-and-preview.md) ·
  [node library](docs/user/node-library.md) · [subgraphs](docs/user/subgraphs.md) ·
  [file formats](docs/user/file-formats.md) · [git & history](docs/user/git-and-history.md) ·
  [troubleshooting](docs/user/troubleshooting.md) · [FAQ](docs/user/faq.md)
* Specification: [`docs/spec.md`](docs/spec.md)
* Architecture: [`docs/architecture.md`](docs/architecture.md)
* Changes: [`CHANGELOG.md`](CHANGELOG.md)
* Contributing: [`AGENTS.md`](AGENTS.md) (repository map, rules), [`PROCESS.md`](PROCESS.md) (how we work)
* Per area: [`src/shared`](src/shared/README.md), [`src/server`](src/server/README.md),
  [`src/ui`](src/ui/README.md), [`templates`](templates/README.md), [`client/tests`](client/tests/README.md),
  [`e2e`](e2e/README.md) — most of them also have an `AGENTS.md` (rules) and a `PROCESS.md` (workflow)

## Development

```bash
npm test            # all vitest tests (node + ui projects, parallel)
npm run test:py     # python client tests (client/tests; finds a working python, also on Windows)
npm run test:e2e    # Playwright end-to-end (builds the UI itself)
npm run typecheck   # tsc for the repo and for templates/
npm run test:all    # all of the above + build
npm run dev         # server from source + Vite dev server (project: .dev-project/)
```

Running Playwright next to someone else's run in the same checkout? Give each run its own output folder:
`npx playwright test --output <dir>` (or `PW_OUTPUT_DIR=<dir>`).

Working in WSL? Run any command on real Windows (a Windows-side checkout, Windows Node / Git / Python):
`node scripts/win-test.mjs --key <name> -- npx vitest run src/server` (`--shell bash` for Git Bash,
`--playwright` for e2e; see [`AGENTS.md`](AGENTS.md)).

### Screenshots

There are no checked-in screenshots; make current ones of every panel, dialog, menu and tutorial step, in
both themes and two window sizes, against a real server and project:

```bash
node scripts/screenshots.mjs /tmp/vg-shots                                   # everything (~2–3 min)
node scripts/screenshots.mjs /tmp/vg-shots --theme light --size 1280x800 --only 'inspector|menu'
node scripts/screenshots.mjs --help
```

The files land in `/tmp/vg-shots/<theme>-<W>x<H>/<nn>-<scene>.png`, with a list in `index.md`.

Requirements: Node ≥ 22, git (on Windows: Git for Windows), python ≥ 3.8 (for the agent client). Linux and
Windows are tested; macOS should work but has not been tried yet.
