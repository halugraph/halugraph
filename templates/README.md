# templates/ — what `halugraph init` seeds into every project

`templates/project/` is copied into a new project by `halugraph init` (`src/server/init.ts` +
`src/server/templates.ts`, spec §2). Everything in it is read by one of three audiences, so treat it as
product content, not scaffolding:

| audience | reads |
|---|---|
| the **compiler agent** (Claude Code, Codex or *(OpenCode)* OpenCode) | `AGENTS.md`, `process/*.md`, `nodes/**` (via `graph --resolved`), `process/templates/vite-app/**`, `tools/doc/**` (on demand) |
| the **agent CLI** itself (Claude Code, Codex, OpenCode) | `_claude/settings.json`, `_codex/*`, *(M6)* `_mcp.json`, *(OpenCode)* `opencode.json` — and runs `tools/cmd/halugraph-mcp.mjs` from them |
| the **artist** | `README.md`, `graphs/**` (in the editor), `agents/compiles/<id>/plan.md` and the generated `app/` |
| the **halugraph server** | `_hlg` (→ `.hlg`), `graphs/`, `nodes/`, `_gitignore`, `_gitattributes` |

The rest of this folder (`*.test.ts`, `example-assets.ts`, `testPlatform.ts`, `mcpRelayHarness.ts`, `agentsMdBudget.ts`,
`opencodeRules.ts`, `opencodeFakeModel.ts`, *(manual split)* `claudeFakeApi.ts`, *(plugins)* `claudeTestEnv.ts`,
`claude-plugins-catalog.json`, `opencode-schema.json`, `tsconfig.json`, this README, `AGENTS.md`, `PROCESS.md`) is for halugraph developers and is **never** copied. Tests never go inside `project/` — everything there ends
up in users' projects.

## Layout of `project/`

```
_hlg                   → .hlg         project marker (halugraph, name, description, main, created)
_gitignore             → .gitignore   spec §2 list + OS noise
_gitattributes         → .gitattributes  LF everywhere (also on Windows with core.autocrlf), CRLF for *.cmd,
                                      assets/ and every binary type never converted (spec §10)
_claude/settings.json  → .claude/…    pre-approved Claude Code permissions for the compiler agent; (plugins) the
                                      plugins frontend-design and example-skills, the anthropic-agent-skills
                                      marketplace, deny rules for global / Python / browser installs, other
                                      agents' print modes and the example skills' own files (spec §2.1)
_claude/skills/hlg-*/SKILL.md         (plugins) halugraph's eight skills for the agent (Claude Code, OpenCode)
_codex/skills/hlg-*/SKILL.md          (plugins) the same eight, byte for byte, where Codex reads them
_codex/config.toml     → .codex/…     (M5) Codex settings: workspace-write sandbox, no network, on-request
_codex/rules/halugraph.rules          (M5) lets Codex run the client outside its sandbox (loopback); both load
                                      only once the user trusted the folder in Codex
_mcp.json              → .mcp.json    (M6) Claude Code's project MCP server: `node tools/cmd/halugraph-mcp.mjs`
                                      (approved, with auto-background off, by _claude/settings.json; Codex's
                                      twin is [mcp_servers.halugraph] in _codex/config.toml)
opencode.json                         (OpenCode) OpenCode's project config, seeded under its own name (not a
                                      dotfile): the MCP server (same command, timeout 600000 ms), "shell":
                                      "bash", permissions like _claude/settings.json + everyday extras, the
                                      explore / general / plan blocks (spec §6.5 literal, §11.10); (manual
                                      split) "instructions": OpenCode's notes, process/agent-opencode.md
CLAUDE.md                             "@AGENTS.md", (manual split) "@process/agent-claude-code.md" + one line,
                                      so Claude Code loads the manual and its notes
AGENTS.md                             THE operating manual of the compiler agent: THE LOOP and every rule it
                                      needs, the client's command names, an index of process/ (manual split,
                                      spec §2.3: its 13 headings are an API) — loaded every session, keep it lean
README.md                             for the artist: what the folder is, how to start halugraph + agent
process/compile.md                    the compile procedure (spec §8): TypeScript app, type-check, build
process/review.md                     how to sanity-check a graph; severities; exact `error` commands
process/graphs.md                     (graphs by default) what the agent draws unasked, how it splits, the map, the
                                      operations of `edit` with an example (a test applies it), read on demand
process/node-authoring.md             creating/editing node types on request; the YAML of a graph
process/client.md                     (manual split) every client command with its flags, and what you need →
                                      which command (the tables AGENTS.md §4 / §8 held), read on demand
process/agent-claude-code.md          (manual split) each agent's own notes, lead agent only, no loop rule
process/agent-opencode.md               (spec §2.3): Claude Code's through CLAUDE.md, OpenCode's through
process/agent-codex.md                  opencode.json "instructions", Codex's named by AGENTS.md §12
process/templates/vite-app/           starting point of every generated app (Vite + TypeScript, no JS)
  index.html, vite.config.ts          loads /src/main.ts; base './' (works under /preview/<id>/)
  tsconfig.json, package.json         strict type check of src/; toolchain = agents/compiles
  src/hlg-runtime.ts                  the typed dataflow runtime (zero dependencies), API in the README next to it
  src/main.ts, src/vite-env.d.ts      bootstrap; Vite client types
  src/style.css                       default look (hlg-* classes, --hlg-* theme variables)
  public/manifest.webmanifest, icon.svg  the installable app (name, colours, icons), copied into the build as they are
  src/graphs/examples/hello-button.ts + src/nodes/examples/hello-button/*.ts
                                      reference compile of graphs/examples/hello-button.yml
agents/                               the agent's workspace (memory.md template, notes/, tmp/, compiles/)
agents/compiles/package.json          the shared toolchain (vite + typescript); node_modules installed there once
graphs/main.yml + graphs/examples/**  seeded graphs (spec §4.3)
assets/                               the attachment files of graphs/examples/sketch-to-app.yml (M3): a
                                      layout sketch (*.sketch.png) and a chime (.wav), content-addressed,
                                      generated by ../example-assets.ts — never edit them by hand; plus
                                      README.md for the artist (not an asset: no <hash>- name)
nodes/**                              69 library node types (spec §4) + 6 special types (spec §3.4)
util/README.md                        explains the server's runtime files
tools/cmd/halugraph-client            the python agent client (stdlib only, tests in ../client/tests/); its first
                                      lines are its own sh launcher (finds python3 / python / py -3, skips the
                                      Microsoft Store stub, Git Bash path handling) — keep it LF
tools/cmd/halugraph-client.cmd        the same client for cmd.exe / PowerShell (CRLF; py -3, python, python3)
tools/doc/halugraph-client.md         its full reference (the agent opens it on demand)
tools/cmd/halugraph-mcp.mjs           (M6) the MCP relay: dependency-free Node ESM (Node >= 18) the agent CLI starts;
                                      pipes MCP's stdio framing to the server's GET /mcp upgrade (spec §6.5) — the
                                      one of the template's two JavaScript files (LF, a node shebang)
tools/doc/halugraph-mcp.md            (M6) its reference: tools, results, resources, wait limits, troubleshooting
tools/cmd/halugraph-picture.mjs       the App node's link-preview pictures (dependency-free Node ESM, Node >= 18, run
                                      as `node …`): serves a build on 127.0.0.1 port 0, `playwright screenshot` →
                                      public/og-image.png (1200 × 630) / apple-touch-icon.png (180 × 180) and the
                                      manifest's icon-192 / icon-512 / icon-maskable-512.png; exit codes
                                      0 / 2 usage / 3 no playwright / 4 nothing to picture / 5 failed / 6 timeout
tools/doc/halugraph-picture.md        its reference (synopsis, exit codes, never install anything for it)
tools/README.md                       the tools/doc/<name>.md ↔ tools/cmd/<name> convention
```

