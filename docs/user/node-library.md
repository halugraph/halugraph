# The node library

Every project starts with 75 node types in `nodes/` — the **Library** panel shows them
grouped by category. They are plain YAML files written for the AI compiler, so they are also yours:
read them, change them, add your own. The [Node reference](docs:node-reference) lists every type of
*your* project with its ports and function.

## Categories

| category | colour | what is in it |
|---|---|---|
| **Core** | gold / indigo / grey | `output` (the App), `comment`, `freeform`, `subgraph`, `graph-input`, `graph-output` |
| **UI** | blue | `button`, `slider`, `knob`, `toggle`, `number-box`, `text-input`, `label`, `dropdown`, `color-picker`, `xy-pad`, `keyboard` (on-screen piano), `layout`, `panel`, `list`, `chart` |
| **Audio** | purple | `dac` (speakers), `adc` (microphone), `oscillator`, `noise`, `gain`, `filter`, `envelope`, `delay`, `reverb`, `mixer`, `analyser`, `sequencer` |
| **Media** | pink | `audio` (play a sound file), `image`, `video`, `webcam` |
| **Graphics** | orange | `shader`, `canvas`, `shape`, `color`, `image-filter`, `scene-3d`, `mesh`, `particles` |
| **Data** | teal | `file` (pick or drop a file), `value`, `json`, `fetch`, `store` (remember between visits), `list`, `csv` |
| **Math** | green | `math` (a formula), `map-range`, `random`, `counter`, `lfo`, `smooth`, `compare` |
| **Logic** | lime | `gate`, `switch`, `trigger`, `if`, `state` |
| **Time** | brown | `metro` (a steady tick), `clock`, `delay`, `tween` |
| **Text** | cyan | `text`, `speech` (text to speech), `speech-recognition` |
| **MIDI** | red | `midi-in`, `midi-out` |
| **Input** | violet | `mouse`, `keyboard` |

Type names are *folder/name* — `ui/slider`, `audio/filter`. Nodes that show something have an
`element` output: wire it into the App's `content` (or into a `ui/layout` / `ui/panel`) to put it on
the page. Nodes that make sound pass an audio `signal` along until it reaches an `audio/dac`.

## The six classics

Six nodes you will use all the time:

### DAC — `audio/dac`

The speakers. Anything wired into `left` / `right` becomes audible (several wires on one side are
mixed; wire only one side and it plays on both). `volume` is 0–1. Without a dac, nothing makes sound.
Browsers need a click before audio starts, so apps with a dac show a *click to start* overlay.

```
 osc1.signal ──▶ filter1.signal ──▶ gain1.signal ──┬──▶ dac1.left
                                                   └──▶ dac1.right
```

Inputs `left`, `right`, `volume` · no outputs.

### Shader — `graphics/shader`

A GPU fragment shader: plasma, fractals, noise fields, image distortion. **The action describes the
look** ("slowly swirling ink in deep blues, reacting to the mouse") and the agent writes the shader.
Wire `time` from a `time/clock` to animate it, a picture or video into `texture` to process it, and
numbers, positions or colours into `params` to control it.

Inputs `time`, `resolution`, `texture`, `params` · outputs `texture` (the rendered picture, for other
nodes), `element` (the canvas — wire it to the App).

### Image — `media/image`

Loads and shows a picture: from a URL, from a file the user picks (`data/file`), or from another node
(a filter, a shader). Passes it on as `image` for filters, canvases and shaders. **Attach** a picture
to the node (or drop one on empty canvas) and it ships with the app as the node's built-in picture —
see [Attachments](attachments.md).

Inputs `source` · outputs `image`, `element`.

### Audio — `media/audio`

Plays a sound file or URL — music, a sample, a loop — as an audio `signal` you can analyse, process
and send to the dac. `play` starts and stops it (a bang restarts), `loop` and `rate` do what they
say. **Attach** a WAV, MP3, OGG, FLAC … (drop it on the node, or record one with **Record audio…**)
and the app plays exactly that sound; `examples/sketch-to-app` does this with a chime.

