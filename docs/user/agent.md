# The AI agent

The agent is **Claude Code**, **Codex** or **OpenCode**, running in your project folder next to halugraph —
usually in a terminal tab that halugraph opens for it. It is your compiler: it turns graphs into apps. It is also a collaborator: it draws what you
tell it as graphs, answers questions about your patch, makes node types when you ask, and tells you when something does not add up.

## How it connects

```
  your browser                 halugraph (server)                  terminal: claude
 ┌────────────┐   Compile   ┌─────────────────────┐   wait    ┌─────────────────────────┐
 │ the editor │ ──────────▶ │ event queue         │ ◀──────── │ follows AGENTS.md       │
 │            │ ◀────────── │ statuses, dialogs,  │ ────────▶ │ halugraph's MCP tools   │
 └────────────┘  live state │ problems, previews  │  event    │ (or halugraph-client)   │
                            └─────────────────────┘           └─────────────────────────┘
```

1. Pick **Claude Code**, **Codex** or **OpenCode** on the **Start the compiler agent** card — in the Agent
   panel or on the Welcome page — and press **Start Claude Code** (or **Start Codex**, **Start OpenCode**); or
   use **Start agent** at the left of the status bar. halugraph opens a terminal tab in the project folder and
   starts the agent there with **"Read AGENTS.md and strictly follow it."** The first time, answer its
   trust question in that tab (OpenCode asks none, but needs a model first:
   [set one up](terminal-and-agents.md#opencode-set-up-a-model-first)). See
   [Terminal and agent launcher](terminal-and-agents.md).
   Or start it yourself (**Manual instructions**): in the project folder run `claude` (or `codex`,
   `opencode`) and say the same sentence. halugraph prints this line when it starts, and the card has copy buttons for
   it — on Windows for the shell you pick: PowerShell, Command Prompt or Git Bash; see
   [Getting started › Windows](getting-started.md#connect-claude-code-on-windows).
2. `AGENTS.md` is the agent's operating manual, created with your project. It tells the agent how
   to talk to halugraph — through **halugraph's MCP tools**, which Claude Code, Codex and OpenCode find in
   their tool list by themselves ([Connected via MCP](#connected-via-mcp)), or else through the small
   command-line tool `tools/cmd/halugraph-client` — and what it may touch.
3. The agent says hello, reads its memory (`agents/memory.md`), sets its status to
   *Ready* and starts **the wait loop**. On the command-line tool, Codex introduces itself with
   `tools/cmd/halugraph-client hello --name Codex` and OpenCode with
   `tools/cmd/halugraph-client hello --name OpenCode` (`AGENTS.md` tells them to); the name tells halugraph
   how to explain the waiting to this agent. Over MCP, and in a terminal tab
   that halugraph started for an agent, halugraph knows the program by itself.

**On Windows** Claude Code runs the procedures' commands in **Git Bash** — its *Bash tool*, which
needs Git for Windows. `AGENTS.md` tells it to use that tool rather than its PowerShell tool, where
those commands break. OpenCode runs them in Git Bash too: the project's `opencode.json` tells it to
(`"shell": "bash"`), and halugraph's terminals tell it where Git Bash is
([more](troubleshooting.md#opencode-runs-its-commands-in-powershell-or-wsl)). Each call of `tools/cmd/halugraph-client` takes 0.6 to 1 second there
(Git Bash and Python starting up); setting `HALUGRAPH_PYTHON` to your `python.exe` saves a little.
Over MCP the agent's calls to halugraph skip that start-up.
To run the tool yourself, use `tools/cmd/halugraph-client ping` in Git Bash and
`tools\cmd\halugraph-client.cmd ping` in Command Prompt or PowerShell (in the project folder). If you
read its output into Windows PowerShell 5.1 (`… | ConvertFrom-Json`), run
`[Console]::OutputEncoding = [Text.Encoding]::UTF8` first, or names with letters like `é` arrive
garbled.

## The wait loop

The agent spends its time waiting for the next **event**:

```
 ┌─▶ wait for an event ──▶ an event arrives ──▶ handle it ──▶ status "Ready" ─────┐
 └────────────────────────────────────────────────────────────────────────────────┘
```

A wait (`wait_for_event` over MCP, `halugraph-client wait` on the command-line tool) blocks for up to
nine minutes; if nothing happened it returns a *timeout* and the agent simply waits again. (Codex on
the command-line tool waits in shorter steps, under five minutes each, because of how it runs
commands — you don't notice the difference.) It never stops on its own — only when halugraph shuts
down (or you tell it to stop in its terminal).

| event | when | what the agent does |
|---|---|---|
| **compile** | you pressed Compile (`F5`), or asked the agent to compile | follows `process/compile.md`: reviews the graph, plans, writes the app, builds it, reports ([details](compiling-and-preview.md)) |
| **message** | you wrote to it in the Agent panel | does what you asked, answers with a notification or a dialog |
| **answer** | you answered a question after it stopped waiting for you | continues the task that needed the answer |
| **cancel** | you cancelled a compile | stops working on it right away |
| **task** | work it handed to a background agent is finished, failed or has a question, or you cancelled it | tells you the result, or asks you ([Background work](#background-work)) |
| **timeout** | nothing happened for a while | waits again |
| **shutdown** | halugraph is stopping | leaves the loop and tells you in its terminal |

Events queue up while the agent is busy — you can press Compile twice or send three messages; they
are handled one after the other. The Agent panel shows how many are waiting.

### Messages that came through your assistant

A line or an answer marked **via Claude** (or another name) in the chat was passed on by an assistant app you connected, not typed in the project
window. halugraph tells the agent that such a message may be misheard and that it does not count as a yes to anything that deletes work, uses your
sign-ins, pushes or publishes. For these the agent is told to ask a question that **only the project window can answer**. halugraph refuses an answer to
it that comes from anywhere else. How to connect one: [Your own assistant](cloud.md#your-own-assistant).

### It draws while you talk

Say what you want, and the agent puts it into the graphs. You do not have to ask for a graph, and it does not ask whether it
should draw. Then it says in a sentence or two what it drew, and you correct it.

* **What the app should be or do** goes into the main graph. A part with its own name and about four nodes or more, such as "the
  echo" or "the scoreboard", becomes a [subgraph](subgraphs.md).
* **Ideas, decisions and open questions** go into a [map](concepts.md#maps), `maps/main`, which is never compiled. The agent makes it
  by itself only when your conversation is [stored with the project](#what-is-stored), because a map repeats what you said in a file
  that is committed. Otherwise it draws a map when you ask for one.
* **Questions and small talk** change nothing. Neither does "just talking" or "leave the graphs alone".

What you made wins. The agent asks before it removes, rebuilds, splits or tidies anything it did not add in this conversation, and it
changes node types only when you ask.

**To turn it off,** tell it: *"Only change graphs when I ask."* It writes that into `agents/memory.md` and follows it from then on; delete
the line, or tell it, to turn it on again. For a single message, start with "just talking". A message you leave out of the stored
conversation, **Ask agent to fix** and a review change graphs only when they ask for it.

A project made with an older halugraph works the same way, without any change to its files.

### How it changes your graphs

The agent can change graphs in one go with a list of operations: add and wire nodes, move a part into a subgraph, rename a
graph. halugraph applies the whole list or, when one of them does not fit, nothing. It wires both ends, updates the nodes that
use a changed graph and places new nodes beside what they are wired to. Your nodes stay where they are. The editor shows all
of the change at once, and the changed nodes glow for a moment.

Each change is a card in the conversation: what it is, and which graphs it touched.

* **Show** opens the graph with the changed nodes selected.
* **Undo** takes the change back. What you did since stays. If the two do not fit together, for example because you
  edited a node the agent added, nothing is changed and the card says so: undo the later changes first, or change it by hand.
  When the agent made several changes for one message, the last card also has **Undo all**. An undo has a card too, and its
  **Undo** brings the change back. A wire that the change cut in a graph that uses the changed one comes back too. The agent is
  told what you undid with your next message, and when it changes a graph again before that.
* **Save** commits it. Until then the card says *Not saved yet*, afterwards in which commit it is.

The last 50 changes can be undone, until halugraph restarts. After that, and for YAML files the agent wrote by hand, use
`Ctrl+Z` in the graph or [git](git-and-history.md).

While an agent works, the editor follows it: it brings the changed graph to the front and moves the canvas to the changed
nodes, but not while you work on a canvas or type somewhere else. **View → Follow the agent** turns this off.

### Background work

**Claude Code** can hand long work — a compile, or anything over about two minutes — to a second agent that runs in the
background. The agent you talk to is then free again: it answers your messages while the compile runs, and the Agent
panel says *Ready to talk — 1 task running in the background.* You need to set nothing up.

* Compiles still run one at a time: a second `F5` waits until the first compile has ended. Your messages do not wait.
* When the background agent needs a decision, the agent you talk to asks you, and the work goes on after your answer.
* You can cancel at any time: a compile where you always cancel it (the Compiles panel, **Run → Cancel compile**), any
  other task on its card. What it already wrote stays.
* halugraph cannot see whether a background agent still runs. If a card shows no news for a long time, ask the agent, or
  cancel.

**Codex** and **OpenCode** cannot start agents in the background. They do one thing after the other: a message you send
during a compile waits until the agent has finished it. A project created with an older halugraph keeps its older
`AGENTS.md` and command-line tool, so an agent on that tool also works one thing after the other there.

## Is it connected?

The **agent chip** in the menu bar and the dot at the left of the status bar tell you:

| state | meaning |
|---|---|
| ● **Agent waiting** (green) — *Agent is ready* in the Agent panel | connected and idle — ready for work |
| ● **Agent connected** (blue) — *Agent is working* | connected and working on something (see its status) |
| ○ **No agent** | no agent is connected (see below) |

Only an agent that introduced itself counts: its first `hello` (or, after a restart of halugraph, its
first wait). How long it stays shown depends on how it is connected: an agent connected via MCP counts
as long as it runs and disappears at once when it quits; an agent on the command-line tool counts for
90 seconds after its last request. Running `halugraph-client ping` or `graphs` yourself in a terminal,
or `claude mcp list`, does not make an agent appear.

Hover the chip for a sentence such as *The agent is connected via MCP. It is waiting for work.* —
how the agent is connected is described [below](#connected-via-mcp).

halugraph always says *agent* here, whichever program it is. Its terminal tab has the program's name.

With no agent, halugraph still works: you can patch, save and even press Compile — the compile waits
in the queue until an agent connects. The Agent panel then shows the **Start the compiler agent** card,
and the status bar has **Start agent**.

## Connected via MCP

**MCP** — the *Model Context Protocol* — is the standard way for AI agents such as Claude Code, Codex and
OpenCode to use the tools of another program. halugraph offers its tools to the agent that way: wait for your
compiles and messages, ask you a question, show a status or a notification, report a problem, read a
graph — and look at the pictures you attached to a node directly, as pictures.

There is nothing to set up. Every new project carries what the agents need:

* `tools/cmd/halugraph-mcp.mjs` — halugraph's small MCP server for this project; the agent starts it
  itself (with Node.js, which halugraph needs anyway);
* `.mcp.json` and `.claude/settings.json` — tell Claude Code to start it, allow its tools, and keep
  halugraph's long waits in the foreground;
* `.codex/config.toml` — the same for Codex (its MCP server runs outside Codex's sandbox: it only
  talks to halugraph on this computer);
* `opencode.json` — the same for OpenCode: halugraph's MCP server, the shell for its commands (Git Bash on
  Windows), and what it may do without asking ([OpenCode's permissions](#opencodes-permissions)).

Claude Code and Codex read these settings once you **trusted the project folder** — the one question
they ask the first time ([The first time: trust the folder](terminal-and-agents.md#the-first-time-trust-the-folder)).
OpenCode asks nothing: it reads `opencode.json` as soon as it starts in the project folder.
From then on the agent picks up halugraph's tools by itself every time it starts in the project
folder; **Start agent** always starts it there. (In OpenCode the tools are named `halugraph_…`, in its
`/` menu halugraph adds `/halugraph:compile` and `/halugraph:review`.)

**What you see.** While the agent is connected, the Agent panel and the Welcome page say
*Connected via MCP* under its state (hover it for what that means), the status bar shows a small
**MCP** tag after the agent, and the agent chip's tooltip reads *The agent is connected via MCP. It
is waiting for work.* In the agent's terminal you see calls of halugraph's tools, such as
`wait_for_event`, instead of `tools/cmd/halugraph-client` commands. When you quit the agent, it
disappears from halugraph at once.

**Without MCP** the agent uses the command-line tool `tools/cmd/halugraph-client` instead — the way
every agent connected before — and the Agent panel says *Connected via the command-line client*. It
works the same: same events, same questions, same compiles; MCP is only the more direct way to the same
tools. That happens in a project made with an older halugraph (it has no `.mcp.json`), when the agent
was started outside the project folder or before halugraph ran, when you told Claude Code not to use
halugraph's MCP server, and with an agent other than Claude Code, Codex or OpenCode. The command-line tool is a Python
program, and one step of every compile that updates an earlier app still uses it, so keep Python installed
either way. Expected MCP and got the command-line client? See
[Troubleshooting › The agent is not connected via MCP](troubleshooting.md#the-agent-is-not-connected-via-mcp).

## Statuses and progress

While it works, the agent keeps you informed without flooding you:

* **status lines** — "Compiling synth…", "Ready" — in the status bar and the Agent panel;
* **progress** of a compile — "Generating node modules (4/9)", with a progress bar — in the status
  bar and the Compiles panel;
* **notifications** — short results ("Build 20260928-181500 ready", "Added a reverb after the
  filter") as toasts; the bell keeps them;
* **log entries** — breadcrumbs in the Agent panel's timeline ("Reused 12 of 14 node modules");
* **compile updates** — while it compiles, after every step, one short line in plain words: what it just
  did and what comes next ("Planned 9 nodes: 7 reused, 2 new; writing the 2 new ones next"). Also one every
  five modules it writes, one when a long step has gone on for a while (about ten tool calls) without one,
  one before a command that may take a minute or more, and one after each attempt to fix a failing build.
  You follow them in the Agent panel, under the compile they belong to (below).

## The Agent panel

Everything between you and the agent in one place:

* **who is there** — connected or not, when it was last seen, and **"N requests waiting"**
  when your compiles and messages queue up while it is busy (or not connected yet);
* its **statuses** with progress bars;
* **open questions** — the ones you postponed with *Later*; click **Answer** to bring one back;
* the **timeline** — its log entries, its notifications, your messages and the questions you answered;
* a **compile card** in the timeline for each compile, and a **task card** for other background work — see below;
* whether the conversation is **stored with the project** — a line above the message box ([What is stored](#what-is-stored));
* the **message box** at the bottom, with **quick prompts** — chips that fill in the box:
  *Plan it with me* (it asks what you want and draws what you decide), *Check before I compile* (a review of the main graph, without changing files), *Explain this graph*
  and *Suggest improvements* — and the **context chip**.

With no agent connected, the panel shows the **Start the compiler agent** card: Claude Code, Codex, or
the manual instructions with copy buttons ([more](terminal-and-agents.md#start-the-agent)). While the
agent runs in a terminal tab, **Open its terminal** shows that tab — look there when it asks for a
permission.

**Compile cards.** Everything about one compile is grouped in one card. It starts small: the graph, its
state, how long it has been running, the progress bar and the agent's **newest update** on one line. Click its title to
expand it. While the compile is queued or running,
its card stays at the bottom of the timeline — below the messages you send meanwhile. Before the agent's first update a
queued card says *Waiting for the agent…* — or *Preparing — copying the app of …* while halugraph still
copies the previous compile's app into it. (The panel's status list leaves out the compile's progress then:
the card shows it. The status bar still does.) When the compile ends, the card stays where it is and folds
up to its result. **Cancel compile** on the card stops it, and **Open the app** shows the finished app:

* *Built in 4 min 12 s* — with the agent's summary;
* *Failed after 3 min* — with the summary and, while there are any,
  **N problems in the Problems panel** (click it to open them);
* *Cancelled after 1 min*; *Deleted* once you deleted the compile.

An expanded card shows the compile's id, when it started and every line of the compile — the agent's updates and
halugraph's own lines (requested, prepared, cancelled) — with their times; **Show in Compiles** jumps to the compile in the Compiles panel. The
"Build … ready" notification still pops up as a toast and stays in the bell, but the timeline shows it only
once, in the card. What the agent writes after the compile ended (or after you cancelled it) is an ordinary
line below the card.

**Task cards.** [Background work](#background-work) that is not a compile has its own card: the title, *Worker* or
*Workflow*, its state (*Running*, *Needs an answer*, *Done*, *Failed*, *Cancelled*), when it started and its latest three
updates. **Cancel** asks first, then stops it. When it ends, the card folds up to its result; **Show details** lists
every update. A compile that runs in the background has no second card: its compile card shows *Needs an answer*
while the work waits for a decision, and *Background* when you expand it. The status bar counts the other tasks
(*2 tasks*). Tasks are gone after halugraph restarts; the result of one that ended stays as a line when the conversation
is [stored](#what-is-stored).

The updates live in halugraph's memory: they are still there when you
reload the page, but not after halugraph restarts — and a hosted workspace that stopped restarts it too. (Your messages
and the agent's answers come back when you [store the conversation](#what-is-stored).) The
compile's lasting record is its `plan.md`, its summary and the Compiles panel. The timeline keeps the newest
500 lines in all, so a long compile with many updates pushes older chat out sooner.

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

Write to the agent here rather than in its terminal: while it waits for halugraph, what you type into
its terminal reaches it only when that wait ends — up to nine minutes later. (Pressing `Esc` there
interrupts the wait — in Claude Code nothing is lost — but then the agent stops until you tell it to
continue.)

Things you can ask:

* **what you want** — "a metronome with a big start button": the agent draws it;
* **questions** — "why is my synth silent?", "what does the envelope's gate do?"
* **changes to a patch** — "add a reverb after the filter", "rename slider1 to cutoff", "lay out this
  graph more tidily";
* **new node types** — "make me a node that turns the webcam into ASCII art";
* **fixes** — "fix the problems in synth";
* **a change and a compile** — "add a reverb after the filter and compile"
  ([below](#asking-the-agent-to-compile)).

Sending a message first saves your unsaved edits (a commit, as Compile does), because the agent reads
the files: it sees what you see. When the agent changes a file, the editor reloads it by itself — the
canvas keeps its view and selection — and the agent tells you what it changed. Nothing the agent changes
is committed until **you** save — look at the change, keep it with `Ctrl+S`, or undo it with `Ctrl+Z`.
If you edit the same graph while the agent is working on it, halugraph merges the agent's change into your
edits and says so; `Ctrl+Z` takes the agent's part out again. When both of you changed the same thing, it
asks whether to **Reload** (take the agent's version) or **Keep mine**.

### Asking the agent to compile

Say it in the same message — "add a reverb after the filter **and compile**", "make it pink, then build it so I can
try it". The agent makes the change, checks it and requests a compile. A toast says **The agent requested a compile
of "main"**, with what the agent changed and the first line of your message; **Cancel compile** stops it. From then
on it is an ordinary compile: in the Compiles panel and on its card in the Agent panel, both with an **Agent** label
(point at it for the reason and your message), in the status bar and, once built, in the Preview. The agent starts
on it as soon as it has answered you (and handled anything you sent before).

* The agent compiles only when you ask for it in a message you typed (in the [simple view](editor.md#simple-view), while no graph is
  shown, saying what to make or change in the app asks for it) — never on its own, never from inside another
  compile, and not for **Ask agent to fix** in the Problems panel or an empty **Ask the agent** box (a review):
  press `F5` afterwards. Asking for a change is not asking for a compile ("build me a delay node" asks for a node) —
  when in doubt, the agent does not compile and tells you that `F5` will.
* If it asks you something first ("which pink?"), it compiles after your answer, even when you answer later.
* It compiles the main graph — what `F5` builds — unless you name another graph that has an App node.
* It compiles the files on disk: your last save plus the agent's changes. Nothing is saved or committed for it — the
  agent's changes still wait for your `Ctrl+S`. If this window has unsaved edits at that moment (made after you sent
  the message, which saved the ones before), a warning that stays says which ones the compile leaves out: **Save and
  compile again** saves them and compiles once more (in place of the agent's compile, if that one has not finished),
  **Keep it** closes the warning.
* Send a second message that asks for a compile before the agent has started the first compile, or press `F5` while
  the agent is still making the change, and you get one compile with all the changes: the agent's newer request
  replaces the compile nobody has started. The Compiles panel shows the replaced one as cancelled (*replaced by
  compile …*).
* In a project created with an older halugraph, an agent on the command-line tool cannot request compiles (its copy
  of the tool has no such command) and asks you to press `F5`. Agents connected through MCP can.

## What is stored

Your conversation with the agent can be kept in the project, as text files in `agents/conversation/` that anyone can
read. Then it is still there after halugraph restarts, and the history shows what you asked for next to what changed.
halugraph writes these files; your next save commits them.

**You decide.** Above the message box the panel shows what happens:

* *Store this conversation with the project?* — you have not chosen yet, so nothing is stored. Choose **Store from now
  on** or **Don't store**. Earlier messages are not stored.
* **Stored with the project** — click it to leave out the next message, to stop, or to delete stored messages.
* **Not stored** — click it to start storing.

A new project that halugraph makes together with its own git repository starts with *Stored with the project*. Every other
project asks: older ones, cloned or imported ones, and new projects in a repository that was already there. Your choice
counts for this copy of the project on this computer. It is not in the project's files, so another copy asks again, and
so does the cloud. The agent cannot choose for you.

**Anyone who gets the repository can read the stored conversation.** So do not store passwords, keys or private things.
**Push** in halugraph asks once per destination before it sends a conversation, also when you deleted the messages and only
earlier commits of the branch hold them; a `git push` in a terminal does not ask. A published app never contains it.

| what | stored? |
|---|---|
| messages you send, with the graph and nodes they were about | yes |
| the agent's notifications | yes |
| the agent's questions and longer answers (dialogs), and your answers | yes |
| the result of background work that is not a compile | yes |
| drafts, status lines, log lines and compile updates | no |
| the result of a compile | in its own `compile.json`, as always. When the agent requested it, that file also has the first line of your message — not if you had chosen **Don't store** when you sent it, and once you store, not for messages from before that. (A compile requested before you chose keeps its line) |

**Leaving something out.** Choose *Leave out the next message* before you send it, or tick **Don't store my answer** in a
question. The agent's reply to it is not stored either. But the agent still reads it. It is told not to write it down
anywhere, and it may still mention it later. (An agent on the command-line tool of an older project is not told this about
an answer.) What the agent must not know, do not send. After a restart a question whose answer you left out says *No stored
answer*.

**Deleting.** Point at a stored message in the timeline and choose *Delete from the project…*, or delete all of them from
the menu above the message box. Save afterwards to commit that. halugraph then says whether a commit in this copy of the
project still holds the text, as far as git knows. **Earlier commits still contain the text**, and so does
every copy that was pushed, shared or downloaded: halugraph never rewrites history. If it was a password or a key, change
it. To remove text from the history itself you need another tool, such as `git filter-repo`, and everyone needs a fresh
copy afterwards.

**Only on this computer.** Add the line `agents/conversation/` to the project's `.gitignore` before the first save that
would commit the files. They then stay out of git, a push and the `.zip`, and the panel still shows them after a restart.

**Making a public template or example?** Delete the stored conversation before you share it, or start from a fresh copy.

The newest 200 messages (at most 1 MB) come back in the panel; older ones are in the files. Storing stops at 32
MB, until you delete stored messages from the menu. When the files cannot be written, for example because the disk is full, the line above the message box says so; your
messages still reach the agent.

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

* **References** — it looks at every picture and sketch (connected via MCP, halugraph hands them to it
  as pictures; otherwise it opens them with its Read tool), opens every PDF, and treats each as part of
  the node's action: a sketch on the App is the layout it builds. Its `plan.md` has an *Attachments*
  table saying how it read each one. It **cannot hear** sounds: it goes by your description, and asks
  you when a sound decides something and has no description.
* **Embeds** — it copies each file into the app and makes the node load it by its name, so a
  `media/audio` node plays exactly your sample. References are never copied into the app.

A picture with a sentence works best: *"the knobs should look like these"*, *"this is the order of the
sections, top to bottom"*.

## Questions and dialogs

When something is genuinely unclear ("Should the synth be polyphonic?"), the agent asks. A dialog
marked **Agent asks** appears with its question, maybe some choices and a text field.

* Answer it, and the agent continues immediately.
* Or click **Later** (or press `Esc`): the dialog moves to the status bar as "1 question". Keep
  working; answer when you are ready. If the agent stopped waiting in the meantime it continued with a
  sensible assumption (it tells you which), and it picks up your answer as soon as you give it.
* In the [simple view](editor.md#simple-view) the question is not a dialog but a card at the end of the conversation. It waits
  there until you answer.

When the agent has something you should read now — a longer answer to your message, what it changed,
a list of assumptions, a step only you can take ("allow the webcam") — it shows a dialog marked
**Agent says**, usually with just an **OK** button. **Later** puts it aside as "1 message"; the Agent
panel lists it under *Messages to read* (**Read** shows it again). Short news ("Build ready") comes as a
toast in the corner instead.

**Splitting a big compile.** When a compile is big (about 15 or more nodes to write) or has several heavy
nodes to write (three or more shaders, 3D scenes, audio engines, drum machines), an agent that can start
**subagents** (Claude Code and OpenCode can, Codex cannot) may offer to split the work: *"4 worlds as separate subgraphs
plus 3 shaders: 4 subagents in parallel (faster, uses more of your plan's usage) or one by one?"* Answer
**In parallel** or **One by one**. It asks once and remembers your answer in `agents/memory.md` (under
*User preferences*); to change it, tell the agent or edit that line. It waits 100 seconds for your answer: without
one it goes one by one this time, and an answer you give later counts from the next compile. In parallel, each
subagent writes its own nodes' code while the agent itself wires them together and keeps posting the compile's
updates — you see one compile, as always. OpenCode runs its subagents in the foreground: it starts them all
at once and posts an update before and after, but none while they work — and a **Cancel** reaches it only when
they are back.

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
| `graphs/` | you and the agent | draws what you say ([above](#it-draws-while-you-talk)); asks before it removes or rebuilds what it did not add |
| `nodes/` | you | edits them **only when you ask** in a message |
| `assets/` | you (halugraph adds the files you attach) | reads them; never changes, renames or deletes them |
| `.hlg`, `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.codex/`, `.mcp.json`, `opencode.json` | you | reads them; changes them only when asked |
| `agents/compiles/<id>/input/` | halugraph | never touches it (the compile's snapshot) |
| `agents/compiles/<id>/plan.md`, `app/`, `build.log` | the agent | writes them during a compile |
| `agents/compiles/build/<id>/` | the agent's build | written by the build |
| `agents/compiles/build/latest/` | halugraph | never touches it |
| `agents/memory.md`, `agents/notes/`, `agents/tmp/` | the agent | its memory, notes and scratch space |
| `agents/conversation/` | halugraph | reads it at most; never changes it ([What is stored](#what-is-stored)) |
| `process/` | you | follows it — change it to change how the agent works |
| `tools/cmd/halugraph-client`, `tools/cmd/halugraph-mcp.mjs` | halugraph | uses them, never changes them |
| `util/` | halugraph | never touches it |

The agent **never runs git commits**: saving is yours. `.claude/settings.json` pre-approves what
Claude Code needs (halugraph's MCP tools, the halugraph client, npm, node, reading files), so it can
work without asking your permission for every step in its terminal. For Codex, `.codex/config.toml`
keeps it in its sandbox (it may change files in the project; its commands have no network), lets it
use halugraph's MCP tools without asking, and `.codex/rules/` lets the halugraph client out of the
sandbox; anything else that needs more, Codex asks you first. Both read their settings only after you
trusted the folder ([more](terminal-and-agents.md#the-first-time-trust-the-folder)). OpenCode has no sandbox:
`opencode.json` decides what it does without asking — below.

## OpenCode's permissions

OpenCode asks in its terminal tab before it runs a command or edits a file, unless the project's
`opencode.json` allows or refuses it. The rules follow `.claude/settings.json`, so OpenCode works like Claude
Code does here:

* **halugraph's tools** (`halugraph_…`) run without asking.
* **Commands that run without asking:** the halugraph client
  (`tools/cmd/halugraph-client …`, on Windows also `tools/cmd/halugraph-client.cmd …`), `npm install`,
  `npm run build`, `npx vite build`, `node …`, `ls …`, `cat …`, `grep …`, `find …`, `git status`,
  `git diff`, `git log …`, and a few everyday commands, such as `uname -s`, `pwd` and `echo …`. These are not
  a fence: like `node …` and `cp …` (which Claude Code runs without asking too), they can still write files —
  OpenCode checks a command as a whole, so `echo … > notes.txt` runs without asking as well.
* **Commands that ask first:** everything else — for example `curl …`, `git push`, `git commit -m …`,
  `rm -rf …`, `sed …` or `xargs …`.
* **Commands it never runs:** a global npm install (`npm install -g …`, `npm i -g …`), a Playwright browser
  download (`npx playwright install …`), Python packages (`pip …`, `pip3 …`, `python -m pip …`, `uv …`,
  `uvx …`, `pipx …`) and another agent's run (`claude -p …`, `codex exec …`, `opencode run …`) — the same as
  Claude Code. OpenCode refuses them at once, without asking you; the agent goes on without them
  ([A command was denied](troubleshooting.md#a-command-was-denied)).
* **Files it edits without asking:** `agents/…` (its memory, notes and compiles), `graphs/…`, and
  `nodes/…` when you ask it to.
* **Files it never edits:** a compile's snapshot `agents/compiles/<id>/input/…` and its
  `agents/compiles/<id>/compile.json`, and your attachments in `assets/…`.
* **Files it asks before editing:** any other, such as `AGENTS.md`, `opencode.json` or `process/compile.md`.
* These file rules cover OpenCode's edit tools, not what a command writes (see the commands above).
* Web pages it wants to fetch or search ask first too.

**Subagents and plan mode.** OpenCode's *explore* subagent only reads and searches files. Its *general*
subagent writes code like the agent, but gets no halugraph tool and may not run the halugraph client, so it
never takes the agent's compiles and messages. In *plan* mode OpenCode edits nothing but its plan, which it
keeps in `.opencode/plans/` in the project — the project's `.gitignore` leaves those files out of your saves.

**Tools of your other MCP servers** stay allowed, as everywhere in OpenCode (Claude Code asks for them).

**Your own OpenCode settings** (`~/.config/opencode/opencode.json`) come first, the project's rules on top:

* `"permission": "ask"` (ask for everything) still holds for everything the project does not allow.
* Your rules for single commands or for edits do not hold in a halugraph project, because the project's
  rules come after them: with `"bash": { "git push *": "deny" }` a `git push` asks instead of being refused,
  and with `"edit": "ask"` edits in `agents/` still run. A deny that must hold everywhere goes under
  `agent.build.permission` (and `agent.plan.permission`), which OpenCode applies after the project's rules:

```json
{ "agent": { "build": { "permission": { "bash": { "git push *": "deny" } } } } }
```

* An ask-for-everything there (`"bash": "ask"`) makes every command ask — the loop then stops at every
  step ([troubleshooting](troubleshooting.md#opencode-asks-before-every-command)).
* A custom agent of your own gets the project's rules, halugraph's tools included: deny `halugraph_*` in
  its own `permission` if it is a subagent, so it never takes the agent's events.

A project **inside a larger git repository** (a folder of it, not its own repository): OpenCode applies the
edit rules relative to that repository, so every edit asks. That is safe, but asks a lot.

### A project with its own opencode.json

A project made before halugraph supported OpenCode has no `opencode.json` (the launcher's card says so).
Run `halugraph init .` in a terminal tab of the project: it adds the template files the project is missing —
`opencode.json` among them, and any example graph you deleted (delete it again) — and changes no file. Add
the line `.opencode/plans/` to the project's `.gitignore` yourself.

If the project already has an `opencode.json` of its own, `init` leaves it alone. Add halugraph's parts to
it by hand — `instructions` (the agent's OpenCode notes), `mcp`, `shell`, `permission` and `agent` (merge them
with what is there; the order of the rules matters: OpenCode uses the **last** rule that matches):

```json
{
  "instructions": ["process/agent-opencode.md"],
  "mcp": {
    "halugraph": {
      "type": "local",
      "command": ["node", "tools/cmd/halugraph-mcp.mjs"],
      "timeout": 600000,
      "environment": { "HALUGRAPH_MCP_TOOL_TIMEOUT_SEC": "600" }
    }
  },
  "shell": "bash",
  "permission": {
    "halugraph_*": "allow",
    "bash": {
      "*": "ask",
      "tools/cmd/halugraph-client *": "allow",
      "./tools/cmd/halugraph-client *": "allow",
      "python3 tools/cmd/halugraph-client *": "allow",
      "python tools/cmd/halugraph-client *": "allow",
      "tools/cmd/halugraph-client.cmd *": "allow",
      "./tools/cmd/halugraph-client.cmd *": "allow",
      "npm install *": "allow",
      "npm ci *": "allow",
      "npm run *": "allow",
      "npm exec *": "allow",
      "npx vite *": "allow",
      "node *": "allow",
      "cd *": "allow",
      "mkdir *": "allow",
      "cp *": "allow",
      "rsync *": "allow",
      "diff *": "allow",
      "ls *": "allow",
      "cat *": "allow",
      "head *": "allow",
      "tail *": "allow",
      "wc *": "allow",
      "find *": "allow",
      "grep *": "allow",
      "command -v *": "allow",
      "tee *": "allow",
      "test *": "allow",
      "pwd": "allow",
      "git status *": "allow",
      "git diff *": "allow",
      "git log *": "allow",
      "git show *": "allow",
      "echo *": "allow",
      "printf *": "allow",
      "which *": "allow",
      "uname *": "allow",
      "sort *": "allow",
      "uniq *": "allow",
      "basename *": "allow",
      "dirname *": "allow",
      "realpath *": "allow",
      "stat *": "allow",
      "file *": "allow",
      "du *": "allow",
      "rg *": "allow",
      "true": "allow",
      "npm -g *": "deny",
      "npm --global *": "deny",
      "npm * -g *": "deny",
      "npm * --global *": "deny",
      "npm * --location=global*": "deny",
      "npm * --location global*": "deny",
      "npx playwright install*": "deny",
      "npx * playwright install*": "deny",
      "npx @playwright/test install*": "deny",
      "npm exec playwright install*": "deny",
      "npm exec * playwright install*": "deny",
      "node *playwright* install*": "deny",
      "pip *": "deny",
      "pip3 *": "deny",
      "python -m pip *": "deny",
      "python3 -m pip *": "deny",
      "py -m pip *": "deny",
      "uv *": "deny",
      "uvx *": "deny",
      "pipx *": "deny",
      "claude -p*": "deny",
      "claude --print*": "deny",
      "codex exec *": "deny",
      "codex e *": "deny",
      "opencode run*": "deny"
    },
    "edit": {
      "*": "ask",
      "agents/*": "allow",
      "graphs/*": "allow",
      "nodes/*": "allow",
      "agents/compiles/????????-??????/input/*": "deny",
      "agents/compiles/????????-??????-?/input/*": "deny",
      "agents/compiles/????????-??????-??/input/*": "deny",
      "agents/compiles/????????-??????/compile.json": "deny",
      "agents/compiles/????????-??????-?/compile.json": "deny",
      "agents/compiles/????????-??????-??/compile.json": "deny",
      "assets/*": "deny"
    },
    "webfetch": "ask",
    "websearch": "ask"
  },
  "agent": {
    "explore": {
      "permission": {
        "*": "deny",
        "read": { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" },
        "glob": "allow",
        "grep": "allow",
        "list": "allow"
      }
    },
    "general": {
      "permission": {
        "halugraph_*": "deny",
        "bash": { "*halugraph-client*": "deny" }
      }
    },
    "plan": {
      "permission": {
        "edit": { "*": "deny", ".opencode/plans/*.md": "allow" }
      }
    }
  }
}
```

## Memory

`agents/memory.md` is the agent's long-term memory: what the project is, your taste ("likes neon on
black"), decisions ("cutoff sliders are logarithmic") and lessons ("Safari needs a click before
audio"). The agent updates it after every compile or meaningful task and reads it when it starts —
so a new session (of Claude Code, Codex or OpenCode) picks up where the last one left off. It is a normal file: read it,
edit it, tell the agent to forget something.

## Skills and plugins

A **skill** is a short guide the agent loads when it needs it. Every new project has two kinds.

**halugraph's skills** (all three agents): eight guides for the multimedia parts of your apps — sound
(`hlg-web-audio`), visuals that follow the sound (`hlg-audio-reactive`), shaders (`hlg-shaders`), 3D
(`hlg-three`), generative art (`hlg-generative-art`), MIDI (`hlg-web-midi`), saving and recording
(`hlg-capture`) and smooth rendering (`hlg-render-performance`). They live in `.claude/skills/` (Claude Code,
OpenCode) and, the same text, in `.codex/skills/` (Codex). The compile procedure tells the agent which one to load
for which node.

**Two Claude Code plugins** from Anthropic, turned on in `.claude/settings.json`:

* **frontend-design**: design guidance for pages and interfaces — a palette, type and layout chosen for *your*
  subject. The agent may use it when an app's look is new, or when you changed what the look should be.
* **example-skills**: Anthropic's example skills (algorithmic art, canvas design, themes, web testing and more).
  In a compile they give ideas only: the agent does not open their own files (page templates, fonts, scripts) —
  the project's settings block that — and brand-guidelines (Anthropic's own brand) never applies.

Your graph stays the brief, whatever a skill suggests: the look goes into the app's colour variables (dark and
light), nothing appears that your graph does not ask for, libraries come from npm (never from another website),
there is no Anthropic branding in your app, the agent tests with the project's own Playwright, and where the graph
leaves something open the agent decides and notes it instead of asking you in its terminal. The settings also stop
global, Python and browser installs ([A command was denied](troubleshooting.md#a-command-was-denied)), and
halugraph warns you in the Problems panel when an app still loads something from another site.

Started from halugraph's terminals (the **Start agent** button, or `claude` typed in a terminal tab), Claude Code
loads both plugins by itself once it has their two catalogues. The very first time on a computer it fetches them in the
background; if the plugins are still missing in the next session, see
[Troubleshooting](troubleshooting.md). Codex and OpenCode have no plugins of this kind; they use halugraph's
skills.

On halugraph.com both plugins are built into your workspace at a fixed version, and the other plugins kept in
Anthropic's official catalogue itself (playground, typescript-lsp and context7 below among them) cannot be installed
there: see [Plugins and skills in your workspace](cloud.md#plugins-and-skills-in-your-workspace).

Using Claude Code in your own terminal instead? Install the plugins for this project once:

```
claude plugin install frontend-design@claude-plugins-official --scope local
claude plugin install example-skills@anthropic-agent-skills --scope local
```

To turn one off for yourself in one project:

```
claude plugin disable example-skills@anthropic-agent-skills --scope local
```

`--scope local` writes `.claude/settings.local.json`, which is yours alone: halugraph never saves it. If an older
project already saved it once, stop that with:

```
git rm --cached .claude/settings.local.json
```

Claude Code shows a plugin error? See
[Claude Code lists a plugin problem](troubleshooting.md#claude-code-lists-a-plugin-problem).

### More plugins you can add

Run the install line in a terminal tab (it opens in the project folder), then start the agent again:

```
claude plugin install <plugin> --scope local
```

| plugin | what it is for | what it needs |
|---|---|---|
| `playground@claude-plugins-official` | single-file HTML explorers with sliders and a live preview, to try colours, easing or layouts before you describe them in a node | your own computer only (it opens the file in your browser); ask it to save into `agents/tmp/`, which is never saved |
| `typescript-lsp@claude-plugins-official` | the agent sees type errors while it writes code, not only at the type-check step | run `npm install -g typescript-language-server typescript` yourself first (the project's settings keep the agent from installing globally); not checked on Windows |
| `context7@claude-plugins-official` | current documentation of libraries (Three.js, Tone.js, p5.js …) when you ask the agent about one yourself — not for compiles, which use no hosted service (`process/compile.md` §8) | the network: your questions go to Upstash's hosted service. Claude Code asks before the agent uses it; answer no during a compile, and keep it asking (don't allow `mcp__plugin_context7_context7` for good), so a compile never waits for it in the agent's tab |
| `figma@claude-plugins-official` | read designs and variables from your Figma files, when you work with the agent yourself (not for compiles) | a Figma account; about 2,000 tokens in every session. It asks like context7; keep it asking (the rule would be `mcp__plugin_figma_figma`) |

**Why no other art plugins.** The music, video, 3D and generative-art plugins in Anthropic's catalogues need an
account or a paid key, run tools that change from day to day, replace the compile procedure with their own, or load
libraries from the internet, which halugraph apps never do. halugraph's skills cover those parts.

Plugins can run programs on your computer. Before you install one, read what it adds (`/plugin` in Claude Code, then
the plugin's details). Prefer plugins without hooks or servers.

## Changing how the agent works

Everything the agent does is written down in your project, in plain markdown:

* `AGENTS.md` — the manual (startup, the loop, how to talk to you, who owns what) and an index of the files below;
* `process/compile.md` — the compile procedure, step by step;
* `process/review.md` — how to review a graph and which problems to report;
* `process/graphs.md` — what the agent draws, when it makes a subgraph, and what goes into the map;
* `process/node-authoring.md` — how to write node types, and the YAML of a graph;
* `process/client.md` — every command of halugraph's client, with examples;
* `process/agent-<agent>.md` — your agent's notes (Claude Code and OpenCode load them by themselves);
* `.claude/skills/` and `.codex/skills/` — halugraph's skills ([above](#skills-and-plugins)); change both copies.

Change them to change the agent ("always use a dark theme", "never ask questions — assume"). Tell a
running agent to re-read `AGENTS.md` afterwards.

## Starting, stopping, restarting

* Starting a second agent on the same project works but is rarely useful: events go to whichever
  waits first.
* If the agent's session ends (you closed its terminal, the context filled up), press **Start agent**
  again — or **Restart** in its ended tab, or start `claude` / `codex` / `opencode` yourself and say the same
  sentence. Queued events are not lost.
* If halugraph stops, an agent running in one of **its** terminals stops too: the terminals end with
  halugraph. Start halugraph again and press **Start agent**. An agent in a terminal window of your own
  tells you in its terminal and retries for a couple of minutes; start halugraph again and tell it to
  continue. (Connected via MCP, its connection comes back by itself once halugraph runs; the agent still
  waits for you to tell it to continue.)

Trouble connecting? See [Troubleshooting](troubleshooting.md#the-agent-does-not-connect).
