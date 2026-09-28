# vite-app — starting point for every generated app

`process/compile.md` copies this folder into `agents/compiles/<id>/app/` (without `src/graphs/` and
`src/nodes/`) and the agent adds one module per graph node plus a wiring file per graph.

```
index.html            mounts <div id="app">, loads src/main.js
vite.config.js        base './' (the app works under /preview/<id>/); no imports needed
package.json          private ESM package; list extra libraries under "dependencies"
src/main.js           bootstrap: createApp → entry graph → graph.start()
src/vg-runtime.js     the dataflow runtime (copy verbatim, never edit inside a compile)
src/style.css         default look: dark/light, responsive, vg-* classes
src/graphs/examples/hello-button.js          reference compile: wiring of graphs/examples/hello-button.yml
src/nodes/examples/hello-button/*.js         reference compile: one module per node
```

The reference compile is a complete, working example of the conventions — read it before generating
code. It is excluded when the template is copied.

The toolchain lives in `agents/compiles/node_modules` (shared by every compile). Build command, run
from the project root (`process/compile.md` Step 8):
`node agents/compiles/node_modules/vite/bin/vite.js build agents/compiles/<id>/app --outDir ../../build/<id> --emptyOutDir --base ./`.
A dev server for experiments (hot reload re-runs `main.js`; it keeps running, so start it in the
background and stop it when done): `node agents/compiles/node_modules/vite/bin/vite.js agents/compiles/<id>/app`.

---

## Runtime API (`src/vg-runtime.js`)

### Nodes

A node module default-exports a **factory** that is called once per node instance. The factory must
be synchronous (the runtime reports an `async` factory as an error); `start()` and input handlers may
be `async` — a rejected promise is reported with the node id:

```js
export default function node_slider1(ctx) {
  const input = ctx.app.h('input', { type: 'range', class: 'vg-slider', min: 0, max: 1, step: 'any' });
  ctx.listen(input, 'input', () => ctx.emit('value', Number(input.value)));
  ctx.emit('element', input);              // values are replayed to wires connected later
  ctx.emit('value', Number(input.value));
  return {
    inputs: {                              // one handler per input port name
      value(v, info) { input.value = String(v); },
    },
    start() {},                            // optional: after the whole graph is wired
    dispose() {},                          // optional: release what ctx.* does not
  };
}
```

`ctx` (per node):

| member | purpose |
|---|---|
| `ctx.id`, `ctx.meta` | node id; meta given to `g.add` (`type`, `action`, …) |
| `ctx.app` | shared app services (below) |
| `ctx.graph` | the graph this node belongs to |
| `ctx.emit(port, value, { replay })` | send a value (`replay: false` → an event, not replayed) |
| `ctx.bang(port)` | send an event without payload (`BANG`) |
| `ctx.lastValue(port)` | last value emitted on one of this node's outputs |
| `ctx.listen(target, type, fn, opts)` | `addEventListener`, removed automatically on dispose; a throwing handler is reported with the node id |
| `ctx.onFrame(fn)` | `fn(timeMs, dtSeconds, frame)` every animation frame, stopped on dispose; a throwing callback is reported with the node id and keeps running |
| `ctx.onDispose(fn)` | cleanup callback |
| `ctx.error(err)` | report a runtime problem (console + visible banner in the page) |

Input handlers receive `(value, info)` with `info = { from, port, slot, event }`: source node id and
output port, `slot` = index of the wire among the wires into this input (fan-in order, in `connect`
order), `event` = true for bangs/events.

### Graphs

```js
import { createGraph, graphInput, graphOutput, subgraph } from '../vg-runtime.js';

export default function graph_main({ app }) {    // a graph factory
  const g = createGraph({ app, name: 'main' });
  g.add('slider1', node_slider1, { type: 'ui/slider', action: '…' });
  g.connect('slider1', 'value', 'osc1', 'frequency');
  return g;
}
```

| member | purpose |
|---|---|
| `createGraph({ app, name, maxDeferred })` | new graph (`maxDeferred`: feedback hops per task before yielding, default 1000) |
| `g.add(id, factory, meta)` | add a node; a **graph factory** also works here (it becomes a subgraph node) |
| `g.connect(fromId, outPort, toId, inPort)` | wire; fan-out and fan-in allowed; the source's last value is replayed to the new wire |
| `g.disconnect(fromId, outPort, toId, inPort)` | remove a wire |
| `g.send(toId, inPort, value, { event })` | push a value into a node input from outside |
| `g.start()` / `g.dispose()` | start nodes (add order) / dispose them (reverse order); both idempotent |
| `g.lastValue(id, port)`, `g.nodeIds()` | inspection (also handy in the browser console via `__vg.graph`) |
| `g.interface`, `g.input(name, value)`, `g.onOutput(fn)` | subgraph interface (used by the runtime) |
| `graphInput(name)` / `graphOutput(name)` | factories for graph-input / graph-output nodes |
| `subgraph(graphFactory)` | explicit wrapper to use a graph factory as a node |

