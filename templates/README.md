# templates/ — what `vibegraph init` seeds into every project

`templates/project/` is copied into a new project by `vibegraph init` (`src/server/init.ts` +
`src/server/templates.ts`, spec §2). Everything in it is read by one of three audiences, so treat it as
product content, not scaffolding:

| audience | reads |
|---|---|
| the **compiler agent** (Claude Code) | `AGENTS.md`, `process/*.md`, `nodes/**` (via `graph --resolved`), `process/templates/vite-app/**`, `tools/doc/**` (on demand) |
| the **artist** | `README.md`, `graphs/**` (in the editor), `agents/compiles/<id>/plan.md` and the generated `app/` |
| the **vibegraph server** | `_vg` (→ `.vg`), `graphs/`, `nodes/`, `_gitignore` |

The rest of this folder (`*.test.ts`, `tsconfig.json`, this README, `AGENTS.md`, `PROCESS.md`) is for
vibegraph developers and is **never** copied. Tests never go inside `project/` — everything there ends
up in users' projects.

## Layout of `project/`

```
_vg                    → .vg          project marker (vibegraph, name, description, main, created)
_gitignore             → .gitignore   spec §2 list + OS noise
_claude/settings.json  → .claude/…    pre-approved Claude Code permissions for the compiler agent
CLAUDE.md                             "@AGENTS.md" + one line, so Claude Code loads the manual
AGENTS.md                             THE operating manual of the compiler agent (startup, loop, events,
                                      compact client command table — loaded every session, keep it lean)
README.md                             for the artist: what the folder is, how to start vibegraph + agent
process/compile.md                    the compile procedure (spec §8): TypeScript app, type-check, build
process/review.md                     how to sanity-check a graph; severities; exact `error` commands
process/node-authoring.md             creating/editing node types and graphs on request
process/templates/vite-app/           starting point of every generated app (Vite + TypeScript, no JS)
  index.html, vite.config.ts          loads /src/main.ts; base './' (works under /preview/<id>/)
  tsconfig.json, package.json         strict type check of src/; toolchain = agents/compiles
  src/vg-runtime.ts                   the typed dataflow runtime (zero dependencies), API in the README next to it
  src/main.ts, src/vite-env.d.ts      bootstrap; Vite client types
  src/style.css                       default look (vg-* classes, --vg-* theme variables)
  src/graphs/examples/hello-button.ts + src/nodes/examples/hello-button/*.ts
                                      reference compile of graphs/examples/hello-button.yml
agents/                               the agent's workspace (memory.md template, notes/, tmp/, compiles/)
agents/compiles/package.json          the shared toolchain (vite + typescript); node_modules installed there once
graphs/main.yml + graphs/examples/**  seeded graphs (spec §4.3)
nodes/**                              69 library node types (spec §4) + 6 special types (spec §3.4)
util/README.md                        explains the server's runtime files
tools/cmd/vibegraph-client            the python agent client (stdlib only, tests in ../client/tests/)
tools/doc/vibegraph-client.md         its full reference (the agent opens it on demand)
tools/README.md                       the tools/doc/<name>.md ↔ tools/cmd/<name> convention
```

## How init treats these files (spec §2)

* **`_` → `.`**: a path segment starting with `_` becomes a leading dot (`_vg` → `.vg`,
  `_claude/` → `.claude/`). The only such paths are `_vg`, `_gitignore` and `_claude/`. Never name any
  other file or folder with a leading `_` (it would become a dotfile), and never put real dotfiles here.
* **Placeholders** are substituted only in text files (`.md .yml .yaml .json _vg _gitignore`):
  `{{PROJECT_NAME}}`, `{{PROJECT_DESCRIPTION}}`, `{{VIBEGRAPH_VERSION}}`, `{{CREATED}}`. No other
  `{{…}}` may appear anywhere. `.ts`, `.css` and `.html` files are copied verbatim, so they contain
  no placeholders; JSON files contain none either (a name with a quote would break them) — that includes
  the vite-app `package.json`/`tsconfig.json`.
