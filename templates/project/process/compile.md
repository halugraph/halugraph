# Compile procedure

Follow this for every `compile` event. The event gives you:

| field | meaning |
|---|---|
| `compileId` | the compile id `<id>` (a timestamp, e.g. `20260928-181500`) |
| `graph` | the graph to compile (e.g. `main`, `examples/synth`) — the **entry graph** |
| `paths` | `root`, `input`, `app`, `build`, `latest`, `plan`, `log` — project-relative paths for this compile |
| `diagnostics` | validator results on the snapshot (errors/warnings the UI already shows) |
| `previous` | id of the last successful compile, if any — for incremental reuse |
| `previewUrl` | where the build will be served: `/preview/<id>/` (and `/preview/latest/` once done) |

Below, `<id>` is `compileId`, `<graph>` is `graph`, `<prev>` is `previous`.

---

## 1. Folder conventions

```
agents/compiles/<id>/input/        snapshot of .vg, graphs/, nodes/ (made by vibegraph) — READ ONLY
agents/compiles/<id>/compile.json  compile record (vibegraph) — do not edit
agents/compiles/<id>/plan.md       yours: interpretation, node → module map, assumptions, questions
agents/compiles/<id>/app/          yours: the Vite project (from process/templates/vite-app)
    index.html  vite.config.js  package.json
    src/main.js                    bootstraps the entry graph, mounts the page
    src/vg-runtime.js              the dataflow runtime (copied verbatim from the template)
    src/style.css                  default styles (vg-* classes), extended per app
    src/graphs/<graph>.js          wiring for each graph (entry + subgraphs; subgraphs are factories)
    src/nodes/<graph>/<nodeId>.js  ONE MODULE PER GRAPH NODE — the "node source code"
    src/lib/…                      optional helpers shared by several node modules
    src/assets/…                   optional bundled files (images, samples, fonts)
agents/compiles/<id>/build.log     build output (tee'd by the build command)
agents/compiles/build/<id>/        vite build output (index.html + assets/) — built with --base ./
agents/compiles/build/latest/      copied by vibegraph on `compile done` — never touch
agents/compiles/node_modules/      the shared toolchain (vite + extra libraries), installed once
```

In project-relative terms the generated code lives at `agents/compiles/<id>/app/src/nodes/<graph>/<nodeId>.js`
(written below as `app/src/nodes/<graph>/<nodeId>.js`) and `app/src/graphs/<graph>.js`. Graph names
with slashes become folders: node `osc` of graph `examples/lib/voice` →
`app/src/nodes/examples/lib/voice/osc.js`, its wiring → `app/src/graphs/examples/lib/voice.js`.

**`app/src/graphs/` and `app/src/nodes/` contain exactly the graphs of this compile** (the entry graph
and its subgraphs) — nothing from other graphs, nothing from the template's reference example.

---

## 2. Step by step

Report progress after each step with `compile progress` (the fractions are a guide).

### Step 1 — Start

```bash
tools/cmd/vibegraph-client status agent "Compiling <graph>…" --state busy
tools/cmd/vibegraph-client compile start <id>
tools/cmd/vibegraph-client events
tools/cmd/vibegraph-client errors clear
```

`events` shows what is queued behind this compile without consuming it. If it lists a `cancel` whose
`compileId` is `<id>` — or `compile start` was refused because the compile is cancelled — the user
cancelled this compile while it was waiting for you: stop here (§5).

### Step 2 — Read the snapshot

```bash
tools/cmd/vibegraph-client graph <graph> --resolved --compile <id>
tools/cmd/vibegraph-client compile progress <id> "Reading the graph" --progress 0.05
```

The resolved graph has every node with its `definition` (the node type from `nodes/`, or the inline
definition of a `freeform` node), the `edges`, the graph `interface`, its `dependencies`, the
validator `diagnostics` and — under `subgraphs` — every transitive subgraph, resolved the same way.

- **Wire order.** Each node keeps its `inputs`/`outputs` with their `connection` lists. Fan-in order
  (`output.content`, `ui/layout.children`, `ui/panel.children`, `graphics/shader.params`) is the
  order of that input port's `connection` list — the same order as in the YAML file.
