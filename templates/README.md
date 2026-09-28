# templates/ — what `vibegraph init` seeds into every project

`templates/project/` is copied into a new project by `vibegraph init` (`src/server/init.ts`, spec §2).
Everything in it is read by one of three audiences, so treat it as product content, not scaffolding:

| audience | reads |
|---|---|
| the **compiler agent** (Claude Code) | `AGENTS.md`, `process/*.md`, `nodes/**` (via `graph --resolved`), `process/templates/vite-app/**`, `tools/doc/**` |
| the **artist** | `README.md`, `graphs/**` (in the editor), `agents/compiles/<id>/plan.md` and the generated `app/` |
| the **vibegraph server** | `_vg` (→ `.vg`), `graphs/`, `nodes/`, `_gitignore` |

The rest of this folder (`*.test.ts`, `tsconfig.json`, this README, `AGENTS.md`, `PROCESS.md`) is for
vibegraph developers and is **never** copied.

## Layout of `project/`

```
_vg                    → .vg          project marker (vibegraph, name, description, main, created)
_gitignore             → .gitignore   spec §2 list + OS noise
_claude/settings.json  → .claude/…    pre-approved Claude Code permissions for the compiler agent
CLAUDE.md                             "@AGENTS.md" + one line, so Claude Code loads the manual
AGENTS.md                             THE operating manual of the compiler agent (startup, loop, events…)
README.md                             for the artist: what the folder is, how to start vibegraph + agent
process/compile.md                    the compile procedure (spec §8), commands verified by a test
process/review.md                     how to sanity-check a graph; severities; exact `error` commands
process/node-authoring.md             creating/editing node types and graphs on request
process/templates/vite-app/           starting point of every generated app
  src/vg-runtime.js                   the dataflow runtime (zero dependencies), API in the README next to it
  src/main.js, style.css, index.html  bootstrap, default look (vg-* classes, --vg-* theme variables)
  src/graphs/examples/hello-button.js + src/nodes/examples/hello-button/*.js
                                      reference compile of graphs/examples/hello-button.yml
agents/                               the agent's workspace (memory.md template, notes/, tmp/, compiles/)
agents/compiles/package.json          the shared toolchain (vite); node_modules installed there once
graphs/main.yml + graphs/examples/**  seeded graphs (spec §4.3)
nodes/**                              69 library node types (spec §4) + 6 special types (spec §3.4)
util/README.md                        explains the server's runtime files
tools/**                              the python agent client — owned by the client area, not this one
```

## How init treats these files (spec §2)

* A path segment starting with `_` becomes a leading dot (`_vg` → `.vg`, `_claude/` → `.claude/`).
  The only such paths are `_vg`, `_gitignore` and `_claude/`.
* Placeholder substitution happens only in text files (`.md .yml .yaml .json _vg _gitignore`):
  `{{PROJECT_NAME}}`, `{{PROJECT_DESCRIPTION}}`, `{{VIBEGRAPH_VERSION}}`, `{{CREATED}}`. No other
  `{{…}}` may appear anywhere. `.js`, `.css` and `.html` files are copied verbatim, so they contain
  no placeholders; JSON files contain none either (a name with a quote would break them).
* `_vg` writes `name`/`description` as folded block scalars (`>-`), so raw substitution stays valid
  YAML for any single-line value (colons, `#`, quotes, `yes`, numbers, unicode, leading `@`/`` ` ``).
  Values with **newlines** would break it — init must strip them first.
* Existing files are never overwritten; `tools/cmd/*` is copied verbatim and made executable.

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
elements, bangs are events…) are the table in `process/compile.md` §6.

## vg-runtime.js in one paragraph

`createApp()` gives shared services (DOM mount/containers, one animation-frame loop, a state store,
namespaced storage, one AudioContext with user-activation unlocking, error banner). `createGraph()`
holds nodes created by synchronous factories `factory(ctx) → { inputs, start?, dispose? }`; wires
deliver synchronously with fan-in slots, values replay to late wires, events (bangs) do not; feedback
is deferred to microtasks and yields every 1000 hops; graph factories double as subgraph nodes via
`graphInput`/`graphOutput`/`subgraph`. Errors anywhere (factories, handlers, async rejections, frame
callbacks, DOM listeners) are reported with the node id and never stop the rest of the graph. The API
reference the agent reads is `project/process/templates/vite-app/README.md`.

## Validator findings allowed on the seed

`seed.test.ts` runs the real validator over the seeded project and compares the result with its
`ALLOWED` list, where every entry carries a written reason. Today there is one:

| finding | why it is allowed |
|---|---|
| `unconnected-output-node` on `main` / `app` | spec §4.3 seeds `main` as an App node plus a "Start here" comment; wiring the first element into `content` is the artist's first step (tutorial, spec §7.8 step 7). The App's action describes a placeholder page, so `main` still compiles. |

Prefer fixing content over adding an entry. When an entry becomes obsolete, the test fails until you
remove it (the list must match exactly).

## Tests

All tests live directly in `templates/` (never inside `project/`) and run in the vitest `node` project.

| file | covers |
|---|---|
| `templates.test.ts` | file tree, placeholders, `.vg` (also via the real `parseVgYaml`), `.gitignore` (real `git check-ignore`), settings, node types = the `SPEC_TYPES` mirror (ports, fields, palette), graphs (links symmetric, layout, examples), doc consistency guards (events, commands, compile/review/authoring rules) |
| `seed.test.ts` | the final integration check: seeds `project/` like `vibegraph init` into a temp path with spaces and unicode, loads it like the server (names from paths), then with the real `src/shared`: zero YAML diagnostics, `validateProject` = zero errors and only the `ALLOWED` findings, canonical `serialize(parse(x)) === x`, normalized links, `resolveProjectGraph` for every graph, poly-synth ports = `graphInterface(examples/lib/voice)`; plus the spec tables §3.4/§4/§4.3/§6.1/§6.2 parsed from `docs/spec.md` itself and every validator code covered by `process/review.md` |
| `runtime.test.ts` | `vg-runtime.js` in Node with stubbed browser APIs: delivery, replay, feedback, lifecycle, errors, subgraphs, services, audio unlocking, async mistakes |
| `runtime-dom.test.ts` | `vg-runtime.js` in jsdom: `h`/`svg`, mount/containers, start overlay and touch activation, error banner, dispose cleanup, the reference compile, `main.js` |
| `vite-app.test.ts` | the template builds with Vite (`--base ./`, relative URLs, emptyOutDir) |
| `compile-procedure.test.ts` | runs the shell commands of `process/compile.md` verbatim in a simulated project (copy, diff, reuse, build from the project root, failure markers, Vite error codes) |
| `docs-client.test.ts` | every literal `tools/cmd/vibegraph-client …` line in the markdown parses with the real python client (skips without python3) |

```bash
npx vitest run templates/                    # all of the above, in parallel (the slash keeps src/server/templates.test.ts out)
npx tsc --noEmit -p templates/tsconfig.json  # typecheck the tests (the root tsconfig does not include templates/)
```

See `AGENTS.md` (rules) and `PROCESS.md` (how to change things) in this folder.
