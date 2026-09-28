# vibegraph — Specification (v0.1 MVP)

> Status: **binding contract** for everyone (human or agent) working on this repo.
> TypeScript contracts live in `src/shared/types.ts` and `src/shared/api.ts`; this document is the prose
> version and wins where the code comments are silent. If you must deviate, update this file in the same change.

## 1. Vision

vibegraph is a *visual patching environment for vibe-coded applications* — like VVVV or plugdata, except the
compiler is an AI agent. Artists wire **nodes** into **graphs**; every node carries an **action** (plain
language: what this node should do). An AI coding agent (Claude Code, running in the project folder)
reads the graph and generates a real single-page web application (Vite), which vibegraph previews live.

Actors:

* **User / artist** — uses the vibegraph web UI (patching, saving, compiling, answering questions).
* **vibegraph server** — `vibegraph <project>`: one Node process per project; serves the UI, owns files,
  git commits, the agent event queue, previews.
* **Agent** — Claude Code started by the user in the project folder with “read AGENTS.md and strictly follow it”.
  It talks to the server exclusively through `tools/cmd/vibegraph-client` (python3) and edits files.

Glossary: *graph* (a YAML file in `graphs/`), *node type* (a YAML file in `nodes/`), *node* (an instance of a
type inside a graph), *port* (named input/output on a node), *wire/link* (connection between ports),
*compile* (one agent run that turns a graph snapshot into an app build), *preview* (served build).

## 2. Initialized project layout

`vibegraph <path>` initializes `<path>` when it has no `.vg` file (creating the directory if needed):

```
<project>/
  .vg                         # YAML marker: vibegraph version, name, description, main graph
  .gitignore
  AGENTS.md                   # agent operating manual (the agent MUST follow it)
  CLAUDE.md                   # "@AGENTS.md" — so Claude Code loads the manual automatically
  README.md                   # what this project is, how to run vibegraph + the agent
  .claude/settings.json       # pre-approved permissions for the agent (client tool, npm, vite…)
  graphs/                     # user graphs (*.yml), nested folders allowed
    main.yml                  # starter graph (Output node + a comment)
    examples/…                # example graphs (see §4.3)
  nodes/                      # node type definitions (*.yaml), nested folders allowed
    output.yaml freeform.yaml graph-input.yaml graph-output.yaml subgraph.yaml comment.yaml
    ui/… audio/… media/… graphics/… data/… math/… logic/… time/… text/… midi/… input/…
  agents/                     # the agent's workspace
    README.md                 # explains the folder
    memory.md                 # long-term memory the agent maintains
    notes/README.md           # free-form notes
    tmp/README.md             # scratch (git-ignored except README)
    compiles/                 # one folder per compile + build outputs
      package.json            # shared "toolchain" (vite etc.); node_modules installed here once
      README.md
  process/
    compile.md                # THE compile procedure the agent follows
    review.md                 # how to sanity-check a graph (contradictions, nonsense)
    node-authoring.md         # how to create/modify node types when the user asks
    templates/vite-app/…      # TypeScript starting point for generated apps (incl. vg-runtime.ts)
  tools/
    README.md                 # convention: tools/doc/<name>.md documents tools/cmd/<name>
    cmd/vibegraph-client      # python3, stdlib only, executable
    doc/vibegraph-client.md
  util/
    README.md                 # runtime files: vibegraph.sock, instance.json (git-ignored)
```

Then `git init` (unless already inside a repo work tree rooted here) and an initial commit
`vibegraph: initialize project`. Existing files are never overwritten (reported as skipped).

Templates live in this repo under `templates/project/`. Path segments starting with `_` map to a leading
dot (`_vg` → `.vg`, `_gitignore` → `.gitignore`, `_claude/` → `.claude/`). Text files (`.md .yml .yaml .json
_vg _gitignore`) get placeholder substitution: `{{PROJECT_NAME}}`, `{{PROJECT_DESCRIPTION}}`,
`{{VIBEGRAPH_VERSION}}`, `{{CREATED}}` (ISO date). `tools/cmd/*` files are copied verbatim and chmod 755.

Project `.gitignore` must include: `node_modules/`, `util/*.sock`, `util/instance.json`, `agents/tmp/*`
(but `!agents/tmp/README.md`), `agents/compiles/build/`, `agents/compiles/node_modules/`.

## 3. File formats

### 3.1 `.vg`

```yaml
# vibegraph project marker
vibegraph: 0.1.0
name: my-project
description: A reactive synth with a psychedelic visualizer
main: main
created: 2026-09-28T18:00:00.000Z
```

### 3.2 Graphs — `graphs/<name>.yml`

Graph name = path relative to `graphs/` without extension (`graphs/synth/voice.yml` → `synth/voice`).
`.yml` and `.yaml` are both read; new graphs are written as `.yml`.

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
        connection: out1.content
  - id: osc1
    type: audio/oscillator
    action: ""
    position: { x: 360, y: 120 }
    inputs:
      - name: frequency
        connection: slider1.value
    outputs:
      - name: signal
        connection:            # several wires → list
          - dac1.left
          - dac1.right
