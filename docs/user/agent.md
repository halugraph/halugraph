# The AI agent

The agent is **Claude Code** or **Codex**, running in your project folder next to halugraph —
usually in a terminal tab that halugraph opens for it. It is your compiler: it turns graphs into apps. It is also a collaborator: it answers questions about your patch, edits
graphs and node types when you ask, and tells you when something does not add up.

## How it connects

```
  your browser                 halugraph (server)                  terminal: claude
 ┌────────────┐   Compile   ┌─────────────────────┐   wait    ┌─────────────────────────┐
 │ the editor │ ──────────▶ │ event queue         │ ◀──────── │ follows AGENTS.md       │
 │            │ ◀────────── │ statuses, dialogs,  │ ────────▶ │ tools/cmd/              │
 └────────────┘  live state │ problems, previews  │  event    │   halugraph-client …    │
                            └─────────────────────┘           └─────────────────────────┘
```

1. Pick **Claude Code** or **Codex** on the **Start the compiler agent** card — in the Agent panel or on
   the Welcome page — and press **Start Claude Code** (or **Start Codex**); or use **Start agent** at the
   left of the status bar. halugraph opens a terminal tab in the project folder and
   starts the agent there with **"Read AGENTS.md and strictly follow it."** The first time, answer its
   trust question in that tab. See [Terminal and agent launcher](terminal-and-agents.md).
   Or start it yourself (**Manual instructions**): in the project folder run `claude` (or `codex`) and
   say the same sentence. halugraph prints this line when it starts, and the card has copy buttons for
   it — on Windows for the shell you pick: PowerShell, Command Prompt or Git Bash; see
   [Getting started › Windows](getting-started.md#connect-claude-code-on-windows).
2. `AGENTS.md` is the agent's operating manual, created with your project. It tells the agent how
   to talk to halugraph — only through the small command-line tool `tools/cmd/halugraph-client` —
   and what it may touch.
3. The agent says hello with its name, reads its memory (`agents/memory.md`), sets its status to
   *Ready* and starts **the wait loop**. Codex introduces itself with
   `tools/cmd/halugraph-client hello --name Codex` (`AGENTS.md` tells it to); the name tells halugraph
   how to explain the waiting to this agent.

**On Windows** Claude Code runs the same commands in **Git Bash** — its *Bash tool*, which
needs Git for Windows. `AGENTS.md` tells it to use that tool rather than its PowerShell tool, where
the procedures' commands break. Each call of `tools/cmd/halugraph-client` takes 0.6 to 1 second there
(Git Bash and Python starting up); setting `HALUGRAPH_PYTHON` to your `python.exe` saves a little.
To run the tool yourself, use `tools/cmd/halugraph-client ping` in Git Bash and
`tools\cmd\halugraph-client.cmd ping` in Command Prompt or PowerShell (in the project folder). If you
read its output into Windows PowerShell 5.1 (`… | ConvertFrom-Json`), run
`[Console]::OutputEncoding = [Text.Encoding]::UTF8` first, or names with letters like `é` arrive
garbled.

## The wait loop

The agent spends its time waiting for the next **event**:

```
 ┌─▶ halugraph-client wait ──▶ an event arrives ──▶ handle it ──▶ status "Ready" ─┐
 └────────────────────────────────────────────────────────────────────────────────┘
```

A `wait` blocks for up to nine minutes; if nothing happened it returns a *timeout* and the agent
simply waits again. (Codex waits in shorter steps, under five minutes each, because of how it runs
commands — you don't notice the difference.) It never stops on its own — only when halugraph shuts down (or you tell it to stop
in its terminal).

| event | when | what the agent does |
|---|---|---|
| **compile** | you pressed Compile (`F5`) | follows `process/compile.md`: reviews the graph, plans, writes the app, builds it, reports ([details](compiling-and-preview.md)) |
| **message** | you wrote to it in the Agent panel | does what you asked, answers with a notification or a dialog |
| **answer** | you answered a question after it stopped waiting for you | continues the task that needed the answer |
| **cancel** | you cancelled a compile | stops working on it right away |
| **timeout** | nothing happened for a while | waits again |
| **shutdown** | halugraph is stopping | leaves the loop and tells you in its terminal |

Events queue up while the agent is busy — you can press Compile twice or send three messages; they
are handled one after the other. The Agent panel shows how many are waiting.

## Is it connected?

The **agent chip** in the menu bar and the dot at the left of the status bar tell you:

| state | meaning |
|---|---|
| ● **waiting** (green) — *Claude Code is ready* (or *Codex is ready*) in the Agent panel | connected and idle — ready for work |
| ● **connected** (blue) — *Claude Code is working* | connected and working on something (see its status) |
| ○ **no agent** | no agent has talked to halugraph in the last 90 seconds |

Only an agent that introduced itself counts: its first `hello` (or, after a restart of halugraph, its
first `wait`). Running `halugraph-client ping` or `graphs` yourself in a terminal does not make an
agent appear.

With no agent, halugraph still works: you can patch, save and even press Compile — the compile waits
in the queue until an agent connects. The Agent panel then shows the **Start the compiler agent** card,
and the status bar has **Start agent**.

## Statuses and progress

While it works, the agent keeps you informed without flooding you:

* **status lines** — "Compiling synth…", "Ready" — in the status bar and the Agent panel;
* **progress** of a compile — "Generating node modules (4/9)", with a progress bar — in the status
  bar and the Compiles panel;
* **notifications** — short results ("Build 20260928-181500 ready", "Added a reverb after the
  filter") as toasts; the bell keeps them;
* **log entries** — breadcrumbs in the Agent panel's timeline ("Reused 12 of 14 node modules").

## The Agent panel

Everything between you and the agent in one place:

* **who is there** — connected or not, its name, when it was last seen, and **"N requests waiting"**
  when your compiles and messages queue up while it is busy (or not connected yet);
* its **statuses** with progress bars;
* **open questions** — the ones you postponed with *Later*; click **Answer** to bring one back;
* the **timeline** — its log entries, its notifications, your messages and the questions you answered;
* the **message box** at the bottom, with **quick prompts** — chips that fill in the box:
  *Check before I compile* (a review of the main graph, without changing files), *Explain this graph*
  and *Suggest improvements* — and the **context chip**.

With no agent connected, the panel shows the **Start the compiler agent** card: Claude Code, Codex, or
the manual instructions with copy buttons ([more](terminal-and-agents.md#start-the-agent)). While the
agent runs in a terminal tab, **Open its terminal** shows that tab — look there when it asks for a
permission.

## Talking to the agent

Write in the **Agent** panel's message box (`Enter` sends, `Shift+Enter` for a new line), or use
**Run → Message the agent…**. The message carries **context**: the graph you are working on and the
selected nodes, so "make this one pulse with the beat" knows what *this one* is — the context chip
above the box shows it; click the chip to leave the context out. What you type is kept as a draft
until you send it. Other ways to start a conversation:

* right-click a node → **Ask agent about this node**, or the **Ask the agent** box at the bottom of the
  Inspector (leave it empty to ask for a review of the node);
* **Ask agent to fix** in the Problems panel sends the problems you see (after filtering) — even
  with no agent connected: the request waits in the queue until one connects.

Things you can ask:

* **questions** — "why is my synth silent?", "what does the envelope's gate do?"
* **changes to a patch** — "add a reverb after the filter", "rename slider1 to cutoff", "lay out this
  graph more tidily";
* **new node types** — "make me a node that turns the webcam into ASCII art";
* **fixes** — "fix the problems in synth".

When the agent changes a file, the editor reloads it by itself and the agent tells you what it
changed. Nothing is committed until **you** save — look at the change, keep it with `Ctrl+S`, or undo
it with `Ctrl+Z`. If you had unsaved edits in the same graph, halugraph asks whether to **Reload**
(take the agent's version) or **Keep mine**.

The agent cannot press Compile for you — if you ask it to build, it will ask you to press `F5`.

## Custom ports

When you compile, the agent sees which ports you added to a node yourself (`"custom": true` in the
graph it reads) and implements each one from its name, its description and the node's action — so a
clear description matters. If you keep adding the same port to a node type, the agent may suggest
making it a default of that type (or use **Add to node type defaults** yourself). See
[Adding your own ports](editor.md#adding-your-own-ports).

## Attachments

Files you attach to nodes ([Attachments](attachments.md)) reach the agent with the graph: each with
its name, role, type, size, picture size or duration and your description, and the file itself in the
compile's snapshot.

* **References** — it opens every picture, sketch and PDF with its Read tool and treats it as part of
  the node's action: a sketch on the App is the layout it builds. Its `plan.md` has an *Attachments*
  table saying how it read each one. It **cannot hear** sounds: it goes by your description, and asks
  you when a sound decides something and has no description.
* **Embeds** — it copies each file into the app and makes the node load it by its name, so a
  `media/audio` node plays exactly your sample. References are never copied into the app.

A picture with a sentence works best: *"the knobs should look like these"*, *"this is the order of the
sections, top to bottom"*.

## Questions and dialogs

When something is genuinely unclear ("Should the synth be polyphonic?"), the agent asks. A dialog
appears with its question, maybe some choices and a text field.

* Answer it, and the agent continues immediately.
* Or click **Later** (or press `Esc`): the dialog moves to the status bar as "1 question". Keep
  working; answer when you are ready. If the agent stopped waiting in the meantime it continued with a
  sensible assumption (it tells you which), and it picks up your answer as soon as you give it.

The agent also uses dialogs to explain things at length (what it changed, a list of assumptions) —
these have an **OK** button.

## Problems

During a compile the agent reviews your graph like a compiler reviews code (the checklist is in
`process/review.md`) and reports what it finds in the **Problems** panel, attached to the node, port,
node type or file it is about:

| severity | meaning |
|---|---|
| ⛔ **error** | that part cannot be built sensibly (a contradiction, an impossible request, a type mismatch) |
| ⚠ **warning** | it was built with an assumption you should check |
| ℹ **info** | a suggestion |

At the start of each compile the agent clears its old problems and reports again what still applies.
You can dismiss problems yourself, or clear all of the agent's problems at once.

## What the agent may edit

| path | owner | the agent… |
|---|---|---|
| `graphs/`, `nodes/` | you | edits them **only when you ask** in a message |
| `assets/` | you (halugraph adds the files you attach) | reads them; never changes, renames or deletes them |
| `.hlg`, `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.codex/` | you | reads them; changes them only when asked |
| `agents/compiles/<id>/input/` | halugraph | never touches it (the compile's snapshot) |
| `agents/compiles/<id>/plan.md`, `app/`, `build.log` | the agent | writes them during a compile |
| `agents/compiles/build/<id>/` | the agent's build | written by the build |
| `agents/compiles/build/latest/` | halugraph | never touches it |
| `agents/memory.md`, `agents/notes/`, `agents/tmp/` | the agent | its memory, notes and scratch space |
| `process/` | you | follows it — change it to change how the agent works |
| `tools/cmd/halugraph-client` | halugraph | uses it, never changes it |
| `util/` | halugraph | never touches it |

The agent **never runs git commits**: saving is yours. `.claude/settings.json` pre-approves the
commands Claude Code needs (the halugraph client, npm, node, reading files), so it can work without
asking your permission for every step in its terminal. For Codex, `.codex/config.toml` keeps it in its
sandbox (it may change files in the project; its commands have no network) and `.codex/rules/` lets
the halugraph client out of the sandbox; anything else that needs more, Codex asks you first. Codex
reads both only after you trusted the folder
([more](terminal-and-agents.md#the-first-time-trust-the-folder)).

## Memory

`agents/memory.md` is the agent's long-term memory: what the project is, your taste ("likes neon on
black"), decisions ("cutoff sliders are logarithmic") and lessons ("Safari needs a click before
audio"). The agent updates it after every compile or meaningful task and reads it when it starts —
so a new session (of Claude Code or of Codex) picks up where the last one left off. It is a normal file: read it,
edit it, tell the agent to forget something.

## Changing how the agent works

Everything the agent does is written down in your project, in plain markdown:

* `AGENTS.md` — the manual (startup, the loop, how to talk to you, who owns what);
* `process/compile.md` — the compile procedure, step by step;
* `process/review.md` — how to review a graph and which problems to report;
* `process/node-authoring.md` — how to write node types and edit graphs on request.

Change them to change the agent ("always use a dark theme", "never ask questions — assume"). Tell a
running agent to re-read `AGENTS.md` afterwards.

## Starting, stopping, restarting

* Starting a second agent on the same project works but is rarely useful: events go to whichever
  waits first.
* If the agent's session ends (you closed its terminal, the context filled up), press **Start agent**
  again — or **Restart** in its ended tab, or start `claude` / `codex` yourself and say the same
  sentence. Queued events are not lost.
* If halugraph stops, an agent running in one of **its** terminals stops too: the terminals end with
  halugraph. Start halugraph again and press **Start agent**. An agent in a terminal window of your own
  tells you in its terminal and retries for a couple of minutes; start halugraph again and tell it to
  continue.

Trouble connecting? See [Troubleshooting](troubleshooting.md#the-agent-does-not-connect).
