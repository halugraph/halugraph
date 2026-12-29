# halugraph

**Patch your app as a graph. Let an AI be the compiler.**

halugraph is a visual, node-based environment — in the spirit of VVVV and plugdata — for building
*vibe-coded* web applications. You place nodes (Slider, Oscillator, Shader, Image, File, Math, DAC, …),
wire them together and describe in plain words what each node should do. An AI coding agent
(Claude Code, Codex or OpenCode) running next to halugraph — in a terminal tab of the app — reads your graph and generates a real single-page application
(Vite), which you try instantly in the built-in preview.

It is made for artists: the graph is the program, the node **action** text is the source code, and the
agent replaces the compiler.

```
 ┌────────────┐   wires + actions    ┌───────────────┐   events (wait)    ┌──────────────┐
 │  you, in   │ ───────────────────▶ │   halugraph   │ ◀────────────────▶ │  Claude Code,│
 │  the web UI│ ◀─── preview, errors,│    server     │  MCP tools, or the │  Codex or    │
 └────────────┘      dialogs, status └───────────────┘  halugraph-client  │  OpenCode    │
                                                                          │  (compiler)  │
                                                                          └──────────────┘
                                        │ git commit on save   │ agents/compiles/<ts>/…
```

> **Status:** early development. Milestones M1 (headless core), M2 (the web UI), M3 (node attachments:
> sketches, screenshots, sounds, files), M4 (Windows support), M5 (an integrated terminal with an agent
> launcher for Claude Code or Codex), M6 (halugraph as MCP tools for the agent) and M7 (a Push button, and a
> multi-user **cloud mode**, live on halugraph.com since release 0.1.0-de9c6fb, 2026-10-02) are done: you can
> patch, sketch, attach, save, start the agent, compile, preview and push entirely in the browser, on Linux or
> Windows. **Desktop packages** — a Windows installer and a one-line install for Linux and macOS (a preview
> there), with signed automatic updates — are on halugraph.com since release 0.1.0-547ebb3 (2026-10-03).
> Next: integration (M8) — see [`PROCESS.md`](PROCESS.md) and [`CHANGELOG.md`](CHANGELOG.md).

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
* **Start the agent** from the app: the *Start the compiler agent* card (Agent panel, Welcome, Preview;
  **Start agent** in the status bar) picks **Claude Code**, **Codex** or **OpenCode**, shows whether it is installed (and how to install or update it), and runs
  it in a terminal tab with *Read AGENTS.md and strictly follow it.* — answer its one-time "trust this
  folder" question there (OpenCode asks none, but needs a model: until halugraph sees one, it starts OpenCode
  without that first prompt and says what to type). Or follow the manual instructions in a terminal of your own.
* **Terminal tabs** (`` Ctrl+` ``, `` Ctrl+Shift+` `` for another): real shells in the project folder
  (your login shell; Git Bash or PowerShell on Windows) that survive a page reload, follow the theme and
  have find, links and copy / paste. Inside a terminal every key goes to the shell. They are on only when
  halugraph listens on this machine (`--no-terminal` turns them off).
* **The agent uses halugraph's own tools.** Every new project comes with an MCP server (`.mcp.json`, and
  the same in `.codex/config.toml` and `opencode.json`): once you trust the folder, Claude Code and Codex
  (OpenCode at once) call halugraph
  directly — waiting for your compiles, asking you questions in the UI, *looking* at your reference
  sketches and screenshots. The Agent panel, Welcome and the status bar say whether it is connected
  *via MCP* or *via the command-line client* (`tools/cmd/halugraph-client`, which keeps working as the
  fallback).
* **Compile** (F5) — the agent, running in the project folder, turns the graph into a Vite + TypeScript
  app; follow it in the status bar, Compiles and Agent panels, answer its questions in the UI, and see
  its findings in Problems. Each compile starts from a copy of the previous app (libraries included), so
  the agent only rewrites what changed; old compiles can be deleted from the Compiles panel. Or ask the agent
  to change something **and compile** ("add a reverb after the filter and compile"): it edits the graph and
  requests the compile itself — only when a message you typed asks for one — and a toast shows the request
  with **Cancel compile**.
