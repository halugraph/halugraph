# The editor

halugraph looks and works like a code editor (VS Code, if you know it), made for patching. This
page is a tour of the window. For every key and mouse gesture see
[Keyboard and mouse](keyboard-and-mouse.md).

```
┌ halugraph  my-first-app  File Edit View Run Help ··· [Save ●] [▶ Compile] [● Agent] [☀] [🔔] ┐
├──────────────┬──────────────────────────────────────────────────┬────────────────────────────┤
│ AGENT        │  Welcome │ main ● │ ui/slider │ Documentation    │ INSPECTOR                  │
│  your        │                                                  │  the selected node         │
│  conversation│           the canvas / editors                   │                            │
│              │                                                  ├────────────────────────────┤
│              ├──────────────────────────────────────────────────┤ PREVIEW, EXPLORER, LIBRARY │
│              │ PROBLEMS │ COMPILES │ HISTORY                    │  your app                  │
├──────────────┴──────────────────────────────────────────────────┴────────────────────────────┤
│ ● agent waiting · ⟳ Compiling main… 40% · 1 question · ⛔ 1 ⚠ 2 · a1b2c3d · …preview/latest/ │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

The conversation with the agent has the left column to itself, so you can always write to it: say what you
want to make, and watch your graphs change in the middle. (Used halugraph before? Your browser keeps the
arrangement you had, with the Agent panel at the bottom — **View → Reset layout** switches to this one.)

Every panel can be moved: drag its tab to another place, drop it next to or into another group,
or float it. Close tool panels with a middle-click (or right-click the tab) and bring them back from
the **View** menu. **View → Reset layout** restores the default arrangement; your layout is
remembered in the browser.

The middle area — where graphs, node types, the documentation and the Welcome page open — never
disappears, like the editor area of VS Code. Close its last tab (or drag that tab somewhere else) and the
area stays where it was and shows, without a row of tabs, the faint halugraph mark with a few commands and
their keys: **Show all commands** (`Ctrl+Shift+P`), **Go to graph or node type** (`Ctrl+P`), **Open main
graph**, **New graph** (`Ctrl+N`), **Compile** (`F5`), **Toggle terminal** (`` Ctrl+` ``) and **Welcome
page**. Click one, or reach it with `Tab` and press `Enter`: what it opens fills the area again (so does
whatever you open next after clicking into the area). You can also drag a graph or a node type from the
Explorer onto it, or a tab back into it. It keeps its size, except that the columns share the window's
width anew whenever a column is added at the window's outer edge or one disappears there (a tab dropped onto
the edge of the window, a side column closed) — as they always do. It is still there after a reload.

The bottom area (Problems, Compiles, History and your terminals) starts tall enough for about
15 lines of terminal. Want more room for the canvas? Turn on **View → Auto-collapse bottom panel**: the
bottom area then shrinks to its row of tabs while you work in the graph, an editor or the side panels.
Click one of its tabs — or press `` Ctrl+` `` (terminal) or `Ctrl+Shift+M` (Problems), or reach its tabs with `Tab` — and it opens again at the height it had. It stays open while you
type in it. The setting is off at first and remembered in this browser.

The pin at the far right of the bottom area's row of tabs is the same setting, like the pins in Visual
Studio. Upright, the panel is **pinned**: it stays open. Click it and it lies on its side: the panel now
folds away while you work elsewhere (the View menu's check mark follows, and the other way round). Click
it again — also on the folded row of tabs — and the panel opens and stays open. A click on the pin never
takes the keyboard from your terminal.

## Simple view

A new project opens as one chat, and beside it only what you ask for. **Full editor**, at the top right, opens everything else;
**View → Simple view** brings you back. halugraph remembers this for each project in this browser. A project that already
has something in it opens in the full editor until you choose otherwise.

A new conversation is one box: write what you want to make and press **Enter**. The line below it says whether an AI is
connected. **Choose one** offers the agents on your computer; the offer also comes when you send a message while none is
connected, and your message waits. The agent's terminal shows while it starts, because it may ask you something first, and goes
away by itself once the agent is connected.

halugraph cannot see an agent that you started in a terminal of your own. When it has heard nothing from it for a while, the line
says so: look there, or press **Start it again**. A message that no AI had answered when halugraph was stopped comes with **Send
again** the next time, if the [conversation is stored](agent.md#what-is-stored) with the project.

* **Graph** and **Preview** in the top bar show or hide the graph (with the Inspector) and your app. The buttons appear once
  there is something to show. The first build shows the Preview by itself.
* **Terminal** beside them shows or hides the terminal below the chat, once there is one. What runs in it goes on while it is hidden.
* **Save** and **Compile** are there as soon as they are useful. The keys of the full editor work here too.
* **Full editor** brings all panels and menus back, arranged as you left them.

A window narrower than 768 pixels gets the [phone layout](#on-a-phone) unless you turned that off. With it off, a narrow window shows one of the two at a time. If your first build is ready while you look at the graph there, the
**Preview** button gets a dot. Your terminals keep running while the simple view hides them:
**Terminal** or `` Ctrl+` `` shows the last one, and the full editor has them all. Switching between the simple view and the full editor
starts the app in the Preview again; so does a change to or from the phone layout, and with that off a window that gets narrower than 640 pixels.

