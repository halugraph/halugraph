# Welcome to halugraph

**Patch your app as a graph. Let an AI be the compiler.**

halugraph is a visual patching environment — in the spirit of VVVV, Max or plugdata — for building
web apps: interactive toys, synths, visualizers, generative art, little tools. You place **nodes**,
wire them together and write in plain words what each node should do. An AI coding agent (Claude
Code, Codex or OpenCode) reads your graph and writes a real web app from it, which you try right away in the
**Preview**. halugraph starts the agent for you, in a terminal inside the app.

```
   you                          halugraph                 the agent (Claude Code, Codex, OpenCode)
 ┌──────────────┐  save  ┌──────────────────────┐  compile  ┌──────────────────────────┐
 │ patch nodes, │ ─────▶ │ keeps your files,    │ ────────▶ │ reads the graph, writes  │
 │ write actions│        │ commits them to git, │           │ one module per node,     │
 │              │ ◀───── │ shows the preview    │ ◀──────── │ builds the app           │
 └──────────────┘ preview└──────────────────────┘  build    └──────────────────────────┘
```

The graph is the program. The **action** you write on each node is its source code. The agent is
the compiler — it also answers questions, asks you when something is unclear and reports problems
right on your nodes.

## Where to start

| if you want to… | read |
|---|---|
| install halugraph and build your first app | [Getting started](getting-started.md) |
| run it on Windows (PowerShell, Command Prompt or Git Bash) | [Getting started › Windows](getting-started.md#windows) |
| understand graphs, nodes, ports and actions | [Concepts](concepts.md) |
| find your way around the window | [The editor](editor.md) |
| show the agent a sketch or a screenshot, or put a sound or a picture into your app | [Attachments](attachments.md) |
| look up a shortcut or mouse gesture | [Keyboard and mouse](keyboard-and-mouse.md) |
| know what the agent does and how to talk to it | [The AI agent](agent.md) |
| start the agent with one click, install Claude Code, Codex or OpenCode, or use the built-in terminal | [Terminal and agent launcher](terminal-and-agents.md) |
| understand compiles, builds and the preview | [Compiling and preview](compiling-and-preview.md) |
| browse the built-in nodes or make your own | [The node library](node-library.md) · [Node reference](docs:node-reference) |
| reuse a patch inside another one | [Subgraphs](subgraphs.md) |
| look at an atto program as a graph | [Programs](programs.md) |
| read or edit the files by hand | [File formats](file-formats.md) |
| go back to an earlier version, or push your project to GitHub | [Git and history](git-and-history.md) |
| use halugraph in the browser on halugraph.com | [halugraph.com](cloud.md) |
| fix something that does not work | [Troubleshooting](troubleshooting.md) · [FAQ](faq.md) |

> **New here?** A new project opens as one chat with a short guide: say what you want to make, choose an AI, and see how the
> result becomes a graph. **Help → Tutorial** starts the guide again at any time. **Help → Hands-on tour** shows how to build a
> graph yourself, in about three minutes and in a scratch graph of its own.

## The words we use

| word | meaning |
|---|---|
| **project** | a folder with a `.hlg` file; everything lives in it, under git |
| **graph** | one patch (a YAML file in `graphs/`); `main` is the one compiled by default |
| **node** | one box in a graph: an instance of a node type, with an id, ports and an action |
| **node type** | what kind of node it is — `ui/slider`, `audio/oscillator`, … (a YAML file in `nodes/`) |
| **action** | your plain-language description of what *this* node should do |
| **port**, **wire** | inputs on the left, outputs on the right; wires carry values and events between them |
| **attachment** | a file on a node: a *reference* (a sketch, a screenshot — guides the agent) or an *embed* (a sample, a picture — shipped in the app) |
| **compile** | one agent run that turns a graph into an app build |
| **preview** | the built app, served by halugraph so you can try it |
| **terminal** | a command window inside halugraph, in your project folder; the agent runs in one |
| **MCP** | the standard way AI agents use another program's tools; Claude Code, Codex and OpenCode reach halugraph's tools through it ([more](agent.md#connected-via-mcp)) |

## Getting help inside the app

* **Help → Documentation** opens these pages (search them with the box at the top left).
* **Help → Keyboard shortcuts** (`Ctrl+/`) shows every shortcut.
* **Ctrl+Shift+P** opens the command palette: every action of the app, searchable.
* Ask the agent: write to it in the **Agent** panel — "why is my synth silent?" works.