- **`edges`** hold only wires that resolve; a link to a missing node or port (validator
  `dangling-link`) is not a wire — ignore it and review it (Step 3).
- **`definition: null`** means the node's type file does not exist (validator `unknown-type`). Compile
  it from its action alone when that is clear, otherwise stub it; either way review it (Step 3).

Also read:

- `agents/compiles/<id>/input/.vg` — project name and description (the app's overall intent);
- `comment` nodes — they carry the artist's intent;
- `agents/memory.md` — the user's preferences apply to every compile.

### Step 3 — Review

Sanity-check the graph with `process/review.md`. Report every finding with
`tools/cmd/vibegraph-client error … --compile <id>` and the location flags. Fatal problems (the app
cannot be built sensibly): `ask` the user if one answer unblocks you, otherwise fail (Step 11).

```bash
tools/cmd/vibegraph-client compile progress <id> "Reviewing the graph" --progress 0.15
```

### Step 4 — Plan

Write `agents/compiles/<id>/plan.md` (template in §3): your reading of the app, one line per node
(module path + interpretation), assumptions, questions, reuse decisions. It is the artist-readable
record of what you built and why — keep it honest and short.

```bash
tools/cmd/vibegraph-client compile progress <id> "Planning" --progress 0.25
```

### Step 5 — Toolchain (once per project)

If `agents/compiles/node_modules/vite/bin/vite.js` does not exist:

```bash
npm install --prefix agents/compiles        # installs agents/compiles/package.json into agents/compiles/node_modules
```

Libraries your modules import (e.g. `three` for graphics/scene-3d) are installed into the same shared
toolchain — never loaded from a CDN:

```bash
npm install --prefix agents/compiles three
```

Vite resolves bare imports by walking up the directory tree, so `app/` needs no `node_modules` of its
own. Also list extra libraries under `dependencies` in `app/package.json` so the app documents them.
If `npm install` fails (offline, registry error): report it with `error --compile <id>`, and fail the
compile with a clear summary.

### Step 6 — Incremental reuse (when `previous` is set)

Skip this step (every module is `new`) when `previous` is not set, or when the folder
`agents/compiles/<prev>/` no longer exists (the user may delete old compiles). Otherwise find what
changed since the last successful compile:

```bash
diff -rq agents/compiles/<prev>/input agents/compiles/<id>/input
diff -r  agents/compiles/<prev>/input/graphs agents/compiles/<id>/input/graphs
```

A node's module from `agents/compiles/<prev>/app/src/nodes/<graph>/<nodeId>.js` is **reusable** when
all of these are unchanged: the node's `type`, `action`, freeform fields, its ports and their
connections (for the output node also the content order), and its type definition file in
`input/nodes/` (`diff -r` above lists changed node types). Layout-only changes (`position`, `size`,
`label`) do not matter. Also check `agents/compiles/<prev>/plan.md` — an assumption you made there
that the user has since contradicted forces a rewrite. When `previous` compiled a different graph,
only its subgraph modules can match.

Record the decision per node in `plan.md` (`reused` / `regenerated` / `new`). Everything else is
generated in Step 7.

### Step 7 — Generate the app

1. Copy the template **without** its reference example:

   ```bash
   mkdir -p agents/compiles/<id>/app
   rsync -a --exclude /src/graphs/ --exclude /src/nodes/ process/templates/vite-app/ agents/compiles/<id>/app/
   ```

   No `rsync` on this machine (`command not found`)? Copy the six files instead:

   ```bash
   mkdir -p agents/compiles/<id>/app/src
   cp process/templates/vite-app/index.html process/templates/vite-app/package.json process/templates/vite-app/vite.config.js agents/compiles/<id>/app/
   cp process/templates/vite-app/src/main.js process/templates/vite-app/src/style.css process/templates/vite-app/src/vg-runtime.js agents/compiles/<id>/app/src/
   ```

2. Copy the reusable modules from Step 6 (create folders first), and helpers/assets they need:

   ```bash
   mkdir -p agents/compiles/<id>/app/src/nodes/<graph>
   cp agents/compiles/<prev>/app/src/nodes/<graph>/<nodeId>.js agents/compiles/<id>/app/src/nodes/<graph>/
   ```

3. Write one module per node that needs one (§4), then one wiring file per graph (entry + every
   subgraph), then update `src/main.js` (the `entry` import and the app `name`) and `index.html`'s
   `<title>`.
4. Style: extend `src/style.css` for this app's look (the output node's action is the design brief);
   prefer the CSS variables at the top of the file.