This view has no status bar and no bell. The agent's questions are part of the conversation: answer them there. Its
notifications are there too, and halugraph's own small messages are left out unless something is wrong. Past notifications are in the full editor. The [hands-on tour](#the-tutorial) needs the full editor: it opens it, and brings you back at the end.

## On a phone

On a phone, and in a narrow window, the editor shows one screen at a time. The bar at the bottom has **Chat**, **Graph**, **Preview** and
**More**. In a new project it is only the chat at first: the others come as soon as they have something to show. On
halugraph.com the arrow at the top left of the chat leads back to your dashboard. On a slow connection the first opening takes a while; the page
says *Opening the project…* until then.

* **Chat** — by touch, Enter starts a new line and the arrow sends. A dot on **Chat** means that something new is there.
* **Graph** — pan, zoom and tap, with a bar for what you selected: see [By touch](keyboard-and-mouse.md#by-touch). The name at the top opens
  your other graphs, the number beside it the problems of this one.
* **Preview** — your app fills the screen. A dot on the button means a new build.
* **More** — the Explorer, the Library and all other panels, what the menus have on a computer, the settings and your notifications.

Your phone's Back closes a menu, a dialog or a sheet, and then goes back to the chat. Links you followed inside your app in the Preview are steps too, so Back may
undo those first. Notifications are a line at the top. When the agent asks something
while you are elsewhere, press **Answer** there. The [hands-on tour](#the-tutorial) needs a computer.

**More → Phone layout** has the same choices as [on the dashboard](cloud.md#on-a-phone): **Automatic**, **Always** and **Never**. On a computer it is
**View → Phone layout…**; with **Never** on a phone, a phone button in the top bar brings the choice back. The page does not zoom, so a
pinch never moves the buttons away; the graph and pictures still zoom. **Allow zoom** below it lets the page zoom too.

## Menu bar

* **File** — new graph, new *app* graph (one that starts with an App node), new node type, go to a
  graph or node type (quick open), open the main graph, save, save with a message, and **Clean up
  unused attachments…** (removes attached files no node uses any more — see
  [Attachments](attachments.md#cleaning-up-unused-files)).
* **Edit** — undo, redo, the command palette.
* **View** — show any panel, the terminal or a new terminal, switch to the [simple view](#simple-view), reset the layout, auto-collapse the bottom
  panel (a check mark shows when it is on), switch between the dark and the light theme.
* **Run** — compile, compile the active graph, cancel the compile, open the preview in a new tab,
  turn the preview off / on, message the agent, clear the agent's problems.
* **Help** — the tutorial, the hands-on tour, this documentation, keyboard shortcuts, about.

On the right: **Save** (with a dot when something is unsaved, and a ring when
changes are in your files but not committed yet, such as the agent's), **Compile** (spins while a compile
runs), the **agent chip** (green when the agent is connected — click it for the Agent panel; hover it
to see how it is connected: *The agent is connected via MCP. It is waiting for work.* —
[more](agent.md#connected-via-mcp)), the **theme** toggle and the **bell** with every notification you
received.

## Explorer

Your project's **Graphs** and **Node types** as trees (folders come from the names: `synth/voice`
is `voice` in the folder `synth`). The main graph has a ★, app graphs (graphs with an App node) their
own icon, unsaved ones a dot. The Explorer follows the graph you are working on: it opens its folder
and highlights it.

* A project with atto files has one more tree, **Programs**. You open them there; nothing in it changes a file ([Programs](programs.md)).
* Double-click, **Enter** or **Space** opens a graph or node type. Type the first letters of a name to
  jump to it; `←` `→` close and open folders.
* **F2** renames right in the tree (`Enter` keeps the new name, `Esc` cancels). **Delete** deletes
  (after asking), with *Undo* in the notification.
* **Drag** an entry (or a whole folder) onto another folder to move it. Drag a node type onto a canvas
  to add a node; drag a graph onto a canvas to use it there as a [subgraph](subgraphs.md).
* The **+** buttons in a section's header and the right-click menu (also `Menu` / `Shift+F10`) create
  things: **New graph** starts empty, **New app graph** starts with an App node (use it for anything
  you want to compile), plus **New node type** and **New folder** — in the folder you clicked.
* The right-click menu of an entry also has **Open**, *Add to “main”* (node types: adds one to the
  graph you worked on last), **Rename…**, **Duplicate**, **Delete…**, **Set as main graph**,
  **Reveal usages** (every node of that type, or every subgraph node calling that graph — pick one to
  jump to it) and **Copy name**. Folders have Rename folder…, Delete folder… and Copy path; the
  section menu has Collapse all / Expand all folders.
* The six built-in types (`output`, `comment`, `freeform`, `subgraph`, `graph-input`,
  `graph-output`) can't be renamed, moved or deleted (duplicating them is fine).
* Names are not case-sensitive: `Synth` next to `synth` is refused, and so is a rename that only
  changes the letter case (`Main` → `main`) — on macOS and Windows both would be the same file. Rename
  it to something else first (`main-2`), save, then to the name you want.
* Names Windows cannot store are refused on every computer, so the project opens everywhere: `con`,
  `prn`, `aux`, `nul`, `com0`–`com9`, `lpt0`–`lpt9` (also with an extension, like `aux.v2`) and names
  ending with a dot ([more](troubleshooting.md#names-windows-refuses)).
* Renaming, moving or deleting takes effect in the files when you save. Renaming a graph updates every
  subgraph node that uses it; renaming a node type updates every node of that type.

## Library

Every node type, grouped by category with a count, and on top **Recent**: the last eight types you
added. The search box searches names, categories, descriptions and what the nodes do, and shows one
list with the best match first (so `Enter` adds it). Hover a type for a card with its description and
ports.

* **Drag** a type onto a graph to create a node where you drop it.
* **Double-click** (or Enter, or its **+** button) adds it to the graph you worked on last — or to
  the main graph, which opens if needed. The new node lands where you can see it and is selected.
* Right-click a type (or `Menu` / `Shift+F10`) for *Add to “…”*, **Open definition** and **Copy
  name**.

## The canvas (graph editor)

Each graph opens in its own tab. The canvas is where you patch:

* nodes show their type (coloured header), their id or label, the start of their action and a badge
  when they have problems;
* inputs on the left, outputs on the right; unnamed ports show `·`;
* the **App** node is gold, **comments** are sticky notes, **subgraph** nodes show the graph they
  call (double-click opens it), **graph-input / graph-output** nodes are pill-shaped;
* nodes with [attachments](attachments.md) show a paperclip with a count, the first picture or sketch
  as a thumbnail under the action, and a ▶ play row for each sound (up to two); a comment with a
  picture shows the picture. Drop files from your desktop on a node to attach them, or on empty canvas
  to get a new node per file; paste a screenshot with `Ctrl+V`.

The toolbar above the canvas has the graph name (★ when it is the main graph, a dot when unsaved; for a graph that
others use, the [path](subgraphs.md#going-in-and-out) to it),
undo / redo, add node, fit view, **Tidy up** (arranges the selection or the whole graph), **Snap to
grid**, the **MiniMap**, **Show attachment thumbnails**, **Source** (the graph's YAML — editable; changes apply when you leave the
editor or press `Ctrl+Enter`, and `Ctrl+S` or `F5` while you type there saves what you typed; its
header says *includes unsaved changes* when the graph has some), the graph's problem count and
**Compile this graph** (enabled when the graph has an App node — it compiles *this* graph, while `F5`
always compiles the main graph).

**Opening a graph.** The first time you open a graph it is zoomed to fit, but never so far out that
the text becomes unreadable: a very wide graph opens at its beginning (the left side, where signals
start) — press `F` to see all of it, or use the minimap. A tab you reopen keeps its last view. **Fit
view** leaves room for the minimap at the bottom, and nodes added from the Library always appear
where you can see them.

**Quick-add** (double-click the canvas, or Space / Tab) opens a search box: type part of a name,
description or category, pick with the arrows and Enter.

**Undo and redo** work per graph (`Ctrl+Z`, `Ctrl+Shift+Z`); dragging a node or typing an action is
one step each. **Extract to subgraph** (`Ctrl+G`) is one step too: undoing it also removes the new
graph.

## Adding your own ports

A node's type gives it its ports, but you can invent more on any node (except comments, graph inputs
and graph outputs) — *custom ports* that only this one node has.

Hover a node: a small **+** appears after its last input (left) and its last output (right).

* **Click +** to add a port: type its name, press `Tab` and describe it, then `Enter` (or click
  elsewhere). `Esc` removes the port you just added.
* **Drop a wire on +**: drag a wire from another node's port onto a **+**, and a matching port is
  created and wired — named after the port the wire comes from, with a description taken from that
  port (change both later if you like). This also works when you drag the end of an existing wire, or
  carry all wires of a port with `Shift`+drag / right-drag. The new port pulses briefly; press **F2**
  to rename it.
* From the keyboard: select the node, press `Menu` or `Shift+F10`, pick **Add input** / **Add
  output**.

Each of these is a single undo step. On a **subgraph** node, **+** also adds a graph input (or graph
output) to the graph it calls, so the two stay in sync; one `Ctrl+Z` undoes both.

Custom ports have a dashed ring; hover the name to read the description, double-click it to edit.
The port's right-click menu has **Edit name & description…**, **Add to node type defaults** (every
*new* node of that type gets the port; the type's file is written on the next save) and **Remove
port**. The description matters: it is what the agent builds the port from — write it like you
would explain it to a person (*"Wobble depth 0..1 from the LFO"*).

## Inspector

Shows what is selected in the active graph:

* **One node** — its id (rename, also with `F2`; an id that is taken or not allowed is refused, with
  a one-click *Use “…”* button that picks a free, valid id), its type (click to open the type definition), label, its problems,
  the **action** (a big text field with a *Preview* for markdown: this is where you write), its
  inputs and outputs (rename inline — ports may stay unnamed — add, remove, reorder, and a
  description for each), and each port's wires as chips: click one to jump to the node at the other
  end, **×** disconnects it. A wire to a node or port that does not exist (a *dangling* link) shows as
  a warning chip; its **×** removes the link. When a node has both, the ports from its type and your
  custom ports are listed in two groups (*From ui/slider*, *Custom · only this node*). Depending on
  the type: the four definition fields of a `freeform` node, the target graph of a `subgraph` node
  (pick one from the list or create a *New graph…*; *Sync ports* when its interface changed — its
  ports are read-only here, add them with the canvas **+**), the port name of a `graph-input` /
  `graph-output`. The **Attachments** section holds the node's files — sketches, screenshots, sounds,
  pictures — with buttons to add files, record audio, take a photo or sketch, a *Reference / Embed*
  toggle and a description for each (see [Attachments](attachments.md#in-the-inspector)). At the
  bottom, **Ask the agent** sends a question about this node (empty: *please review it*).
* **Several nodes** — how many of which type, **Align left** / **Align top**, *Extract to
  subgraph…* and delete (long selections list 50 nodes, then *Show all*).
* **Nothing** — the graph's description, its interface (inputs/outputs when used as a subgraph), the
  number of nodes, its top problems, *Set as main graph* and *Compile this graph*.

Pressing **Enter** on the canvas jumps into the selected node's action; **Esc** in a field takes you
back to the canvas. `Ctrl+Z` while typing undoes the text you typed as one step.

## Node type editor

Opening a node type (Explorer, Library, quick open, or the type link in the Inspector) shows its
definition as a form:

* the header with icon, name, category, how many nodes use it, **Add to graph**, undo / redo and
  more actions (rename, duplicate, copy YAML, discard changes, delete);
* **Appearance** — description, category, icon, colour, with a live preview of the node;
* **Definition** — function, approach, deliverables and preconditions, each a markdown editor with
  a **Preview** toggle;
* **Default ports** — the inputs and outputs new nodes start with (add, rename, describe, reorder,
  remove);
* **Usages** — every node of this type in every graph; click one to jump to it;
* the **YAML** tab shows the file itself; edit it directly — changes apply as soon as the YAML is
  valid, and problems are underlined with their line. A file that is broken on disk opens here with
  its own text: fix it, and **Save** (`Ctrl+S`) writes the repaired file.

Changes to a node type affect *future* compiles of every graph that uses it; nodes already on the
canvas keep their own ports.

## Problems

The errors window: everything halugraph's checks and the agent found, with severity, message and
location (graph › node › port, or node type, or file:line), its source (`validator`, `yaml`, `server` or `agent`) and the
compile it belongs to. Filter by severity and source, or search. **Click a problem** to jump to the
node or node type. A problem about an attachment (a missing file, say) has an **Open** button that shows
it in the viewer, and *… is not attached to any node* has **Clean up…**. The agent's problems can be dismissed one by one or all at once (*Clear agent
problems*), and **Ask agent to fix** sends the problems you see (after filtering) to the agent — even
when no agent is connected: the request waits in its queue.

## Agent

The agent's side of the conversation:

* **who is there** — *No agent connected*, *Agent is working* or *Agent is ready*, when it was last seen, how
  it is connected (*Connected via MCP* or *Connected via the command-line client* — hover it for what
  that means), and *N requests waiting* while your compiles and messages queue up;
* its **status lines** with progress bars;
* **Open questions** — the ones you postponed with *Later*; **Answer** brings one back (messages you
  put aside are listed too, with **Read**);
* the **timeline** — its log, its notifications, your messages, the questions you answered and a card for
  each [change to your graphs](agent.md#how-it-changes-your-graphs), with **Show**, **Undo** and **Save**;
* the **message box** (**Enter** sends, **Shift+Enter** starts a new line) with **quick prompts**
  (*Plan it with me*, *Check before I compile*, *Explain this graph*, *Suggest improvements*) that fill it in, and a
  **context chip** naming the graph and the selected nodes the message is about (click it to leave
  them out).

When no agent is connected, the panel shows the **Start the compiler agent** card: pick **Claude Code**,
**Codex** or **OpenCode** and press Start — halugraph runs it in a terminal tab — or choose **Manual instructions**
for copyable commands (when halugraph runs on Windows, with buttons to pick the shell: **PowerShell**,
**cmd**, **Git Bash**; remembered in this browser). While the agent runs in a terminal tab, **Open its
terminal** shows it. See [The AI agent](agent.md) and
[Terminal and agent launcher](terminal-and-agents.md#start-the-agent).

## Terminal

Real terminals in your project folder, as tabs in the bottom area (**View → Terminal**, `` Ctrl+` ``;
another one with `` Ctrl+Shift+` ``). They run your shell — on Windows Git Bash — and the agent when you
start it from halugraph. While a terminal has the keyboard every key goes to it, so `` Ctrl+` `` takes
you back. **Hide**, at the right of the tabs, puts it away while it runs on; `` Ctrl+` `` shows it again. Right-click for copy, paste, find and *Screen reader mode*; links in the output open, and
project paths open their graph or node type. Terminals keep running when you reload the page and end
when halugraph stops. See [Terminal and agent launcher](terminal-and-agents.md).

## Preview

Your app, live. The URL bar shows the full address of the build (copy it, open it in a new tab, or
reload). The build selector switches between **Latest build** (it follows every new build) and any
earlier successful compile; the device button shows the app **Responsive** (filling the panel) or at
**Phone**, **Tablet** or **Desktop** size, scaled to fit. The preview reloads by itself when a compile
succeeds, and keeps running when you switch to another tab in its group. The eye button turns it off — the
app stops running in the panel, e.g. while it is open in another window — and on again (nothing reloads
while it is off). Previews are served on their own port, apart from halugraph itself. Apps may use sound,
the microphone, the camera, MIDI and fullscreen — the browser asks you for permission the first time.
Before the first build, with no agent connected, the Preview shows the **Start the compiler agent** card.
See [Compiling and preview](compiling-and-preview.md#the-preview).

## Compiles

Every compile with its id (a timestamp), graph, state (queued, running, succeeded, failed,
cancelled), progress, duration and the agent's summary. Preview its build (or open it in a new tab),
cancel a running one, or copy its folder path to look at the generated code.

## History

The git log of your project, grouped by day: every save with its message, author and time. Click a
commit's short id to copy the full one. See [Git and history](git-and-history.md).

## Welcome and Documentation

The **Welcome** tab greets you with the project's name and description (click to edit them), quick
actions (open the main graph, new app graph, start the tutorial, documentation, keyboard shortcuts),
how halugraph works, a gallery of the example graphs, the agent's status (with no agent: the **Start
the compiler agent** card), and your latest compiles. The
**Documentation** tab is what you are reading: search it at the top left, follow links, go back with
`Alt+←`. The [Node reference](docs:node-reference) at the end of the page list is generated from
your project's node types — including your own.

## Status bar

From left to right: the agent (● connected / waiting, with a small **MCP** tag when it is connected via
MCP; with no agent, **Start agent** — a menu that starts Claude Code, Codex or OpenCode in a terminal tab), the busy indicator with the current status and
progress, open questions (click to answer the ones you postponed), problem counts (click for the
Problems panel), the current git commit, and the preview URL. A thin progress line at its top shows
whenever something is working — it never blocks you.

## Command palette and quick open

* **Command palette** (`Ctrl+Shift+P` or `F1`): every command of the app, searchable, with its
  shortcut.
* **Quick open** (`Ctrl+P`): jump to any graph, program, function of an open program or node type by typing part of its name. Type `>` to
  switch to commands.

## Notifications and dialogs

Notifications appear at the bottom right and disappear after a few seconds (errors stay until you
close them; hovering one keeps it). They move to another corner when they would cover the tutorial's
card or the buttons of the Compiles panel. The bell of the full editor keeps them all.

When the agent asks you something, a dialog appears — answer it, or click **Later** (or press Esc):
the question moves to the status bar ("1 question"), and
you answer it whenever you like. In the [simple view](#simple-view) there is no dialog: the question stands in the conversation. Dialogs never block your work.

## The tutorial

The first time you open a new project, a card in the chat guides you: say what to make, choose the AI, answer its questions, look at
your app. Then it shows you the graph behind the app, how to change it and build again, and the rest of the editor. The card is
fixed text by halugraph, marked **GUIDE**; it is not the AI and it sends nothing for you. Its suggestions only write into the message
box. **Skip the guide** closes it, reloading the page goes on where you were, and **Help → Tutorial** (or *Start tutorial* on the
Welcome page) starts it again in any project. If you were in the full editor, you are back there when the guide ends, unless you press
**Stay in the simple view**.

### The hands-on tour

**Help → Hands-on tour** is a 13-step tour that builds the
click counter of [Getting started](getting-started.md) with you. A card tells you what to do next and
a soft spotlight shows where — everything stays clickable, and **Do it for me** does a step for you.
It works in its own scratch graph called `tutorial` (`tutorial-2` if you already have a graph with that
name), so your graphs are never touched. At the end choose **Keep the tutorial graph** or **Delete
it**. `Esc` or ✕ leaves the tour at any time; reloading the page resumes it. In a project that already has something, first-time
visitors get a small invitation to the tutorial at the bottom centre (*Show me* / *Not now*).

## Themes

Dark by default; switch with the sun/moon button in the menu bar or **View → Toggle light / dark
theme**. The choice is remembered.
