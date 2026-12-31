# Keyboard and mouse

Everything you can do with the keyboard and the mouse, in one place. **Ctrl** means **Cmd (⌘)** on
macOS (Ctrl works there too). **Help → Keyboard shortcuts** (`Ctrl+/`) shows the same list inside the
app, and the command palette shows each command's shortcut next to it. What the panels are is
explained in [The editor](editor.md).

## Everywhere

| keys | what it does |
|---|---|
| `Ctrl+S` | Save — writes every change and makes a git commit |
| `Ctrl+Shift+S` | Save with a message (the commit message) |
| `F5` or `Ctrl+Enter` | Compile the main graph (saves first) |
| `Ctrl+Shift+P` or `F1` | Command palette — every command, searchable |
| `Ctrl+P` | Go to a graph or node type (quick open); type `>` for commands |
| `Ctrl+N` | New graph |
| `Ctrl+Shift+Y` | Show the Agent panel |
| `` Ctrl+` `` | Show the terminal — the last one you used, or a new one when none is open. In a terminal: back to the editor |
| `` Ctrl+Shift+` `` | New terminal |
| `Ctrl+Shift+M` | Show the Problems panel |
| `Ctrl+/` | Keyboard shortcuts |

**While you type** in a text field or a code editor, only `Ctrl+S`, `Ctrl+Shift+S`, `F5`,
`Ctrl+Shift+P` and `F1` work — everything else is left to the text you are writing (so `Ctrl+Z`
undoes your typing, and `Ctrl+Enter` in a source editor applies it).

Browsers keep a few combinations for themselves: Chrome and Edge open a new window on `Ctrl+N`
(use **File → New graph**), Firefox may use `Ctrl+Shift+P` for a private window (use `F1`). The menus
and the command palette always work.

## Terminal

The terminal runs your shell in the project folder (**View → Terminal**; more in
[Terminal and agent launcher](terminal-and-agents.md)). While it has the keyboard,
**every key goes to the shell** — `Ctrl+S`, `F5`, `Ctrl+P`, `Ctrl+R` and the other shortcuts above do
what they do in a terminal (the page never reloads on `F5` there, nothing is compiled or saved behind
your back). Only these keys belong to the terminal itself:

| keys | what it does |
|---|---|
| `Ctrl+Shift+C` | Copy the selected text (**Cmd+C** on macOS) |
| `Ctrl+Shift+V` or `Shift+Insert` | Paste (**Cmd+V** on macOS) |
| `Ctrl+Shift+F` | Find in the terminal (**Cmd+F** on macOS); `Enter` / `Shift+Enter` next / previous match, `Esc` closes |
| `` Ctrl+` `` | Back to the editor |
| `` Ctrl+Shift+` `` | Another terminal |

When the halugraph server runs on **Windows**, `Ctrl+V` pastes too, and `Ctrl+C` copies while text is
selected (without a selection it stops the running program, as usual). The right-click menu has
**Copy**, **Paste**, **Select all**, **Clear** and **Find…**. Web addresses in the output open in a new
browser tab when you click them; a path like `graphs/main.yml` or `nodes/ui/button.yaml` of this project
opens that graph or node type.

