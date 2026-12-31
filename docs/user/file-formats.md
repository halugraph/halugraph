# File formats

Everything in a halugraph project is a plain text file — YAML for graphs and node types, markdown
for the agent's manual and plans. You never *have* to edit them by hand, but you can: with any text
editor, with scripts, through git. halugraph notices changes and reloads them.

## The project folder

```
my-project/
  .hlg                   project marker: name, description, main graph
  AGENTS.md              the agent's operating manual        CLAUDE.md   makes Claude Code read it
  README.md              what this folder is
  graphs/                your graphs (*.yml), folders allowed
    main.yml
    examples/…
  nodes/                 node types (*.yaml), folders allowed — the Library
    output.yaml  comment.yaml  freeform.yaml  subgraph.yaml  graph-input.yaml  graph-output.yaml
    ui/…  audio/…  media/…  graphics/…  data/…  math/…  logic/…  time/…  text/…  midi/…  input/…
  atto/                  atto programs (*.atto), folders allowed — only if you have some
  assets/                files attached to nodes: <fingerprint>-<name> (sketches, screenshots, sounds …)
  agents/                the agent's workspace: memory.md, notes/, tmp/, compiles/; conversation/ if you store it
  process/               how the agent works: compile.md, review.md, graphs.md, node-authoring.md, templates/, client.md
                         (the client's commands) and agent-<agent>.md (each agent's notes; AGENTS.md is their index)
  tools/                 the agent's way to halugraph: its MCP server and command-line client (cmd/; halugraph-client.cmd
                         for Windows) and their documentation (doc/)
  util/                  files of the running server (socket, instance.json) — not in git
  .mcp.json              the MCP server Claude Code starts for this project: halugraph's (Codex: .codex/config.toml)
  .claude/  .codex/      settings for Claude Code and Codex: allowed commands and tools, Codex's sandbox
  opencode.json          the same for OpenCode: halugraph's MCP server, its shell, the commands and edits it may
                         do without asking
  .gitignore  .gitattributes    (.gitignore also leaves out .opencode/plans/: the plans of OpenCode's plan mode)
```

## Names

* A **graph's name** is its path inside `graphs/` without the extension: `graphs/synth/voice.yml` is
  `synth/voice`. Node types work the same way inside `nodes/`: `nodes/audio/dac.yaml` is `audio/dac`.
* Each part of a name uses letters, digits, `_`, `-` and `.` (not starting with `.` or `-`); `/`
  separates folders. No spaces — a file like `My Synth.yml` is ignored and reported in the Problems
  panel.
* halugraph refuses to create or save a name that differs from an existing one **only in letter
  case** — `Main` next to `main`, or `Synth/pad` next to `synth/voice` — because on macOS and Windows
  they would be the same file or folder.
* It also refuses a **new** name Windows cannot store: a part that is a reserved device name — `con`,
  `prn`, `aux`, `nul`, `com0`–`com9`, `lpt0`–`lpt9`, in any case, also before an extension (`con.v2`) —
  or a part ending with a dot. Existing files with such names still load and save.
* A graph or node type is found by its **exact** spelling: on Windows and macOS `Main` does not open
  `main.yml`.
* **Node ids** use letters, digits, `_` and `-`, start with a letter or `_`, and never contain a dot
  (dots separate node and port in links).
* Graphs are written as `.yml`, node types as `.yaml`; both extensions are read.

## `.hlg`

```yaml
# halugraph project marker
halugraph: 0.1.0
name: my-project
description: A reactive synth with a psychedelic visualizer
main: main
created: 2026-09-28T18:00:00.000Z
```

`main` is the graph that **Compile** (`F5`) builds. The description is read by the agent as the
app's overall intent.

## Graphs