Progress: `compile progress <id> "Generating node modules (4/9)" --progress 0.5` — update every few
modules on large graphs.

Peek at the queue now and then (`tools/cmd/vibegraph-client events`): a queued `cancel` for this
compile means stop immediately (§5).

### Step 8 — Build

The build command, as run from inside `agents/compiles/<id>/app`:

```
node ../../node_modules/vite/bin/vite.js build --outDir ../../build/<id> --emptyOutDir --base ./ 2>&1 | tee ../build.log
```

**Run it from the project root instead — do not `cd`.** Your shell keeps its working directory
between commands, and every other command in these procedures (the client included) is relative to
the project root. This is the same build: the app folder is passed as Vite's root, `vite.config.js`
is loaded from it, and `--outDir` stays relative to it:

```bash
node agents/compiles/node_modules/vite/bin/vite.js build agents/compiles/<id>/app --outDir ../../build/<id> --emptyOutDir --base ./ 2>&1 | tee agents/compiles/<id>/build.log
tools/cmd/vibegraph-client compile progress <id> "Building" --progress 0.8
```

**The pipe hides Vite's exit status** (it is always 0), and after a failed rebuild the
`index.html` of an earlier attempt is still in `build/<id>/`. Judge success by the log: a good build
ends with `✓ built in …`; a failed one prints `✗ Build failed in …` and `error during build:`
followed by the error.

```bash
tail -n 5 agents/compiles/<id>/build.log
```

### Step 9 — Fix build errors

Read the error (code, file, line, message), fix the module, rebuild. The log contains terminal colour
codes (`[31m`…) — ignore them. Common causes:

| log says | fix |
|---|---|
| `[UNRESOLVED_IMPORT] Could not resolve './…'` | wrong relative path — count the `../` from the importing file (§4.2) |
| `failed to resolve import "three"` (a bare package) | `npm install --prefix agents/compiles three` |
| `[MISSING_EXPORT] "x" is not exported by …` | the import name does not match the module's exports (node and graph modules use `export default`) |
| `[PARSE_ERROR] Unexpected token` | syntax error at the shown line (a reserved word as a function name? see §4.3) |
| `[plugin vite:css…]` | invalid CSS in style.css |

Up to ~5 attempts. If it still fails, report the last error with
`tools/cmd/vibegraph-client error "<message>" --file agents/compiles/<id>/app/src/… --line <n> --compile <id>`
and fail (Step 11).

### Step 10 — Verify

```bash
ls agents/compiles/build/<id>/index.html
grep -o 'src="[^"]*"' agents/compiles/build/<id>/index.html
```

- `agents/compiles/build/<id>/index.html` exists and the log shows `✓ built in`.
- Every `src`/`href` in it is relative (`./assets/…`) — the app is served from `/preview/<id>/` and
  `/preview/latest/`, never from `/`.
- Self-check against the plan: every node with behaviour has a module, every wire of the graph has a
  `g.connect(…)` line (`grep -c "g.connect(" agents/compiles/<id>/app/src/graphs/<graph>.js`), every
  `output.content` wire is in the page.

### Step 11 — Done

Success — vibegraph copies the build to `build/latest/`, shows the toast "Build <id> ready" and
reloads the Preview:

```bash
tools/cmd/vibegraph-client compile done <id> --summary "Built examples/synth: 9 nodes (7 reused), 2 assumptions — see plan.md"
```

Failure — vibegraph marks the compile failed and shows your summary as an error notification, so
write the summary for the artist: what failed and what they can do about it.

```bash
tools/cmd/vibegraph-client compile done <id> --failed --summary "Build failed: three.js could not be installed (offline?) — see the Problems panel"
```

