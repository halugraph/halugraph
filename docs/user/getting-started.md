# Getting started

This page takes you from nothing to a running app: install vibegraph, start a project, connect the
AI agent, patch a first graph, save, compile and try the result.

## What you need

| | why | check with |
|---|---|---|
| **Node.js 22** or newer | runs vibegraph and builds your apps | `node --version` |
| **git** | every save is a git commit | `git --version` |
| **Python 3.8** or newer | the agent talks to vibegraph through a small python tool | `python3 --version` |
| **Claude Code** | the AI agent that compiles your graphs | `claude --version` |
| a modern browser | Chrome or Edge recommended (Web MIDI, camera, microphone); Firefox and Safari work for most apps | |

vibegraph runs on **Linux and macOS** (Windows support is planned; on Windows use WSL for now).
The first compile of a project downloads the build tools (Vite) with npm, so you need an internet
connection once.

## Install vibegraph

From a checkout of the vibegraph repository:

```bash
npm install
npm run build
npm link            # optional: makes the `vibegraph` command available everywhere
```

Without `npm link`, run it as `node /path/to/vibegraph/bin/vibegraph.js` instead of `vibegraph`.
Work-in-progress builds (`wip/<timestamp>/vibegraph/`) need no install at all:
`node wip/<timestamp>/vibegraph/bin/vibegraph.js <folder>`.

## Start a project

Pick a folder for your project — it does not have to exist yet — and start vibegraph on it:

```bash
vibegraph ~/art/my-first-app
```

The first time, vibegraph **initializes** the folder: it creates the project files (graphs, the node
library, the agent's manual and tools), makes it a git repository and commits everything. Then it
starts the server and prints:

```
vibegraph 0.1.0 — project "my-first-app" at /home/you/art/my-first-app
vibegraph: listening on http://127.0.0.1:4747/
vibegraph: agent socket /home/you/art/my-first-app/util/vibegraph.sock
Start your agent:  cd /home/you/art/my-first-app && claude   then say: "Read AGENTS.md and strictly follow it."
vibegraph: previews on http://127.0.0.1:4748/preview/
vibegraph: initialized a new project (115 files, committed 3f2a9c1)
```

The last line appears only the first time. The *previews* line is where your built apps are served —
on a port of their own, next to vibegraph's (see [Compiling and preview](compiling-and-preview.md#the-preview)).

Open the URL in your browser (vibegraph opens it for you when you start it from a terminal). Keep
this terminal running — stopping it (`Ctrl+C`) stops vibegraph. Next time, run the same command:
the project is only initialized once.

Good to know:

* One vibegraph runs **per project**. Several projects can run side by side; each gets its own ports
  (the first one 4747 for the editor and 4748 for previews, the next one the free ports after that).
  `vibegraph list` shows what is running, `vibegraph stop <folder>` stops one.
* `vibegraph init <folder> --name "Night Synth" --description "A dreamy synth"` only creates the
  project, without starting it. `vibegraph --help` lists every option.
* Starting vibegraph in a folder that is already running just tells you where it runs (and opens the
  browser there).

## Connect the agent

The agent is Claude Code, running **in your project folder**. Open a second terminal:

```bash
cd ~/art/my-first-app
claude
```

and tell it:

> Read AGENTS.md and strictly follow it.

`AGENTS.md` is the agent's operating manual — vibegraph put it into your project. The agent
introduces itself to vibegraph and then *waits for work*. In the browser the agent chip in the menu
bar turns green, and the **Agent** panel shows it as connected. From now on you don't need to watch
its terminal: everything it has to say appears in vibegraph (status bar, notifications, questions,
the Problems panel). See [The AI agent](agent.md) for the details.

## Your first patch

vibegraph opens with the **Welcome** page. Click **Open main graph** (or double-click `main` in the
Explorer). The main graph starts with two nodes: a comment with hints and the **App** node — the
`output` node that *is* your app.

Let's build a button that counts its clicks:

1. **Add a button.** Drag `ui/button` from the **Library** onto the canvas (or double-click the
   empty canvas and type `button`, then Enter).
2. **Add a label.** Same for `ui/label`.
3. **Wire them.** Drag from the button's `clicked` output (right side) to the label's `text` input
   (left side). A wire appears.
4. **Say what the label does.** Click the label and write its **action** in the Inspector:
   *Show how many times the button was clicked.*
5. **Put both on the page.** Wire the button's `element` and the label's `element` outputs into the
   App node's `content` input. Everything wired into `content` becomes the page, in wire order.
6. **Describe the app.** Select the App node and write its action, e.g. *A tiny page with a big
   friendly button and the click count below it, centred on a dark background.*

```
 ┌───────────────┐            ┌──────────────┐
 │ button1       │ clicked ──▶│ text  label1 │
 │ ui/button     │            │ ui/label     │
 │       element ├──┐         │      element ├──┐
 └───────────────┘  │         └──────────────┘  │     ┌──────────────┐
                    │                           └────▶│ content  App │
                    └────────────────────────────────▶│              │
                                                      └──────────────┘
```

The finished patch also ships as an example: `examples/hello-button` in the Explorer.

## Save

Press **Ctrl+S** (on macOS: Cmd+S). Every save is a **git commit** of your graphs and node types —
you can always go back (see [Git and history](git-and-history.md)). Unsaved documents show a dot in
their tab and in the Explorer; the Save button in the menu bar shows one too.

## Compile

Press **F5** (or click **Compile** in the menu bar). vibegraph saves first, takes a snapshot of your
graphs and sends a *compile* to the agent. While it works you see its progress in the status bar
and the **Compiles** panel. It may ask you a question in a dialog — answer it, or click **Later** and
answer when you are ready. Problems it finds (a contradiction, a missing wire) show up in the
**Problems** panel and as badges on the nodes; click one to jump to the node.

A compile of a small graph takes a minute or two; the very first one takes longer because the agent
installs the build tools.

## Try it

When the build is ready you get a notification and the **Preview** panel reloads with your app.
Click the button! The URL bar at the top of the Preview is a real address
(`…/preview/latest/`) — open it in its own tab. To open it on your phone, start vibegraph with
`--host 0.0.0.0` (see [Compiling and preview](compiling-and-preview.md#the-preview)).

Not what you imagined? Change an action ("make the count huge and pink"), save, compile again. The
agent reuses the code of nodes you did not change, so later compiles are faster.

## Where to go next

* **Help → Tutorial** walks through the same steps interactively.
* Open the examples in `graphs/examples/`: a synth, shader art, an image filter, a music visualizer
  and a two-voice synth built from a [subgraph](subgraphs.md).
* Open [examples/sketch-to-app](graph:examples/sketch-to-app): its App carries a hand-drawn layout
  sketch the agent builds the page from, and its chime node carries the sound the app plays. Show the
  agent what you mean the same way — draw a sketch, paste a screenshot, record a sound: see
  [Attachments](attachments.md).
* Read [Concepts](concepts.md) to understand what you just did, and
  [Keyboard and mouse](keyboard-and-mouse.md) to patch faster.