* **Try** the result in the Preview panel (phone / tablet / desktop sizes) or its own browser tab.
  Generated apps run on their own origin, so they cannot reach the halugraph API.
* **Push** your project to GitHub (or any git remote) with the Push button; a rejected push offers Pull
  and merge or Push as a new branch, and nothing is ever force-pushed.
* **Work in the cloud** *(M7, live on halugraph.com)*: `halugraph-cloud` runs halugraph as one service for many
  artists — GitHub sign-in, an allow list, an isolated workspace per artist, the same UI at
  `/<login>/<project>/`, previews on their own domain — or, for demos, **password sign-in** instead of GitHub
  (`auth: password`). **Publish** puts a finished build on the internet at `https://<login>.<publish domain>/<project>/`
  (on halugraph.com: `halugraph.cc`), with the artist's chosen default project at `https://<login>.<publish domain>/`;
  published sites stay up while the workspace sleeps. Administrators can **pin** published works to the publish domain
  itself (`https://halugraph.cc/`), the **Featured page**: the first work fills the screen and starts at once, the
  others start one at a time. A republished work waits for an administrator's approval, and an artist can turn on
  **Don't feature my works** (spec §13.16). **Download .zip** gives the artist the project with its history
  (no hooks, only its remotes and branch settings), and New project → Start from → **Upload a .zip** makes a new
  project from one, checked as hostile in the workspace (cloud only: locally the project is a folder of your own).
  "halugraph.com keeps no backups — Push or Download .zip is your backup." Try it locally with `npm run dev:cloud` (fake GitHub users alice
  and bob, sites on `http://alice.hlgpub.localhost:<port>/`, the Featured page on `http://hlgpub.localhost:<port>/` once
  alice pins a work on the admin page; add `-- --auth password` for passwords: alice /
  alice-demo, bob / bob-demo); the design and its security model are in [spec §13](docs/spec.md).
* **Start in a chat.** A new project opens as one conversation with a short scripted guide that leads from the first message to the
  graph, the Preview and the full editor.
* **Learn** with that guide (Help → Tutorial), the Hands-on tour (Help → Hands-on tour), the built-in user guide (Help →
  Documentation) and the shortcuts overview (Ctrl+/). Dark and light themes.

## Quick start