```yaml
description: Tiny synth with a frequency slider
nodes:
  - id: slider1
    type: ui/slider
    action: Frequency slider, 50–2000 Hz, logarithmic feel
    position: { x: 80, y: 120 }
    inputs:
      - name: min
        connection: ""
      - name: max
        connection: ""
    outputs:
      - name: value
        connection: osc1.frequency
      - name: element
        connection: app.content
  - id: osc1
    type: audio/oscillator
    action: ""
    position: { x: 360, y: 120 }
    inputs:
      - name: frequency
        connection: slider1.value
    outputs:
      - name: signal
        connection:            # several wires → a list
          - dac1.left
          - dac1.right
```

Fields of a node:

| key | meaning |
|---|---|
| `id` | unique within the graph |
| `type` | node type name (`ui/slider`, `output`, `freeform` …) |
| `label` | optional display title |
| `graph` | `subgraph` nodes only: the graph it calls |
| `action` | what this node should do — may be `""` |
| `function`, `approach`, `deliverables`, `preconditions` | `freeform` nodes only: the inline definition |
| `position`, `size` | where it sits on the canvas (and the size of resized nodes such as comments) |
| `inputs`, `outputs` | its ports: a list of `name` + `connection` (+ optional `description`) |
| `attachments` | optional: files attached to the node — see [Attachments](#attachments) below |

Unknown keys — yours, or an agent's note like `type: number` on a port — are kept as they are.

A graph whose first line is `kind: map` is a [map](concepts.md#maps). Its `idea` nodes have two fields of their own:

```yaml
kind: map
description: What we want and what we decided
nodes:
  - id: warm-echo
    type: idea
    action: The echo should sound like tape, because the synth is already clean.
    position: { x: 40, y: 40 }
    status: decision           # idea (or no status), question, decision
    became:                    # what it turned into: graph#node, or a graph
      - main#echo
    inputs:
      - name: from
        connection: ""
    outputs:
      - name: to
        connection: ""
```

In a graph without `kind: map`, `status` and `became` are unknown keys like any other, and `idea` is an ordinary node
type name.

A node may list ports its node type does not declare — **custom ports**, added with the **+** on the
canvas. They are ordinary port entries; give them a `description`, it is what the AI implements them
from:

```yaml
    inputs:
      - name: frequency
        connection: slider1.value
      - name: wobble
        connection: lfo1.out
        description: Pitch wobble depth 0..1
```

Whether a port is custom is not stored — it follows from the node type (a port the type does not
declare on that side is custom).

## Attachments

A node's files ([Attachments](attachments.md)) are listed under `attachments`, after its ports:

```yaml
  - id: app
    type: output
    action: A calm, dark one-screen toy laid out like the attached sketch
    outputs: []
    attachments:
      - file: assets/3cc0cd5b86f24ceb-tap-the-bell.sketch.png
        name: layout sketch            # unique on the node (letter case does not count)
        role: reference                # reference (guides the agent) | embed (shipped in the app)
        mime: image/png
        description: The title on top, the big round bell in the middle, the status line under it.
```

| key | meaning |
|---|---|
| `file` | the file, always `assets/<fingerprint>-<name>` |
| `name` | how the node, the agent and the app's code (`ctx.attachment("chime")`) call it; when missing, the file's name without the fingerprint |
| `role` | `reference` (the default) or `embed` |
| `mime` | the file type, as halugraph detected it when you attached it |
| `description` | optional: what it shows or how it sounds — the agent reads it |

An item may also be just a path (`- assets/3f9a2c1be07d44aa-mood.png`): a reference named after the
file. Unknown keys are kept; the list is left out when a node has no attachments.

**The files** live in `assets/`, named `<fingerprint>-<name>`: 16 hex characters of the content's
sha256, a `-`, and the original file name cleaned up (letters and digits of any script, `.`, `_` and
`-` are kept, anything else becomes `-`, the extension is lower-cased, at most 80 characters). The same
content attached twice is one file; a changed file gets a new name. Never rename or edit them — a
renamed file shows as *missing*. Files in `assets/` that do not follow this pattern (like its
`README.md`) are ignored.

**A node type** may say which files it takes, which role they get by default and what to put there — the
Inspector shows it, and dropping a file on empty canvas uses it to pick the node type:

```yaml
attachments:                    # in nodes/media/audio.yaml
  accepts: [audio/mpeg, audio/wav, audio/ogg, audio/webm, audio/flac, audio/aac, audio/mp4]
  role: embed
  hint: The sound to play
```

`accepts` lists file types (`image/*` for any picture); `"*/*"` means any file may be embedded (it
never makes a node the target of a drop). A hint only changes the default role and the drop target:
every node can carry any file as a reference. How to write one for your own types:
`process/node-authoring.md` in your project.

## Links

A wire is written as a **link** on both of its ends: `<node id>.<port name>`.

```yaml
# on slider1:                         # on osc1:
outputs:                              inputs:
  - name: value                         - name: frequency
    connection: osc1.frequency            connection: slider1.value
```

* A port without a name (or with a name that is used twice) is addressed by its position, counting
  from 0: `mixer1.#2` is the third input of `mixer1`.
* The link is split at the first dot, so port names may contain dots: `osc.a.b` is port `a.b` of
  node `osc`.
* `connection` is empty (`""`), one link (a string), or several (a list). The order of the list is
  the wire order — for the App's `content` it is the order of the page.
* Both ends must list each other. The editor always writes both ends; a link found on only one end
  (a hand edit) is shown as a warning in Problems. A link to a node or port that does not exist (a
  *dangling* link) is kept and shown as an error; it becomes a real wire as soon as that node or port
  appears.

## Node types

```yaml
description: Tape-style echo with wow and flutter        # one line for the Library
category: Audio                                          # palette group (default: from the folder)
color: "#7e57c2"                                         # header colour
icon: repeat                                             # a Material icon name (snake_case)
function: |
  What role the node plays in an app.
approach: |
  How to build it in a browser: Web APIs, what flows through each port, defaults…
deliverables: |
  What the finished node provides.
preconditions: |
  What must be true for it to work, and which problems to report.
inputs:                                                  # default ports for new nodes
  - name: signal
    description: Audio signal in (AudioNode)
  - name: wobble
    description: Wow/flutter depth 0..1
    default: 0.3                                         # extra keys are kept
outputs:
  - name: signal
    description: The echoed signal (AudioNode)
```

* The type's name comes from the file path — there is no `name` key.
* The four core fields are free text (markdown is fine) and always written, even when empty. How to
  write them well: [The node library](node-library.md#writing-a-good-definition). Keys
  are matched case-insensitively when reading (`Function:` works).
* Without `category` the folder decides: `audio/…` → Audio, `ui/…` → UI, `my-stuff/…` → My Stuff, a
  file directly in `nodes/` → Core.
* `inputs` / `outputs` are optional; missing means "no default ports".

## YAML tips

* Text with several lines uses a block: `action: |` followed by indented lines.
* Quote values YAML could misread: `"yes"`, `"no"`, `"on"`, `"1.0"`, `"#7e57c2"` (a `#` starts a
  comment otherwise). halugraph quotes them when it writes.
* Indent with spaces, never tabs.
* halugraph writes files in a fixed, tidy form (fixed key order, positions rounded). Editing a file
  by hand and saving it from halugraph may reformat it — the content stays the same.

## Editing files by hand

* Clean documents reload silently when the file changes on disk — also when a program deletes the
  file and writes it again. An open tab of a file deleted on disk stays open and shows the document
  again when the file comes back.
* If you have **unsaved** changes in the same graph, halugraph merges the file's change into them when they do
  not touch the same thing. Otherwise, and for node types, it asks: **Reload** (take the file's version) or
  **Keep mine** (your version is written on the next save).
* If you deleted or renamed a document whose file then changed, it asks: **Delete anyway** or **Keep it**.
* A save never replaces a newer file without asking, also when the editor had not noticed the change yet.
* A file that is not valid YAML is shown with its errors (line and column) in the Problems panel; the
  rest of the project keeps working. In the graph editor's **Source** view and the node type editor's
  **YAML** tab you get the same checks while you type.
* Nothing is committed until you save in halugraph — or commit with git yourself (see
  [Git and history](git-and-history.md)).
