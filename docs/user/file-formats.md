# File formats

Everything in a vibegraph project is a plain text file — YAML for graphs and node types, markdown
for the agent's manual and plans. You never *have* to edit them by hand, but you can: with any text
editor, with scripts, through git. vibegraph notices changes and reloads them.

## The project folder

```
my-project/
  .vg                    project marker: name, description, main graph
  AGENTS.md              the agent's operating manual        CLAUDE.md   makes Claude Code read it
  README.md              what this folder is
  graphs/                your graphs (*.yml), folders allowed
    main.yml
    examples/…
  nodes/                 node types (*.yaml), folders allowed — the Library
    output.yaml  comment.yaml  freeform.yaml  subgraph.yaml  graph-input.yaml  graph-output.yaml
    ui/…  audio/…  media/…  graphics/…  data/…  math/…  logic/…  time/…  text/…  midi/…  input/…
  agents/                the agent's workspace: memory.md, notes/, tmp/, compiles/
  process/               how the agent works: compile.md, review.md, node-authoring.md, templates/
  tools/                 the agent's command-line client (cmd/) and its documentation (doc/)
  util/                  files of the running server (socket, instance.json) — not in git
  .gitignore  .claude/settings.json
```

## Names

* A **graph's name** is its path inside `graphs/` without the extension: `graphs/synth/voice.yml` is
  `synth/voice`. Node types work the same way inside `nodes/`: `nodes/audio/dac.yaml` is `audio/dac`.
* Each part of a name uses letters, digits, `_`, `-` and `.` (not starting with `.` or `-`); `/`
  separates folders. No spaces — a file like `My Synth.yml` is ignored and reported in the Problems
  panel.
* vibegraph refuses to create or save a name that differs from an existing one **only in letter
  case** — `Main` next to `main`, or `Synth/pad` next to `synth/voice` — because on macOS and Windows
  they would be the same file or folder.
* **Node ids** use letters, digits, `_` and `-`, start with a letter or `_`, and never contain a dot
  (dots separate node and port in links).
* Graphs are written as `.yml`, node types as `.yaml`; both extensions are read.

## `.vg`

```yaml
# vibegraph project marker
vibegraph: 0.1.0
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

Unknown keys — yours, or an agent's note like `type: number` on a port — are kept as they are.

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
  comment otherwise). vibegraph quotes them when it writes.
* Indent with spaces, never tabs.
* vibegraph writes files in a fixed, tidy form (fixed key order, positions rounded). Editing a file
  by hand and saving it from vibegraph may reformat it — the content stays the same.

## Editing files by hand

* Clean documents reload silently when the file changes on disk.
* If you have **unsaved** changes in the same document, vibegraph asks: **Reload** (take the file's
  version) or **Keep mine** (your version is written on the next save — Save then asks once more
  before overwriting).
* A file that is not valid YAML is shown with its errors (line and column) in the Problems panel; the
  rest of the project keeps working. In the graph editor's **Source** view and the node type editor's
  **YAML** tab you get the same checks while you type.
* Nothing is committed until you save in vibegraph — or commit with git yourself (see
  [Git and history](git-and-history.md)).