Do not repeat either notification. If you made assumptions the user should review, say so in one
`notify` (or a short `dialog` listing them). If `compile done` exits `2` with HTTP 400, the build
has no `index.html` yet — go back to Step 8, or finish with `--failed`.

### Step 12 — Remember, go idle, wait

1. Update `agents/memory.md`: decisions that should hold next time, the user's preferences you learned,
   lessons (a build error cause, a browser quirk).
2. `tools/cmd/vibegraph-client status agent "Ready" --state idle`
3. `tools/cmd/vibegraph-client wait` (Bash timeout 600000 ms).

---

## 3. plan.md template

```markdown
# Compile <id> — <graph>

## Reading
<2–5 sentences: what the app is, how it behaves, how it looks — from the output node's action, the
project description and the graph.>

## Nodes
| node | type | module | interpretation | reuse |
|---|---|---|---|---|
| osc | audio/oscillator | src/nodes/examples/synth/osc.js | saw, +5 cents detune, freq from mtof | reused |

## Assumptions
- cutoff slider: logarithmic 100–8000 Hz (action says "logarithmic"; range from action)
- …

## Questions
- (asked / pending / answered — and what you did meanwhile)

## Libraries
- none (or: three@x — graphics/scene-3d)

## Result
<filled at the end: build ok/failed, notes for next time>
```

---

## 4. The generated code

### 4.1 Node modules — `app/src/nodes/<graph>/<nodeId>.js`

One ES module per node, the file named exactly after the node id, with this header and a
default-exported factory named `node_<id>` (§4.3). The runtime API is documented in
`process/templates/vite-app/README.md`; the template's `src/` holds a complete reference compile of
`graphs/examples/hello-button.yml` to imitate.

```js
/**
 * vibegraph node  osc
 * type            audio/oscillator
 * graph           examples/synth
 * action          Sawtooth oscillator, slightly detuned (+5 cents) for a fat analog feel
 *
 * Ports: in frequency (Hz), type, detune · out signal (AudioNode)
 * Assumptions: …  (only when you made any)
 */
import { toNumber } from '../../../vg-runtime.js';

export default function node_osc(ctx) {
  const audio = ctx.app.audioContext();
  const node = audio.createOscillator();
  node.type = 'sawtooth';
  node.detune.value = 5;
  const out = audio.createGain();
  node.connect(out);
  node.start();
  ctx.emit('signal', out);

  return {
    inputs: {
      frequency(v) {
        const hz = toNumber(v, NaN);
        if (hz > 0) node.frequency.setTargetAtTime(hz, audio.currentTime, 0.005);
      },
      type(v) { node.type = String(v); },
      detune(v) { node.detune.value = toNumber(v, 0); },
    },
    dispose() {
      node.stop();
      out.disconnect();
    },
  };
}
```

Rules:
- The factory runs once per node instance and must be **synchronous** (never `async`): create
  DOM/audio objects there, emit outputs, return `{ inputs, start?, dispose? }` right away. Async work
  (loading, permissions, `await ctx.app.requireUserGesture()`) goes into `start()` or a handler —
  those may be `async`; a rejection is reported in the page with the node id. Handlers are keyed by **port name** (quote hyphenated names:
  `'in-min'(v) {…}`). Every connected input needs a handler.
- `ctx.emit(port, value)` sends a **value** (replayed to wires connected later, so emitting at creation
  is safe). `ctx.bang(port)` / `ctx.emit(port, v, { replay: false })` sends an **event** (never replayed).
- Handlers get `(value, info)`; `info.slot` is the wire index for fan-in inputs (use it to keep order),
  `info.from` the source node id, `info.event` whether it is an event.
- Use `ctx.listen(target, type, fn)`, `ctx.onFrame(fn)` and `ctx.onDispose(fn)` so everything is
  cleaned up automatically; release everything else in `dispose()`.
- Use `ctx.app` services: `audioContext()`, `requireUserGesture()`, `mount()`/`container()`,
  `state`, `storage`, `reportError()`. Report runtime problems with `ctx.error(err)` — they show in the
  page, never fail silently.
- Implement the **action** faithfully, informed by the node type definition (function / approach /
  deliverables / preconditions). The action wins when they differ; note the conflict in plan.md.
- Keep modules self-contained and readable: they are the "node source code" the artist may open.