* `_vg` writes `name`/`description` as folded block scalars (`>-`), so raw substitution stays valid
  YAML for any single-line value (colons, `#`, quotes, `yes`, numbers, unicode, leading `@`/`` ` ``).
  Values with **newlines** would break it — init must strip them first.
* Existing files are never overwritten; `tools/cmd/*` is copied verbatim and made executable (755).
  Dev noise (`node_modules/`, `__pycache__/`, `.DS_Store`) is skipped by the copier.

## The node library

Every type has `description`, `category`, `color`, `icon` (a Material icon name, snake_case), the four
core fields written for an AI compiler (Web APIs, what flows through each port, defaults, edge cases,
what "done" means) and default ports exactly as in the spec §4 table, each with a description.

| category | colour | | category | colour |
|---|---|---|---|---|
| UI | `#42a5f5` | | Logic | `#c0ca33` |
| Audio | `#7e57c2` | | Time | `#8d6e63` |
| Media | `#ec407a` | | Text | `#26c6da` |
| Graphics | `#ff7043` | | MIDI | `#ef5350` |
| Data | `#26a69a` | | Input | `#ab47bc` |
| Math | `#66bb6a` | | Core (special) | output `#f9a825`, subgraph `#5c6bc0`, comment `#fff176`, freeform `#90a4ae`, graph-input/-output `#78909c` |

The port data conventions every type follows (audio ports carry AudioNodes, element ports DOM
elements, bangs are events…) and the TypeScript type of each are the table in `process/compile.md` §6.

### Adding a node type

1. **Spec first**: add the row to the spec §4 table (`docs/spec.md`, through its owner) — `seed.test.ts`
   parses that table and fails until the template matches.
2. **Mirror it** in `SPEC_TYPES` in `templates.test.ts` (`'<category>/<name>': [[inputs], [outputs]]`,
   exactly the spec's ports) and run `npx vitest run templates/` — it fails (red).
3. **Write** `project/nodes/<category>/<name>.yaml`: keys in the order `description`, `category`,
   `color`, `icon`, `function`, `approach`, `deliverables`, `preconditions`, `inputs`, `outputs`; the
   `color` is the category's colour from the table above (a new category gets a new, clearly distinct
   colour — add it to this table and to the palette in `process/node-authoring.md`, a test compares
   all three). Mention every port by name in the core fields; name concrete Web APIs and data types
   (they become the TypeScript types of the generated module).
4. **Make it canonical** (byte-identical to `serializeNodeTypeYaml`) — the one-liner is in
   `AGENTS.md` here; `seed.test.ts` checks it.

## vg-runtime.ts in one paragraph

`createApp()` gives shared services (`AppServices`: DOM mount/containers, one animation-frame loop, a
state store, namespaced storage, one AudioContext with user-activation unlocking, error banner).
`createGraph()` holds nodes created by synchronous factories
`NodeFactory<In, Out> = (ctx: NodeContext<Out>) => NodeInstance<In> | Graph | void`; `Out`/`In` are the
node's port types, so `ctx.emit`/`ctx.bang` and the input handlers are type-checked. `ctx.listen` infers
the event type for every target — elements, `window`, `document` through their event maps, any other Web
API object (MIDIInput, WebSocket, MediaQueryList, audio nodes, speech, FileReader) through `EventFor<T, K>`,
which reads the target's `on<event>` property — so generated code needs no event casts. Wires deliver
synchronously with fan-in slots, values replay to late wires, events (bangs) do not; feedback is
deferred to microtasks and yields every 1000 hops; graph factories double as subgraph nodes via
`graphInput`/`graphOutput`/`subgraph`. Errors anywhere (factories, handlers, async rejections, frame
callbacks, DOM listeners) are reported with the node id and never stop the rest of the graph. No `any`
anywhere (a test checks); every export and every interface member has TSDoc (a test checks — they are the
editor hovers). The API reference the agent reads is
`project/process/templates/vite-app/README.md` (a test checks that every exported value and type is in it).

## The TypeScript toolchain

Generated apps are strict TypeScript, checked by `tsc` before Vite builds them (Vite only strips
types). The shared toolchain in `project/agents/compiles/package.json` pins `typescript@^7.0.2` — the
same major the repo uses, so the tests (which link the simulated `agents/compiles/node_modules` to this
repo's `node_modules`) run exactly what users install. Its `bin/tsc` is a small node launcher of the
native compiler, so the documented invocation is plain node everywhere:
`node agents/compiles/node_modules/typescript/bin/tsc --noEmit -p agents/compiles/<id>/app` (from the
project root; `node ../../node_modules/typescript/bin/tsc --noEmit -p .` from the app folder).
TypeScript 5.9 has the same `bin/tsc` path, should the pin ever have to go back. The app's
`tsconfig.json` uses `moduleResolution: Bundler`, `allowImportingTsExtensions` (imports keep `.ts`),
`verbatimModuleSyntax` (types need `import type`), `types: []` (no Node globals leak into browser code)
and includes `src/` only (`vite.config.ts` has no imports and is not type-checked).

## How the vite-app reference compile is tested

The template ships a complete compile of `graphs/examples/hello-button.yml` (`src/graphs/…` +
`src/nodes/…`). It is the example the agent imitates, and it is checked from four sides:

* `templates.test.ts` — it mirrors the graph: one `.ts` module per non-comment node with the header,
  `export default function node_<id>(ctx: NodeContext…): NodeInstance…`, `.ts` runtime imports, every
  YAML wire exactly once as `g.connect(…)`, `main.ts` imports it.
* `vite-app.test.ts` — the real thing: copies the template into a simulated `agents/compiles/<id>/app`
  (temp path with spaces and unicode, `agents/compiles/node_modules` → this repo's `node_modules`),
  runs the documented `tsc --noEmit -p .` (must print nothing) and the documented Vite build, checks the
  built `index.html` (relative `./assets/…` URLs only), then evaluates the bundle in jsdom: the button
  and label render, three clicks read "Clicked 3 times", the title and `window.__vg` are set, no errors.
  It also type-checks every example in the vite-app README (and checks they would run: wires only name
  nodes the example adds, every import is used), proves `tsc` rejects typical mistakes (wrong emit type,
  unknown port, bang on a non-bang port, async factory, unknown input handler) and that `ctx.listen`
  types the events of non-DOM targets (MIDI, WebSocket, media queries, audio, speech, files) without casts.
* `runtime-dom.test.ts` — the reference modules and `main.ts` in jsdom (clicks, theming via
  `--vg-*`, error banner for uncaught errors).
* `compile-procedure.test.ts` — the commands of `process/compile.md`, verbatim, on a generated compile
  with nested graph names, a subgraph and awkward ids (copy, reuse, type-check, build, failures, reading
  a failed build's error without the stack trace); a **seeded compile** (spec §5.6): the previous app is
  copied with the server's real `copySeed`, then Step 7's stale-module one-liner (fed by a stub client
  serving the resolved snapshot), the `VG_RUNTIME_VERSION` grep and the template refresh run as written,
  and the updated app type-checks and builds; the error codes and markers in the Step 10 tables
  (tsc codes, Vite's import/syntax/CSS markers, the typed-array message) are produced for real and
  compared with what tsc/Vite print; the §4.4 declaration of a Web API missing from the DOM types
  (speech recognition) type-checks verbatim.

If you change `graphs/examples/hello-button.yml`, update the reference compile in the same change.

## Validator findings allowed on the seed

`seed.test.ts` runs the real validator over the seeded project and compares the result with its
`ALLOWED` list, where every entry carries a written reason. Today there is one:

| finding | why it is allowed |
|---|---|
| `unconnected-output-node` on `main` / `app` | spec §4.3 seeds `main` as an App node plus a "Start here" comment; wiring the first element into `content` is the artist's first step (tutorial, spec §7.8 step 7). The App's action describes a placeholder page, so `main` still compiles. |

Prefer fixing content over adding an entry. When an entry becomes obsolete, the test fails until you
remove it (the list must match exactly).

`seed.test.ts` also has `PENDING_SPEC_FLAGS`: client flags the docs use before spec §6.1 lists them
(today `ping --wait`). Delete an entry once the spec table has the flag.

## Tests

All template tests live directly in `templates/` (never inside `project/`) and run in the vitest `node`
project. The python client has its own suite in `client/tests/` (see its README).

| file | covers |
|---|---|
| `templates.test.ts` | file tree (no JS left, no doc/help pointing at a `src/….js` file), placeholders, `.vg` (also via the real `parseVgYaml`), `.gitignore` (real `git check-ignore`, incl. `app/dist/` of `npm run build`), settings, node types = the `SPEC_TYPES` mirror (ports, fields, palette), graphs (links symmetric, examples; layout: no two nodes closer than 24 px at their rendered size — 320 px wide, 120 + 24 px per port row tall, so examples open clean), doc consistency guards (events, commands, AGENTS.md size and command table, compile/review/authoring rules, step order, custom ports — `"custom": true` — in AGENTS.md / compile.md / node-authoring.md), the vite-app files (`tsconfig.json`, scripts, reference compile) |
| `seed.test.ts` | the final integration check: seeds `project/` like `vibegraph init` into a temp path with spaces and unicode, loads it like the server (names from paths), then with the real `src/shared`: zero YAML diagnostics, `validateProject` = zero errors and only the `ALLOWED` findings, canonical `serialize(parse(x)) === x`, normalized links, `resolveProjectGraph` for every graph, poly-synth ports = `graphInterface(examples/lib/voice)`; plus the spec tables §3.4/§4/§4.3/§6.1/§6.2 parsed from `docs/spec.md` itself and every validator code covered by `process/review.md` |
| `runtime.test.ts` | `vg-runtime.ts` in Node with stubbed browser APIs: delivery, replay, feedback, lifecycle, errors, subgraphs, services, audio unlocking, async mistakes; every export and exported type documented in the README; TSDoc on every export and interface member; no `any` |
| `runtime-dom.test.ts` | `vg-runtime.ts` in jsdom: `h`/`svg`, mount/containers, start overlay and touch activation, error banner, dispose cleanup, the reference compile, `main.ts` |
| `vite-app.test.ts` | the template type-checks with its own `tsconfig.json` and builds with the documented commands; the built bundle runs in jsdom; README examples type-check and are consistent; tsc rejects typical mistakes; `ctx.listen` event types for non-DOM targets |
| `compile-procedure.test.ts` | runs the shell commands of `process/compile.md` verbatim in a simulated project (copy, diff, reuse, type-check and build from the project root, failure markers and the failure read-out, the tsc/Vite error tables, the §4.4 Web API declaration, the seeded Steps 6–7 on an app seeded by the real `copySeed`) |
| `docs-client.test.ts` | every literal `tools/cmd/vibegraph-client …` line in the markdown parses with the real python client (skips without python3); the client reference's `validate` example equals what the real validator reports; `ask` documents all three results; no `sleep` loops (use `ping --wait`); previews are described as their own origin (no doc, node type or runtime comment says they share the UI's origin; absolute preview URLs use the preview port `:4748`) |

```bash
npx vitest run templates/                    # all of the above, in parallel (the slash keeps src/server/templates.test.ts out)
npx tsc --noEmit -p templates/tsconfig.json  # typecheck the tests and the vite-app sources (repo options)
npm run typecheck                            # the root tsconfig AND templates/tsconfig.json (both must be clean)
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s client/tests -p 'test_*.py'   # the client in tools/cmd
```

See `AGENTS.md` (rules) and `PROCESS.md` (how to change things) in this folder.