Delivery is synchronous and in wire order. A value that would re-enter a node still handling a value
(a feedback loop) is deferred to a microtask, so loops never overflow the stack; endless loops yield to
the browser every `maxDeferred` hops and log one warning.

Errors thrown by factories, handlers, `start()`, frame callbacks and `ctx.listen` handlers are
caught, reported through `app.reportError` (console + banner, naming the node) and never stop the rest
of the graph. A repeating error (e.g. every frame) is logged three times and then only counted in the
banner (`message (×120)`); the banner lists at most ten distinct messages.

### App services (`ctx.app`, created once by `createApp` in main.js)

| member | purpose |
|---|---|
| `createApp({ name, root, errorOverlay })` | `root`: element or selector (default `#app`, falls back to `body`) |
| `app.root`, `app.mount(el, parent?)` → unmount | place elements; the output node mounts the page |
| `app.container(name)` | a named `<div>` region created once (e.g. `'messages'`, `'overlay'`) |
| `app.h(tag, props, …children)` (also exported as `h`) | tiny DOM builder: `class`, `style` (string/object; numbers get no unit), `dataset`, `on<event>`, booleans |
| `svg(tag, props, …children)` (exported) | the same for SVG elements — use it for everything inside an `<svg>` (`h('circle')` would not render) |
| `app.onFrame(fn)` → unsubscribe | the shared requestAnimationFrame loop |
| `app.state.get/set/has/delete/subscribe/snapshot` | tiny in-memory key/value store shared by all nodes |
| `app.storage.get(key, fallback)/set/remove` | persistent JSON storage, namespaced per app (`vgapp:<name>:`) |
| `app.audioContext()` | the shared AudioContext (lazy; one per app) |
| `app.requireUserGesture({ title, text, button })` | shows a "click to start" overlay until the first user gesture; resolves after it (and resumes audio) |
| `app.onUserGesture(fn)`, `app.hadUserGesture`, `app.unlockAudio()`, `app.audioRunning` | gesture/audio helpers |

Gestures are detected the way browsers grant "user activation": a click, a key (not Escape), a
mouse press, or the END of a tap (a touch `pointerdown` does not count — browsers refuse to start
audio there). A later gesture resumes the AudioContext again if the OS interrupted it (iOS); a
context the app suspended itself (`audioContext().suspend()`, e.g. a pause button) stays suspended
until the app calls `app.unlockAudio()`. A context created after the first gesture is resumed
immediately.
| `app.reportError(err, context)`, `app.onError(fn)` | error reporting |
| `app.dispose()` | stop frames, close audio, run disposers, remove containers, overlay and error banner |

### Helpers

`BANG`, `isBang(v)`, `toNumber(v, fallback)`, `clamp(v, min, max)`, `lerp(a, b, t)`,
`mapRange(v, inMin, inMax, outMin, outMax, clamp?)`, `mtof(note)`, `h`, `svg`. `VG_RUNTIME_VERSION`
is the runtime's version (the API only grows, so node modules reused from older compiles keep working).

Naming in generated code (`process/compile.md` §4.3): node factories are `node_<id>`, graph factories
`graph_<name>`, with every character outside `A–Z a–z 0–9 _` replaced by `_`.

---

## Styles (`src/style.css`)

Theme variables on `:root` (`--vg-bg`, `--vg-surface`, `--vg-text`, `--vg-accent`, `--vg-radius`, …) with a
light variant under `prefers-color-scheme: light`. The output node's `style` input may override them:
an object `{ accent: '#ff3d7f', bg: '#000' }` sets `--vg-accent`/`--vg-bg` on `<html>` (keys starting
with `--` are used as they are). Classes the node modules use:

- page: `vg-output` (+ `vg-output--centered`, `vg-output--full`), `vg-title`, `vg-text`
- layout: `vg-row`, `vg-col`, `vg-grid`, `vg-panel` (+ `vg-panel__title`), `vg-field` (+ `__label`, `__value`)
- controls: `vg-button` (+ `--primary`, `--big`), `vg-slider`, `vg-knob`, `vg-toggle`, `vg-input`,
  `vg-number`, `vg-select`, `vg-color`, `vg-xy-pad`, `vg-label` (+ `--big`), `vg-list`, `vg-keyboard`
  (+ `__key`, `__key--black`)
- visuals: `vg-canvas` (+ `--full`), `vg-media`, `vg-dropzone`, `vg-message` (+ `--warning`)
- runtime: `vg-start-overlay`, `vg-error`

Extend the file per app (the output node's action is the design brief); keep the variables so the
light/dark switch keeps working.

---

## Assets

Import files placed under `src/assets/` (`import sampleUrl from './assets/kick.wav'`) — Vite bundles
and fingerprints them and the URL stays relative. A `public/` folder also works (copied as-is to the
build root; reference with `new URL('./file.ext', document.baseURI)`), but it is not needed for most
apps. Never load files from CDNs or absolute `/…` paths.
