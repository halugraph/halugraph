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

## Quick start

```bash
npm install && npm run build
node bin/vibegraph.js ~/art/my-first-app        # initializes the folder and opens the UI
# in another terminal:
cd ~/art/my-first-app && claude
> Read AGENTS.md and strictly follow it.
```

Then patch in the browser, press **Ctrl+S** to save (every save is a git commit) and **F5** to compile.
The build appears in the Preview panel and at `http://127.0.0.1:4747/preview/latest/`.

New here? The UI offers an interactive tutorial on first launch (Help → Tutorial).

## What `vibegraph <folder>` creates

```
.vg            project marker (YAML: version, name, description, main graph)
graphs/        your graphs (YAML), folders allowed
nodes/         node type definitions (YAML), seeded with a standard library
agents/        the agent's notes, memory, compiles and builds
process/       compile.md & friends — the procedures the agent follows
tools/         cmd/vibegraph-client (python3) + doc/vibegraph-client.md
util/          runtime files (unix socket, instance info)
AGENTS.md      the agent's operating manual
```

## Documentation

* User guide: [`docs/user/`](docs/user) (also inside the app: Help → Documentation)
* Specification: [`docs/spec.md`](docs/spec.md)
* Architecture: [`docs/architecture.md`](docs/architecture.md)
* Contributing: [`AGENTS.md`](AGENTS.md), [`PROCESS.md`](PROCESS.md)

## Development

```bash
npm test            # all unit/integration tests (parallel)
npm run test:py     # python client tests
npm run test:e2e    # Playwright end-to-end
npm run typecheck
npm run dev         # server + Vite dev server
```

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (for the agent client).