**Download** halugraph from [https://halugraph.com/_/download](https://halugraph.com/_/download) — for your user
only, no administrator rights, about 2–4 MB:

* **Windows 10 / 11:** **Download for Windows** (an installer: Start menu, desktop icon, the `halugraph` command,
  uninstall in *Settings → Apps*). The installer is not code-signed, so the browser and SmartScreen warn about it
  the first time ([what to click](docs/user/troubleshooting.md#the-browser-says-the-file-isnt-commonly-downloaded)).
* **Linux and macOS** (macOS: a preview, not yet tested on a Mac), in a terminal:

  ```bash
  curl -fsSL https://halugraph.com/install.sh | sh
  ```

The packages hold halugraph only: they check for Node.js 22+, Git, Python 3.8+ and an AI agent and link the
official installers (`halugraph check` lists them again). Double-click the **halugraph** icon and choose a folder:
an empty one becomes a new project, a project opens. Installed copies update themselves (at most once a day, signed;
`halugraph update --off`), and `halugraph uninstall` removes them — projects stay. The checksums on the download page
catch a damaged download; there is no check of a download outside halugraph.com yet (the repository is private):
see [what the checks protect](docs/user/troubleshooting.md#what-the-checks-protect).

**From a checkout** instead:

```bash
npm install && npm run build
node bin/halugraph.js ~/art/my-first-app        # initializes the folder and opens the UI
```

In the UI, pick **Claude Code**, **Codex** or **OpenCode** on the Welcome page (or in the Agent panel) and press **Start Claude
Code** / **Start Codex** / **Start OpenCode** (or use **Start agent** in the status bar): a terminal tab opens and runs the agent with *Read AGENTS.md and strictly follow it.* The first time, it asks
whether you trust the folder — select **Yes, I trust this folder** with the arrow keys before `Enter` (Codex: *1.
Trust and continue*) — that also switches on halugraph's MCP tools for the agent. OpenCode asks nothing (it reads
the project's `opencode.json`) but needs a model: set one up with `/connect` in OpenCode (or `opencode auth login`);
until halugraph sees one, it starts OpenCode without the first prompt — nothing goes to OpenCode's free trial model
by accident — and the card says what to type. Prefer your own terminal? The same works by hand:

```bash
cd ~/art/my-first-app && claude          # or: codex, opencode
> Read AGENTS.md and strictly follow it.
```

`halugraph` prints where it listens (the UI on `http://127.0.0.1:4747/`, previews on
`http://127.0.0.1:4748/preview/` — the next free ports when those are busy). Then patch in the browser,
press **Ctrl+S** to save (every save is a git commit) and **F5** to compile the main graph. The build
appears in the Preview panel and at `http://127.0.0.1:4748/preview/latest/`.

### On Windows

You need **Node.js 22** or newer, **Git for Windows** (it brings Git Bash — Claude Code and OpenCode run
their commands there, so install it even if you use PowerShell) and **Python 3.8** or newer from python.org (tick *Add
python.exe to PATH*; the `python3` that opens the Microsoft Store is not needed — halugraph's agent client
finds a working python by itself, or set `HALUGRAPH_PYTHON`). In Command Prompt:

```bat
npm install && npm run build
bin\halugraph.cmd "%USERPROFILE%\art\my-first-app"
```

or in PowerShell (`npm.cmd`, because Windows' default setting refuses PowerShell's `npm` script with
*running scripts is disabled*):

```powershell
npm.cmd install; npm.cmd run build
.\bin\halugraph.cmd "$env:USERPROFILE\art\my-first-app"
```

(`node bin/halugraph.js <folder>` works in every shell, Git Bash included.) **Start agent** in the UI runs
Claude Code, Codex or OpenCode in a terminal tab (Git Bash when installed, else PowerShell). For your own window,
halugraph prints the command that starts the agent in *your* shell, for example `Start your agent (PowerShell):  Set-Location
-LiteralPath 'C:\Users\you\art\my-first-app'; claude`, and the launcher's *Manual instructions* offer the
same for PowerShell, Command Prompt and Git Bash. Start `claude` there and say *Read AGENTS.md and strictly follow
it.* Claude Code uses Git Bash (its Bash tool) for halugraph's procedures; the project's `AGENTS.md` tells
it so. Ctrl+C (or closing the window) stops halugraph cleanly. Details: [getting started](docs/user/getting-started.md),
[troubleshooting](docs/user/troubleshooting.md), and [spec §10](docs/spec.md#10-platform-support) for the
exact behaviour.

New here? A new project opens as a chat whose guide takes you from there (Help → Tutorial starts it again). Help → Hands-on tour
patches a scratch graph with you in 3 minutes and leaves your own graphs alone. The user guide starts at
[`docs/user/index.md`](docs/user/index.md).

Useful commands (`halugraph` = `node bin/halugraph.js` unless you `npm link` it):

```bash
halugraph <folder>             # init if needed + start (one server per project; port 4747, +1… when busy)
halugraph                      # the project this folder is in; elsewhere: choose a folder
halugraph init <folder>        # init only
halugraph list                 # running servers on this machine
halugraph stop <folder>        # stop the server of that project (stop --all: every one)
halugraph check                # what halugraph needs on this computer, and what is missing
halugraph update [--on|--off]  # an installed copy: update now, or turn automatic updates on / off
halugraph uninstall            # remove an installed copy (projects stay)
halugraph --help               # all options (--port, --preview-port, --host, --no-open, --poll, --max-attachment-mb, --no-terminal, …)
```

## What `halugraph <folder>` creates

```
.hlg           project marker (YAML: version, name, description, main graph)
graphs/        your graphs (YAML), folders allowed — main.yml + examples/
nodes/         node type definitions (YAML), seeded with a standard library of 75 types
assets/        files attached to nodes (sketches, screenshots, sounds …), content-addressed and immutable
agents/        the agent's notes, memory, compiles and builds
process/       compile.md & friends — the procedures the agent follows, the client's commands, each agent's notes
tools/         cmd/halugraph-client (python ≥ 3.8; + a .cmd for cmd.exe / PowerShell), cmd/halugraph-mcp.mjs
               (halugraph's MCP server for the agent, Node) + doc/ for both
util/          runtime files (unix socket, instance info)
AGENTS.md      the agent's operating manual: the loop + an index of process/ (CLAUDE.md points Claude Code at it
               and at its notes; Codex and OpenCode read it natively)
README.md      what the project is, for people opening the folder
.mcp.json      tells Claude Code to start halugraph's MCP server (tools/cmd/halugraph-mcp.mjs)
.claude/       pre-approved permissions for the agent (incl. halugraph's MCP tools)
.codex/        Codex settings: sandbox, a rule that lets the agent client reach halugraph, the MCP server
opencode.json  OpenCode settings: the MCP server, Git Bash for its commands, what it may do without asking
.gitignore     keeps node_modules, builds, runtime files and OpenCode's plans (.opencode/plans/) out of git
.gitattributes keeps text files LF (also on Windows) and attachments binary
```

The folder becomes a git repository with an initial commit. Inside an existing repository halugraph
never creates a nested one: saves are committed to that repository, limited to the project folder
(unless that repository ignores the folder — then the project gets its own).

## Documentation

* User guide (also inside the app: Help → Documentation): [start here](docs/user/index.md) ·
  [getting started](docs/user/getting-started.md) · [concepts](docs/user/concepts.md) ·
  [the editor](docs/user/editor.md) · [attachments & sketches](docs/user/attachments.md) ·
  [keyboard & mouse](docs/user/keyboard-and-mouse.md) ·
  [the agent](docs/user/agent.md) · [terminal & agent launcher](docs/user/terminal-and-agents.md) ·
  [compiling & preview](docs/user/compiling-and-preview.md) ·
  [node library](docs/user/node-library.md) · [subgraphs](docs/user/subgraphs.md) ·
  [file formats](docs/user/file-formats.md) · [git & history](docs/user/git-and-history.md) ·
  [halugraph.com (cloud)](docs/user/cloud.md) ·
  [troubleshooting](docs/user/troubleshooting.md) · [FAQ](docs/user/faq.md)
* Specification: [`docs/spec.md`](docs/spec.md)
* Architecture: [`docs/architecture.md`](docs/architecture.md)
* Changes: [`CHANGELOG.md`](CHANGELOG.md)
* Contributing: [`AGENTS.md`](AGENTS.md) (repository map, rules), [`PROCESS.md`](PROCESS.md) (how we work)
* Per area: [`src/shared`](src/shared/README.md), [`src/server`](src/server/README.md),
  [`src/ui`](src/ui/README.md), [`src/cloud`](src/cloud/README.md), [`src/dashboard`](src/dashboard/README.md),
  [`deploy/ornio`](deploy/ornio/README.md), [`templates`](templates/README.md), [`client/tests`](client/tests/README.md),
  [`e2e`](e2e/README.md) — most of them also have an `AGENTS.md` (rules) and a `PROCESS.md` (workflow)

## Development

```bash
npm test            # all vitest tests (node + ui projects, parallel)
npm run test:py     # python client tests (client/tests; finds a working python, also on Windows)
npm run test:e2e    # Playwright end-to-end (builds the UI itself)
npm run typecheck   # tsc for the repo and for templates/
npm run test:all    # all of the above + build
npm run dev         # server from source + Vite dev server (project: .dev-project/; terminals work there too)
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
node scripts/screenshots.mjs /tmp/hlg-shots                                  # everything (~2–3 min)
node scripts/screenshots.mjs /tmp/hlg-shots --theme light --size 1280x800 --only 'inspector|menu'
node scripts/screenshots.mjs --help
```

The files land in `/tmp/hlg-shots/<theme>-<W>x<H>/<nn>-<scene>.png`, with a list in `index.md`.

Requirements: Node ≥ 22, git (on Windows: Git for Windows), python ≥ 3.8 (for the agent client). Linux and
Windows are tested; macOS should work but has not been tried yet.

The desktop packages are built with `npm run package` (needs `makensis` and zig 0.17.0) and signed by the owner
with `npm run sign-release` — see [`packaging/README.md`](packaging/README.md), [`DEPLOY.md`](DEPLOY.md) and
[spec §14](docs/spec.md).

## License

MIT — see [`LICENSE`](LICENSE).