In a program that uses the mouse (Claude Code's full-screen view, OpenCode, `vim` with the mouse on) a drag
goes to the program — Claude Code selects and copies with it by itself. Hold **Shift** while you drag (**Option** on macOS)
to select in the terminal, then copy with `Ctrl+Shift+C`.

`Tab` belongs to the shell (it completes names), so `` Ctrl+` `` is the way out of the terminal — the
keyboard goes back to the panel you used before. **Screen reader users:** turn on **Screen reader mode**
(right-click menu, or *Toggle terminal screen reader mode* in the command palette, `Ctrl+Shift+P`); the
terminals then expose their output as text and announce new output. The choice is remembered in this
browser.

Some keys never reach a web page, whatever it does — the browser keeps them (checked in Chromium):
`Ctrl+W` and `Ctrl+Shift+W` (close the tab / window), `Ctrl+T`, `Ctrl+N`, `Ctrl+Shift+N`, `Ctrl+Tab`,
`Ctrl+Shift+Tab`, `Ctrl+PageUp` and `Ctrl+PageDown`. Shells use `Ctrl+W` to delete a word — use
`Alt+Backspace` instead. If you press `Ctrl+W` anyway while a terminal has the keyboard, the browser asks
before it closes halugraph; and even if the tab closes, the terminals keep running: open halugraph again and
they come back with their output.

## Graph canvas — keyboard

These work when the canvas has the focus (click on it first). Opening a graph — from the Explorer,
`Ctrl+P`, a problem — gives its canvas the keyboard, also when it is already open, so `Ctrl+Z` works
at once (unless you are typing in a field). So does closing the sketch pad after it changed the graph.

| keys | what it does |
|---|---|
| `Delete` or `Backspace` | Delete the selected nodes and wires |
| `Ctrl+Z` | Undo |
| `Ctrl+Shift+Z` or `Ctrl+Y` | Redo |
| `Ctrl+C` | Copy the selection (also as YAML text — paste it into a message or a file) |
| `Ctrl+X` | Cut |
| `Ctrl+V` | Paste (new ids, wires between the pasted nodes are kept). A **screenshot** or files on the clipboard: attached to the one selected node, or a sticky note showing it when nothing is selected ([Attachments](attachments.md#pasting-a-screenshot)) |
| `Ctrl+D` | Duplicate the selection |
| `Ctrl+A` | Select all |
| `Space` or `Tab` | Quick-add a node at the pointer |
| `F2` | Rename the selected node's id — right after a drop on a **+**, rename and describe the new port instead |
| `Ctrl+G` | Extract the selection into a new [subgraph](subgraphs.md#extract-to-subgraph) |
| `Ctrl+↓` | Open the graph the selected [subgraph](subgraphs.md) node calls |
| `Ctrl+↑` | Up: open the graph that calls this one, at the calling node |
| `F` or `Ctrl+0` | Fit the whole graph into view |
| `↑` `↓` `←` `→` | Nudge the selection by 10 px; with nothing selected, pan the view |
| `Shift+↑` `Shift+↓` `Shift+←` `Shift+→` | Nudge by 50 px |
| `Alt+↑` `Alt+↓` `Alt+←` `Alt+→` | Select the nearest node in that direction (walk the graph without the mouse) |
| `Enter` | Jump into the selected node's action in the Inspector — on a focused button inside a node (the paperclip, a sound's ▶), `Enter` or `Space` presses it instead |
| `Menu` or `Shift+F10` | The right-click menu of the selected node (of the canvas when nothing is selected) — e.g. **Add input** / **Add output** without the mouse |
| `Esc` | Clear the selection, or cancel what you are dragging |

## Graph canvas — mouse

| gesture | what it does |
|---|---|
| **Left-drag** a node | Move it (all selected nodes move together; one undo step per drag) |
| Click a node / a wire | Select it; `Shift`+click adds to (or removes from) the selection |
| **Left-drag** on empty canvas | Box-select; with `Shift` held, add to the selection |
| **Middle-drag** or **right-drag** | Pan — a right-drag pans wherever it starts (on nodes and wires too), except on a port: there it picks up the port's wires (see below) |
| **Wheel** | Zoom (around the pointer) |
| **Double-click** empty canvas | Quick-add a node right there |
| **Double-click** a node's action text | Edit the action in place |
| **Double-click** a subgraph node | Open the graph it calls |
| **Right-click** (without moving) | Context menu of what is under the pointer; right-click somewhere else while it is open and it moves there |
| **Drag** a type from the Library onto the canvas | Create a node where you drop it — a dashed frame (*Drop to add it here*) shows the canvas will take it |
| **Drag** a graph from the Explorer onto the canvas | Create a subgraph node that calls it |
| **Drop files** from your desktop on a node | Attach them to that node (*Drop to attach to …*) |
| **Drop files** from your desktop on empty canvas | A new node per file — a picture becomes `media/image`, a sound `media/audio`, a PDF a sticky note … ([Attachments](attachments.md#dropping-files-on-the-canvas)) |
| Click a node's **paperclip** | Open its attachment in the viewer (a menu to pick one when it has several) |
| **Double-click** a node's thumbnail | Open the picture or sketch in the viewer (point at it for a larger preview) |
| Click **▶** on a node | Play / pause its sound — one sound plays at a time |

### By touch

On a tablet, or when you use a finger on a touch screen, the canvas works like this. A bar with the main actions shows below
it. The next mouse click brings the mouse's way back.

| gesture | what it does |
|---|---|
| **Drag** with one finger | Pan, also when you start on a node |
| **Pinch** | Zoom |
| **Tap** a node / a wire | Select it; tap the empty canvas to clear |
| **Drag** the selected node | Move it |
| **Double-tap** a node | Edit its action in the Inspector (a subgraph node: open its graph) |
| **Long press** | The menu of what is under your finger |
| **Tap a port** of the selected node, or **Connect** in the bar | Choose what to wire it to from a list: tap a port to connect, tap it again to disconnect |

With nothing selected the bar has **Add**, **Undo**, **Redo** and **Fit**. With a node selected it has **Edit**, **Connect**, **Ask**
(the agent, about this node) and **More** (the node's menu, with **Delete**). With a wire selected it has **Delete wire**.

On a phone the same bar is above the bottom bar of the [phone layout](editor.md#on-a-phone). In its message box Enter starts a new line; the
arrow sends. The terminal has its own [keys and swipes](terminal-and-agents.md#on-a-phone-or-tablet).

### Wiring

| gesture | what it does |
|---|---|
| **Drag from a port** to a port | New wire. Output → input or input → output, both work. |
| Drag from a port and **drop on empty canvas** | Quick-add opens; the new node is wired to its first matching port |
| **Drag a wire's end** to another port | Move that one wire |
| Drag a wire's end and **drop on empty canvas** | Delete that wire |
| **Shift+left-drag** or **right-drag** starting on a port | **Pick up all wires of that port** — ghost wires follow the pointer |
| … then drop on another port of the same side | Move all those wires there (input → input, output → output, any node) |
| … then drop anywhere else, or press `Esc` | Cancel, nothing changes |

Bulk rewiring is the quickest way to replace a node: pick up all wires of the old node's output with
**Shift+drag** (or right-drag), drop them on the new node's output, delete the old node. The order of
the wires (e.g. the page order in the App's `content`) is kept.

```
 before:                            after Shift+drag from osc1.signal to noise1.signal:

 osc1.signal ──┬──▶ filter.signal   noise1.signal ──┬──▶ filter.signal
               └──▶ scope.signal                    └──▶ scope.signal
```

### Custom ports

Every node (except comments, graph inputs and graph outputs) has a small **+** after its last input
and after its last output. It shows when you hover or select the node, and lights up while you drag
a wire.

| gesture | what it does |
|---|---|
| **Click +** | Add an input (left) or output (right) and name it: type the name, `Tab` to the description, `Enter` confirms, `Esc` removes the port again |
| **Drop a wire on +** — a new wire, a wire's end, or all wires of a port (Shift+drag / right-drag) | Create a port there, named and described after the port it comes from, and wire it |
| `F2` right after such a drop | Rename and describe the new port |
| **Double-click** a custom port's name | Edit its name and description |
| `Menu` / `Shift+F10` on a selected node → **Add input** / **Add output** | The **+** from the keyboard |

Each of these is one undo step. Custom ports have a dashed ring; hover one to read its description.
See [The editor](editor.md#adding-your-own-ports).

### Right-click menus

| on | items |
|---|---|
| the canvas | Add node…, Paste, Select all, Fit view, Tidy up |
| a node | Open subgraph (or Open definition), Edit action, Rename…, Add input, Add output, Attach file…, Sketch…, Record audio…, Take photo…, Open “…” (or Open attachment ▸), Draw over “…”… (pictures), Duplicate, Copy, Disconnect all, Extract to subgraph…, Ask agent about this node…, Delete |
| a wire | Delete wire |
| a port | Disconnect, Rename… (a custom port: Edit name & description…), Add input / Add output, Add to node type defaults (custom ports), Remove port |
| a **+** | the node's menu |

With several nodes selected, the node menu acts on all of them (*Duplicate 3 nodes*, *Delete 3 nodes*).

## Quick-add, quick open and the command palette

| keys | what it does |
|---|---|
| type | Filter (fuzzy: `osc` finds `audio/oscillator`, `sl` finds `ui/slider`) |
| `↑` `↓` | Move through the list |
| `Enter` | Insert the node / open the item / run the command |
| `Esc` | Close without doing anything |

## Panels

| where | keys / gestures |
|---|---|
| **Explorer** | `Enter`, `Space` or double-click opens · `F2` renames in place (`Enter` keeps, `Esc` cancels) · `Delete` deletes after asking (the toast has **Undo**) · `←` `→` close / open a folder · type letters to jump to a name · drag an entry onto a folder to move it, or onto a canvas · right-click (or `Menu` / `Shift+F10`) for the menu |
| **Library** | type to search (`↑` `↓` move through the results, `Enter` adds, `Esc` clears) · `←` `→` collapse / expand a category · drag onto a graph · double-click or `Enter` adds to the graph you worked on last (or the main graph) · right-click (or `Menu` / `Shift+F10`) for Add to…, Open definition, Copy name |
| **Inspector** | `Enter` confirms a name field (id, port name), `Esc` puts it back · `Ctrl+Z` / `Ctrl+Shift+Z` in the action, label and description fields undo / redo the graph (one step per burst of typing) · `Esc` returns to the canvas · ports: rename inline, add, remove, reorder · **attachments**: `Ctrl+V` attaches a pasted screenshot, drop files on the section, `Alt+↑` / `Alt+↓` on a row moves it, `Delete` on a focused thumbnail removes it |
| **History** | click a commit's short id to copy the full id |
| **Agent** | `Enter` sends your message · `Shift+Enter` starts a new line |
| **Problems** | click (or `Enter`) jumps to the node or node type |
| **Preview** | click into the app to give it the keyboard (apps that make sound need one click first) |
| **Any tab** | middle-click closes it · drag it to move or split the layout · right-click for close / float / maximize |

## Attachment viewer

| keys / gestures | what it does |
|---|---|
| `←` / `→` | Previous / next attachment of the node |
| `+` / `-` | Zoom a picture in / out (also the wheel, around the pointer) |
| `0` · `1` | Fit the picture into the window · show it at actual size (double-click toggles the two) |
| drag | Pan a zoomed picture |
| `Esc` | Close the viewer |

## Sketch pad

The keys of the [sketch pad](attachments.md#the-sketch-pad) (**Sketch…** on a node). They work on
any keyboard layout. While the pad is open, the project's keys (`Ctrl+S` save, `F5` compile,
`Ctrl+P` …) do nothing.

| keys | what it does |
|---|---|
| `V` | Select — click, `Shift`+click, drag a box; drag to move |
| `P` · `M` · `E` | Pen · marker · eraser |
| `L` · `A` | Line · arrow (hold `Shift` for 15° steps) |
| `R` · `O` | Rectangle · ellipse (hold `Shift` for a square / circle, `Alt` to draw from the centre) |
| `T` | Text — click and type; `Enter` finishes, `Shift+Enter` for a new line; double-click a text with Select to change it |
| `1` … `8` | Colour: ink, tomato, tangerine, sunflower, leaf, sky, violet, chalk |
| `[` / `]` | Thinner / wider |
| `Ctrl+Z` · `Ctrl+Shift+Z` or `Ctrl+Y` | Undo · redo (one step per stroke, move or change) |
| `Ctrl+A` · `Delete` or `Backspace` | Select everything · delete the selection |
| `Ctrl+V` | Paste a screenshot as the background to trace over |
| `Ctrl+S` or `Ctrl+Enter` | Attach the sketch (or save the changes) |
| `Esc` | Clear the selection; then close the pad (it asks when you have unsaved strokes) |

## Programs

In the drawing of an [atto program](programs.md). It is read-only, so no key changes the file.

| keys | what it does |
|---|---|
| `↑` `↓` | The row before, after |
| `→` `←` | Open, then go in; close, then go out |
| `Home` / `End` | First / last row |
| `Enter` | Open or close in place; on a line, its first call |
| `Ctrl+↓` / `Ctrl+↑` | The function in its own tab / one step up |
| `Space` | The expression of a line as a tree; `←` `→` then walk its parts |
| `E` / `Shift+E` | Next / former error |
| `C` / `Shift+C` | Next / former changed type |
| `N` | Walk through what a parameter needs |
| `U` | Choose for which use the types are shown |
| `T` | Show or hide the text |
| `F` or `Ctrl+0` | Fit the drawing into the window |
| `Alt+←` `→` `↑` `↓` | Pan |
| `Esc` | Clear the selection |

The wheel zooms, dragging with any mouse button pans. With a finger: one pans, two zoom, a tap selects, a double tap opens.

## Node type editor

| keys | what it does |
|---|---|
| `Ctrl+Z` / `Ctrl+Shift+Z` (outside text fields) | Undo / redo changes to the node type |
| `Alt+↑` / `Alt+↓` in a port row | Move the port up / down |
| `Enter` in the colour field | Apply the typed colour (`Esc` restores it) |
| `Esc`, then `Tab` in the YAML editor | Leave the editor (`Tab` alone indents) |

Text fields and the definition editors have their own undo (`Ctrl+Z` while typing).

## Documentation

| keys | what it does |
|---|---|
| `Ctrl+F` or `/` | Search the documentation |
| `↓` in the search box | Move into the results; `↑` `↓` move between them, `Enter` opens |
| `Enter` in the search box | Open the best match |
| `Esc` in the search box | Clear the search |
| `Alt+←` / `Alt+→` | Back / forward |

## Dialogs and the tutorial

| keys | what it does |
|---|---|
| `Enter` | The primary (last) button, e.g. *Create* or the agent's suggested answer (`Ctrl+Enter` in a multi-line answer) |
| `Esc` on an agent's question | **Later** — the question waits in the status bar |
| `Esc` on your own prompt (rename, new graph…) | Cancel |
| `Esc` in the tutorial or the tour | Leave it (start it again from Help → Tutorial or Help → Hands-on tour) |
| `Tab` / `Shift+Tab` | Move between buttons and fields |

## Keyboard layouts and macOS

* Letters are matched by what is printed on the key: `Ctrl+Z` is Undo on a German keyboard too.
* On keyboards without a Latin layout, halugraph falls back to the physical key position.
* On macOS menus show ⌘ ⇧ ⌥ instead of Ctrl, Shift, Alt.