```

Node fields (see `GraphNode` in types.ts): `id`, `type`, `action` (user provided, may be empty), `inputs`,
`outputs` (arrays of `{name, connection}`; name may be empty), plus vibegraph extensions: `position`,
`label`, `graph` (subgraph target), `function/approach/deliverables/preconditions` (freeform only),
`size`. Unknown keys are preserved.

**Links**: `<nodeId>.<portName>` or `<nodeId>.#<index>` (0-based) when the peer port has no name.
Connections are stored on **both** ends (the user's schema); tools keep them symmetric. An output may have
many wires (fan-out) and an input may also have many wires (fan-in, e.g. several elements into
`output.content`). Self-loops/feedback are allowed.

### 3.3 Node types — `nodes/<name>.yaml`

The type name is inferred from the path (no `name` key). Core fields are free-form text (markdown OK):

```yaml
description: Sine/square/saw/triangle oscillator     # one-liner for the palette (optional)
category: Audio                                       # optional, defaults from folder
color: "#7e57c2"                                      # optional header color
function: |
  Generates a periodic audio-rate signal.
approach: |
  Web Audio API OscillatorNode; frequency/detune as AudioParams so they can be modulated…
deliverables: |
  An audio source exposing `signal` (an AudioNode) …
preconditions: |
  Audible only when connected (directly or indirectly) to an audio/dac …
inputs:                       # default ports for new instances (optional)
  - name: frequency
    description: Hz, default 440
outputs:
  - name: signal
```

Keys for the core four are matched case-insensitively on read (`Function:` works); written lowercase.

### 3.4 Special node types (exact names, shipped in `nodes/`)

| type | behaviour |
|---|---|
| `output` | The application. Inputs `content` (UI elements/visuals, fan-in, in order), `title`, `style`. Its action describes the whole app. Compiling a graph requires one. |
| `freeform` | User writes `function/approach/deliverables/preconditions` inline on the node instance. No default ports (user adds). |
| `graph-input` | One output port whose name becomes an input of the graph when used as a subgraph. Default port name `in`. |
| `graph-output` | One input port whose name becomes an output of the graph. Default port name `out`. |
| `subgraph` | Calls another graph: field `graph: <name>` (UI: dropdown). Ports mirror the target's interface (`graphInterface`). |
| `comment` | Sticky note; `action` is the text; no ports; ignored by the compiler. |

## 4. Standard node library (seeded into `nodes/`)

Every node type below ships as a YAML file with thoughtful `function/approach/deliverables/preconditions`
aimed at an AI compiler targeting a browser SPA, plus `description`, `category`, `color`, default ports.
UI-ish nodes expose an `element` output (the DOM element) that is wired into `output.content`
(or `ui/layout`/`ui/panel` `children`). “bang” = an event without payload.

| type | inputs | outputs |
|---|---|---|
| `ui/button` | label, enabled | element, clicked (bang), pressed (bool) |
| `ui/slider` | min, max, value | element, value |
| `ui/knob` | min, max, value | element, value |
| `ui/toggle` | value | element, value |
| `ui/number-box` | value | element, value |
| `ui/text-input` | placeholder, value | element, text, submitted |
| `ui/label` | text | element |
| `ui/dropdown` | options, value | element, value |
| `ui/color-picker` | value | element, color |
| `ui/xy-pad` | x, y | element, x, y |
| `ui/keyboard` | octave | element, note, velocity, gate |
| `ui/layout` | children, direction | element |
| `ui/panel` | children, title | element |
| `ui/list` | items | element, selected |
| `ui/chart` | data | element |
| `audio/dac` | left, right, volume | — |
| `audio/adc` | — | left, right |
| `audio/oscillator` | frequency, type, detune | signal |
| `audio/noise` | color | signal |
| `audio/gain` | signal, gain | signal |
| `audio/filter` | signal, cutoff, resonance, type | signal |
| `audio/envelope` | gate, attack, decay, sustain, release | envelope |
| `audio/delay` | signal, time, feedback, mix | signal |
| `audio/reverb` | signal, size, mix | signal |
| `audio/mixer` | a, b, c, d | signal |
| `audio/analyser` | signal | spectrum, waveform, level |
| `audio/sequencer` | clock, steps | note, gate |
| `media/audio` | source, play, loop, rate | signal, playing |
| `media/image` | source | image, element |
| `media/video` | source, play | video, element |
| `media/webcam` | enabled | video, element |
| `graphics/shader` | time, resolution, texture, params | texture, element |
| `graphics/canvas` | draw, background, width, height | element, pointer |
| `graphics/shape` | x, y, size, color | shape |
| `graphics/color` | r, g, b, a | color |
| `graphics/image-filter` | image, amount | image |
| `graphics/scene-3d` | objects, camera | element |
| `graphics/mesh` | geometry, material, position, rotation | object |
| `graphics/particles` | emit, rate, color | element |
| `data/file` | accept, url | element, content, name, type |
| `data/value` | — | value |
| `data/json` | input, path | value |
| `data/fetch` | url, trigger | response, error |
| `data/store` | value, key | value |
| `data/list` | list, item | list |
| `data/csv` | text | rows |
| `math/math` | a, b, c | result |
| `math/map-range` | value, in-min, in-max, out-min, out-max | value |
| `math/random` | trigger, min, max | value |
| `math/counter` | increment, reset | count |
| `math/lfo` | frequency, shape | value |
| `math/smooth` | value, amount | value |
| `math/compare` | a, b | result |
| `logic/gate` | value, open | value |
| `logic/switch` | index, a, b, c | value |
| `logic/trigger` | value | bang |
| `logic/if` | condition, value | then, else |
| `logic/state` | set, reset | value |
| `time/metro` | interval, on | tick |
| `time/clock` | running | time, delta, frame |
| `time/delay` | event, time | event |
| `time/tween` | target, duration, easing | value |
| `text/text` | a, b | text |
| `text/speech` | text, speak | speaking |
| `text/speech-recognition` | listen | text |
| `midi/midi-in` | device | note, velocity, cc, gate |
| `midi/midi-out` | note, velocity, cc | — |
| `input/mouse` | — | x, y, down |
| `input/keyboard` | — | key, down |

The six the user named explicitly map to: DAC → `audio/dac`, Shader → `graphics/shader`, Image →
`media/image`, Audio → `media/audio`, File → `data/file`, Math → `math/math`.

### 4.3 Seeded graphs

* `graphs/main.yml` — an `output` node (id `app`, action describing a placeholder app) + a `comment` with
  “Start here…”. Valid, compilable.
* `graphs/examples/hello-button.yml` — button + counter label → output (the tutorial's end state).
* `graphs/examples/synth.yml` — keyboard → oscillator → envelope/filter → gain → dac, slider for cutoff, UI → output.
* `graphs/examples/shader-art.yml` — clock + mouse → shader → output.
* `graphs/examples/image-filter.yml` — file → image → image-filter → output with a slider.
* `graphs/examples/audio-visualizer.yml` — media/audio → analyser → canvas → output; audio → dac.
* `graphs/examples/lib/voice.yml` (graph-inputs `frequency`, `gate`; graph-output `signal`) used by
  `graphs/examples/poly-synth.yml` via two `subgraph` nodes.

All seeded graphs must validate with **zero errors** (a test enforces it).

## 5. Server

### 5.1 CLI (`bin/vibegraph.js` → `src/server/cli.ts`)

```
vibegraph [path] [options]          init (if needed) + start the server for the project at path (default ".")
vibegraph init [path] [--name N] [--description D]    init only, no server
vibegraph list                      list running instances (from the registry)
vibegraph stop [path]               stop the instance for that project
vibegraph --version | --help
options: --port <n> (default 4747; auto-increments up to +20 when busy unless given explicitly; 0 = ephemeral)
         --host <h> (default 127.0.0.1)   --open / --no-open (default: open browser only when stdout is a TTY)
         --name, --description (used when initializing)   --ui-dir <dir> (serve a different UI build; tests)
env: VIBEGRAPH_HOME (default ~/.vibegraph), VIBEGRAPH_PORT, VIBEGRAPH_UI_DIR
```

On successful start it prints (the e2e tests parse the second line):

```
vibegraph 0.1.0 — project "<name>" at <root>
vibegraph: listening on http://127.0.0.1:4747/
vibegraph: agent socket <root>/util/vibegraph.sock
Start your agent:  cd <root> && claude   then say: "Read AGENTS.md and strictly follow it."
```

Exit codes: 0 normal shutdown, 1 usage/startup error, 3 already running for this project (prints
`vibegraph: already running for <root> at <url> (pid <pid>)`).

### 5.2 Instances — one per project, many per machine

* `util/instance.json`: `{pid, root, url, host, port, socket, version, startedAt}`.
* On start: if instance.json exists, its pid is alive and `GET /api/project` on its url answers with the
  same root → already running (exit 3). Otherwise stale: delete instance.json and the socket file.
* Socket: `<root>/util/vibegraph.sock`; if that absolute path is longer than 100 bytes, use
  `<os.tmpdir()>/vibegraph-<sha1(root)[0:12]>.sock`. If listening on the socket fails, continue TCP-only
  (`socket: null`).
* Registry: `$VIBEGRAPH_HOME/instances/<sha1(root)[0:16]>.json` (same content). `vibegraph list` prints
  live ones and prunes dead ones.
* Shutdown (SIGINT/SIGTERM/`POST /api/shutdown`): deliver `shutdown` events to blocked waiters, close
  HTTP servers, remove instance.json, socket, and registry entry. Must complete within 3 s.

### 5.3 Transport & security

The same Express app is served over TCP (browser, tests) **and** the unix socket (python client). A
WebSocket server is attached to the TCP server at `/ws`.

* Mutating requests (POST/PUT/DELETE) must have `Content-Type: application/json` → else 415.
* If an `Origin` header is present it must equal the server's own origin (`http://<host>:<port>` or
  `http://localhost:<port>` / `http://127.0.0.1:<port>`) → else 403. No CORS headers are ever sent.
* `Host` header (TCP only) must be `localhost`, `127.0.0.1`, `[::1]` or the configured host (with port) → else 403
  (DNS-rebinding guard).
* Request bodies limited to 10 MB. Unknown `/api/*` routes → 404 JSON.
* Requests carrying header `x-vibegraph-client: agent` mark agent activity (presence `lastSeen`).

### 5.4 HTTP API

All JSON. Names with slashes are passed as query params (`?name=synth/voice`). Invalid names → 400.
Missing files → 404. See `src/shared/api.ts` for request/response types.

| Method & path | Who | Semantics |
|---|---|---|
| `GET /api/project` | any | ProjectInfo |
| `GET /api/state` | UI | full ServerState |
| `GET /api/all` | UI | vg + every graph + node type (parsed + text + diagnostics) |
| `GET /api/graphs`, `GET /api/nodes` | any | lists (sorted by name) |
| `GET/PUT/DELETE /api/graph?name=` | any | read / write (no commit) / delete one graph |
| `GET/PUT/DELETE /api/node?name=` | any | same for node types |
| `POST /api/save` | UI | write graphs/nodes/vg given, delete listed, `git add -A`, commit. Default message `Save: <summary>` (e.g. `Save: graphs main, synth/voice; nodes ui/slider`). Nothing changed → `commit: null`. Broadcasts `saved`. |
| `GET /api/history?limit=` | UI | git log (default 50) |
| `GET /api/validate[?graph=]` | any | validator + yaml diagnostics from disk |
| `GET /api/resolved?name=[&compile=]` | agent | `resolveProjectGraph` from disk or from the compile's snapshot |
| `POST /api/compile` | UI | request a compile (§5.6) |
| `GET /api/compiles` | any | newest first |
| `POST /api/compile/cancel` | UI | mark cancelled + queue `cancel` event (if it was queued/running) |
| `POST /api/compile/start` / `progress` / `done` | agent | compile lifecycle (§5.6) |
| `POST /api/agent/hello` | agent | presence connected (+name), returns project + instructions |
| `POST /api/agent/wait` | agent | long-poll next event (§6.2) |
| `GET /api/agent/events` | any | peek queue |
| `POST /api/agent/message` | UI | queue a `message` event; also appended to log with source `user` |
| `POST /api/agent/notify` | agent | toast + notification history |
| `POST /api/agent/status`, `DELETE /api/agent/status/:key` | agent | upsert / remove status |
| `POST /api/agent/log` | agent | append to the agent log |
| `GET/POST/DELETE /api/diagnostics`, `DELETE /api/diagnostics/:id` | agent/UI | errors window entries reported by the agent |
| `POST /api/dialogs`, `GET /api/dialogs/:id?wait=`, `DELETE /api/dialogs/:id` | agent | dialogs (§6.3) |
| `POST /api/dialogs/:id/answer` | UI | answer (action must be one of the dialog's actions → else 400; not open → 409) |
| `POST /api/shutdown` | CLI | graceful stop |
| `GET /preview/<id>/…` | browser | static files of `agents/compiles/build/<id>/` (`latest` too); `index.html` fallback for directories; 404 page when missing |
| `GET /` and other non-API paths | browser | the UI (`dist/ui`, SPA fallback to index.html). If no UI build is found, a small HTML page saying “UI not built — run npm run build”. |

Every state change (statuses, diagnostics, dialogs, compiles, presence, notifications, log, queue size,
head) broadcasts `{type:'state', state}` over `/ws` (coalesced: at most one broadcast per 50 ms).
New notifications additionally broadcast `{type:'notification'}`; compile record changes broadcast
`{type:'compile'}`; a new client receives `{type:'state'}` immediately on connect.

### 5.5 Files, watching, saving

* The server owns reads/writes of `graphs/`, `nodes/`, `.vg`; writes are atomic (write temp + rename).
* chokidar watches `graphs/`, `nodes/`, `.vg` (ignore dotfiles other than `.vg`, ignore temp files) and
  broadcasts `{type:'files', changes}` (debounced 100 ms). **Echo suppression**: changes caused by the
  server's own writes (same content hash as last written within 2 s) are not broadcast.
* Save = write + delete + `git add -A` + `git commit -m <message>` (with `-c user.name=vibegraph
  -c user.email=vibegraph@localhost` only when no identity is configured). Git missing → startup error
  with a clear message.

### 5.6 Compile pipeline (server side)

`POST /api/compile {graph?}`:
1. graph defaults to `.vg` main; unknown graph → 400.
2. `id` = local time `YYYYMMDD-HHMMSS` (+`-2`, `-3`… if the folder exists).
3. Snapshot: copy `.vg`, `graphs/`, `nodes/` into `agents/compiles/<id>/input/` (the compile input, same
   timestamp as the other folders).
4. Record `agents/compiles/<id>/compile.json` (CompileRecord, state `queued`, `commit` = HEAD sha).
5. Validate the snapshot; queue a `compile` event (CompileEvent) with `paths`, diagnostics, `previous`
   (latest succeeded compile id) and `previewUrl` (`/preview/<id>/`), and explicit `instructions` (§6.2).
6. Status `compile` = busy “Waiting for agent…” until started.

Agent lifecycle: `compile/start` → `running` (+ `startedAt`), status `compile` busy “Compiling <graph>…”;
`compile/progress` → progress text/value (status mirrors it); `compile/done {status}`:
* `succeeded` requires `agents/compiles/build/<id>/index.html` (else 400 with a hint). The server replaces
  `agents/compiles/build/latest/` with a copy of `build/<id>/`, sets `previewUrl`, notification
  “Build <id> ready” (success), removes the `compile` status.
* `failed` → state failed, error notification with the summary.
* Done on a `cancelled` compile → 200, state stays cancelled.
Records persist in `compile.json`; the list is reloaded from disk at startup (stale queued/running ones
from a previous run are marked `failed` with summary “interrupted (server restarted)”).

## 6. Agent protocol & python client

### 6.1 Client — `tools/cmd/vibegraph-client` (python3 ≥ 3.8, stdlib only)

Finds the project root: `--root` flag, `VIBEGRAPH_ROOT` env, the script's own location (`tools/cmd/../..`
containing `.vg`), then walking up from cwd. Reads `util/instance.json`; connects over the unix socket
when available, else TCP. Sends `x-vibegraph-client: agent` and JSON bodies. Prints **pretty JSON** to
stdout. Errors: JSON `{"error", "hint"}` on stderr.

Exit codes: 0 ok · 1 usage error · 2 request failed (4xx/5xx, message printed) · 3 vibegraph not running
(hint: “Ask the user to start vibegraph: vibegraph <root>”).

| command | endpoint | notes |
|---|---|---|
| `hello [--name N]` | POST /api/agent/hello | prints project + instructions |
| `wait [--timeout S]` | POST /api/agent/wait | default 540 s; socket timeout = S+30; prints the event |
| `ask QUESTION [--title T] [--choice C]… [--input/--no-input] [--timeout S]` | POST /api/dialogs (wait=S, default 540) | no choices → text input + "Submit"; choices → buttons (+input if `--input`). Prints `{"status":"answered","action","text"}` or `{"status":"pending","dialogId"}` (answer then arrives via `wait` as an `answer` event) |
| `dialog --title T (--markdown M \| --file F) [--action A]… [--input] [--no-wait] [--timeout S]` | POST /api/dialogs | default action "OK"; `--no-wait` returns immediately with the dialog id |
| `dialog-wait ID [--timeout S]` | GET /api/dialogs/:id?wait= | |
| `dialog-cancel ID` | DELETE /api/dialogs/:id | |
| `notify MESSAGE [--level info\|success\|warning\|error] [--title T]` | POST /api/agent/notify | |
| `status KEY TEXT [--state idle\|busy\|done\|error] [--progress P]` · `status KEY --clear` | POST/DELETE /api/agent/status | |
| `error MESSAGE [--severity error\|warning\|info] [--code C] [--graph G] [--node N] [--port P] [--side input\|output] [--node-type T] [--file F] [--line L] [--compile ID]` | POST /api/diagnostics | |
| `errors list` · `errors clear [--compile ID]` | GET/DELETE /api/diagnostics | |
| `log TEXT [--level debug\|info\|warning\|error]` | POST /api/agent/log | |
| `compile start ID` · `compile progress ID TEXT [--progress P]` · `compile done ID [--failed] [--summary S]` · `compile list` | /api/compile/* | |
| `info` / `project` | GET /api/project | |
| `graphs` · `nodes` | GET /api/graphs, /api/nodes | |
| `graph NAME [--resolved] [--compile ID]` | GET /api/graph or /api/resolved | |
| `node NAME` | GET /api/node | |
| `validate [--graph G]` | GET /api/validate | |
| `events` | GET /api/agent/events | |
| `ping` | GET /api/project | prints `{"ok":true,"url"}` |

### 6.2 Events delivered by `wait`

`wait` blocks until an event is queued, then returns (and removes) the oldest one. Events are delivered
exactly once to a live waiter: if the waiting HTTP connection closes before delivery (e.g. the agent's
shell killed the client), the waiter is dropped and the event stays queued. Multiple concurrent waiters
are served FIFO. On timeout → `{type:'timeout'}`. On shutdown → `{type:'shutdown'}`.

`save` is **not** an agent event: saving is handled by the server (git commit) without the agent.

| type | produced by | instructions (gist) |
|---|---|---|
| `compile` | UI Compile | run `compile start`, follow `process/compile.md` with the given paths, report problems with `error --compile`, finish with `compile done`, then `wait` again |
| `message` | UI Agent panel | the user's instruction (with optional graph/node context): do it (editing graphs/nodes YAML is allowed when asked — the UI reloads), reply with `notify`/`dialog`, then `wait` again |
| `answer` | user answered a dialog after the agent's blocking call timed out | continue the task that needed the answer, then `wait` again |
| `cancel` | UI cancel | stop working on that compile immediately (already marked cancelled), then `wait` again |
| `timeout` | nothing happened | call `wait` again immediately |
| `shutdown` | server stopping | stop the loop; tell the user in the terminal that vibegraph stopped |

Every event's `instructions` is complete, imperative prose naming the exact commands and paths.

### 6.3 Dialogs

`POST /api/dialogs {title, markdown, actions?, input?, wait?}` creates an open dialog (source agent) and
broadcasts. With `wait > 0` the request blocks until answered/cancelled or timeout and returns the dialog.
When the user answers: if any request is blocked on that dialog (POST wait or GET ?wait) it receives it;
otherwise an `answer` event is queued. Dialogs stay open until answered or cancelled.

### 6.4 Presence

`connected` = an agent request within the last 90 s **or** a wait in progress. `waiting` = at least one
wait in progress. Presence is re-evaluated every 10 s and on every agent request; changes broadcast.

### 6.5 MCP transport (planned — milestone M3, after the web UI)

The agent protocol will also be exposed over the Model Context Protocol, as a second adapter over the same
AgentBridge (the HTTP API and the python CLI client remain and stay the reference):

* **Transport**: a stdio MCP server shim `tools/cmd/vibegraph-mcp` (seeded into projects) that forwards to the
  running instance over `util/vibegraph.sock` (TCP fallback via `util/instance.json`), registered through a
  project-level `.mcp.json` so Claude Code discovers it automatically in the project folder.
* **Tools** (typed schemas, 1:1 with §6.1): `wait_for_event`, `hello`, `ask_user`, `show_dialog`, `notify`,
  `set_status`, `clear_status`, `report_error`, `clear_errors`, `log`, `compile_start`, `compile_progress`,
  `compile_done`, `list_graphs`, `list_nodes`, `get_graph` (optionally resolved / from a compile snapshot),
  `get_node`, `validate`, `list_events`.
* **Resources**: `vibegraph://project`, `vibegraph://graph/<name>`, `vibegraph://node/<name>`,
  `vibegraph://compile/<id>` with subscriptions (updates on file changes / compile record changes).
* **Prompts**: `compile` and `review` (thin wrappers pointing at process/compile.md and process/review.md).
* The agent still loops on the blocking `wait_for_event` tool (MCP servers cannot start agent turns);
  it returns a `timeout` event before typical client tool timeouts and sends progress notifications while blocked.
  Dialogs stay in the vibegraph UI (not MCP elicitation) because the artist watches the UI, not the terminal.

## 7. Web UI

React 19 + MUI 9 + dockview-react + @xyflow/react + zustand, dark VS-Code-like theme (light theme toggle).
Built by Vite from `src/ui` into `dist/ui`.

### 7.1 Layout

```
┌ MenuBar: logo · project name · File Edit View Run Help ·······  [Save●] [▶ Compile ⟳] [agent chip] [🔔] ┐
├ dockview workbench ───────────────────────────────────────────────────────────────────────────────────┤
│ left group: Explorer | Library │ center: editor tabs (graphs, node types, docs, welcome) │ right: Inspector │
│                                │                                                         │ ───────────────  │
│                                │                                                         │ Preview          │
│ bottom group: Problems | Agent | Compiles | History                                                      │
├ StatusBar: ● agent waiting · ⟳ Compiling main… ▓▓▓░ · ⚠ 2 ⛔ 1 · git a1b2c3d · http://…/preview/latest/ ┤
```

Panels are dockview panels (movable, tab-able, floating); layout persists in localStorage
(`vibegraph.layout.v1`); View → Reset layout. Panel ids: `explorer`, `library`, `inspector`, `preview`,
`problems`, `agent`, `compiles`, `history`, `welcome`; editors: `graph:<name>`, `node:<name>`,
`docs:<page>`. Each panel root element has `data-tour="<panel id>"`; also `data-tour="compile-button"`,
`"save-button"`, `"statusbar"`, `"menubar"`.

A thin busy indicator (MUI LinearProgress) at the top of the status bar + a spinner in the Compile button
show while any status is `busy` or a compile is queued/running. They never block interaction.

### 7.2 UI store (zustand) — contract

`src/ui/state/store.ts` exports `useStore` (zustand) with at least:

```ts
interface DocState<T> { name: string; doc: T; base: T; dirty: boolean; diagnostics: Diagnostic[]; conflict: boolean }
interface GraphState extends DocState<GraphDoc> { past: GraphDoc[]; future: GraphDoc[] }
interface Selection { graph: string | null; nodes: string[]; edges: string[] }
interface Store {
  ready: boolean; loadError: string | null;
  wsConnected: boolean;
  server: ServerState | null;
  vg: VgFile | null; vgDirty: boolean;
  graphs: Record<string, GraphState>;
  nodeTypes: Record<string, DocState<NodeTypeDef>>;
  pendingDeletes: { graphs: string[]; nodes: string[] };
  selection: Selection;
  activeGraph: string | null;             // graph of the focused graph editor
  validation: Diagnostic[];               // validateProject(current in-memory docs), recomputed on change (debounced ≤150 ms)
  history: CommitInfo[];
  // lifecycle
  init(): Promise<void>;                  // GET /api/all + /api/history, connect WS
  // graphs
  updateGraph(name: string, fn: (g: GraphDoc) => GraphDoc, opts?: { history?: boolean; coalesce?: string }): void; // history default true; same coalesce key within 500 ms merges into one undo step
  undo(name: string): void; redo(name: string): void;
  createGraph(name: string, doc?: GraphDoc): boolean;     // false if exists/invalid
  deleteGraph(name: string): void;                       // pending until save
  renameGraph(from: string, to: string): boolean;        // rewrites subgraph refs in all graphs
  // node types
  updateNodeType(name: string, fn: (d: NodeTypeDef) => NodeTypeDef): void;
  createNodeType(name: string, def?: NodeTypeDef): boolean;
  deleteNodeType(name: string): void;
  renameNodeType(from: string, to: string): boolean;     // rewrites `type` refs in all graphs
  setVg(patch: Partial<VgFile>): void;
  // persistence & agent
  isDirty(): boolean;
  save(message?: string): Promise<SaveResponse>;         // POST /api/save with all dirty docs, deletes, vg
  compile(graph?: string): Promise<CompileRecord>;       // saves first when dirty
  cancelCompile(id: string): Promise<void>;
  sendAgentMessage(text: string, context?: AgentMessageRequest['context']): Promise<void>;
  answerDialog(id: string, action: string, text?: string): Promise<void>;
  dismissDiagnostic(id: string): Promise<void>;
  clearAgentDiagnostics(): Promise<void>;
  reloadFromDisk(kind: 'graph' | 'node', name: string): Promise<void>;
  // selection / navigation
  setSelection(sel: Partial<Selection>): void;
  setActiveGraph(name: string | null): void;
}
```

Plus `src/ui/state/workbench.ts` exporting `workbench` with `openGraph(name)`, `openNodeType(name)`,
`openDocs(page?)`, `showPanel(id)`, `revealNode(graph, nodeId)` (opens graph, selects + centers node),
`resetLayout()`; and `src/ui/state/ui.ts` for local UI dialogs: `showDialog({title, markdown, actions,
input}) → Promise<{action, text?}>`, `notify(message, level)`.

External file changes (`files` WS message): docs that are not dirty are reloaded silently; dirty docs get
`conflict: true` and a warning toast (“graph X changed on disk — Reload / Keep mine”).

### 7.3 Graph editor (`graph:<name>` tabs)

Canvas: @xyflow/react, controlled from the store (node components read their GraphNode from the store).
Handles: `in:<index>` (left) / `out:<index>` (right) with port names; unnamed ports show `·`.

Node look: colored header (type color/category) with label‖id and type; body shows the action (first
lines; placeholder “Describe what this node should do…” when empty; double-click → inline edit);
diagnostics badge (error/warning count, tooltip). Special looks: `output` (gold, “App”), `subgraph`
(shows target graph + open button; double-click opens it), `comment` (sticky note, resizable, no ports),
`graph-input/output` (pill shaped). Selected = highlighted border.

Mouse:
* Left-drag node → move (one undo step per drag). Left-drag on empty canvas → box select (Shift adds).
* **Middle-drag or right-drag on canvas → pan.** Wheel → zoom.
* Right-click without moving → context menu (canvas: Add node…, Paste, Select all, Fit view; node: Open
  subgraph/definition, Rename, Duplicate, Delete, Disconnect all, Extract to subgraph, Ask agent about
  this node; wire: Delete; port: Disconnect, Rename, Remove).
* Drag from a port to a compatible port → new wire (output↔input either direction). Drop on empty canvas
  → Quick-add popup; the new node is auto-wired to its first compatible port.
* Drag a wire's end → re-assign that wire; drop on empty canvas → delete the wire.
* **Shift+left-drag or right-drag starting on a port → pick up ALL wires of that port** (ghost wires
  follow the pointer) and drop on another port of the same side (input→input, output→output, any node)
  → `moveConnections`. Drop elsewhere / Esc → cancel.
* Double-click empty canvas → Quick-add at pointer. Drag a type from the Library → create at drop point.

Keyboard (canvas focused): Delete/Backspace delete · Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y undo/redo ·
Ctrl+C/X/V copy/cut/paste (clipboard also written as YAML text) · Ctrl+D duplicate · Ctrl+A select all ·
Space or Tab → Quick-add · F2 rename node id · Ctrl+G extract selection to subgraph · F / Ctrl+0 fit view ·
arrows nudge 10 px (Shift 50 px) · Enter focus action in Inspector · Esc clear selection/cancel.

Quick-add: popup with search (fuzzy over name, description, category) — Enter inserts, arrows navigate.

Toolbar (top of editor): graph name + dirty dot, Undo/Redo, Fit, Add node, Source (YAML view/edit via
CodeMirror, applied on blur/Ctrl+Enter with parse diagnostics), “Compile this graph” (enabled when it
contains an `output` node).

### 7.4 Inspector

Selected node: id (rename, validated), type (click → open type definition), label, **action** (big
multiline field, the main thing artists write), ports editor for inputs & outputs (rename inline,
add, remove, reorder, show wires; unnamed allowed), freeform fields (function/approach/deliverables/
preconditions), subgraph target dropdown (all graphs except itself + “New graph…”), graph-input/output
port name. Multiple selection: count + delete + “Extract to subgraph”. Nothing selected: graph
description, interface summary, node count, “Set as main graph”.

### 7.5 Other panels

* **Explorer**: trees for Graphs and Node types (folders from names). New / rename (F2) / delete /
  duplicate / new folder (create `folder/name`), set as main (★ marks main), dirty dots, open on
  double-click or Enter.
* **Library**: searchable palette grouped by category; drag (dataTransfer type
  `application/x-vibegraph-node-type` = type name) onto a graph; double-click → add to the active graph.
* **Problems** (errors window): union of UI validation + server diagnostics (agent/server). Columns:
  severity icon, message, location (graph › node › port / node type / file:line), source chip, compile id.
  Filters (errors/warnings/info, source), search, count badges. Click → navigate (revealNode / open type).
  Agent entries dismissible; “Clear agent problems”; “Ask agent to fix” (sends a message with the list).
* **Agent**: presence + how-to-connect card when no agent (`cd <root> && claude` then “Read AGENTS.md and
  strictly follow it.” with copy buttons); statuses with progress; timeline (log, user messages,
  notifications); message box (Enter send, Shift+Enter newline); pending events count.
* **Preview**: URL bar showing the full testing URL (`<url>preview/latest/`) with copy / open-in-new-tab /
  reload / build selector (latest or a specific compile); iframe with `allow="autoplay; microphone;
  camera; midi; fullscreen; clipboard-read; clipboard-write"`; auto-reload when a compile succeeds;
  empty state explaining how to compile.
* **Compiles**: records (id, graph, state chip, progress, duration, summary), actions: preview, cancel,
  copy folder path.
* **History**: git log (refresh after save).
* **Welcome** (initial editor tab): project name/description, quick actions (Open main graph, New graph,
  Start tutorial, Documentation, Examples), agent connection instructions.
* **Docs** (`docs:<page>`): renders the user documentation from `docs/user/*.md` (bundled via
  `import.meta.glob('…/docs/user/*.md', {query:'?raw'})`), with a page list; also a generated
  “Node reference” page from the loaded node types.

### 7.6 Dialogs & notifications

* Server dialogs (open ones in `server.dialogs`) are shown one at a time as MUI Dialogs: title, markdown
  body (react-markdown + remark-gfm), optional text field, action buttons (last action = primary,
  contained). A “Later” icon hides it into a status-bar badge (“1 question”) so it never blocks work.
* Local dialogs (`showDialog`) reuse the same component.
* Notifications → toasts (bottom-right, stacked, auto-hide 6 s except errors) + bell menu with history.

### 7.7 Commands & shortcuts (global)

Command registry (`src/ui/commands/registry.ts`): `registerCommand({id, title, category, keys?, run,
when?})`, `runCommand(id)`, `useCommands()`. Global keys: Ctrl+S save · Ctrl+Shift+S save with message ·
F5 or Ctrl+Enter compile · Ctrl+Shift+P / F1 command palette · Ctrl+P quick open (graphs/node types) ·
Ctrl+` agent panel · Ctrl+Shift+M problems · Ctrl+/ keyboard shortcuts overlay · Ctrl+N new graph.

### 7.8 Tutorial (interactive, dismissible)

`src/ui/tutorial/index.ts` exports `startTutorial()`, `stopTutorial()`, `TutorialOverlay`. Auto-offers
itself on first visit (localStorage `vibegraph.tutorial.v1` = `done|dismissed|<step>`); Help → Tutorial
restarts. Spotlight + popover anchored to `data-tour` targets; Back / Next / Skip; Esc dismisses.
Steps advance on predicates over the store:
1. Welcome (what vibegraph is). 2. Explorer. 3. Library → add a `ui/button` to the open graph (advances
when present). 4. Add a `ui/label`. 5. Wire button `clicked` → label `text`. 6. Select the label and write
its action (“Show how many times the button was clicked”) → advances when non-empty. 7. Wire label
`element` → output `content`. 8. Rewiring tip (Shift/right-drag moves all wires). 9. Save (Ctrl+S) →
advances on save. 10. Connect the agent (Agent panel) → Next or advances when connected. 11. Compile (F5)
→ advances when a compile is requested. 12. Status bar / Problems / Preview tour. 13. Done (docs &
shortcuts).

## 8. Compile process (agent side, `process/compile.md`)

Folder conventions per compile `<id>`:

```
agents/compiles/<id>/input/        snapshot (server) — READ ONLY
agents/compiles/<id>/compile.json  record (server) — do not edit
agents/compiles/<id>/plan.md       agent: interpretation, node→module mapping, assumptions, questions
agents/compiles/<id>/app/          agent: the Vite + TypeScript project (from process/templates/vite-app)
    index.html  vite.config.ts  tsconfig.json  package.json
    src/main.ts                    bootstraps the entry graph, mounts the Output node
    src/vg-runtime.ts              tiny typed dataflow runtime (copied from the template)
    src/graphs/<graph>.ts          wiring for each graph (subgraphs are factories)
    src/nodes/<graph>/<nodeId>.ts  ONE MODULE PER GRAPH NODE — the "node source code"
agents/compiles/<id>/build.log     build output
agents/compiles/build/<id>/        vite build output (index.html + assets) — `--base ./`
agents/compiles/build/latest/      copied by the server on `compile done`
agents/compiles/node_modules/      shared toolchain: vite + typescript (npm install once in agents/compiles/)
```

Steps: start → read snapshot (`graph NAME --resolved --compile ID`) → sanity review per
`process/review.md`, reporting contradictions/nonsense with `error --compile` (fatal ones: ask the user
or fail) → plan.md → incremental reuse (diff against `previous` input, copy unchanged node modules) →
generate app (one TypeScript module per node, strict mode) → type-check (`tsc --noEmit` from the shared
toolchain) → build with the shared toolchain → fix type/build errors → verify
`build/<id>/index.html` → `compile done` → update `agents/memory.md` → status idle → wait.

## 9. Testing

* TDD: write the failing test first, then the code. Every module has a sibling `*.test.ts(x)`.
* `npm test` — vitest, parallel by default (project `node`: shared/server/templates/client; project `ui`:
  jsdom). `npm run test:py` — python unittest for the client. `npm run test:e2e` — Playwright, fully
  parallel; each test gets its own temp project + server on an ephemeral port (`e2e/fixtures.ts`).
* Required integration coverage: CLI init → server start → UI loads → edit → save creates a git commit →
  compile queues an event → a scripted fake agent (python client) handles it and writes a build →
  preview serves it → UI shows success. Plus python client ↔ real server tests.

## 10. Platform support

Linux and macOS are first-class from M1. **Windows is planned for milestone M4 (after MCP).** Until then,
write code that does not *preclude* Windows. Specifically:

* always use `path.join` / `path.relative` and never hand-concatenate paths with `/`;
* keep entity names `/`-separated and normalize `\` when converting from file paths;
* parsers accept CRLF;
* don't rely on shebangs, chmod, or POSIX signals for correctness.

M4 design:

* **Transport**: the TCP listener is always on. Instead of the unix socket, the server listens on a named pipe
  `\\.\pipe\vibegraph-<sha1(root)[0:12]>` (recorded as `socket` in instance.json) for Node-based consumers.
  The python client uses TCP on Windows, because CPython's AF_UNIX support there is unreliable.
* **Launchers**: `tools/cmd/vibegraph-client.cmd` / `vibegraph-mcp.cmd` wrappers (`py -3`, falling back to
  `python`), plus `bin/vibegraph.cmd`. AGENTS.md documents invocation for both Git Bash (what Claude Code uses on
  Windows) and cmd/PowerShell.
* **Filesystem**: retry atomic renames on EPERM/EBUSY/EACCES (antivirus/indexers); chmod is a no-op; path
  traversal checks are case-insensitive on win32; the project template adds `.gitattributes`
  (`* text=auto eol=lf`).
* **Process**: handle Ctrl+C (SIGINT/SIGBREAK); `vibegraph stop` uses `POST /api/shutdown`; liveness via
  `process.kill(pid, 0)` plus an HTTP ping; the browser is opened with `cmd /c start "" <url>`.
* **Compile process**: commands in process/compile.md must work in Git Bash and must not need `tee`/`diff`
  (provide node one-liners or client helpers where needed).
* **Verification**: the vitest node suite, the python tests and a Playwright smoke test are run on real Windows
  through WSL interop (Windows Node/Git/Python), in a Windows-side checkout with its own `npm install`.