## How init treats these files (spec §2)

* **`_` → `.`**: a path segment starting with `_` becomes a leading dot (`_hlg` → `.hlg`,
  `_claude/` → `.claude/`, `_codex/` → `.codex/`, `_mcp.json` → `.mcp.json`). The only such paths are `_hlg`,
  `_gitignore`, `_gitattributes`, `_claude/`, `_codex/` and `_mcp.json`. Never name any
  other file or folder with a leading `_` (it would become a dotfile), and never put real dotfiles here.
  *(OpenCode)* `opencode.json` is no dotfile and keeps its name. Never seed a `.opencode/` folder: OpenCode
  installs a package into every `.opencode/` folder it finds (its plan mode's `.opencode/plans/` is
  git-ignored instead).
* **Placeholders** are substituted only in text files (`.md .yml .yaml .json _hlg _gitignore`):
  `{{PROJECT_NAME}}`, `{{PROJECT_DESCRIPTION}}`, `{{HALUGRAPH_VERSION}}`, `{{CREATED}}`. No other
  `{{…}}` may appear anywhere. `.ts`, `.css` and `.html` files are copied verbatim, so they contain
  no placeholders; JSON files contain none either (a name with a quote would break them) — that includes
  the vite-app `package.json`/`tsconfig.json`, `_mcp.json` and `opencode.json` (substituted like every `.json`, so
  they must never contain `{{`; `opencode.json` has no OpenCode `{env:…}` / `{file:…}` either).