Which nodes get a module:

| node type | module? | how it is wired |
|---|---|---|
| every library type, `freeform`, `output` | yes | `g.add('<id>', node_<id>, meta)` |
| `comment` | no | ignored (read it for intent) |
| `graph-input` / `graph-output` | no | `g.add('<id>', graphInput('<port>'))` / `graphOutput('<port>')` |
| `subgraph` | no | `g.add('<id>', subgraph(graph_<target>), meta)` |

### 4.2 Wiring — `app/src/graphs/<graph>.js`

One graph factory per graph (identifier names: §4.3). Import paths are relative to the importing
file and depend on the graph's folder depth: from `src/graphs/examples/synth.js` the runtime is
`../../vg-runtime.js`, the nodes are `../../nodes/examples/synth/<id>.js` and the subgraph
`examples/lib/voice` is `./lib/voice.js`; a node module `src/nodes/examples/synth/osc.js` imports
the runtime as `../../../vg-runtime.js` (one `../` per folder of `nodes/<graph>/`).

```js
/**
 * vibegraph graph  examples/synth
 * source           graphs/examples/synth.yml
 * description      Monophonic synth: play the on-screen keyboard, sweep the filter with a slider
 * Nodes without a module: about (comment)
 */
import { createGraph } from '../../vg-runtime.js';
import node_kb from '../../nodes/examples/synth/kb.js';
import node_osc from '../../nodes/examples/synth/osc.js';
// …

export default function graph_examples_synth({ app }) {
  const g = createGraph({ app, name: 'examples/synth' });
  g.add('kb', node_kb, { type: 'ui/keyboard', action: 'Two octaves starting at C3…' });
  g.add('osc', node_osc, { type: 'audio/oscillator', action: 'Sawtooth oscillator…' });
  // …
  // wires — for fan-in inputs, in the order of the input port's connection list
  g.connect('cutoff', 'element', 'app', 'content');
  g.connect('kb', 'element', 'app', 'content');
  g.connect('kb', 'note', 'mtof', 'a');
  // …
  return g;
}
```

- Add nodes in YAML order; connect every edge exactly once (links are stored on both ends in the
  YAML — do not wire them twice).
- **Subgraphs are factories.** In `src/graphs/examples/lib/voice.js` add
  `g.add('frequency_in', graphInput('frequency'))`, `g.add('signal_out', graphOutput('signal'))`, etc.
  The caller imports it (`import graph_examples_lib_voice from './lib/voice.js'`) and adds one
  instance per subgraph node:
  `g.add('voice1', subgraph(graph_examples_lib_voice), { type: 'subgraph', graph: 'examples/lib/voice' })`
  — each instance has its own state.
- **The output node builds the page**: it creates the root element, places `content` in wire order
  (by `info.slot`), applies `title`/`style`, mounts in `start()` (see the reference `app.js`); a `style` object sets the theme variables (`{ accent }` →
  `--vg-accent`) on `<html>`.

### 4.3 Identifiers

Node ids and graph names may contain `-`, `/`, or be JavaScript reserved words (`switch`, `delete`,
`new`) — never use them raw as identifiers. In generated code:

- a node's factory and its import are `node_<id>`, a graph's factory and its import are
  `graph_<name>`, where every character outside `A–Z a–z 0–9 _` becomes `_`
  (`osc-1` → `node_osc_1`, `switch` → `node_switch`, `examples/lib/voice` → `graph_examples_lib_voice`);
- if two names collide after that (`osc-1` and `osc_1`), append `_2`, `_3`…;
- file names and the strings passed to `g.add`/`g.connect` keep the original id (`src/nodes/main/osc-1.js`,
  `g.add('osc-1', node_osc_1, …)`).

### 4.4 `src/main.js`

Point the `entry` import at `./graphs/<graph>.js` and set `name` to the graph name (it namespaces
storage keys). Leave the rest (error handlers, `graph.start()`, hot-reload handling) as is.

---

## 5. Cancellation