Inputs `source`, `play`, `loop`, `rate` · outputs `signal`, `playing`.

### File — `data/file`

A drop zone: the user picks or drops a file (a photo, a song, a CSV), or the node loads one from a
`url`. Text files come out as text, pictures and sounds as files that `media/*` nodes understand.

Inputs `accept` (e.g. `image/*`), `url` · outputs `element`, `content`, `name`, `type`. An attached
file (embedded) is the built-in one, used until the user picks another — any file works, and MIDI
files, fonts and 3D models dropped on the canvas land here.

```
 file1.content ──▶ image1.source      image1.image ──▶ fx1.image      fx1.image ──▶ … App.content
```

### Math — `math/math`

Calculates a number from `a`, `b` and `c` with the formula in **its action**: "a * b", "a + b + c",
"mtof(a)" (MIDI note to Hz), "average of a, b, c", "round a to 2 decimals". The formula is turned into
code when you compile — no formula language to learn.

Inputs `a`, `b`, `c` · outputs `result`.

## Special nodes

`output`, `comment`, `freeform`, `subgraph`, `graph-input` and `graph-output` are built in. What they
do is described in [Concepts](concepts.md#special-nodes) and [Subgraphs](subgraphs.md).

## Changing a node type

Open a type from the Explorer, the Library, quick open (`Ctrl+P`) or the type link in the Inspector.
The **node type editor** shows its definition as a form (description, category, icon, colour, the
four definition fields, default ports) and as YAML. Save with `Ctrl+S`.

A change affects the **next compile** of every graph that uses the type (the agent regenerates those
nodes). Nodes already on your canvases keep their own ports — changing default ports only affects
nodes you add afterwards. To give a type a port you invented on one node, use **Add to node type
defaults** in that port's right-click menu (see [Adding your own ports](editor.md#adding-your-own-ports)).

## Making your own node types

Three ways, from quickest to most reusable:

1. **A `freeform` node** — for a one-off. Drop it into your graph, write its function, approach,
   deliverables and preconditions in the Inspector and add the ports it needs. Nothing to name, no
   file.
2. **Ask the agent** — in the Agent panel: *"Make me a node type `fx/tape-echo`: a tape-style echo
   with wow and flutter, inputs signal and wobble, output signal."* It writes `nodes/fx/tape-echo.yaml`
   following `process/node-authoring.md`; the Library shows it right away. Review it, then save.
3. **Write it yourself** — **File → New node type…**, pick a name like `fx/wobble` (the folder becomes
   the default category), and fill in the form.

A type can also say which files make sense on its nodes — the `attachments` hint in its YAML (which
file types it embeds, the default role, a one-line hint for the Inspector); see
[File formats](file-formats.md#attachments).

### Writing a good definition

The four fields are read by the compiler — write them like a brief for a skilled developer who has
never seen your project:

| field | write… |
|---|---|
| **function** | what the node is for, in a sentence or two |
| **approach** | how to build it in a browser: which Web APIs or libraries, what flows through each port (numbers? elements? audio?), defaults and ranges for every input |
| **deliverables** | what the finished node provides: each output with its type and when it fires, and what "done" looks like |
| **preconditions** | what must be true for it to work (required wires, value types, permissions) and which problems to report |

Tips:

* **Name every port** in the text, with its type and range: *"`wobble`: depth 0..1, default 0.3"*.
* Say what should happen for **edge cases**: nothing wired, wrong values, permission denied.
* Keep the definition **general** — the kind of node. What one particular node does belongs in its
  action.
* Name libraries by their npm package (`three`, `tone`) — the agent installs them.
* Look at a similar library type first (`nodes/audio/delay.yaml`, `nodes/ui/knob.yaml`): they are
  written in exactly this style.

See [File formats](file-formats.md#node-types) for every field of a node type file.