* `_hlg` writes `name`/`description` as folded block scalars (`>-`), so raw substitution stays valid
  YAML for any single-line value (colons, `#`, quotes, `yes`, numbers, unicode, leading `@`/`` ` ``).
  Values with **newlines** would break it — init must strip them first.
* Existing files are never overwritten; `tools/cmd/*` is copied verbatim and made executable (755).
  Dev noise (`node_modules/`, `__pycache__/`, `.DS_Store`) is skipped by the copier.
* `_gitattributes` gets no placeholder substitution (not a text-template name) and needs none.
  `tools/cmd/halugraph-client.cmd` is the only CRLF file (cmd.exe needs it; the repo's own
  `.gitattributes` keeps it CRLF in every checkout); everything else is LF.

## MCP (M6, spec §6.5)

The agent can reach halugraph through MCP tools instead of the client. Four files make the agent CLIs
start the project's relay (and allow its tools), and one file is the relay:

| file | what it does | checked by |
|---|---|---|
| `_mcp.json` | Claude Code: server `halugraph` = `node tools/cmd/halugraph-mcp.mjs` — a relative path (neither CLI expands `${…}` for it; both start it in the folder the agent was started in), no `"timeout"` (a hard per-call cap in Claude Code) | `mcp-template.test.ts` (equal to spec §6.5's literal) |
| `_claude/settings.json` | `enabledMcpjsonServers: ["halugraph"]` (no MCP question once the folder is trusted), `env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = "0"` (Claude Code ≥ 2.1.286 would move a > 120 s `wait_for_event` to the background and deliver the event as "not user input"), the permission `mcp__halugraph` | `mcp-template.test.ts`, `templates.test.ts` (rule shapes) |
| `_codex/config.toml` | `[mcp_servers.halugraph]`: the same command, `startup_timeout_sec = 20`, `tool_timeout_sec = 600` (Codex cuts calls at 300 s by default; 0.160 and older send no cancel), `default_tools_approval_mode = "approve"`, `env = { HALUGRAPH_MCP_TOOL_TIMEOUT_SEC = "600" }` (Codex passes only whitelisted variables). Beside it `[features] omit_skill_descriptions = false`: Codex 0.180 otherwise lists skills without their descriptions (spec §11.7) | `mcp-template.test.ts` (a strict TOML reader; the real Codex with `HALUGRAPH_TEST_CODEX`), `codex.test.ts` |
| `opencode.json` | *(OpenCode)* `mcp.halugraph` = `{type: "local", command: ["node", "tools/cmd/halugraph-mcp.mjs"], timeout: 600000, environment: {HALUGRAPH_MCP_TOOL_TIMEOUT_SEC: "600"}}` (OpenCode cuts a call after `timeout` ms, restarted by each progress; it passes its whole environment plus `environment`), `"shell": "bash"`, `permission` (`"halugraph_*": "allow"`; bash = `"*": "ask"` + every command of `_claude/settings.json` + `OPENCODE_EXTRA_BASH` + *(OpenCode denies)* its `Bash` denies, last (OpenCode applies the last matching rule); edit = ask + Claude's allows and denies, the compile ids spelt as `????????-??????[-?[?]]` because OpenCode's `*` crosses `/`; webfetch / websearch ask), and `agent.explore` (reads only) / `agent.general` (no halugraph tool, no client command) / `agent.plan` (edits only its plan). Nothing for other MCP servers: their tools keep OpenCode's default (allowed; the owner's decision, the docs say so). OpenCode ignores keys it does not know, so a misspelt key fails silently: only the opt-in run proves the effective config | `opencode.test.ts` (= spec §6.5's literal, the vendored schema subset `opencode-schema.json`, the §11.10 verdicts with `opencodeRules.ts`; the real OpenCode with `HALUGRAPH_TEST_OPENCODE`), `mcp-template.test.ts` (the relay started from it) |
| `tools/cmd/halugraph-mcp.mjs` | the relay: finds its project from its own location, trusts `util/instance.json` like the client, upgrades `GET /mcp` on the agent socket / named pipe (else TCP to this machine), then copies lines both ways; answers the handshake itself while halugraph is down and replays it (private ids) once halugraph is back; -32000 for requests in flight on a drop; exits with its stdin / SIGINT / SIGTERM, and (watchdog, every 2 s) when the agent CLI that started it is gone although stdin never ended; never piles anything up (`LIMITS`: back-pressure both ways, capped lines and queue, a stalled stdout or > 64 MB unsent → exit, a stalled halugraph → dropped, 1 GiB of memory → exit) | `mcp-relay.test.ts` |

The relay is **frozen in every project it was seeded into** (init never overwrites a file), while the server
moves on: change its wire behaviour only compatibly, bump `RELAY_VERSION` (sent as `x-halugraph-relay`) when
the server must tell generations apart, and keep its constants equal to `src/shared/api.ts` (a test compares
them). Its `export`s exist for the tests (`globalThis.__halugraphMcpRelayLibrary` makes an import skip
`main()`); the agent CLI only ever runs it.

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

### Attachment hints (M3, spec §12)

Eight types carry an `attachments` hint (key after `outputs`: `accepts`, `role`, `hint`) — the
`ATTACHMENT_HINTS` table in `templates.test.ts` mirrors them exactly:

| type | accepts | role | hint |
|---|---|---|---|
| `media/audio` | `audio/mpeg`, `audio/wav`, `audio/ogg`, `audio/webm`, `audio/flac`, `audio/aac`, `audio/mp4` | embed | The sound to play |
| `media/image` | `image/*` | embed | The picture to show |
| `media/video` | `video/*` | embed | The video to play |
| `data/file` | `image/*`, `audio/*`, `audio/midi`, `video/*`, `font/*`, `model/*`, `*/*` | embed | A built-in file, used until the user picks one |
| `data/csv` | `text/csv`, `text/tab-separated-values` | embed | The table (CSV or TSV) to read |
| `data/json` | `application/json` | embed | The JSON data to read |
| `graphics/shader` | `image/*` | embed | Textures (sampler uniforms) |
| `output` | — | reference | App mock-ups, sketches and screenshots of the look you want |

A hint only sets the default role of a new attachment, the canvas drop target and the
`attachment-role-mismatch` warning (`nodeTypeForMime`: `media/*` before `data/*`, then the most
specific pattern, else a `comment`; a catch-all `*/*` never claims a drop). So the explicit lists must
not overlap in a way that steals a drop: `data/file` names no CSV, JSON, text, PDF, zip (Office
documents sniff as `application/zip`) or unknown binary (`application/octet-stream`), and `data/csv`
no `text/plain` (notes, `.glsl`, `.srt` sniff as that): those go to `data/csv`, `data/json` or a
reference `comment`, as spec §12 says ("anything else → a comment"). Fonts and 3D models go to
`data/file` (no other node ships them). `data/file` ends with `*/*`: it ships *any* file, so embedding
a text, PDF or zip there raises no warning. `media/audio` lists only what HTML audio plays in every
browser, as the server sniffs it (MP3, WAV, OGG/Opus, WebM, FLAC, AAC, MP4/M4A); MIDI (`audio/midi`, listed explicitly on `data/file`), AIFF and AMR/3GPP drop onto `data/file`,
never onto a player that would stay silent. `seed.test.ts` checks the resulting defaults, drop targets
and warnings with the real `src/shared`. Every embed type says in `approach` how the module uses an embed
(`ctx.attachment('<name>')`) and in `preconditions` that an embedded file can stand in for its
input; `output` says its reference attachments are the design brief.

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

## hlg-runtime.ts in one paragraph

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
callbacks, DOM listeners) are reported with the node id and never stop the rest of the graph.
*(2.1.0, M3)* `ctx.attachment(name)` returns the URL of one of the node's embedded files — the
`attachments` table (`NodeAttachment`: `name`, `url`, `mime`, `role: 'embed'`) the wiring file passes in
`g.add` meta, frozen into `ctx.attachments`; names match ignoring case, an unknown name throws a clear
error, malformed entries are reported (never thrown). *(2.2.0)* `createApp` holds the page zoom on phones while the
viewport tag says `user-scalable=no` (`lockPageZoom`). No `any`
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

## Windows (M4, spec §10)

The agent's commands must run **verbatim in Git Bash** (what Claude Code uses on Windows) with Windows
Node, and on Linux / macOS. What that takes, and what checks it:

* **The client**: `tools/cmd/halugraph-client` is a sh/python polyglot — `#!/bin/sh`, then `"""":` (a no-op
  for sh, a string for python) and a launcher that probes `$HALUGRAPH_PYTHON`, `python3`, `python`,
  `py -3` (the Store stub fails the probe) and re-runs the file with the winner. For a Windows python it
  converts `$0`, `--root`, `--file` and `$HALUGRAPH_ROOT` with `cygpath -w` and exports
  `MSYS_NO_PATHCONV=1` / `MSYS2_ARG_CONV_EXCL=*` (Git Bash would otherwise turn a message such as
  `"/preview/latest"` into `C:/Program Files/Git/preview/latest`). No python → exit 127 + JSON.
  `tools/cmd/halugraph-client.cmd` does the same for cmd.exe / PowerShell (`call` for the probes, so
  `.bat` shims return). Tests: `client/tests/test_launcher.py` (fake interpreters on every OS; Git Bash,
  cmd.exe and PowerShell on real Windows); `docs-client.test.ts` runs every documented client command line
  verbatim through the launcher in the agent's shell (Git Bash on Windows). Claude Code on Windows also has a
  PowerShell tool, where the procedures' POSIX commands break: AGENTS.md §11 and compile.md send the agent to
  the Bash tool, and `.claude/settings.json` pre-approves only the client there.
* **The procedures**: `process/*.md` use only what Git for Windows ships (`cp`, `mkdir -p`, `ls`, `grep`,
  `diff`, `tee`, `tail`, `cat`) plus `node` one-liners, relative `/`-separated paths, and never an
  argument that *starts* with `/` for a Windows program (Git Bash rewrites it — `testPlatform.test.ts`
  shows the trap). `compile-procedure.test.ts` and `vite-app.test.ts` run them through **Git Bash**
  found via `git --exec-path` (`testPlatform.ts`), never `bash` from the PATH (on Windows that is WSL).
* **Links and copies in tests**: the shared toolchain is linked with a junction on Windows
  (`linkDir`; `fs.rmSync` removes the junction, never its target), and directories are copied with
  `copyDir` — Node 22's `fs.cpSync(…, {recursive: true})` silently copies nothing into a destination with
  non-ASCII characters on Windows.
* **The toolchain** (`agents/compiles/package.json`: typescript ^7 with its native platform package
  `@typescript/typescript-win32-x64`, vite ^8) installs and builds on Windows — checked with a real
  `npm install` on Windows (M4); the tests link to the repo's own `node_modules`.
* **Line endings**: `_gitattributes` (tested with real `git check-attr` and an `autocrlf=true` round trip).

Run them on real Windows from WSL (spec §10, `scripts/win-test.mjs`):

```bash
node scripts/win-test.mjs --key tpl -- npx vitest run --project node templates/
node scripts/win-test.mjs --key tpl -- "set PYTHONDONTWRITEBYTECODE=1&& python -m unittest discover -s client/tests -p test_*.py"
```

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
  and label render, three clicks read "Clicked 3 times", the title and `window.__hlg` are set, no errors.
  It also type-checks every example in the vite-app README (and checks they would run: wires only name
  nodes the example adds, every import is used), proves `tsc` rejects typical mistakes (wrong emit type,
  unknown port, bang on a non-bang port, async factory, unknown input handler) and that `ctx.listen`
  types the events of non-DOM targets (MIDI, WebSocket, media queries, audio, speech, files) without casts.
* `runtime-dom.test.ts` — the reference modules and `main.ts` in jsdom (clicks, theming via
  `--hlg-*`, error banner for uncaught errors).
* `compile-procedure.test.ts` — the commands of `process/compile.md`, verbatim, on a generated compile
  with nested graph names, a subgraph and awkward ids (copy, reuse, type-check, build, failures, reading
  a failed build's error without the stack trace); a **seeded compile** (spec §5.6): the previous app is
  copied with the server's real `copySeed`, then Step 7's stale-module one-liner (fed by a stub client
  serving the resolved snapshot), the `HLG_RUNTIME_VERSION` grep and the template refresh run as written,
  and the updated app type-checks and builds; the error codes and markers in the Step 10 tables
  (tsc codes, Vite's import/syntax/CSS markers, the typed-array message) are produced for real and
  compared with what tsc/Vite print; the §4.4 declaration of a Web API missing from the DOM types
  (speech recognition) type-checks verbatim.

If you change `graphs/examples/hello-button.yml`, update the reference compile in the same change.

## The attachment example (`graphs/examples/sketch-to-app.yml`, M3)

Shows both attachment roles: the App carries a hand-drawn **reference** sketch
(`assets/<hash>-tap-the-bell.sketch.png`) and the `chime` media/audio node an **embedded** sound
(`assets/<hash>-chime.wav`), played by a button. The files are generated by `example-assets.ts`:

```bash
npx tsx templates/example-assets.ts    # rewrites project/assets/* and the file paths in the example graph
```

The generator is deterministic on any machine (Taylor-series sines, a fixed-seed PRNG and its own
fixed-Huffman DEFLATE instead of zlib), so the content-addressed names never drift;
`example-assets.test.ts` fails when the committed files differ from its output. The PNG is RGB with a
`halugraph-sketch` iTXt chunk in the sketch pad's format (`src/ui/attachments/sketch/model.ts`) — pen
strokes (the labels are handwritten with the pen), shapes and a filled ellipse — so **Edit sketch**
reopens it without a warning. To change the picture, edit `buildSketch()` and regenerate; look at the
result (`Read` the PNG) before committing. Artists meet the example in `docs/user/getting-started.md` (*Where to go next*) and
`docs/user/attachments.md`, and the example's App / chime / file names appear in their text
(`file-formats.md` quotes the App's attachment): keep them in step when you rename anything here.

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
| `templates.test.ts` | file tree (no JS left, no doc/help pointing at a `src/….js` file), placeholders, `.hlg` (also via the real `parseHlgYaml`), `.gitignore` (real `git check-ignore`, incl. `app/dist/` of `npm run build` and *(plugins)* Claude Code's personal files `.claude/settings.local.json` / `CLAUDE.local.md`), *(plugins)* the 16 skill files in the file tree, *(M4)* `.gitattributes` (real `git check-attr`; a commit + checkout with `core.autocrlf=true` gives back every byte: LF text, CRLF `.cmd`, untouched attachments), AGENTS.md §11 Windows, settings, node types = the `SPEC_TYPES` mirror (ports, fields, palette), graphs (links symmetric, examples; layout: no two nodes closer than 24 px at their rendered size — 320 px wide, 120 + 24 px per port row tall, so examples open clean), doc consistency guards (events, commands, AGENTS.md size, *(manual split)* §8's command names and `process/client.md`'s commands and each flag in its own command's usage cell, compile/review/authoring rules, step order, custom ports — `"custom": true` — in compile.md / node-authoring.md, AGENTS.md §6 pointing there), the vite-app files (`tsconfig.json`, scripts, reference compile); *(M3)* the attachment hints (`ATTACHMENT_HINTS`, key order, texts), the example's attachments (both roles, key order), attachments in compile.md Step 2 (AGENTS.md §6 points there) / review.md / node-authoring.md / the client reference, `.claude/settings.json` keeps `assets/` read-only, binary files skipped by the placeholder checks |
| `seed.test.ts` | the final integration check: seeds `project/` like `halugraph init` into a temp path with spaces and unicode, loads it like the server (names from paths, `assets/` with size, sha256, MIME, PNG size and WAV duration), then with the real `src/shared`: zero YAML diagnostics, `validateProject` = zero errors and only the `ALLOWED` findings (so no `missing-attachment` / `unused-asset`), canonical `serialize(parse(x)) === x`, normalized links, `resolveProjectGraph` for every graph (the example's attachments with their file facts), poly-synth ports = `graphInterface(examples/lib/voice)`, the default roles and canvas drop targets of the seeded hints; plus the spec tables §3.4/§4/§4.3/§6.1/§6.2 parsed from `docs/spec.md` itself and every validator code covered by `process/review.md` |
| `halugraph-picture.test.ts` | the picture helper `tools/cmd/halugraph-picture.mjs`: the pure parts for both platforms on every OS (request paths → files and every way out refused, POSIX and Windows rules; PATH / PATHEXT lookup; the cmd.exe call of `playwright.cmd`; PNG decoding of every filter and pixel format against an independent encoder, seeded; blank detection; strict arguments); its static server in-process (127.0.0.1, port 0, MIME types, no listing, no traversal through dot segments, encoded slashes or links, keep-alive connections closed); the helper run as the agent runs it from a temp project with a fake `playwright` on the PATH (sh script / `.cmd`): the exact `playwright screenshot` command line, the picture moved into `public/` only when good, exit 2 / 3 / 4 / 5 / 6 with one JSON line on stderr, an existing picture untouched on failure, the time limit killing the fake and its child (OS process table), `agents/tmp/` left clean; the real thing when the repo's Playwright has its Chromium (`playwright install --dry-run chromium`; otherwise the titles say why): the vite-app template built with Vite and photographed (1200 × 630, the stylesheet's background and the accent button visible), the icons at every size and their list in the manifest, no process left (`ps` / `Win32_Process`) |
| `app-node.test.ts` | the App node's sharing instructions (`nodes/output.yaml`): the five inputs (`url`, `description` added; build-time, empty handlers in the reference compile), static tags in `index.html` (`property=` for Open Graph, `name=` for Twitter, `og:site_name`, `summary` without a picture), the pictures only through `node tools/cmd/halugraph-picture.mjs` after a good build and only when the page changed (no tool to install, probe or ask for; never install, never ask), the Read check (start overlay, error banner, blank → `remove`), an embed as it is, the address order — the `url` input, the action, `hosted.publishUrl` (a real optional field of `HostedInfo`, set where the user may publish, spec §13.13), else relative URLs — ending with `/`, a `contradiction` when input and action differ, one mode-appropriate info problem per project (remembered in `agents/memory.md`, `--port url --side input`), the no-flicker skeleton (template, and the vite-app README quoting its script and CSS rule for seeded apps), `compile.md` Step 7 (no picture before a build) and Step 11 (App picture, then build again; the canonical link exempt from the relative rule), spec §2 / §3.4, the client reference's hosted `info` example, the user doc; *(spec §13.13 App storage)* the app name `<project>/<graph>` in `compile.md` Step 7, the template's `main.ts`, the vite-app README and the spec; and that every command the App node, `compile.md` and the helper's reference give matches a `Bash(…)` rule of `_claude/settings.json` (no `playwright` / `http.server` rules) |
| `installable.test.ts` | the installable app and the page zoom: the starter's manifest (relative, no `id`), icon, iOS tags, viewport, safe areas and 16 px text fields; what `nodes/output.yaml` and the vite-app README tell the agent; docs/user, spec and changelog. The browser's verdict is in `e2e/installable-app.spec.ts` and `e2e/cloud/cloud-installable.spec.ts` |
| `runtime.test.ts` | `hlg-runtime.ts` in Node with stubbed browser APIs: delivery, replay, feedback, lifecycle, errors, subgraphs, services, audio unlocking, async mistakes, `ctx.attachment` / `ctx.attachments` (lookup, case, unicode, unknown names, malformed meta, subgraphs); every export and exported type documented in the README; TSDoc on every export and interface member; no `any` |
| `runtime-dom.test.ts` | `hlg-runtime.ts` in jsdom: `h`/`svg`, mount/containers, start overlay and touch activation, the page zoom lock, error banner, dispose cleanup, the reference compile, `main.ts`, attachment URLs resolved against the page |
| `vite-app.test.ts` | the template type-checks with its own `tsconfig.json` and builds with the documented commands; the built bundle runs in jsdom; README examples type-check and are consistent; tsc rejects typical mistakes; `ctx.listen` event types for non-DOM targets |
| `compile-procedure.test.ts` | runs the shell commands of `process/compile.md` verbatim in a simulated project (copy, diff, reuse, type-check and build from the project root, failure markers and the failure read-out, the tsc/Vite error tables, the §4.4 Web API declaration, the seeded Steps 6–7 on an app seeded by the real `copySeed` incl. the stale sweep of `public/assets/`); *(M3)* a compile of `examples/sketch-to-app` from a snapshot with its real attachment files: the embed is copied with the documented `mkdir`/`cp`, the app type-checks and builds, the build ships the sound under `assets/<nodeId>/` and never the sketch, and in jsdom `ctx.attachment` resolves under `/preview/<id>/` and the bell plays it |
| `example-assets.ts` / `example-assets.test.ts` | the generator of the example's attachment files; the test: committed files = generator output byte for byte, content-addressed names (`assetFileName`), the PNG decoded independently (zlib + unfilter) equals the rendering, the sketch pad's `readITxt` + `parseSketch` read it without warnings and `serializeSketch` reproduces it, the WAV header/size/level/pitch, seeded DEFLATE round trips, the regeneration command |
| `toolchain-install.test.ts` | *opt-in, needs the network* (`HALUGRAPH_TEST_NPM_INSTALL=1`): the documented `npm install --prefix agents/compiles` really installs vite + typescript with its native `@typescript/typescript-<platform>-<arch>` package, and the documented copy / tsc / Vite commands build the template app with it — run it on Windows through `scripts/win-test.mjs` when the toolchain pin changes |
| `testPlatform.ts` / `testPlatform.test.ts` | the cross-platform helpers of these tests (Git Bash via `git --exec-path`, `sh()` that passes the command verbatim, `findPython()` probing like the launchers, junction links, `copyDir`) and the Git Bash argument-conversion trap |
| `codex.test.ts` | *(M5)* the Codex side of the template: `.codex/config.toml` (workspace-write sandbox, no network, on-request approvals; the trust question and the network fallback only as comments), `.codex/rules/halugraph.rules` (only allow rules, each naming the client; every client command line of AGENTS.md, *(manual split)* `process/client.md`, Codex's notes and the client reference is allowed, nothing else — checked with a small prefix matcher, and with a current Codex through the real `codex execpolicy check` when `HALUGRAPH_TEST_CODEX=<path to codex>` is set or a current `codex` is on PATH, else that one test is skipped and says why), AGENTS.md §12 Codex, the per-agent wait table and the sandbox row of the client reference, the README's launcher / trust notes |
| `mcp-relay.test.ts` / `mcpRelayHarness.ts` | *(M6)* the MCP relay alone (spec §6.5 "Transport"): its helpers imported as a library (constants = `src/shared/api.ts`, version echo, `sameRoot` POSIX / Windows / through a link, local-address rules without DNS for foreign names, socket candidates per OS, the env header, seeded line splitting, response-id parsing vs a full parse, offline answers, a CPU budget), and the real relay process (spawned like the CLIs do, `spawnNodeWatched`) against `FakeHalugraph` — the server side of the upgrade on the agent socket / named pipe and TCP: documented headers, byte-exact piping (odd JSON, unicode, CR, 8 MiB lines, 200 parallel calls), offline start → replay with private ids + three `list_changed`, a crash → -32000 with the spec's message for unanswered calls only → automatic restore, trust (another project's instance.json, a remote url, a stale pid, no `.hlg`, the cwd ignored, letter case per OS), socket → TCP fallback, refusals, a hung server, exit on end of stdin / SIGINT / SIGTERM (Windows: Ctrl+C / Ctrl+Break) / a closed stdout with nothing left open, stdout = JSON-RPC only, and the official `@modelcontextprotocol/client` (also in `versionNegotiation: auto`) through the offline relay. Adversarial: an `instance.json` that is a FIFO, a link to `/dev/zero`, a folder or oversized (never read — answered at once, exits), junk / half lines from the server (never on stdout), a server dying mid-line (the next connection starts clean), a server that drops every connection (no reconnect storm; the backoff starts over after a session that lasted), calls before `initialize`. Self-defence (the relay is frozen into every project; `HALUGRAPH_MCP_TEST_LIMITS` lowers its `LIMITS` so each rule is tested in seconds): the agent CLI killed hard while its pipes stay open (`viaCli`: a stand-in CLI hands the relay a stdin this test holds) → the relay exits by itself and is gone from `ps` / `Win32_Process`; a client that never reads while halugraph floods (bytes the relay takes stay bounded; POSIX: exit after the stall time, Windows: the write waits, exit when the client goes); one huge unsent line (POSIX: exit at the cap); offline answers nobody reads; a halugraph that stops reading (stdin held, the connection dropped after the stall time with the reason, reconnect, stdin released) or gets one huge line (dropped at the cap); an endless line from halugraph (dropped at the line limit, then reconnect) and nothing after it from the dropped connection; a client line over the limit (-32600 for its id, first or last in the line); the queue while an attempt hangs (stdin held, then released); a burst of offline calls costing a few connection attempts; the memory ceiling; log lines nobody reads (POSIX); little CPU offline and against a halugraph that drops every connection; a stdin read error (POSIX). Pure: `relayLimits`, `parentGone` per platform, `lineSplitter`'s `maxBytes` (seeded: never holds more), `peekRequestId`, and a source guard against whole-file reads. `HALUGRAPH_TEST_RELAY_NODE=<node>` runs the relay on another Node (Node 18, the oldest supported) |
| `mcp-template.test.ts` | *(M6)* `_mcp.json`, the MCP keys of `_claude/settings.json` and `_codex/config.toml` (exact values, against spec §6.5), a project seeded by the real `materializeTemplate` (`.mcp.json`, the relay byte for byte and executable), the seeded relay started as each CLI starts it (Claude Code's settings `env`, Codex's whitelisted environment + `env` table → the server's env header), AGENTS.md §13, `tools/doc/halugraph-mcp.md` (one row per spec tool with the spec's arguments, resources, prompts, wait limits, the relay's error texts), `process/compile.md`'s MCP notes; the doc's dialog-wait, snapshot and `{error, hint, status}` statements (the last against the server's `errorResult`), the template's env reaching the server's 540 s cap (`waitCaps.ts`); *(manual split)* AGENTS.md §2's rule for a wait that comes back unfinished ("moved to the background"); opt-in with the real CLIs: `HALUGRAPH_TEST_CLAUDE=<claude>` (`claude mcp list` with a scratch HOME: Pending untrusted, Connected trusted; with a fake halugraph running, the relay Claude Code started reaches it — with `autoBackgroundMs: "0"` from ≥ 2.1.286; 2.1.76 passes no settings env there) and `HALUGRAPH_TEST_CODEX=<codex>` (`codex mcp get halugraph --json`; `codex debug prompt-input` starts the relay, which reaches the fake halugraph with `toolTimeoutSec: "600"`; scratch CODEX_HOME) |
| `docs-client.test.ts` | every literal `tools/cmd/halugraph-client …` line in the markdown parses with the real python client (a python found by `findPython()`; skips only without any python 3.8+); the client reference's `validate` example equals what the real validator reports; `ask` documents all three results; no `sleep` loops (use `ping --wait`); previews are described as their own origin (no doc, node type or runtime comment says they share the UI's origin; absolute preview URLs use the preview port `:4748`) |
| `opencode.test.ts` | *(OpenCode)* `opencode.json`: equal to spec §6.5's literal byte for byte (key order too); only keys of OpenCode 1.18.34's schema (`opencode-schema.json`, a vendored subset — a typo guard: OpenCode drops unknown keys silently); `mcp.halugraph` = `.mcp.json`'s command, `timeout` / 1000 = the reported limit, the server's cap 60 s inside it; bash = `_claude/settings.json`'s commands (`Bash(x *)` → `x *`, `PowerShell(p)` → `p` with `/`) + exactly `OPENCODE_EXTRA_BASH`, no `xargs` / `sed` / `env` / `curl` / `rm`, then *(OpenCode denies)* `_claude/settings.json`'s `Bash` denies (a `Bash(x)` beside a `Bash(x *)` dropped), after every allow — the 35 measured spellings denied for build, plan and general, the measured order (the same denies before the allows lose to every allow that matches), no command of `process/`, AGENTS.md, `tools/doc/` or the node types denied or changed; edit = ask first, allows, then denies; the explore / general / plan blocks; spec §11.10's verdict table computed from the file's rules (POSIX and Windows matching), seeded compile ids (`isCompileId`), the 3-digit-suffix gap and the `?`-matches-`/` false positive recorded; AGENTS.md §1 / §7 / §11 / §13, README, `tools/README.md`, the MCP reference and compile.md's subagent line; a seeded project has it and no `.opencode/`. *Opt-in* `HALUGRAPH_TEST_OPENCODE=<opencode>` (allowlisted environment, scratch home + XDG folders, a fake model through `OPENCODE_CONFIG_CONTENT` — never a real model): `--version` ∈ `OPENCODE_CHECKED_VERSIONS`, `debug config` (the effective values), `debug agent build|plan|explore|general` = §11.10's whole table and under each global config of its merge table, `mcp list` with and without halugraph, and an `opencode run` loop with `opencodeFakeModel.ts` against a real in-process halugraph (tool names, AGENTS.md, *(manual split)* OpenCode's notes and `<mcp_instructions>` in the request, hello as "OpenCode" via MCP with the 540 s cap, three identical waits without `doom_loop`, messages delivered once, the client / `uname -s` / `pwd` run, `curl` refused, edits allowed / asked / denied, a `general` subagent without halugraph's tools whose client `wait` is denied, `/halugraph:compile` fetched with `$1`), *(OpenCode denies)* one more `opencode run` inside an empty network namespace on Linux (the fake model next to the CLI, `node opencodeFakeModel.ts run <job>`) in `claudeTestEnv.ts`' guarded world with recording shims first on the PATH — every denied spelling refused, the procedure's commands run, an unnamed command asked, no shim called —, and no process left behind |
| `opencodeFakeModel.ts` / `opencodeFakeModel.test.ts` | *(OpenCode)* a scripted fake OpenAI-compatible model for the opt-in OpenCode runs (`FakeModel`: one step per request — a text or one tool call —, streamed or one JSON answer; every request recorded; `toolResults`); *(OpenCode denies)* `runOpencode(job)` runs a CLI against a fresh one (`FAKE_MODEL_URL` in its environment becomes the model's address; a request without tools gets a title), also as a script inside a network namespace (`node opencodeFakeModel.ts run <job.json>`, erasable syntax only). The test: the answers and what is recorded, `runOpencode` in-process, as the script and at its time limit with a stand-in CLI |
| `opencodeRules.test.ts` / `opencodeRules.ts` | *(OpenCode)* the copy of OpenCode 1.18.34's permission matcher (MIT, source paths in its header): `wildcardMatch`, `fromConfig`, `merge`, `evaluate`, `disabled` against the cases of OpenCode's own tests (POSIX and win32), plus the minimal bash command splitter (`&&`, `\|\|`, `;`, `\|`, `&`, quotes, redirections, `cd` skipped, command substitution refused) |
| `graphs-guide.test.ts` | *(graphs by default)* `process/graphs.md`: its example applies to the seeded synth, its table has every operation of `src/shared/graphEdit.ts`, its advice for a new project fits the seeded main graph, its budget |
| `manual.test.ts` | *(manual split, spec §2.3)* the agent manual as an index: the seeded AGENTS.md has exactly the 13 headings of spec §2.3's table (an API), each section a needle list of what its citations rely on (§8: every spec §6.1 command by name); every "AGENTS.md §N" in the template, the server's texts, the relay and the client resolves — the code's to its topic, with a negative case on an in-memory copy of `instructions.ts`; the moved files name the file of every `§N` and cite only §1–§12; the paths AGENTS.md and the notes name exist; each notes file has its loader (`CLAUDE.md`'s second line, `opencode.json` `instructions`, §12) and the reverse, = `AGENT_NOTES` and spec §2.3's file table; no import syntax in AGENTS.md; the notes (heading, "Lead agent only", AGENTS.md wins, no loop command, no `§`, their own MCP names); the budgets of `agentsMdBudget.ts` and spec §2.3's numbers; the index names every `process/*.md`; with the repository's history, the mixed state — the manuals at d40f3a4 and 34c5c1d next to the files `init` adds; what left AGENTS.md is still on the path where it matters (a recurring custom port → suggest a default and TypeScript errors are not the graph's: compile.md Steps 2 / 10; when to `ask`, "explain the rest": AGENTS.md §6 / §5; `errors clear`: compile.md Step 1 and `process/client.md`) |
| `manual-load.test.ts` | *opt-in, offline, fake models only* (spec §2.3 "The load check"): what each real CLI puts in front of its model from a project seeded by `materializeTemplate` — AGENTS.md and the agent's own notes (heading + Lead line), no other agent's. `HALUGRAPH_TEST_CLAUDE=<claude>`: `claudeFakeApi.ts` with one scripted `Agent` call, `-p --permission-mode default --allowedTools Agent` (never a bypass flag), scratch home, untrusted folder; the main request, the general-purpose subagent's, the one after it, and the first after `/compact` + `--resume`; Linux: inside an empty network namespace (`unshare -rn`, else `bwrap --unshare-net`; the fake API runs there too, `node claudeFakeApi.ts run <job>`), elsewhere loopback with the reason in the title. `HALUGRAPH_TEST_CODEX=<codex>`: `debug prompt-input`, untrusted scratch `CODEX_HOME` — AGENTS.md and no notes (§12 names them). `HALUGRAPH_TEST_OPENCODE=<opencode>`: `opencodeFakeModel.ts` + `withOpencodeGuards`, one `task` → `general`; main, subagent and after. Each CLI's temp folder (`TMPDIR`; Windows `TEMP` / `TMP`) is under the test's own: no process left (a mark in the environment) and nothing left in the real temp folder (Claude Code keeps task files in `<tmp>/claude-<uid>/<project>/`) |
| `claudeFakeApi.ts` / `claudeFakeApi.test.ts` | *(manual split, D15; the plugins build adds cases)* a scripted stand-in for the Anthropic Messages API: `startClaudeFakeApi({ steps? })` → `{ url, requests(), stop() }` records every request; a main-loop request (tools offered, the user's message last — system messages aside) takes the next step (`{ tool, input }` → `tool_use`, `{ text }`), the rest gets "ok"; streamed or one JSON message; `runClaude(job)` runs a CLI against a fresh one, also as a script inside a network namespace (`node claudeFakeApi.ts run <job.json>`, Node's type stripping: erasable syntax only); *(plugins)* `toolOutcomes(requests)` (each scripted call with the CLI's result, from the last main-loop request) and `foreignAnswers(stdout)` (assistant messages of a stream-json transcript the fake API did not write). The test: the answers (events parsed back), what is recorded, the outcomes and foreign answers, and `runClaude` in-process, as the script and at its time limit with a stand-in CLI |
| `claude-plugins.test.ts` / `claude-plugins-catalog.json` | *(plugins, spec §2.1, §2, §8, §9.1)* the two Claude Code plugins: `enabledPlugins` / `extraKnownMarketplaces` of `_claude/settings.json` = spec §2.1's literals (no other marketplace key, no hooks, no skill overrides); the catalogue (both marketplaces at a 40-hex commit, each plugin skills only with its skills, licences and always-on tokens; *(spec §13.4)* the image's allowlists `imagePaths` / `imageExcludes` — the manifests, the official `LICENSE`, the catalogue's plugins, the Apache-2.0 / MIT example skills, without canvas-design's fonts, theme-factory's showcase PDF and web-artifacts-builder's shadcn archive) and spec §2.1's commits and twelve skills; *(spec §13.4)* spec §2.1's seed `Read` denies name the Dockerfile's seed folder, and its halugraph.com paragraph names the one example skill the image leaves out and covers a home made before the seed; the deny list = the three `Edit` denies + spec §2.1's rules in order, the 33 measured spellings each matching a deny rule (Codex's `exec` and `e`, never `execpolicy`) and no command of compile.md, the App node, the picture helper's reference, AGENTS.md or `process/` matching one (app-node.test.ts' matcher and extractor); a seeded project ignores `.claude/settings.local.json` and `CLAUDE.local.md` with an empty `core.excludesFile` (real git); compile.md Step 7 item 5 (the design skills and their six rules), §8 *Skills* (the eight rules — *One deliverable* leaves AGENTS.md §7's scratch, notes and helper tools alone —, both tables), Step 4 / item 4 / Step 11, the `check.mjs` request guard, the vite-app `style.css` (reduced motion shortens transitions, never stops an animation); AGENTS.md §5's one line and nothing else about plugins. *Opt-in*, the real Claude Code with `claudeTestEnv.ts` and `claudeFakeApi.ts`, never a model, inside an empty network namespace on Linux (`HALUGRAPH_TEST_CLAUDE_NO_NAMESPACE=1`: loopback, as on Windows and macOS), with `installCommandShims` first on the PATH: `claude doctor` (`HALUGRAPH_TEST_CLAUDE`); both marketplaces at their tips and at the catalogue's commits — `claude plugin details`, entries, licences, the local opt-out (`HALUGRAPH_TEST_CLAUDE_PLUGINS=1`: GitHub, and Claude Code may reach Anthropic's non-model endpoints with the dummy key; `HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_<MARKETPLACE>` for a pin bump); sessions with and without `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` (the plugins and all skills in the first request, none in the control) and a scripted turn — the `Skill` call works, reading the example skills' files and the 33 spellings are refused by deny rules (default and auto mode), `codex execpolicy check` is not, the procedure's commands run, and no shim recorded a call (`HALUGRAPH_TEST_CLAUDE_SESSION=1`); no process or temp file left; `HALUGRAPH_TEST_SPEC_FILE=<copy>` checks a proposed spec edit |
| `claudeTestEnv.ts` / `claudeTestEnv.test.ts` | *(plugins, spec §9.1)* the guarded world of the opt-in Claude Code runs: `claudeTestEnv` (an allow-listed environment — scratch home and XDG folders, `TMPDIR` under the test's folder, a dummy key, the model address on loopback only, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`; no `ANTHROPIC_*`, `AWS_*`, `GOOGLE_*`, `CLAUDE_CODE_USE_*`, OAuth token, `CLAUDE_CONFIG_DIR`, proxy or `NODE_OPTIONS` of the runner, and `extra` cannot add one), `claudeTestHome` (a new home per case; from `cloneMarketplaces` the clones and their registry pointing at the copy, no plugin cache, no user declaration), `cloneMarketplaces` (`claude plugin marketplace add` once per file, optionally at a commit), `networkNamespace` / `runClaudeIsolated` (`unshare -rn`, else `bwrap --unshare-net`), `processesWithMark`, `tempEntriesNamed`; should a deny rule fail, the guards keep the command harmless (OpenCode's `OPENCODE_GUARD_ENV`; every config, sign-in, cache and install folder of a denied program in the scratch — `guardDirs`: `CODEX_HOME`, npm's prefix and cache, Playwright's browsers, pipx, pip's cache, uv's cache / tools / Pythons; Windows: `APPDATA` / `LOCALAPPDATA` in the scratch home —, `PIP_CONFIG_FILE` = the null device, `PIP_REQUIRE_VIRTUALENV`, `PIP_NO_INDEX`, `UV_OFFLINE`; `extra` cannot loosen them) and `installCommandShims` / `shimScripts` (recording stand-ins for opencode, codex, claude, pip, pip3, pipx, uv, uvx, py and npm / npx, which pass everything but global installs and browser downloads to the real ones — sh scripts on every platform, which Git Bash finds on Windows, plus `.cmd` twins there) make it a failed test; `resolveProgram` (the CLI under test by absolute path, a `PATHEXT` program first on Windows, never a shim). The test: the environment against a careless runner's (Linux and Windows variants), the forbidden names, the guards and pinned folders, the shim scripts per platform (both variants on every OS) and for real on POSIX, the homes, the helpers |
| `skills.test.ts` | *(plugins, spec §2.1 *halugraph's skills*, §8)* halugraph's eight skills: the names of spec §2.1 = the folders of `_claude/skills/` = those of `_codex/skills/` = compile.md §8's table, the two copies byte for byte, one `SKILL.md` per folder, frontmatter (`name`, a quoted `description` ≤ 210 characters), size, no placeholder, URL, CDN, global or Python install or vendor name, the precedence sentence, the runtime members and node types they name, and their computing snippets run; opt-in, each agent lists each skill once (Claude Code, Codex, OpenCode, with fake models) |
| `compile-guidelines.test.ts` | two compile guidelines (spec §6.2 "Fan-out and test speed"): `process/compile.md` Step 4 offers subagents for big or heavy work (the triggers, the split, the exceptions, the client's `ask` with two choices — run through the real client —, the answer in `agents/memory.md`, the subagent file rules, Step 7 with subagents, only the lead posts updates) and Step 11 / §7 test light (640 × 360 at device scale 1, `?hlg-quality=low`, the clock, Chromium, the browser closed); the vite-app README's cheap test mode (the same expression, its type-checked example); the App picture never uses it; every command named is pre-approved by `_claude/settings.json` and allowed by `opencode.json` (with `opencodeRules.ts`; compile.md's OpenCode line: its subagents run in the foreground); the AGENTS.md pointer within its budget (`agentsMdBudget.ts`, one constant for every test); *(manual split)* the toast example in `process/client.md` §2; the user docs and spec §6.2 |

```bash
npx vitest run templates/                    # all of the above, in parallel (the slash keeps src/server/templates.test.ts out)
HALUGRAPH_TEST_CLAUDE=$(command -v claude) npx vitest run templates/manual-load.test.ts   # (manual split) opt-in: the real CLI, fake API
npx tsc --noEmit -p templates/tsconfig.json  # typecheck the tests and the vite-app sources (repo options)
npm run typecheck                            # the root tsconfig AND templates/tsconfig.json (both must be clean)
npm run test:py                              # the client in tools/cmd (client/tests; any OS: probes python3 / python / py -3)
```

See `AGENTS.md` (rules) and `PROCESS.md` (how to change things) in this folder.