If a `cancel` for this compile shows up in `tools/cmd/vibegraph-client events` (or arrives at `wait`):
stop immediately, do **not** call `compile done` (the compile is already marked cancelled), leave the
folders as they are, `status agent "Ready" --state idle`, and `wait`. The `cancel` event you peeked
at still arrives at that `wait`; you have already handled it, so just `wait` again. A `cancel` for a
compile you are not working on needs nothing either.

---

## 6. Port data conventions

What flows through wires in generated apps (node type definitions say the same per port):

| kind | JavaScript value | notes |
|---|---|---|
| number | finite `number` | coerce loosely with `toNumber(v, fallback)`; ignore NaN |
| boolean / gate | `true` / `false` | gates: true = note on / held |
| bang | `BANG` from vg-runtime.js, sent with `ctx.bang(port)` | an event; receivers accept any value as a trigger |
| text | `string` | |
| element | a DOM `HTMLElement` | the sender creates it once; the receiver (output/layout/panel) places it |
| audio | a Web Audio `AudioNode` on `ctx.app.audioContext()` | receivers `connect()` it; numeric audio params also accept an AudioNode (modulation) |
| image / texture | a `CanvasImageSource` (img, canvas, video, ImageBitmap) | drawable with `drawImage` and uploadable with `texImage2D` |
| video | an `HTMLVideoElement` | read its current frame every animation frame |
| colour | a CSS colour string (`#rrggbb`, `rgba(…)`) | receivers may also accept `{ r, g, b }` in 0..1 |
| list / rows | `Array` (or typed array for per-frame data) | per-frame typed arrays are reused — copy to keep |
| object / JSON | plain object | |
| shape | `{ kind, x, y, size, color, draw(g2d, w, h) }` | from graphics/shape |
| 3D object | a `THREE.Object3D` | from graphics/mesh |
| MIDI note | integer 0–127 | convert to Hz with `mtof(note)` |

When a wire connects mismatched kinds (an AudioNode into a label, a number into `output.content`),
report it (review) and implement the most sensible conversion the action allows.

---

## 7. Browser realities (check every app against this list)

- **Audio needs a user gesture.** Browsers start the AudioContext suspended. Any app that uses
  `audio/dac`, `media/audio`, `text/speech` or microphone input must show a "click to start" overlay
  before the first sound: call `ctx.app.requireUserGesture({ text: 'Click to start the sound' })` in
  `start()` (audio/dac does it). Never assume sound plays on load.
- **Permissions.** Microphone, camera and MIDI need permission and a secure context (the preview on
  localhost is fine; its iframe allows `microphone; camera; midi; autoplay; fullscreen`). Request after
  a gesture, handle denial with a visible explanation (`vg-message`), never a blank page.
- **Feature support.** Web Speech recognition (Chromium/Safari), Web MIDI (Chromium/Firefox), WebGL2 —
  feature-detect and show a friendly message when missing.
- **Responsive.** Works from 360 px wide phones to large screens; no horizontal scrolling; touch works
  (pointer events, `touch-action: none` on custom controls); readable in dark and light mode.
- **Self-contained — no external CDNs.** Bundle every library via `npm install --prefix agents/compiles
  <lib>`; use system fonts or bundle font files; no runtime network access unless the graph asks for it
  (data/fetch). Never embed secrets.
- **Works from a sub-path.** Served at `/preview/<id>/` and `/preview/latest/`: keep every URL relative
  (`--base ./` does this for bundled files); import assets from `src/` (`import url from
  './assets/x.png'`) or use `new URL('./assets/x.png', import.meta.url)`; never write `"/assets/…"`.
- **Shared origin.** The preview shares its origin with the vibegraph UI: use `ctx.app.storage`
  (namespaced) instead of raw `localStorage`, never call `localStorage.clear()`, never touch keys that
  start with `vibegraph.`; do not reach into `window.parent`.
- **Performance.** One animation loop (`ctx.onFrame`), no work when nothing changes, cap
  `devicePixelRatio` at 2 for canvases/WebGL, reuse typed arrays, dispose GPU/audio resources.
- **Errors are visible.** Uncaught errors show in the page (main.js + runtime banner). Don't swallow
  exceptions; report them with `ctx.error`.
- **Accessibility.** Real `<button>`/`<input>` elements, labels, visible focus, keyboard operation.
