# halugraph — Specification (v0.1 MVP)

> Status: **binding contract** for everyone (human or agent) working on this repo.
> TypeScript contracts live in `src/shared/types.ts` and `src/shared/api.ts`; this document is the prose
> version and wins where the code comments are silent. If you must deviate, update this file in the same change.
>
> This revision records milestones **M1** (headless core + UI foundation), **M2** (web UI, TypeScript
> app template, separate preview origin), **M3** (node attachments, §12), **M4** (Windows support, §10),
> **M5** (integrated terminal & agent launcher, §11) and **M6** (the MCP transport, §6.5) as implemented.
> Behaviour added on top of the original contract is written into the section it belongs to (details marked
> *(M1)* … *(M6)*); the complete list of diagnostic codes is in [Appendix A](#appendix-a--diagnostic-codes).
> **M7** (Push, and cloud mode, §13) is implemented and tested on a development machine (the `process`
> backend, a fake GitHub); its first deployment on ornio and the opt-in Docker / loop / network suites are
> still to come (§13.11, §13.12). Some tables and texts are **parsed by tests** (§3.4, §4, §4.3,
> §6.1, §6.2, §6.5 — see §9.1): keep their shape.

## 1. Vision

halugraph is a *visual patching environment for vibe-coded applications* — like VVVV or plugdata, except the
compiler is an AI agent. Artists wire **nodes** into **graphs**; every node carries an **action** (plain
language: what this node should do). An AI coding agent (Claude Code, running in the project folder)
reads the graph and generates a real single-page web application (Vite), which halugraph previews live.

Actors:

* **User / artist** — uses the halugraph web UI (patching, saving, compiling, answering questions).
* **halugraph server** — `halugraph <project>`: one Node process per project; serves the UI, owns files,
  git commits, the agent event queue, previews.
* **Agent** — Claude Code started by the user in the project folder with “read AGENTS.md and strictly follow it”.
  It talks to the server exclusively through `tools/cmd/halugraph-client` (python ≥ 3.8) and edits files.
  *(M5)* It can also be Codex, or *(OpenCode)* OpenCode, and the UI's launcher can start any of them in a
  terminal tab of the app (§11). *(M6)* They can instead use halugraph's **MCP tools** — the same protocol,
  served through the project's relay `tools/cmd/halugraph-mcp.mjs`, which the agent CLI starts from
  `.mcp.json` / `.codex/config.toml` / *(OpenCode)* `opencode.json` (§6.5); the client stays the fallback.

Glossary: *graph* (a YAML file in `graphs/`), *node type* (a YAML file in `nodes/`), *node* (an instance of a
type inside a graph), *port* (named input/output on a node), *wire/link* (connection between ports),
*compile* (one agent run that turns a graph snapshot into an app build), *preview* (served build).

## 2. Initialized project layout

`halugraph <path>` initializes `<path>` when it has no `.hlg` file (creating the directory if needed):

```
<project>/
  .hlg                        # YAML marker: halugraph version, name, description, main graph
  .gitignore
  .gitattributes              # (M4) LF everywhere, CRLF for batch files, attachments binary (§10)
  AGENTS.md                   # agent operating manual (the agent MUST follow it)
  CLAUDE.md                   # "@AGENTS.md" — so Claude Code loads the manual automatically
  README.md                   # what this project is, how to run halugraph + the agent
  .mcp.json                   # (M6) Claude Code: halugraph's MCP server = node tools/cmd/halugraph-mcp.mjs (§6.5)
  .claude/settings.json       # pre-approved permissions for the agent (client tool, npm, vite…; (M6) the MCP server)
  .codex/config.toml          # (M5) Codex: workspace-write sandbox, on-request approvals, network off (§11.7);
                              #   (M6) [mcp_servers.halugraph] (§6.5)
  .codex/rules/halugraph.rules  # (M5) Codex: run tools/cmd/halugraph-client outside its sandbox (§11.7)
  opencode.json               # (OpenCode) OpenCode: halugraph's MCP server, the shell, permissions like
                              #   .claude/settings.json (§6.5, §11.10)
  graphs/                     # user graphs (*.yml), nested folders allowed
    main.yml                  # starter graph (Output node + a comment)
    examples/…                # example graphs (see §4.3)
  nodes/                      # node type definitions (*.yaml), nested folders allowed
    output.yaml freeform.yaml graph-input.yaml graph-output.yaml subgraph.yaml comment.yaml
    ui/… audio/… media/… graphics/… data/… math/… logic/… time/… text/… midi/… input/…
  assets/                     # (M3) files attached to nodes, content-addressed <sha256[0:16]>-<name> (§12);
    README.md                 #   seeded with the example's two files + a README for the artist (not an asset)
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
    templates/vite-app/…      # Vite + TypeScript starting point for generated apps (hlg-runtime.ts, §8)
  tools/
    README.md                 # convention: tools/doc/<name>.md documents tools/cmd/<name>
    cmd/halugraph-client      # python ≥ 3.8, stdlib only, executable; its first lines are its own sh launcher
    cmd/halugraph-client.cmd  # (M4) the same client for cmd.exe / PowerShell (CRLF, §10)
    cmd/halugraph-mcp.mjs     # (M6) the MCP relay (Node ≥ 18, no dependencies), started by the agent CLI (§6.5)
    doc/halugraph-client.md
    doc/halugraph-mcp.md      # (M6) the agent's reference of the MCP tools
  util/
    README.md                 # runtime files: halugraph.sock (not on Windows), instance.json (git-ignored)
```

Existing files are never overwritten (reported as skipped). Then git per the policy in §2.2 and, where
the policy says so, an initial commit `halugraph: initialize project`.

### 2.1 Template materialization (`src/server/templates.ts`, `init.ts`)

Templates live in this repo under `templates/project/`. Path segments starting with `_` map to a leading
dot (`_hlg` → `.hlg`, `_gitignore` → `.gitignore`, *(M4)* `_gitattributes` → `.gitattributes`, `_claude/` →
`.claude/`, *(M5)* `_codex/` → `.codex/`, *(M6)* `_mcp.json` → `.mcp.json`; a segment that is exactly `_` is
not mapped). Text files (`.md .yml .yaml .json _hlg _gitignore`, extension compared case-insensitively) get
placeholder substitution: `{{PROJECT_NAME}}`, `{{PROJECT_DESCRIPTION}}`, `{{HALUGRAPH_VERSION}}`,
`{{CREATED}}` (ISO date); values are inserted literally and unknown placeholders are left alone. Other files
(`.js .mjs .css .html …`, `_gitattributes`) are copied verbatim. `tools/cmd/*` files (`halugraph-client`,
*(M4)* `halugraph-client.cmd`, which keeps its CRLF line endings, *(M6)* the MCP relay
`halugraph-mcp.mjs`, and the App node's picture helper `halugraph-picture.mjs`) are copied verbatim and chmod 755 (skipped on Windows, which has no permission bits);
other files keep their mode. *(M4)* init commits `tools/cmd/*` as mode 100755 even where git does not trust
the file system's executable bit (`core.fileMode=false`, the Windows default; `git update-index --chmod=+x`),
so a project created on Windows has an executable client when cloned on Linux / macOS.

* Files are created exclusively (concurrent inits are safe; an existing file is *skipped*). When a file
  blocks a template folder (e.g. a file named `nodes`), that folder's files are reported as skipped.
* Template noise is never copied: `.DS_Store`, `Thumbs.db`, `node_modules/`, `__pycache__/`, `.git/`.
* `--name` defaults to the folder name (`halugraph-project` for `/`). Line breaks in name / description
  become single spaces (the template's `_hlg` writes both as folded `>-` scalars, so raw substitution stays
  valid YAML). If the seeded `.hlg` does not read back exactly, it is rewritten with the canonical
  serializer (§3.1).
* git is required: when git is missing, init fails **before creating anything**. A `root` that is a file → error.
* The seeded `.claude/settings.json` pre-approves what the procedures need (the client, npm / node / vite,
  read-only git, a few shell utilities, edits under `agents/`, `graphs/`, `nodes/`) and denies edits to
  compile snapshots (`agents/compiles/*/input/**`) and records (`agents/compiles/*/compile.json`). Nothing
  else: the App node's picture helper runs as `node tools/cmd/halugraph-picture.mjs` (`Bash(node *)`), and
  where it cannot take a picture (no Playwright) the agent leaves the picture out — it never asks.
  *(M4)* The client is allowed as `Bash(tools/cmd/halugraph-client *)`, `./tools/…`, `python3 tools/…` and
  `python tools/…` (Windows, where `python3` may be the Microsoft Store stub), and — for Claude Code's
  PowerShell tool on Windows, which resolves `tools/cmd/halugraph-client` to the `.cmd` — as
  `PowerShell(…)` rules in four spellings (`tools/cmd/halugraph-client *`, `tools\cmd\halugraph-client *`,
  `tools\cmd\halugraph-client.cmd *`, `.\tools\cmd\halugraph-client.cmd *`). PowerShell rules cover the
  client only; everything else is a Bash rule (the procedures run in the Bash tool, §10).
  *(M3)* It allows `Read(assets/**)` and denies `Edit` / `Write` on `assets/**` (attachments are added
  through halugraph only, §12). *(M6)* It also enables the project's MCP server (`"enabledMcpjsonServers":
  ["halugraph"]`), allows its tools (`mcp__halugraph`) and sets `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` to
  `"0"` (§6.5).
* *(OpenCode)* `opencode.json` sits at the project root with its real name (no `_` mapping: it is not a dot
  file) and gets placeholder substitution like every `.json` (it has none; OpenCode's own `{env:…}` uses
  single braces). It configures OpenCode for the project (§6.5 has the literal and the rules): halugraph's MCP
  server, `"shell": "bash"`, permissions that allow the commands of `.claude/settings.json` (plus a few
  everyday ones) and its edits and ask for every other command and edit, and per-agent blocks that keep
  OpenCode's subagents and plan mode as limited as OpenCode makes them. The template never ships a
  `.opencode/` folder (OpenCode installs a package into every `.opencode/` folder it finds); `.gitignore`
  ignores `.opencode/plans/`.
* *(M3)* Binary template files (the example's PNG and WAV in `assets/`) are copied verbatim — placeholder
  substitution applies to the text extensions only.

Project `.gitignore` must include: `node_modules/`, `util/*.sock`, `util/instance.json`, `agents/tmp/*`
(but `!agents/tmp/README.md`), `agents/compiles/build/`, `agents/compiles/node_modules/`. When the folder
already had its own `.gitignore` (so the template's was skipped), every missing rule of this list is
appended under a `# halugraph: …` comment; the user's lines are never changed and CRLF files stay CRLF.
The seeded `.gitignore` also ignores `agents/compiles/*/app/dist/` (an `npm run build` inside an app
folder), *(OpenCode)* `.opencode/plans/` (OpenCode's plan mode writes its plans into the project, §11.10) and
OS / editor noise; those lines are not topped up.

### 2.2 Git policy

| where the project folder is | what init does |
|---|---|
| not inside any git work tree | `git init` (branch `main` unless `init.defaultBranch` is configured) + initial commit |
| inside a work tree whose ignore rules exclude it (e.g. a `$HOME` dotfiles repo with `*`) | the same — its own repository (`git add` refuses ignored paths, so saves could never commit otherwise) |
| the top level of an existing repository | initial commit there |
| nested inside a larger repository | **no nested repository and no initial commit**; later saves commit only the project folder (§5.5), so the first save commits the seeded files into the enclosing repository |

In an existing repository (top level) init commits **only the files it created**, plus `.gitignore` when
it appended rules (`Git.commitPaths`: `git add` of those paths, then `git commit --only -- <paths>`). The
user's unstaged edits, untracked files and staged changes stay exactly as they were; created files the
user's ignore rules exclude are not committed. Re-running `halugraph init` on a complete project creates
nothing and commits nothing (`commit: null`); a re-init that restores deleted template files commits just
those files. During a merge, cherry-pick or revert no init commit is made (`commit: null`) and the index
is left alone.

## 3. File formats

All three formats are read and written by `src/shared/yaml.ts`. **Parsers never throw**: any text yields a
best-effort value plus diagnostics (source `yaml`, with line/column; codes in Appendix A.2). Writing is
deterministic and canonical, and `parse(serialize(x))` deep-equals `x`.

### 3.1 `.hlg`

```yaml
# halugraph project marker
halugraph: 0.1.0
name: my-project
description: A reactive synth with a psychedelic visualizer
main: main
created: "2026-09-28T18:00:00.000Z"
```

Key order `halugraph, name, description, main, created`, then unknown keys (kept in `extra`). The
serializer writes the first-line comment above and double-quotes `created` (a YAML 1.1 reader would read
it as a timestamp, §3.2). The seeded `.hlg` uses folded scalars (§2.1), so the server's first `.hlg` write
(e.g. “Set as main graph”) reformats it; the content round-trips losslessly. Diagnostics of `.hlg` carry
`file: '.hlg'`.

### 3.2 Graphs — `graphs/<name>.yml`

Graph name = path relative to `graphs/` without extension (`graphs/synth/voice.yml` → `synth/voice`).
`.yml` and `.yaml` are both read (when both exist, `.yml` wins and the other file is reported as
`duplicate-file`); new graphs are written as `.yml`, an existing file keeps its extension.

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
`outputs` (arrays of `{name, connection}`; name may be empty), plus halugraph extensions: `position`,
`label`, `graph` (subgraph target), `function/approach/deliverables/preconditions` (freeform only),
`size`, and *(M3)* `attachments` (files attached to the node, §12). Unknown keys are preserved at **graph, node and port level** (`GraphDoc.extra`, `GraphNode.extra`,
`Port.extra` — e.g. an agent's `type: number` on a port) and written back after the known keys.

**Names.** Graph and node-type names are `/`-separated paths; each segment matches
`^[A-Za-z0-9_][A-Za-z0-9_.-]*$`, no empty segments, and no `..` anywhere in the name (`a..b` is invalid
too). Node ids match `^[A-Za-z_][A-Za-z0-9_-]*$` (never a dot). `__proto__` is **reserved** — as a node id
and as a name segment — because records keyed by it would silently lose the entry. Files whose path is not
a valid name are ignored and reported (`invalid-file-name`).

*(M4)* **Portable names.** A valid name that Windows cannot store is refused when a graph or node type is
**created** (or renamed to it), on every platform, so a project made on Linux / macOS always opens on
Windows: a segment that is a reserved device name — `con`, `prn`, `aux`, `nul`, `com0`–`com9`, `lpt0`–`lpt9`,
in any letter case, alone or before an extension (`Aux.v2`, `synth/nul`) — or a segment ending in a dot
(Windows drops it: a folder `a.` is `a`). The rule is `nonPortableNameProblem` / `WINDOWS_RESERVED_NAMES`
in `src/shared/names.ts`, used by the server (400, §5.4) and the UI (every create / rename dialog, §7.5).
Existing files with such names are still listed, read, written and deleted. It is the counterpart of the
*(M2)* rule that names differing only in letter case collide (409, §5.4). Names are also **looked up by
their exact spelling** on every platform: on a case-insensitive disk (macOS, Windows) `Main` does not find
`main.yml` (GET → 404, DELETE deletes nothing).

**Links**: `<nodeId>.<portName>` or `<nodeId>.#<index>` (0-based). A link is split at the **first** dot, so
port names may contain dots (`osc.a.b` → node `osc`, port `a.b`); `#<digits>` is an index, `#abc` a name.
The **canonical spelling** uses the port name when that name resolves back to exactly this port, and
`#<index>` otherwise: for unnamed ports, a later port repeating an earlier port's name, a name that looks
like `#3`, and a name with leading/trailing whitespace. Tools always write the canonical spelling.
Links resolve to the first node with a given id.

Connections are stored on **both** ends (the user's schema); tools keep them symmetric. An output may have
many wires (fan-out) and an input may also have many wires (fan-in, e.g. several elements into
`output.content`). Self-loops/feedback are allowed. Wire order is meaningful (fan-in order into
`output.content`); editing tools keep a re-targeted link in its slot and append new links.

**Dangling links** (naming a node or port that does not exist, e.g. from a hand edit) are kept and
reported (`dangling-link`). As soon as the node or port they name appears (add, rename, paste, port
add/rename, subgraph port sync) they become real wires: respelled canonically and given their back-link.

**Reading normalizes** (never an error unless noted):

* `connection`: missing / `""` / `null` / a string / a list → always `string[]` (trimmed, empties dropped,
  de-duplicated, order kept). A mapping or a non-string list item → `yaml-invalid-connection`.
* `inputs` / `outputs`: missing, `""` or `null` → `[]`; other non-lists → `yaml-invalid-ports`. A port given
  as a bare string `freq` means `{name: "freq", connection: []}`; a `null` item is an unnamed port.
* Scalars in text fields keep their **exact source text** (`action: 0x10` → `"0x10"`, `1.0` → `"1.0"`);
  a missing / `null` `action` or `name` is `""`; optional text fields given as `null` are omitted.
* `position` / `size` given as `null`, `~`, empty or `""` are absent; other non-`{x, y}` /
  `{width, height}` numbers → `yaml-invalid-position` (ignored). Unknown keys inside them are dropped.
* Known keys match case-insensitively (`Action:`, `Inputs:`); if two spellings exist, the exact lower-case
  one wins and the other is kept in `extra` with a `yaml-duplicate-key` warning.
* YAML 1.1 merge keys (`<<: *base`) are not expanded (YAML 1.2): `yaml-merge-key` warning, kept as the
  unknown key `<<`. Aliases work; alias bombs / cycles are reported, never followed forever.
* *(M3)* `attachments` (§12): missing / `null` / `""` / `[]` → omitted; another non-list →
  `yaml-invalid-attachments` (ignored). An item is a mapping `{file, name, role, mime, description, …}` or a
  bare string (the file; a reference). `file` is trimmed; `name` is read as one trimmed line (line breaks and
  control characters become a space). A missing or empty name is derived from the file (its name without the
  content-address prefix), made unique on the node against **every** explicit name of the list (also later
  ones) with ` 2`, ` 3` … before the extension (`shot.png`, `shot 2.png`); explicit duplicate names are kept
  for the validator (`duplicate-attachment-name`). A missing role is `reference`; roles are
  case-insensitive; an unknown role → `reference` (`yaml-invalid-attachment-role`, warning). An item
  without a file, a `null` or a list item is dropped (`yaml-invalid-attachment`). Unknown keys are kept in
  the attachment's `extra`. YAML diagnostics about a kept item carry `Diagnostic.attachment` (its final name).

**Writing** is deterministic: graph keys `description, nodes`; node keys `id, type, label, graph, action,
function, approach, deliverables, preconditions, position, size, inputs, outputs, attachments` *(M3)*, then
`extra`; port keys `name, connection, description`, then `extra`; *(M3)* attachment keys `file, name, role,
mime, description`, then `extra` (`file`, `name` and `role` always written; an empty list is omitted;
`attachments: null` only when a case variant such as `Attachments` is kept in `extra`). `name` and `connection` are always written for every port
(`connection: ""` when empty, a plain string for one link, a list for several). Optional node fields are
omitted when undefined; positions and sizes are rounded to integers (flow style `{ x: 80, y: 120 }`);
multi-line text is a `|` block scalar (trailing newlines preserved exactly); no line folding. Strings a
YAML 1.1 reader (e.g. PyYAML) would misread are double-quoted: `yes/no/on/off/y/n/true/false` in any
case variant, `null`/`~`, numbers incl. `0x10`, `0o7`, `1_000`, `12:30`, `.inf`/`.nan`, dates, `<<`, `=`,
and the empty string — so a port named `y` is written `name: "y"`. Multi-line strings that a block scalar
cannot represent (whitespace-only lines, `\r`, control characters) are double-quoted. An omitted optional
field whose case variant is kept in `extra` (e.g. `Label` next to a removed `label`) is written as
`label: null`, so the variant is not promoted on the next read.

**JSON boundary.** Graphs, node types and `.hlg` that arrive as JSON (HTTP bodies, clipboard, agent output)
go through `coerceGraphDoc` / `coerceGraphNode` / `coerceNodeTypeDef` / `coerceHlgFile`, which apply the same
normalization as the reader (scalars stringified, `connection: "a.b"` → `["a.b"]`, bare-string ports
named, non-finite positions dropped, `extra` kept only when it is a mapping, copied as JSON-like data and
cut at 100 levels / cycles), never throw, and are the identity on well-formed data. The serializers coerce
first, so serializing untrusted JSON is safe.

### 3.3 Node types — `nodes/<name>.yaml`

The type name is inferred from the path (no `name` key); `.yaml` is preferred over `.yml`. Core fields are
free-form text (markdown OK):

```yaml
description: Sine/square/saw/triangle oscillator     # one-liner for the palette (optional)
category: Audio                                       # optional, defaults from folder
color: "#7e57c2"                                      # optional header color
icon: graphic_eq                                      # optional Material icon name (snake_case)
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

Keys for the core four are matched case-insensitively on read (`Function:` works); written lowercase and
**always** written (empty → `""`). Key order: `description, category, color, icon, function, approach,
deliverables, preconditions, inputs, outputs, attachments` *(M3)*, then `extra`. Default ports are `PortSpec`s
(`name`, `description`, plus unknown keys in `PortSpec.extra`, e.g. `default: 440`). `inputs` / `outputs`
given as `null` / `~` / empty are **omitted** (no default ports); `""` means an empty list.

*(M3)* `attachments` is the node type's **attachment hint** (§12), a mapping written `accepts, role, hint`,
then `extra`:

```yaml
attachments:
  accepts: [audio/mpeg, audio/wav, audio/ogg]   # MIME patterns an EMBED may have: exact, type/*, or */* (last)
  role: embed                                   # default role of new attachments on this type
  hint: The sound to play                       # helper text in the Inspector
```

`accepts` may be one comma-separated string (`"audio/*, video/webm"`) or a list (items trimmed, empties
dropped); `attachments: null` → omitted. An unknown `role` is omitted (`yaml-invalid-attachment-role`). A
non-mapping hint, or an `accepts` / item of the wrong shape → `yaml-invalid-attachment-hint` (that part is
ignored).

`category` defaults from the first folder: a two-letter folder is upper-cased (`ui` → `UI`, `3d` → `3D`),
others are split on `-` / `_` and capitalized (`my-stuff` → `My Stuff`); a root-level type → `Core`.

### 3.4 Special node types (exact names, shipped in `nodes/`)

<!-- parsed by templates/seed.test.ts: exactly one row per special type, no other table in this section -->

| type | behaviour |
|---|---|
| `output` | The application. Inputs `content` (UI elements/visuals, fan-in, in order), `title`, `style`, `url` (the public address for link previews; else one the action names, else the project's publish URL `HostedInfo.publishUrl` where the user may publish, §13.13), `description` (for link previews and search). Its action describes the whole app; the compiled `index.html` carries the sharing metadata (description, canonical, Open Graph, Twitter card, `icon.svg`) with absolute URLs when an address is known; the pictures — an embedded picture of the App node as it is, else a 1200 × 630 `og-image.png` screenshot and a 180 × 180 `apple-touch-icon.png` — come from the shipped helper `tools/cmd/halugraph-picture.mjs` (Playwright on 127.0.0.1, port 0) after a good build, and are left out where it cannot run. Search-engine content cannot flicker: `lang`, JSON-LD (`WebApplication`), the page's one `<h1>` and description in a static `<header class="hlg-seo">` outside `#app`, visually hidden from the first paint by the `hlg-js` class that index.html's first script sets. The compiled app is named `<project>/<graph>` in `src/main.ts` (its storage namespace, §13.13 App storage). Compiling a graph requires one. |
| `freeform` | User writes `function/approach/deliverables/preconditions` inline on the node instance. No default ports (user adds). |
| `graph-input` | One output port whose name becomes an input of the graph when used as a subgraph. Default port name `in`. |
| `graph-output` | One input port whose name becomes an output of the graph. Default port name `out`. |
| `subgraph` | Calls another graph: field `graph: <name>` (UI: dropdown). Ports mirror the target's interface (`graphInterface`). |
| `comment` | Sticky note; `action` is the text; no ports; ignored by the compiler. |

Details as implemented (`src/shared/graph.ts`):

* `createNode('graph-input' | 'graph-output', def)`: a non-empty `def.outputs` (resp. `def.inputs`) replaces
  the default `in` (resp. `out`) port; a graph-input never gets inputs and a graph-output never gets outputs.
* A new `subgraph` node suggests its id from the target graph (`synth/voice` → `voice1`).
* `graphInterface(graph)` lists graph-input / graph-output ports in node order; each entry's
  `description` is the port's description, else the node's action (omitted when empty).
  `syncSubgraphPorts` matches ports **by name** (keeping their wires and descriptions).

### 3.5 Graph editing contract (`src/shared/graph.ts`)

Every graph operation used by the UI and tools is pure: it never mutates its input, shares untouched nodes,
and returns the **same reference** when nothing changed (invalid request or no-op) — the UI uses this to
skip undo steps. After every op links are symmetric and canonical (`normalizeGraph(result) === result`),
node ids stay unique, and no op adds a dangling link (property-tested with seeded random op sequences).
Specific rules:

* `addPort` / `renamePort` trim the port name (`' x '` → `x`). Port changes re-index `#index` links of peers.
* `updateNode(…, {field: undefined})` removes the field. Non-finite positions are ignored.
* `moveConnections` (bulk rewire, Shift/right-drag) and `reconnectEdge` replace the link on the stationary
  end **in place** (fan-in order survives) and merge duplicate wires; dangling links stay on the source port.
* `copyNodes` keeps only links between selected nodes (external and dangling ones are dropped);
  `pasteNodes` treats the payload as untrusted (coerced, `isClipboardData` guard), gives fresh ids,
  treats a missing position as 0,0 before the offset and drops links that do not resolve among the pasted nodes.
* `extractSubgraph(selection)` moves the selection into a new graph with graph-input / graph-output nodes
  for the boundary wires (grouped per outside source port / per inside source port; unnamed inner ports
  become `in` / `out`) and puts a `subgraph` node wired back into the parent. `graph-input`,
  `graph-output` and `output` nodes are never moved; link slots are preserved on both sides. An invalid
  child name or a selection without a movable node is a no-op.
* `renameTypeReferences` / `renameGraphReferences` rewrite `type` / subgraph `graph` references for renames.
* Custom ports (§7.3, `src/shared/customPorts.ts`): `isCustomPort` / `customPortFlags` / `declaredPorts`
  (a subgraph node's declared ports are its target's interface), `suggestPortName`,
  `describeGeneratedPort`, and the ops `addDescribedPort`, `editPort`, `setPortDescription` and
  `addWiredPort` (add a port **and** wire it — a new wire, a re-assigned wire end or a bulk rewire — as one
  op; a no-op returns the input). They keep the invariants above (property-tested with the other ops).
* *(M3)* Attachments (§12, `src/shared/attachments.ts`): `addAttachments`, `updateAttachment`,
  `removeAttachment`, `moveAttachment` act on the first node with the id and find attachments by name (an
  exact match first, then by the name key: trimmed, NFC, ignoring case). Names are one line, unique per node
  by that key, never empty or `__proto__`; `addAttachments` makes them unique with ` 2`, ` 3` … before the
  extension; a rename that clashes is a no-op; `description: ""` / `undefined` removes the field; the list
  is omitted when empty. Every other op keeps a node's attachments (copy / paste / duplicate by reference,
  extract moves them with the moved nodes). Property-tested with the other ops (31 op kinds).

## 4. Standard node library (seeded into `nodes/`)

Every node type below ships as a YAML file with thoughtful `function/approach/deliverables/preconditions`
aimed at an AI compiler targeting a browser SPA, plus `description`, `category`, `color`, `icon`, default ports.
UI-ish nodes expose an `element` output (the DOM element) that is wired into `output.content`
(or `ui/layout`/`ui/panel` `children`). “bang” = an event without payload.

### 4.1 Types and default ports

<!-- parsed by templates/seed.test.ts: one row per library node type (ports must equal the node files); no other table anywhere in §4 -->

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

### 4.2 Library conventions (as seeded in M1)

* 69 library types (above) + the 6 special types of §3.4 = **75 node type files**.
* One colour per category — UI `#42a5f5`, Audio `#7e57c2`, Media `#ec407a`, Graphics `#ff7043`,
  Data `#26a69a`, Math `#66bb6a`, Logic `#c0ca33`, Time `#8d6e63`, Text `#26c6da`, MIDI `#ef5350`,
  Input `#ab47bc`; special types (category `Core`): output `#f9a825`, subgraph `#5c6bc0`, comment
  `#fff176`, freeform `#90a4ae`, graph-input / graph-output `#78909c`.
* `icon` is a Material icon name in snake_case that exists in `@mui/icons-material` (`graphic_eq` →
  `GraphicEq`). Special types: output `web`, freeform `edit_note`, graph-input `login`, graph-output
  `logout`, subgraph `account_tree`, comment `sticky_note_2`.
* graph-input declares `outputs: [{name: in}]`, graph-output `inputs: [{name: out}]`; freeform, subgraph
  and comment declare no ports. Every port carries a `description`.
* Behaviour choices the spec leaves open (e.g. `math/compare` emits only on change, `logic/trigger` fires
  on the rising edge, `input/mouse` y runs top→bottom while `ui/xy-pad` y runs bottom→top) are written in
  the node texts, which are what the compiler reads.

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
* *(M3)* `graphs/examples/sketch-to-app.yml` — attachments (§12): button → media/audio `chime` → dac, the
  chime's `playing` → a status label, both elements → output. The output node carries a hand-drawn layout
  sketch as a **reference** (`assets/<hash>-tap-the-bell.sketch.png`, a PNG with a `halugraph-sketch`
  iTXt chunk, so it opens in the sketch pad) and `chime` carries a sound as an **embed**
  (`assets/<hash>-chime.wav`, 0.8 s). The seeded `assets/` holds exactly these two attachment files, generated
  deterministically by `templates/example-assets.ts`, plus `assets/README.md` for the artist (what the
  folder is, never rename or edit its files, attach through halugraph, clean up unused ones, Git LFS). The
  README is not an asset: only `<hash>-<name>` files are (`isAssetPath`), so it is never listed, served,
  snapshotted, reported as unused or cleaned up.

All seeded graphs must validate with **zero errors** (a test enforces it). Exactly one warning is expected
and allowed: `unconnected-output-node` on main's `app` node — wiring it is step 7 of the tutorial (§7.8).
Seeded graph and node files are byte-identical to the serializer's output (the first save produces no
diff), links are symmetric, and poly-synth's subgraph nodes carry exactly `graphInterface(examples/lib/voice)`.
*(M2)* The example graphs are laid out on 380 px columns (x = 40, 420, 800, …; rows from y = 240 under the
“about” comment), so no two nodes overlap at their rendered size (nodes render 190–320 px wide); a
template test checks this with a rendered-size model.

## 5. Server

### 5.1 CLI (`bin/halugraph.js` → `src/server/cli.ts`)

```
halugraph [path] [options]          init (if needed) + start the server for the project at path (default ".")
halugraph init [path] [--name N] [--description D]    init only, no server
halugraph list [--json]             list running instances (from the registry)
halugraph stop [path]               stop the instance for that project
halugraph --version | --help        (also -v / -h, and bare `halugraph version` / `halugraph help`)
options: --port <n> (default 4747; auto-increments up to +20 when busy unless given explicitly; 0 = ephemeral)
         --preview-port <n> (the preview origin, §5.3; default: the first free port after --port)
         --host <h> (default 127.0.0.1)   --open / --no-open (default: open browser only when stdout is a TTY)
         --poll / --no-poll (force watching files by polling on / off; default: auto, §5.5)
         --name, --description (used when initializing)   --ui-dir <dir> (serve a different UI build; tests)
         --allow-origin <origin> (repeatable; also accept requests from this origin, e.g. the Vite dev server)
         --max-attachment-mb <n> (M3: largest file that can be attached to a node, in MB; default 50)
         --no-terminal (M5: no terminals in the web UI, §11.4)
         --allow-remote-terminal (M5: terminals although --host is reachable from other machines; warns)
env: HALUGRAPH_HOME (default ~/.halugraph), HALUGRAPH_PORT (counts as an explicit port),
     HALUGRAPH_PREVIEW_PORT (like --preview-port), HALUGRAPH_POLL (1/true/yes/on or 0/false/no/off, any
     case; empty = auto; anything else → usage error; --poll / --no-poll win), HALUGRAPH_UI_DIR,
     HALUGRAPH_MAX_ATTACHMENT_MB (M3: like --max-attachment-mb; the flag wins; empty = not set),
     HALUGRAPH_NO_TERMINAL (M5: 1/true/yes/on = --no-terminal; 0/false/no/off or empty = not set; any
     case; anything else → usage error), HALUGRAPH_AGENT_PATH (M5, tests: a PATH used only to FIND claude /
     codex / opencode, §11.6)
```

*(M5)* Terminals (§11.4) are on by default when the server listens on loopback only. `--no-terminal` (or
`HALUGRAPH_NO_TERMINAL=1`; either one turns them off) wins over everything. With a non-loopback `--host`
(`0.0.0.0`, a LAN address, a name that resolves to anything but loopback or does not resolve) they are off
unless `--allow-remote-terminal` is given. What the start prints about it goes to **stderr**, after the
other startup lines:

```
halugraph: WARNING: terminals are allowed on 0.0.0.0 (--allow-remote-terminal) — anyone who can open the UI from another machine can run commands as you
halugraph: terminals unavailable — <reason> (the Agent panel shows the manual instructions)
```

The first with `--allow-remote-terminal` on a non-loopback host; the second when terminals are off for any
reason other than `--no-terminal` — a non-loopback host (*the server listens on 0.0.0.0, which other
machines can reach — start halugraph with --allow-remote-terminal to allow terminals anyway*) or no PTY
backend (*no terminal backend could be loaded (…)*, §11.5). `--no-terminal` prints nothing.

*(M3)* `--max-attachment-mb` / `HALUGRAPH_MAX_ATTACHMENT_MB` take a number of megabytes above 0 and at most
100000 (fractions allowed, e.g. `0.5`); anything else is a usage error (exit 1). The limit in bytes is
`floor(n × 1 MiB)`, at least 1, and is published as `ProjectInfo.maxAttachmentBytes` (§12).

*(M2)* Preview port: an explicit `--preview-port` / `HALUGRAPH_PREVIEW_PORT` equal to the (non-zero) main
port is a usage error; an explicit one that is busy is a startup error (exit 1, with a `--preview-port`
hint). Without one, the first free port of main+1 … main+21 is used (the main port's own retry skips an
explicit preview port), falling back to an ephemeral port when all are busy; with `--port 0` it is
ephemeral too.

*(M4)* **A port is busy when something already answers on it.** Windows lets a program bind 127.0.0.1:P
while another program listens on 0.0.0.0:P or [::]:P (POSIX refuses with EADDRINUSE), and the loopback
connections then silently go to the newcomer. So on Windows every listen (main and preview) first connects
to the port (the host, or the loopback of each family a wildcard host covers) and treats an answer as
EADDRINUSE. Ports inside a Windows **excluded port range** (Hyper-V, WSL and Docker reserve blocks of about
100; `netsh interface ipv4 show excludedportrange protocol=tcp` lists them) fail with EACCES: the default
searches (main port +1 … +20, the preview port) skip them without counting them (at most 1000), and an
explicit `--port` / `--preview-port` inside one is a startup error whose hint names that `netsh` command.
On POSIX an EACCES is a privileged port and stays an error (“Use a port above 1024”).

`init`, `list` and `stop` are commands only as the first word; a folder with such a name is `./init`.
Bare `help` / `version` print help / version instead of creating a project folder of that name (`./help`
does that). Options are parsed strictly (unknown option → usage error, exit 1).

On successful start it prints (the e2e tests parse the second line):

```
halugraph 0.1.0 — project "<name>" at <root>
halugraph: listening on http://127.0.0.1:4747/
halugraph: agent socket <root>/util/halugraph.sock
Start your agent:  cd <root> && claude   then say: "Read AGENTS.md and strictly follow it."
halugraph: previews on http://127.0.0.1:4748/preview/
```

The third line names the agent socket: the unix socket (`<root>/util/halugraph.sock` or the long-path tmp
socket, §5.2), *(M4)* on Windows the named pipe (`halugraph: agent socket \\.\pipe\halugraph-<hash>`).
Without one it is `halugraph: agent socket unavailable — the agent client connects over TCP`. `<root>` in
the `cd` line is shell-quoted when needed (`cd '/tmp/my project' && claude`). *(M4)* The fourth line is
`startAgentCommand` of `src/shared/shellCommands.ts` (the same commands as the UI's connect card, §7.5) for
the shell halugraph was started from (`platform.ts` `userShell`); on Windows it names that shell:

```
Start your agent (Command Prompt):  cd /d "C:\Users\Ada\My Synth" && claude   then say: "Read AGENTS.md and strictly follow it."
Start your agent (PowerShell):  Set-Location -LiteralPath 'C:\Users\Ada\My Synth'; claude   then say: "…"
Start your agent (Git Bash):  cd '/c/Users/Ada/My Synth' && claude   then say: "…"
```

cmd.exe uses `cd /d` (a plain `cd` does not switch drives; `pushd` for a `\\server\share` folder) and
puts every `%` outside the quotes as `"^%"`; PowerShell uses `-LiteralPath` (no wildcards), doubles every
kind of single quote and joins with `;` (Windows PowerShell 5.1 has no `&&`); Git Bash gets the `/c/…` form
in single quotes. Detection: `MSYSTEM` set → Git Bash; a per-user module folder in `PSModulePath` (which
PowerShell 5.1 and 7 add for themselves and their children) → PowerShell; else cmd.exe. Linux / macOS keep
the unlabelled POSIX line.

*(M2)* A fifth line always follows: `halugraph: previews on <previewBaseUrl>` (e.g.
`http://127.0.0.1:4748/preview/`). Informational lines may follow the five (`halugraph: watching files by
polling (<why>)`, `halugraph: initialized a new project (…)`, `halugraph: UI not built — run "npm run
build" …`); a signal prints `halugraph: stopping (<signal>)…`, and every stop (also `POST /api/shutdown`,
i.e. `halugraph stop`) ends with `halugraph: stopped`. The lines are
printed only once the server is fully started (listening, watcher ready, instance.json and registry
written).

* `halugraph init` prints what it created, `halugraph: created a git repository for it` / `halugraph:
  committed <sha7> "halugraph: initialize project"` when applicable, and `Start it with:  halugraph <root>`
  — *(M4)* the root quoted for the user's shell when needed (POSIX / Git Bash `'…'`, cmd.exe `"…"` with `%`
  outside the quotes, PowerShell `'…'`).
* `halugraph list` prints `<url>  pid <pid>  <root>` per live instance (or `halugraph: no running
  instances`); `--json` prints the instance records.
* `halugraph stop` sends `POST /api/shutdown`, waits ≤ 5 s for the process / instance.json to go and prints
  `halugraph: stopped <root> (pid <pid>)`; with nothing running it prints `halugraph: not running for
  <root>` and exits 1.
* **Signals**: the first SIGINT / SIGTERM / SIGHUP stops gracefully; further signals within 1 s are the
  same Ctrl+C delivered twice (terminal process group + a forwarding parent such as npm or
  `scripts/dev.mjs`) and are ignored; a later one forces exit 1. *(M2)* The handlers are installed
  **before** the first startup line is printed, so a signal sent in response to `listening on <url>`
  always stops gracefully (exit 0, runtime files removed). *(M4)* Windows: SIGINT (Ctrl+C), SIGBREAK
  (Ctrl+Break) and SIGHUP (Node's name for the console window being closed; Windows ends the process about
  10 s later and the graceful stop takes < 3 s) — there is no SIGTERM, and no program can stop another one
  gracefully by a signal there (`process.kill` terminates without running handlers), so everything else
  uses `POST /api/shutdown` (`halugraph stop`, `scripts/dev.mjs`, the test harnesses). The stop handler
  ignores write errors on stdout / stderr (the terminal may be gone).
* `--open` opens the browser: `$BROWSER`, else macOS `open`, Windows `cmd /c start "" <url>` (verbatim
  arguments), WSL `wslview`, else `cmd.exe /c start <url>` (cmd.exe from PATH or
  `/mnt/c/Windows/System32/cmd.exe`), else `xdg-open`; detached, failures silent. `$BROWSER` lists are
  `:`-separated (*(M4)* Windows: `;`, since a Windows path contains `:`) and the first entry is used; its
  command path may be double-quoted (`"C:\Program Files\…\firefox.exe" --new-window %s`). For cmd.exe
  the URL's `& | < > ^` are escaped with `^` and *(M4)* every `%` becomes `%^`, so `%NAME%` never expands.
* `bin/halugraph.js` runs the bundled `dist/server/cli.mjs` when it exists, else the TypeScript sources
  through tsx (`HALUGRAPH_FROM_SOURCE=1` forces the sources). *(M4)* `bin/halugraph.cmd` (CRLF) runs
  `node "%~dp0halugraph.js" %*` for cmd.exe / PowerShell and passes the exit code through (exit 1 with a
  hint when `node` is not on the PATH); Git Bash runs `node bin/halugraph.js`. The self-contained server
  bundle runs on Windows Node, also one built on Linux (`scripts.test.ts` runs the bundle and the `.cmd`
  from an installed folder with a space and unicode in its path on Windows).

Exit codes: 0 normal shutdown, 1 usage/startup error (also `stop` when nothing is running), 3 already
running for this project (prints `halugraph: already running for <root> at <url> (pid <pid>)` on stderr and,
when `--open` applies, opens the browser at the running instance).

### 5.2 Instances — one per project, many per machine

* `util/instance.json`: `{pid, root, url, host, port, previewPort, socket, version, startedAt}`
  (`previewPort` *(M2)*; `null` in files of older servers).
* On start: if instance.json exists, its pid is alive and `GET /api/project` on its url answers with the
  same root within 1 s → already running (exit 3). Otherwise stale: delete instance.json and the socket file.
  *(M2)* The probe only ever contacts **this machine** (`isLocalUrl`): `localhost`, loopback / unspecified
  IP literals (also IPv4-mapped IPv6), addresses of local interfaces, and `os.hostname()` (also
  `<name>.local`) only when it resolves to local addresses. Other names are never resolved (the DNS query
  itself would leak); an instance.json naming a remote url (e.g. from a cloned repository) is stale and
  removed without any request. Consequence: a server started with `--host <other DNS alias>` is not
  recognized as running.
  (A live server that does not answer in time counts as stale, so a server **listens first** and writes
  instance.json afterwards.) Cleanup only ever deletes the two socket paths halugraph uses for that root,
  never a path read from the JSON — and never a Windows named pipe (it vanishes with its process); a socket
  file left by a WSL / POSIX run of the same folder is still removed. *(M4)* “The same root” compares the
  canonical roots case-insensitively on Windows (and falls back to comparing their real paths).
* Starts of one project are serialized by a lock file `<os.tmpdir()>/halugraph-<sha1(root)[0:12]>.starting.lock`
  (outside the project, so a commit cannot pick it up): two simultaneous starts yield one server and one exit 3.
  *(M4)* On Windows the root is lower-cased before hashing (`platform.ts` `rootKey`), so two starts that
  spell one folder in different letter case also share the lock.
* Ports: 4747, then +1 … +20 on `EADDRINUSE` unless the port is explicit (`--port`, `HALUGRAPH_PORT`) or 0
  (*(M4)* Windows: an answering port counts as busy, excluded ranges are skipped — §5.1).
  URL host: `0.0.0.0` → `127.0.0.1`, `::` → `[::1]`.
* Socket: `<root>/util/halugraph.sock`; if that absolute path is longer than 100 bytes, use
  `<os.tmpdir()>/halugraph-<sha1(root)[0:12]>.sock`. The socket is `chmod 0600`. A socket file that answers
  belongs to someone else, and any listen failure means TCP only (`socket: null`).
  *(M4)* **Windows**: the named pipe `\\.\pipe\halugraph-<sha1(rootKey)[0:12]>` (`rootKey` = the root
  lower-cased; `platform.ts` `pipePath`), recorded as `socket`. A pipe disappears with its process, so there
  is nothing stale to remove, no 100-byte rule and no chmod. Its access rules are Node's default pipe
  security (observed: `D:(A;;FR;;;WD)(A;;FR;;;AN)(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;<user>)`): Everyone and
  Anonymous may only open it for reading (`FR`), which cannot send a request or add a pipe instance; the
  user, SYSTEM and Administrators have full access — the counterpart of 0600. A Windows test reads the
  descriptor from a live pipe and fails on any other grant. Remote (SMB)
  clients are not rejected but face the same rules. A pipe name that is taken (pipe names are machine-global:
  another server for the folder, or a squatter) → TCP only (`socket: null`) with a log line. Consumers take
  the pipe name from instance.json and never compute it; the python client does not use it (TCP on Windows,
  §6.1).
* instance.json and the registry entry are written after listening and after the file watcher is ready.
* Registry: `$HALUGRAPH_HOME/instances/<sha1(root)[0:16]>.json` (same content). `halugraph list` prints
  live ones and prunes dead ones.
* Shutdown (SIGINT/SIGTERM/`POST /api/shutdown`): deliver `shutdown` events to blocked waiters, close the
  watcher, WebSocket and HTTP servers (API, unix socket and preview listener; busy connections forced after
  1.5 s), *(M5)* end every terminal's process tree (≤ ~2.2 s, in parallel; on Windows the orphan sweep is
  awaited until 2.8 s after it began; §11.2), *(M6)* end the MCP sessions (blocked `wait_for_event` calls
  get the `shutdown` event like HTTP waiters; requests in flight get ≤ 1 s to answer, then each socket is
  ended once flushed, destroyed after 1 s more; no new `/mcp` upgrades — §6.5), remove instance.json and socket
  (only while instance.json is still ours: same pid and url) and the registry entry. Must complete within
  3 s, and nothing may keep the process alive afterwards.

### 5.3 Transport & security

The same Express app is served over TCP (browser, tests) **and** the agent socket — the unix socket
(python client on Linux / macOS) or *(M4)* the Windows named pipe (Node-based consumers; the python client
uses TCP on Windows, §6.1). A WebSocket server is attached to the TCP server at `/ws`; *(M5)* the
terminal WebSocket `/ws/terminal/<id>` is attached to the TCP server only (§11.3). *(M6)* The MCP endpoint
— an HTTP upgrade at `/mcp` — is attached to the TCP server **and** the agent socket / pipe, never to the
preview listener (§6.5).

**Preview origin** *(M2)*. Generated apps (and every npm package they bundle) must not be able to call the
API, so builds are served by a **third listener** of the same process (`src/server/preview.ts`) on the
same host and its own port (§5.1 `--preview-port`) — a different origin. It serves only `GET`/`HEAD`
`/preview/<id>/…` and `/preview/latest/…` (§5.4), plus a small HTML index of the builds at `/` and
`/preview/`; it has no API, UI or WebSocket. Other methods → 405 JSON (`Allow: GET, HEAD`); anything else →
an HTML 404 page (a missing build or file links to the build's start page or the latest build, all builds
and halugraph; other paths link to the latest build and all builds). Every file served from a build carries
`X-Halugraph-Build: <id>` (the compile id of the build served — also for `/preview/latest/…`; `latest` only
when the `build/latest/` folder itself was used); every `GET` / `HEAD` response carries
`X-Content-Type-Options: nosniff`. The same Host / Origin checks as the API apply (403 bodies are JSON). `ProjectInfo.previewBaseUrl` is `http://<host>:<previewPort>/preview/`
(`0.0.0.0` → `127.0.0.1` like `url`). All builds of a project share this one origin (they can read each
other's localStorage); different projects run on different ports.

* Mutating requests (POST/PUT/PATCH/DELETE) must have `Content-Type: application/json` (parameters
  ignored), even with an empty body → else 415. A bodiless DELETE with that header is fine.
* If an `Origin` header is present it must be `http://` + `localhost` / `127.0.0.1` / `[::1]` / the
  configured host **on the server's port**, or equal the request's `Host` header (a same-origin page behind
  a proxy such as the Vite dev server), or be listed with `--allow-origin` → else 403. `null` / opaque
  origins are refused. No CORS headers are ever sent.
* `Host` header (TCP only) must name `localhost`, `127.0.0.1`, `[::1]` or the configured host → else 403
  (DNS-rebinding guard). Only the hostname is compared, not the port. When bound to all interfaces
  (`0.0.0.0` / `::`), any IP literal is accepted, never a DNS name. A request counts as a unix-socket
  request only when the listening server's address is a path — a unix socket or *(M4)* a Windows named
  pipe (fails closed).
* *(M2)* **Fetch Metadata**: a browser request made by a page of another origin without CORS (`<img>`,
  `<script>`, `fetch(…, {mode: 'no-cors'})`: no `Origin` header, `Sec-Fetch-Site: same-site | cross-site`
  and a `Sec-Fetch-Mode` other than `navigate` / `nested-navigate`) → 403. The preview origin (same host,
  another port) is *same-site*, so a generated app cannot even fire GETs at the API; links and frames that
  navigate to the UI still work, and clients without Fetch Metadata (curl, the python client) are
  unaffected.
* *(M2)* Every response of the main listener (API, UI, redirects) carries
  `Cross-Origin-Resource-Policy: same-origin` (the preview listener does not); UI responses also carry
  `Content-Security-Policy: frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN` (no clickjacking of
  the UI from a preview or any other page).
* WebSocket upgrades get the same Host / Origin checks (403) and exist only at `/ws` and *(M5)*
  `/ws/terminal/<id>` (else 404). Requests and upgrades from the preview origin fail the Origin check
  (another port) → 403.
* The **preview listener** passes the same Host / Origin check against its own port, so a build's page
  loads its module scripts, `crossorigin` stylesheets, fonts and `crossorigin` images (which carry `Origin`)
  from its own origin.
  *(M7)* In hosted mode it also admits the project's public preview origin (the origin of
  `hosted.previewBaseUrl`, §13.7), the origin a browser sends from the preview page; the API, the WebSockets
  and MCP never admit it.
* *(M6)* **The MCP upgrade** (`GET /mcp`, `Connection: Upgrade`, `Upgrade: halugraph-mcp`, §6.5) is for
  agents only. It passes the same Host / Origin check (`checkUpgrade`, 403) and, on top, refuses **any**
  request carrying an `Origin` header — even the UI's own — or any `Sec-Fetch-Site / Mode / Dest / User`
  header (403), on TCP and on the agent socket alike (a browser cannot send a custom `Upgrade` anyway).
  Not `GET` → 405, another `Upgrade` protocol → 400, shutting down or more than 64 connections → 503, each
  refusal `{error, hint}` JSON with `Connection: close`. On the agent socket `/mcp` is the only upgrade
  (anything else → 404); the preview listener has none (its 404 page). A connection that sends no
  `initialize` within 60 s is closed; a line over 11 MB is refused (§6.5). A plain request to `/mcp`
  without the upgrade gets 426 (§5.4).
* *(M5)* **Terminals** (§11.4) are code execution by design and get more on top: on only for a loopback
  bind (or with `--allow-remote-terminal`), TCP only (404 on the agent socket / pipe), a per-start secret
  token (a `<meta name="halugraph-terminal-token">` in every UI page served over TCP, `Cache-Control:
  no-cache, no-store`; the header `x-halugraph-terminal-token` / `?token=`; 403 without it), 503 with the
  reason while unavailable. The token stops other web pages, not local processes that can reach the port.
* *(M3)* **The one exception** is the attachment upload `PUT /api/assets` (§12; matched like the router:
  any case, a trailing slash): its body is the raw file, with any well-formed content type that is **not**
  CORS-safelisted (`application/octet-stream` or the file's own type, `application/json` included).
  `text/plain`, `multipart/form-data`, `application/x-www-form-urlencoded`, a missing or malformed type →
  415 with a hint. Such a request from another origin needs a preflight, which the server refuses like any
  other (403, no CORS headers). The JSON parser skips it; the Host / Origin / Fetch Metadata checks apply
  unchanged.
* *(M4)* **One name per served file.** On Windows one file has several names: an 8.3 short name
  (`.gitignore` is also `GITIGN~1`, enabled on the system drive by default), streams (`x.html::$DATA`,
  `x.html:hidden`), trailing-dot / trailing-space aliases (`index.html.`), device names (`NUL`, `con.txt`)
  and junctions leading elsewhere. The two static file servers that hide files by name — the preview
  listener (dotfiles hidden) and the UI build — therefore serve a file on Windows only when its real
  on-disk path (`realpath.native`, links resolved) relative to the served folder equals the requested path,
  ignoring letter case, and never for a segment with `:`, a trailing dot or space, or a device name (`CON`,
  `CONIN$`, `CLOCK$` …): the preview answers its 404 page, the UI falls through to its usual non-file
  handling (`src/server/staticGuard.ts` `isCanonicalRequest`). Traversal, NUL bytes and malformed
  escapes never pass on any platform; on POSIX, names are exact. *(M7)* On every platform a file — and a
  folder's `index.html` — is served only when its real path is inside the real path of the served folder
  (links inside a build stay usable, links out of it serve nothing; §13.8 Symlinks). `/api/assets/<file>` needs no guard: it serves only
  content-address names from its own listing (8.3, stream, trailing-dot and case variants are 404s, tested
  on Windows).
* *(M3)* Served attachments (`GET /api/assets/<file>`) carry `X-Content-Type-Options: nosniff` and — for
  everything except raster images, audio, video and fonts — `Content-Security-Policy: sandbox;
  frame-ancestors 'self'`, so an SVG / HTML / PDF attachment never runs script on the UI origin (§12).
* JSON request bodies are limited to 10 MB (→ 413). *(M3)* Attachment uploads are limited to
  `--max-attachment-mb` (default 50 MB → 413, checked by `Content-Length` before reading and while
  streaming; the refused body is drained for at most 10 s with `Connection: close` — *(M4)* before the 413
  is sent, §12). Unknown `/api/*` routes → 404 JSON (`{error, hint}`); other
  unknown non-UI paths → 404 JSON.
* Requests carrying header `x-halugraph-client: agent` mark agent activity (presence `lastSeen`) once the
  agent introduced itself with `hello` or `wait` (§6.4).
* Errors are `{error, hint?}` with the status of the failure (400 invalid input, 404 unknown entity, 409
  wrong state / conflict, 413, 415, 500 internal or git failure; *(M3)* 507 disk full while storing an
  attachment; *(M7)* 507 also for ENOSPC / EDQUOT on any write — graphs, node types, `.hlg`, a save's commit,
  the seed copy — with the hint "the disk is full", §13.5). *(M7)* `ApiError.code` may name a
  machine-readable reason (the git routes' `GitErrorCode`, §13.8).
* *(M7)* **A full disk** (`ENOSPC` / `EDQUOT`, also in a failed git command's message — "No space left on device",
  "Disk quota exceeded") → 507 `{error, hint}`, the hint starting with "the disk is full" (free space: old
  compiles, unused attachments, files and projects): a graph / node type / `.hlg` write or delete → `cannot write
  <file>: the disk is full (ENOSPC)`; a save whose commit fails → `files were saved, but the git commit failed: the
  disk is full`; anything else no module mapped (e.g. a compile's snapshot) → `the disk is full: <message>`. The
  seed copy runs after `POST /api/compile` answered, so it cannot answer 507: its `seed-copy-failed` warning
  then reads `the disk is full (<message>)` (§5.6).

### 5.4 HTTP API

All JSON. Names with slashes are passed as query params (`?name=synth/voice`); a query parameter may appear
only once. Invalid names → 400. Missing files → 404. Long-poll seconds (`wait`, `timeout`) are numbers
clamped to [0, 3600] (non-numbers → 400). See `src/shared/api.ts` for request/response types; shapes the
contract left open are given here.

| Method & path | Who | Semantics → response |
|---|---|---|
| `GET /api/project` | any | ProjectInfo (*(M4)* with `platform` = the server's `process.platform`, as in every ProjectInfo: the state, the WebSocket state, the `hello` answer) |
| `GET /api/state` | UI | full ServerState (refreshes the cached HEAD first; *(M3)* with `assets`, re-listed first) |
| `GET /api/all` | UI | `hlg` + every graph + node type (parsed + text + diagnostics); `.hlg` defaults when missing; *(M3)* `assets` |
| `GET /api/graphs`, `GET /api/nodes` | any | `{graphs: EntryInfo[]}` / `{nodes: (EntryInfo & {category})[]}` (sorted by name) |
| `GET/PUT/DELETE /api/graph?name=` | any | read → GraphResponse / write (no commit) → the fresh GraphResponse + `created`, `changed` (`PutGraphResponse`) / delete → `{deleted: files}` (404 when nothing was deleted). Writes and deletes broadcast `files` (§5.5) |
| `GET/PUT/DELETE /api/node?name=` | any | same for node types (NodeResponse) |
| `POST /api/save` | UI | delete listed, write graphs/nodes given, merge a (partial) `hlg` into `.hlg`, commit (§5.5) → SaveResponse. Default message `Save: <summary>` (e.g. `Save: graphs main, synth/voice; nodes ui/slider`). Nothing changed → `commit: null`. Broadcasts `saved`. |
| `GET /api/history?limit=` | UI | `{commits}` — git log (default 50, at most 1000) |
| `GET /api/validate[?graph=]` | any | `{diagnostics}` — yaml + server + validator diagnostics from disk; with `graph` narrowed to that graph's closure (§5.6); invalid graph name → 400, unknown → 404 |
| `GET /api/resolved?name=[&compile=]` | agent | `resolveProjectGraph` from disk or from the compile's snapshot (404 when the graph or snapshot is missing); *(M3)* attachments with file facts from `assets/` or the snapshot's `input/assets/`, invalid paths left out (§12) |
| `PUT /api/assets?name=` | UI | *(M3, §12)* the raw file bytes (the §5.3 exception) → `AssetUploadResponse` `{file, sha256, size, mime, width?, height?, duration?, existed}`; the same bytes → the same file (`existed: true`). `name` missing / blank / repeated → 400, over 1024 characters → 400; over the limit → 413; a safelisted, missing or malformed content type → 415; disk full → 507. Broadcasts `state` |
| `GET /api/assets` | UI, agent | *(M3)* `AssetListResponse` — every content-addressed file in `assets/`, sorted, with `referencedBy` (graph, node, attachment name) from the graphs on disk |
| `GET` / `HEAD /api/assets/<file>` | UI, agent | *(M3)* the bytes of a listed file (a regular file directly in `assets/`; anything else, any traversal spelling, a symlink → 404; a malformed escape → 400): sniffed `Content-Type` (text / JSON with `charset=utf-8`), `nosniff`, `Content-Security-Policy: sandbox; frame-ancestors 'self'` except for raster images / audio / video / fonts (`frame-ancestors 'self'` only), `ETag: "<sha256>"`, `Cache-Control: private, max-age=31536000, immutable`, `Content-Disposition: inline` with the original name; Range (206 / 416), `If-None-Match` (304). Error answers are JSON with `Cache-Control: no-store` and none of the asset's headers |
| `POST /api/assets/cleanup` | UI | *(M3)* `{files?}` → `AssetCleanupResponse {removed, commit}`; omitted = every unreferenced file. Non-list / non-asset path → 400; unknown → 404; referenced → 409 `<file> is still used` (hint: graph, node, attachment); mentioned by a graph file with errors / an ignored graph file → 409 `<file> may still be used` (hint: that file); nothing is deleted on an error. Tracked removals are committed alone (`Clean up unused attachments: <names>`) and broadcast as `saved` + `state` |
| `POST /api/compile` | UI | request a compile (§5.6; `graph` missing, `null`, `""` or blank → the main graph) → `{compile}` at once — *(M2 addendum)* while the previous compile's app is being copied into it the record carries `preparingFrom`, and the agent's `compile` event follows when the copy has ended |
| `GET /api/compiles` | any | `{compiles}` newest first |
| `POST /api/compile/cancel` | UI | `{id}` → `{compile, cancelled}` (§5.6) |
| `DELETE /api/compiles/<id>` | UI | *(M2 addendum)* delete a finished compile (§5.6 “Deleting compiles”): `agents/compiles/<id>/`, `agents/compiles/build/<id>/` and its record → `{deleted, removed}` (`CompileDeleteResponse`; `removed` = the project-relative folders that existed); the compile's server / agent diagnostics are cleared; broadcasts `state`. Unknown or malformed id → 404. 409 with a hint for: a queued (also preparing), running or finishing compile; the build served as `latest`; a compile whose app is being copied into a new compile, or that a compile request in flight has just chosen as `previous`; the `previous` of a queued or running compile (its agent compares against it); a compile already being deleted |
| `POST /api/compile/start` / `progress` / `done` | agent | compile lifecycle (§5.6) → `{compile}` |
| `POST /api/agent/hello` | agent | presence connected (+name) → `{project, instructions, pendingEvents}` |
| `POST /api/agent/wait` | agent | long-poll next event (§6.2), `{timeout}` seconds (default 540) → AgentEvent |
| `GET /api/agent/events` | any | `{events}` — peek queue |
| `POST /api/agent/message` | UI | `{text, context?}` → queue a `message` event; also appended to log with source `user` → `{event}` |
| `POST /api/agent/notify` | agent | toast + notification history → `{notification}` |
| `POST /api/agent/status`, `DELETE /api/agent/status/:key` | agent | upsert → `{status}` / remove → `{removed}` (200 also for an unknown key) |
| `POST /api/agent/log` | agent | append to the agent log → `{entry}`; *(compile updates)* while the agent works on a compile the entry carries `compileId` (§6.4) |
| `GET/POST/DELETE /api/diagnostics`, `DELETE /api/diagnostics/:id` | agent/UI | errors window entries reported by the agent: list / add → `{diagnostics}`; `DELETE [?compileId=]` → `{removed: n, diagnostics: remaining}`; dismiss one → `{removed}` (200 also for an unknown id) |
| `GET /api/dialogs` | any | `{dialogs}` — the open dialogs |
| `POST /api/dialogs`, `GET /api/dialogs/:id?wait=`, `DELETE /api/dialogs/:id` | agent | dialogs (§6.3) → `{dialog}` |
| `POST /api/dialogs/:id/answer` | UI | answer → `{dialog}` (action must be one of the dialog's actions → else 400; not open → 409; unknown → 404) |
| `POST /api/shutdown` | CLI | graceful stop → `{ok: true}` |
| `GET /api/terminals` | UI | *(M5, §11.3)* `{terminals}` (`TerminalListResponse`). Like every terminal route: TCP only (agent socket / pipe → 404), the terminal token (`x-halugraph-terminal-token`; missing / wrong → 403), 503 with the reason while terminals are unavailable |
| `POST /api/terminals` | UI | *(M5)* `{shell?, cols, rows}` → `{terminal}` — a shell session in the project root. Size outside 1…1000, unknown / unavailable shell → 400; more than 8 running sessions → 409; unavailable or shutting down → 503. Broadcasts `state` |
| `DELETE /api/terminals/<id>` | UI | *(M5)* kill the session's whole process tree, then `{deleted: id}`; its WebSockets close with 1000; unknown → 404. Broadcasts `state` |
| `GET /api/agents/available[?refresh=1]` | UI | *(M5, §11.6)* `{agents: AgentCliInfo[]}` — `claude` / `codex` on the server's PATH with version, `outdated`, `hint`; cached ~10 s (`refresh` = `1`, `true` or empty looks again); `Cache-Control: no-store`. TCP + token only: works while terminals are unavailable |
| `POST /api/agents/launch` | UI | *(M5)* `{agent, cols, rows}` (`cols` and `rows` 1…1000 like a session, else 400) → `{terminal}`: an agent session typing `<cli> "Read AGENTS.md and strictly follow it."` into the default shell; CLI missing / outdated (re-checked without the cache) → 409 with the install / update command as hint; then the session's 409 / 503 |
| `GET /api/activity` | supervisor | *(M7, §13.4)* `ActivityResponse`: `lastIoAt` (terminal input / output, ≤ 10 s stale, §11.2), `lastAgentActivityAt` (an agent request other than `hello`, `ping`, `wait`, `list_events`, `wait_for_event`, over the client or MCP — client: any request with `x-halugraph-client: agent` except `POST /api/agent/hello`, `POST /api/agent/wait`, `GET /api/agent/events`, `GET` / `HEAD /api/project`; MCP: any `tools/call` except `hello`, `wait_for_event`, `list_events`; protocol requests never), `compileActive` (a queued or running compile), `uiClients` (open `/ws` connections); cheap, `Cache-Control: no-store`, no broadcast |
| `GET /api/git/remote` | UI | *(M7, §13.8)* `GitRemoteInfo`: branch (null when detached), head, `repoRoot` / `nested` (§2.2), remote (the branch's upstream remote, else `origin`), url (credentials stripped), upstream (the configured upstream, else `<remote>/<branch>` when that ref exists), ahead / behind against it (no fetch), uncommitted files (tracked changes and untracked files, the whole repository), the last push of this server; `no-store`. Not a repository → nulls and `uncommitted: 0`. Hosted mode without a remote but with `refs/remotes/github/<branch>`: remote `github`, upstream `github/<branch>`, url null |
| `POST /api/git/remote` | UI | *(M7)* `{url, name?}` → `GitRemoteInfo`: adds the remote (default `origin`); accepted and refused URLs in §13.8 (refused, a bad name or a non-object body → 400); a remote of that name exists → 409; no repository → 409 `no-git`; hosted mode → 409 `no-target` (the hint names the dashboard) |
| `POST /api/git/push`, `POST /api/git/pull` | UI | *(M7)* `{asNewBranch?}` / `{}` → **202** `GitOperation` (`running`); synchronous refusals 409 `ApiError` with a `GitErrorCode` (`no-git`, `no-remote`, `detached-head`, `nothing-to-push` (no commits), `busy`, `dirty` (pull: tracked changes; untracked files do not count), `no-target` (hosted mode without a git remote of its own)); a bad body → 400. Hosted mode only, TCP loopback peer only (else 403; outside hosted mode 400): pull also takes `{bundle, branch}` — an absolute path to a regular file and a branch passing `isValidBranchName` (else 400); every object of the bundle is checked by fsck (through a quarantine repository: git ≤ 2.47 does not fsck a fetch from a bundle file) before it lands in `refs/remotes/github/<branch>` (§13.8) |
| `GET /api/git/operations/<id>` | UI | *(M7)* `GitOperation` (`running` / `done` with `result` / `failed` with `{code, message, hint}`; messages never carry credentials); kept 1 h after it ends; unknown or malformed → 404; `no-store`. Server shutdown ends a running git's process tree (the operation fails) |
| `GET /mcp` (`Connection: Upgrade`, `Upgrade: halugraph-mcp`) | agent (the relay) | *(M6, §6.5)* the MCP endpoint on TCP and the agent socket / pipe, never the preview origin: `101 Switching Protocols` (`Upgrade: halugraph-mcp`), then MCP's stdio framing — one JSON-RPC message per line — both ways. Refusals (§5.3): 403 (Host / Origin, or any `Origin` / `Sec-Fetch-*` header), 405 (not GET), 400 (another protocol), 503 (shutting down, more than 64 connections), each `{error, hint}`. Without the upgrade (any method, after the §5.3 checks) → **426** Upgrade Required with `Upgrade: halugraph-mcp` and `{error, hint}` naming the relay |
| `GET /preview/<id>/…` | browser | *preview origin* (§5.3): static files of `agents/compiles/build/<id>/`; `index.html` for directories; `/preview/<id>` redirects to the slash form; dotfiles hidden; `Cache-Control: no-cache`; traversal-safe; an HTML 404 page for an invalid id or a missing build / file. `latest` serves `build/<id>/` of the compile that succeeded **last** (by `finishedAt`, ties → the later id) directly, so it never 404s while `build/latest/` is being replaced; the `build/latest/` folder only when no such record or folder exists. *API origin*: `GET`/`HEAD /preview*` → 302 to the same path and query on the preview origin, keeping the host name the browser used (a UI opened as `localhost` or by a LAN address is not sent to 127.0.0.1); other methods → JSON 404; *(M7)* hosted mode: 302 to the project server's own preview listener (the origin of `ProjectInfo.hosted.localPreviewBaseUrl`, whatever the Host) — only clients inside the workspace reach this listener; the gateway answers a browser's `…/preview…` itself (§13.7 Preview access) |
| `GET /` and other non-API paths | browser | the UI (`dist/ui`, SPA fallback to index.html for one-segment paths **without** a file extension — a missing `/assets/x.js` stays 404; a deeper extensionless path such as `/a/b` → 302 `/` keeping the query, because the UI loads its assets relative to the page; `/api`, `/preview`, `/ws` never fall back; *(M6)* `/mcp` answers 426, above). If no UI build is found, a small HTML page (status 200) saying “UI not built — run npm run build”, at any such path. *(M5)* Over TCP the page (`/`, `/index.html`, the fallback, the “UI not built” page) carries the terminal token as `<meta name="halugraph-terminal-token">` and `Cache-Control: no-cache, no-store` (§11.4); over the agent socket / pipe it never does |

`PUT /api/graph` / `PUT /api/node` take `{graph}` / `{nodeType}` (an object, coerced and written
canonically) or `{text}` (raw YAML written verbatim; text wins when both are sent). Raw text is rejected
(400 naming the code and line) only when its parse diagnostics contain an **error**; warnings do not block.
Identical content is not rewritten. A folder occupying the file path → 409.

*(M2)* **Case-only name collisions → 409.** Creating a graph or node type (by `PUT` or in a save) whose
name — or one of its folders — differs only in letter case from an existing one of the same kind
(`Synth/x` next to `synth/voice`, `Main` next to `main`) is refused with 409 and a hint naming the existing
spelling: such names are the same file on macOS / Windows. Graphs and node types are separate namespaces;
names deleted in the same save do not count, so a case-only rename (delete `Main` + write `main` in one
save) works; two new names in one request that differ only in case also collide. The check and the write
are atomic: `PUT` / `DELETE` of graphs and node types run under the store's save lock (an agent's `PUT`
waits while a save's git commit runs). The UI refuses the same names earlier (§7.2).

*(M4)* **Names Windows cannot store → 400.** Creating a graph or node type (by `PUT` or in a save) whose
name has a reserved device segment or a segment ending in a dot (§3.2 “Portable names”) is refused on
every platform, before anything is written: `{error: 'graph name "con" cannot be used: "con" is a reserved
device name on Windows', hint: 'Such names break the project on Windows …'}` (`node type name …` for node
types). Existing files with such names stay readable, writable and deletable. Graph / node type names are
looked up by their exact spelling (§3.2): on a case-insensitive disk `GET` / `DELETE` of `Main` when only
`main.yml` exists → 404 / nothing deleted.

*(M4)* **A file another program holds.** Writes and deletes of graphs, node types and `.hlg` (PUT, DELETE,
save) retry on Windows while another program holds the file for a moment (§10 Filesystem). When it is still
held after the retries (EBUSY; on Windows also EPERM / EACCES) → 409 `cannot write graphs/main.yml: another
program is holding the file (EBUSY)` (`cannot delete …` for deletes) with the hint “Close the program that
has it open (an editor, a sync client such as OneDrive or Dropbox, a virus scan), then try again.” On POSIX,
EACCES / EPERM → 500 `… permission denied` and EROFS → 500 `… the project is on a read-only file system`,
each with a hint (before M4 these were 500 “internal error”). A file with the Windows read-only attribute
is replaced like a POSIX 0444 file (§10).

*(M2)* Responses the contract left open are typed additively in `src/shared/api.ts` (`PutGraphResponse`,
`PutNodeResponse`, `DeleteEntityResponse`, `CompileCancelResponse`, `CompileDeleteResponse`, `AgentMessageResponse`, `LogResponse`,
`StatusDeleteResponse`, `DiagnosticsClearResponse`, `DiagnosticDismissResponse`, `DialogListResponse`,
`ShutdownResponse`; *(M3)* `AssetUploadResponse`, `AssetListResponse`, `AssetCleanupRequest`,
`AssetCleanupResponse`; *(M5)* `TerminalListResponse`, `TerminalCreateResponse`, `TerminalDeleteResponse`,
`AgentsAvailableResponse`, `AgentLaunchResponse`); `http.ts` / `assetRoutes.ts` / `terminal/routes.ts` /
`terminal/agents.ts` check their responses against them (`satisfies` or a typed body).

Agent diagnostics (`POST /api/diagnostics {diagnostics: DiagnosticInput[]}`): all inputs are validated
first (400, nothing added); defaults `code: agent-report`, `severity: error`; ids `agent:<12 hex>`; a port
given by name gets its index from the graph on disk, `port.index = -1` meaning unknown (graph, node or port
not found — use `port.name`); at most 1000 kept.

WebSocket `/ws` (server → UI only; client messages are ignored): every state change (statuses,
diagnostics, dialogs, compiles, presence, notifications, log, queue size, head) broadcasts
`{type:'state', state}` (coalesced: at most one broadcast per 50 ms, the state built at send time). New
notifications additionally broadcast `{type:'notification'}`; *(M3)* `state.assets` carries the asset
listing (re-read on upload, clean-up and external changes in `assets/`); compile record changes broadcast
`{type:'compile'}`; saves broadcast `{type:'saved', commit, message}`; file changes broadcast
`{type:'files', changes}` (§5.5); a new client receives `{type:'state'}` immediately on connect. A deleted
compile disappears with the next `{type:'state'}` (there is no removal message). Clients that miss a
heartbeat ping (every 30 s) are dropped. *(M5)* `state.terminals` lists the terminal sessions (oldest
first, exited ones until deleted) and every session change schedules a broadcast; the terminal WebSocket
`/ws/terminal/<id>?token=…` is separate (§11.3).

### 5.5 Files, watching, saving

* The server owns reads/writes of `graphs/`, `nodes/`, `.hlg`; writes are atomic (write temp + rename; temp
  names use at most 40 characters of the file name) and never escape the project. *(M4)* On Windows the
  rename (and mkdir / unlink) is retried while another program holds the file (§10 Filesystem).
* chokidar watches the project root filtered to `graphs/**`, `nodes/**` and `.hlg` (so the folders may be
  deleted, re-created or not exist yet; dotfiles other than `.hlg`, temp files, other extensions and invalid
  names are ignored) and broadcasts `{type:'files', changes}` (coalesced within 100 ms of the first change:
  add+change → add, add+unlink → dropped, unlink+add/change → change). On Linux a project on a network /
  VM file system (`9p` e.g. WSL2 `/mnt/c`, `drvfs`, `nfs`, `cifs`, `smb`, `sshfs`, `vboxsf`, `prl_fs`) is
  **polled**, because native events never arrive for edits made on the other side. *(M2)* `--poll` /
  `--no-poll` / `HALUGRAPH_POLL` force polling on or off (auto-detection reads `/proc/mounts` on Linux);
  when polling, the CLI prints why (`halugraph: watching files by polling (<why>)`). *(M4)* On Windows a
  project on a UNC path is polled: a network share (`\\server\share\…`, also a mapped drive letter,
  which resolves to one — `the project is on a unc file system`) or WSL (`\\wsl$\…`,
  `\\wsl.localhost\…` — `… on a wsl file system`); drive paths and subst drives use native events
  (`watcher.ts` `windowsPollingReason`).
  *(M3)* Files directly in `assets/` (not dot / temp files, not sub-folders) are watched too. They produce
  no `files` message: a change (debounced like the others) makes the server re-read the asset listing and
  broadcast `state` when it changed.
* **Echo suppression**: watcher events caused by the server's own writes are not broadcast. *(M2)* Every
  own write (or delete) of a path within the last 2 s counts (at most 16 per path), so a read that lands
  between two quick server writes (PUT → PUT → DELETE) is no phantom change. A suppressed echo is re-read
  once after 80 ms, and that re-check (and the delete check) compares with the server's **latest** own
  write only (`isLatestOwnWrite`), so a real external revert to earlier content, or an external delete
  right after the server re-created a file, is still reported. An outside change the watcher **reported**
  ends the echo of every own write before it: per path the watcher keeps the store's `ownWriteVersion` at
  its last report, and a read (or a delete) counts as an own write only when the server wrote the path
  after that — so the UI saving A, the agent writing B, then `git checkout` / the agent's undo putting A
  back within the window is reported (it was taken for the save's echo, and the UI kept showing B). Own writes are recorded before the file
  changes; a re-check that fires while one is in flight waits for it (`isWriting`), and one whose read
  overlapped an own write reads again (`ownWriteVersion`), so an in-progress or just-landed server write
  is never reported as a change. Writes through the API (`PUT`/`DELETE` `/api/graph|node`, e.g. by the
  agent, over TCP or the socket) broadcast exactly one `files` message each themselves; a save broadcasts
  `saved` instead.
* Listing: files are found recursively; a path that is not a valid name → `invalid-file-name` (ignored);
  `x.yml` + `x.yaml` → `duplicate-file` (the non-preferred one ignored); a missing `.hlg` → `missing-hlg`;
  unreadable files → `read-error` (codes in Appendix A.3).
* **Save** (`POST /api/save`): the whole request is checked first (names, shapes, no folder in the way of a
  written file, case-only collisions §5.4) → 400 / 409 with nothing written. Then deletes (a name that is
  both written and deleted is kept, with its extension) **before** writes — so a case-only rename cannot
  delete the file it just wrote on a case-insensitive disk — then writes of changed files only, `.hlg`, and
  the commit. *(M2)* `hlg` may be partial (`SaveRequest.hlg: Partial<HlgFile>`): the given fields are merged
  into the existing `.hlg` (a field set to `undefined` counts as not given, `null` clears it, a given
  `extra` replaces the file's), unknown keys are kept. Saves are serialized, so
  each commit holds exactly its own files. An empty request `{}` is valid (it commits pending changes on
  disk, e.g. agent edits; message `Save`). The default message lists `graphs …; nodes …; deleted graphs …;
  deleted nodes …; project settings` (each list capped at 8 names, `(+N more)`). `written` / `deleted` list
  only real changes. A git failure → 500 after the files were written.
* *(M3)* **Attachments in a save** (§12): the commit includes the `assets/` files the graphs on disk
  reference (matched conservatively: another Unicode form or case counts; a file a graph file with YAML
  errors or an ignored graph file mentions by its `<hash16>-` prefix counts too). Uploads that no graph on
  disk references are left untracked (`Git.commitAll({leaveUntracked})`: staged by `git add -A`, then
  dropped from the index again with `git rm --cached`; a file git already tracks is never dropped), so
  tracked assets stay tracked until *Clean up unused attachments*; a tracked asset deleted from disk is
  committed as deleted. A save pauses the placement of finished uploads while it lists the unreferenced
  files and commits, so an upload that lands meanwhile is never committed by it. A graph that references a
  missing file is still saved. Upload temp files live in `agents/tmp/` (git-ignored); those of servers that
  no longer run are removed at start.
* **Git** (`execFile`, never a shell; 60 s timeout per call): `git add -A -- .`, commit only when something
  is staged. *(M4)* Every call passes `-c core.safecrlf=false -c core.longpaths=true -c core.quotepath=false`
  (`git.ts` `PORTABLE_CONFIG`): a user's `core.autocrlf=true` + `core.safecrlf=true` (common on Windows)
  would make `git add` of an LF file fatal, Git for Windows needs `core.longpaths` for paths over 260
  characters, and unicode names stay unquoted. The project's `.gitattributes` keeps text files LF in the
  repository and the working tree whatever `core.autocrlf` says (§10). The pathspec `-- .` limits `add` to the project folder always, and `commit` / `log` too when the
  project is **nested** in a larger repository (a nested project never commits what the user staged
  elsewhere). At the repository's top level `commit` / `log` run without a pathspec, so a save also
  concludes an in-progress merge and history shows every commit. `-c user.name=halugraph` /
  `-c user.email=halugraph@localhost` are added only for the missing half of the identity (an `EMAIL`
  environment variable counts as configured). Hooks and signing settings are respected (a failure → 500).
  *(M2)* Files the store deleted since its last successful commit (by saves or direct `DELETE`s) are first
  dropped from the index (`git rm --cached --ignore-unmatch`), so a case-only rename is recorded under
  `core.ignorecase` (the macOS / Windows default), where `git add -A` alone would skip the new spelling
  as already tracked. (The list lives in memory; it does not survive a restart.)
  Commits are serialized per project and retried (~4 s) while another process holds `.git/index.lock`.
  Git missing → startup error with a clear message.

### 5.6 Compile pipeline (server side)

`POST /api/compile {graph?}`:
1. graph defaults to `.hlg` main (also for `null`, `""` or a blank string); unknown or invalid graph → 400
   (the hint lists the graphs); no graph and no `.hlg` → 400.
2. `id` = local time `YYYYMMDD-HHMMSS` (+`-2`, `-3`… if the folder exists; unique under concurrent
   requests via an exclusive `mkdir`).
3. Snapshot: copy `.hlg`, `graphs/`, `nodes/` (without dotfiles / temp files) into
   `agents/compiles/<id>/input/` (the compile input, same timestamp as the other folders).
   *(M3)* Then the attachment files referenced by the compiled graph and the graphs it calls go to
   `input/assets/` (§12): content-addressed paths and regular files only (never through a symlink), each
   once, cloned where the file system can and keeping their modification time (so the file-facts cache is
   reused). `<paths.input>/<attachment file>` is then the file. A missing file is not copied and shows up
   as `missing-attachment` in the event's diagnostics (the snapshot is validated against its own
   `input/assets/`).
4. Record `agents/compiles/<id>/compile.json` (CompileRecord, state `queued`, `commit` = HEAD sha or null).
5. Validate the snapshot; queue a `compile` event (CompileEvent) with `paths`, diagnostics, `previous`
   *(M2 addendum: the succeeded compile of the same graph that finished last, else the succeeded compile
   of any graph that finished last — the build `/preview/latest/` serves; “last” means by `finishedAt`,
   ties → the build in `build/latest`, else the newer id)*, `seededFrom` (below) and `previewUrl`
   (`/preview/<id>/`, a path on the preview origin — resolve it with `new URL(previewUrl, project.previewBaseUrl)`), and explicit
   `instructions` (§6.2), which give the absolute preview URLs on the preview origin (*(M3)* and, when the
   graph has attachments, how to handle references and embeds).
   The diagnostics are **narrowed** to the compiled graph's closure: the graph, the graphs it calls through
   subgraph nodes (transitively), the node types they use, and project-level ones.
   *(M2 addendum)* When `agents/compiles/<previous>/app/` exists, that app is first copied into the new
   compile's `app/` and the event is queued only when the copy has ended (“Seeded compile folders” below).
6. When no agent is connected, a warning notification tells the user to start one
   (`cd <root> && claude`, then “Read AGENTS.md and strictly follow it.”). *(M4)* The command is
   `startAgentCommand` for the shell halugraph was started from, like the fourth startup line (§5.1): on
   Windows `cd /d "<root>" && claude`, `Set-Location -LiteralPath '<root>'; claude` or `cd '/c/…' && claude`.

State machine (unknown / malformed id → 404; a transition not listed → 409 with a hint):

| call | from | result |
|---|---|---|
| `compile/start` | queued (running: no-op) | running + `startedAt` |
| `compile/progress {text, progress?}` | queued / running | running (a queued compile starts); `progress` clamped to [0, 1], non-number → 400 |
| `compile/done {status: succeeded}` | queued / running | requires `agents/compiles/build/<id>/index.html` (else 400 with a hint); `build/latest/` is replaced by a copy of `build/<id>/`; `previewUrl` set |
| `compile/done {status: failed}` | queued / running | failed |
| `compile/done` | cancelled | 200, state stays cancelled |
| `compile/done` with the same status | succeeded / failed | no-op (idempotent retry, no second notification); another status → 409 |
| `compile/start` / `progress` | cancelled / finished | 409 (“compile <id> was cancelled”, with a hint to run `tools/cmd/halugraph-client wait` / “already finished”) |
| `compile/cancel` | queued / running | cancelled (`cancelled: true`); otherwise `cancelled: false` and nothing is queued |

* **Cancel** queues a `cancel` event, and when the compile's `compile` event has not been delivered yet it
  is **withdrawn** from the queue (the agent never sees a compile that was cancelled while queued).
* While `done(succeeded)` copies the build into `build/latest` the compile is *finishing*: a cancel returns
  `cancelled: false` (a cancelled compile never ends up in `latest`), and a concurrent `done` waits and is
  judged against the final state. A failed copy leaves the compile running.
* The **`compile` status** (key `compile`) is derived after every compile route, and when a preparation
  ends, from the oldest active compile: running → its progress text (or `Compiling <graph>…`) with its
  progress value; else one being prepared → `Preparing <id> from <previous>…`; only queued → `Waiting for
  agent…`; none → removed (also after a failure).
* Notifications: success titled `Compiled <graph>` with `Build <id> ready[ — summary]`; failure titled
  `Compile of <graph> failed` with `Build <id> failed[: summary]` (so the agent does not notify again).
* *(compile updates)* The server's log lines about a compile — `Compile <id> of <graph> requested`,
  `… prepared: app copied from …`, the seed-copy warning, `… cancelled by the user`, `Build <id> ready …` /
  `failed …` — carry `LogEntry.compileId`, so the Agent panel shows them with the agent's updates (§6.4,
  §7.5); `Compile <id> deleted` stays an ordinary line. Nothing about updates is written to `compile.json`.

**Seeded compile folders** *(M2 addendum, implemented: `src/server/seedCopy.ts`, `CompileManager` in
`src/server/compiles.ts`, `http.ts`)*. A new compile starts from the previous compile's app instead of from
nothing, so the agent only touches what changed, and dependencies and caches are not reinstalled or rebuilt.

* **Seed source.** `previous` is the succeeded compile of the **same graph** that finished last, else the
  succeeded compile of any graph that finished last (`latestBuild()`, what `/preview/latest/` serves).
  “Last” means *finished* last (`finishedAt`; ties → the build in `build/latest`, else the newer id) —
  M1's `previous` was the newest *request*; `previous` and `/preview/latest/` now mean the same “latest”.
  A compile that is being deleted is never chosen. The seed is `agents/compiles/<previous>/app/` when it
  is a real folder (a symlink is not followed). There is no fallback to an older compile when that folder
  is missing: then nothing is seeded (the event still names `previous`).
* **Copy** (`copySeed`), between the snapshot (step 3) and queueing the event (step 5), into
  `agents/compiles/<id>/app/`, which must not exist yet:
  * copied: sources, config, lockfiles, `app/node_modules/` verbatim (incl. `.vite`) and `*.tsbuildinfo`;
  * not copied: `dist` at the top of the app (folder, file or symlink — a symlink could point the new
    compile at the old compile's build), and — outside `node_modules/` — `*.log` and temp files (`*.tmp`,
    `*~`, editor swap / lock files);
  * files are cloned with `COPYFILE_FICLONE` (copy-on-write on btrfs, XFS, APFS, ReFS; a normal copy
    elsewhere), never hard-linked (the new compile can never change the old one), and keep their
    permission bits;
  * symlinks are recreated as symlinks and never followed (a link out of the app, a dangling link or a
    cycle is copied as the link itself); an absolute target inside the seed is rebased into the copy;
  * FIFOs, sockets and devices are skipped;
  * at most 8 file operations run at once, and the copy is fully asynchronous: API calls are served while
    it runs, and memory and event-loop turns stay bounded for any tree size (100k files in one folder
    included).
* **Asynchronous.** `POST /api/compile` answers at once (state `queued`, `preparingFrom: <previous>`). The
  copy runs in the background under the `compile` status “Preparing <id> from <previous>…”. When it ends,
  `preparingFrom` is removed and `seededFrom` is set, and only then is the `compile` event queued. Events
  keep request order: a compile requested behind a preparing one is queued after it. While preparing,
  `compile/start` / `progress` / `done` → 409 “still being prepared” (hint: wait for the event).
* **Cancel while preparing** stops the copy between files, removes the partial `app/` before the response,
  and queues no `compile` event (a `cancel` event is queued, as for any queued compile).
* **Copy failure** (e.g. a full disk) removes the partial `app/`, adds a `seed-copy-failed` warning
  (Appendix A.3) to the Problems list and to the event's `diagnostics`, logs it, and queues the event
  unseeded (the agent copies the template). *(M7)* For `ENOSPC` / `EDQUOT` its reason reads `the disk is full
  (<message>)` (§5.3).
* **Shutdown during a copy** stops it within the §5.2 3 s budget: only in-flight file operations are
  awaited, and a request that reaches the copy after shutdown began copies nothing. The record stays
  `queued` + `preparingFrom`; the next start marks it `failed` “interrupted (server restarted)”, drops
  `preparingFrom` and removes its partial `app/` (see Records below).
* **Contract** (additive): `CompileEvent.seededFrom` and `CompileRecord.seededFrom` (the id the app was
  copied from; always equal to `previous` when present), `CompileRecord.preparingFrom` (during the copy;
  there is no new `CompileState`). The event's instructions say the app is pre-seeded and must be updated
  in place (§6.2).
* **Agent side** (process/compile.md Steps 6–7, AGENTS.md; §8): with `seededFrom`, `app/` already holds
  the previous app — no template copy. The agent diffs the inputs as before and keeps reusable modules in
  place, rewriting the changed ones. It deletes the modules and wiring files of nodes and graphs that no
  longer exist with a documented `node -e` one-liner fed by
  `tools/cmd/halugraph-client graph <graph> --resolved --compile <id>`, compares `HLG_RUNTIME_VERSION` of the
  template and the app with `grep -h`, and only when they differ re-copies `tsconfig.json`, `main.ts`,
  `hlg-runtime.ts` and `vite-env.d.ts`. `plan.md` is written fresh (it lives outside `app/` and is never
  copied). Without `seededFrom` the agent copies the template as before. Every command is run verbatim by
  `templates/compile-procedure.test.ts`, on an app seeded by the real `copySeed`.
* **Deleting compiles.** Every compile keeps a full `app/`, so compiles can be deleted: `DELETE
  /api/compiles/<id>` (§5.4) and the Compiles panel's **Delete compile** / **Delete old compiles…** (§7.5).
  The folders are renamed aside first (`.deleted-*`; the record disappears at once, `'removed'` → a `state`
  broadcast), then removed. While a delete runs, `compile/start` / `progress` / `done` of that compile →
  409 “being deleted” and a cancel returns `cancelled: false`. Removing the folders never fails the delete
  and never follows symlinks: what cannot be removed yet (EACCES, EBUSY) goes at the next start, and a
  leftover never stops the server from starting. A delete that finds a folder in use (the rename fails)
  → 409 and nothing is deleted. *(M4)* On Windows the rename is retried first (§10 Filesystem); a folder a
  program is still working in (a terminal or editor open in it) → 409 `compile <id> could not be deleted: …`
  with the hint “A program may be using files in its folder (an editor, a terminal, a dev server): close it
  and try again.” The `build/latest` swap retries the same way, and removals of partial seed copies use
  the bounded whole-tree retry.
* **Deviations from the plan**: “latest” changed meaning for `previous` (finished last, above); besides the
  planned cases, the server also refuses to delete a compile being copied or claimed as a seed and the
  `previous` of an active compile; the bulk-delete confirmation lists the compiles but not the disk space
  they free (that would need walking every `node_modules`).
* **Tests**: `seedCopy.test.ts` (contents, exclusions, symlinks, unicode / space / odd names, cycles,
  special files, EACCES / ENOSPC, abort, seeded random trees, a 20k-entry event-loop budget),
  `compiles.test.ts` (seed choice, preparing, cancel, failure, order, close + restart, remove rules and
  races, trash cleanup), `http.test.ts`, `server.test.ts` (shutdown during a copy, restart recovery, delete
  broadcast), `instructions.test.ts`, `templates/compile-procedure.test.ts`, the Compiles panel unit tests,
  `e2e/compile-loop.spec.ts` (the next compile is seeded before its event) and `e2e/compiles.spec.ts`
  (Delete compile, Delete old compiles…).

Records persist in `compile.json`; the list is reloaded from disk at startup (stale queued/running ones
from a previous run are marked `failed` with summary “interrupted (server restarted)”). Such an
interrupted compile behaves like a running one: an agent that kept working may still progress and
finish it. *(M2 addendum)* A record still carrying `preparingFrom` (its seed copy was interrupted) is marked
the same way, and its partial `app/` is removed at load; `.deleted-*` leftovers of interrupted deletes are
removed too (a failure to remove them is ignored).

## 6. Agent protocol & python client

### 6.1 Client — `tools/cmd/halugraph-client` (python ≥ 3.8, stdlib only; its first lines are its own sh launcher, §10)

Finds the project root: `--root` flag, `HALUGRAPH_ROOT` env, the script's own location (`tools/cmd/../..`
containing `.hlg`), then walking up from cwd. An explicit root (`--root`, `HALUGRAPH_ROOT`) must contain
`.hlg` itself (no walk-up); no project found → exit 1. Reads `util/instance.json` and trusts it only when its
`root` names this project (`os.path.samefile`) — a copied or committed instance.json of another project is
ignored (exit 3 with the reason). Connects over the unix socket when available (the one in instance.json,
then `util/halugraph.sock`), else TCP — and TCP only to this machine (localhost, loopback or a local
interface address). *(M4)* On Windows it never uses unix sockets: it talks TCP to instance.json's `url`
(a named-pipe `socket` there is skipped), runs each request in a worker thread so Ctrl+C / Ctrl+Break
interrupt even a long `wait`, checks a stale instance.json's pid with `OpenProcess` / `GetExitCodeProcess`
(`os.kill(pid, 0)` would terminate the process there), and maps Git Bash `/c/…` paths in `--root`,
`HALUGRAPH_ROOT` and `--file` to Windows paths. Sends `x-halugraph-client: agent` and JSON bodies
(bodiless DELETEs still send `Content-Type: application/json`; bodies over 10 MB are refused before
sending). Prints **pretty JSON** to stdout (*(M4)* UTF-8 whatever the console code page, unless
`PYTHONIOENCODING` chooses an encoding). Errors: JSON `{"error", "hint"}` on stderr (plus `status` for HTTP
failures; unexpected client failures too, as `halugraph-client internal error: …`).

Exit codes: 0 ok · 1 usage error · 2 request failed (4xx/5xx, message printed) · 3 halugraph not running
(hint: “halugraph is not running for <root>. Ask the user to start it: halugraph <root>”, root
shell-quoted — *(M4)* `"…"` on Windows) · *(M4)* 127 no working python 3.8+ (from the launchers, JSON on
stderr) · 130 interrupted (Ctrl+C; *(M4)* also Ctrl+Break on Windows). A request timeout exits 2; a
dropped connection exits 3. *(M4)* `HALUGRAPH_PYTHON` names the interpreter the launchers use (§10).

<!-- parsed by client/tests/test_spec.py and templates/seed.test.ts: every backticked form in the first column is a client command; keep one table -->

| command | endpoint | notes |
|---|---|---|
| `hello [--name N]` | POST /api/agent/hello | prints project + instructions |
| `wait [--timeout S]` | POST /api/agent/wait | default 540 s; socket timeout = S+30; prints the event |
| `ask QUESTION [--title T] [--choice C]… [--input/--no-input] [--say] [--timeout S]` | POST /api/dialogs (wait=S, default 540) | no choices → text input + "Submit" (`--no-input` → a single "OK"); choices → buttons (+input if `--input`). Prints `{"status":"answered","action","text","dialogId"}`, `{"status":"cancelled","dialogId"}` (the user or agent cancelled the dialog) or `{"status":"pending","dialogId"}` (answer then arrives via `wait` as an `answer` event). Default title "Question from the agent". Sends `kind` (§6.3): `"ask"`; `--say` → `"say"`, no choices → a single "OK" (a text field only with `--input`), default title "Message from the agent" |
| `dialog --title T (--markdown M \| --file F) [--action A]… [--input] [--say] [--no-wait] [--timeout S]` | POST /api/dialogs | default action "OK"; `--no-wait` returns immediately with the dialog id; prints the server's `{dialog}`; `--file -` reads stdin; `--say` sends `kind: "say"`, without it no `kind` (the server decides, §6.3) |
| `dialog-wait ID [--timeout S]` | GET /api/dialogs/:id?wait= | prints `{dialog}` |
| `dialog-cancel ID` | DELETE /api/dialogs/:id | |
| `notify MESSAGE [--level info\|success\|warning\|error] [--title T]` | POST /api/agent/notify | |
| `status KEY TEXT [--state idle\|busy\|done\|error] [--progress P]` · `status KEY --clear` | POST/DELETE /api/agent/status | the server owns the key `compile` (use `compile progress`) |
| `error MESSAGE [--severity error\|warning\|info] [--code C] [--graph G] [--node N] [--port P] [--side input\|output] [--node-type T] [--file F] [--line L] [--compile ID]` | POST /api/diagnostics | `--port #N` = index N; `--side` defaults to input and is ignored without `--port` |
| `errors list` · `errors clear [--compile ID]` | GET/DELETE /api/diagnostics | |
| `log TEXT [--level debug\|info\|warning\|error]` | POST /api/agent/log | during a compile: a compile update (§6.4) |
| `compile start ID` · `compile progress ID TEXT [--progress P]` · `compile done ID [--failed] [--summary S]` · `compile list` | /api/compile/* | |
| `info` / `project` | GET /api/project | |
| `graphs` · `nodes` | GET /api/graphs, /api/nodes | |
| `graph NAME [--resolved] [--compile ID]` | GET /api/graph or /api/resolved | `--compile` implies `--resolved` |
| `node NAME` | GET /api/node | |
| `validate [--graph G]` | GET /api/validate | |
| `events` | GET /api/agent/events | |
| `ping [--wait S]` | GET /api/project | prints `{"ok":true,"url","root","via"}` (`via`: `unix` or `tcp`). `--wait S` retries (pauses 0.2 s doubling to 1 s) until halugraph answers or S seconds pass, adds `"waited"` (seconds); not running / a request timeout is retried, an HTTP error exits 2 at once; at the deadline exit 3 naming the last reason. AGENTS.md uses `ping --wait 540` instead of sleeping |

Client rules beyond the table: `--root` works before or after the command; `errors` and `compile` need a
subcommand; free-text positionals (QUESTION, MESSAGE, TEXT) may be several words (joined with spaces) and
must not be blank; `--timeout` must be finite and ≥ 0 and is capped at 3600 (the server's limit);
`--progress` must be in 0..1, `--line` ≥ 1, ids / keys / names / choices / titles non-empty (an empty
`--compile ""` is a usage error, never “all compiles”); command-line bytes that are not UTF-8 are sent with
U+FFFD; `--version` prints the client version. The agent-facing reference is
`templates/project/tools/doc/halugraph-client.md` (seeded as `tools/doc/halugraph-client.md`).

*(M3)* The client gained no command for attachments: `graph NAME --resolved [--compile ID]` lists each
node's `attachments` (role, mime, description, size, dimensions, duration; §12), and the agent reads the
files themselves at `agents/compiles/<id>/input/<file>`. Uploading is a UI-only action.

*(M5)* No new command or flag either (the table above is unchanged); two behaviours are new. **Inside
Codex's network sandbox** (`CODEX_SANDBOX_NETWORK_DISABLED=1`, which Codex sets for sandboxed commands)
every “halugraph not running” conclusion becomes exit **2** `cannot reach halugraph from inside the Codex
sandbox (<reason>)` with a hint to trust the project folder (the folder's `.codex/rules/halugraph.rules`
then lets the client out of the sandbox, §11.7), and `ping --wait` stops at once instead of retrying;
outside that sandbox the exit codes are unchanged. **`--timeout` per agent**: Claude Code keeps the
defaults and gives its Bash tool a 600000 ms timeout; Codex returns from a command after ~10 s and polls
it (each poll ≤ 300 s), so it uses `wait --timeout 280` (also on `ask` / `dialog`, and `ping --wait 280`)
and keeps polling a running `wait` — the seeded AGENTS.md §12. Another tool should pass a `--timeout` a
little below its own command limit. `hello --name` is what tells the server which agent is speaking (§6.2).
*(OpenCode)* OpenCode waits like Claude Code: its shell tool is `bash`, whose `timeout` (milliseconds) has no
maximum, so it keeps the defaults with `timeout: 600000`. The table is unchanged.

*(M6)* The table is unchanged. The same commands are also offered as **MCP tools** (§6.5: `snake_case`, the
options as arguments, plus `get_attachment`); the client stays the reference, the fallback when the tools
are missing, and the tool of the shell pipelines in `process/`. `util/instance.json` is read only when it is
a **regular file of at most 1 MiB** — a FIFO or a link to an endless device such as `/dev/zero` blocked the
client forever (and grew it by gigabytes); anything else counts as no instance.json (exit 3). The MCP relay
applies the same rule.

*(Compile updates)* No command or flag is added: compile updates are plain `log` lines that the server ties
to the agent's compile (§6.4), so every client — also the one an older project keeps (§2.1) — posts them.

*(Agent says)* `ask` and `dialog` gained `--say`: the dialog is a message the artist must read now, shown as
**Agent says** (§7.6) instead of **Agent asks**. `ask` always sends `kind`; `dialog` sends it only with `--say`, so a
plain `dialog` — like every request of the client an older project keeps — gets the server's default (§6.3): one button
and no text field is a message, anything else a question. Which to use (the tools docs and the `message` text say it
the same way): `notify` for news that needs no attention now (a toast), `dialog` for what the artist must read now (an
answer they asked for, a report, a blocking problem, a step they must take), `ask` for a decision or an answer.

### 6.2 Events delivered by `wait`

`wait` blocks until an event is queued, then returns (and removes) the oldest one. Events are delivered
exactly once to a live waiter: if the waiting HTTP connection closes before delivery (e.g. the agent's
shell killed the client), the waiter is dropped and the event stays queued (an event resolved into a
connection that just died is put back at the front). Multiple concurrent waiters are served FIFO. On
timeout → `{type:'timeout'}`. On shutdown → `{type:'shutdown'}`. The server's wait defaults to 540 s and
is clamped to [0, 3600]; `timeout: 0` answers `timeout` at once when nothing is queued.

`save` is **not** an agent event: saving is handled by the server (git commit) without the agent.

<!-- parsed by templates/seed.test.ts: exactly one row per event type -->

| type | produced by | instructions (gist) |
|---|---|---|
| `compile` | UI Compile | follow `process/compile.md` (which starts with `compile start`) with the given paths, report problems with `error --compile`, post a short `log` update after every step (§6.4), finish with `compile done`, then `wait` again. The text lists the snapshot's validator problems (at most 30 lines; the full list is the event's `diagnostics`), the reuse hint (`previous`) — or, with `seededFrom`, that `app/` is pre-seeded and is updated in place — and the absolute preview URL |
| `message` | UI Agent panel | the user's instruction (with optional graph/node context): do it (editing graphs/nodes YAML is allowed when asked — the UI reloads), reply with `notify`/`dialog`, then `wait` again |
| `answer` | user answered a dialog after the agent's blocking call timed out | continue the task that needed the answer, then `wait` again; *(Agent says)* `kind: "say"` (the user read a message): continue only a task that waited for that, else just `wait` again |
| `cancel` | UI cancel | stop working on that compile immediately (already marked cancelled; a still-queued `compile` event was withdrawn), then `wait` again |
| `timeout` | nothing happened | call `wait` again immediately |
| `shutdown` | server stopping | stop the loop; tell the user in the terminal that halugraph stopped |

Every event's `instructions` is complete, imperative prose naming the exact commands
(`tools/cmd/halugraph-client …`) and paths. The compile text names no module file extension: the app's
language and layout are defined by `process/compile.md` alone. *(M2)* Its step 7 tells the agent to
type-check before building (`node agents/compiles/node_modules/typescript/bin/tsc --noEmit -p <paths.app>`,
fix every error until it prints nothing — the same command as compile.md Step 8), then build. `hello` returns `{project, instructions,
pendingEvents}`, where the instructions summarize the loop and anything already pending.

*(M5)* **How to wait depends on the agent** (`instructions.ts` `agentFamily`): the `hello` name decides —
whole words, any case: `claude` → Claude Code, `codex` → Codex, *(OpenCode)* `opencode` → OpenCode; none or
more than one → unknown. A blank name keeps the previous one; the bridge remembers the name of the last
`hello` for the `timeout` event. Claude Code is told step 2 =
`tools/cmd/halugraph-client wait   (Bash tool timeout 600000 ms)`; *(OpenCode)* OpenCode
`tools/cmd/halugraph-client wait   (bash tool timeout 600000 ms)` (its tool is called `bash`; the timeout
event: “… (bash tool timeout 600000 ms)”); Codex `wait --timeout 280`, and when it comes back as “Process
running with session ID N”, keep polling that session until it exits — never start a second wait (AGENTS.md
§12); an unknown agent gets the Claude Code and Codex rules, each named for its agent, plus “Other tools: wait
--timeout a little below your tool's own command limit” (unchanged: an OpenCode that names itself otherwise
follows “Other tools” or the Claude Code rule, both of which work). The `timeout` event's text follows the
same name (an unknown agent: wait again “the same way as before”). The seeded AGENTS.md has Claude Code say
`hello --name "Claude Code"`, Codex `hello --name Codex` and *(OpenCode)* OpenCode `hello --name OpenCode`
(OpenCode's system prompt names it “OpenCode”, so it can tell which line is its own). The client texts for
`claude`, `codex` and unknown are unchanged byte for byte.

*(M6)* Over MCP the same events are read with `wait_for_event` / `list_events` (§6.5): the same fields, but
`instructions` written in the **MCP dialect** — tool calls with their JSON arguments instead of
`tools/cmd/halugraph-client …`, the compile text opening with the note that maps process/*.md onto the
tools. The texts above are unchanged byte for byte. Delivery stays exactly once across both transports: an
event that resolved into an MCP call cancelled or closed at that moment goes back to the front of the queue,
and an HTTP long-poll and an MCP wait may wait at the same time (served FIFO).

*(M2 addendum)* `compile` event fields: `compileId`, `graph`, `paths`, `diagnostics` (may include a
`seed-copy-failed` warning), `previous?` (§5.6: the same graph first, finished last), `seededFrom?`
(present when `paths.app` already holds a copy of that compile's app; always equal to `previous`) and
`previewUrl`. A seeded compile's event is queued only after the copy has ended. With `seededFrom`, the
instructions' step 5 says the app is pre-seeded — do not copy the template, keep unchanged modules in
place, rewrite the changed ones, delete stale ones with Step 7's command, re-copy the template files only
when `HLG_RUNTIME_VERSION` differs, write `plan.md` fresh — and step 6 says “Update the Vite app”.

*(M3)* When the compiled graph (with the graphs it calls) has attachments, step 2 of the compile
instructions adds: “The nodes carry N reference attachment(s) and M embedded attachment(s); their files are
in `<paths.input>/assets/`”, then — with references — to open every reference image, sketch and PDF with the
file viewer, treat it as part of that node's action (saying in the plan how it was read) and never copy a
reference into the app, and — with embeds — to copy every embedded file to
`<paths.app>/public/assets/<nodeId>/<file name>` and read its URL with `ctx.attachment('<name>')`
(process/compile.md says how). Without attachments the text is unchanged.

*(Compile updates)* Both dialects of the compile text add one line to step 1 — keep the artist posted: after
each step until `compile done`, one update with `tools/cmd/halugraph-client log "<what you did>; <what comes next>"`
(MCP: `log {"text":"<what you did>; <what comes next>"}`) — what was done and what comes next, with an example
built from the event (“Read <graph>: <n> nodes; reviewing it next”); one line under 200 characters, plain
words, no code, paths or commands — and one to step 6: also an update every 5 modules written, whenever about
10 tool calls passed since the last one (a long step with few modules), before a command that may take a
minute or more and after each fix attempt, never one per file. The `hello` text adds
the rule as one line after the loop, and the MCP server `instructions` in one clause. Projects keep their
`process/compile.md` and client (§2.1), so the event text carries the rule for older projects. Without these
lines every compile and `hello` text is byte for byte what it was (`instructions.test.ts` removes them and
compares with the earlier pinned digests).

*(Fan-out and test speed)* Two compile guidelines (process/compile.md Step 4, Step 11 and §7; the vite-app README),
carried by the compile text for projects that keep an older `process/compile.md` (§2.1):

* **Fan-out to subagents.** Both dialects add three lines after step 4. Big or heavy work that splits cleanly — about
  15 or more new or changed modules, or a small or dense graph with 3 or more new or changed heavy nodes (shaders, 3D
  scenes, audio engines, drum machines, state-machine directors), counted from the reuse decisions — may go to
  subagents. Unless `agents/memory.md` (User preferences) already holds the artist's answer, the agent asks once,
  naming its split, and writes the answer there: `tools/cmd/halugraph-client ask "<split>: <n> subagents in parallel
  (faster, uses more of your plan's usage) or one by one?" --title "Split the work?" --choice "In parallel" --choice
  "One by one" --timeout 100` (MCP: `ask_user` with the same question and title, `"choices": ["In parallel", "One by
  one"], "timeout_s": 100` — 100 s, not the default 540, so an absent artist does not hold the compile); no answer in
  time: one by one this time, and a later answer is written there for next time. It splits by subgraph first, then by
  groups of heavy nodes of a similar kind; nodes coupled through shared state or a hand-made protocol stay together,
  and the plan says what every port between pieces carries. Each subagent gets a disjoint list of module files, the
  plan, the node specs, process/compile.md §4.1, §4.3–§4.4, §6 and §7 and the runtime README; it writes only its
  listed files and never runs npm or the build — never the wiring files, `main.ts`, `app/package.json`, another
  subagent's files or halugraph (the `cli` text says no client commands, the `mcp` text no halugraph tools). The lead
  installs the libraries, writes the shared helpers and the wiring, starts the subagents in the background and keeps
  posting the updates (and peeking at the queue: a cancel stops them too). Not for small or tightly coupled work, nor
  where the agent cannot start subagents (Codex: one by one, no question). *(OpenCode)* OpenCode starts
  subagents with its `task` tool **in the foreground** (several in one message run together; its `background`
  option fails without an experimental flag halugraph does not set), so `process/compile.md` tells OpenCode in
  one line to start them all in one message and to post its update before and after — *(review)* and so does
  the compile text, in one clause after its background rule (both dialects: "OpenCode: its subagents run in the
  foreground only, so start them all in one message and post an update before you start them and when they are
  back"), for projects whose `compile.md` predates it. While they run the lead
  posts no update and sees a `cancel` only when they have reported back — later, never lost. The seeded
  `opencode.json` keeps them off the loop (§6.5): the `general` subagent has no halugraph tool and may run no
  `halugraph-client` command; `explore` only reads.
* **Test speed.** A hosted workspace renders WebGL in software (no GPU, about 4 CPUs). With
  `hosted.localPreviewBaseUrl`, step 9 gains one line after its sentence (which stays as §13.7 quotes it), the same
  in both dialects: test light — the agent gives heavy visual nodes a cheap test mode (when
  `new URLSearchParams(location.search).get('hlg-quality') === 'low'`: about half resolution, fewer particles and
  instances, simpler post-processing, a capped frame rate — full quality without it; the shipped app and the App
  picture never use it; an instruction, since older projects' compile.md never asks for the mode), tests at a
  viewport of about 640×360 at device scale 1 (only the App picture is 1200×630) with `?hlg-quality=low` on the
  build's address — waits for a few frames or a state, short timeouts, assertions on the
  DOM or `window.__hlg` rather than pixels, no video or trace unless debugging, Chromium unless checking
  compatibility, the browser always closed. Local texts say nothing about testing and do not get it.

Without these lines every compile text is byte for byte what it was (`instructions.test.ts` removes them, with the
compile-update lines, and compares with the pinned digests); `hello` and the MCP server `instructions` are unchanged.

### 6.3 Dialogs

`POST /api/dialogs {title, markdown?, actions?, input?, kind?, wait?}` creates an open dialog (source agent) and
broadcasts. `markdown` defaults to `""`, `actions` to `["OK"]` (non-empty strings, duplicates removed),
`input` is `null` or `{placeholder?, multiline?, default?}`. With `wait > 0` the request blocks until
answered/cancelled or timeout and returns the dialog. When the user answers: if any request is blocked on
that dialog (POST wait or GET ?wait) it receives it; otherwise an `answer` event is queued. Dialogs stay
open until answered or cancelled. Cancelling (`DELETE`) releases blocked requests, queues nothing and is
a no-op on closed dialogs. The last 200 closed dialogs stay readable via `GET /api/dialogs/:id`.

*(Agent says)* `kind` is `"ask"` (a question: **Agent asks**) or `"say"` (a message the artist must read now:
**Agent says**, §7.6); anything else → 400 with a hint, and nothing opens. Absent or `null` → `"say"` when the dialog
has exactly one action and no text field (the artist can only acknowledge it — what an older client sends for
`dialog --title T --markdown M` and for `ask Q --no-input`), else `"ask"`. The dialog (`DialogEntry.kind`, always
set) and its `answer` event (`AnswerEvent.kind`) carry it; the `answer` instructions of a `say` dialog say the user
read the message and that there is nothing to continue unless a task waited for that. Only the presentation and
that text differ: waits, answers, cancels and `answer` events work the same for both.

*(M6)* Over MCP (`ask_user`, `show_dialog`, `dialog_wait`, §6.5) a blocking dialog call is capped below the
client's own tool limit; cut short it returns `pending` / the dialog still `open`, and the answer arrives as
an `answer` event. An answer handed to waiters that could not deliver it (an MCP call cancelled or closed on
its way out) becomes an `answer` event **exactly once**: only when every live waiter it reached failed. A
read of a dialog that was answered earlier (its `answer` event already queued or taken) is no delivery.

### 6.4 Presence

`connected` = an agent request within the last 90 s **or** a wait in progress. `waiting` = at least one
wait in progress. The end of a wait counts as activity (no flicker between two waits). Only an agent that
introduced itself counts: agent requests count as activity after the first `hello` **or** `wait` of this
server run (a `wait` stands in for `hello`, e.g. an agent resuming its loop after a restart); before that
they change nothing (a user's stray `ping` or `graphs` in a terminal does not show an agent as working). Once
greeted, agent requests keep counting for the rest of the server run (a stray `ping` after the agent left
shows it connected for 90 s). Presence is
re-evaluated every 10 s and on every agent request; changes broadcast (a request that only refreshes
`lastSeen` broadcasts at most every 10 s). Statuses (`POST /api/agent/status`) are upserted by key (keeping
their position; `state` defaults to `busy`, `progress` clamped to 0..1); the newest 50 notifications and
500 log entries are kept. Nothing of the bridge (queue, dialogs, statuses, log) survives a server restart.

*(Compile updates)* `LogEntry.compileId` ties a log line to a compile. The bridge keeps the compile the agent
is working on: a `wait` / `wait_for_event` that begins, and `hello`, clear it; a `wait` that hands over a
`compile` event of compile X sets it to X (a result that does not reach the agent and goes back
into the queue clears it again); a successful `compile start` / `progress` of X sets it to X, over
either transport (an agent resuming after a restart); `compile done` of X and a cancel of X clear it (a
`cancel` event sets nothing) — the agent's lines after its compile ended are ordinary lines, shown below the
card rather than hidden inside the ended one. An agent line (`POST /api/agent/log`, the MCP `log`
tool) gets that id; the agent cannot set the field (a `compileId` in the request is ignored); the server's
lines about a compile carry it (§5.6); `user` lines never do. These lines are **compile updates**, stored like
every log line — text unchanged, nothing dropped or merged, the newest 500 kept, shared with the rest of the
timeline — so they survive a page reload but not a server restart (nor a hosted workspace that stopped,
§13.4); `plan.md`, the summary and `compile.json` stay the compile's lasting record. The cadence is the
agent's instructions' (process/compile.md §2, the compile and `hello` texts: one update as each step begins,
one every 5 modules written, one whenever about 10 tool calls passed without one, one before a command that
may take a minute or more, one per fix attempt; one line under 200 characters); the presentation is the Agent panel's (§7.5). There is no server-side rate limit: steps can
be seconds apart, and dropping or merging would hide the newest line — the one the artist reads.

*(M6)* `AgentPresence.transport` says how the agent talks to halugraph: `cli` (the client over HTTP) or
`mcp` (§6.5). Every `hello` and `wait` sets it — the last one wins; other requests never change it — and a
change is broadcast like the other presence fields. Over MCP, tool calls are the agent requests (once
greeted; `initialize`, lists and reads are not), and an MCP pipe whose agent greeted keeps the agent
connected while it is open. A pipe that closes is no activity; when the **last** greeted pipe closes while
the transport is still `mcp`, the agent is disconnected **at once** (until its next request), not after the
90 s window — after a CLI `hello` / `wait` the 90 s rule applies.

### 6.5 MCP transport *(M6 — implemented)*

The agent protocol is also offered over the **Model Context Protocol**, as a second adapter over the same
AgentBridge, store, compile manager and agent operations (`createAgentOps` in `http.ts`: hello, the compile
lifecycle with its status and notifications, resolved graphs, agent diagnostics) that the HTTP routes call —
one implementation, two transports. The HTTP API and the python CLI client stay as they are; they remain the
reference and the fallback. The design comes from experiments with real Claude Code (2.1.286 Linux, 2.1.76
Windows) and Codex (0.159.3 Linux and Windows) against a mock model; *(OpenCode)* OpenCode 1.18.34 was
measured on Linux against a stub server and a fake OpenAI-compatible model (§11.10). No run with a real model
yet (M8). The server side is described in full in `src/server/mcp/README.md`; the agent's reference is the
seeded `tools/doc/halugraph-mcp.md`.

```
Claude Code / Codex / OpenCode ──stdio──▶ node tools/cmd/halugraph-mcp.mjs   (the project's relay: a byte pipe)
                                             │ GET /mcp  Connection: Upgrade, Upgrade: halugraph-mcp
                                             ▼ (agent socket / named pipe, else TCP to this machine)
                            endpoint.ts ─101─▶ session.ts ─ framing.ts ─ protocol.ts ─ tools / resources / prompts
                                                                                        │
                                                     AgentBridge · ProjectStore · CompileManager · AgentOps
```

**Transport — the relay.**

* **The relay** is `tools/cmd/halugraph-mcp.mjs`, a dependency-free Node ES module (Node ≥ 18; its suites also
  pass on Node 18.20.8, on Linux), seeded into every project — about 930 lines with comments (the design
  estimated ~150; the client's trust rules, byte-exact piping, back-pressure in both directions, the
  watchdog and limits and the offline handshake are the rest). The agent CLI starts it as
  `node tools/cmd/halugraph-mcp.mjs`, with a relative path: none of the agent CLIs sets a project-folder
  variable when it reads its config (*(OpenCode)* OpenCode has `{env:…}` and `{file:…}` only), and all of them
  start the server in the folder the agent was started in (the launcher, §11, starts it at the project root;
  OpenCode finds a project's `opencode.json` from a subfolder too — it walks up to the git root —, but the
  relative relay path then fails: “start the agent in the project folder” holds for all three). This works
  without a shell on Linux, macOS and Windows; there is no `.cmd` wrapper (§10). *(OpenCode)* The relay is
  unchanged for OpenCode (it is frozen in every project): it already reports `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC`
  from its environment, which is all OpenCode needs.
* It finds its project from its **own location** (`tools/cmd/../..` must contain `.hlg` — first for the path
  the CLI started, so a link stays a link, then for its real file), not from the working folder. It trusts
  `util/instance.json` exactly as the client does (§6.1): only a **regular file of at most 1 MiB** whose
  `root` names this project (the same spelling — ignoring letter case on Windows —, else the same real path
  or file id) and whose halugraph process still runs; TCP only to an address of this machine (no DNS query
  for any other name). A FIFO or a link to `/dev/zero` would block the relay's event loop for good — it
  could then neither answer nor exit, and no watchdog could run —, so the file is opened without blocking,
  checked on the open handle and read into a buffer of its size + 1: the read always ends (a source guard in
  the relay tests forbids whole-file reads there).
* It connects to `GET /mcp` with `Connection: Upgrade`, `Upgrade: halugraph-mcp`, `x-halugraph-relay: 1`
  (its generation), `x-halugraph-mcp-env` (below; always sent, `{}` when neither variable is set, each value
  cut to 64 characters and escaped to printable ASCII) and `x-halugraph-client: agent` — first on the agent
  socket (POSIX: instance.json's `socket`, then `util/halugraph.sock`; Windows: the named pipe from
  instance.json), then to the instance's `url` when that host is local. One 5 s timeout covers connect and
  `101`; after a timeout or any HTTP answer it does not try TCP as well (only connection errors such as
  `ENOENT` / `ECONNREFUSED` fall through). After `101` it copies bytes both ways, unchanged (never
  re-encoded). The connection carries MCP's stdio framing: one JSON-RPC message per line. The wire constants
  are those of `src/shared/api.ts` (`MCP_PATH`, `MCP_UPGRADE_PROTOCOL`, `MCP_RELAY_HEADER`, `MCP_ENV_HEADER`,
  `MCP_PROTOCOL_VERSIONS`); the relay cannot import them, so a template test checks the copies are equal.
* It never interprets the protocol. It only:
  * tracks the ids of requests in flight (a cancelled one is dropped) and the handshake, log level and
    resource subscriptions, for a replay;
  * drops a line from halugraph that is not JSON (one stray byte on stdout breaks the client's framing; a
    stray prefix even costs it the next message), logged once per connection;
  * answers the handshake itself while halugraph is not running: `initialize` (the client's version when it
    is listed, else `2025-11-25`; the same capabilities; `serverInfo {name: "halugraph", version:
    "relay-1"}`; instructions saying halugraph is not running and to ask the user to start it, until then
    AGENTS.md §9), empty `tools/list` / `prompts/list` / `resources/list` / `resources/templates/list`, `{}`
    for `ping`, `logging/setLevel` and `resources/subscribe` / `unsubscribe`; halugraph's own methods
    (`tools/*`, `resources/*`, `prompts/*`, `completion/*`) get -32000 (below, with `data.reason`), anything
    else -32601 (also `server/discover`);
  * looks for halugraph in the background (250 ms doubling to 5 s, re-reading instance.json). The delay
    starts over only after a connection that lasted 5 s; after a short-lived one, client calls also wait out
    the delay — a halugraph that accepts and drops each connection gets 5 connections in 6 s, not a storm;
  * after halugraph (re)appears, replays `initialize`, `notifications/initialized`, the log level and the
    subscriptions with private ids (`halugraph-relay:<n>`), swallows their answers and sends
    `notifications/tools/list_changed` and its prompts / resources twins;
  * fails halugraph's own requests in flight on a dropped connection with error -32000 ("halugraph is not
    running for this project — ask the user to start it") plus `data.reason`; requests it can answer itself
    (the handshake, the lists, subscribe, set-level) get its own answer instead — a drop during the
    handshake would otherwise make Claude Code mark the server failed for the whole session;
  * reports a refused upgrade (any status but `101` and `503`, or a `101` for another protocol) as -32000
    “halugraph refused the MCP connection (HTTP N) — it may be older than this project's MCP relay. Use
    tools/cmd/halugraph-client instead (AGENTS.md).”; a `503` counts as “not running” and is retried;
  * exits on end of stdin, SIGINT or SIGTERM — also SIGHUP, Windows Ctrl+Break (SIGBREAK), a stdin error
    and a closed stdout (EPIPE) — and when its watchdog finds the agent CLI gone (below), leaving no
    connection open.

  stdout carries JSON-RPC only; log lines go to stderr (`HALUGRAPH_MCP_DEBUG=1`: one per message, the first
  `started for <root>`). The relay is frozen in each project while the server's MCP implementation moves
  on: the server keeps negotiating every version of `MCP_PROTOCOL_VERSIONS` and uses `503` only for “retry
  later” (shutting down, too many connections).
* **It never piles anything up, and ends with its agent.** It runs for hours in every project and is never
  updated there, so nothing in it may grow without bound, whatever the client or halugraph do (`LIMITS` in
  the relay; `HALUGRAPH_MCP_TEST_LIMITS`, for halugraph's own tests, can only lower them):
  * **back-pressure both ways**: while stdout is full it reads nothing more from halugraph (and, offline,
    from stdin, whose answers it writes itself); while halugraph does not drain, it reads nothing more from
    stdin. Every pause has its release;
  * **a watchdog** looks every 2 s (an unref'd timer: it never keeps the relay alive by itself). The agent
    CLI that started the relay is gone although stdin never ended (another process still holds the pipe;
    POSIX: the relay got a new parent; Windows, where `process.ppid` keeps a dead parent's pid: that pid no
    longer runs) → exit 0. stdout took nothing for 2 minutes → exit 1. The process uses more than 1 GiB →
    exit 1. halugraph took nothing for 2 minutes (and it is not just waiting for a full stdout) → the
    connection is dropped like a crash and halugraph looked for again;
  * **bounded buffers**: more than 64 MB unsent → exit 1 (toward the client) or the connection dropped
    (toward halugraph — the server's own limit for a client that does not read); a line from halugraph over
    64 MB → the connection dropped, and nothing after it on that connection is forwarded; a client line over
    16 MB is never held or forwarded: its request gets -32600 “Message too large: N bytes (the limit is …
    bytes). …”, with the id found at the start or the end of the line (halugraph itself takes 11 MB, below);
    client lines waiting for a connection attempt: 16 MB, then stdin is paused; subscriptions remembered
    for the replay: 1024 (the server's limit); unread log lines on stderr: 1 MB, then they are dropped;
  * offline, a burst of client messages costs one connection attempt, not one each (each attempt makes
    synchronous file-system calls).

  A dropped connection fails the calls in flight with -32000 and the reason in `data.reason`, as a crash
  does; each limit hit is said on stderr. The one runaway relay seen during M6 (13.8 GB, 99 % CPU, orphaned)
  matches the `/dev/zero` instance.json above, which a watchdog could not have stopped: a blocked event loop
  runs no timer. **Not covered**: a relay whose event loop is stuck in a system call (a file system hanging
  on a network drive; a worker thread could watch it for ≈ 13 MB more per relay). On Windows Node writes
  stdio pipes synchronously, so a client that is alive but never reads holds the relay in that write — no
  growth, no CPU — until it reads or its end of the pipe closes (EPIPE then ends the relay); if the CLI died
  while another process keeps that end open, the relay waits there for good. A dead parent's pid reused on
  Windows within the 2 s look goes unnoticed (end of stdin still ends the relay). An agent CLI that started
  the relay through a launcher that exits at once would see it end within 2 s (Claude Code, Codex and
  *(OpenCode)* OpenCode start it directly).

**Transport — the endpoint** (`src/server/mcp/endpoint.ts`).

* `GET /mcp` with `Connection: Upgrade` + `Upgrade: halugraph-mcp` → `101 Switching Protocols` (`Upgrade:
  halugraph-mcp`); the socket then belongs to a session (bytes that came with the request are read first).
  Served on the agent socket / named pipe and on the main TCP listener — **never** on the preview listener
  (an upgrade there is a plain request: its 404 page). On the agent socket every other upgrade path → 404;
  on TCP `/ws` and `/ws/terminal/*` keep their own handlers.
* **Only agents connect, never browsers.** Every upgrade passes `checkUpgrade` (§5.3: on TCP the Host must
  name this machine, an Origin must be the UI's own → else 403); on top of that **any** `Origin` header —
  even the UI's own — or any `Sec-Fetch-Site / Mode / Dest / User` header → 403, on TCP and on the agent
  socket (a page cannot send `Upgrade: halugraph-mcp` anyway: belt and braces). Not `GET` → 405, another
  `Upgrade` protocol → 400, shutting down → 503. Every refusal is `{error, hint}` JSON with `Connection:
  close`. A plain request to `/mcp` without the upgrade (any method) gets **426 Upgrade Required** with
  `Upgrade: halugraph-mcp` and a hint naming the relay, instead of the UI page.
* **Bounded.** At most 64 connections at once (one per running agent CLI plus short health checks; more →
  503, which the relay retries quietly); a connection that sends no `initialize` within 60 s is closed
  (`ping` does not extend it; the relay sends `initialize` right after the `101`); a slow-loris upgrade is
  ended by Node's `headersTimeout` (60 s; measured closed after ≈ 90 s); a session whose client stops
  reading is dropped once 64 MB of output are pending. Tests tune these through `StartOptions.mcp`
  (`progressIntervalMs`, `maxLineBytes`, `maxSessions`, `initTimeoutMs`).
* **Shutdown** (`mcp.close()` right after `bridge.shutdown()`, §5.2): no new upgrades; each session lets
  requests in flight answer — blocked waits already got the `shutdown` event — for at most 1 s, then ends its
  socket once the output is flushed (destroyed after 1 s more): well inside the 3 s budget, and nothing keeps
  the process alive.

**Protocol (hand-rolled core in `src/server/mcp/`, no SDK at runtime).**

* Framing: one JSON-RPC message per line, split on the byte `0x0A` and decoded as whole lines (upgraded
  sockets never get `setEncoding`), `\r` tolerated, blank lines skipped. A line may have at most **11 MB**
  (the HTTP 10 MB body limit plus the envelope): a longer one is discarded without being buffered and
  answered once with -32600, carrying the request's id when it can be read from the line's start.
* JSON-RPC 2.0: string / number ids echoed exactly; notifications never answered; batches answered with an
  array (an empty batch, or one of more than 256 messages → one -32600, none of it runs); responses from the
  client ignored (the server sends no requests).
* Errors: -32700 parse error · -32600 invalid request (also: a known method other than `ping` before
  `initialize` — an unknown one is -32601 even then —, a second `initialize`, a duplicate id in flight, more
  than 256 requests in flight, a line over the limit) ·
  -32601 unknown method · -32602 bad params or tool arguments (the message says what is wrong:
  `Invalid arguments for notify: "level" must be one of: …`), an unknown tool / prompt, any cursor (no
  pagination), a foreign resource URI, more than 1024 subscriptions on one connection (re-subscribing a URI
  is free) · -32603 internal · -32002 resource not found (with `data.uri`; the official SDK 2.2.0 reports it
  as `ResourceNotFoundError`).
* Lifecycle: `initialize` negotiates `2025-11-25`, `2025-06-18`, `2025-03-26` or `2024-11-05` (it echoes
  the client's version when supported, else answers `2025-11-25`; never a 2026-era version), then
  `notifications/initialized`, and `ping`. Requests after `initialize` are served even before
  `notifications/initialized`; a cancel of `initialize` is ignored. `server/discover` and other unknown
  methods → -32601, so a 2026-era client falls back to `initialize` (tested with the SDK's auto mode).
* Capabilities: `tools {listChanged}`, `resources {subscribe, listChanged}`, `prompts {listChanged}`,
  `logging {}`; `serverInfo {name: "halugraph", version, title}`. Plus the server `instructions` (under
  1 KB): `hello` first, then the `wait_for_event` loop, never two waits, a `timeout` means call again, stop
  only on `shutdown`, talk to the artist with `notify` / `ask_user` / `show_dialog` (they appear in the UI),
  and the process note (below). Codex shows them as the description of its halugraph tool namespace.
* Tools: `tools/list` (with a title, a strict `inputSchema` — `additionalProperties: false` —, a loose
  `outputSchema` naming the stable top-level fields, a description under 1 KB that never names the client,
  and annotations: every tool is `destructiveHint:false, openWorldHint:false`, the read tools are
  `readOnlyHint:true`, and `hello`, `dialog_cancel`, `set_status`, `clear_status`, `clear_errors`
  `idempotentHint:true`) and `tools/call` (arguments checked first).
  * **Every result carries `structuredContent`** (always an object; lists are wrapped, e.g. `{graphs}`, like
    the client's JSON) **plus a compact JSON text copy of it**. Claude Code shows the model only
    `structuredContent` when there is one, so everything the agent must read (event `instructions` above
    all) is in it.
  * Errors the agent should see are results with `isError:true` whose `structuredContent` (and text) is
    `{error, hint, status}` — `status` is what the HTTP route would answer (404, 409 …); an unexpected
    exception is `{error: "internal error: …", hint}` and logged. **Hints speak MCP**: the shared services'
    hints written for the client are rewritten onto the tools (`Run tools/cmd/halugraph-client wait` →
    `Call wait_for_event`, `"compile list"` → `list_compiles`, the ask / dialog response → the `ask_user` /
    `show_dialog` result), and a hint that still names the client gets a pointer to
    `tools/doc/halugraph-mcp.md`: an MCP agent is never told to run the client (that would start a second
    wait loop). Bad arguments → -32602.
* `notifications/progress` (only increasing, only while the request is open and only when the call carried
  a `progressToken`; `progress` = elapsed seconds in tenths, `total` = the call's limit in seconds, the
  message names what is waited for), `notifications/cancelled` (aborts the handler; nothing is sent for that
  request afterwards), a closed connection = a cancel of everything open on it.
* **Nothing is lost, nothing is doubled.** A result that was computed but could not be delivered — the call
  was cancelled or its connection closed after the handler finished, or the write failed — hands back what
  it consumed: an agent event goes back to the front of the queue, a dialog answer becomes an `answer`
  event (§6.3). The seeded race tests found both windows (a cancel arriving while a result was on its way
  out; a socket destroyed just before the write) before the fix. Inherent and accepted: when the server has
  already written a result and the client cancels at that moment, the client drops it (the HTTP long-poll
  has the same window); the per-client caps below keep clients that never cancel (Codex) out of it.
* Resources: `resources/list` (the project, every graph, node type, compile and attachment),
  `resources/templates/list`, `resources/read` (-32002 when missing), `resources/subscribe` / `unsubscribe`
  → `notifications/resources/updated` for every subscription whose *meaning* matches a change, whatever
  spelling the client subscribed with (a graph or node type file — written through the API or edited
  outside — updates it and every subscribed resolved graph; `.hlg` the project; a compile record change or
  deletion that compile; an attachment appearing or disappearing that attachment and the resolved graphs);
  `notifications/resources/list_changed` when graphs, node types, compiles or attachments appear or
  disappear.
* Prompts: `prompts/list`, `prompts/get` (an unknown prompt, a non-string or missing required argument →
  -32602; an empty string counts as not given). `logging/setLevel` + `notifications/message`: the server's
  own log lines (bridge log entries with source `server`) at or above the client's level, nothing before it
  set one.

**Tools** (1:1 with §6.1; `snake_case`; arguments are the client's options without dashes; no `ping` —
waiting for a stopped halugraph stays with the client's `ping --wait`, AGENTS.md §9):

| tool | does (like the client command) |
|---|---|
| `hello {name?}` | `hello` — project info + the loop instructions (in the MCP dialect, below); marks the agent connected with `transport:"mcp"`. Without a name the agent is named after its client (Presence, below) |
| `wait_for_event {timeout_s?}` | `wait` — blocks for the next event (below) |
| `list_events` | `events` |
| `ask_user {question, title?, choices?, input?, kind?, timeout_s?}` | `ask` (answered / cancelled / pending); no choices → a text field and “Submit” (`input:false` → a single “OK”), choices → buttons (+ a text field with `input:true`); default title “Question from the agent”; blocks like `wait_for_event`. *(Agent says)* `kind` `"ask"` (default) or `"say"` (= `--say`: no choices → a single “OK”, a text field only with `input:true`, default title “Message from the agent”) |
| `show_dialog {title, markdown, actions?, input?, kind?, wait?, timeout_s?}` · `dialog_wait {id, timeout_s?}` · `dialog_cancel {id}` | `dialog` (`wait:false` = `--no-wait`; otherwise it blocks; `kind` as sent, absent → the server's default, §6.3), `dialog-wait`, `dialog-cancel` |
| `notify {message, level?, title?}` | `notify` |
| `set_status {key, text, state?, progress?}` · `clear_status {key}` | `status`; the key `compile` is refused (`isError`, status 400, a hint to use `compile_progress` — the client only documents that rule) |
| `report_error {message, severity?, code?, graph?, node?, port?, side?, node_type?, file?, line?, compile_id?}` · `list_errors` · `clear_errors {compile_id?}` | `error`, `errors list`, `errors clear` (`port: "#N"` = index N, a name is resolved from the graph on disk, as for HTTP) |
| `log {text, level?}` | `log` (during a compile: a compile update, §6.4) |
| `compile_start {id}` · `compile_progress {id, text, progress?}` · `compile_done {id, failed?, summary?}` · `list_compiles` | `compile …` (the `compile` status and the done notification as for HTTP) |
| `project_info` · `list_graphs` · `list_nodes` | `info`, `graphs`, `nodes` |
| `get_graph {name, resolved?, compile_id?}` · `get_node {name}` · `validate {graph?}` | `graph` (`compile_id` implies resolved), `node`, `validate` |
| `get_attachment {file, compile_id?}` | *(MCP only)* an attachment (§12) as MCP **image content** when it is a PNG / JPEG / GIF / WebP image (by its sniffed type) up to 4 MB, so the agent sees it directly; otherwise its facts and its project-relative path (`shown:false` with the reason). `file` is `assets/<hash16>-<name>` or the bare name; anything that is not an asset path is refused (400) without touching the disk. Only regular files the asset index lists are opened (a link or a folder posing as an asset → 404), without following a link, and the open handle decides: a listed file that has since been swapped for a folder, grown past 4 MB or vanished is described (`shown:false`, “the file changed while it was read”). With `compile_id`: the copy in that compile's snapshot (`agents/compiles/<id>/input/assets/`) |

**`wait_for_event`** — the client limits decide how long it may block:

* Claude Code ≥ 2.1.286 moves an MCP call that runs longer than 120 s to the background and later delivers
  the result as a "not user input" notification — wrong for `message` and `answer` events, which are the
  artist speaking. The project template therefore sets `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` (below), and
  AGENTS.md §13 says what to do if a call still comes back "moved to the background" (end the turn; treat the
  task notification as the event). Codex cuts a tool call after `tool_timeout_sec` (default 300 s), sends no
  cancel, and does not send progress tokens. *(OpenCode)* OpenCode cuts a call after its per-server `timeout`
  (`opencode.json` `mcp.halugraph.timeout`, milliseconds), else `experimental.mcp_timeout`, else the MCP SDK's
  60 s; it always sends a `progressToken`, and every progress notification restarts that timer (no overall
  maximum: a 545 s call with progress every 15 s completed under the 60 s default, measured). On its timeout
  it sends `notifications/cancelled` (so the wait is withdrawn and nothing is lost), and ~0.3 s after
  **every** completed call it sends a late `notifications/cancelled` for that call too, which the server
  ignores (the request is done).
* The relay reports `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` and `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC` from its
  environment in the `x-halugraph-mcp-env` header. With the `clientInfo.name` from `initialize` (any letter
  case), the server caps the wait (the default and the maximum of `timeout_s`):

  | client | cap |
  |---|---|
  | `claude-code`, auto-background turned off (`0`) | 540 s |
  | `claude-code` otherwise | 100 s |
  | `codex-mcp-client` | `min(540, toolTimeoutSec − 60)` (a limit under 70 s: half of it, at least 1 s), else 240 s |
  | *(OpenCode)* `opencode` | `min(540, toolTimeoutSec − 60)` (a limit under 70 s: half of it, at least 1 s), else 50 s |
  | any other client | 50 s |

  The header is untrusted input: at most 1 KB, a repeated header ignored, only the keys `autoBackgroundMs`
  and `toolTimeoutSec`, each a number or a string of at most 64 characters (the relay cuts at 64, so they
  agree); anything malformed counts as nothing reported.

  *(OpenCode)* The seeded `opencode.json` sets `timeout: 600000` and
  `environment: {HALUGRAPH_MCP_TOOL_TIMEOUT_SEC: "600"}` (OpenCode passes its whole environment plus that
  table to the relay), so a template project gets 540 s, inside OpenCode's limit even if progress stopped
  resetting it. Without a reported limit (a hand-written config) OpenCode gets 50 s: below the SDK's 60 s
  default without relying on progress. Progress stays at 15 s (`PROGRESS_INTERVAL_MS`; a test keeps it at most
  30 s, half of OpenCode's default).
* **The dialog tools share the cap.** `ask_user`, `show_dialog` (unless `wait:false`) and `dialog_wait` block
  at most the same limit with the same progress — an answer delivered into a call the client already gave up
  would be lost. Cut short, `ask_user` returns `{status: "pending", dialogId}` and `show_dialog` /
  `dialog_wait` return the dialog still `open`; the answer then arrives through `wait_for_event` as an
  `answer` event.
* No event in time → `{"type":"timeout"}` with instructions to call it again. Progress goes out every 15 s
  when the call has a `progressToken` (it keeps Claude Code's 30-minute idle timer alive). A cancelled call or
  a closed connection withdraws the waiter, and an event that resolved at that moment goes back to the front
  of the queue (as for HTTP, §6.2). Server shutdown answers blocked waits with the `shutdown` event before
  the pipes close. Time is measured with `performance.now()` (WSL2's `Date.now` drifts).
* Known gap: Claude Code 2.1.76 (the Windows test machine's version) passes no `.claude/settings.json`
  environment to the relay in `claude mcp list`, so it would get the 100 s cap; whether an interactive
  2.1.76 session does is unverified, and so is the first version that backgrounds MCP calls.
* **Superseded calls — a connection blocks in one call at a time.** Every `wait_for_event` (a `timeout_s: 0`
  poll too: it takes the queued event) and every `ask_user` / `show_dialog` / `dialog_wait` that waits
  supersedes the call still blocked on the **same connection**, whatever its tool. An agent makes its calls
  one after another, so that call was given up: Codex drops a call at its `tool_timeout_sec` without
  `notifications/cancelled`, and before this rule (found by the docs check, 2026-10-01, with a raw relay on
  Linux and Windows) the abandoned call stayed the oldest live waiter and took the next event or dialog
  answer, which the agent never saw. The old call is withdrawn exactly like a cancel — an event that
  resolved into it at that moment goes back to the front of the queue, an answer that did becomes the
  `answer` event (once, §6.3), its dialog stays open — and it answers its time-is-up result, never an
  error: a `timeout` event (`shutdown` once halugraph stops) for `wait_for_event`, `{status: "pending",
  dialogId, hint}` for `ask_user`, the dialog still `open` for `show_dialog` / `dialog_wait`. The new call
  takes its place: the events and answers that come next reach it. Dialog calls that return at once
  (`wait:false`, `timeout_s: 0`, a dialog already closed, an unknown id) and every other tool supersede
  nothing; calls on other connections and HTTP long-polls are never touched (their waiters stay FIFO). The
  rule is cross-tool on purpose: with "same kind" only, an abandoned `ask_user` followed by `wait_for_event`
  would still lose the artist's answer. Its cost: of two waiting calls an agent really runs at once (two
  read-only `dialog_wait`s in parallel), the older returns the dialog still `open` early — nothing is lost.
  Inherent micro-window: when a held event, a newer event and the superseding call land in one synchronous
  run, the newer event is handed out first — each still exactly once, only their order swapped (a cancel at
  that moment has the same window).
* Known gap (Codex): the cap is only as good as the limit the relay reports. When `.codex/config.toml`'s
  `tool_timeout_sec` is below the cap derived from its `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC` (the two numbers no
  longer match), Codex gives up on a blocking call that halugraph still holds, without a cancel. Its next
  call supersedes it (above), but an event or answer that arrives **between** Codex giving up and that next
  call still goes into the abandoned call and is lost to the agent — halugraph cannot see a time-out the
  client keeps to itself. Only matching limits prevent that: the seeded numbers (600 / 600) must stay equal,
  and the agent's reference and the user docs say so.
* *(OpenCode)* No such gap: OpenCode cancels the calls it gives up on. A `timeout` lowered in `opencode.json`
  below the reported limit only makes calls end early with `MCP error -32001: Request timed out` while
  progress arrives slower than that timeout (it never does at 15 s unless the timeout is under 15 s); the
  cancel puts any event back in the queue.

**Events in the agent's own terms.** Events read over MCP carry **MCP-dialect instructions**: the same steps
as the client texts (§6.2), naming tool calls with their JSON arguments (`compile_start
{"id":"20260928-181500"}`, `get_graph {"name":…,"resolved":true,"compile_id":…}`) and never
`tools/cmd/halugraph-client`. The HTTP routes queue each event with both texts (`bridge.enqueue(event,
{mcpInstructions})`); `answer`, `timeout` and `shutdown` events are written in both by the bridge; an MCP
agent reads `bridge.inDialect(event, 'mcp')` (MCP texts are kept for the newest 1000 events; an older one
falls back to its client text). The compile text and the `hello` answer also carry the **process note**:
“You are connected over the halugraph MCP tools: where process/*.md or AGENTS.md name a
tools/cmd/halugraph-client command, call the matching halugraph tool instead (tools/doc/halugraph-mcp.md
lists them).” The client texts are byte-for-byte unchanged (checked against a dump of the M5 output). A test
proves every tool an MCP text names exists and accepts the arguments shown. The server log reads “Agent
connected: <name> (MCP)”.

**Resources and prompts.**

* Resources: `halugraph://project` (`project_info`), `halugraph://graph/{name}` (YAML),
  `halugraph://graph/{name}/resolved` (JSON), `halugraph://node/{name}` (YAML), `halugraph://compile/{id}`
  (the record), `halugraph://attachment/{file}` (a PNG / JPEG / GIF / WebP image up to 4 MB as a `blob` of
  the checked bytes, else the facts as JSON). A name is one percent-encoded segment (`synth%2Fvoice`, what
  RFC 6570 expands); the unencoded form works too (a last segment `resolved` then means the resolved graph).
  `{file}` is the asset's file name (an `assets/` in front, encoded or not, is accepted). An invalid name or
  path is a foreign URI (-32602), an unknown entity -32002.
* Prompts: `compile {compile_id?}` and `review {graph?}`, thin wrappers that point at `process/compile.md`
  and `process/review.md` with the matching tool calls (`/mcp__halugraph__compile` and
  `/mcp__halugraph__review` in Claude Code; *(OpenCode)* `/halugraph:compile` and `/halugraph:review` in
  OpenCode).
* *(OpenCode)* **Placeholder arguments.** OpenCode never sends the argument the user typed: whenever it reads a
  command's text (at least on every use) it calls `prompts/get` with each argument set to a positional placeholder
  (`{"compile_id": "$1"}`, `{"graph": "$1"}`), then replaces `$1` with what the user typed after the command (the
  last placeholder gets all remaining words, quotes trimmed; nothing typed → empty). An argument that is exactly
  `$` followed by digits is therefore a **placeholder**, whatever the client: the prompt looks nothing up and
  returns a text that works for any value put in later. The placeholder appears **exactly once**, in a prose
  sentence that also states the empty case, and never inside a JSON sample (an empty value would read
  `{"name":""}`): `compile`: `Work on compile "$1" (empty quotes: the next compile event).` followed by the steps
  with "that compile" — `list_compiles` to find its graph, and the "no such compile → the next compile event" rule
  spelled out instead of decided; `review`: `Review graph "$1" (empty quotes: the main graph, "<main>").` followed
  by samples that say "that graph". A real id (Claude Code passes what the user typed) is looked up as before.
  Every prompt text, in every mode, contains no `` !` `` (OpenCode runs `` !`command` `` in a command template
  through the shell), no `$ARGUMENTS`, no `$` + digits other than the one placeholder it was given, and no `@` at
  the start of a word (OpenCode attaches `@path` as a file) — a test checks all of these over every prompt with
  real and placeholder arguments. `prompts/get` is a read: OpenCode's fetches never greet or connect the agent
  (Presence).
* *(OpenCode)* OpenCode shows resources through its own `list_mcp_resources` / `read_mcp_resource` tools
  (checked against its `read` permission, allowed by default), never subscribes, and puts the server
  `instructions` into its system prompt (`<mcp_instructions>`) — only for an agent that may use at least one
  halugraph tool (so not for the `explore` and `general` subagents, §6.5 Project template).
* Dialogs stay in the halugraph UI (no MCP elicitation), because the artist watches the UI, not the
  terminal.

**Presence** (§6.4).

* `hello` and `wait_for_event` greet: `AgentPresence.transport` becomes `"mcp"` (an HTTP `hello` / `wait`
  sets `"cli"`; the last one wins, other requests never change it), and the session takes a **presence
  hold**: the agent counts as connected while its pipe is open, also between two waits.
* Tool calls are agent activity (once greeted); `initialize`, lists and reads are not. A health check
  (`claude mcp list` opens the relay, asks `initialize` and `tools/list` and closes it after ~250 ms) never
  shows an agent as connected.
* A closed pipe releases the hold and withdraws its waits **without** counting as activity. When the **last**
  greeted pipe closes and the transport is still `mcp` (no CLI `hello` / `wait` came after it), the agent
  quit: it is disconnected **at once**, not after the §6.4 90 s window (measured in the e2e: 0.1 s on Linux,
  0.4–0.9 s on Windows). Its next request (a tool call, `hello`, `wait`) connects it again. After a CLI
  `hello` / `wait` the 90 s window applies, as for any CLI agent.
* Naming: `hello {name}` names the agent as over HTTP. `hello` without a name, and a `wait_for_event` while
  the agent has no name yet (an agent resuming without `hello`, e.g. its relay reconnecting after a crash),
  name it after its client (`clientInfo` from `initialize`): `claude-code` → “Claude Code”,
  `codex-mcp-client` → “Codex”, *(OpenCode)* `opencode` → “OpenCode” (OpenCode sends no `title`; the panel
  would otherwise say “opencode”), otherwise `clientInfo.title`, otherwise `clientInfo.name` (at most 100
  characters). A wait never renames an agent that has a name.

**Project template.**

* `.mcp.json`:
  `{"mcpServers":{"halugraph":{"type":"stdio","command":"node","args":["tools/cmd/halugraph-mcp.mjs"]}}}`. It has
  no `${…}` (never expanded) and no `"timeout"` (in Claude Code it is a hard per-call cap). It is seeded from
  `_mcp.json` (§2.1); the relay `tools/cmd/halugraph-mcp.mjs` is copied verbatim and made executable like the
  rest of `tools/cmd/`.
* `.claude/settings.json` gains:
  * `"enabledMcpjsonServers": ["halugraph"]`;
  * `"env": {"CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS": "0"}`;
  * the permission `"mcp__halugraph"`.

  All three take effect only once the user trusted the folder (Claude's first-run question); then no further
  MCP question follows. `claude mcp list` shows the server as “Pending approval” before that and
  “Connected” after — also while halugraph is not running (the relay answers the handshake itself); checked
  again with 2.1.286 on Linux in the docs check (and Pending from a subfolder of a trusted project). Claude
  Code 2.1.76 (Windows) connects it in `mcp list` even before the folder is trusted.
* **Older projects are not upgraded.** Starting halugraph never adds files to an existing project, so a
  project made before M6 has no `.mcp.json` and its agent keeps using the client. `halugraph init` on it
  restores the missing template files — `.mcp.json`, the relay and `tools/doc/halugraph-mcp.md` — but never
  changes an existing `.claude/settings.json`, `.codex/config.toml` or `AGENTS.md` (§2.1: existing files are
  skipped): Claude Code then asks its own “New MCP server found” question and its waits keep the 100 s cap,
  Codex has no `[mcp_servers.halugraph]` at all, and AGENTS.md has no §13 (checked in the docs check). An
  upgrade path is not specified yet. *(OpenCode)* A project made before OpenCode support has no
  `opencode.json`; OpenCode then starts there with **no** halugraph tools and its permissive defaults (it asks
  for nothing). The launcher says so (§11.6). `halugraph init <folder>` creates the missing `opencode.json` —
  like every missing template file, also ones the artist deleted on purpose (an example graph: delete it
  again) — and never changes an existing one or the `.gitignore`; a project that has its own `opencode.json`
  keeps it, and the user adds halugraph's `mcp.halugraph`, `permission` and `agent` entries by hand
  (`docs/user/agent.md` shows them). A project made before M6 also lacks the relay: `init` restores both.
* `.codex/config.toml` gains `[mcp_servers.halugraph]` with:
  * `command = "node"`, `args = ["tools/cmd/halugraph-mcp.mjs"]`;
  * `startup_timeout_sec = 20`, `tool_timeout_sec = 600`;
  * `default_tools_approval_mode = "approve"`;
  * `env = { HALUGRAPH_MCP_TOOL_TIMEOUT_SEC = "600" }` (Codex passes only a few system variables plus this
    table to the relay).

  Codex runs MCP servers outside its sandbox, so the relay needs no rules exception (the CLI client still
  does).
* *(OpenCode)* `opencode.json` (seeded verbatim from `templates/project/opencode.json`; `templates/opencode.test.ts`
  requires the seeded file to equal this literal, key order included — OpenCode applies the **last** matching
  permission rule, and per-agent rules after the project's):

  ```json
  {
    "$schema": "https://opencode.ai/config.json",
    "mcp": {
      "halugraph": {
        "type": "local",
        "command": ["node", "tools/cmd/halugraph-mcp.mjs"],
        "timeout": 600000,
        "environment": { "HALUGRAPH_MCP_TOOL_TIMEOUT_SEC": "600" }
      }
    },
    "shell": "bash",
    "permission": {
      "halugraph_*": "allow",
      "bash": {
        "*": "ask",
        "tools/cmd/halugraph-client *": "allow",
        "./tools/cmd/halugraph-client *": "allow",
        "python3 tools/cmd/halugraph-client *": "allow",
        "python tools/cmd/halugraph-client *": "allow",
        "tools/cmd/halugraph-client.cmd *": "allow",
        "./tools/cmd/halugraph-client.cmd *": "allow",
        "npm install *": "allow",
        "npm ci *": "allow",
        "npm run *": "allow",
        "npm exec *": "allow",
        "npx vite *": "allow",
        "node *": "allow",
        "cd *": "allow",
        "mkdir *": "allow",
        "cp *": "allow",
        "rsync *": "allow",
        "diff *": "allow",
        "ls *": "allow",
        "cat *": "allow",
        "head *": "allow",
        "tail *": "allow",
        "wc *": "allow",
        "find *": "allow",
        "grep *": "allow",
        "command -v *": "allow",
        "tee *": "allow",
        "test *": "allow",
        "pwd": "allow",
        "git status *": "allow",
        "git diff *": "allow",
        "git log *": "allow",
        "git show *": "allow",
        "echo *": "allow",
        "printf *": "allow",
        "which *": "allow",
        "uname *": "allow",
        "sort *": "allow",
        "uniq *": "allow",
        "basename *": "allow",
        "dirname *": "allow",
        "realpath *": "allow",
        "stat *": "allow",
        "file *": "allow",
        "du *": "allow",
        "rg *": "allow",
        "true": "allow"
      },
      "edit": {
        "*": "ask",
        "agents/*": "allow",
        "graphs/*": "allow",
        "nodes/*": "allow",
        "agents/compiles/????????-??????/input/*": "deny",
        "agents/compiles/????????-??????-?/input/*": "deny",
        "agents/compiles/????????-??????-??/input/*": "deny",
        "agents/compiles/????????-??????/compile.json": "deny",
        "agents/compiles/????????-??????-?/compile.json": "deny",
        "agents/compiles/????????-??????-??/compile.json": "deny",
        "assets/*": "deny"
      },
      "webfetch": "ask",
      "websearch": "ask"
    },
    "agent": {
      "explore": {
        "permission": {
          "*": "deny",
          "read": { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" },
          "glob": "allow",
          "grep": "allow",
          "list": "allow"
        }
      },
      "general": {
        "permission": {
          "halugraph_*": "deny",
          "bash": { "*halugraph-client*": "deny" }
        }
      },
      "plan": {
        "permission": {
          "edit": { "*": "deny", ".opencode/plans/*.md": "allow" }
        }
      }
    }
  }
  ```

  * `mcp.halugraph.command` is `.mcp.json`'s `command` + `args` (a test compares them, like
    `.codex/config.toml`'s). `timeout` is milliseconds and covers the start-up handshake too (harmless: the relay
    answers it itself while halugraph is down); `timeout / 1000` equals `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC` (a test).
    No `enabled` (true by default) and no other key.
  * **OpenCode ignores keys it does not know** (1.18.34 decodes its config with `onExcessProperty: "ignore"`;
    measured: a bogus key at the root and inside `mcp.<server>` loads with exit 0 and is dropped). A misspelt key,
    or one a later OpenCode renames, therefore fails **silently**: no halugraph tools (`mcp`), PowerShell instead of
    Git Bash on Windows (`shell`), or OpenCode's allow-everything defaults (`permission`, `agent`). So the opt-in
    run (Tests below) asserts the **effective** config and the **effective** per-agent rules that OpenCode prints,
    and runs again against every new OpenCode version halugraph pins or names as checked (`templates/PROCESS.md`;
    `OPENCODE_CHECKED_VERSIONS`, §11.6); the vendored schema subset only catches typos in the default test run.
    OpenCode is also moving to a v2 config (`opencode2`, a `permissions` key, per-server timeouts split in three):
    1.18.34 lowers v1 files and refuses v2's `permissions` in a v1 run; the seeded file stays v1 until a checked
    version needs otherwise.
  * OpenCode's matcher (1.18.34, `core/src/util/wildcard.ts`): `*` matches anything **including `/` and spaces**,
    `?` exactly one character (also `/`), a pattern ending in `" *"` also matches the bare command (`ls *` matches
    `ls`), `\` counts as `/`, and on Windows letter case is ignored; the permission key is a pattern too. Rules are
    evaluated last-match-wins, so `"*"` comes first and the denies last. A bash command line is split into its
    commands and each must pass (`cd` is never asked); the pattern is the command with its redirections.
  * **What the rules do** (each verdict measured with `opencode debug agent …`, §11.10 has the table):
    * `"halugraph_*": "allow"` — the halugraph tools run without a question, also for a user whose own OpenCode
      config asks for every tool (`"permission": "ask"`). OpenCode merges the project's rules over **every**
      agent's built-in rules, so the agent blocks below take them away from the subagents again.
    * `bash` — `"*": "ask"` first (it also replaces a global `"*": "allow"` of the user for bash), then every
      command `.claude/settings.json` allows (each `Bash(x *)` → `"x *"`, each `Bash(x)` without a `Bash(x *)` →
      `"x"`, each `PowerShell(…)` client rule → its `/` spelling), then **a named list of everyday commands**
      Claude Code runs without asking by itself when they only read (`echo`, `printf`, `which`, `uname`, `sort`,
      `uniq`, `basename`, `dirname`, `realpath`, `stat`, `file`, `du`, `rg`, `true`), so OpenCode does not stop
      the loop for them — every question blocks the terminal tab, which the artist does not watch. They are
      **not read-only in OpenCode**: Claude Code checks their flags and redirections, OpenCode matches the whole
      command, redirections included, and path-checks only a few file commands (`rm`, `cp`, `mv`, `mkdir`,
      `touch`, `chmod`, `chown`, `cat`, `cd`; `tool/shell.ts`) — so `echo x > AGENTS.md`, `printf … >> f`,
      `sort -o f`, `uniq in out` (writes) and `rg --pre <program>` (runs one) run without a question too, and
      the edit rules below cover OpenCode's edit tools, not what a command writes (a test records these
      verdicts; `docs/user/agent.md` says so). `xargs`, `sed` and `env` stay asked (their everyday use is to run
      or rewrite something). The list is not a security boundary (`node *`, `cp *` and `tee *` are allowed, as
      for Claude Code); it decides what runs without a question. A test requires Claude's set ⊆ OpenCode's set
      and the difference to equal the named list (`OPENCODE_EXTRA_BASH` in `templates/opencode.test.ts`).
    * `edit` — `"*": "ask"` first, `agents/`, `graphs/`, `nodes/` allowed, then Claude's denies. Because `*`
      crosses `/`, Claude's `Edit(agents/compiles/*/input/**)` cannot be written as `agents/compiles/*/input/*`:
      that would also deny `app/src/input/keys.ts` of every compile. The denies name the compile id's shape instead
      (`YYYYMMDD-HHMMSS`, optionally `-N`, `src/server/timestamp.ts`): suffixes up to two digits are covered — an
      id with a suffix of three or more digits (100 compiles in one second) is not, and `timestamp.ts` allows any
      length; a test generates ids with `isCompileId` and checks every verdict, and records that `?` also matches
      `/` (`agents/compiles/abc/defg-hijklm/input/x` is denied too: no such path exists). Edit patterns are
      relative to the **git work tree root**: a project nested in a larger repository (§2.2) matches none of the
      allow or deny rules, so every edit there asks (safe and noisy; the docs say so). `*/`-prefixed rules would
      cover it but `*/assets/*` would also deny a compile app's own `src/assets/`, so there are none.
    * `webfetch`, `websearch` ask (as Claude Code's WebFetch).
    * `agent.explore` — `"*": "deny"`, then `read` (OpenCode's own `.env` rules), `glob`, `grep`, `list`: the
      read-only subagent reads and searches only. OpenCode's own `explore` may run **any** command without asking;
      the project's rules would otherwise give it the allowed commands, the edits under `agents/` and the halugraph
      tools.
    * `agent.general` — `"halugraph_*": "deny"` (the tools are hidden, and OpenCode then also leaves halugraph's
      instructions out of its system prompt) and `"*halugraph-client*": "deny"` for bash (every spelling: relative,
      absolute, `python3 …`, `.cmd`; also a `cat` or `grep` of a file with that name — the subagent reads those with
      its read tool): a subagent that waited would take the lead's events. Its other commands and edits follow the
      project's rules; OpenCode itself denies it `todowrite`, `question` and (for every subagent) `task`.
    * `agent.plan` — plan mode's own rule back: no edits except its plan file `.opencode/plans/*.md` (OpenCode
      writes plans into the work tree of a git project; `.gitignore` ignores them). Its commands follow the
      project's rules (OpenCode's own plan mode runs any command).
    * Not set, so OpenCode's defaults apply: `read` (with `.env` asks), `glob`, `grep`, `list`, `task`,
      `todowrite`, `question`, `skill` allowed; `external_directory` asked except OpenCode's own temp and output
      folders; `doom_loop` asked; **other MCP servers' tools allowed** (Claude Code asks for those; a catch-all
      rule here was measured and rejected, §11.10; the docs say so).
    * A custom agent the user defines gets the project's rules, including `halugraph_*` (the docs say: deny it
      there for a subagent of your own).
  * **The user's own OpenCode config** merges **before** the project's (measured; §11.10 has the cases). A global
    `"permission": "ask"` is kept: everything the project does not allow asks. A global rule for `bash` or `edit`
    is merged under the project's: a global deny of a command or path the project allows, a global `"bash":
    "deny"` (replaced by the project's object) or a global `"edit": "ask"` no longer holds in a halugraph project;
    a deny that must hold everywhere goes under `agent.build.permission` (and `agent.plan.permission`) in the user's
    own config, which OpenCode applies after the project's rules (measured: `git push` then stays denied).
  * No `instructions` key: OpenCode reads `AGENTS.md` by itself (and `CLAUDE.md` only when there is no
    `AGENTS.md`, so the manual is not loaded twice).
* `AGENTS.md` **§13 MCP tools** (appended, so §1–§12 keep their numbers; §1 points to it before any client
  command): when the halugraph MCP tools are present (`mcp__halugraph__…` in Claude Code, the
  `mcp__halugraph` tools in Codex, *(OpenCode)* `halugraph_…` in OpenCode), the agent uses them instead of the
  client (`hello`, then the `wait_for_event` loop, never two waits at once, the "moved to the background"
  rule); shell pipelines in `process/` keep the client, and the client stays the fallback. AGENTS.md stays
  under its 19700-byte budget (19569 bytes; `AGENTS_MD_BUDGET` in `templates/agentsMdBudget.ts`, checked by
  `templates.test.ts`, `mcp-template.test.ts` and `compile-guidelines.test.ts`). Details live
  in **`tools/doc/halugraph-mcp.md`**: one row per tool with its client command, results and errors
  (`{error, hint, status}`), resources and prompts, the wait limits per agent (the dialog
  tools included), how the relay finds halugraph, setup checks and troubleshooting.
  `process/compile.md` maps the commands onto the tools and has the agent look at reference pictures with
  `get_attachment`.

**Tests.**

* Unit tests of the core (`src/server/mcp/*.test.ts`): framing (UTF-8 split at every byte, the byte limit,
  linear time as a `cpuMs` budget), argument schemas, the caps table and the header as untrusted input,
  every method and error code, the version table, batches, ids, progress, cancellation, resources,
  prompts, logging, results and hints in MCP terms (with a source guard over the shared services' hints).
  *(OpenCode)* Also: the `opencode` rows of the caps table (also `OpenCode`, a limit under 70 s, nothing
  reported → 50), `PROGRESS_INTERVAL_MS ≤ 30 000`, `agentNameFor({name: 'opencode'})`, and `prompts.test.ts`:
  placeholder arguments (`$1`, `$12`) never look anything up and never produce the "There is no compile" text,
  the placeholder appears exactly once and never inside a JSON sample (`{…"$1"…}`), real ids still look up,
  and the forbidden forms (`` !` ``, `$ARGUMENTS`, a foreign `$N`, a word-initial `@`) never appear.
* `session.test.ts` — an in-memory duplex with the real bridge, store and compiles: health check, presence
  hold and the drop at once, naming, activity, the seeded cancel / event and close / event races
  (“answered or queued, exactly once”), an HTTP long-poll and an MCP wait at once, dialog answers exactly
  once, superseded calls (the Codex scenario — a call dropped without a cancel, then a new wait —, a value
  held at that very moment, a poll, the dialog and cross-tool variants, calls that do not wait supersede
  nothing, other connections and an HTTP long-poll untouched, a seeded race of new calls / events /
  answers / cancels / close: exactly once, never into a superseded call), the caps, shutdown, the
  `initialize` deadline, oversized lines, a stuck reader. *(OpenCode)* Also: a late `notifications/cancelled`
  ~0.3 s after every result (the OpenCode pattern) never re-queues an event, never turns a delivered dialog
  answer into an `answer` event, and never touches a newer call; a `prompts/list` +
  `prompts/get {"compile_id":"$1"}` before `hello` neither greets nor connects the agent.
* `integration.test.ts` — the real server in-process, driven over the agent socket (Windows: named pipe) by
  the official client `@modelcontextprotocol/client` (a pinned devDependency; its zod schemas are the
  conformance check, and results are validated against each tool's `outputSchema`): every tool, the seeded
  sketch as image content, the caps through progress totals, cancel / close, resources and subscriptions on
  real file edits, prompts, logging, the security rules (Host / Origin, browser-shaped upgrades on both
  listeners, the preview listener, refusals, 426, the session limit), presence, the shutdown event within
  3 s, restart, and the version fallback of an auto-negotiating client.
* `relay.test.ts` — the same server behind the **seeded relay**, spawned the way the CLIs start it
  (`spawnNodeWatched`, cwd = the project, the relative path): tools, an image, a subscription, the env header
  → the 540 s cap, a health check, presence dropped when stdin ends, offline start, restart (the agent named
  from `clientInfo`), Codex dropping calls without a cancel (a raw line client: the next `wait_for_event`
  supersedes them; a message and a dialog answer each arrive once), and every relay exits by itself and is
  gone from the OS process table (`ps` / `Win32_Process`). *(OpenCode)* Also: an `opencode` client behind the
  seeded relay with the environment of the seeded `opencode.json` (read from the file, not copied) → the 540 s
  cap; the late cancel after a result, also right after a relay reconnect, cancels nothing. `server.test.ts`:
  a server child process with an MCP wait blocked shuts down, closes the pipe and exits by itself.
* `templates/mcp-relay.test.ts` — the relay's helpers as a library and the real relay process against a fake
  halugraph (`templates/mcpRelayHarness.ts`): byte-exact piping, big lines, unicode, junk lines, offline
  start, the replay with private ids, in-flight failures, the reconnect storm, refused upgrades, the trust
  rules (a foreign root, a remote url, Windows letter case, a FIFO / `/dev/zero` / folder / oversized
  instance.json), the exit paths; the wire constants equal `src/shared/api.ts`. Its defences: a source
  guard against whole-file reads, the `LIMITS` defaults and that `HALUGRAPH_MCP_TEST_LIMITS` only lowers
  them, `parentGone` for both platforms, and the real process with lowered limits — the agent CLI killed
  hard while another process holds its pipes (the relay gone from `ps` / `Win32_Process` within seconds),
  a client that stops reading, a halugraph that stops reading, unsent output over the cap both ways, an
  endless line from halugraph, a client line over the limit (-32600, the id first or last), the bounded
  queue while halugraph hangs, a burst offline, unread log lines, nothing forwarded after a dropped
  connection, the memory ceiling, a stdin read error (POSIX: its socket reset), and no spinning (offline,
  and against a halugraph that drops every connection).
  `templates/mcp-template.test.ts` — the template's files against this section (it parses the `.mcp.json`
  literal and the tool table above, and checks that `tools/doc/halugraph-mcp.md` lists exactly these tools,
  resources and limits), a seeded project, and the seeded relay started as each CLI starts it. *(OpenCode)*
  The seeded relay started from `opencode.json` exactly as OpenCode starts it (`command[0]` with
  `command.slice(1)`, cwd = the project, the environment merged over the test's own) answers `initialize` from
  `clientInfo {name: "opencode"}` and reports `{"toolTimeoutSec":"600"}`;
  `timeout / 1000 − 60 ≥ waitCapSeconds('opencode', …)`. Opt-in, with a scratch home and no model:
  `HALUGRAPH_TEST_CLAUDE=<claude>` runs `claude mcp list` (untrusted / trusted, and with halugraph running:
  the settings' environment reaches the relay → the 540 s cap); `HALUGRAPH_TEST_CODEX=<codex>` runs
  `codex mcp get halugraph --json` and `codex debug prompt-input` (the tools listed through the relay).
  `HALUGRAPH_TEST_RELAY_NODE=<node>` runs the relay suites on another Node (18.20.8: green on Linux).
* *(OpenCode)* **`templates/opencode.test.ts`** — the file against the literal above and a vendored subset of
  OpenCode 1.18.34's config schema (`templates/opencode-schema.json`: the root keys, `McpLocalConfig`, the
  permission keys, the agent keys; a typo guard only), the bash mapping (Claude's set ⊆ the file's set, the
  difference = `OPENCODE_EXTRA_BASH`), the agent blocks (explore's first rule `"*": "deny"`, general's two
  denies, plan's edit rule), and the verdicts of the §11.10 table for build, plan, explore and general
  computed from the file's own rules with a copy of OpenCode's matcher (`templates/opencodeRules.ts`, POSIX
  and Windows matching; seeded compile ids from `isCompileId`).
* *(OpenCode)* **Opt-in, `HALUGRAPH_TEST_OPENCODE=<opencode>`**, run with an **allowlisted environment** (only
  `PATH`, `TERM`, `LANG`, on Windows `SystemRoot`, `ComSpec`, `PATHEXT`, `TEMP`, `TMP`; never the developer's
  `*_API_KEY`, `OPENCODE_*` or `XDG_*`), a scratch home (`HOME` / `USERPROFILE` and the four `XDG_*` folders
  in a temp dir), `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_MODELS_FETCH=1`, and **a fake
  OpenAI-compatible model** injected with `OPENCODE_CONFIG_CONTENT` (`enabled_providers: ["fake"]`,
  `disabled_providers: ["opencode"]`, `model` `fake/m`; no models catalogue is needed — measured; the seeded
  file is never edited), so nothing reaches OpenCode Zen or a real model:
  * `opencode --version` parses as a checked version (`OPENCODE_CHECKED_VERSIONS`);
  * `opencode debug config` in a seeded project prints the **effective** values: `mcp.halugraph` (command,
    `timeout` 600000, the `environment`), `shell` `"bash"`, the permission keys in file order, `bash["*"]`
    `"ask"`, every deny present, `agent.explore` / `general` / `plan` present;
  * `opencode debug agent build|plan|explore|general` — the printed rule lists, evaluated with
    `opencodeRules.ts` (last match; a tool is hidden when its last matching rule is `*` / deny), give the
    §11.10 verdict table, and explore's tool list is exactly `read`, `glob`, `grep`; repeated with each global
    config of the §11.10 merge table in the scratch home (the verdicts listed there);
  * `opencode mcp list` shows halugraph connected, also while halugraph is not running;
  * `opencode run --format json` with a scripted fake model (`templates/opencodeFakeModel.ts`) in a seeded
    project against a real in-process halugraph (`run` rejects every question, so only what the project allows
    happens): the build request lists the `halugraph_<tool>` names and carries `AGENTS.md` and the
    `<mcp_instructions>`; `halugraph_hello` connects "OpenCode" via MCP with the 540 s cap; **three identical
    `halugraph_wait_for_event {}` calls in a row** (each in its own step) raise no `doom_loop` question (it
    would be rejected visibly); a message queued during a wait is returned exactly once (after OpenCode's late
    cancel the queue is empty); `bash` runs `tools/cmd/halugraph-client status agent …`, `uname -s` and `pwd`
    (Windows: `MINGW…` and a POSIX path — `/c/…`, or `/tmp/…` for a folder under `%TEMP%`, which Git for
    Windows mounts there —, which proves Git Bash) while `curl …` is refused; an edit of
    `agents/memory.md` is applied, one of `AGENTS.md` and one of a compile's `input/` file are refused, one of
    `app/src/input/keys.ts` is applied; a `task` to `general` whose step runs
    `tools/cmd/halugraph-client wait` is refused, and that request lists no `halugraph_*` tool and no
    `<mcp_instructions>`; `prompts/get` arrived with `$1`; afterwards no `opencode`, relay, `node` or `npm`
    process is left (OpenCode installs its plugin package in-process, into the scratch config folder; its
    failure offline is harmless).
* e2e: `e2e/mcp-compile-loop.spec.ts` — the compile loop over MCP with a scripted fake agent
  (`e2e/fake-agents/mcp-agent.mjs`: the official client's `StdioClientTransport` starting the project's
  relay): connected *via MCP* in the UI → F5 → `wait_for_event` → `compile_start` / `compile_progress` →
  `get_attachment` returns the uploaded reference picture as image content → `ask_user` answered in the UI
  → `report_error` in Problems → build → `compile_done` → the Preview; the drop at once when the agent
  quits; a server restart mid-wait (`shutdown` event, the relay reconnects, a message reaches the agent); an
  agent on the python client shows *via the command-line client*. `e2e/mcp-fake-agent.spec.ts` tests the
  fake agent against a stub server. The e2e leftover guard records the fake agent's and its relay's pids
  (the relay's command line names no path, and Windows cannot read a process's environment). *(OpenCode)*
  `mcp-compile-loop.spec.ts` runs the loop once more as OpenCode (`startMcpAgent({client: 'opencode'})`:
  `clientInfo.name` `opencode`, the relay environment read from the seeded `opencode.json`, a late cancel
  after every result, the placeholder prompt fetch at start and between two waits, `hello` without a name):
  connected *via MCP* as "OpenCode" (named from its `clientInfo`), the compile finishes, each message arrives
  exactly once. `mcp-fake-agent.spec.ts` pins the fake's `--late-cancel` (never for a call still running),
  `--placeholder-prompts` and `--no-hello-name`.
* Everything above runs on Linux and real Windows (named pipe, Windows Node, the Windows process table);
  the opt-in CLI checks ran with Claude Code 2.1.286 / Codex 0.159.3 on Linux and Claude Code 2.1.76 /
  Codex 0.159.3 on Windows; *(OpenCode)* `HALUGRAPH_TEST_OPENCODE` with OpenCode 1.18.34 on Linux and
  1.18.34 on Windows 11 (npm's `opencode.cmd`; 42 of 42).
* Not automated yet: a real-model smoke test with Claude Code, Codex and *(OpenCode)* OpenCode (M8) — whether
  the agents keep the `wait_for_event` loop going and follow the "moved to the background" rule.

M6 results (fresh runs at the end of the milestone, after the two final fixes — superseded calls and the
relay's watchdog —, same machine as §10, one suite after the other; the opt-in rows are from the docs check
and the documentation steward the same day). Linux was green at once; the first Windows vitest run had two
failures — a race in the relay watchdog test's own check (fixed in the test) and the intermittent
`watcher.test.ts` barrier on Windows (green in the re-run; its timeout now names what the watcher reported)
— and the Windows numbers are the clean re-run (CHANGELOG):

| suite | Linux | Windows |
|---|---|---|
| `npm run typecheck` (repo + templates) | clean | clean |
| vitest (node + ui projects) | 8175 passed, 43 skipped (259 files + 1 skipped) | 8166 passed, 51 skipped (259 files + 1 skipped) |
| python client tests (`npm run test:py`) | 335 run, 15 skipped | 335 run, 22 skipped |
| Playwright (whole suite, 38 spec files) | 256 passed (6 workers, the config's default, 4.8 min) | 254 passed, 2 skipped (Linux-only sound-server check; POSIX-only SIGTERM case of `mcp-fake-agent.spec.ts`; `--workers=2`, 16.2 min) |
| opt-in real CLIs (`templates/mcp-template.test.ts`) | 33 passed (again in the docs check) | 32 passed, 1 skipped (POSIX-only executable bit) |

## 7. Web UI

React 19 + MUI 9 + dockview-react + @xyflow/react + zustand, dark VS-Code-like theme (light theme toggle).
Built by Vite from `src/ui` into `dist/ui`.

M1 built the **UI foundation** (shell, store, workbench, commands, dialogs, notifications, API clients);
M2 built everything on it: the graph editor with custom ports, the Inspector, the Explorer, Library,
Problems, Agent, Preview, Compiles, History and Welcome panels, the node type editor, the Docs panel with
the user guide (`docs/user/*.md`), the shortcuts dialog and the interactive tutorial. Where the
implementation refines this section it is marked *(M1)* or *(M2)*; the folder map of `src/ui` is in
`src/ui/README.md`, the contracts between panels in `src/ui/AGENTS.md`.

### 7.1 Layout

```
┌ MenuBar: logo · project name · File Edit View Run Help ·······  [Save●] [▶ Compile ⟳] [agent chip] [☀] [🔔] ┐
├ dockview workbench ────────────────────────────────────────────────────────────────────────────────────────┤
│ left: Explorer | Library │ center: editor tabs (graphs, node types, docs, welcome)  │ right: Inspector       │
│                          │──────────────────────────────────────────────────────────│────────────────────────│
│                          │ bottom: Problems | Agent | Compiles | History | Terminal │ Preview                │
├ StatusBar: ● agent waiting · ⟳ Compiling main… ▓▓▓░ · 1 question · ⚠ 2 ⛔ 1 · git a1b2c3d · http://…/preview/latest/ ┤
```

Panels are dockview panels (movable, tab-able, floating); layout persists in localStorage
(`halugraph.layout.v1`); View → Reset layout. Panel ids: `explorer`, `library`, `inspector`, `preview`,
`problems`, `agent`, `compiles`, `history`, `welcome`; editors: `graph:<name>`, `node:<name>`,
`docs:<page>`; *(M5)* terminal tabs `terminal:<session id>` and the placeholder `terminal` (§11.1), in the
bottom group by default. Each panel root element has `data-tour="<panel id>"`; also `data-tour="compile-button"`,
`"save-button"`, `"statusbar"`, `"menubar"`; *(M7)* `"push-button"`.

A thin busy indicator (MUI LinearProgress) at the top of the status bar + a spinner in the Compile button
show while any status is `busy` or a compile is queued/running. They never block interaction.

*(M1)* Layout details as implemented:

* The bottom group (Problems | Agent | Compiles | History) sits **under the editor area only**, between
  the side columns (the VS Code convention); the left column and the right column (Inspector over Preview)
  are full height.
* The layout is saved debounced and flushed on `pagehide` / unmount; an invalid or unknown saved layout
  falls back to the default. Reset layout keeps the open editors.
* Editor tabs: opening an open editor focuses it; a dirty dot (orange when the file changed on disk) turns
  into a close button on hover; middle-click closes; tabs follow renames and close for docs deleted while
  the UI runs. Panel (tool-window) tabs have no close button — they close via middle-click or the tab
  context menu (Close / Close Others / Close All / Maximize / Float) and reopen from **View**.
* Themes: dark (VS Code Dark Modern: editor `#1f1f1f`, sidebars `#181818`, borders `#2b2b2b`, accent
  `#0078d4`) and light (Light Modern, accent `#005fb8` for contrast), toggled from the menu bar / View and
  stored in localStorage `halugraph.theme`. Compact density; Inter / system UI font, monospace for code.
* `window.__halugraph = { store, ui, workbench, runCommand, notify }` is set at startup for debugging and
  e2e tests (not a public API for projects).

*(M2)* As implemented:

* The **Preview** panel is always rendered (dockview `renderer: 'always'`, also applied to layouts saved by
  older versions), so the running app never reloads when its tab is hidden in a shared group. The
  workbench is memoized: App re-renders cause no dockview re-layout (only a theme change pushes the
  `theme` option).
* **Every panel is implemented** (§7.3–§7.5); besides the ids above the tutorial relies on the hooks
  `data-tour="inspector-action"` (the Inspector's action editor), xyflow's `.react-flow` pane and
  `.react-flow__node[data-id]` inside `[data-tour="graph:<name>"]`, and the Library rows'
  `data-item="e:<section>:<type>"`.
* Light-theme status colours are text-grade (error `#d1242f`, warning `#9a6700`, info `#0969da`, success
  `#1a7f37`: at least 4.5:1 on editor, sidebar and widget surfaces, enforced by a test); dark is unchanged.
  Single-line inputs end overflowing text with an ellipsis.
* Per-browser preferences in localStorage: `halugraph.layout.v1`, `halugraph.theme`,
  `halugraph.tutorial.v1`, `halugraph.explorer.v1`, `halugraph.library.v1`, `halugraph.library.recent.v1`,
  `halugraph.inspector.sections`, `halugraph.problems.filters.v1`, `halugraph.preview.device`,
  `halugraph.preview.enabled` (`'0'` = the Preview is off, §7.5), `halugraph.agent.draft`, `halugraph.graph.minimap`, `halugraph.graph.snap`; *(M4)*
  `halugraph.terminalShell.v1`; *(M5)* `halugraph.launcher.v1` (the launcher's choice per project root) and
  `halugraph.terminal.screenReader.v1`; `halugraph.bottomPanel.autoCollapse.v1` (`'1'` = View → Auto-collapse
  bottom panel is on; see below). localStorage is per origin
  (host:port), so a project opened on another port starts fresh. *(M7)* Behind the cloud gateway one origin
  holds many users and projects: the layout, Explorer, Library recent, Preview on / off and Agent draft keys are per project,
  the tutorial and launcher keys per user (`scopedKey`, `src/ui/state/storageScope.ts`; §13.6 item 2); every
  key in `src/ui` has a recorded decision (a test fails on a new key without one).

**The bottom panel** (a follow-up after M7: `src/ui/layout/placement.ts`, `bottomArea.ts`, `autoCollapse.ts`,
`bottomPanel.ts`):

* **Taller by default.** A fresh or reset layout gives the bottom group 35 % of the workbench height, clamped to
  320–420 px, but never more than 45 % of it (a small window keeps its editor) nor less than 100 px
  (`defaultBottomHeight`; it was a fixed 220 px): a terminal shows 15 rows at 1280×800 and 16 at 1600×1000 (9
  before). A bottom group re-opened after all its panels were closed gets the same height. Saved layouts keep their
  own sizes: `halugraph.layout.v1` and its format are unchanged.
* **View → Auto-collapse bottom panel** (`view.autoCollapseBottom`, no key; a checkable menu item —
  `role="menuitemcheckbox"`, `MENU_CHECKS` in `commands/menus.ts` — and in the palette, whose detail says *On* /
  *Off*), off by default, remembered per browser (`halugraph.bottomPanel.autoCollapse.v1`). While it is on, the
  **bottom area** — the group, or row of groups side by side, under the editor area that holds Problems, Agent,
  Compiles, History or a terminal and no editor (`findBottomArea`) — collapses to its tab strip when the user works
  elsewhere: a click in the editor area, the canvas or the side bars (decided when the press ended and its click
  ran: never in the middle of a drag, a splitter resize or a box selection, and not when that click showed a bottom
  panel), or the keyboard focus moving there. It never collapses while the focus is inside it (typing in a
  terminal), nor for focus that a click inside it sent elsewhere (a Problems row revealing its node). It expands on
  a click on its tab strip (when the press ends; dragging a tab out of the strip keeps it collapsed), on anything
  that shows one of its panels (`workbench.showPanel`, `` Ctrl+` ``, Ctrl+Shift+M, Ctrl+Shift+Y, a panel of it
  becoming active) and on focus moving into it (Tab) — always to its last expanded height, never the strip's. A
  page starts collapsed while the setting is on; turning it off expands at once; Reset layout gives the default
  height, expanded. Nothing collapses without a bottom area (all editors closed) or while a group is maximized.
* **The pin** (`layout/BottomPanelPin.tsx`, dockview's right header-actions slot): a pushpin at the far right of
  the bottom area's tab strip — on its rightmost group only (`pinGroupOf`; `useBottomPanel` `pinGroup`), never on
  an editor group or a side bar, and also while the area is collapsed. Visual Studio's semantics: **pinned** (the
  pin upright, `text.secondary`) = the panel stays open = the setting off; **unpinned** (the pin on its side, the
  accent colour) = auto-collapse on. A click toggles that one setting (the View menu's check mark follows, and the
  other way round) and does nothing else: it never collapses or expands the area by itself — turning the setting
  off expands it (above). A toggle button with the stable name *Keep the bottom panel open* and `aria-pressed`
  (pressed = pinned); its tooltip: *Pinned: the panel stays open — click to auto-hide it* / *Auto-hide: the panel
  folds away while you work elsewhere — click to keep it open*. Reachable with Tab (focus moving onto it expands a
  collapsed area, as for its tabs); a mouse press does not move the keyboard focus (a terminal keeps it).
* **Collapsed** = the area's groups held at their tab strip's height (dockview collapses only edge groups); the
  strip stays where it was, its tabs stay in the tab order, look unselected and carry `aria-expanded="false"`
  (`"true"` when expanded; none while the setting is off); the workbench root (`data-testid="workbench"`) carries
  `data-bottom-panel="collapsed"` / `"expanded"`. A collapsed area is saved at its expanded height, so a reload
  (or an older version) never restores the strip.
* Collapsing and expanding take ~140 ms, eased (none with `prefers-reduced-motion`); meanwhile, and as long as the
  area stays collapsed (also when a page starts collapsed), the visible panels keep their expanded size (clipped), so a
  terminal never sees an in-between size nor the strip's (it keeps its PTY size) and refits once, to the size it then
  has, when the area expands.

*(M7)* **Push and the cloud** (§13.6, §13.8), inert in local mode except Push:

* menu bar: **Push** (`data-tour="push-button"`, test id `push-button`) between Save and Compile — the
  `git.push` command; disabled with the reason as tooltip without git, a repository or a commit; a spinner
  while a push / pull runs. **File** gains *Push* after *Save with message…* and, in the cloud only
  (`Command.visible`), *Publish…*, *(M7, zip)* *Download project as .zip…* (§13.15), *Dashboard* and *Restart
  workspace…* at the end (dividers next to hidden items collapse).
* status bar: `↑N` after the git head (test id `status-git`, click = Push) while saved commits are not
  pushed, *Pushing…* / *Pulling…* while one runs; in the cloud *Signed out* / *Access removed* /
  *Workspace stopped* (test id `status-session`, click shows the dialog again) instead of *Reconnecting…*.
* under the menu bar in the cloud: the usage banner from 80 % (`cloud-usage-banner`, `data-level`) and
  *halugraph was updated — Restart workspace* (`cloud-outdated-banner`); the dialog *You were signed out* /
  *Your access was removed* / *Your workspace stopped — reload to start it* (`session-dialog`,
  `data-ended`).
* toasts may be progress toasts (a spinner, no auto-hide) that `updateToast` turns into their result.
* `window.__halugraph` also has `git` (`useGit`) and `cloudSession` (`useCloudSession`).
* Every URL the server sends that becomes a link, a frame or a new tab (preview URLs, the GitHub
  authorization, the dashboard, sign-in) must be http(s) — sign-in and dashboard links on the page's own
  origin — because in the cloud it passes through the user's workspace (`safeHttpUrl`, `sameOriginHref`).

*(M6)* **How the agent is connected** (`AgentPresence.transport`, §6.4) is shown only while an agent is
connected; an absent value (an older server) or one outside `mcp` / `cli` shows nothing and keeps the M5
wording (`src/ui/panels/agent/transport.tsx`: `shownTransport`, `transportSentence`, `transportExplanation`,
`<TransportNote/>`):

* menu bar **agent chip**: the label is unchanged; its tooltip becomes the transport sentence plus the
  state — “Claude Code is connected via MCP. It is waiting for work.” or “… It is working; new requests
  wait in its queue.” (“via the command-line client” for `cli`) — and the chip carries `data-transport`;
* status bar **agent item**: a tiny “MCP” tag after the presence for an MCP agent (none for the client) and
  the tooltip “<name> is connected via MCP. [N events queued for the agent.] Click for the Agent panel.”;
  the item carries `data-transport`;
* Agent panel and Welcome: see §7.5.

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
  hlg: HlgFile | null; hlgDirty: boolean;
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
  setHlg(patch: Partial<HlgFile>): void;
  // persistence & agent
  isDirty(): boolean;
  save(message?: string): Promise<SaveResponse>;         // POST /api/save with all dirty docs, deletes, hlg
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
A clean doc whose file was **deleted** stays for `UNLINK_GRACE_MS` (1.5 s, `store.ts`), then the store
fetches it again: written back meanwhile (an editor's or an agent's delete + create, `git stash` / `pop`)
it reloads as one undo step and keeps its tab, undo history and selection (a file event of the doc
cancels the wait); still gone, it is removed with `docRemoved {kind, name, external: true}` — its open
tab **stays** (“Graph not found … If its file comes back, it shows here again.”; still `activeGraph`) and
shows the doc again when the file returns (the viewport from the per-graph memory). Meanwhile the gone
graph is no message context and no “Compile active graph” target: everything that acts on the graph uses
`liveActiveGraph()` (`state/selectors.ts`: `activeGraph` only while that graph exists). Edited during
the wait, it gets the “deleted on disk” conflict. Every **message to the agent** (the Agent panel,
Inspector › Ask the agent, Problems › Ask agent to fix, the node menu, `agent.message`: `sendToAgent` in
`commands/builtin.ts`) saves unsaved edits first, like Compile (Overwrite / Cancel first for docs in
conflict; Cancel sends nothing, a failed save sends nothing): the agent reads the files, so it sees what
the artist sees, and its edits then find clean docs that reload instead of becoming conflicts. The typed
text is never lost: the composer boxes keep it, and the dialogs (the node menu, `agent.message`:
`messageAgentInDialog`) open again with it and say why it was not sent. Edits made while the agent works
still get the conflict.

*(M1)* The store as implemented (additive to the contract above):

* Extra fields: `DocState.onDisk` (a file exists for the name) and `DocState.file` (project-relative path);
  `GraphState.lastEdit` (undo coalescing bookkeeping); `Store.saving`; `Store.hlgBase`. Extra actions:
  `resolveConflict(kind, name, 'reload' | 'keep')`, `refreshHistory()`, `dispose()`. `createAppStore(deps)`
  builds an isolated store (tests).
* `validation` = `validateProject(in-memory docs)` **plus the YAML parse diagnostics** of the loaded docs,
  de-duplicated by id (one list for the Problems panel); debounced 100 ms. A doc's YAML diagnostics are
  cleared when the UI saves it and when it is renamed.
* `dirty` compares `doc` with `base` deeply (undoing back to the saved version makes a doc clean).
  `updateGraph` ignores results that deep-equal the current doc (no undo step, no re-render); edits with
  `history: false` keep the undo stack but clear redo; reloading a clean doc from disk is an undoable step.
  Renames move the doc with its undo history and are all-or-nothing.
* `save()` always POSTs — `{}` when nothing is dirty — so pending changes on disk (e.g. agent edits) still
  get committed; saves run one at a time. `compile()` saves first when dirty. *(M6)* The answer to
  `POST /api/compile` only **adds** a compile the live stream (WebSocket `compile` / `state`) has not shown
  yet: on a busy machine the agent's `compile start` can arrive first, and the late answer (the record as
  created, `queued`) put the Compile button back to “Queued…” while the agent worked.
* Loading: `GET /api/all` (shape-checked; a malformed answer shows the error banner with Retry), history
  and state; the WebSocket connects as soon as the docs are loaded, and after **any** connection gap
  (including a first connect that needed retries) the store resyncs everything from `/api/all`.
* The store never prompts. The **commands** `file.save`, `file.saveWithMessage` and `run.compile` (and
  `sendToAgent`, which saves before a message) ask **Overwrite / Cancel** first when docs are in
  `conflict`, so the agent's version is never replaced silently; UI buttons call the commands, not the store.
* `state/events.ts` is the typed bus for cross-panel signals that are not state: `revealNode`,
  `docRenamed`, `docRemoved`, `saved`, `compileRequested`, `addNode` (`requestAddNode` / `takePendingAddNode`
  for an editor that mounts later) and `focusInspector`. Reveal requests are also kept for an editor that
  mounts later (`takePendingReveal`, expiring after 10 s).
* `showDialog` resolves `{action: ''}` when dismissed (Esc / backdrop).

*(M2)* Store additions (all additive):

* `DocState.rewrite?: boolean` and `markForRewrite(kind, name)`: Save writes the doc even when it equals
  the disk version (the node type editor's repair of a file that is not valid YAML but whose readable part
  equals the form); cleared by a save or a clean reload.
* `extractGraph(parent, next, child, childDoc)`: Ctrl+G as **one undo step of the parent** — undo also
  removes the new child graph (kept aside with its edits and history), redo brings it back and follows
  renames. False (nothing changed) for an unknown parent or an invalid / taken name.
* `updateGraphs(edits: Record<graph, fn>, {amend?})`: several graphs edited as **one undo step** — undo /
  redo in any of them applies to all of them while none was edited since; `amend` folds further edits into
  that step (custom ports on subgraph nodes, §7.3). These links live in memory like the rest of the undo
  history (lost on reload).
* `onBeforeSave(flush) → unregister` and `flushPendingEdits()`: `save()` and `compile()` (and the Save /
  Compile commands before they look at dirty state) first run every registered flusher, so editors that
  buffer text until blur (graph Source view, Inspector draft fields, Welcome inline edits, the node type
  colour field, the canvas port editor) save what is on screen. Components use `useBeforeSave(flush,
  active)` (`state/useBeforeSave.ts`); a throwing flusher is logged and does not stop the others.
* **Case-insensitive names**: `createGraph` / `createNodeType` / `renameGraph` / `renameNodeType` return
  false for a name that differs only in letter case from an existing name, one of its folders, or a
  pending delete, and for case-only renames (the server's 409, §5.4, would come too late; a case-only
  rename is refused because the UI cannot order it safely on a case-insensitive disk). Every create /
  rename entry point checks with `newNameProblem(kind, name)` (`state/newName.ts`) first to show a
  friendly message.
* *(M4)* **Portable names**: the same actions (and `extractGraph`) also return false for a name Windows
  cannot store (§3.2; `portableNameProblem` in `state/names.ts` wraps the shared `nonPortableNameProblem`,
  the rule the server's 400 applies). Every entry point shows why — New graph, New app graph, New node type
  (File menu and Welcome), the Inspector's New graph…, Ctrl+G, the Explorer's inline create / rename:
  “con” is a reserved device name on Windows — pick another name, so the project also opens there. The node
  type editor's not-found page explains such a name instead of offering Create.
* Selection follows renames: while a graph editor is mounted, `selection` is remapped when the doc changes
  under it (undo / redo of a node rename from anywhere keeps the node selected; ids of vanished nodes are
  dropped) — `editors/graph/selectionRemap.ts`.
* Node type edits keep no store-level undo history; the node type editor keeps its own per-type undo
  stacks (`editors/nodetype/history.ts`, same 500 ms coalescing).
* Events: `openDocs {panelId, page}` re-targets an open Docs tab. `requestAddNode` falls back to adding
  the node itself when no graph editor takes the request within 1.5 s (the Library's `addNodeToGraph`).
* `useUi` gains `unhideDialog(id)` / `unhideDialogs()` and `toastAvoid` / `setToastAvoid(rects)` (§7.6).
* Drag-and-drop types are defined once in `state/dnd.ts`: `application/x-halugraph-node-type` (a node
  type name), `application/x-halugraph-graph` (a graph name) and
  `application/x-halugraph-explorer-<graph|node>` (moves inside the Explorer).

*(M3)* Store and event additions for attachments (§12, all additive):

* `assets: Record<string, AssetInfo> | null` — the files in `assets/` keyed by project path, from
  `/api/all`, every WS `state` that carries `assets` and uploads noted at once; `null` = not known (an older
  server: no `missing-attachment` / `unused-asset`). The object is replaced only when its content changes.
  `noteAssets(infos)` merges uploads, `forgetAssets(files)` drops cleaned-up files. Validation gets it as
  `ProjectContext.assets`.
* `beginAssetGesture() → end` and `isPendingAsset(file)`: files that appear in `assets` while an
  upload-then-attach gesture runs are *pending* — never `unused-asset`, never offered for clean-up — until
  its attach lands (ending the gesture re-validates). Validation also holds back `unused-asset` for files the
  saved version (`base`) of an edited on-disk graph still references.
* The attachment actions live in `state/attachments.ts`: `uploadAsset`, `attachFiles`, `replaceAttachmentFile`,
  `createNodesForFiles`, `filesFromDataTransfer`, `dragHasFiles`, `assetUrl` (one gesture = one undo step;
  `attachFiles` / `createNodesForFiles` notify and never reject).
* Events: `openAttachment {graph, nodeId, name}` (the viewer), `openSketch {graph, nodeId, name?}` (the
  sketch pad). `AttachmentsHost` (viewer, capture dialogs, upload progress, sketch pad host, file drop guard)
  is mounted once in the shell.
* `workbench.onEditorOpened(panelId, fn)`: `openGraph` / `openNodeType` / `openDocs` notify it also when the
  editor is already the active tab (dockview re-renders it without an activation event, and the focus would
  fall to `<body>`), so the graph editor takes the keyboard on open and re-open — unless the focus is in a
  dialog, menu or picker, or in a text field elsewhere.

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
* **Middle-drag or right-drag → pan** — anywhere, also starting on a node, a wire or the selection box,
  except on a port (there a right-drag bulk-rewires). Wheel → zoom.
* Right-click without moving → context menu (canvas: Add node…, Paste, Select all, Fit view, Tidy up; node:
  Open subgraph/definition, Edit action (comment: Edit note), Rename…, Add input / Add output, Duplicate,
  Copy, Disconnect all, Extract to subgraph…, Ask agent about this node…, Delete; wire: Delete wire; port:
  Disconnect, Rename… (custom: Edit name & description…), Add input / output, Add to node type defaults
  (custom only), Remove port).
* Drag from a port to a compatible port → new wire (output↔input either direction). Drop on empty canvas
  → Quick-add popup; the new node is auto-wired to its first compatible port.
* Drag a wire's end → re-assign that wire; drop on empty canvas → delete the wire.
* **Shift+left-drag or right-drag starting on a port → pick up ALL wires of that port** (ghost wires
  follow the pointer) and drop on another port of the same side (input→input, output→output, any node)
  → `moveConnections`. Drop elsewhere / Esc → cancel. *(M5)* After Esc during a right-drag the gesture still
  waits for that button's release, so the `contextmenu` Windows fires on release does not open the canvas
  menu (Linux fires it on the press).
* Double-click empty canvas → Quick-add at pointer. Drag a type from the Library → create at drop point.
* *(M3)* Drop files from the desktop on a node → attach them; on empty canvas → a matching node per file
  (§12). Double-click a node's thumbnail → the attachment viewer.

Keyboard (canvas focused): Delete/Backspace delete · Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y undo/redo ·
Ctrl+C/X/V copy/cut/paste (clipboard also written as YAML text) · Ctrl+D duplicate · Ctrl+A select all ·
Space or Tab → Quick-add · F2 rename node id · Ctrl+G extract selection to subgraph · F / Ctrl+0 fit view ·
arrows nudge 10 px (Shift 50 px) · Enter focus action in Inspector · Esc clear selection/cancel.
*(M2)* Also: Alt+arrows select the nearest node in that direction · arrows pan the view when nothing is
selected · Menu key / Shift+F10 opens the context menu of the selected node. *(M3)* Ctrl+V with a
screenshot / files on the clipboard attaches them to the one selected node, or makes a comment sticky
holding them when nothing is selected (with several selected: a hint, §12); Enter / Space on a focused
control inside a node (paperclip badge, audio row, Open graph) press that control.

Quick-add: popup with search (fuzzy over name, description, category) — Enter inserts, arrows navigate.

Toolbar (top of editor): graph name + dirty dot, Undo/Redo, Fit, Add node, Source (YAML view/edit via
CodeMirror, applied on blur/Ctrl+Enter with parse diagnostics), “Compile this graph” (enabled when it
contains an `output` node). *(M2)* Also Tidy up, Snap to grid, MiniMap (both remembered per browser), a
★ on the main graph and the graph's problem counts. *(M3)* Also **Show attachment thumbnails**
(remembered per browser, default on; palette `graph.toggleThumbnails`).

**Custom ports** *(M2)*. Artists can invent inputs and outputs on any node instance, beyond the ports its
node type defines.

* A port is **defined** when the node type declares a default port with the same name on the same side;
  every other port is **custom**. This is derived, not a stored flag, so files are unchanged: custom ports are
  ordinary `{name, connection, description}` entries (§3.2). A custom port's `description` tells the agent what
  it is for.
* **`+` handle.** Every node except `comment`, `graph-input` and `graph-output` shows a small round `+` handle
  after its last port, on both sides (`in:+` / `out:+`), in the row after that side's last port (a node
  whose sides are equally long gets one extra, lower row). It is dimmed until the node is hovered or
  selected, and highlighted as a drop target while a wire is dragged. It never starts a wire. The idle `+`
  is dimmed through its colours (a faint solid ring), never `opacity` — a performance requirement with two
  handles per node (guarded by `graphStyles.test.ts`). Keyboard: the node menu (Menu key / Shift+F10) has
  **Add input** / **Add output**, the port menu **Add input** / **Add output** for its side — the same as a
  click on `+`. The `+` is not in the Tab order.
* **Click `+`**: adds a port on that side with the first free name `in1`, `in2`, … (`out1`, … for outputs) and
  opens an inline editor for its name (selected) and description. Enter or blur confirms; Esc on a port that
  was just added removes it again. The whole gesture is one undo step. A double-click on `+` adds ONE port
  and keeps its editor open. While a port editor is open its node is drawn above its neighbours. An empty
  name is allowed (an unnamed port, as in the Inspector).
* **Drop on `+`** creates the port with a generated name and description, then wires it, as one undo step
  and without a prompt. Its node is selected and the port pulses briefly; F2 (while its node stays selected;
  otherwise F2 renames the node), double-clicking its label, or the port menu's **Edit name &
  description…** edits it — even when the port is *defined* (on a subgraph node the mirrored port belongs to
  the called graph's interface; the mirror follows the edit).
  The drop works for:
  * a new wire,
  * a re-assigned wire end,
  * a bulk rewire (Shift / right-drag: all picked-up wires move onto the one new port).

  Generation rules:
  * **Name**: the peer port's name, or for a bulk rewire the picked-up port's name. When that is empty, the
    peer node's id. The name is made unique on that side with `_2`, `_3`, … and always resolves canonically (§3.2).
    On a subgraph node the called graph's interface names on that side count too (`value_3`, never
    `value_2_2`), and an edited name may not take one of them.
  * **Description**: the peer port's instance `description`, else its node type's port description. Without
    either, a sentence such as “Receives `value` from slider1 (ui/slider).” or “Sends to `frequency` of osc1
    (audio/oscillator).”
* **Look.**
  * Custom ports have a dashed handle ring and an italic name, and their description is shown as a
    tooltip. Double-clicking the name of a custom port opens its editor (defined ports keep **Rename…** in
    the port menu). Freeform and unknown-type nodes show all their ports as custom (nothing declares them).
  * Port menu of a custom port: **Disconnect** · **Edit name & description…** · **Add input / Add output** ·
    **Add to node type defaults** · **Remove port**. “Add to node type defaults” appends the port with its
    description to the type's `inputs` / `outputs` (written to `nodes/<type>.yaml` on the next Save;
    existing instances keep their ports, which are then defined). It is not offered for the built-in special
    types or unknown types, and it is not a graph undo step (the node type stays unsaved until Save or an
    edit in the node type editor).
  * The Inspector's ports editor lists defined and custom ports in separate groups and edits descriptions
    (§7.4).
* **Subgraph nodes**: `+` also adds a matching `graph-input` / `graph-output` node to the target graph,
  with the same name and description, so the interface stays in sync. This is one multi-document undo step
  (`store.updateGraphs`). The new node is stacked under the called graph's existing ones of that kind (else
  placed left / right of everything); a later name / description edit of the port follows into it. Other
  subgraph nodes calling the same graph are not changed (they show the `subgraph-port-mismatch` warning
  with **Sync ports**). A subgraph node without an existing target (or calling its own graph) just gets
  the port.
* **Agent**: resolved graphs mark custom ports (`ResolvedNode.inputs` / `outputs` are `ResolvedPort`s: a
  `Port` plus additive `custom?: true`, absent on defined ports) and carry their descriptions as written on
  the instance. The project template's AGENTS.md and process/compile.md say to implement custom ports from
  their name, description and the node's action. process/node-authoring.md says when a recurring custom
  port should become a node type default.

*(M1)* Canvas keys are handled by the focused canvas, not the global listener: the commands `edit.undo` /
`edit.redo` are canvas-scoped (their keys show in menus). Canvas code matches keys with the shared
`parseKeybinding` / `matchKeybinding` helpers (§7.7) and uses the pure ops of §3.5 through `updateGraph`
with a `coalesce` key per gesture.

*(M2)* The canvas as implemented (details: `src/ui/editors/graph/README.md`):

* **Nodes and wires**: xyflow controlled from the store with per-id cached conversion, so a drag frame
  rebuilds only the moved nodes and node bodies never re-render on a move. Headers use the shared node type
  icon and colour (`components/NodeTypeIcon.tsx`: the type's own colour when it is a valid CSS colour —
  keywords like `tomato` included — else the category palette colour, a stable hashed hue for custom
  categories; special types without a file keep their colour, unknown types are grey). Nodes show problem
  badges, port tooltips and filled handles for wired ports; wires are beziers coloured like their source
  node; a selected node's wires are raised above other nodes.
* **Undo per gesture**: a drag or a comment resize is ONE undo step however long the pointer rests (the
  first frame records, later frames amend) — never split by the 500 ms coalesce window.
* **Right-click vs right-drag**: a right press opens the menu on pointerup when the pointer travelled
  ≤ 4 px, otherwise it panned; the browser's `contextmenu` event is always prevented (Linux fires it on
  mousedown) and only opens a menu for the keyboard (Menu key / Shift+F10). A right-click while a menu is
  open moves the menu there.
* **Ports win over wires**: a press on a wire where it covers a port belongs to the port (a new wire, or a
  Shift / right-drag bulk rewire); wire-end anchors keep re-assigning their wire. A bulk rewire never
  changes the selection.
* **Drops**: a wire dropped on empty canvas stays drawn (dashed) until the quick-add pick (Esc cancels); a
  wire pulled out of an input opens quick-add to the left. A wire dropped on another node's body wires that
  node's first free compatible port (a notice when there is none); on its own node it does nothing,
  silently. While a node type (Library, Explorer) or a graph (Explorer → a `subgraph` node calling it) is
  dragged over the canvas, a dashed “Drop to add it here” frame shows (`data-drop-target="true"`).
* **Placement**: a node added without a drop point (Library Enter / double-click / +, the `addNode` event)
  goes to the free spot nearest the view centre that is fully in view and clear of the minimap and zoom
  controls; if there is none, the view pans just enough to show it (no zoom change). The new node is
  selected.
* **Fit view** (F, Ctrl+0, the zoom controls, Tidy up, first open) keeps a 150 px band at the bottom free
  while the minimap is shown, so no node ends up under it.
* **First open**: a graph opened for the first time in a session is fitted (at most 1:1) but never below
  zoom 0.6, the smallest zoom at which node text stays readable. If it does not fit at 0.6 the view shows
  its beginning — the left edge (signal flow runs left → right: sources and controls) and the top if it is
  also too tall; an axis that fits stays centred. F and the minimap show the rest; reopening a tab keeps
  its last view.
* **Tidy up** lays out the selection (2+ nodes) or the whole graph in layers by depth, graph-inputs first
  and sinks last.
* **Toolbar clicks** on a canvas tool (Undo, Redo, Fit, Tidy up, Snap, MiniMap) give the keyboard back to the
  canvas; keyboard activation keeps the focus on the toolbar.
* **Source view**: its header shows the file path, plus “· includes unsaved changes” when the graph is
  dirty; YAML colours follow the theme. Unapplied text is applied before Save / Compile (beforeSave, §7.2),
  so Ctrl+S while typing saves the edited YAML; text with parse errors is not applied (the problems bar
  says so).
* **Ctrl+G** is one undo step that also removes / restores the created child graph (`store.extractGraph`);
  child names that differ only in letter case from a graph or folder are refused.
* **Compile this graph** (toolbar, Inspector) calls `compileGraph(name)` (`commands/builtin.ts`): the same
  conflict prompt and no-agent warning as F5, for THIS graph; the active graph is left alone. F5 keeps
  compiling the main graph (§7.7).
* Screen readers hear the selection, bulk-rewire results and new ports (a polite live region); the canvas root is `role="application"` with
  `tabIndex=0` (the Inspector's Esc returns focus there).
* **Attachments** *(M3, details in §12 “UI → Canvas”)*: a paperclip badge with the count in the header;
  the first image or sketch as a lazy thumbnail under the action (hover preview, double-click → viewer, a
  calm placeholder for a missing file); inline audio play rows (one sound at a time across the app; a
  dashed *missing* row for a missing file); a comment with an image is a sticky showing it; OS file drags
  highlight the node (“Drop to attach to <label>”) or show “Drop to add a node for each file”
  (`data-file-drop="node" | "canvas"` on the root); the node menu has Attach file… / Sketch… / Record
  audio… / Take photo…, Open attachment and Draw over a picture. A move re-renders no node body; starting
  audio re-renders only the playing node.

### 7.4 Inspector

Selected node: id (rename, validated), type (click → open type definition), label, **action** (big
multiline field, the main thing artists write), ports editor for inputs & outputs (rename inline,
add, remove, reorder, show wires; unnamed allowed), freeform fields (function/approach/deliverables/
preconditions), subgraph target dropdown (all graphs except itself + “New graph…”), graph-input/output
port name. Multiple selection: count + delete + “Extract to subgraph”. Nothing selected: graph
description, interface summary, node count, “Set as main graph”.

*(M2)* As implemented (`panels/Inspector.tsx`, `panels/inspector/`):

* **One node**: a header (type icon tile, special-kind badge, type name opening its definition, Show in
  graph, Delete, the node's problems); **Id** checked live with plain-language errors and a one-click fix
  (“Use `lead_osc`”), applied on Enter / blur with peers rewritten and the selection following, Esc
  reverts; **Label** live; **Action** — a large autosizing editor with Write / Preview (markdown) tabs, a
  type-specific example placeholder, character and word counts, one typing burst = one undo step;
  type-specific fields (freeform's four definition fields; subgraph target list grouped by folder + “New
  graph…” which creates a graph with one graph-input and one graph-output, links and opens it, a
  port-mismatch warning with **Sync ports** — choosing a target syncs in the same undo step — and Open
  graph; a **Port name** field for graph-input / graph-output with a duplicate check; a **Note** editor for
  comments); **Inputs / Outputs**; a collapsible “What this node type does”; and **Ask the agent** (empty
  = “review this node”, sent with `{graph, nodes}` context).
* **Ports editor**: rename inline (unnamed ports shown as “(unnamed #i)”, duplicate names refused), add
  (like the canvas `+`: the first free `in1` / `out1` …, focused), remove (asks first when wired), move
  up / down (buttons only), wire chips (“→ osc1.frequency”: click shows the peer, × disconnects; dangling
  links flagged). Ports the node type declares and custom ports (§7.3) are listed in separate groups
  (“From <type>” / “Custom · only this node”) when a node has both; moves stay within a group. Every
  editable port has a description field bound live to the store (one typing burst = one undo step,
  trimmed on blur; the type's description of that port is its placeholder; an instance's own description
  wins). Subgraph ports are read-only (wires still shown and disconnectable): use Sync ports or the canvas
  `+`, which mirrors into the called graph. Unknown port keys (`Port.extra`) survive every edit.
* **Several nodes**: count, type summary, a list (click selects one; 50 shown until “Show all”), Align left /
  top, “Extract to subgraph…” (the canvas's `graph.extract` command when the graph is active) and Delete.
* **Nothing selected**: description, node and wire counts, the interface, “Set as main graph” (★ when it
  is), “Compile this graph” (`compileGraph`, disabled without an App node) and the top 5 problems.
  **Nothing open**: “Open main graph” / “Browse graphs”.
* **Keys**: `focusInspector` — `action` puts the caret at the END (the whole action selected would be
  replaced by the first keystroke), `id` / `label` select all; requests are held 1.5 s for a view that
  mounts later. Enter commits a draft field; Esc reverts a draft, a second Esc (or Esc in any other field)
  returns focus to the canvas. Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y in live fields and on the panel undo / redo
  the graph; draft fields and Ask the agent keep the browser's own undo. After Delete the focus goes to the
  canvas. Section open / closed state is kept in `halugraph.inspector.sections`.
* Colours: type colours are checked before use (MUI colour maths throws on keywords, and a raw value could
  inject CSS) and made readable as text (WCAG AA). Canvas drags never re-render the Inspector.

*(M3)* **Attachments** section in every single-node view, comments included (§12 “UI → Inspector”):
rows with thumbnail / waveform / icon, inline rename, meta line, Reference / Embed toggle (Embed only where
the node type accepts the file, unless already set), description, warnings (missing file with Replace…,
over 10 MB), and a menu (Open, Edit sketch, Draw over it…, Replace file…, Move up / down — also Alt+↑/↓ —,
Download, Remove); header buttons Add files… / Record audio / Take photo / Sketch…; drops on the section;
Ctrl+V anywhere in the node's view attaches pasted images and files; the node type's hint as helper text;
per-node upload rows with cancel.

### 7.5 Other panels

* **Explorer**: trees for Graphs and Node types (folders from names). New / rename (F2) / delete /
  duplicate / new folder (create `folder/name`), set as main (★ marks main), dirty dots, open on
  double-click or Enter.
* **Library**: searchable palette grouped by category; drag (dataTransfer type
  `application/x-halugraph-node-type` = type name) onto a graph; double-click → add to the active graph.
* **Problems** (errors window): union of UI validation + server diagnostics (agent/server). Columns:
  severity icon, message, location (graph › node › port / node type / file:line), source chip, compile id.
  Filters (errors/warnings/info, source), search, count badges. Click → navigate (revealNode / open type).
  Agent entries dismissible; “Clear agent problems”; “Ask agent to fix” (sends a message with the list).
  An agent diagnostic's `port.index` of `-1` means unknown — use `port.name`.
* **Agent**: presence + how-to-connect card when no agent (`cd <root> && claude` — *(M4)* for the server's
  shell, see below — then “Read AGENTS.md and strictly follow it.” with copy buttons); statuses with progress; timeline (log, user messages,
  notifications); message box (Enter send, Shift+Enter newline); pending events count.
* **Preview**: URL bar showing the full testing URL (`<previewBaseUrl>latest/`, the preview origin §5.3) with copy / open-in-new-tab /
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

*(M2)* As implemented:

* **Explorer**: two collapsible sticky sections (Graphs, Node types), each a keyboard tree (arrows,
  Home/End, PageUp/PageDown, Left/Right, Enter/Space open, F2, Delete, Shift+F10, type-ahead). Rows: icon
  (graphs with an App node get their own), name, dirty dot, ★ main, conflict marker, problem counts (rolled
  up onto folders). Header buttons: New graph, New app graph, New node type, New folder (`folder/untitled`),
  Collapse all. Inline create / rename with live validation (case-insensitive collisions incl. folders and
  pending deletes, case-only renames refused, friendly messages). Context menus: Open, Add to graph, New …
  here, Rename, Duplicate, Delete (confirmed, with an Undo toast), Set as main graph, Reveal usages, Copy
  name / path, Expand / Collapse all. Drag rows or whole folders onto a folder (or the empty area = root)
  to move them; drag a graph or node type onto the canvas (a subgraph node / a node). The six built-in
  types cannot be renamed, deleted or moved. It follows the active graph editor. Single selection only.
* **Library**: search (ranked flat list: fuzzy on the full type name, plus per-word matching over name,
  category, summary and function, highlighted) or, without a query, collapsible categories with counts and
  a **Recent** section (last 8 used types). Rows: tinted icon, name, folder, one-line summary; hover card
  with the function and ports. Double-click / Enter / + adds to the active graph (else main, opened first)
  via `requestAddNode`; right-click / Shift+F10 / Menu key: Add to “graph”, Open definition, Copy name.
  Drag sets `application/x-halugraph-node-type` and `text/plain` with a drag image in the type colour.
* **Problems**: a keyboard tree grouped by project / graph (main first) / node type / other file, each
  group collapsible with counts. Rows: severity icon, first message line, location (“osc1 › in
  frequency”; a port given only by index is named from the graph, `-1` shows the name), source chip and a
  compile-id chip that opens the Compiles panel at that compile. Severity toggles with counts (remembered),
  a source menu, multi-word search. Click / Enter navigates (node reveal, node type editor, Welcome for
  `.hlg` problems); Delete dismisses agent entries. **Ask agent to fix** sends the visible problems as a
  numbered list (with graph / node context when they share a graph), also without a connected agent (the
  message waits in the queue; a toast offers How to connect). Empty state “No problems — nice patching!”.
  *(M3)* Attachment problems (Appendix A.1) have an **Open** button (the viewer, found by
  `Diagnostic.attachment`, else `file`, else the id's `attachment<i>`); `unused-asset` has **Clean up…**
  (`attachments.cleanup`). These row buttons follow the panel's mouse-only row-button convention.
* **Agent**: two columns from 600 px wide (timeline | info, the info column on the right), stacked when
  narrow (info on top). Info: presence (ready /
  working / no agent), pending requests, the connect card (`components/AgentConnectCard`: copyable
  `cd <root>`, `claude`, “Read AGENTS.md and strictly follow it.” — *(M4)* written for the server's OS,
  `ProjectInfo.platform`, via `src/shared/shellCommands.ts`: POSIX `cd '<root>'`; for a Windows server a
  segmented control **PowerShell** (default) · **Command Prompt (cmd)** · **Git Bash**, remembered per
  browser (`state/terminalShell.ts`, localStorage `halugraph.terminalShell.v1`), with the shell's prompt:
  `Set-Location -LiteralPath '<root>'` (every kind of single quote doubled; `;` between commands),
  `cd /d "<root>"` (`%` as `"^%"`; `pushd` for UNC folders), `cd '/c/…'`, and a hint to switch to Command
  Prompt when PowerShell blocks scripts. Without `platform` (an older server) a drive / UNC root means
  Windows, else the browser's platform, else POSIX. The same card and choice serve Welcome, Preview and the
  tutorial's connect step; the server's own “Start your agent” line uses the same functions, §5.1),
  postponed questions with Answer,
  statuses. Timeline: server log, user messages, agent messages and notifications, answered / withdrawn
  dialogs (tracked in the browser from startup, answers fetched from `GET /api/dialogs/:id`; not persisted);
  a server log line repeating a notification within 5 s is dropped; it follows new entries unless scrolled
  up (“N new”). Composer: Enter sends, Shift+Enter newline, draft kept, optional graph / selection context
  chip, quick prompts **Check before I compile** (a review of the main graph without file changes — never a
  compile), **Explain this graph**, **Suggest improvements**.
  *(M5)* While no agent is connected (and during a launch, and on *How to connect*) the info column shows
  the **agent launcher** instead of the bare connect card (§11.6: Claude Code / Codex / *(OpenCode)* OpenCode
  / Manual instructions — Manual is the connect card above, which also says “Using Codex? Run `codex`
  instead.” and *(OpenCode)* “Using OpenCode? Run `opencode` instead. It needs a model first: type `/connect` in
  it (or run `opencode auth login`) before you tell it the sentence.” — by hand nothing holds the first prompt
  back (§11.6), so the card, the terminals-off tutorial step and the docs' Manual instructions say it —, test ids
  `agent-connect-codex`, `agent-connect-opencode`); the presence card gets **Open its terminal** when the agent runs in a terminal
  tab. The panel's key is **Ctrl+Shift+Y** (was Ctrl+`).
  *(M6)* The presence card of a connected agent has a subtle line **Connected via MCP** / **Connected via
  the command-line client** (an icon, a dotted underline; focusable, `role="note"`, test id
  `agent-transport` with `data-transport`) whose tooltip explains it in plain words (MCP: the tool
  connection built into Claude Code, Codex and OpenCode, used directly; the client:
  `tools/cmd/halugraph-client` in its terminal — “That works just the same”). Hidden in the panel's
  narrow-and-short layout; nothing without a connected agent (§7.1).
  *(Compile updates)* Every compile with log lines (§6.4) is one **compile card** in the timeline (test id
  `timeline-compile` with `data-compile-id` and `data-state`; `role="group"` named “Compile of <graph>
  (<id>), <state>”). While the compile is queued or running its card is **live**: it stays below every
  other item — queued cards first, the running one last, above messages still sending — so its newest
  update is where the timeline follows new entries. A live card shows the record's progress text and bar
  and the latest three agent updates with their times, the newest highlighted (`data-latest`,
  `aria-current="step"`; an accent bar that pulses only without reduced motion) — a queued card without
  updates says *Waiting for the agent…*, or, while halugraph still prepares it (§5.6), the Compiles panel's
  *Preparing — copying the app of <prev>…* with a bar —, and the panel's status list leaves out the
  `compile` status meanwhile (the status bar keeps it). When the compile ends the card
  stays where it is — anchored at the record's `finishedAt`; a deleted compile's card at its newest line —
  and collapses to its outcome (test id `compile-outcome`): *Built in …* with the summary; *Failed after
  …* with the summary in the error colour, the last update before it and, while there are any, “N problems
  in the Problems panel” (opens Problems); *Cancelled after …*; *Deleted*. Header: the graph, the id, the
  Compiles panel's state chip, the start time, the duration (live while it runs, hidden from screen
  readers) and **Show in Compiles**. **Show details (N)** (`aria-expanded`; only when it would show more)
  lists every line of the compile — the server's too, except the done line the outcome shows — in both
  states; until then a long update is cut after four lines. `warning` / `error` updates keep their colour.
  The compile's done notification and its log line are folded into the card: here the notification item is
  dropped, the reverse of the 5 s rule above (toast and bell unchanged). “N new” counts ordinary items and
  the lines of live cards — not a line added to an ended card. Screen readers: every card is
  `aria-live="off"` inside the polite timeline, and a visually hidden `role="status"` says “<graph>
  compile: <update>” at most once per 30 s (the newest wins; outcomes are announced by their toasts) — never
  an update that was there when the panel mounted or that the first server state brought (a reload), and an
  update held for the end of the window is dropped when its card ends. The
  status bar, the Compiles panel and the Preview's building banner are unchanged.
* **Preview**: build selector (**Latest build** = the build `/preview/latest/` serves: the succeeded compile
  that FINISHED last; or a specific succeeded compile), device menu (Responsive / Phone 390×844 / Tablet
  820×1180 / Desktop 1440×900, a scaled frame; switching keeps the running app), reload, open in new tab,
  the full URL with copy. The iframe has the allow list above and no sandbox *(M7: in the cloud it gets the
  sandbox of §13.6 item 4)*; it is cross-origin (§5.3), so
  the UI never touches its DOM. Loading bar, auto-reload with an “Updated to build X” badge when a newer
  build succeeds, a building banner while a compile runs, a notice when viewing an older build, an empty
  state with F5, a Compile button and the compact connect card — *(M5)* without a connected agent the
  empty state shows the agent launcher first and Compile becomes the secondary button. *(M7 addendum)* An
  on / off toggle between reload and open in new tab (an eye icon; a toggle button named *Run the app in the
  Preview* whose `aria-pressed` says it is on — the name never changes —, its tooltip *Turn the preview off (the
  app stops running here)* / *Turn the preview on*; also the command *Turn preview off / on*,
  `run.togglePreview`, in **Run**, which shows the panel): off unmounts the frame, so nothing of the app runs in
  the panel (for an app open in another tab or window: no sound twice, no CPU for a second copy), and the stage
  shows *Preview is off* (test id `preview-off`; its text, naming the build that turning on would show, is a
  `role="status"` region, the buttons are not) with **Turn on** (the focus then moves to the toggle) and **Open
  in a new tab**; a running compile's banner stays in view under it (a short panel leaves the picture out).
  While off, reload is disabled, a new build loads nothing and shows no badge, the older-build notice waits, and
  the Compiles panel marks the build only quietly (its tooltip says the Preview is off); the build selector,
  device menu and URL bar keep working. Turning on mounts a fresh frame at the current target (latest = the
  build served then). Remembered in localStorage `halugraph.preview.enabled` (`'0'` = off, anything else or no
  storage = on; shared by every halugraph window of the project in that browser, read when a page loads; per
  project in the cloud, §13.6 item 2); showing a build from Compiles or Welcome, or the tutorial's *Watch it
  build* step, turns it on. Before there is a build to show, the toggle and the command are disabled (the empty
  state is unchanged). URLs always come from
  `ProjectInfo.previewBaseUrl` (+ `CompileRecord.previewUrl`); when the page is opened from another machine
  (page host not loopback) and the announced preview host is loopback, the UI swaps in
  `window.location.hostname` (same port and path; a DNS name still needs `--host <name>`).
* **Compiles**: state pill, id, graph, progress bar + text (or summary), start time, a live duration;
  filters by state with counts; the row shown in Preview is highlighted *(M7 addendum: only quietly while the
  Preview is off, its id tooltip saying so)*. Row actions: Preview (selects the
  build, shows the Preview panel), open in new tab, Cancel (confirmed; refused for a compile that just
  finished), Copy folder path (absolute `<root>/agents/compiles/<id>`; *(M4)* with the server's separator —
  `C:\…\agents\compiles\<id>` on Windows, `joinNativePath`). `showCompile(id)` opens the panel
  at one compile (clears a filter hiding it, scrolls, highlights 2 s). *(M2 addendum)* A compile being
  prepared (queued with `preparingFrom`, §5.6) shows “Preparing — copying the app of <id>…” with an
  indeterminate bar. Row action **Delete compile** (a confirmation lists what goes) exists for finished
  compiles; it is disabled, with the reason as its tooltip, for the build served as latest, a compile whose
  app is being copied, and the compile a still-active compile was seeded from; it is absent for active
  compiles (cancel first). The server also refuses the unseeded `previous` of an active compile (409),
  shown as an error toast with the hint. Toolbar **Delete old compiles…** keeps the newest N successful
  builds (by request time; default 5, editable in the confirmation — a changed N shows the new list before
  anything is deleted), the latest build and every compile that cannot be deleted, and deletes the rest
  (also failed and cancelled compiles) one by one, reporting refusals. A deleted row disappears at once,
  and a Preview pinned to a deleted build falls back to latest.
* **History**: commits grouped by day on a timeline — subject (full message on hover), short sha (click
  copies the full id), HEAD marker, author, relative time. Refreshes on mount, after every save, when the
  server's HEAD moves to a commit it does not list, and on Refresh. *(M7)* The commit of the last push
  (`GitRemoteInfo.lastPush.to`) carries a **PUSHED** mark (test id `history-pushed`) naming where and when.
* **Welcome**: project name and description editable inline (saved into `.hlg` by the next save), quick
  actions (Open main graph, New app graph, Start tutorial, Documentation, Keyboard shortcuts), a
  three-step “How halugraph works”, an examples gallery with SVG thumbnails, the agent status or connect
  card (*(M5)* the agent launcher; a connected agent's box has **Open its terminal**; *(M6)* and the
  **Connected via …** line of the Agent panel) and the five most recent compiles.
* **Node type editor** (`node:<name>`): header (icon tile, name, description, category and usage-count
  chips, Unsaved / New, undo / redo, a split “Add to <graph>” button, ⋯ Rename / Duplicate / Copy YAML /
  Discard / Delete — the built-in types cannot be deleted, case-only names are refused). **Definition**
  tab: description, category (autocomplete), icon (searchable picker), colour (hex, 16 swatches, system
  picker; CSS keywords accepted) with a live preview of the canvas node; the four core fields as
  CodeMirror markdown editors with Write / Preview; default ports (add, remove, reorder by buttons,
  Alt+↑/↓ or drag; unknown keys like `default: 0.8` shown read-only and kept); usages (click reveals the
  node); a problems list (validator, the file's YAML problems, agent reports). **YAML** tab: the
  canonical YAML, editable, applied as soon as it parses, errors underlined with clickable line numbers;
  for a file on disk that is not valid YAML it loads the file's own text, and once the repair parses the
  type is marked for rewrite (Save writes it). Per-type undo in the editor (§7.2). A conflict banner and
  not-found / deleted states.
* **Docs** (`docs:<page>`): Guide and Reference page groups, links `page.md#anchor`, `docs:<page>`,
  `node:<type>` (opens the node type editor) and `graph:<name>` (external links open a new tab; other
  schemes are stripped), GitHub-style heading anchors, back / forward (Alt+←/→) keeping the scroll
  position, an outline on wide panels, keycaps for shortcuts in code spans, copyable code blocks, search
  over every page and the node reference (Ctrl+F or `/`, substring with light stemming), the page list as
  an overlay on narrow panels; the tab title follows the page. It takes the keyboard focus when its tab
  becomes active (so does the node type editor).

### 7.6 Dialogs & notifications

* Server dialogs (open ones in `server.dialogs`) are shown one at a time as MUI Dialogs: title, markdown
  body (react-markdown + remark-gfm), optional text field, action buttons (last action = primary,
  contained). A “Later” icon hides it into a status-bar badge (“1 question”) so it never blocks work.
* *(Agent says)* An agent dialog's chip follows its `kind` (§6.3; absent → `ask`): **Agent asks** (robot icon) for a
  question, **Agent says** (speech-bubble icon) for a message to read; the Later tooltip says “Answer later” /
  “Read later”. The status-bar badge counts both: “1 question”, “2 messages”, “1 question · 1 message” (only
  messages: an unread-chat icon and the tooltip “The agent has a message for you — click to show”). The Agent
  panel's list is titled “Open questions”, “Messages to read” or “Open questions and messages”; a message row says
  “sent … ago” and has **Read** instead of **Answer**. In the timeline a message has the speech-bubble icon, and
  a message answered with its only button and no text reads “You read it”.
* Local dialogs (`showDialog`) reuse the same component.
* Notifications → toasts (bottom-right, stacked, auto-hide 6 s except errors) + bell menu with history.

*(M1)* As implemented: server dialogs are shown oldest first, local `showDialog` prompts before them.
**Esc on a server dialog means “Later”** (postpone), never an answer. At most 5 toasts are visible; hover
pauses auto-hide; errors are announced as `role="alert"`, everything else as `role="status"`. A failing
command shows an error toast with the server's `hint` on a second line. Save shows a success toast with the
short commit id; Compile without a connected agent warns with a “How to connect” action. The toast stack
keeps clear of what must stay usable: the tutorial card and spotlight first, then controls marked
`data-toast-avoid` (the Compiles panel's row actions, re-measured while toasts are up); it moves to the first
free corner (bottom-right, bottom-left, top-right, top-left).

*(M2)* Details: the tutorial overlay publishes its card and spotlight rects as `useUi.toastAvoid`; controls
opt in with `{...toastAvoidProps}` (`notifications/toastAvoidDom.ts`), measured clipped to their scrolling
ancestors and the viewport, every 400 ms and on scroll / resize while toasts are visible. Placement picks a
corner free of both, else the least tutorial overlap, then the least control overlap. Toasts sit below
dialogs and menus and below the tutorial card, but above the tutorial's dimming. Postponed questions are
also listed in the Agent panel (“Open questions” → Answer shows the dialog again, `useUi.unhideDialog`). An
answer field without an agent-given placeholder shows “Type your answer…” and is named “Your answer”.

*(M3)* Upload progress is not a toast (toasts cannot update in place): a card at the bottom left
(`role="status"`, shown after 400 ms, with Cancel) plus per-node rows in the Inspector. The attachment
viewer, the capture dialogs and the sketch pad are app dialogs mounted once (`AttachmentsHost`).

### 7.7 Commands & shortcuts (global)

Command registry (`src/ui/commands/registry.ts`): `registerCommand({id, title, category, keys?, run,
when?})`, `runCommand(id)`, `useCommands()`. Global keys: Ctrl+S save · Ctrl+Shift+S save with message ·
F5 or Ctrl+Enter compile · Ctrl+Shift+P / F1 command palette · Ctrl+P quick open (graphs/node types) ·
Ctrl+Shift+Y agent panel *(M5; was Ctrl+`)* · Ctrl+` toggle terminal · Ctrl+Shift+` new terminal *(M5)* · Ctrl+Shift+M problems · Ctrl+/ keyboard shortcuts overlay · Ctrl+N new graph.

*(M1)* As implemented:

* One global keydown listener (`commands/keybindings.ts`); features register commands instead of adding
  listeners. While focus is in a text field, textarea, contenteditable or CodeMirror **only** Ctrl+S,
  Ctrl+Shift+S, F5, Ctrl+Shift+P and F1 work (`INPUT_SAFE_BINDINGS`), so typing is never hijacked.
* On macOS both Cmd and Ctrl satisfy `Ctrl` bindings. Letters match the key label (`event.key`), so Ctrl+Z
  on a QWERTZ keyboard is Undo, never Ctrl+Y; the physical key (`event.code`) is only a fallback for
  non-letters and non-Latin layouts. Browsers reserve some combinations (Chrome: Ctrl+N) — the menu and
  the palette always work.
* Quick open: type `>` to switch to commands. Pickers close first and then run the picked action, so an
  editor that focuses itself keeps the focus.
* Extra commands: File → Open main graph, File → New node type…, Run → Compile active graph, Run → Cancel
  compile (targets the running compile, else the newest queued one), Run → Open preview in new tab,
  Run → Turn preview off / on, Run → Message the agent…, Run → Clear agent problems, View → one entry per panel, View → Toggle light /
  dark theme (also a button in the menu bar), Help → About.

*(M2)* As implemented:

* Menus: **File** New graph… (Ctrl+N) · New app graph… (`file.newAppGraph`, no key: asks a name, creates
  a graph with an App node `app` and opens it) · New node type… · Go to graph or node type… (Ctrl+P) ·
  Open main graph · Save (Ctrl+S) · Save with message… (Ctrl+Shift+S). **Edit** Undo · Redo · Command
  palette… **View** one entry per panel (Problems Ctrl+Shift+M, Agent Ctrl+Shift+Y, Terminal Ctrl+` *(M5)*) · Reset layout ·
  Auto-collapse bottom panel (checkable; §7.1, a follow-up after M7) · Toggle theme. **Run** Compile (F5 / Ctrl+Enter) · Compile active graph · Cancel compile · Open preview in new
  tab · Message the agent… · Clear agent problems. **Help** Tutorial · Documentation · Keyboard shortcuts
  (Ctrl+/) · About halugraph.
* **F5 / Ctrl+Enter (`run.compile`) always compile the MAIN graph** (flush pending edits, ask Overwrite /
  Cancel for docs in conflict, save, compile, warn with “How to connect” when no agent is connected).
  **Compile active graph** compiles the focused graph editor's graph; the “Compile this graph” buttons
  (graph toolbar, Inspector) call the exported `compileGraph(graph)` with the same semantics for their
  graph, without changing the active graph (errors become toasts; it never throws).
* The graph editor registers a “Graph” command group while mounted (its keys are canvas-scoped, §7.3), e.g.
  `graph.fitView`, `graph.extract` (Ctrl+G).
* Esc also stops the tutorial (hidden command `help.stopTutorial`, §7.8) — only while it runs and focus is
  not in a text field, a dialog / menu / list or an editor, so every other Esc keeps working.
* *(M3)* Commands (§12): **File** gains *Clean up unused attachments…* (`attachments.cleanup`, after Save
  with message…); category **Attachments** has *Attach file…* (`attachments.attachFile`), *Record audio…*
  (`attachments.recordAudio`), *Take photo…* (`attachments.takePhoto`) and *Sketch…* (`attachments.sketch`),
  enabled with exactly one selected node; the Graph group gains *Toggle attachment thumbnails*
  (`graph.toggleThumbnails`). None has a default key.
* *(M3)* **Modal key scopes**: inside an element with `data-keyscope="modal"` (`MODAL_KEYSCOPE_PROPS`,
  `isInModalKeyScope` in `commands/keybindings.ts`) no global binding runs — a full-screen editor owns its
  keyboard. The sketch pad puts it on its dialog root and on every popup it opens (menus, lists, prompts)
  and also `preventDefault`s keys that match global commands, so F5 / Ctrl+S / Ctrl+P never reach the
  project or the browser while it is open.
* *(M5)* Terminal commands (§11.1): **View** gains *Terminal* (`view.terminal`, `` Ctrl+` ``: the last
  terminal, a new one when none is open; inside a terminal it leaves it) and *New terminal*
  (`terminal.new`, `` Ctrl+Shift+` ``) after the panel entries; the palette has *Toggle terminal screen
  reader mode* (`terminal.screenReader`, no key); the Agent panel moved to **Ctrl+Shift+Y**.
  `INPUT_SAFE_BINDINGS` is unchanged (the terminal keys do nothing while a text field has the focus). A
  focused terminal is a modal key scope: no global binding runs and the browser defaults of global keys
  are prevented, so F5 / Ctrl+S / Ctrl+P reach the shell; the shortcuts dialog has a static *Terminal*
  group (with macOS variants).
* *(M7)* Commands (§13.6, §13.8): category **Git** has *Push* (`git.push`, also **File → Push** and the
  toolbar button) and *Pull and merge* (`git.pull`), no default keys, enabled when git, a repository and a
  commit exist and nothing runs; **File** gains *Publish…* (`cloud.publish`, §13.13), *(M7, zip)* *Download
  project as .zip…* (`cloud.downloadZip`, §13.15), *Dashboard* (`cloud.dashboard`) and *Restart workspace…*
  (`cloud.restartWorkspace`), visible only in the cloud; `cloud.downloadZip` has no default key and is refused
  after the session ended (§13.6 item 3). `Command.visible` (new) hides a command of the other
  mode from menus, the palette and its keys.
* **Keyboard shortcuts** (Ctrl+/ or Help): a searchable dialog of every registry command with keys
  (canvas-scoped ones merged with the static canvas keys) plus groups for the mouse gestures, lists,
  dialogs and chat; keys render as `<kbd>` (⌘ on macOS); multi-word search by title, group or key
  (“ctrl+s”, “cmd+s”); a “Full reference” link opens `docs:keyboard-and-mouse`.

### 7.8 Tutorial (interactive, dismissible)

`src/ui/tutorial/index.tsx` exports `startTutorial()`, `stopTutorial()`, `TutorialOverlay` (a `.tsx`
module because it exports a component). Auto-offers
itself on first visit (localStorage `halugraph.tutorial.v1` = `done|dismissed|<step>`); Help → Tutorial
restarts. Spotlight + popover anchored to `data-tour` targets; Back / Next / Skip; Esc dismisses.
Steps advance on predicates over the store:
1. Welcome (what halugraph is). 2. Explorer. 3. Library → add a `ui/button` to the open graph (advances
when present). 4. Add a `ui/label`. 5. Wire button `clicked` → label `text`. 6. Select the label and write
its action (“Show how many times the button was clicked”) → advances when non-empty. 7. Wire label
`element` → output `content`. 8. Rewiring tip (Shift/right-drag moves all wires). 9. Save (Ctrl+S) →
advances on save. 10. Connect the agent (Agent panel) → Next or advances when connected. 11. Compile (F5)
→ advances when a compile is requested. 12. Status bar / Problems / Preview tour. 13. Done (docs &
shortcuts).

*(M2)* As implemented (`src/ui/tutorial/`, see its README):

* **Scratch graph.** The tour never touches the user's graphs: it patches a scratch graph **`tutorial`**
  (created with an App node `app` when missing, recognized by its description, opened on start). When the
  user has a graph of their own called `tutorial` (any letter case) it uses `tutorial-2` (`-3`, …). The
  last step offers **Keep the tutorial graph** / **Delete it** (a saved scratch graph's removal is
  committed at once — message “Remove the tutorial graph” — only when nothing else is unsaved; otherwise it
  stays pending until the user's next save). Dismissing before anything was patched removes the untouched
  scratch graph again.
* **Steps** (ids): welcome · explorer · add-button · add-label · wire-click · label-action · wire-app ·
  rewire-tip · save · agent · compile · watch · finish. Deviations from the list above: step 7 needs
  **both** Button `element` and Label `element` wired into App `content` (a two-item checklist — with the
  label alone the app would have no button); step 11 explains that F5 builds the project's **main**
  graph and offers **Compile this graph** (`run.compileActive` on the scratch graph) — either advances;
  step 12 (“Watch it build”) spotlights Preview, Problems and the status bar and offers “Compile the
  tutorial graph” when the last compile built another graph.
* **Card**: non-blocking — an SVG dim with rounded cutouts (`pointer-events: none`) and a card with
  `n / 13`, markdown body, progress dots, Back / Next, “Do it to continue” + **Do it for me** + **Skip
  this step** on action steps, a collapse toggle and ✕. Placed by pure geometry next to its target without
  covering the step's other targets or the scratch graph's nodes, else in a corner; it stays put while its
  spot is still good. A missing target opens the right panel and offers “Show me”. The add steps ring the
  type's Library row (scrolled into view once); the canvas steps fit the view when a scratch node is cut
  off. Starting moves focus into the card. `prefers-reduced-motion` turns off transitions.
* **Invitation**: a first visit shows a small non-modal card bottom-left (“New to halugraph? Take the
  3-minute tour” — **Start the tour** / **Not now**).
* **Progress** in `halugraph.tutorial.v1` (`done`, `dismissed` or the current step id): a reload resumes,
  rewinding to the first graph step whose result is gone (the unsaved scratch graph is lost with the page).
* **Esc** / ✕ / “No thanks” dismiss without asking (Esc = the hidden command `help.stopTutorial`, §7.7);
  Help → Tutorial restarts from step 1.
* *(M4)* The **agent** step shows the connect commands for the server's shell (§7.5); for a Windows server
  it names the chosen shell and offers quiet links to switch to the other two. *(M5)* With terminals
  available the step points at the Agent panel's launcher instead, explains the one-time trust question,
  and its **Do it for me** starts the remembered agent in a terminal tab (`quickStartAgent({explain:
  true})`; when it cannot, a notification says why); without terminals it keeps the manual commands. The scratch graph names
  (`tutorial`, `tutorial-2` …) are always portable (§3.2).

## 8. Compile process (agent side, `process/compile.md`)

Folder conventions per compile `<id>`:

```
agents/compiles/<id>/input/        snapshot (server) — READ ONLY
agents/compiles/<id>/input/assets/ (M3) the attached files of the compiled graphs (reference + embed, §12)
agents/compiles/<id>/compile.json  record (server) — do not edit
agents/compiles/<id>/plan.md       agent: interpretation, node→module mapping, assumptions, questions
agents/compiles/<id>/app/          agent: the Vite + TypeScript project (from process/templates/vite-app,
                                   or — M2 addendum — pre-seeded by the server with the previous app, §5.6)
    index.html  vite.config.ts  tsconfig.json  package.json
    src/main.ts                    bootstraps the entry graph, mounts the Output node, names the app `<project>/<graph>`
                                   (its storage namespace `hlgapp:<name>:`, §13.13 App storage)
    src/hlg-runtime.ts             tiny typed dataflow runtime (copied verbatim from the template)
    src/vite-env.d.ts  src/style.css
    src/graphs/<graph>.ts          wiring for each graph (subgraphs are factories)
    src/nodes/<graph>/<nodeId>.ts  ONE MODULE PER GRAPH NODE — the "node source code"
    src/lib/…  src/assets/…        optional shared helpers (incl. *.d.ts for Web APIs TS lacks) / assets
    public/assets/<nodeId>/<file>  (M3) the nodes' EMBED attachments, shipped as they are (Vite public/)
agents/compiles/<id>/build.log     build output
agents/compiles/build/<id>/        vite build output (index.html + assets) — `--base ./`
agents/compiles/build/latest/      copied by the server on `compile done`
agents/compiles/node_modules/      shared toolchain: vite + typescript (npm install once in agents/compiles/)
```

Steps: start → read snapshot (`graph NAME --resolved --compile ID`) → sanity review per
`process/review.md`, reporting contradictions/nonsense with `error --compile` (fatal ones: ask the user
or fail) → plan.md → incremental reuse (diff against `previous` input; *(M2 addendum)* with `seededFrom`
the app is pre-seeded: keep reused modules in place, delete stale modules / wiring files with the
documented command, re-copy the template files only when `HLG_RUNTIME_VERSION` differs; without it copy the
template and the unchanged node modules; *(M3)* a changed attachment has a new file name, so its node counts
as changed) → generate app (one TypeScript module per node, strict mode; *(M3)* copy every embed attachment
to `public/assets/<nodeId>/` with the documented `mkdir -p` / `cp` and list it in the node's `g.add` meta) → type-check (`tsc --noEmit` from the shared
toolchain) → build with the shared toolchain → fix type/build errors → verify
`build/<id>/index.html` → `compile done` → update `agents/memory.md` → status idle → wait.

*(M4)* **Windows.** Every documented command runs verbatim from the project root in a POSIX shell — on
Windows **Git Bash, i.e. Claude Code's Bash tool**, never its PowerShell tool (there `cp a b dir/`,
`diff -rq` and `grep` fail and Windows PowerShell 5.1 mangles the quotes of `node -e '…'`; checked on real
Windows). The commands use only what Git for Windows ships (`cp`, `mkdir -p`, `ls`, `cat`, `grep`, `diff`,
`tee`, `tail`) plus `node` one-liners with Windows Node, and never pass a Windows program an argument that
starts with `/` (MSYS would rewrite it into a Windows path; `templates/compile-procedure.test.ts` guards
every documented command). compile.md's preamble and AGENTS.md §11 say so. The shared toolchain installs on
Windows as is (`typescript` 7 pulls its `@typescript/typescript-win32-x64` package; verified with a real
`npm install`, `templates/toolchain-install.test.ts`). The template tests run the documented commands
through Git Bash found via `git --exec-path` (`templates/testPlatform.ts`), never `bash` from the PATH
(WSL's `bash.exe` on Windows), and through `/bin/bash` on Linux.

*(M2)* The TypeScript app template as implemented (`templates/project/process/templates/vite-app`, no
JavaScript left):

* **Toolchain**: `agents/compiles/package.json` pins `typescript` `^7.0.2` and `vite` `^8.3.1` (the repo's
  versions). The app's `package.json` has `dev`, `typecheck` (`tsc --noEmit -p .`), `build`
  (`tsc --noEmit -p . && vite build`) and `preview`; npm finds the shared `node_modules/.bin`.
* **`tsconfig.json`**: strict, `noEmit`, ES2022 + DOM, `moduleResolution: Bundler`, `isolatedModules`,
  `verbatimModuleSyntax`, `allowImportingTsExtensions`, `types: []` (no Node globals in browser code),
  `include: ["src"]` (so `vite.config.ts`, which has no imports, is not type-checked).
* **Imports keep the `.ts` extension, types are imported with `type`**:
  `import { h, toNumber, type NodeContext, type NodeInstance } from '../../../hlg-runtime.ts';` — paths are
  relative to the importing file and depend on the graph's folder depth.
* **Per-node module**: `app/src/nodes/<graph>/<nodeId>.ts` (the file named exactly after the node id)
  with a header comment (node, type, graph, action, ports — custom ones marked), `type Inputs = {…}` (every
  input `unknown`, narrowed / coerced), `type Outputs = {…}` (what each output carries), and a
  default-exported factory `export default function node_<id>(ctx: NodeContext<Outputs>):
  NodeInstance<Inputs>` returning `{inputs: {…handlers}, start?, dispose?}` synchronously (handlers and
  `start` may be async). Identifiers: `node_<id>` / `graph_<name>` with every character outside
  `A–Z a–z 0–9 _` replaced by `_` (collisions get `_2`, `_3` …); file names and `g.add` / `g.connect`
  strings keep the original id. Library types, `freeform` and `output` get a module; `comment`,
  `graph-input`, `graph-output` and `subgraph` nodes do not (they are wired by the graph file:
  `graphInput('<port>')`, `graphOutput('<port>')`, `subgraph(graph_<target>)`).
* **Runtime** `hlg-runtime.ts` (`HLG_RUNTIME_VERSION` 2.0.0 — modules from 1.x JavaScript compiles are not
  reusable): typed ports `NodeContext<Outputs>` / `NodeInstance<Inputs>`, `NodeFactory`, `Bang`,
  `AppServices` (alias `App`, incl. `audioContext()`), `Graph`, `GraphFactory`, `GraphDeps`; `ctx.bang` only
  accepts ports typed `Bang`, `h()` / `svg()` return the concrete element type and `ctx.listen` infers the
  event type, also on Web API targets (`EventFor<T, K>` reads it from the target's `on<event>` property:
  `MIDIInput` `'midimessage'` → `MIDIMessageEvent`). *(M3)* **2.1.0** (additive) adds `NodeAttachment`
  `{name, url, mime, role: 'embed'}`, `NodeMeta.attachments`, `ctx.attachments` and `ctx.attachment(name)`
  (a URL relative to the app base; throws for an unknown name; malformed meta is reported, never thrown).
* *(M3)* **Attachments** (compile.md Steps 2, 6, 7, 11; details §12 “Agent”): the agent opens every
  reference picture, sketch and PDF with its Read tool at `agents/compiles/<id>/input/<file>` and records
  how it read each attachment in plan.md's *Attachments* table; sounds and videos go by description and
  duration (`ask` when one is decisive and undescribed). Embeds are copied to
  `app/public/assets/<nodeId>/<file name>` (the content-addressed name) and listed in the node's `g.add`
  meta as `{name, url: 'assets/<nodeId>/<file name>', mime, role: 'embed'}`; references are never shipped.
  In a seeded compile the wiring files are always rewritten (a replaced embed changes only its URL) and the
  stale sweep also removes files under `public/assets/` no node embeds any more. Step 11 lists
  `agents/compiles/build/<id>/assets/<nodeId>/` to check that every embed is in the build.
* **Conventions** (compile.md §4.4): no `any`, `as any`, `@ts-ignore` or `@ts-nocheck`; null checks
  instead of `!`; `JSON.parse` / `response.json()` / `MessageEvent.data` assigned to `unknown` at once;
  `@types/<lib>` for libraries; Web APIs missing from TypeScript's DOM types are declared in
  `src/lib/<api>.d.ts`.
* **Type-check step** (compile.md Step 8, before the build in Step 9; the compile event's step 7 says the
  same, §6.2): `node agents/compiles/node_modules/typescript/bin/tsc --noEmit -p agents/compiles/<id>/app`
  from the project root — no output and exit 0 means OK; every `TS<code>` error is fixed before building
  (Step 10 has a table of common tsc and Vite errors, each produced for real by a template test). A failed
  Vite build is read with `grep -v '^    at ' build.log` (the stack trace hides the error).

## 9. Testing

* TDD: write the failing test first, then the code. Every module has a sibling `*.test.ts(x)`.
* `npm test` — vitest, parallel by default (project `node`: `src/shared`, `src/server`, `templates`,
  `client`, `scripts`; project `ui`: `src/ui` in jsdom). `npm run test:py` — python unittest for the client
  (`client/tests`; *(M4)* `scripts/test-py.mjs` picks the first python ≥ 3.8 that answers a probe —
  `python3`, `python`, on Windows also `py -3`, so the Microsoft Store stub is skipped;
  `HALUGRAPH_TEST_PYTHON` overrides — and writes no bytecode). `npm run test:e2e` — Playwright, fully parallel; `e2e/global-setup.ts` builds the UI
  once per run into a temp folder, and each test gets its own temp project + server on an ephemeral port
  (`e2e/fixtures.ts`, harness in `e2e/project.ts`). `npm run typecheck` — the root tsconfig (`src`, `e2e`,
  `client`, `scripts`, configs) **and** `templates/tsconfig.json`.
* Required integration coverage: CLI init → server start → UI loads → edit → save creates a git commit →
  compile queues an event → a scripted fake agent (python client) handles it and writes a build →
  preview serves it → UI shows success. Plus python client ↔ real server tests. *(M2)* The whole browser
  journey is covered with the real mouse and keyboard by `e2e/journey.spec.ts` (Explorer → native Library
  drags → handle wiring → Inspector action → bulk rewire → undo / redo → Ctrl+S commit → F5 with a fake
  agent → Compiles and Preview on its own origin → agent question → Problems → node type edit → History)
  and `e2e/tutorial-real.spec.ts` (all 13 tutorial steps at 1600×1000 and 1280×760); every panel has its
  own spec (`e2e/README.md` lists them). *(M3)* `e2e/attachments-journey.spec.ts` drives the attachments
  journey the same way (paste a screenshot → sketch → drop a WAV → play → wire → save → compile with a fake
  agent that ships the WAV → the Preview plays it → edit sketch, undo → clean up), plus
  `examples/sketch-to-app`. *(M5)* Terminals run against **real PTYs** on both OSes (every backend and
  shell, kill and orphan checks with `ps` / `Win32_Process`), and the launcher e2e drives the real server
  with **fake agent CLIs** (`e2e/fake-agents/`, `startProject({fakeAgents})`) — §11.9. *(M6)* The MCP
  transport is driven by the **official MCP client** (`@modelcontextprotocol/client`, a pinned
  devDependency used only by tests; its schemas are the conformance check): in-process against the real
  server, behind the seeded relay spawned the way the CLIs start it (`relay.test.ts`), against a fake
  halugraph (`templates/mcp-relay.test.ts`, `templates/mcpRelayHarness.ts`), and end to end by a scripted
  fake MCP agent (`e2e/fake-agents/mcp-agent.mjs`, `e2e/mcp-compile-loop.spec.ts`). Real `claude` / `codex`
  / *(OpenCode)* `opencode` checks without a real model are opt-in (`HALUGRAPH_TEST_CLAUDE`,
  `HALUGRAPH_TEST_CODEX`, `HALUGRAPH_TEST_OPENCODE` — the last one with a fake model, so it runs a whole agent
  loop; it runs again for every OpenCode version added to `OPENCODE_CHECKED_VERSIONS`) — §6.5 Tests.
* *(M4)* **Every suite also runs on real Windows** (§10 Verification): `node scripts/win-test.mjs --key <k>
  [--shell bash] [--playwright] -- <command>` from WSL runs a command in a Windows-side checkout with
  Windows Node, Git for Windows and Python. `scripts/repo-hygiene.test.ts` (node project) keeps the
  repository checkout-able on Windows (§10 Repository).

### 9.1 Tests that read this document

These tests parse `docs/spec.md` so the spec, the client and the seeded project cannot drift apart. A
change to these tables needs the matching code / template change **in the same commit**:

* `client/tests/test_spec.py` — §6.1: every backticked form in the first column of the command table must
  exist in the python client with all its flags, the client must have no command the table lacks, and the
  section must state the defaults (`default 540`, `socket timeout = S+30`, `default action "OK"`, the
  `x-halugraph-client: agent` header) and the exit codes 0–3.
* `templates/seed.test.ts` — §3.4 (the six special types), §4 (every table row of §4 is a library type
  whose ports must equal the seeded node file — so §4 holds no other table), §4.3 (the backticked
  `graphs/…yml` names are exactly the seeded graphs), §6.1 (every client command and flag used in the
  project template's docs is in the table) and §6.2 (the seeded `AGENTS.md` has a row per event type).
* *(M6)* `templates/mcp-template.test.ts` — §6.5: the `.mcp.json` literal (the seeded file must equal it),
  the tool table between `| tool | does` and **`wait_for_event`** (every tool and argument named there must
  be the tools AGENTS.md names and exactly the rows of `tools/doc/halugraph-mcp.md`; the first column holds
  only tool forms), and every backticked `halugraph://…` resource (listed in the doc).
  `templates/mcp-relay.test.ts` — the relay's -32000 message appears in §6.5 word for word, in
  `("…")`.
* *(OpenCode)* `templates/opencode.test.ts` — §6.5: the `opencode.json` literal (the first `json` code block
  after “`opencode.json` (seeded verbatim”, indented two spaces as part of its list item): the seeded file
  must equal it byte for byte once that indentation is removed, key order included; §11.10: the cells of the
  verdict table (computed from the file's rules) and the merge table (the opt-in run).
* *(OpenCode)* `src/server/mcp/waitCaps.test.ts` — §6.5: the `| client | cap |` table equals the table in
  `waitCaps.ts`'s header, row for row (the *(tags)* aside).

### 9.2 Conventions

* Randomized and property tests use the seeded PRNG `makeRng(seed)` from `src/shared/testHelpers.ts`;
  failures name the seed. Never `Math.random` in tests (library code also avoids `Date.now` and
  `localeCompare`; `src/shared/index.test.ts` guards it).
* Parallel-safe by construction: temp dirs from `fs.mkdtemp(os.tmpdir())`, `--port 0`, `HALUGRAPH_HOME`
  and git config pointed at temp files, no shared global state. Anything a test spawns is killed and its
  temp folder removed on every failure path.
* Bugs found in review get a failing test first, and the fix is mutation-checked (undo the fix, watch the
  test fail, restore). Each area's `PROCESS.md` records its techniques and review log.
* *(M2)* **Performance budgets** use `cpuMs(fn, {runs})` from `src/shared/testHelpers.ts` (a JIT warm-up,
  then the best of N runs on the thread CPU clock; wall clock where the runtime has none), never a single
  `performance.now()` / `Date.now()` sample, which also counts time the test spends descheduled on a
  loaded machine. The budgets themselves stay tight. *(M4)* Thread CPU clocks move in whole steps (Windows
  15–16 ms, Linux up to 4 ms), so `cpuMs` repeats `fn` until the clock has advanced at least 10 steps and
  reports the time per call (`fn` may run more than `runs + 1` times; a wall-time cap ends measurements of
  calls that block). e2e performance budgets measure the page's main-thread CPU (CDP
  `Performance.getMetrics` `ThreadTime`) per input event or per step, never frame intervals or long-task
  durations (wall time).
* *(M4)* **Platform-specific tests never skip silently.** Platform rules are pure helpers taking a
  `platform` argument, so both variants run everywhere. A test that can only run on one OS says why in its
  title or a comment and has a counterpart on the other (chmod: assert the mode on POSIX, the no-op on
  Windows; symlinks: junctions; a chmod lock: a process holding the folder as its current directory). Test
  ports come from 20000–31999, below every ephemeral range, probed first and seeded by the pid (Windows hands
  ephemeral ports out in sequence, so "the port after an ephemeral one" is soon taken).
* *(M5)* **Never start a PTY from a `node -e` script** (§11.5: node-pty's Windows worker inherits
  `execArgv`); preloads such as `e2e/parent-watch.mjs` act on the main thread only. Terminal children count
  as "spawned by the test": the e2e teardown's leftover guard (§11.9) fails the run when a server or any
  terminal child it started is still alive.
* *(M6)* **A launch test never starts a real agent**: a test server that starts shells runs with `HOME` =
  an empty temp world (the user's `~/.bashrc` put a real `claude` first on the PATH and an M6 run started
  Claude Code), and `src/server/terminal/agents.test.ts` asks the session's own shell where it finds the
  CLI (`shellFinds`) and refuses to launch unless it is the fake. The MCP fake agent and its relay are
  recorded in the e2e ledger by pid (`recordProcess`; the relay's command line names no path), so the
  leftover guard sees them on Windows too.
* *(M6)* **Load-robust e2e timing**: a text that shows only a moment (a tutorial step's “done” flash) is
  recorded in the page (`e2e/transient.ts` `recordTexts`, a MutationObserver), never polled; timing
  promises (resize debounce, undo coalescing) are checked against the page's own timeline (the product's
  constants, the page's timestamps), never a fixed count; a race between an HTTP answer and the WebSocket
  is reproduced by holding the real answer (`page.route` + `route.fetch`). The flake hunt runs the full
  suite under a CPU burner (load 25–40). `hlg.restart()` (`e2e/project.ts`) restarts a test's server on the
  same project, world, environment and — when free — port.
* *(M2)* **Nothing a test spawns outlives the runner**, even when the runner is SIGKILLed: e2e servers
  (`launchServer` in `e2e/project.ts`) and every test that starts a real server (`src/server/cli.test.ts`,
  `scripts.test.ts`, `client/tests/client-server.test.ts`, via the test-only `src/server/testSpawn.ts`)
  get a stdin pipe nobody writes to plus the preload `e2e/parent-watch.mjs`: when the pipe ends the
  server stops gracefully (SIGTERM; exits at once while still starting; forced after 10 s) and removes its
  temp project (`HALUGRAPH_E2E_ORPHAN_RM`). *(M4)* Windows: parent-watch runs the server's own stop handler
  in-process (no process can signal another one gracefully there); Node kills non-detached children about
  0.3 s after their parent dies (a kill-on-close job object), so watched servers are spawned detached;
  tests that send Ctrl+C / Ctrl+Break give the child its own hidden console and deliver a real console
  event (`signalChild`: a PowerShell AttachConsole + GenerateConsoleCtrlEvent helper); harness stops use
  `POST /api/shutdown`, forced ones `taskkill /PID <pid> /T /F`. Temp folders are removed by retrying the
  whole removal for at most 10 s (`removeTree`), never with `fs.rm`'s own `maxRetries`, which retries every
  nested entry with a growing delay. Two processes must never share a piped stdin on Windows (the second
  hangs at startup).
* *(M2)* **Playwright in a shared checkout**: each concurrent run needs its own output folder —
  `npx playwright test --output <dir>` or `PW_OUTPUT_DIR=<dir>` (`playwright.config.ts` `outputDir`) —
  otherwise runs delete each other's `test-results/`. The `hlg` fixture dismisses the first-visit tutorial
  invitation on the UI origin (only when nothing is stored yet); a spec about it opts out with
  `test.use({ tutorialInvitation: true })`. `e2e/harness.spec.ts` tests the harness itself. *(M4)* Browsers
  play media into Chromium's fake sound output (`--disable-audio-output`, `BROWSER_ARGS` in
  `e2e/project.ts`, spread into every spec's own `launchOptions`), never the machine's: a sound server that
  does not answer (WSLg's PulseAudio under load) delayed `playing` by Chromium's 5 s connect timeout per
  stream. When a test fails and requests for the UI's own files failed (e.g. `net::ERR_NO_BUFFER_SPACE` on a
  starved Windows machine), the fixture adds a second error listing them as an environment problem
  (`uiLoadProblem`).
* *(M2)* **Visual QA**: `node scripts/screenshots.mjs <outDir> [--theme dark|light|both] [--size
  1600x1000,1280x800] [--ui-dir <build>] [--only <regex>] [--jobs n]` builds the UI into a temp folder
  (unless `--ui-dir`), starts a real server + temp project per theme × size, plays the agent with the
  python client and writes `<outDir>/<theme>-<W>x<H>/<nn>-<scene>.png` (plus panel crops and `index.md`)
  for every panel, state, menu, dialog and tutorial step; exit 1 when a scene failed (`-FAILED.png`). No
  pixel baselines: the pictures are for human / agent review in both themes.

## 10. Platform support

*(M4 — implemented.)* halugraph runs on **Linux** (also WSL2) and **Windows 10 / 11**; both are verified
by the full test suites (Windows 11, Verification below). **macOS** is supported by design (POSIX rules, a
case-insensitive disk like Windows) but has never been run — CHANGELOG known gaps. Requirements on every
platform: Node ≥ 22, git (on Windows: Git for Windows, which also brings Git Bash) and python ≥ 3.8 for
the agent client (on Windows from python.org; the Microsoft Store `python3` stub is skipped, see
Launchers). Claude Code on Windows needs Git for Windows for its Bash tool.

Rules for all code (everything built later — terminal M5, MCP M6 — must follow them too):

* always use `path.join` / `path.relative` and never hand-concatenate paths with `/`; keep entity names
  `/`-separated and normalize `\` when converting from file paths; parsers accept CRLF;
* don't rely on shebangs, chmod or POSIX signals for correctness;
* a platform rule is a pure helper that takes a `platform` argument (`platform.ts`, `paths.ts`,
  `shellCommands.ts`, `staticGuard.ts`, `watcher.ts` `windowsPollingReason`, the client's helpers …), so
  both variants are unit-tested on every OS;
* never `fs.cp` / `fs.cpSync` in the server (Node 22 on Windows: a recursive `cpSync` into a folder with
  non-ASCII characters copies nothing, and a non-ASCII *source* ends the process with exit 9 — `copyDir`
  walks the tree itself; a test scans `src/server` for it); never `bash` from the PATH in tests (on Windows
  that is WSL's `bash.exe` — use Git Bash found via `git --exec-path`).

**Transport.** The TCP listener is always on (browser, tests, and the python client on Windows). The agent
socket is a unix socket on POSIX and the named pipe `\\.\pipe\halugraph-<sha1(rootKey)[0:12]>` on Windows
(`rootKey` = the root lower-cased; details, access rules and the TCP-only fallback in §5.2), recorded as
`socket` in instance.json and printed on the third startup line. The python client never uses it on Windows
(CPython's AF_UNIX support there is unreliable): it talks TCP to instance.json's `url` (`127.0.0.1` by
default) and skips a named-pipe `socket` (§6.1). *(M6)* The MCP relay (Node) does use the named pipe —
instance.json's `socket` when it is a pipe path, else TCP to a local `url` — and the server serves `/mcp` on
it (§6.5).
Every `ProjectInfo` carries `platform` (the server's `process.platform`), so the UI writes commands for
the server's OS (§7.5). Ports: on Windows an answering port counts as busy (Windows would let halugraph
shadow another program's wildcard listener) and excluded port ranges are skipped or explained (§5.1).
Static files are served under their one real name (8.3 short names, streams, trailing dots, device names,
junctions → 404; §5.3).

**Launchers.**

* `bin/halugraph.cmd` (CRLF): `node "%~dp0halugraph.js" %*` for cmd.exe / PowerShell, exit code passed
  through, a hint when `node` is missing (§5.1). wip builds ship it (`scripts/make-wip.mjs`; the wip README
  has cmd.exe and PowerShell lines).
* `tools/cmd/halugraph-client` is a **sh / python polyglot**: `#!/bin/sh`, then a `"""":` line (a no-op
  for sh, the start of a string for python). Its sh part runs the same file with the first interpreter that
  answers a `-S -c` probe printing a marker — `$HALUGRAPH_PYTHON` when set (an error if it fails), else
  `python3`, `python`, `py -3` — so the Microsoft Store stubs, python 2 and impostors are skipped (~20 ms
  per call on Linux). For a Windows python (Git Bash) it converts `$0`, `--root` / `--root=`, `--file` /
  `--file=` and `$HALUGRAPH_ROOT` with `cygpath -w` and exports `MSYS_NO_PATHCONV=1` /
  `MSYS2_ARG_CONV_EXCL=*`: Git Bash would otherwise rewrite every `/`-leading argument (a message
  `"/preview/latest …"` became `C:/Program Files/Git/preview/latest …`). No working python → exit 127 with
  JSON `{error, hint}` on stderr. The file name and every documented command are unchanged.
* `tools/cmd/halugraph-client.cmd` (CRLF) does the same for cmd.exe / PowerShell: `%HALUGRAPH_PYTHON%`, then
  `py -3`, `python`, `python3`, each probed with `call` (so a `.bat` shim returns), exit codes passed
  through, 127 when none works. cmd.exe still asks “Terminate batch job (Y/N)?” after Ctrl+C in a batch
  file (inherent to `.cmd` wrappers, npm's too); the client itself has exited 130.
* **Claude Code on Windows** has a Bash tool (Git Bash; needs Git for Windows) and a PowerShell tool (on by
  default for claude.ai / Console accounts and then the primary shell). The procedures are POSIX shell
  commands, so the seeded AGENTS.md §11 and compile.md tell the agent to run everything with the **Bash
  tool** — unchanged commands, same timeouts — and to ask the user for Git for Windows when there is none.
  PowerShell resolves `tools/cmd/halugraph-client` to the `.cmd`, so `.claude/settings.json` pre-approves
  the client (and only the client) as `PowerShell(…)` rules too (§2.1). Measured cost of one client call
  through Git Bash on Windows: 0.6–1 s (the MSYS spawn plus the probe; `HALUGRAPH_PYTHON` saves ~0.4 s).
* *(OpenCode)* **OpenCode on Windows** (native: npm, Scoop, Chocolatey or a release zip; npm installs
  `opencode.cmd`, an sh shim and a `.ps1` around a native `opencode.exe`). Its `bash` tool would use
  PowerShell first, so the seeded `opencode.json` sets `"shell": "bash"`: OpenCode then takes Git Bash from
  git's own folder (`<git.exe>\..\..\bin\bash.exe`); when that file does not exist (Scoop's git shim) or no
  `git` is on the PATH, it falls back to the first `bash` on the PATH when that is a regular file — WSL's
  `System32\bash.exe`, the trap of §10 — and else to PowerShell (its `core/src/shell.ts`; measured on Windows
  11, where the first `bash.exe` is WSL's app alias in `WindowsApps`: without Git on the PATH `uname -s` ran in
  PowerShell 7). So
  halugraph's terminals on Windows set `OPENCODE_GIT_BASH_PATH` to the Git Bash halugraph itself found
  (`findGitBash`, unless the variable is already set; `terminalEnv`, a test for both platforms); started from
  another terminal OpenCode uses its own rule, and the troubleshooting docs name the variable. The procedures
  then run unchanged, and AGENTS.md §11 holds. Its permission rules ignore letter case and treat `\` as `/` on
  Windows, so `"tools/cmd/halugraph-client.cmd *"` also covers `.\tools\cmd\halugraph-client.cmd …`. Measured
  on real Windows 11 with `npm i -g opencode-ai@1.18.34` (§11.10 *Windows* has the numbers): the shim layout,
  the launch line through npm's real shims in cmd, Windows PowerShell 5.1, PowerShell 7 and Git Bash, `--version`
  well within 5 s, Git Bash selection with and without the variable, the XDG folders under `%USERPROFILE%`, the
  broken-install output (§11.6), the launch line typed by a real server through cmd, PowerShell and Git Bash to
  the fake `opencode` (exactly two arguments, or none), and the opt-in fake-model run (§6.5 Tests).
* *(OpenCode)* **macOS** (not verified): with `"shell": "bash"` OpenCode runs commands in a login `/bin/bash`
  (3.2) that sources `~/.bashrc`; macOS's `/etc/profile` (`path_helper`) puts `/usr/bin` before Homebrew, and
  a PATH set up only in `~/.zprofile` / `~/.zshrc` is not read, so `python3` and `git` may be Apple's (they
  work with the Command Line Tools, which Homebrew requires). The docs say: put the PATH setup into
  `~/.bash_profile` too. Linux is unaffected (Ubuntu's `/etc/profile`, also the workspace image's, keeps the
  PATH).
* *(M6)* The MCP relay needs no `.cmd`: the agent CLIs start it as `node tools/cmd/halugraph-mcp.mjs`
  without a shell (checked on Windows with Claude Code 2.1.76 and Codex 0.159.3). It compares instance.json's
  `root` ignoring letter case, exits on Ctrl+Break (SIGBREAK) as on end of stdin, and `relay.test.ts`
  checks every relay a test started is gone from `Win32_Process`. The e2e leftover guard records the relay's
  pid, because its command line names no path and Windows does not expose a process's environment.

**Commands for the user's shell** (`src/shared/shellCommands.ts`, pure, shared by the server and the UI):
POSIX `cd '<root>' && claude`; Windows cmd.exe `cd /d "<root>" && claude` (`%` outside the quotes as
`"^%"`; `pushd` for `\\server\share`), PowerShell `Set-Location -LiteralPath '<root>'; claude` (every
kind of single quote doubled, including ‘ ’ ‚ ‛), Git Bash `cd '/c/…' && claude`. The startup line (§5.1)
and the “no agent” compile warning (§5.6) use them for the shell halugraph was started from, the connect
card (§7.5) for the shell the user picks;
`halugraph init`'s `Start it with:` line quotes the root the same way. Commands for the **agent** keep
POSIX quoting everywhere (it runs Git Bash). A real-shell test runs the generated commands through sh and
bash on Linux and through cmd.exe, Windows PowerShell 5.1 and Git Bash on Windows with ten hostile folder
names (`&`, `%USERNAME%`, `'`, typographic quotes, `$`, backticks, `[ ]`, `^`, unicode, spaces): each lands
in exactly that folder.

**Process.** Ctrl+C (SIGINT), Ctrl+Break (SIGBREAK) and closing the console window (SIGHUP) stop the
server gracefully; Windows has no SIGTERM and no graceful signal from one program to another, so
`halugraph stop`, `scripts/dev.mjs` and the test harnesses use `POST /api/shutdown` (dev.mjs forces
`taskkill /T /F` after 4 s and never gives Vite a piped stdin — on Windows a second process opening a pipe
another process reads hangs at startup). Liveness of a recorded instance = `process.kill(pid, 0)` plus the
local HTTP probe (§5.2). The browser is opened with `cmd /c start "" <url>` (`%` → `%^`, §5.1).

**Filesystem** (`src/server/fsutil.ts`, `paths.ts`, `store.ts`).

* Another program may hold a file for a moment (antivirus, the search indexer, an editor, a sync client, a
  reader): on Windows a rename, mkdir or unlink the server makes in the project is retried on EPERM / EBUSY /
  EACCES, waiting 10, 20, 40, 80, 160, then 250 ms × 10 (≈ 2.8 s; `transientRetryDelay`, a pure policy).
  A rename onto an existing folder is never retried. Still held afterwards → 409 “another program is
  holding the file” with a hint (§5.4). On POSIX these codes are real permission errors (500 with a hint).
* Trees are removed by retrying the whole removal (`rmrf`: ENOTEMPTY / EBUSY everywhere, on Windows also
  EPERM / EACCES, ≈ 2.8 s), never with Node's per-entry `maxRetries`: measured on Windows, a folder held
  three levels down cost 6 ms / 0.4 s / 2.2 s / 6.9 s for 0–3 retries and effectively forever for 10 —
  it would have hung the startup clean-up of compile folders.
* `chmod` is a no-op on Windows (templates, atomicWrite, copyDir keep modes on POSIX only); the launchers
  are committed as 100755 anyway (§2.1). A file with the **read-only attribute** is replaced by a save the
  way POSIX replaces a 0444 file in a writable folder: the attribute is cleared for the rename and set
  again, so the file stays read-only for other programs.
* Containment checks (`isInside`, `safeJoin`, asset routes, compile folders, seed-copy link rebasing) are
  case-insensitive on Windows and understand both separators, drive letters in any case, UNC paths and the
  `\\?\` / `\\.\` prefixes (`\\?\UNC\server\share` = `\\server\share`). Project-relative paths are
  `/`-separated and never contain `:` (a drive or an alternate data stream) or `\`, on every platform; on
  Windows a segment ending in a dot or a space is refused too (Windows drops it, so it names another file).
* Graph and node type files are found by their **exact spelling** (on a case-insensitive disk `Main` would
  otherwise find `main.yml`, and deleting `Main` deleted `main` — seen on real Windows); names Windows
  cannot store are refused when created (§3.2).
* **The project root is canonical** (`canonicalRoot`): symlinks resolved; on Windows the on-disk case of
  every folder and an upper-case drive letter (`c:\users\me\my synth` → `C:\Users\Me\My Synth`,
  `realpathSync.native`), `\\?\` dropped. A subst drive or a mapped network drive keeps its letter
  (`Q:\My Synth`, never the folder or `\\server\share` path it resolves to — cmd.exe cannot `cd` to a UNC
  path), with the on-disk case below it; a file system without a native realpath falls back to the JS one.
  ProjectInfo.root, instance.json `root`, the registry and the printed lines use this spelling; comparisons
  of roots are case-insensitive on Windows (§5.2).
* Long paths: Node's fs uses `\\?\` internally and git runs with `core.longpaths=true`, so a project with
  paths over 260 characters saves and commits (tested). A project **root** that long may still fail as
  git's working directory on a machine with `LongPathsEnabled=0` (not verified: the test machine has 1).
* Seeded compile folders (§5.6) without the symlink privilege (Windows without Developer Mode, not
  elevated: `symlink` → EPERM): a link to a file is copied as the file, a link to a folder becomes a
  junction (no privilege needed), a dangling link is skipped — each reported in `unlinked`.

**Git and line endings.** Every git call passes `-c core.safecrlf=false -c core.longpaths=true -c
core.quotepath=false` (§5.5); `git.exe` in a folder with spaces works (execFile, never a shell). The
project template's **`.gitattributes`** keeps every text file LF in the repository *and* the working tree
whatever `core.autocrlf` says: `* text=auto eol=lf`; `*.[cC][mM][dD]` / `*.[bB][aA][tT]` `text eol=crlf`
(cmd.exe needs CRLF; letter-case-proof patterns, since git matches them case-sensitively on Linux / macOS
but not on Windows); `assets/**` binary (except `assets/README.md`), `agents/compiles/*/input/assets/**` and
`agents/compiles/*/app/public/assets/**` binary (attachments are content-addressed: a converted byte would
no longer match the name); binary image / audio / video / font / archive / pdf / glb / wasm types. The M2
case-only rename handling under `core.ignorecase` runs for real on NTFS. Global `autocrlf=true|input` ×
`safecrlf=true|warn` with a CRLF editor file: HEAD holds LF and the status is clean (tested in a seeded and
a pre-M4 project).

**Watching.** Drive paths use native events (chokidar → `fs.watch` → ReadDirectoryChangesW). A project on
a UNC path is polled — a network share, also through a mapped drive letter (`unc`), or WSL
(`\\wsl$\…`, `\\wsl.localhost\…`: `wsl`); only drive paths are resolved (resolving a UNC path on an
unreachable host blocked for 40 s). `--poll` / `--no-poll` / `HALUGRAPH_POLL` still force it (§5.5).
Fixed on the way: an own delete whose event arrived while the server re-created the file was reported as
an external `unlink`.

**UI.** Commands for the server's shell with a remembered PowerShell / Command Prompt / Git Bash choice
(§7.5, §7.8); “Copy folder path” with backslashes on a Windows server; names Windows cannot store refused
in every dialog (§7.2); keyboard labels stay Ctrl.

**Compile process.** The documented commands run verbatim in Git Bash (Claude Code's Bash tool; *(OpenCode)*
OpenCode's `bash` tool with the seeded `"shell": "bash"`) with Windows Node; nothing needs `tee` / `diff` to
be avoided — Git for Windows ships them (§8).

**Repository.** The repo's own `.gitattributes` (`* text=auto eol=lf`, CRLF for `*.[cC][mM][dD]` /
`*.[bB][aA][tT]`, binary media, `templates/project/assets/**` binary) keeps a Windows clone with
`core.autocrlf=true` byte-identical, so the byte-exact template and seed tests hold there. Line endings,
names and lengths are enforced by `scripts/repo-hygiene.test.ts` (node project) over every tracked or new,
not-ignored file: no two paths equal ignoring case (NFC, case-folded; also a file next to a folder); no
two modules equal ignoring case and extension (`NodeReference.tsx` next to `nodeReference.ts` broke `tsc`
and Vite on Windows; a folder module `Foo/index.ts` next to `foo.ts` too; a `.d.ts` next to its `.js` is
fine); no `< > : " | ? * \` or control characters, no segment ending in a dot or space, no device names
(`CON` … `LPT9`, `CONIN$`, `CONOUT$`, also with an extension); paths under 200 characters; line endings as
`.gitattributes` says (LF for text, CRLF throughout for batch files, NUL-byte files marked binary). Test
fixtures build Windows-illegal names at runtime instead of committing them.

**Terminal** *(M5, §11)*: the PTY backend uses ConPTY (`@lydell/node-pty`; the python helper is POSIX
only); the default shell is Git Bash (`<Git>\bin\bash.exe --login -i`, never WSL's `bash.exe`) when
present, else Windows PowerShell, else cmd; the launcher finds `claude.exe` / `codex.cmd` like `where`
(PATHEXT, quoted PATH entries) and types `codex.cmd` in PowerShell, `cmd //c codex.cmd` in Git Bash without
npm's sh shim; a kill lists the console's processes, `taskkill /T /F`s the tree, then closes the pseudo
console, and an orphan sweep ends what MSYS left suspended (§11.2).

**Verification.** Every suite runs on real Windows from WSL through Windows interop:

```bash
node scripts/win-test.mjs --key <k> -- <command…>                  # cmd.exe, Windows Node
node scripts/win-test.mjs --key <k> --shell bash -- '<command>'    # Git Bash
node scripts/win-test.mjs --key <k> --playwright -- npx playwright test --workers=2 --reporter=line --output test-results-<k>
```

`scripts/win-test.mjs` rsyncs the working tree (tracked + untracked, honouring .gitignore; never `.git`,
`wip/`, `node_modules`) into `%USERPROFILE%\halugraph-win-<k>` — one checkout per key, so parallel runs
never clash — runs `npm ci` with Windows Node when `package-lock.json` changed (and installs Chromium for
Windows Playwright once with `--playwright`), then runs the command from a script file (WSL interop
re-quotes arguments in a way cmd.exe does not understand) and exits with its exit code (`--no-sync` reuses
the checkout). The checkout has no `.git`; tests that need one make their own. `npm run test:py` runs the
python suite on either OS (`scripts/test-py.mjs`). The opt-in `HALUGRAPH_TEST_NPM_INSTALL=1 npx vitest run
templates/toolchain-install.test.ts` installs the agent toolchain from the registry and builds an app with
the documented commands (verified on Windows).

M4 results (fresh runs at the end of the milestone; the test machine: Windows 11 (build 26200) with Node 22.20,
Git for Windows 2.44, Python 3.11, Windows PowerShell 5.1 and PowerShell 7):

| suite | Linux | Windows |
|---|---|---|
| `npm run typecheck` (repo + templates) | clean | clean |
| vitest (node + ui projects) | 6814 passed, 24 skipped (219 files) | 6836 passed, 13 skipped (219 files) |
| python client tests (`npm run test:py`) | 321 run, 15 skipped (Windows-only) | 321 run, 20 skipped (POSIX-only) |
| Playwright (whole suite, 33 spec files) | 197 passed (`--workers=3`, 5.1 min) | 196 passed, 1 skipped (Linux-only sound-server check; `--workers=2`, 16.5 min; an earlier full run of the same day) |

Every skip names its reason and has a counterpart on the other platform (e.g. unix-socket tests have TCP
twins; the stalled-sound-server e2e check is Linux-only — `PULSE_SERVER` does not exist on Windows — and
the config test pins the flag everywhere). Checked by hand on Windows: a subst drive, a `net use` mapped
drive and a UNC root (roots keep their drive, mapped and UNC poll, subst does not, init and save commit);
the client from Git Bash (`-c` and login shell), cmd.exe (also after `chcp 1252`), Windows PowerShell 5.1
and PowerShell 7 in a folder named `hlg test ✨ …`; a real console Ctrl+C ends a `wait` with 130 in ~0.1 s
through the `.cmd` and through python directly; no processes or temp folders are left after the suites.

Not verified (CHANGELOG known gaps): macOS; Windows 10 (nothing used is specific to 11, but only 11 was run); a live Claude Code session on Windows (the permission rules
were checked by reasoning and by running the documented commands in both shells); the real Microsoft
Store stub (this machine's `python3` is a working Store Python; stubs exiting 9009 are simulated); a second
local Windows user against the pipe (its access rules are read from a live pipe instead); a network share
owned by another user (git may refuse it as “dubious ownership” — add it to `safe.directory`); a machine
with `LongPathsEnabled=0`; an interactive Git Bash (mintty) Ctrl+C.

## 11. Integrated terminal & agent launcher *(M5 — implemented)*

Artists should not need a separate terminal window to run the compiler agent. The web UI has terminal tabs
(real shells on the server's machine, in the project root), and a launcher that starts Claude Code, Codex or
*(OpenCode)* OpenCode in one of them. Verified on Linux and on real Windows 11 (ConPTY: cmd, Windows
PowerShell and Git Bash).

Where it lives: the server side in `src/server/terminal/` (PTY backends, sessions, kill, token, routes, the
agent launcher — [README](../src/server/terminal/README.md)); the terminal UI in `src/ui/terminal/`; the
launcher UI in `src/ui/launcher/`; fake agent CLIs for tests in `e2e/fake-agents/`. Contracts:
`TerminalInfo`, `TerminalAvailability`, `AgentCliInfo`, `ProjectInfo.terminal`, `ServerState.terminals`
(`types.ts`), the terminal / launcher requests, `TerminalControlMessage`, `TERMINAL_TOKEN_META` /
`TERMINAL_TOKEN_HEADER` (`api.ts`), the UI event `openTerminal`.

### 11.1 Terminal panel (UI)

* **Tabs.** Each server session is a dockview tab `terminal:<session id>` (component and tab component
  `terminal`), opened in the bottom zone next to Problems / Agent / Compiles / History, or next to the most
  recently added terminal tab wherever it was dragged. `ServerState.terminals` decides which tabs exist: a
  new session gets a tab without taking the focus; a tab whose session is gone closes — except after a
  server restart (`ProjectInfo.pid` changed), when it stays, marked **Ended**, with its output and a
  Restart button; terminal tabs of a restored saved layout whose sessions are gone close silently on the
  first state. Reset layout keeps the terminals. Terminal tabs are always rendered (like Preview), so a
  hidden tab keeps its screen.
* **Placeholder.** When no session can be shown — terminals unavailable, or the creation failed — Ctrl+` /
  View → Terminal show the bare `terminal` tab: *The terminal is not available*, the server's reason
  (`ProjectInfo.terminal.reason`) and the manual connect card, or a *New terminal* button.
* **Titles** follow `TerminalInfo.title` (OSC 0 / 2 from the program). Agent tabs read *Claude Code* /
  *Codex* / *OpenCode* until the program sets a title; a bare path (Git Bash's `MINGW64:/c/…/project`, an
  executable's path) is shortened to its last segment (`displayTitle`); the tooltip shows the full title.
* **Keys** (VS Code's convention; §7.7): `` Ctrl+` `` (`view.terminal`) shows the terminal — the last one
  used, a new one when none is open; `` Ctrl+Shift+` `` (`terminal.new`) opens a new one; the Agent panel
  moved from `` Ctrl+` `` to **Ctrl+Shift+Y**. Inside a focused terminal the view is a **modal key scope**
  (§7.7): no global binding runs there and the browser defaults of global keys are prevented, so F5,
  Ctrl+S and Ctrl+P reach the shell (measured in a real browser: F5 arrives as `^[[15~`, Ctrl+P as `^P`).
  The terminal's own keys (`terminal/keys.ts`): Ctrl+Shift+C copy, Ctrl+Shift+V / Shift+Insert paste (the
  browser's own `paste` event: no clipboard permission), Ctrl+Shift+F find, `` Ctrl+` `` **leaves** the
  terminal (back to the last other panel; a graph editor gets the keyboard — VS Code hides the panel
  instead), `` Ctrl+Shift+` `` new terminal; macOS Cmd+C / Cmd+V / Cmd+F / Cmd+A; on a **Windows server**
  (`ProjectInfo.platform === 'win32'`) also Ctrl+V paste and Ctrl+C copy while text is selected (without a
  selection Ctrl+C is `^C`). Tab belongs to the shell (completion), so `` Ctrl+` `` is the way out.
  `` Ctrl+` `` / `` Ctrl+Shift+` `` are not input-safe (§7.7): they do nothing while focus is in a text
  field.
* **Keys a page never gets** (checked with real X11 key events in headed Chromium on Linux): Ctrl+W,
  Ctrl+Shift+W, Ctrl+T, Ctrl+N, Ctrl+Shift+N, Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+PageUp / PageDown. Because
  Ctrl+W cannot be captured, leaving the page while a terminal has the keyboard asks first (a
  `beforeunload` prompt; the sessions survive a closed page anyway). Ctrl+Shift+I / F12 are not blocked.
* **View** (`TerminalView`): xterm.js 6 (`@xterm/xterm` 6.0.0 + `addon-fit` 0.11.0 / `addon-search`
  0.16.0 / `addon-unicode11` 0.9.0 / `addon-web-links` 0.12.0, exact versions) with its DOM renderer,
  **lazy-loaded** on the first terminal (`loadXterm()`; the chunk is 391.9 kB, 102.4 kB gzipped, plus 3.9 kB
  CSS; the main bundle carries no xterm code — `bundle.test.ts`). Themed from the MUI palette (background
  `hlg.sidebar`, VS Code's ANSI palettes; dark and light, switched live) with xterm's minimum contrast 4.5.
  Clickable links: web URLs open a new tab; paths of this project's graph / node type files (relative,
  `./`, or absolute under the root, `:line:col` allowed) open that graph or node type editor. Find
  (Ctrl+Shift+F: Enter / Shift+Enter / Esc, "n of m"). Right-click menu: Copy, Paste
  (`navigator.clipboard.readText`, may ask for permission), Select all, Clear, Find…, Screen reader mode,
  Restart, Close terminal. A status strip shows the shell or agent and *Running* · *Connecting…* ·
  *Reconnecting…* · *Exited with code N* · *Ended*. On a Windows server xterm runs with
  `windowsPty: { backend: 'conpty' }`.
* **Size.** A ResizeObserver fits the terminal to its tab (never a hidden 0×0 tab); resizes go out 100 ms
  after the last change and never equal to the size the server already has (Git Bash under ConPTY can
  lose the first key typed after a resize, measured). The client never sends sizes above 1000. A new
  session starts at an open terminal's size, else a size estimated from the target group (at most
  500×200), else 80×24. Two browser tabs on one session: the last size sent wins.
* **Connection** (`terminal/connection.ts`): the WebSocket of §11.3 with the token read from the page per
  attempt; reconnects with backoff after a drop (a reconnect clears the screen first: the server replays
  its whole buffer) and stops for good after `exit`; input typed before the socket opens is queued (at most
  64 KiB); input goes out in frames of at most **256 KiB**, cut between UTF-8 characters (`inputFrames` —
  the server closes a connection whose frame exceeds 1 MiB: a 2 MiB paste arrives byte-exact). During a
  big paste into a program that is not reading, the browser's `bufferedAmount` grows: that is the server's
  back-pressure (§11.2), not a stall.
* **Replay gate** (`replayGate.ts`): from `replay start` until xterm has *parsed* everything written before
  `replay end`, xterm's `onData` is dropped — the answers to terminal queries in replayed output (cursor
  position, device attributes, colour reports) would otherwise reach the shell as garbage (`;8R1;2c`,
  e2e-tested).
* **Closing.** The tab's ✕, middle-click, its right-click *Close terminal* and the status strip's Close ask
  first while the session runs, then `DELETE` it. dockview's own *Close all* / *Close others* cannot be
  stopped (dockview 8.3.1), so that question comes afterwards: *Keep running* puts the tab back.
  **Restart** opens a new session with the same shell or agent in the same group and removes the old one.
* **`openTerminal` UI event**: `{}` a new shell, `{id}` show that session (a toast when it ended),
  `{agent}` launch the agent (`POST /api/agents/launch`; a refusal becomes a toast titled *Start Claude
  Code* / *Start Codex* / *Start OpenCode* with the server's hint; `agent` is any `AgentCli`). Also
  `newTerminal()`, `launchAgentTerminal(agent)` (its explicit result: the new session's id or a failure),
  `showTerminal(id)`, `terminalAvailability(server)` (`src/ui/terminal/terminals.ts`).
* **Token refresh.** A restarted server has a new token while an open page keeps the old one: a 403 from a
  terminal route makes the API client read `GET /` (the server's page) again, put its token into the
  page's meta tag and retry once (only when the token changed) — Restart, New terminal and the launcher
  work in an open page after a server restart (e2e-tested). A 403 on a page without any token says to open
  halugraph from the server's address (`NO_TOKEN_HINT`).
* **Screen reader mode** (off by default; xterm then marks its rows `aria-hidden`): the right-click menu
  or the palette command *Toggle terminal screen reader mode* (`terminal.screenReader`, no key) turns on
  xterm's accessibility tree and live announcements for every terminal, remembered per browser
  (localStorage `halugraph.terminal.screenReader.v1`).
* Hooks: the view root `[data-tour="terminal:<id>"]` (the modal key scope), the xterm host
  `[data-terminal-id="<id>"]`, the placeholder `[data-tour="terminal"]`, the tab `.hlg-terminal-tab`.

### 11.2 Sessions (server)

* **Shell** (`shells.ts` `resolveShell`; `TerminalCreateRequest.shell` picks another — `bash`, `zsh`,
  `sh`, `gitbash`, `cmd`, `powershell`, `pwsh`; one this system lacks → 400 naming the ones it has):
  POSIX — the login shell `$SHELL -l` (an absolute path that exists), else `/bin/sh -l`. Windows — Git Bash
  when installed (`<Git>\bin\bash.exe --login -i` with `CHERE_INVOKING=1`, found under the Program Files
  folders, `%LOCALAPPDATA%\Programs` or next to the `git` on PATH; **never** the `bash` on PATH, which is
  usually WSL's), else Windows PowerShell (`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`),
  else cmd (`%ComSpec%`). The session runs in the project root with the server's environment plus
  `HALUGRAPH_URL`, `HALUGRAPH_ROOT`, `TERM=xterm-256color`, `COLORTERM=truecolor`, `TERM_PROGRAM=halugraph`
  and, on POSIX without any locale variable, `LANG=C.UTF-8`; *(OpenCode)* on Windows also
  `OPENCODE_GIT_BASH_PATH` = the Git Bash found as above, unless the server's environment already has it
  (`terminalEnv`: OpenCode's `bash` tool would otherwise fall back to the first `bash` on the PATH, or to
  PowerShell, §10).
* **Ids** are `t<n>-<6 hex>` (`TerminalInfo.id` is opaque), never reused across server starts, so a stale
  tab cannot reattach to another session after a restart. The pid is read lazily (node-pty 1.2-beta reports
  0 right after spawn).
* **Sizes** are integers 1…1000 (else 400). A resize equal to the current size is a no-op.
* **Caps**: at most 8 **running** sessions (`startServer({maxTerminals})`; no CLI flag) → 409 beyond; exited sessions stay listed (their tab shows the exit) until deleted, at most 16 (the oldest is
  dropped). 503 while unavailable or shutting down.
* **`initialCommand`** (the launcher's) is **typed** into the shell, followed by Enter, once the prompt is
  out — after the first output and then 200 ms of quiet, at the latest 4 s after the start — so the login
  shell survives the program: the tab stays usable after the agent CLI exits.
* **Output** is framed in whole UTF-8 characters, kept in a replay ring buffer of the last ~1 MiB (never
  starting mid-character) and sent to every attached client as binary frames. OSC 0 / 2 titles (parsed
  across chunk boundaries; control and bidi characters stripped; at most 200 characters) update
  `TerminalInfo.title` and go out as `{type:'title'}`.
* **Clients**: several may attach to one session (two browser tabs); input from any is written. Attaching
  sends `{type:'replay',phase:'start'}`, **the whole replay buffer** in frames of at most 64 KiB, `…'end'`,
  then `{type:'exit'}` for an exited session, then live output.
* **Output flow control**: while any client has more than 1 MiB unsent, the PTY is paused (the program
  blocks on its output) until every client is below 256 KiB; a client stuck for 15 s is dropped (it
  reconnects and gets the replay).
* **Input back-pressure**: while more than 1 MiB of a session's input waits for the program to read it
  (`pendingInput`: node-pty's POSIX write queue, the Windows input pipe, the python helper's stdin), the
  server stops reading that client's WebSocket (`ws.pause()`; TCP pushes back into the browser) until it is
  below 256 KiB. Nothing is dropped; measured: the server stays at ~2 MiB for a client sending 1 MiB
  frames in a loop (before: +240 MB per 200 MiB). node-pty's POSIX EAGAIN retry spun a CPU core while a
  raw-mode program was not reading; `patchUnixWriteStream` makes it back off 1 → 64 ms (it checks node-pty's
  internal shape and changes nothing when the shape differs). A paused socket is exempt from the heartbeat,
  and closing it resumes it first (else the close handshake waited 30 s).
* *(M7)* **`lastIoAt`** (`TerminalInfo.lastIoAt`, ISO): the session's last input (a client's bytes) or output,
  stamped at most every 10 s, so it is at most 10 s stale; `GET /api/activity` reports the newest over every
  session, also deleted ones (§13.4). A new stamp alone never schedules a state broadcast — the field rides
  along with the next one.
* **Exit**: `running: false`, `exitCode`, `{type:'exit', code, signal}` to the clients, a state broadcast.
* **Kill** (`DELETE`, shutdown) ends the whole process tree, within ~2.2 s (§5.2: shutdown < 3 s; measured
  stop of a server with a terminal: 1.6 s on Windows). From the start of a kill the session takes no
  input. Clients are closed with code 1000.
  * POSIX: collect session, process group and descendants **before** the hangup (the parent chain is gone
    afterwards), SIGHUP + SIGCONT, SIGKILL to whatever is left after 800 ms.
  * Windows, before the pseudo console closes: (1) list the processes attached to it (node-pty's
    console-list helper, at most 1 s; it attaches through the shell's pid, so the shell must still live);
    (2) `taskkill /T /F` of the shell's tree (at most 1 s; the parent chain is intact, MSYS forks included);
    (3) end what is left of the list (TerminateProcess); then node-pty's kill closes the console. The kill
    is done once the shell's process is gone (node-pty reports the exit ~1 s later), else `taskkill /T /F`
    again after 1.2 s. Measured: tree-first finds an empty list and lets a Git Bash background job escape;
    node-pty's own kill lists and closes at once, so its list often came back empty and a bash killed
    mid-fork left its fork child holding the console (3 of 5 runs; 0 of 4 with this order). node-pty forks
    its helper with an empty execArgv (`withoutExecArgv`: the server's tsx / preload flags made it slow
    enough to hold the exit for 2 s).
  * Windows, afterwards — the **orphan sweep** (`killTree.ts` `sweepSuspendedOrphans`, one PowerShell
    pass, in the background after `DELETE` — coalesced —, awaited by shutdown until 2.8 s after it began):
    pass 1 ends the live children of the killed shells and of every process listed in (1), matched exactly
    by parent pid (a program with a console of its own survives the console close; Git's launcher killed
    while it started the real bash left that bash blocked forever); pass 2 ends processes of the killed
    Git Bash's **own installation** started in the kill window (from 3 s before), whose parent is gone and
    whose every thread is Suspended — MSYS starts a program suspended and resumes it after its setup, so a
    Git Bash ended in that gap (its prompt runs `git` on every prompt: ~1 close in 12–30, measured) left it
    suspended forever, holding a headless conhost — only while more of this server's pseudo consoles exist
    than sessions run. Unscoped, pass 2 once ended another program's orphan; other shells get pass 1 only.
  * **A server killed hard** (SIGKILL, a crash): POSIX — the kernel only hangs the PTY up, so jobs ignoring
    SIGHUP (`nohup`, `trap '' HUP`) outlived the server; a detached **reaper** helper per server
    (`terminal/reaper.ts`, started with the first session, handed each shell's pid) ends the registered
    trees when its stdin pipe closes, however the server died (SIGHUP, SIGKILL after 800 ms); a graceful
    shutdown lets it exit. Windows — the pseudo consoles close with the server process, which ends every
    attached process (measured after `taskkill /F` of the server alone: cmd `start /b`, PowerShell
    `Start-Process -NoNewWindow`, Git Bash background jobs); no orphan sweep runs then. `cli.test.ts`
    proves both. What escapes by design, as from any terminal emulator: SIGHUP-ignoring jobs of a shell that
    already exited normally, and programs that leave the session and the parent chain on purpose
    (double-forking daemons).

### 11.3 Protocol

Types in `src/shared/api.ts`. REST (all behind §11.4's guard; JSON, §5.3):

* `GET /api/terminals` → `{terminals}` (`TerminalListResponse`).
* `POST /api/terminals {shell?, cols, rows}` → `{terminal}` (200). 400 for a size outside 1…1000, a
  non-string or unknown shell; 409 beyond the cap; 503 unavailable / shutting down.
* `DELETE /api/terminals/<id>` → `{deleted: id}` once the tree is dead; 404 unknown.
* `GET /api/agents/available[?refresh=1]` → `{agents: AgentCliInfo[]}` (`Cache-Control: no-store`);
  `refresh` (`1`, `true` or empty) bypasses the ~10 s cache (§11.6).
* `POST /api/agents/launch {agent, cols, rows}` → `{terminal}` — *(OpenCode)* `{terminal, firstPrompt: false}` when the
  typed line carries no first prompt (OpenCode without a model at launch time, §11.6; the UI then shows the prompt
  to type) — (200; `cols` and `rows` 1…1000 like a session, else
  400); 409 “Claude Code (`claude`) was not found on the PATH of the halugraph server” / “Codex 0.1.… at
  <path> is outdated” / *(OpenCode)* “OpenCode 0.0.55 at <path> is outdated” / “OpenCode at <path> cannot be used”
  (a broken install: no version) with the install / update command as hint (re-checked without the cache first); then the session's own errors (409 cap, 503 unavailable). A
  body whose `agent` is not an `AgentCli` → 400 (`"agent" must be one of claude, codex, opencode`; the hint
  names all three).
* `ServerState.terminals` (oldest first, exited ones until deleted) is in `GET /api/state` and every
  `{type:'state'}`; every change (opened, exited, title, size, closed) schedules a state broadcast.
  `ProjectInfo.terminal` = `{available, backend?, reason?}`.

WebSocket `/ws/terminal/<id>?token=<t>` (main TCP listener only): binary frames both ways are raw PTY
bytes (UTF-8); text frames are JSON `TerminalControlMessage`s — client → server `{type:'resize', cols,
rows}`; server → client `{type:'replay', phase:'start'|'end'}`, `{type:'exit', code, signal}`,
`{type:'title', title}` (titles also arrive through the state). Incoming frames are limited to **1 MiB**
(the UI splits input at 256 KiB). Clients are pinged every **30 s**; one that missed the previous ping is
dropped (not while paused for input back-pressure). No per-message deflate. `DELETE` closes the
session's sockets with 1000.

### 11.4 Security

A terminal is arbitrary code execution as the user, by design, so it is guarded several times:

* **On / off, decided at startup** (`terminal/config.ts` `prepareTerminals`): off with `--no-terminal` /
  `HALUGRAPH_NO_TERMINAL=1` (no backend is even loaded; no stderr line). With a non-loopback `--host`
  (`0.0.0.0`, a LAN address or name) off unless `--allow-remote-terminal` — then on, with a startup
  WARNING (§5.1). A host **name** counts as loopback only when it says so (`localhost`, `*.localhost`)
  **and** every address it resolves to is loopback; a failed lookup counts as remote (fails closed). IP
  literals are never looked up.
* **Transport**: only the main TCP listener. On the agent's unix socket / named pipe the routes answer
  404 as if absent (`isTcpRequest` fails closed) and the terminal WebSocket is not attached there; the
  preview listener (§5.3) has no API and no terminal WebSocket.
* **Host / Origin**: the global guard of §5.3 (Host, Origin, Fetch Metadata, JSON bodies) for REST;
  `checkUpgrade` for the WebSocket. A preview page (another port) fails it.
* **Token**: 32 random bytes (base64url) per server start, embedded as
  `<meta name="halugraph-terminal-token" content="…">` into **every UI page the server serves over TCP**:
  `/`, `/index.html`, the SPA fallback for app routes, and the "UI not built" page (so the Vite dev server
  can copy it, §11.5) — always with `Cache-Control: no-cache, no-store`. Never in a page fetched through the
  agent socket / pipe, never on the preview origin. REST sends it as the header
  `x-halugraph-terminal-token`, the WebSocket as exactly one `?token=` query parameter; compared in
  constant time (SHA-256 of both, `timingSafeEqual`); never logged.
* **Order of the checks.** REST `/api/terminals*`: not TCP → 404; token missing / wrong → 403;
  terminals unavailable → 503 with the reason as hint. **`/api/agents/*`**: TCP + token only — **not** the
  availability check, so listing the CLIs works while terminals are off (a launch then gets 503 from the
  session itself). WebSocket upgrade: server closing → 503; Host / Origin → 403; not exactly one matching
  token → 403; unavailable → 503; unknown session → 404.
* **Limits**: client frames ≤ 1 MiB, heartbeat 30 s, input back-pressure above 1 MiB pending, replay
  ≤ 1 MiB, ≤ 8 running + 16 exited sessions.
* **What the token does not do.** It stops other **web pages**, which cannot read the UI's HTML (CORP
  `same-origin`, no CORS). It does not stop **local processes**: anything on this machine that can reach the
  TCP port — another user's processes on a shared machine included — can `GET /` and read it (the whole
  API is reachable to them anyway). An out-of-band secret or a peer-uid check (which would break the
  Windows-browser-to-WSL setup) is an open product decision.

### 11.5 PTY backend & packaging

* **Backend** (`terminal/backend.ts` `loadPtyBackend`, loaded lazily with `createRequire(import.meta.url)`,
  so a missing or broken native module never stops the server): `@lydell/node-pty` **1.2.0-beta.15**
  (exact; an optionalDependency) → `node-pty` (when the user installed it) → a stdlib python `pty` helper
  (`pyhelper.ts`; Linux / macOS, when `python3` can import `pty` and the modules it needs) →
  unavailable, with the reason of every attempt in `ProjectInfo.terminal.reason` (the UI then shows the
  manual instructions; the CLI prints it, §5.1). `@lydell/node-pty` is Microsoft's node-pty 1.2 binaries
  split into per-platform packages: no compiler, no install scripts, Node-ABI independent; ConPTY on
  Windows. Rejected: `node-pty` 1.1.0 (no Linux prebuilds → needs a compiler), the homebridge fork
  (per-ABI binaries downloaded at install time). The python helper relays a pty over pipes with a JSON
  control channel (non-blocking pty input, so a 1 MB paste cannot deadlock; SIGPIPE / SIGXFSZ reset in
  the child; the shell is hung up if the server dies).
* **Bundle.** The esbuild server bundle keeps `@lydell/node-pty` and `node-pty` external;
  `scripts/build.mjs` copies the main package and all six `@lydell/node-pty-<os>-<cpu>` packages (darwin /
  linux / win32 × x64 / arm64, ~3.6 MB) into `dist/server/node_modules/`, where `createRequire` from
  `dist/server/cli.mjs` finds them first — wip builds carry terminals for every OS without `npm install`
  (verified on Linux and Windows; macOS is untested, §11.8)
  (a Linux-built bundle opens a ConPTY on real Windows from a folder with no other `node_modules`).
  Packages for other platforms come from `npm pack --prefer-offline --ignore-scripts` (safe: exact version)
  into a cache (`node_modules/.cache/halugraph-node-pty`, or `$HALUGRAPH_PTY_CACHE`), each tarball checked
  against the lockfile's sha512 and cached atomically, extracted by a small tar reader that refuses unsafe
  paths and keeps file modes (macOS's `spawn-helper` stays executable); `*.pdb` debug symbols are dropped.
  Offline, the first failed download ends downloading for that build (cached tarballs are still used); a
  package that cannot be had is a warning and the build succeeds, but `make-wip.mjs` refuses such a build
  (`ptyShipProblems`: a missing package, a `*.pdb`, on POSIX a non-executable `spawn-helper`).
  `build.mjs --no-pty` skips the step. Building twice gives byte- and mode-identical output.
* **Dev mode** (`npm run dev`): Vite serves its own `index.html`, which has no token. A serve-only Vite plugin
  (`scripts/viteTerminalToken.mjs`, wired in `vite.config.ts`) copies the backend's token tag into Vite's
  page: it asks `GET /api/project` for the backend's `pid` on every page load and re-fetches the backend's
  page only when the pid changed; it copies only a well-formed token (base64url, 16–512 characters, exactly
  one tag), never markup; a backend that is down leaves the page alone and logs one warning per failure
  streak; a production build never carries a token (`apply: 'serve'`). `scripts.test.ts` creates a
  terminal through Vite's proxy (REST and WebSocket) on Linux and Windows.
* **Never start a PTY from a `node -e` script.** On Windows node-pty reads ConPTY output in a worker
  thread, and workers inherit the process's `execArgv` — `-e <code>` and `--import` preloads included. A
  `node -e` script that opens a terminal breaks it; `e2e/parent-watch.mjs` (an `--import` preload of every
  test server) therefore acts on the main thread only (`isMainThread`) — before that guard every terminal
  of a test server stayed blank on Windows. Tests start servers from script files.

### 11.6 Agent launcher

**Detection** (`terminal/agents.ts`; `GET /api/agents/available`): for `claude`, `codex` and *(OpenCode)*
`opencode`, a PATH lookup like the shell's on the **server's** PATH — POSIX: the first executable regular file
over the absolute PATH entries; Windows: `where`-like, each PATH entry (split at `;` outside double quotes,
quotes dropped, `%VAR%` expanded) tried with each PATHEXT extension in order (default `.COM;.EXE;.BAT;.CMD`),
case-insensitive, reported with the file's real spelling; an extensionless file never counts on Windows (the
native installs are `claude.exe` / `codex.exe` / `opencode.exe`; npm installs `codex.cmd` / `opencode.cmd`
plus an sh shim and a `.ps1`). Then `<cli> --version` (5 s timeout, stdin closed, output capped at 64 KB; a
`.cmd` / `.bat` through `cmd.exe /d /s /c`; on timeout the whole tree is killed — POSIX the probe's process
group, Windows `taskkill /T /F`; the probe never waits for pipes a grandchild holds). Parsing: Claude Code
only in the shapes `X.Y.Z (Claude Code)`, `Claude Code X.Y.Z` or a line that is only a version (never a number
inside an error message); Codex `codex-cli X.Y.Z` is the current Rust CLI, a bare `0.1.…` is the obsolete 2025
TypeScript CLI (reads `codex.md`, not AGENTS.md; no sandbox) → `outdated: true` with the hint
`npm i -g @openai/codex@latest`. A missing CLI gets an install hint (Claude Code:
`npm install -g @anthropic-ai/claude-code` and the setup URL; Codex: `npm i -g @openai/codex@latest`;
*(OpenCode)* OpenCode: `npm i -g opencode-ai@latest` and https://opencode.ai/docs/, saying that npm must run
its install script — not pnpm, not `--ignore-scripts`), each ending with "restart halugraph from a new
terminal, so it sees the new PATH"; a version that cannot be read gets a hint saying why ("It may still
work"). Results are cached ~10 s and concurrent callers share one probe; `?refresh=1` looks again.
`HALUGRAPH_AGENT_PATH` replaces PATH **for the lookup only** (tests: makes a CLI "missing" although a real one
is installed; the shells keep the real PATH). Verified against the real CLIs: Claude Code 2.1.285 (Linux) and
2.1.76 (`claude.exe`, Windows), codex-cli 0.159.2 current, `/usr/bin/codex 0.1.2504251709` outdated;
*(OpenCode)* `opencode` 1.18.34 (Linux, npm; Windows, npm's `opencode.cmd`) current, and a Windows npm install
without its install script (`--ignore-scripts`) refused with the reinstall hint.

*(M7, zip)* **Imported agent files** (hosted mode only). A hosted project server (§13.1) adds `agentFiles:
{changed, count, source, unknown?}` to `GET /api/agents/available` while the project holds an **agent-files record**:
it was imported — from a `.zip` or from GitHub — with agent files that differ from halugraph's own (§13.15 *Agent
files*). It reads the record with the detection (at most once per ~10 s, again on `?refresh=1`) through the function
the supervisor's project-server entry hands it (`HostedStartOptions.agentFiles`); a record that exists but cannot be
read gives `{changed: [], count: 0, unknown: true}`. `POST /api/agents/agent-files/dismiss {}` — behind the same
guard as the launcher's other routes — removes the record (`HostedStartOptions.dismissAgentFiles`) → `{ok: true}`. A
local server has neither function: it never sends the field and answers the dismiss route 404.

*(OpenCode)* OpenCode prints a bare version (`1.18.34`): a line that is only `v?X.Y.Z…` (never a number inside
other text). Major `0` → `outdated: true` — `0.0.x` is the archived Go program that also installs `opencode`
(continued as Crush; it reads `.opencode.json`, not this project's files), `0.x` a pre-1.0 OpenCode — with the
hint `OPENCODE_OUTDATED_HINT`. **A broken install** — npm's package without its install script (pnpm,
`--ignore-scripts`) leaves a placeholder `opencode.exe` that is a shell script — is `outdated: true` with
`OPENCODE_REINSTALL_HINT` when the probe shows any of: the placeholder's text (*postinstall script was not
run*; Linux, where the system runs it through `/bin/sh`), a spawn error `ENOEXEC` (likely macOS), or on
Windows — measured on real Windows: through npm's `opencode.cmd` cmd.exe prints *This version of
…\opencode.exe is not compatible with the version of Windows you're running* and exits 1 (an English Windows;
another language prints its own text, which falls back to the "printed no version — it may still work" hint),
and Node spawning the placeholder `opencode.exe` directly fails with the spawn error `UNKNOWN` — also exit /
error 193, *not a valid Win32 application*, *cannot execute the specified program* and `EFTYPE` (libuv's name
for 193 in versions that map it; not observed). The same texts came from a real `npm i -g --ignore-scripts
opencode-ai@1.18.34` (Windows PowerShell through `opencode.cmd` prints cmd.exe's text; Git Bash through npm's sh
shim runs the placeholder as a script and prints its text — neither is the probe's way). `OPENCODE_CHECKED_VERSIONS` lists the versions the opt-in suite (§6.5) passed with
(1.18.34 now); a version below its oldest entry is current but gets the hint `opencodeOlderHint(v)` — OpenCode
ignores settings it does not know, so an old one may silently lack halugraph's tools or permissions; the
version alone never blocks. A newer version than any checked one gets no hint (the recurring opt-in run, §6.5,
watches). *(review)* **A preview build** — OpenCode versions them `0.0.0-<channel>-<YYYYMMDDHHMM>`
(`packages/script/src/index.ts`: the npm dist-tags `beta`, `next` and `dev`, e.g. `0.0.0-beta-202608110357`, and any
build from source, whose channel is its git branch) — is not `0.x`: a line `v?0.0.0-<channel>-<12 digits>` whose
channel starts with a letter (so never a Go pseudo-version, `v0.0.0-<14 digits>-<commit>`) is current, with the
hint `opencodePreviewHint(v)` instead of the older one (halugraph was checked with releases); plain `0.0.0`,
`0.0.0-beta.1` or a `0.1.0-…` stay outdated.

*(OpenCode)* **A project without `opencode.json`.** The detector knows the project root (`projectRoot`): while
neither `opencode.json` nor `opencode.jsonc` is a regular file there, a found, current OpenCode gets
`OPENCODE_NO_CONFIG_HINT` (re-checked with the detection, ~10 s). The file's content is not checked. Start
stays possible.

*(OpenCode)* **A model set up?** (`opencodeModelSetUp(env, readText, platform, projectRoot)`, pure, both modes)
— true when any of these holds: `OPENCODE_AUTH_CONTENT` is non-empty; OpenCode's `auth.json` (`opencodeAuthFile`)
is a regular file with an entry (non-empty, and not an empty `{}` — what logging out of the last provider
leaves); the text of `OPENCODE_CONFIG_CONTENT`, of the file `OPENCODE_CONFIG` (a relative path is resolved
against the project root, OpenCode's working folder), of the user's global OpenCode config
(`<config>/opencode/{config.json,opencode.json,opencode.jsonc}`, `<config>` = `$XDG_CONFIG_HOME`, else
`~/.config`) or of the project's `opencode.json` / `opencode.jsonc` has a `"model"` or `"provider"` key
(`/"(?:model|provider)"\s*:/`); or a provider's API key variable has a value in the server's environment (any
letter case on Windows, where a variable's name has none; exactly elsewhere) — *(review)* only the variables of
`OPENCODE_PROVIDER_KEY_VARS` (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`,
`GOOGLE_GENERATIVE_AI_API_KEY`, `GROQ_API_KEY`, `XAI_API_KEY`, `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`,
`TOGETHER_API_KEY`, `FIREWORKS_API_KEY`, `CEREBRAS_API_KEY`, `DEEPINFRA_API_KEY`: providers of the catalogue
OpenCode 1.18.34 loads, which it loads before OpenCode Zen, so its default model is theirs), never any other
`*_API_KEY`: another tool's key (`TAVILY_API_KEY`, `LANGSMITH_API_KEY`, …) is no provider, and OpenCode would then
pick Zen's free model. A provider key not listed (and OpenCode Zen's own `OPENCODE_API_KEY`) only means the artist
types the prompt once. Without one, a
found, current OpenCode gets `firstPrompt: false` and the hint `OPENCODE_NO_MODEL_HINT` (local) /
`OPENCODE_SIGN_IN_HINT` (hosted); the check runs again at launch time, and an answer that changed since the
detection clears its cache (the next `available` shows it). A found, current OpenCode's hints are joined in
this order: no `opencode.json` → the version (older than checked, a preview build, or unreadable) → no model / sign in. It
cannot see a key set only in the user's shell profile: then the artist types the prompt once — nothing is
lost. A configured model can still be OpenCode Zen's when the user picked it; the model note says so.

**Launch** (`POST /api/agents/launch`): refused with 409 for a missing / outdated CLI; otherwise a session
`{kind:'agent', agent, title:'Claude Code' | 'Codex' | 'OpenCode'}` in the **default shell** whose `initialCommand`
(§11.2) is computed for the shell the session really runs:

* the prompt in double quotes when it is literal inside them in that shell, else the shell's own quoting
  (`shared/shellCommands.ts`) — for the standard prompt exactly
  `claude "Read AGENTS.md and strictly follow it."` / `codex "Read AGENTS.md and strictly follow it."` /
  *(OpenCode)* `opencode --prompt "Read AGENTS.md and strictly follow it."` — or, while no model is set up,
  just `opencode` (the artist sets one up with `/connect` and types the prompt; the launcher shows it with a
  copy button). OpenCode takes a bare argument as **the folder to open** (`opencode "Read …"` prints *Error:
  Failed to change directory to …/Read AGENTS.md and strictly follow it.* and exits 0 — measured);
  `--prompt <text>` fills its input and submits it once its model is ready. The prompt flag is always the last
  word before the prompt (`PROMPT_ARGS`; any other flags of a line go before it);
* Windows program word: PowerShell with an npm `.cmd` install types `codex.cmd` (the `.ps1` shim next to it
  fails under the default execution policy); Git Bash with a `.cmd` types the plain name when npm's sh shim
  is next to it, else `cmd //c codex.cmd` (bash does not use PATHEXT, and bash starting a `.cmd` from a
  folder with a space fails — cmd.exe strips the quotes; measured);
* the typed line is checked through real sh, bash, zsh, cmd, PowerShell and Git Bash (with and without the
  sh shim), with the CLI in `npm global ✨ 100% & (x86) $HOME` and the project in `my project ✨ $x %y%`
  (*(OpenCode)* for OpenCode: exactly two arguments, `--prompt` and the prompt, or none).

The command uses the bare CLI name, so a login shell whose profile changes PATH could start another copy
than the one detected (known gap).

*(M7)* **Hosted mode** (a project server in a cloud workspace, §13.1, §13.4): with `codex_sandbox: none` (the
default) the Codex line is `codex --sandbox danger-full-access "Read AGENTS.md and strictly follow it."` (the
flag words go before the prompt and follow the same per-shell rules; `native` keeps the plain line; Claude
Code's line never changes). While Codex has no login — `$CODEX_HOME/auth.json`, else `~/.codex/auth.json`
(`%USERPROFILE%` on Windows), is missing — a found, current Codex gets the hint "Sign in to Codex first: run
`codex login --device-auth` in a terminal tab …" (`AgentCliInfo.hint`; re-checked with the detection, ~10 s).
*(OpenCode)* OpenCode's line is the same as locally — it has no sandbox of its own, and asks per its
permission rules; the container is the sandbox. While no model is set up (above), a found, current OpenCode
gets `OPENCODE_SIGN_IN_HINT` (device code for GitHub Copilot and ChatGPT, with ChatGPT's device-code setting
turned on first as for Codex — OpenCode's "ChatGPT Pro/Plus (headless)" uses the Codex sign-in; API keys for
the rest). Local mode has neither the sandbox flag nor the sign-in hints (OpenCode gets the no-model hint
there instead; the no-`opencode.json` hint applies in both modes).

**Launcher UI** (`src/ui/launcher/`, `<AgentLauncher dense? />`): the choice **Claude Code**, **Codex**,
*(OpenCode)* **OpenCode** or **Manual instructions** (the connect card of §7.5, `AgentConnectCard embedded`,
plus "Using Codex? Run `codex` instead" and "Using OpenCode? Run `opencode` instead"). Placements: the Agent
panel's info column (while no agent is connected, during a launch, and on *How to connect*); Welcome's Agent
section; the **Preview** empty state (the launcher first while no agent is connected; *Compile* becomes the
secondary button); the status bar (**Start agent** menu: a ready CLI starts — or, when its agent terminal
already runs, shows that tab —, a missing / outdated one opens the Agent panel on it, *Manual instructions…*;
during a launch *Starting Claude Code…* (*Starting Codex…*, *Starting OpenCode…*) or *… did not
start*; with terminals off **Connect agent**); tutorial step 10 (the spotlighted Agent panel shows the
launcher; **Do it for me** = `quickStartAgent({explain: true})`, which says in a notification why it
cannot start: not installed, needs an update, manual chosen, terminals off).

* Each CLI shows *Checking…*, *Ready · 2.1.285*, *Not installed*, *Needs an update · 0.1.…* or *Unknown —
  could not check* (Start stays possible: the server re-checks). One availability request at a time,
  reused for 10 s, re-checked when the window gets the focus back and with **Check again** (which sends
  `?refresh=1`), given up after 15 s; never asked while terminals are unavailable (503).
* Missing / outdated: the npm command to copy (`installCommand`; *(OpenCode)* `npm i -g opencode-ai@latest`
  for both), **Open a terminal** (a plain shell tab to paste it into), Check again, and the tip to quit
  halugraph and start it again from a new terminal window. The outdated sentence is per agent (Codex: “This is
  the old 2025 Codex (version): it cannot follow AGENTS.md. Update it in a terminal:”; *(OpenCode)* OpenCode:
  “This `opencode` (version) is an old or different program, or its installation did not finish: halugraph
  cannot use it. Install OpenCode again in a terminal:”).
* The choice is remembered per project root, per browser (localStorage `halugraph.launcher.v1`, at most
  50 projects), shared by every placement. Before any choice: the first ready of Claude Code, Codex, OpenCode
  (in that order), else Claude Code. *(OpenCode)* A CLI the server's list does not contain (an older server,
  which knows only `claude` and `codex`) is not offered once the list has loaded; a remembered choice of it
  falls back like a missing one. Terminals unavailable → only the manual card, with the server's reason.
* **Start** calls `launchAgentTerminal(cli)` and keeps its explicit result. Phases: `opening` → `starting`
  (its tab runs; after **25 s** without a hello: "it may be asking you something, or it may have stopped
  — look at its terminal tab" + Try again) → `connected` (the agent's `hello`, §6.4 — *(M6)* also its MCP
  `hello` / first `wait_for_event`, §6.5; forgotten 4 s later).
  `exited` = its terminal ended first (exit code, Open its terminal, Try again); `failed` says why at once:
  `error` (the server refused — e.g. the cap — the CLIs are re-checked with `?refresh=1` and the install /
  update help shows in the failed card), `busy` (another terminal is still opening), `gone` (its tab closed
  at once), `timeout` (no answer in 20 s). An answer that arrives after Hide or a newer launch is ignored.
  A launch while an agent was already connected cannot see a new hello and ends at `started`. *(OpenCode)*
  With `firstPrompt: false` (no model set up) the `starting` progress reads `OPENCODE_TYPE_PROMPT` (“OpenCode
  started without the first prompt. Set up a model in it (type /connect), then type:”) with the prompt and a
  copy button, and the 25 s hint repeats it.
* **Already connected**: a warning (a second agent would compete for the same work) and *Start another …*.
  A running agent terminal without a connected agent (e.g. after a reload) is offered with **Open its
  terminal**; the one-click paths (status bar, Do it for me) show that tab instead of starting a second
  agent. The Agent panel's presence card and Welcome's connected box have **Open its terminal** (only for a
  *running* agent terminal).
* **Trust questions** (answered once, in the terminal tab; the notes under Start, in the progress and in
  tutorial step 10 say so and that it is safe — it is the artist's own project): Claude Code asks
  *Accessing workspace … Quick safety check* — choose **Yes, I trust this folder** *with the arrow keys*
  (which answer comes first depends on the version, seen in a halugraph terminal: Claude Code 2.1.285 on
  Linux lists *No, exit* first and selected — Enter alone quits —, 2.1.76 on Windows lists *1. Yes, I trust
  this folder* first and selected; so the notes always say to select Yes with the arrow keys); Codex asks *Trust this folder?* — **1. Trust and continue** (this loads `.codex/`). An agent CLI
  that exits while its login shell stays (*No, exit*) is invisible to the UI; the 25 s hint covers it.
  *(OpenCode)* OpenCode asks nothing: it loads `opencode.json` and starts its MCP server at once. Its note
  (same slot: under Start, in the progress and in tutorial step 10) is about the **model** instead:
  `OPENCODE_MODEL_NOTE`. The 25 s hint covers an OpenCode that waits for its first model choice. The look:
  icon `HubOutlined` (generic, no logos), accent `#5b8def`.

  *(M7, zip)* **Imported agent files (hosted pages only).** On a hosted page (`useHostedPage()`), while `agentFiles`
  is present, the notes under Start, in the progress and in tutorial step 10 do **not** say "It is your project, so
  choose …". They say (`<from>` is "from a .zip" or "from GitHub"; `<paths>` up to 5 paths, each escaped with
  `escapeSitePath` and set as one inline code span, then ", and N more"):
  * Claude Code: "This project was imported <from> with agent files that differ from halugraph's own: <paths>. They
    decide what your agent may run without asking. Choose **Yes, I trust this folder** only if you trust them — for
    example, because you changed them yourself."
  * Codex: the same with "Choose **1. Trust and continue** only if you trust them …".
  * OpenCode: "This project was imported <from> with agent files that differ from halugraph's own: <paths>. OpenCode
    loads them as it starts, without asking, and they decide what it may run. Start it only if you trust them — for
    example, because you changed them yourself." The model note (`OPENCODE_MODEL_NOTE`) follows.
  * With `unknown`, the first sentence is "halugraph could not read which of this project's agent files differ from
    its own."; the rest is the same.
  * Tutorial step 10 (hosted) ends its trust sentence with "— this project was imported with agent files that differ
    from halugraph's own: read the Agent panel's note before you choose yes" instead of "it is your project, so
    choose yes".

  Under the note (`launcher-agent-files`), **Hide this note** (`agent-files-dismiss`) sends the dismiss
  (`api.agentFilesDismiss()`, with the terminal token like the launcher's other calls) and looks again
  (`?refresh=1`); tutorial step 10 follows the note's data as it arrives. The note informs and guards nothing:
  **Start**, the status bar's **Start agent**, tutorial step 10's **Do it for me**, **Try again** and the restart of
  an ended agent tab work as without it — matching agent files would not make a project safe either (§13.15 *What it
  cannot judge*). Locally, and on a hosted page without the field, every text is exactly as above.

### 11.7 Codex compatibility

Verified with `@openai/codex` 0.159.2 against a mock model (no account) and a real halugraph server, on
Linux; Codex was not installed on the Windows test machine in M5 (*(M6)*: 0.159.3 is, and ran there).

* AGENTS.md is read natively (the first 32 KiB; the seeded AGENTS.md is 18654 bytes — *(M6)* 18941 with §13
  MCP tools, *(OpenCode)* 19569 with OpenCode's names —, kept under 19700 by a test). Its §12 *Codex*:
  `hello --name Codex`; `wait --timeout 280` (also on `ask` / `dialog`, and `ping --wait 280`); when a command
  comes back as "Process running with session ID N", keep polling **that** session until it exits — never
  start a second `wait`; exit 2 "cannot reach halugraph from inside the Codex sandbox" means the folder is not
  trusted yet. AGENTS.md §1 / §2, compile.md Step 13, the client reference's `--name` row and `hello --help`
  point Codex there. Codex returns from a command after ~10 s and then polls its session (each poll ≤ 300 s);
  nothing is killed. The server's own instructions are agent-aware too (§6.2).
* **Sandbox.** Codex's default `workspace-write` sandbox blocks 127.0.0.1 **and** unix sockets (loopback
  cannot be allowed alone). The template ships `.codex/rules/halugraph.rules` (`prefix_rule(…,
  decision="allow")` for `tools/cmd/halugraph-client` and `./…`, `python3` / `python` + either spelling,
  and the `.cmd` / backslash forms, each with inline match / not_match examples — `codex execpolicy check`
  accepts them and enforces the examples, `templates/codex.test.ts` with `HALUGRAPH_TEST_CODEX`), so Codex
  runs exactly the client outside the sandbox without asking, and `.codex/config.toml`
  (`sandbox_mode = "workspace-write"`, `approval_policy = "on-request"`, `network_access = false`; its
  comments explain the trust question and the fallback). `_codex/` maps to `.codex/` (§2.1). Both load only
  after the user trusts the folder in Codex's first-run question. Measured: trusted → `sandbox:
  workspace-write`, `hello` / `notify` succeed, the Agent panel shows Codex connected; trusted without the
  rules file → the client is blocked; untrusted → `sandbox: read-only`. Without trust, the documented
  fallback is `codex -s workspace-write -c sandbox_workspace_write.network_access=true "…"` (opens the
  network to every command — never the default).
* **The client inside the sandbox** (`CODEX_SANDBOX_NETWORK_DISABLED=1`, which Codex sets): every
  "halugraph not running" conclusion becomes exit **2** `cannot reach halugraph from inside the Codex
  sandbox (<reason>)` with a trust-the-folder hint, and `ping --wait` stops at once (it used to say
  "halugraph process N is gone", exit 3, and the agent then waited 9 minutes in `ping --wait`). Outside the
  sandbox the exit codes are unchanged (§6.1).
* Security trade-off (open): the allow rule trusts a file the sandboxed agent could edit
  (`tools/cmd/halugraph-client`); AGENTS.md forbids editing it, nothing technical prevents it.
* *(M6)* `.codex/config.toml` has `[mcp_servers.halugraph]` (§6.5) with `tool_timeout_sec = 600` — Codex
  0.159's default is **300 s**, not the 60 s this section assumed in M5 — and the relay learns that limit
  through the env table, so a `wait_for_event` ends at 540 s, inside it. The MCP research ran Codex 0.159.3
  on Linux and on Windows (against a mock model).
* Claude Code: `claude "<prompt>"` starts an interactive session with the prompt as the first message; an
  untrusted folder shows its trust question first (above).

### 11.8 Measured platform facts

* Windows (ConPTY): cmd, Windows PowerShell and Git Bash pass the same session tests as sh / bash (echo,
  environment, a working folder with a space and unicode, resize, 20 000 lines, exit codes, titles, replay,
  kill of the tree incl. a background `ping`, the cap, the shutdown budget).
* Under ConPTY a **typed** character outside the BMP (emoji) reaches the console as two UTF-16 halves: Git
  Bash (MSYS) always turns it into U+FFFD, and Windows PowerShell's line editor does so intermittently (seen
  under load). Output of emoji is fine everywhere; cmd and POSIX shells take typed emoji.
* ConPTY pushes back on input: pasted input reaches a program at ~6–7 KB/s (256 KiB in ~35 s into Git
  Bash, whatever the client's framing; nothing is lost). On Linux 2 MiB goes through in seconds.
* Git Bash under ConPTY sometimes loses the first key typed after a resize (also when a second browser tab
  with another size attaches), and sometimes a Ctrl+C while an MSYS program waits on console input (2 of 8
  with the inbox ConPTY, 1 of 8 with node-pty's bundled `conpty.dll`; never while a program runs or for a
  native program) — press it again. A Ctrl+C / Ctrl+Z arrives asynchronously and flushes input typed before
  the new prompt.
* node-pty's Windows input pipe had no `error` listener: deleting a session while a paste was still queued
  ended the server with `write EOF` (fixed: a listener).
* Windows fires `contextmenu` on the release of the right button (Linux on the press): Esc during a
  right-drag from a port, then the release, opened the canvas menu (fixed, §7.3 bulk rewire).
* The python helper: SIGPIPE must be reset in the child (else `yes | head` prints "Broken pipe"); its pty
  input must be non-blocking.
* Not verified: macOS (the PTY packages ship with `spawn-helper` executable, the python helper's `ps`
  listing is untested), Chrome / Edge real-key capture on Windows and macOS, a real Claude Code, Codex or
  OpenCode session with a real model (needs an account), Codex on Windows, *(OpenCode)* OpenCode's TUI in a
  halugraph terminal on Windows (its launch line, detection, shell and opt-in fake-model run are measured there,
  §11.10), OpenCode on macOS, and OpenCode's TUI in xterm.js beyond the opt-in screenshots (Linux).

### 11.9 Tests

* Real PTYs on both OSes (`src/server/terminal/*.test.ts`, `testTerminal.ts`): every backend (node-pty;
  the python helper on Linux) and every shell (sh, bash on Linux; cmd, PowerShell, Git Bash on Windows) —
  echo, environment, working folder, emoji, resize, large output, exit codes, titles, replay, several
  clients, the typed command, flow control, input floods, kill of the tree including a background child
  that ignores SIGHUP (checked with `ps` / `Win32_Process`), the orphan sweep (a deterministic suspended
  orphan; every filter has a safety test), the reaper, the cap and the shutdown budget. A bundle built
  outside the repo opens a PTY (`backend.test.ts`). REST, WebSocket and security through a real
  `startServer` (agent socket, preview origin, foreign origin, missing / wrong / repeated token,
  non-loopback host, `--no-terminal`); `cli.test.ts` stops a real CLI with a live terminal by signal and
  kills one hard (no orphans).
* Agents: PATH lookup and version tables, the typed launch line through real shells, a real server + PTY +
  login shell with fake CLIs in a folder with spaces and unicode; `templates/codex.test.ts` ties the
  template's Codex names to `agentFamily` and runs `codex execpolicy check` when a current Codex is given
  (`HALUGRAPH_TEST_CODEX`, else a named skip). *(OpenCode)* Also: `opencode` in the PATH lookup (npm `.cmd` +
  sh shim + `.ps1`, `.exe`), the version table (`1.18.34`, `v1.18.34`, ANSI, a warning line first, `0.0.55`
  and `0.9.1` outdated, the preview builds `0.0.0-beta-…` / `-next-…` / `-dev-…` current with their hint and
  launched (a Go pseudo-version, `0.0.0` and `0.0.0-beta.1` still outdated), the broken install by text, by
  `ENOEXEC` and by the Windows texts / error 193, a version below the oldest checked one, a seeded random-input
  test over the three agents), the typed line
  `opencode --prompt "…"` and `opencode` through every real shell (exactly two arguments, or none),
  `opencodeModelSetUp` (each signal alone, none, a relative `XDG_*` ignored, Windows `USERPROFILE`;
  `disabled_providers` alone is not a model; each of `OPENCODE_PROVIDER_KEY_VARS` alone counts, another tool's
  `TAVILY_API_KEY` / `LANGSMITH_API_KEY` / … does not; an `auth.json` of `{}`; a relative `OPENCODE_CONFIG`), `firstPrompt`
  and the hint order (no-config → the version (older, preview, or unreadable) → no-model / sign-in; never for a missing /
  outdated OpenCode), the launch route re-checking at launch time,
  `terminalEnv` on Windows (`OPENCODE_GIT_BASH_PATH` set to the found Git Bash, an existing value kept,
  nothing on Linux / macOS), and a real server + PTY + login shell launching the fake `opencode` (after
  `shellFinds` shows the session's shell finds the fake first; the server's environment has no `*_API_KEY`, no
  `OPENCODE_AUTH_CONTENT`, and the guards below).
* UI (jsdom): xterm and the socket faked (`fakeXterm.ts`: asynchronous parse, answers CPR / DA queries) —
  replay gate, resize debounce (a seeded property test), input framing (a seeded property test), reconnect,
  token refresh, keys, theme, links, the tab manager, layout; the launcher's model, state and every card
  state.
* e2e (real server + real PTY): `terminal.spec.ts` (open, run, `stty size` after a resize, a reload with no
  garbage typed, exit → Restart, close with confirmation, the keys, F5 / Ctrl+S / Ctrl+P reach the shell,
  Find, `--no-terminal`, links, Ctrl+W protection, dark / light), `terminal-real-use.spec.ts` (fast typing, a
  2 MiB paste (300 KiB on Windows), vim / less, mouse reporting, a splitter-drag resize storm, a reload during
  heavy output, two browser tabs, Ctrl+C / D / Z, copy / paste, a server restart with the page open, screen
  reader mode, no leaks after 50 terminals), `launcher.spec.ts` with the **fake agent CLIs**.
* **Fake agents** (`e2e/fake-agents/`: one Node fake + sh and CRLF `.cmd` wrappers):
  `startProject({ fakeAgents: {claude?, codex?, opencode?: version | false} })` (all three installed by
  default, so no e2e ever detects a real one) / `test.use({ fakeAgents })` puts them first on the server's
  PATH and sets `HALUGRAPH_AGENT_PATH`; a launch logs its arguments (`hlg.fakeAgents.launches()`), then runs
  the project's real client (`hello --name "Fake Claude Code"` / “Fake Codex” / “Fake OpenCode”, a `wait` loop
  answering messages). Tested by `client/tests/fake-agents.test.ts` on Linux and Windows. *(OpenCode)* Every
  test server (unit, e2e, cloud harness) runs with `OPENCODE_DISABLE_AUTOUPDATE=1`,
  `OPENCODE_DISABLE_MODELS_FETCH=1` and `OPENCODE_CONFIG_CONTENT` `{"disabled_providers":["opencode"]}`,
  without the developer's `*_API_KEY` and `OPENCODE_AUTH_CONTENT` (`withOpencodeGuards`,
  `src/cloud/testing/opencodeGuards.ts`: every `*_API_KEY` and `OPENCODE_*` variable, any letter case), so a real
  `opencode` reached by mistake can neither talk to OpenCode Zen nor update itself; e2e servers also get the
  four `XDG_*` folders inside their world, absolute (`worldEnv` in `e2e/project.ts` — on Windows OpenCode and the
  model check would otherwise read the developer's `USERPROFILE`), so the launcher sees no model until a test
  writes `opencodeAuthPath(<world>)`. The e2e launcher test checks where the session's shell finds `opencode`
  (`command -v` in a terminal tab) before it clicks Start; it launches plain `opencode` without a model (the
  test types the prompt into the tab) and `opencode --prompt "…"` with an `auth.json`. The fake `opencode` keeps the real argument contract, parsed like
  OpenCode's yargs: `--version`; `--prompt <text>` (other flags before it are accepted); the first leftover
  positional must be an existing folder — else it prints *Error: Failed to change directory to <cwd>/<arg>*,
  exits **0** like the real one and logs `refused: true`, so a launch line that passes the prompt bare fails
  the e2e; with no prompt it waits for a line on its input (the test types the prompt), then says hello.
  `HLG_FAKE_OPENCODE_VERSION` (default `1.18.34`) is printed verbatim (the placeholder text simulates a broken
  install). *(OpenCode)* `e2e/opencode-tui.spec.ts`, opt-in with `HALUGRAPH_TEST_OPENCODE`: the real OpenCode
  started by the launcher in a halugraph terminal against the fake model (the server's environment carries
  `OPENCODE_CONFIG_CONTENT` with the fake provider, `enabled_providers: ["fake"]`,
  `disabled_providers: ["opencode"]`; `HOME` is the test's empty world): it connects via MCP as "OpenCode",
  the TUI renders (screenshots dark and light, attached), Shift-drag selects text (`Ctrl+Shift+C` copies it,
  Shift held: OpenCode asks for every key event, and input clears a selection), and closing the tab leaves no
  `opencode`, relay, `node` or `npm` process. Measured with 1.18.34 on Linux: all of it holds; OpenCode keeps
  the colours it chose at start (it asks the terminal's background once), so a theme switch does not repaint
  its TUI.
* **Leftover guard**: e2e servers are recorded in a ledger (`HALUGRAPH_E2E_LEDGER`: pid, temp world, test
  title); global teardown (`assertNoLeftovers`) finds anything still alive — by command line, on Linux by
  environment (terminal children), on Windows by an orphaned pseudo console of a recorded server — and
  after a 10 s grace ends it and fails the run, naming each process and its test. *(M6)* Processes a test
  starts itself (the fake MCP agent and its relay) are recorded too (`recordProcess`: pid + a piece of the
  command line, so a reused pid is never mistaken for them); the pseudo-console rule applies to servers only.
* Not automated: a real-agent smoke test with a real model (templates/PROCESS.md describes the manual one).

M5 results (fresh runs at the end of the milestone, same machine as §10; the last docs check's runs, the
Windows Playwright run from the steward's pass the same day):

| suite | Linux | Windows |
|---|---|---|
| `npm run typecheck` (repo + templates) | clean | clean |
| vitest (node + ui projects) | 7639 passed, 39 skipped (246 files + 1 skipped) | 7637 passed, 40 skipped (246 files + 1 skipped); an earlier run under load from concurrent Linux suites had 5 time-budget failures in `http.test.ts`, `server.test.ts`, `terminal/sessions.test.ts`, which pass alone |
| python client tests (`npm run test:py`) | 330 run, 15 skipped | 330 run, 20 skipped |
| Playwright (whole suite, 36 spec files) | 230 passed (`--workers=3`, 5.9 min) | 229 passed, 1 skipped (Linux-only sound-server check; `--workers=2`, 17.5 min) |

### 11.10 OpenCode compatibility *(OpenCode — implemented)*

Verified with `opencode-ai` 1.18.34 on Linux (the source at its tag, the real binary against a stub MCP server
and a fake OpenAI-compatible model, its TUI in a PTY, `opencode debug config` / `debug agent` for the permission
rules) and on Windows 11 (the *Windows* bullet below); no real model, no account. OpenCode is
<https://opencode.ai> (repository `anomalyco/opencode`, formerly `sst/opencode`; npm `opencode-ai`; one native
executable per platform, installed by the package's install script). It is not the archived Go `opencode` (`opencode-ai/opencode`, continued as Charm's Crush), whose
`--version` prints `0.0.x` (§11.6: outdated).

* **Manual and config.** OpenCode reads `AGENTS.md` from the start folder up to the git root natively (it falls
  back to `CLAUDE.md` only when there is none, so the seeded pair is read once), and the project's
  `opencode.json` (§6.5) found the same way. It asks no trust question: the project's MCP servers start at once.
  It never reads `.mcp.json`, `.claude/` or `.codex/`. It **ignores config keys it does not know** (§6.5).
* **What it writes.** Into `~/.config/opencode` (a `.gitignore`, and an in-process install of its plugin package),
  `~/.local/share/opencode` (sessions, `auth.json`, undo snapshots of the work tree), `~/.cache/opencode`,
  `~/.local/state/opencode` and its temp folder. Into the **project** only when plan mode saves a plan: in a git
  project that is `<work tree>/.opencode/plans/*.md`; from then on every start also writes `.opencode/.gitignore`
  (ignoring `node_modules`, `package.json`, `package-lock.json`, `bun.lock` and itself) and installs its plugin
  package into `.opencode/` (in-process, no child process). The seeded `.gitignore` ignores `.opencode/plans/`, so
  halugraph's saves never commit a plan; the rest of a `.opencode/` folder (agents or commands an artist writes)
  stays committable. halugraph never creates `.opencode/`.
* **Waiting.** Over the client: its `bash` tool takes `timeout` in milliseconds with no maximum (default 2 min),
  so the Claude Code rule applies (`timeout: 600000`; §6.2 gives OpenCode its own wording). Over MCP: §6.5 (the
  `opencode` cap, progress resets, the late cancel). OpenCode's repeated-call check (`doom_loop`) compares the
  last three parts of one model step, so the `wait_for_event` loop — one call per step — never trips it (the
  opt-in run makes three identical calls in a row).
* **Tool names.** OpenCode names MCP tools `<server>_<tool>` (`halugraph_wait_for_event`); AGENTS.md §1 and §13
  name that form (`halugraph_…`). Prompts are `/halugraph:compile` and `/halugraph:review` (§6.5 placeholder
  rule).
* **Permissions instead of a sandbox.** OpenCode has no sandbox. Its permission system allows everything by
  default; the seeded `opencode.json` (§6.5) narrows commands and edits to what `.claude/settings.json` allows
  (plus the everyday extras of §6.5, which can write files too) and keeps the subagents and plan mode limited. Measured verdicts (1.18.34, no
  global config of the user):

  | | build | plan | explore | general |
  |---|---|---|---|---|
  | halugraph tools (`halugraph_*`) | allow | allow | hidden | hidden |
  | another MCP server's tools | allow | allow | hidden | allow |
  | `tools/cmd/halugraph-client wait` (any spelling) | allow | allow | no bash | deny |
  | `uname -s`, `pwd`, `npm run build` | allow | allow | no bash | allow |
  | `curl …`, `git push`, `rm -rf x`, `xargs …`, `sed …` | ask | ask | no bash | ask |
  | edit `agents/memory.md`, `graphs/main.yml`, a compile's `app/src/input/keys.ts` | allow | deny | no edit | allow |
  | edit `AGENTS.md`, `opencode.json` | ask | deny | no edit | ask |
  | edit a compile's `input/…` or `compile.json`, `assets/…` | deny | deny | no edit | deny |
  | edit `.opencode/plans/<plan>.md` | ask | allow | no edit | ask |
  | read `.env` files | ask | ask | ask | ask |
  | OpenCode's temp folder (`external_directory`) | allow | allow | deny | allow |
  | `task` / `todowrite` / `question` / `skill` | allow | allow (no `general`) | hidden | hidden / hidden / hidden / allow |

  The *general* column is *general* as a subagent — the only way the lead starts it: OpenCode's `task` tool
  then adds session denies for `todowrite` and `task` (and `question`, for every subagent), so its request has
  none of them (the opt-in run checks it); `opencode debug agent general` alone still lists `task` as allowed.

  **Merged with the user's own (global) OpenCode config** (measured, same tool):

  | the user's global config | in a halugraph project |
  |---|---|
  | `"permission": "ask"` (or `{"*": "ask"}`) | kept: everything not allowed above asks; the halugraph tools and the listed commands and edits run |
  | `"bash": "deny"` (a string) | replaced by the project's object: the listed commands run, the rest asks |
  | `"bash": {"git push *": "deny"}`, `"edit": "ask"` | merged under the project's rules: `git push` asks, edits under `agents/` run |
  | `"github_*": "allow"` (another server) | kept |
  | `"agent": {"build": {"permission": {"bash": {"git push *": "deny"}}}}` | kept: `git push` is denied (per-agent rules come after the project's) |

  Rejected (measured): a root `"*": "ask"` (Claude Code asks for other servers' tools) — a user's global key
  keeps its earlier place, so with any global `bash` rule every loop command asked; `"*_*": "ask"` (all MCP tools)
  — it also matches `external_directory` and asks for OpenCode's temp folder, which its bash tool tells the model
  to use. In hosted mode the container is the sandbox and the line is unchanged (no flag). `opencode --auto`
  (approve everything not denied) is never used. Without an `opencode.json` (an older project) nothing is asked at
  all: the launcher warns.
* **Models and sign-in.** Any provider: `opencode auth login` (`/connect` in the TUI); GitHub Copilot and ChatGPT
  ("ChatGPT Pro/Plus (headless)", the Codex sign-in: turn on device-code login in ChatGPT's settings first) sign in
  with a device code, most others with an API key, and Anthropic only with an API key (OpenCode dropped Claude
  subscription sign-in in 1.3.0). Credentials: `~/.local/share/opencode/auth.json` (mode 0600). **Without any
  sign-in OpenCode uses a free OpenCode Zen model** ("Big Pickle"), whose makers say they collect feedback with it.
  So halugraph withholds the first prompt while it sees no model set up (§11.6): the artist chooses first. halugraph
  does not turn Zen off (an artist may choose it); the model note and the docs say it, and how to turn it off
  (`"disabled_providers": ["opencode"]` in the user's own `~/.config/opencode/opencode.json`).
* **Updates.** OpenCode checks for a new version at every start and installs patch releases by itself when it
  knows how it was installed (npm, Homebrew, Scoop …) unless `OPENCODE_DISABLE_AUTOUPDATE=1` or a **global**
  `"autoupdate": false` (a project file's value is ignored). Locally that is the user's business; the workspace
  image sets the variable (§13.4).
* **Subagents.** Its `task` tool starts subagents (they read AGENTS.md) in the foreground; several in one message
  run together. Background subagents exist only behind `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS`, which halugraph
  does not set (the `background` option fails without it — `process/compile.md` says so for OpenCode). The
  `general` subagent writes code like the lead but has no halugraph tool, no halugraph instructions and no client
  command; `explore` only reads (§6.5). Subagents cannot start subagents (`subagent_depth` 1).
* **TUI in a halugraph terminal.** OpenTUI, full screen: alternate screen, any-event mouse tracking (wheel
  scrolling in its views; **Shift-drag** selects text in xterm.js on Linux and Windows — on macOS xterm.js forces a
  selection only with Option and `macOptionClickForcesSelection`, which halugraph does not set; not verified there),
  bracketed paste, synchronized output, the kitty keyboard query, OSC title and colour queries — it starts and
  auto-submits `--prompt` also when nothing answers those queries (measured in a PTY). It sets the tab title
  (OSC 0).
* **Shell.** `"shell": "bash"` → a login bash (`bash -l -c`, sourcing `~/.bashrc`) on every OS: Git Bash on
  Windows (§10: `OPENCODE_GIT_BASH_PATH` from halugraph's terminals), `/bin/bash` on macOS (§10: Apple's
  `/usr/bin` first), the system bash on Linux (Ubuntu's `/etc/profile` keeps the PATH, also in the workspace
  image).
* **Windows** (§10): the npm shim words of §11.6 apply (`opencode.cmd` in PowerShell, the sh shim or `cmd //c
  opencode.cmd` in Git Bash). Measured on real Windows 11 (`scripts/win-test.mjs`; Node 22.20, npm 11.12,
  `npm i -g --prefix <scratch> opencode-ai@1.18.34`, x64):
  * **The install.** npm writes `opencode.cmd`, an extensionless sh shim and `opencode.ps1` into the prefix, all
    running `node_modules\opencode-ai\bin\opencode.exe` (the install script links it to the 180 MB binary of
    `opencode-windows-x64`; npm also installs `opencode-windows-x64-baseline`); `findExecutable` picks the `.cmd`.
  * **The launch line through npm's real shims** (an argument printer built with Windows PowerShell 5.1's
    `Add-Type` in place of `opencode.exe`, OpenCode never ran; the prefix in `npm global ✨ 100% (x86) $HOME`, the
    project in `my project ✨ $x %y%`): cmd `opencode --prompt "…"`, Windows PowerShell 5.1 and PowerShell 7
    `opencode.cmd --prompt "…"`, Git Bash `opencode --prompt "…"` (the sh shim) and, with the sh shim removed,
    `cmd //c opencode.cmd --prompt "…"` — each reached `opencode.exe` as exactly `["--prompt", "<prompt>"]`, and the
    plain line as `[]`. **npm's limit:** a prefix whose path contains `&` breaks npm's own `.cmd` shim (its
    `SET dp0=%~dp0` is unquoted: cmd.exe says *… was unexpected at this time.*) on every route through it; only
    Git Bash with the sh shim (and PowerShell's `.ps1`) still start it. npm writes that line into the `.cmd` of
    every CLI it installs (Codex's too); halugraph does not work around it.
  * **`opencode --version`** through `opencode.cmd`: 0.85 s warm, 0.95 s for a never-run copy of the binary —
    well within the 5 s probe.
  * **Folders** (`opencode debug paths`, scratch `USERPROFILE`, no `XDG_*`): home `%USERPROFILE%` (also when
    `HOME` differs), data `%USERPROFILE%\.local\share\opencode` (so `auth.json` is where `opencodeAuthFile`
    looks; an absolute `XDG_DATA_HOME` moves it), config `%USERPROFILE%\.config\opencode`, cache
    `…\.cache\opencode`, state `…\.local\state\opencode`, temp `%TEMP%\opencode`.
  * **The shell of its `bash` tool** (`opencode debug agent build --tool bash` in a seeded project): with Git's
    `cmd` folder on the PATH, Git Bash with or without `OPENCODE_GIT_BASH_PATH` (`uname -s` → `MINGW64_NT-10.0-…`,
    `pwd` → `/c/…`); without Git on the PATH, PowerShell 7 (`uname` unknown) unless the variable is set — then
    Git Bash again (§10).
  * **The opt-in fake-model run** (`HALUGRAPH_TEST_OPENCODE=<prefix>\opencode.cmd`, §6.5 Tests): green, with the
    Windows spelling of the rules, `MINGW…` from `uname -s`, and `pwd` in Git Bash's form (`/tmp/…` for the test's
    folder under `%TEMP%`); no `opencode`, relay or `node` process left.
  * The broken install: §11.6. Not run on Windows: OpenCode's TUI in a halugraph terminal (`opencode-tui.spec.ts`
    ran on Linux), Scoop and Chocolatey installs, Windows on arm64.
* **Where a wrong assumption shows.** Loud: the launch argument contract (the fake refuses a bare prompt), the
  version shape (the parse table, the opt-in `--version`), the tool naming and client name (the opt-in run), the
  permission semantics (a question in the tab or a refused edit; matcher copy pinned to 1.18.34). **Silent** — a
  config key OpenCode no longer knows is dropped: no halugraph tools, PowerShell on Windows, or no permission
  rules. Those are caught only by the opt-in run's effective-config and per-agent assertions, which run again for
  every version added to `OPENCODE_CHECKED_VERSIONS` and at least monthly against `npm view opencode-ai version`
  (`templates/PROCESS.md`); an artist with an older OpenCode gets `opencodeOlderHint`.

**Not in this version** *(OpenCode)*:

* naming OpenCode on the public landing page, its share tags and JSON-LD (§13.14 keeps "Claude Code or Codex";
  the owner decides);
* turning off OpenCode Zen's free model or session sharing in the template or the image;
* asking for other MCP servers' tools (§6.5); keeping a user's global deny of a command the project allows (the
  docs show `agent.build.permission`); edit rules for a project nested in a larger repository (every edit asks);
  keeping `halugraph_*` from a custom agent the user defines;
* background subagents; denying OpenCode's own `question` tool for the lead (it asks in the terminal, where the
  artist does not look; Claude Code's question tool is not denied either);
* checking the content of a project's own `opencode.json` (only its presence); upgrading an existing
  `opencode.json`, `.gitignore` or AGENTS.md;
* `OPENCODE_DISABLE_MOUSE`, a model picker in the launcher, `opencode --continue` as a button;
  `opencode serve` / `web` / `acp` (only the terminal TUI);
* a real-model smoke test (templates/PROCESS.md: manual), macOS verification.

## 12. Node attachments *(M3 — implemented)*

Artists often explain things faster with a picture or a sound than with words: a sketch of the layout, a
screenshot of an app they like, a mood board, a recorded example of the sound they want. Other files are
simply *content*: the sample a `media/audio` node should play, the picture a `media/image` node shows, the
CSV behind `data/csv`. Any node instance can carry attachments of both kinds.

Implemented in `src/shared/attachments.ts` (+ internal `attachmentRules.ts`), `src/server/assets.ts`,
`assetSniff.ts`, `assetRoutes.ts`, `src/ui/attachments/` (viewer, capture, sketch pad), `src/ui/state/attachments.ts`,
`src/ui/panels/inspector/AttachmentsSection.tsx`, `src/ui/editors/graph/nodes/Attachments.tsx` and the project
template (`process/compile.md`, `hlg-runtime.ts` 2.1.0). The deviations from the plan are listed at the end.

**Roles.**

* **reference**: guidance for the agent. Layout sketches, screenshots, mood boards, example sounds or
  videos, a spec PDF. These are never shipped in the app. The agent looks at them while compiling (Claude
  Code's Read tool views PNG / JPEG / GIF / WebP and PDF; an SVG reaches it as XML text). References on a
  `comment` are references for the whole graph.
* **embed**: shipped inside the generated app as a static asset and handed to the node's module at runtime
  (`ctx.attachment(name)`). Examples: a built-in sample for `media/audio`, the picture for `media/image`, a
  video for `media/video`, the file for `data/file` / `data/csv` / `data/json`, a texture for
  `graphics/shader`, a font or a 3D model for `data/file`.
* The default role of a new attachment is `defaultAttachmentRole(nodeType, mime)`: **embed** when the node
  type's hint has `role: embed` **and** its `accepts` matches the file's MIME type, else **reference**. The
  user switches the role per attachment in the Inspector (Embed is disabled, with the reason, where the node
  type does not accept the file — unless the attachment already is an embed).

**Storage (files, not base64 in YAML).**

* Attached files live in the project's `assets/` folder, content-addressed as
  `assets/<sha256[0:16]>-<sanitized original name>` (`assetFileName`). They are immutable and deduplicated:
  the same bytes under the same name give the same file (`existed: true`); the same bytes under a name that
  differs only in letter case reuse the existing file's spelling, so a clone on macOS / Windows has no case
  collision. Renaming or copy/pasting nodes and graphs never moves a file, and git diffs of graph files stay
  readable. The seeded `assets/README.md` (for the artist) is not an asset.
* **Sanitized name** (`sanitizeAssetName`, idempotent): NFC; the last path segment only; letters, marks and
  digits of any script, `.`, `_` and `-` are kept, everything else (emoji, `%`, `:`, spaces, RTL overrides,
  zero-width characters, look-alike slashes and dots) becomes `-`; runs of `-` / `.` collapse and `.` / `-`
  are trimmed; the extension (the last `.xyz`, 1–16 letters / digits) is lower-cased; a leading dot is a dot
  file, not an extension (`.gitignore` → `gitignore`); `file` when nothing is left (`🎉.png` → `file.png`);
  Windows device names (`CON`, `PRN`, `AUX`, `NUL`, `COM0–9`, `LPT0–9`, also before a dot) and `__proto__`
  get a `_` prefix; at most 80 characters **and** 200 UTF-8 bytes, keeping the extension.
* **Asset paths** (`isAssetPath`, strict — the agent and the server open these paths): `assets/` + 16
  lower-case hex + `-` + a name of letters / marks / digits / `.` / `_` / `-` that does not start or end
  with `.` / `-`, has no `..` and fits a file name (≤ 255 UTF-8 bytes). Traversal, backslashes, absolute
  paths, sub-folders, NUL / control / format characters, spaces and `%` (percent-encoding is never decoded)
  are rejected. Only such regular files directly in `assets/` are assets: the server's listing, serving,
  snapshots, validation and clean-up ignore everything else there (README.md, dot files, temp files,
  hand-named files, sub-folders, symlinks).
* Graph YAML has an optional node key `attachments`, written after `outputs`, before `extra` (§3.2):

  ```yaml
      attachments:
        - file: assets/3cc0cd5b86f24ceb-tap-the-bell.sketch.png
          name: layout sketch            # display name, unique per node; default: the file's original name
          role: reference                # reference | embed
          mime: image/png
          description: Two big knobs on top, the waveform below, dark background.
  ```

  Item keys `file, name, role, mime, description`, then `extra` (`file`, `name` and `role` always written;
  the list is omitted when empty). Reading normalizes it like ports (§3.2, same rules in `coerce.ts`), and
  unknown keys are kept in the attachment's `extra`.
* **Names** are unique per node by the name key `nameKey` — trimmed, NFC, ignoring case — the same key the
  app runtime's `ctx.attachment(name)` matches with; one line; never empty or `__proto__` (the ops refuse
  it). A new attachment's default name is the original file name made unique with ` 2`, ` 3` … **before the
  extension** (`shot.png`, `shot 2.png`; `suggestAttachmentName` also strips `assets/` and the hash prefix).
* **Node type hint** (§3.3): an optional `attachments: {accepts, role, hint}` — `accepts` lists MIME patterns
  (`audio/*`, `image/png`, or the catch-all `*/*` / `*`), `role` the default role, `hint` the helper text in
  the Inspector. A hint only changes the default role, the drop target and the role-mismatch check. The
  seeded hints:

  | node type | accepts | role | hint |
  |---|---|---|---|
  | `media/audio` | `audio/mpeg, audio/wav, audio/ogg, audio/webm, audio/flac, audio/aac, audio/mp4` (what HTML audio plays, as the server sniffs it) | embed | The sound to play |
  | `media/image` | `image/*` | embed | The picture to show |
  | `media/video` | `video/*` | embed | The video to play |
  | `data/file` | `image/*, audio/*, audio/midi, video/*, font/*, model/*, */*` (`*/*` last: any file may be embedded) | embed | A built-in file, used until the user picks one |
  | `data/csv` | `text/csv, text/tab-separated-values` | embed | The table (CSV or TSV) to read |
  | `data/json` | `application/json` | embed | The JSON data to read |
  | `graphics/shader` | `image/*` | embed | Textures (sampler uniforms) |
  | `output` | — | reference | App mock-ups, sketches and screenshots of the look you want |

  The seeded node texts (approach / preconditions) say how a module uses its embed (`ctx.attachment('<name>')`;
  a wired input replaces it). A template test allows `*/*` only as the last item after explicit patterns,
  and only on `data/file`.
* **Size**: 50 MB per file by default (`--max-attachment-mb` / `HALUGRAPH_MAX_ATTACHMENT_MB`, §5.1).
  `ProjectInfo.maxAttachmentBytes` (= the limit × 1 MiB, rounded down, at least 1 byte) is in every
  `ProjectInfo` (`GET /api/project`, `ServerState.project` over HTTP and WebSocket, the agent `hello`); the UI
  refuses a bigger file before uploading, with the server's 413 wording and the `--max-attachment-mb` hint.
  Above 10 MB the Inspector warns that the git history grows; `assets/README.md` explains Git LFS.
* **Saving** (§5.5) commits the `assets/` files the graphs on disk reference together with them. Uploads
  that no graph on disk references stay untracked; files already tracked stay tracked until they are cleaned
  up. **"Referenced" errs on the side of keeping a file**: a reference in another Unicode form (NFD) or
  letter case counts (`looseAssetKey`: NFC + lower case — a macOS / Windows file system opens the file
  through it), and so does a file whose `<hash16>-` prefix appears in a graph file the server cannot read
  reliably (YAML errors, an ignored file name, a duplicate `.yaml`) — such a file is committed, never left
  untracked. A graph that references a missing file is still saved (the validator's `missing-attachment`
  error shows).
* **Clean up unused attachments** (File menu, `attachments.cleanup`) lists the unused files with their sizes,
  asks, and removes them in one commit (`POST /api/assets/cleanup`, below). Unused files are reported as
  `unused-asset` (info) in Problems, with a **Clean up…** action.

**Shared model** (`src/shared/attachments.ts`, pure like §3.5).

* Ops `addAttachments`, `updateAttachment`, `removeAttachment`, `moveAttachment` act on the first node with
  the id, find attachments by name (an exact match first, then by `nameKey`), never mutate and return the
  same reference on a no-op. `updateAttachment` changes name, role, description, mime or `file` (an edited
  sketch); a rename that clashes makes the whole patch a no-op; `description: ""` / `undefined` removes the
  field. The list is omitted when it becomes empty. Every other graph op keeps a node's attachments:
  copy / paste / duplicate carry them by reference, extract to subgraph moves them with the moved nodes
  (property-tested with the other ops). Undo covers adding, removing and editing attachments.
* `attachmentKind({mime, file})` → `image` | `sketch` | `audio` | `video` | `text` | `pdf` | `other` (the
  viewer / thumbnail kind): a `*.sketch.png` is a `sketch` when its MIME type is `image/png`, missing or
  `application/octet-stream`; a missing or octet-stream MIME type falls back to the extension; MIDI
  (`audio/midi`, `audio/x-midi`, `audio/mid`, `audio/sp-midi`, `.mid` / `.midi`) is `other` — no browser plays
  it, so it gets no waveform and no play button.
* `acceptsMime(hint, mime)` / `defaultAttachmentRole(def, mime)` (MIME essence, case-insensitive).
* `nodeTypeForMime(mime, nodeTypes)` — the node created for a file dropped on empty canvas: among the
  non-special types whose hint has role `embed` and accepts the MIME type, `media/*` first, then `data/*`, then
  the rest; within a tier the **most specific** pattern wins (exact > `type/*`), then the name; a catch-all
  (`*/*`, `*`) **never claims a drop**; `comment` when none. With the seeded hints: images → `media/image`,
  audio HTML plays → `media/audio`, video → `media/video`, CSV / TSV → `data/csv`, JSON → `data/json`; MIDI,
  AIFF, AMR / 3GPP and other audio, fonts and 3D models → `data/file`; anything else (PDF, markdown, plain
  text, shaders, zip / Office documents, unknown `application/octet-stream`) → a `comment` holding the file
  as a reference.
* `referencedAssets(graphs)` lists only valid asset paths (a hand-edited `../../etc/passwd` is never handed
  to the snapshot or the clean-up); `unusedAssets(graphs, assets)` is conservative (`looseAssetKey`).
* The resolver (`resolveProjectGraph`, §6.1 `graph --resolved`) keeps only attachments whose `file` passes
  `isAssetPath` (the others are reported as `invalid-attachment-path` and are simply absent), and adds
  `size`, `width` / `height`, `duration` and — when the node's entry has none — `mime` from `ProjectContext.assets`.
* Validator codes (Appendix A.1): `invalid-attachment-path`, `duplicate-attachment-name`,
  `missing-attachment` (only when `ProjectContext.assets` is given), `attachment-role-mismatch` and
  `unused-asset`; they carry `Diagnostic.attachment` (the name) and `file`, so Problems can open the
  attachment. YAML codes (Appendix A.2): `yaml-invalid-attachments`, `yaml-invalid-attachment`,
  `yaml-invalid-attachment-role`, `yaml-invalid-attachment-hint`.

**Server & API** (`assets.ts`, `assetSniff.ts`, `assetRoutes.ts`, `store.ts`; routes in §5.4).

* `PUT /api/assets?name=<original name>` with the raw bytes as the body answers `AssetUploadResponse`
  `{file, sha256, size, mime, width?, height?, duration?, existed}`.
  * This is the one exception to "mutating requests are JSON only" (§5.3): any well-formed, not
    CORS-safelisted content type (`application/octet-stream` or the file's own type, `application/json`
    included); `text/plain`, `multipart/form-data`, `application/x-www-form-urlencoded`, a missing or
    malformed type → 415 with a hint. Such requests always need a preflight, which the server never answers
    with CORS, so cross-site pages still cannot upload; Host / Origin / Fetch Metadata checks apply as usual.
    The JSON body parser skips this request.
  * The bytes are streamed into `agents/tmp/.hlg-upload-<pid>-<hex>.tmp` (git-ignored, same file system as
    `assets/`, so a save during an upload never commits a half-written file) while being hashed, then
    renamed into place under a per-project lock (concurrent uploads of the same bytes make one file; short
    writes are completed). Over the limit → 413 (checked by `Content-Length` before reading and again while
    streaming; the rest of the body is drained for at most 10 s with `Connection: close`, and *(M4)* the
    413 is sent only once it was drained — a connection closed with unread data is reset, reliably on
    Windows, and the client would see a reset instead of the 413); a name missing,
    blank or repeated → 400, longer than 1024 characters → 400 "too long"; a full disk (`ENOSPC` /
    `EDQUOT` / `EFBIG`, also while creating the temp file) → 507 with a hint; a client that disconnects
    leaves nothing behind. Temp files of servers that no longer run (dead pid) are removed at start.
  * The MIME type is sniffed from magic bytes (`assetSniff.ts`, pure, never throws): PNG, JPEG (EXIF
    orientation 5–8 swaps the reported size), GIF, WebP, BMP, TIFF, ICO, AVIF / HEIC, SVG (size from
    width / height or the viewBox), HTML (always wins over SVG / XML, whatever the name or declared type),
    XML, PDF, WOFF / WOFF2 / OTF / TTF, ZIP, GZIP, MIDI, WAV, AIFF, MP3, ADTS AAC, OGG (Vorbis / Opus →
    `audio/ogg`, Theora → `video/ogg`), FLAC, WebM / Matroska (audio-only → `audio/webm`), MP4 / M4A / MOV /
    3GP (audio-only → `audio/mp4`); then CSV / TSV / JSON / text / markdown / YAML / shaders by extension
    when the bytes are UTF-8 without NUL; then the declared type; else `application/octet-stream`. Image
    size is read for the image formats and SVG; duration for WAV, MP3, OGG, FLAC, WebM and MP4.
    *(M7)* A declared **scripting type** — `*/javascript`, `*/ecmascript` (also `x-` forms), `text/jscript`,
    `application/wasm` — is never taken over: the file is `application/octet-stream`, and serving never answers
    with such a type either (`isScriptingType`) — locally and in the cloud (§13.6), so an attachment can never
    be loaded as a script or WebAssembly module from the UI's origin.
* `GET /api/assets` → `AssetListResponse`: every asset, sorted, with `referencedBy` (graph, node,
  attachment name) from the graphs on disk (loose match, as above).
* `GET` / `HEAD /api/assets/<file>` serves an asset to the UI (and the agent). Only listed files — regular
  files directly in `assets/` with a content-address name; the name is checked after decoding, so traversal
  in any encoding (and a symlink) is a 404; a malformed percent-escape → 400. Headers: the sniffed
  `Content-Type` (text and JSON with `charset=utf-8`), `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: sandbox; frame-ancestors 'self'` for **everything except raster images, audio,
  video and fonts** (which get `frame-ancestors 'self'` only) — so an SVG / HTML / XML / PDF / text / unknown
  attachment can never run script on the UI origin —, `ETag: "<sha256>"`, `Cache-Control: private,
  max-age=31536000, immutable`, `Content-Disposition: inline` with the original name; Range (206 / 416), HEAD
  and `If-None-Match` (304). Error answers (416, a file removed mid-request) are plain JSON errors without
  the asset's type, ETag or disposition, `Cache-Control: no-store`. The preview origin never serves
  `assets/`; embedded files reach the preview only through the compiled build.
* `POST /api/assets/cleanup {files?}` → `AssetCleanupResponse {removed, commit}`, under the save lock (a
  concurrent save cannot gain a reference to a file being deleted). Omitted `files` = every unreferenced
  file (files a graph file with errors mentions are skipped). A non-list or a non-asset path → 400; an unknown
  file → 404; a file a graph on disk references → 409 `<file> is still used` (the hint names graph, node and
  attachment); a file whose `<hash16>-` prefix appears in a graph file that cannot be read reliably → 409
  `<file> may still be used` (the hint names that graph file); nothing is deleted then. The removal of files
  git tracks is committed on its own (`Git.commitPaths`, message `Clean up unused attachments: <names>`,
  broadcast as `saved`, HEAD refreshed); untracked removals give `commit: null`.
* **Live state**: `ServerState.assets` and `AllResponse.assets` carry the listing; uploads, clean-ups and
  external changes in `assets/` (the watcher, §5.5) re-read it and broadcast `state`. The file facts (sha256,
  MIME, size, duration) are cached in memory by name + size + mtime.
* **Validation and resolving on the server** (`GET /api/validate`, the compile event's diagnostics,
  `GET /api/resolved`) pass the listing as `ProjectContext.assets` — for a compile, the snapshot's
  `input/assets/` — so `missing-attachment` works and resolved attachments carry their file facts.
* **Compile snapshot** (§5.6): the files referenced by the compiled graph and the graphs it calls are copied
  to `input/assets/`, so `<paths.input>/<attachment file>` is the file. They take part in the incremental
  reuse diff: a changed attachment has a new file name, so its node counts as changed.

**UI** (`src/ui/attachments/README.md`, `sketch/README.md`, `editors/graph/README.md`).

* **Inspector → Attachments** (every single-node view, comments included; `AttachmentsSection.tsx`). Each
  row: a thumbnail (picture / sketch on white, first video frame, a mini waveform, or a kind icon; a click
  opens the viewer — plays / pauses a sound; `Delete` / `Backspace` on it removes the attachment), the name (inline rename, unique per node by `nameKey`), a meta line
  (type · duration or pixel size · size; its full text as a tooltip), the Reference / Embed toggle, a
  description the agent reads (one typing burst = one undo step), warnings for a missing file (with an inline
  **Replace…**) or a file over 10 MB, and a menu: Open, Edit sketch (sketches), **Draw over it…**
  (pictures that are not sketches), Replace file… (keeps name, role and description), Move up / Move down
  (also **Alt+↑ / Alt+↓** on the row, keeping the focus), Download, Remove (asks first for an embed). The
  header buttons add files: **Add files…** (picker), **Record audio**, **Take photo**, **Sketch…**. Files can
  also be dropped on the section, and **Ctrl+V** anywhere in the node's Inspector attaches pasted images /
  files (a text paste into a field whose clipboard also carries text stays a text paste; a pasted
  `image.png` is named `screenshot.png`). The node type's hint is the helper text (`<hint>. Embeds <accepts>.`).
  Uploads to the node show inline progress rows with ✕ (cancel).
* **Uploads** (`state/attachments.ts`): at most 3 at a time with byte progress (XHR); a card at the bottom
  left after 400 ms with **Cancel**; a cancelled file is skipped without an error. A gesture (one picker /
  drop / paste) is **one undo step**; the files that uploaded are attached, failures are reported in one
  error toast. Uploaded files enter `store.assets` at once, so a new attachment never shows as missing.
* **Capture**: **Record audio** (MediaRecorder, WebM / Opus, a live level meter, auto-stop after 5
  minutes, review with name and description; starting a recording stops any playing sound) → an attachment
  with the node type's default role (an embed on `media/audio`). **Take photo** (webcam preview, shutter,
  retake, camera switch) → a JPEG (the node type's default role). Both explain permission errors and always release the device.
* **Sketch pad** (`src/ui/attachments/sketch/`, opened by `openSketch {graph, nodeId, name?}`: the
  Inspector's Sketch…, the palette, the node menu, the viewer). One pad at a time, in one dialog that is a
  **modal key scope** (§7.7): the project's global keys never run behind it and are `preventDefault`ed (F5
  cannot reload the page, Ctrl+S cannot open "Save page as"); **Ctrl+S / Ctrl+Enter** save the sketch; an
  unsaved drawing asks before the page unloads.
  * Tools (keys work on any keyboard layout — the typed Latin letter, else the physical key): Select `V`,
    Pen `P` (stylus pressure, smoothed; touch stops drawing once a pen was used), Marker `M`, Eraser `E`
    (*Whole strokes* or *Rub out*, which cuts pen / marker strokes on the stroke data), Line `L`, Arrow `A`,
    Rectangle `R`, Ellipse `O` (Shift: 15° / square / circle, Alt: from the centre, optional soft fill), Text
    `T`; `1`–`8` colours (+ any colour), `[` `]` width; Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y (the pad's own history,
    one step per gesture), Delete, Ctrl+A; a colour click recolours the selection; Esc clears the selection,
    then closes (never in the middle of a stroke). A stroke may start beside the paper.
  * Paper: Landscape 1280×800 (default), Portrait, Square, Wide, Phone; white, dark or transparent.
    **Background to trace**: Ctrl+V a screenshot, drop a picture on the paper, choose a file or one of the
    node's pictures; opacity slider, fit the paper to the picture, remove it.
  * **File format**: a **PNG** named `<name>.sketch.png` — the rendered picture, which the agent can view —
    plus the editable document as JSON (`format: "halugraph-sketch"`, `version: 1`: size, paper, an optional
    background as a `data:image/…` URL ≤ 1600 px, strokes) in an `iTXt` chunk with keyword
    `halugraph-sketch`, right before `IEND`. Reading also inflates a compressed chunk (capped at 64 MB);
    sketch data that cannot be read opens the picture as the background with a note. A crafted file can
    never make the UI fetch anything (only `data:` backgrounds), and parsing always terminates.
  * **Save**: a new sketch → attached as a reference (**Attach sketch**); **Edit sketch** reopens the
    strokes and **Save changes** replaces the file (name, role, description kept). One graph undo step either
    way; closing with changes asks *Keep this sketch?* (**Keep drawing** / **Discard** / **Attach sketch** or
    **Save changes**). After Attach / Save changes the graph's
    canvas gets the keyboard, so Ctrl+Z undoes the sketch at once (never out of a dialog or menu).
  * **Draw over it…** (a picture that is not a `*.sketch.png`: the Inspector row menu, the viewer, the node
    menu's *Draw over “<picture>”…*) opens a **new** sketch titled *Draw over picture*, named
    `<picture> sketch` (unique), with the picture as the background at full opacity and the paper at its
    size; Attach adds a new `*.sketch.png` and leaves the picture attached and unchanged. The picture's own
    bytes are never parsed as PNG chunks (a PNG with a bad CRC that the browser shows still works). A
    `*.sketch.png` without our chunk opens the same way but is edited in place.
* **Viewer** (`openAttachment {graph, nodeId, name}`, mounted once in `AttachmentsHost`): a lightbox for
  images and sketches (wheel zoom at the pointer, drag to pan, double-click fit ↔ 100 %, `+ - 0 1`), audio
  with a waveform and player, video, PDF in a frame with **Open in new tab** / **Download** above it (the CSP
  sandbox can leave the frame blank in Chromium), a CSV table, pretty JSON and text (first 1 MB), facts and
  Download for anything else; **Edit sketch** / **Draw over it…**; a missing file offers **Replace file…**.
  ←/→ walk the node's attachments; it follows renames and closes when its attachment goes; Esc returns the
  focus. Opens from the Inspector, the canvas (badge, thumbnail, node menu) and Problems.
* **One sound at a time** across the app: the canvas rows and the Inspector share one player
  (`editors/graph/audioPlayback.ts`); the viewer's and the recorder's own media elements join it
  (`useExclusiveMedia`). Durations read the same everywhere (`attachments/duration.ts`): `0.8 s` below one
  second, else `0:05` / `1:02:03` (rounded), `—` when unknown.
* **Canvas** (§7.3):
  * a node with attachments shows a paperclip badge with the count in its header (tooltip: names and
    roles; a click opens the only one, or a menu to pick one);
  * the first image or sketch shows as a lazy thumbnail under the action (toggle **Show attachment
    thumbnails** in the toolbar / `graph.toggleThumbnails`, remembered per browser, default on); hover →
    a larger preview, double-click → the viewer, a missing file → "<name> is missing";
  * audio attachments get inline play rows (at most 2, then "+N more audio"); a missing audio file shows a
    dashed *missing* row that opens the viewer instead of a play button; MIDI gets no play button;
  * a `comment` with an image or sketch shows it as the sticky's content, the text as its caption (whatever
    the thumbnails toggle says);
  * OS files dragged over a node highlight it ("Drop to attach to <label>") and a drop attaches them (one
    undo step, the node selected); over empty canvas the frame says "Drop to add a node for each file" and a
    drop creates one node per file at the drop point (`nodeTypeForMime`, a 4-column grid for several files;
    the new attachment's role is embed where the type accepts it, else reference);
  * **Ctrl+V** / the menu's Paste: halugraph nodes on the clipboard paste as nodes; otherwise pasted files /
    images go to the **one** selected node, or — nothing selected — become a `comment` sticky holding the
    file as a reference at the pointer, sized to the picture (long side 320 px, never upscaled); with several
    nodes selected a hint asks to select one (the in-memory node clipboard is not used then: it is older than
    the files); a pasted screenshot is named `screenshot.png`;
  * the node menu: Attach file… / Sketch… / Record audio… / Take photo… (for that node), Open “<name>” or an
    Open attachment ▸ submenu, Draw over “<picture>”… or a Draw over a picture ▸ submenu;
  * Enter / Space on a focused control inside a node (badge, audio row) press that control.
* **File drop guard** (`attachments/fileDropGuard.ts`, window level): an OS file drag that no drop target
  takes is cancelled, so the browser never navigates away to a dropped file; a drop outside the canvas and the
  Inspector's attachments (dock panels, status bar …) shows the hint *Drop files on a node or on the canvas*
  (not inside dialogs or code editors). Targets claim their drops (`claimFileDrop`), because dockview cancels
  file drags over its panels without taking them.
* **Problems**: attachment problems have an **Open** button (the viewer; the attachment is found by
  `Diagnostic.attachment`, else `file`, else the id's `attachment<i>`), `unused-asset` a **Clean up…** button.
  The UI validates with `ProjectContext.assets` = `store.assets`; it does **not** report as `unused-asset` a
  file that appeared while one of its own upload-then-attach gestures runs (*pending*,
  `store.beginAssetGesture` / `isPendingAsset`), nor a file the saved version of an edited graph still
  references (until that graph is saved without it — the same rule as Clean up and the server; Undo can
  bring the reference back).
* **Clean up unused attachments…**: refused while uploads run; offers files the server lists as
  unreferenced **and** `unusedAssets` of the open (also unsaved) graphs reports, minus pending files; after
  the confirmation it checks the open graphs again and sends `POST /api/assets/cleanup` with that explicit
  list; a 409 (`is still used` / `may still be used`) or 404 for one file leaves that file out and sends the
  rest again, and the toast names the kept files with the server's hint. Undo can later bring back an
  attachment whose file was cleaned up; it then shows as missing, with Replace….
* **Commands** (§7.7): `attachments.attachFile` *Attach file…*, `attachments.recordAudio` *Record audio…*,
  `attachments.takePhoto` *Take photo…*, `attachments.sketch` *Sketch…* (palette, category Attachments,
  enabled with exactly one selected node), `attachments.cleanup` *Clean up unused attachments…* (File menu),
  `graph.toggleThumbnails` *Toggle attachment thumbnails*.
* UI events (`state/events.ts`): `openAttachment {graph, nodeId, name}`, `openSketch {graph, nodeId, name?}`.

**Agent.**

* Resolved graphs (§6.1 `graph --resolved [--compile <id>]`) list each node's attachments with `file`,
  `name`, `role`, `mime`, `description`, `size`, image `width` / `height` and audio / video `duration`; in a
  compile the file is at `agents/compiles/<id>/input/<file>`. Paths that are not asset paths are left out.
* The compile event's instructions (§6.2) mention attachments when the compiled graph has any: where the
  files are, to open every reference image / sketch / PDF and never ship it, and to copy every embed to
  `<paths.app>/public/assets/<nodeId>/<file name>` and read it with `ctx.attachment('<name>')`.
* `process/compile.md` and `AGENTS.md` cover both roles (§8):
  * **reference**: open every image, sketch and PDF with the Read tool and treat it as part of the node's
    action; record in `plan.md` (an *Attachments* table) how it was read. The agent cannot hear audio, so it
    relies on the description, duration and metadata, and asks the user (`ask`) when an audio reference is
    decisive and has no description (else it reports `undescribed-attachment`, process/review.md).
  * **embed**: copy the file with the documented `mkdir -p` / `cp` to
    `app/public/assets/<nodeId>/<file name>` (the content-addressed name, hash included, so same-named nodes
    never collide and a replaced file gets a new name) and list it in the node's `g.add` meta as
    `{name, url: 'assets/<nodeId>/<file name>', mime, role: 'embed'}`; the module reads its URL with
    `ctx.attachment(name)`. An embed whose file is missing from the snapshot is left out. The stale sweep of a
    seeded compile also removes files under `public/assets/` that no node embeds any more.
* hlg-runtime **2.1.0** (additive): `NodeAttachment {name, url, mime, role: 'embed'}`,
  `NodeMeta.attachments`, `ctx.attachments` (a frozen, validated copy) and `ctx.attachment(name): string`
  (a URL relative to the app base; exact name first, then trimmed / NFC / ignoring case; an unknown name
  throws an error naming the node and its attachments). Malformed meta (not a list, no name / url, duplicate
  names, a reference, an absolute URL) is reported in the page, never thrown, and only own properties are
  read. Workers and AudioWorklets get `new URL(ctx.attachment(name), document.baseURI).href`.
* The seeded `.claude/settings.json` allows `Read(assets/**)` and denies `Edit` / `Write` on `assets/**`;
  `process/node-authoring.md` says never to create files in `assets/` (ask the user to attach in the Inspector).
* The seeded example `graphs/examples/sketch-to-app.yml` (§4.3) has a reference sketch and an embedded sound.
* *(M6)* Over MCP, `get_attachment {file, compile_id?}` returns a PNG / JPEG / GIF / WebP attachment up to
  4 MB as MCP **image content**, so the agent sees it directly, and `halugraph://attachment/{file}` as a
  blob; anything else comes back as its facts and path (§6.5). `process/compile.md` has the agent look at
  reference pictures with it when the tools are present.

**Deviations from the plan.**

* Sketches are **PNG** (`*.sketch.png`, strokes in an `iTXt` chunk), not SVG: the agent's Read tool shows a
  PNG as a picture but an SVG as XML text.
* The plan named three validator codes; there are five (`invalid-attachment-path`, `duplicate-attachment-name`
  added) and four YAML codes instead of one.
* Names are unique by `nameKey` (trimmed, NFC, ignoring case — the runtime's key), not just ignoring case.
  Default names are numbered **before** the extension (`shot 2.png`).
* The drop target is the most specific embed hint (tiers `media/*`, `data/*`, rest; exact > `type/*`), and a
  catch-all never claims a drop. The drop list gained: fonts and 3D models → `data/file`, audio HTML cannot
  play (MIDI, AIFF, AMR) → `data/file`; plain text, zip / Office documents and unknown files stay comments
  (`data/csv` no longer accepts `text/plain`, `data/file` no longer accepts zip / octet-stream but ends with
  `*/*`, so any file may be *embedded* there without a warning).
* The CSP sandbox covers every served type except raster images, audio, video and fonts (the plan: SVG, HTML
  and PDF). Upload temp files live in `agents/tmp/`, not `util/`.
* "Referenced" is conservative (Unicode form, case, graph files with errors: the 409 *may still be used*), and
  the resolver omits invalid paths instead of passing them to the agent.
* Additive contract fields beyond the M3 contract commit: `ProjectInfo.maxAttachmentBytes`,
  `Diagnostic.attachment`. Store additions: `assets`, `noteAssets`, `forgetAssets`, `beginAssetGesture`,
  `isPendingAsset` (§7.2).
* Embeds are copied under their content-addressed file name (`public/assets/<nodeId>/<hash16>-<name>`), not
  a re-sanitized short name.
* The sketch pad is a modal key scope (`data-keyscope="modal"`, §7.7); "Draw over it…" makes a new sketch
  instead of replacing the picture.
* Reordering attachments is Move up / down and Alt+↑/↓ (no mouse drag); upload progress is a card plus
  Inspector rows, not a toast.

**Known gaps.**

* A PDF in the viewer's frame under `CSP: sandbox` may stay blank in Chromium (Open in new tab / Download
  are offered; not verified in a headed Chrome). MP3 durations without a Xing / VBRI header are estimates.
  After a restart, a file whose MIME type came only from the declared type is listed as
  `application/octet-stream` (the graph keeps the MIME recorded at upload).
* The UI's `unused-asset` still lists a file that only a graph file with YAML errors mentions (the server
  refuses to delete it; the UI validator has no graph texts). `isAssetPath` accepts a non-NFC path, so an
  NFD reference to an NFC file is `missing-attachment` on Linux. No validator check for malformed `accepts`
  patterns (`audio` without a slash matches nothing).
* A clean-up in one tab racing an upload of the same bytes in another can leave an attachment whose file is
  gone (shown as missing, with Replace…).
* The sketch pad has no zoom / pan; text bounds are approximate. Headless Chromium sends no key events while
  native media controls have focus (the viewer is closed with its Close button in tests).
* The agent-side procedure (Read tool on references, `ask` for undescribed sounds) is documented and
  doc-tested, and the example was compiled by hand with the documented commands, but not by an autonomous
  Claude Code session.

**Tests**:

* shared: `attachments.test.ts` (names — unicode, long names, device names, idempotence under 3000 seeds —,
  paths, kinds, ops, `nodeTypeForMime`, `unusedAssets`), YAML / coerce round trips and a seeded reader ↔
  coerce cross-check, validator codes, the invariants suite (31 op kinds incl. the attachment ops),
  resolver facts and omissions;
* server: `assets.test.ts`, `assetSniff.test.ts` (every format, every truncation, seeded fuzzing),
  `assetRoutes.test.ts` (limits, 415 on safelisted types, headers, traversal spellings, Range, error
  answers, disconnects), store (save commits referenced assets only, clean-up 409s, the save / upload race
  with a deterministic barrier), watcher, snapshot copying, instructions, `server.test.ts` (`maxAttachmentBytes`
  everywhere);
* UI unit: the attachments section, viewer, capture (faked media devices), uploads / cancel / limit,
  clean-up, the drop guard, canvas drops and paste, the sketch pad (strokes, undo, PNG / iTXt round trip,
  malformed and compressed files, key scope);
* e2e: `attachments.spec.ts`, `attachments-capture.spec.ts` (Chromium's fake media devices),
  `attachments-flows.spec.ts`, `attachments-finish.spec.ts`, `attachments-journey.spec.ts` (paste a
  screenshot, sketch, drop a WAV, play, wire, save → `assets/` committed, compile → the snapshot and the
  resolved graph have them → the agent ships the WAV → the Preview plays it → edit sketch, undo, clean up),
  `graph-attachments.spec.ts`, `server-assets.spec.ts` (security against real Chromium), `sketch.spec.ts`,
  `sketch-keys.spec.ts`, `sketch-tools.spec.ts` (an independent PNG decoder);
* template: `runtime.test.ts` (`ctx.attachment`, prototype safety), `compile-procedure.test.ts` (the real
  example compiled with the documented commands: the embed ships byte for byte, the sketch never; a replaced
  embed is swept), `example-assets.test.ts` (the seeded sketch parses with zero warnings and re-serializes
  byte for byte), `seed.test.ts` (hints, drop mapping, zero attachment diagnostics).

## 13. Cloud mode *(M7 — implemented; first deployment pending)*

One halugraph deployment for many artists, on the internet. They sign in with GitHub, get their own isolated
workspace, and use the same web UI as locally. The first deployment is **ornio** (`ornio.nilware.io`: Ubuntu
24.04 aarch64, Jetson kernel 6.8-tegra, 12 cores, 29 GB RAM shared with the GPU, ext4 root without quotas,
Docker, Apache with other vhosts on 80/443). It is reached as **`https://halugraph.com`** through Cloudflare.
Previews are served from a **preview domain** (`preview_domain`, §13.7), which should be a second registrable
domain. Published sites are served from a **publish domain** (`publish_domain`, §13.13), a third registrable
domain. Local mode (§5) is unchanged; cloud mode is a second way to run the same product.

Cloud mode runs on **Linux only**. The `process` backend (development and tests) also runs on macOS. On
Windows, `halugraph-cloud` exits 1 with `halugraph-cloud: cloud mode runs on Linux only (spec §13)` (pure
check `cloudPlatformProblem(platform)` in `src/shared/cloudNames.ts`, tested on every OS).

**Security stance.** Cloud mode gives every user code execution on the host by design (terminals, agents,
npm, generated apps). Every workspace is treated as hostile, and four invariants hold, each with tests
(§13.11):

1. **Nothing privileged touches what a workspace controls.** No process outside a workspace opens, walks,
   renames, deletes, executes or `connect()`s a path inside a user's volume, runs git on a user's repository,
   or serves bytes from a workspace as active content on the main origin (published sites are served from the
   gateway's own copy, on the publish domain only, §13.13; *(M7, zip)* a project's `.zip` streams from the workspace
   to its owner's browser as an attachment, which the gateway neither parses nor lets render, §13.15). Host-side operations on user data
   are block-level (the image file) and `statfs` only. Everything a workspace sends (HTTP, WebSocket frames,
   bundles, exit codes) is attacker-controlled input.
2. **No secret enters a workspace** that is not the user's own: no GitHub token, no session cookie, no
   operator or model API key, no other user's data.
3. **The internet-facing process has no host privileges.** Docker, loop devices, the firewall and the GitHub
   App key are reachable only through `wsd` (§13.1), which has no network listener and a fixed set of verbs.
4. **Every resource is bounded by the kernel** (cgroups, one fixed-size filesystem per user, a firewall),
   not by halugraph counting.

M7 is for **invited users** listed in the ACL. The shared vendor kernel is the residual risk: open sign-up
needs the `runsc` (gVisor) runtime (§13.4) and a new security review.

### 13.1 Architecture

```
browser ─https─▶ Cloudflare (halugraph.com, *.<preview_domain>, <login>.<publish_domain>; Full (strict); Authenticated Origin Pulls)
                     │ https + the operator's origin-pull client certificate
                     ▼
              Apache on ornio (vhosts halugraph.com, *.<preview_domain> and <publish_domain>, *.<publish_domain>; Cloudflare Origin CA certificates)
                     │ HTTP + WebSocket over unix:/run/halugraph/gateway.sock (www-data may connect)
                     ▼
   gateway — halugraph-cloud gateway   (halugraph-gateway.service; user halugraph, NOT in the docker group)
   login · ACL · sessions · dashboard · the UI's files · routing · response policy · previews · published sites · operations · audit
        │ JSON over unix:/run/halugraph-wsd/wsd.sock               │ HTTP + WebSocket over TCP to the workspace's
        ▼ (fixed verbs)                                            │ IP:7070, header x-halugraph-workspace-key
   wsd — halugraph-cloud wsd   (halugraph-wsd.service; root; no network listener)
   Docker Engine API · loop images · statfs · firewall · GitHub App key · push / pull jobs
        │ creates / stops                                          │
        ▼                                                          ▼
   workspace container hlg-ws-<n>   network hlg<n> (one /28 per workspace), host uid 2000000+n,
   /home/artist = the user's own 50 GiB ext4 image
     supervisor — halugraph-cloud workspace, 0.0.0.0:7070 in the container's own network namespace
       ├ /control/*       project lifecycle, activity, usage, bundles
       ├ /p/<slug>/*  ──▶ 127.0.0.1:<port>   project server (the §5 server, hosted)  agent socket, MCP, terminals
       └ /pv/<slug>/* ──▶ 127.0.0.1:<pport>  its preview listener (§5.3)
     terminals, agents (claude / codex / opencode), git, npm, compiles, the MCP relay — all inside the container
   job container hlg-job-<n>-<k>   one per push / pull / import; no volume; token on stdin; removed afterwards
```

* **Entry points.** A second binary, `bin/halugraph-cloud.js` → `src/cloud/cli.ts`, bundled as
  `dist/server/cloud.mjs` (package.json `bin.halugraph-cloud`). It is not a `halugraph` subcommand, because
  `halugraph cloud` already starts the project in `./cloud` (§5.1). Subcommands: `gateway`, `wsd`,
  `workspace` (the supervisor), `project-server` (internal), `doctor`, `acl check [file]`,
  `users {list,revoke,rebind,retire}`, `workspaces {list,stop,stop-all}`, `volume {check,shrink}`,
  `audit verify`, `dev` (§13.11). Every subcommand takes `--config <cloud.yaml>` (default
  `/etc/halugraph/cloud.yaml`) except `workspace` and `project-server`.
* **The gateway** owns everything web-facing: login, the ACL, sessions, the dashboard, the UI's static files,
  the public pages (§13.14), routing, the response policy, preview hosts, operations (push, pull, import,
  workspace start), rate limits and the audit log. It runs as the system user `halugraph`, which is **not** in the `docker` group, and it
  never runs user code. It reaches a workspace only over TCP to the address `wsd` returned, and it asks `wsd`
  for everything else.
* **wsd** is the only privileged component: root, with no network listener. The gateway reaches it on
  `/run/halugraph-wsd/wsd.sock` (directory `0750 root:halugraph`, socket `0660`); host-only verbs (marked
  *admin* below) are served only on `/run/halugraph-wsd/admin.sock` (`root:root 0600`), which the CLI on the
  host uses (`users retire`, `volume …`), never the gateway. One request per connection, closed after the answer: one JSON line
  in; for a push job the bundle follows in frames (`[u32 big-endian length][bytes]`, ≤ 1 MiB each, ended by
  a zero-length frame, ≤ 2 GiB in all); one JSON line out (`{ok:true, …}` / `{ok:false, error, code?}`); a
  pull / import answer `{ok:true, outcome, bundleBytes}` is followed by exactly `bundleBytes` bytes. Every argument is a number or an id `wsd` issued itself; the caller never
  passes a path, an image name or a Docker option. Verbs:

  | verb | does |
  |---|---|
  | `ping` | `{ok, version, protocol: 3, maintenance: [{seq, verb, since, running}], stopping?}` — the host volume verbs under way (`running: false` while queued behind the user's lock); `release.sh` asks it |
  | `ensure_workspace {user, seq, login, name?, limits, version}` | creates the image if needed, checks and mounts it, (re)creates the network (with the bandwidth caps of `limits.netDownMbit` / `netUpMbit` when given, §13.4 Resources) and the container; → `{ip, port, key, startedAt, version, volume?: {created?, grownToGb?}}` (the gateway audits the volume events) |
  | `stop_workspace {user, reason}` | stops the container (SIGTERM, 10 s, SIGKILL), removes it and its network, unmounts the image |
  | `stop_all {reason}` | every workspace, in parallel (used at host shutdown) |
  | `status` | running workspaces `{user, ip, port, startedAt, version, memoryBytes, cpuPercent}` |
  | `usage {user}` | `statfs` of the mount → `{bytesUsed, bytesTotal, inodesUsed, inodesTotal}` |
  | `grow {user, gb}` | *admin*: grows the image online (§13.5) |
  | `volume_check {user, repair, stop?, hours?}` / `volume_shrink {user, gb, stop?, hours?}` | *admin*: `e2fsck -f -n` / `-f -y`, or the shrink of §13.5, on a stopped workspace's image; while one runs, `ensure_workspace` for that user answers `maintenance` (its own code; `busy` means try again soon: no free /28, a mount still busy, the connection cap, wsd stopping) — wsd's per-user lock covers both; `hours` (1–168, default 24) bounds each long command |
  | `job {user, kind, repo, branch, token…}` + stream | runs one push / pull / import job (§13.8) |
  | `firewall_check` | `{ok:true, complete, missing[], blockedHosts?}` — `blockedHosts`: each name of `firewall.extra_blocked_hosts` with the addresses dropped now (§13.4 Network) |
  | `retire {user}` | *admin*: stops the workspace and moves the image to `retired/<n>-<yyyymmddThhmmssZ>.img` → `{retiredAs}` (docker backend only; refused while the user may still sign in; audited as `volume-retired` through a host-audit record the gateway writes) |

  `wsd` talks to Docker through the Engine API on `/var/run/docker.sock` (plain HTTP over the socket, no
  client library, never the `docker` CLI). It runs `fallocate`, `mkfs.ext4`, `e2fsck`, `losetup`, `mount`,
  `umount`, `resize2fs` and `iptables` with fixed argv (no shell). It never connects to a workspace, and it
  **never runs `docker exec`** (runc's exec-time CVE class, e.g. CVE-2019-5736, CVE-2024-21626). It checks
  every argument again as if the gateway were compromised: limits within `limits_max`, `tmpBytes` within
  `tmp_gb` and the memory limit, logins against `LOGIN_RE`, branches with `isValidBranchName`. It keeps the
  user ↔ number binding (a user keeps one number, a number belongs to one user) and the last usage of stopped
  workspaces in `<dirname(store.images)>/wsd-state.json` (root 0600).
* **A workspace** is one Docker container per user (§13.4), started on demand and stopped when idle. Users
  never share a container, a volume, a network, a uid or a process.
* **The supervisor** (`halugraph-cloud workspace`) runs inside the container as the user. It listens on
  `0.0.0.0:7070` (docker) or `127.0.0.1:0` (process; it prints `{"ready":{"port":N}}` as its first stdout
  line). Every request must carry `x-halugraph-workspace-key` equal to the key in `/run/halugraph/workspace.key`
  (32 random bytes, base64url, new for every start, written by `wsd` and mounted read-only; process backend:
  a 0600 file in the user's run folder). The comparison is constant-time; a wrong or missing key gets 403
  and the connection is closed. The key's only power is reaching this one workspace, which its own code can
  do anyway; it keeps host processes and misrouted traffic out. The supervisor:
  * creates projects (`halugraph init` in `~/projects/<slug>`, or a clone of a configured template: §13.8 New
    project from a template), renames them (stopping the project server first), moves them to the trash (`~/.halugraph-trash/<slug>-<yyyymmddThhmmssZ>/`, purged after 7 days or
    by "Empty trash"); projects are the folders `~/projects/*/` with a `.hlg` file, so a project made in a
    terminal appears in the dashboard;
  * starts at most `max_running_projects` project servers and stops them;
  * proxies `/p/<slug>/…` to the project server and `/pv/<slug>/…` to its preview listener, setting
    `Host: 127.0.0.1:<port>` (the browser's `Origin` passes through: the API admits the public origin, the
    preview listener the project's public preview origin, §5.3);
  * reports activity (§13.4) and a per-project size breakdown (display only, a walk at most every 10 min);
  * makes and imports git bundles for jobs (§13.8);
  * on SIGTERM stops every project server (`POST /api/shutdown`, ≤ 3 s each, in parallel) and exits.

  Flags: `--listen <host:port>`, `--key-file` (default `/run/halugraph/workspace.key`), `--home`,
  `--max-running-projects <n>`, `--user-id` / `--login` / `--name` / `--public-host` (for the first-start
  `~/.gitconfig`; wsd
  never writes into a volume), `--skel <dir>` / `--no-skel` (default `/etc/skel`), and `--exit-with-stdin`
  (process backend only). Control answers are JSON (`GET /control/projects` → `{projects: […]}`); refusals
  carry `code`: `too-many-projects` (with `running`), `running-elsewhere` (with `pid`), `not-running`,
  `exists`, `not-found`, `start-failed`, `bad-request`, *(M7, zip)* `cancelled`, `busy`, `upload-missing` (§13.15),
  and the `GitErrorCode`s passed through from a pull (`dirty`, `merge-conflict`, `not-a-project` …). The supervisor
  never normalises the path after `/p/<slug>` or `/pv/<slug>` (a normalising hop would expose `/control/*`). In
  usage, `bytes` is the whole project folder and `compilesBytes` the part under `agents/compiles`; its own activity
  covers create, import, rename, trash and empty trash, and a running compile counts as now.
* **A project server** is the §5 server for one project, started by the supervisor as
  `node /opt/halugraph/dist/server/cloud.mjs project-server <spec.json>`, which calls
  `startServer({ root, host: '127.0.0.1', port: 0, previewPort: 0, open: false, uiDir: null,
  allowOrigins: [publicOrigin], maxAttachmentMb, hosted })`. `project-server <spec.json> [--exit-with-stdin]`
  prints one line on stdout: `{"ready":{"port","previewPort","terminalToken"}}`, or
  `{"alreadyRunning":{"pid","url"}}` with exit 3, or `{"error":{"message","hint"?}}` with exit 1; the spec file
  (0600, in a private temp folder) is removed once the server is ready. **Hosted mode**
  (`StartOptions.hosted`) changes only this:
  * `ProjectInfo.hosted` (`HostedInfo`) is published;
  * `ProjectInfo.previewBaseUrl` is the project's public preview URL (§13.7) and `hosted.localPreviewBaseUrl`
    the preview listener inside the workspace, which the API listener's `/preview*` redirect and the agent texts
    use (§13.7 Preview access); the preview 404 page links to `hosted.publicUrl`;
  * `hosted.publishUrl` is the project's would-be published address while the user may publish (§13.13
    `HostedInfo.publishUrl`; the App node's link previews use it); a running project server keeps the value it
    started with;
  * `POST /api/git/pull` also accepts a bundle file as its source (§13.8), from a loopback peer only;
  * the Codex launch line adds `--sandbox danger-full-access` unless `codex_sandbox: native` (§13.4), and a
    found Codex gets the hint `codex login --device-auth` while its `auth.json` is missing; *(OpenCode)* a found
    OpenCode gets the hint `opencode auth login` and starts without the first prompt while no model is set up
    (§11.6) — its launch line is otherwise unchanged.

  Everything else is unchanged: `ProjectInfo.url` stays `http://127.0.0.1:<port>/`, and `HALUGRAPH_URL`,
  `instance.json`, the python client and the MCP relay use it inside the container; the agent socket, the
  terminal token and MCP work as locally. If a project is already running because someone started it from a
  terminal (exit code 3, §5.2), the supervisor answers 409 "already running from a terminal (pid N) — stop it
  with `halugraph stop ~/projects/<slug>`".
* **A job container** (§13.8) is created by `wsd` for one push, pull or import and removed afterwards.
* **Backends.** `docker` (production) and `process` (development and tests: the supervisor is a plain child
  process of the gateway, `plain-dir` volumes, jobs run as child processes; no isolation). `process` refuses
  to start (both when cloud.yaml is parsed and in `startGateway` itself) unless `insecure_dev: true`, the
  gateway listens on loopback TCP only, and `github.api_url` is not
  `https://api.github.com` (only the fake GitHub, §13.11). With `process` there is no `wsd`: the gateway
  uses an in-process stand-in with the same verbs (`src/cloud/wsd/local.ts`).

* **wsd details.** `status` answers `[{user, seq, endpoint:{host, port, key, startedAt, version},
  memoryBytes, cpuPercent}]` (the key, so a restarted gateway can re-attach). `volume_check {user, repair,
  stop?}` → `{seq, outcome: clean | repaired | failed, output}` (the first 64 KiB and the last 192 KiB of a
  long output); `volume_shrink {user, gb, stop?}`; `stop: true` lets wsd stop a running workspace first
  under the same lock. Workspace numbers are 1 … 999 999. `wsd-state.json` fails closed: a damaged or
  unreadable file is kept as it is and blocks every new binding, start and job (code `failed`, naming the
  file) while `stop_workspace` and `status` keep working from the containers' labels; a missing file is
  rebuilt from the workspace containers' and networks' labels (test labels excluded); a number whose image
  exists without an owner on record is refused. `stop_workspace` for a user without a binding stops the
  containers labelled with that user (never test ones). At its start wsd kills and removes job containers
  an earlier wsd left (`job-interrupted` in its journal); how it stops is in "Stopping wsd" below. An unhandled rejection is
  logged, never fatal. Commands keep the first and the last MiB of their output (never killed for output)
  and get SIGTERM, then SIGKILL after 30 s, on timeout. A job is refused with `cloud-firewall-missing`
  while the firewall is incomplete.
* **Stopping wsd.** On SIGTERM (systemd sends it to wsd only: `KillMode=mixed`, `TimeoutStopSec=6h`),
  SIGINT or an uncaught exception, wsd stops listening on `wsd.sock`; `admin.sock` stays and answers only
  `ping` (the maintenance rows and `stopping: true`), and any other request line is refused (`busy`, "wsd is
  stopping"); maintenance not yet running is called off; running maintenance is waited for (the journal says
  what it waits for; a `resize2fs` cut short corrupts the volume) while the 60 s firewall loop keeps running;
  then running jobs end (tokens revoked), both sockets close and the commands of in-flight requests get
  SIGTERM. Exit 0 (1 after an uncaught exception; systemd restarts it). A unit stop (release, restart, stop)
  waits up to `TimeoutStopSec=6h`; a host reboot or poweroff does not — systemd's `reboot.target` /
  `poweroff.target` force the shutdown after 30 min (`JobTimeoutSec=30min`, `*-force`) and kill `resize2fs`
  with everything else. Do not reboot while `ping` lists maintenance (`doctor` warns); cutting a repair short
  is the operator's call, and an interrupted shrink needs `volume check <login> --repair`.
* **Supervisor details.** A target under `/p/` or `/pv/` whose slug part is not a slug answers 400 and is
  never routed to `/control/*`; control routes are matched on the raw path, and a backslash, a `%`-escape,
  a `#`, an empty segment, a dot segment or an absolute-form target in the path answers 400 (the query may
  hold escapes). The trash is purged by the time in each entry's name; a `~/.halugraph-trash` that is not a
  real folder is never followed (moving a project to the trash then answers 409). A `~/projects` that is not
  a folder (or a link to a folder inside the home) is moved aside to `~/projects.broken-<stamp>` and
  recreated, so the supervisor always starts. Leftovers of an earlier run (expired trash, staging folders
  `~/projects/.import-*` / `.creating-*`, old `~/.halugraph-tmp/bundle-*`) are listed before it listens and
  removed in the background afterwards. Bundles for pull and import are saved in `~/.halugraph-tmp/bundle-*/`
  (0700, on the home volume: the `/tmp` tmpfs is smaller than a bundle may be; a full volume → 507 `full`).
  With the process backend a workspace (never a job) also inherits `HALUGRAPH_AGENT_PATH`, the
  `HLG_FAKE_*` variables of e2e/fake-agents (*(OpenCode)* `HLG_FAKE_OPENCODE_VERSION` too) and *(OpenCode)* the
  OpenCode guards of §11.9 (`OPENCODE_DISABLE_AUTOUPDATE`, `OPENCODE_DISABLE_MODELS_FETCH`,
  `OPENCODE_CONFIG_CONTENT`; the harness sets them in place of the developer's own) — never a model sign-in
  (`WORKSPACE_ENV_PASSTHROUGH`).

### 13.2 URLs and routing

| URL | what |
|---|---|
| `https://halugraph.com/` | landing page (what halugraph is, the editor screenshot, one sign-in link; indexable, §13.14); signed in → 302 `/<login>/` |
| `GET /_/auth/login?return=<path>` | starts the GitHub login (§13.3) |
| `GET /_/auth/callback` | the GitHub callback |
| `GET /_/signin?return=<path>` | *(`auth: password`)* the sign-in page (the dashboard build) |
| `POST /_/auth/password` | *(`auth: password`)* JSON `{login, password, return?}` → a new session (§13.3 Password sign-in) |
| `POST /_/api/logout` | JSON; ends the session (there is no GET logout) |
| `/_/api/…` | the gateway's JSON API (`src/shared/cloudApi.ts`); identity from the session only. *(M7, zip)* Two answers are not JSON: `GET /_/api/downloads/<token>` answers a `.zip`, and `PUT /_/api/operations/<id>/upload` takes one (§13.15) |
| `GET /_/preview-handoff?id=&h=&r=` | the preview hand-off's main-site step (§13.7 Preview access) |
| `POST /_/api/preview-handoff` | the Preview panel's completion of a hand-off → `{url}` |
| `/_/ui/<version>/…` | the project UI's static files, served by the gateway from its own install; immutable |
| `/_/dash/…` | the dashboard's static files (`dist/dashboard`); immutable |
| `/_/admin/` | admins only (else 404) |
| `GET /_/health` | `{ok, version}`, no login, `no-store` |
| `GET /robots.txt`, `GET /sitemap.xml` | for crawlers (§13.14); no login |
| `GET /favicon.svg`, `/favicon.ico`, `/apple-touch-icon.png`, `/apple-touch-icon-precomposed.png` | the halugraph mark (§13.14) |
| `GET /_/og/editor-<16 hex>.png` | an editor screenshot of this release, for link previews and the landing page; named by its content, immutable (§13.14) |
| `/<login>/` | the dashboard: projects, usage, push targets, sessions, preview links |
| `/<login>/<slug>/` | the project's web UI (§13.6); its API at `/<login>/<slug>/api/…`, its WebSockets at `/<login>/<slug>/ws` and `/<login>/<slug>/ws/terminal/<id>` |
| `https://<preview-id>.<preview_domain>/preview/<build>/` | the previews of **one project**, for its owner only (§13.7) |
| `https://<login>.<publish_domain>/` | the user's default published site; with no default, an index of the user's published projects; with nothing served, 404 (§13.13) |
| `https://<login>.<publish_domain>/<slug>/…` | the published project `<slug>` of that user (§13.13) |
| `https://<publish_domain>/…`, `https://www.<publish_domain>/…` | 302 to `<public_url>/`, the path dropped (§13.13) |

* **Reserved prefix.** Every gateway-owned path starts with `/_/`. A GitHub login is never `_`, so no user
  can shadow these paths.
* **`<login>`** is the user's current GitHub login in lower case (`isValidLogin`: letters, digits, single
  hyphens, an optional `_<suffix>` for managed accounts, ≤ 39 + suffix). `/<Login>/…` → 301 to lower case.
* **`<slug>`**: `^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`, not a Windows device name (`portableNameProblem`),
  unique per user. The project folder is `~/projects/<slug>/`.
* **Trailing slash.** `/<login>/<slug>` → 301 to `/<login>/<slug>/`. A deeper path without a file extension
  that is not `api/…`, `ws` or `ws/terminal/…` → 302 to `/<login>/<slug>/` keeping the query (as locally,
  §5.4: the UI resolves its URLs from the page's folder, so it is only ever served at the project root).
* **Parsing.** The gateway parses the path with the WHATWG URL parser (`parseCloudPath`). A first or second
  segment containing `%2f`, `%5c`, `\`, `%00`, or a dot segment (also `%2e`) → 400.
* **Access.** Only the owner may open `/<login>/…`; this is decided before any workspace is started or
  contacted.
  * Signed in as someone else, admins included: the same 404 page for every path (names do not leak).
  * Signed out: page requests → 302 `/_/auth/login?return=<path>`; API requests → 401
    `{error:'signed out', hint}`; WebSocket upgrades → 401.
* **Hosts.** `halugraph.com` (the host of `public_url`), `^[a-z2-7]{16}\.<preview_domain>$` and, while publishing
  is on, `<login>.<publish_domain>` (one label, §13.13); `www.` + the public host → 301 to it; the publish domain
  itself and its `www.` → 302 to `public_url`; anything else → 421 with `Connection: close`. Every answer of the
  public host except §13.14's public ones carries `X-Robots-Tag: noindex, nofollow`.
* On a preview host every `/_` path is the gateway's (`/_/preview-auth`, `/_/preview-denied`); nothing there is
  proxied. So is `/robots.txt`: the same file that disallows everything, for every visitor and every id (§13.14
  Preview hosts).

### 13.3 Login, ACL and sessions

* **Two ways to sign in**, chosen by `auth:` in cloud.yaml: `github` (the default; the GitHub App below) or
  `password` (a password file, for demos — "Password sign-in" below). One at a time: the ACL's entries are
  of that kind only.
* **One GitHub App** (created by the operator; it does login and push):
  * callback URL `<public_url>/_/auth/callback` (exactly one); "Expire user authorization tokens" on;
    "Request user authorization during installation" off; webhook inactive; Device Flow off;
  * permissions: Repository → **Contents: read and write**, Metadata: read. No organization or account
    permissions. "Any account" may install it.
* **Login flow.**
  * `GET /_/auth/login[?return=<path>]` creates a login record: `state` (32 random bytes), a PKCE
    `code_verifier` (64 random bytes, `S256`), `return` (only a path starting with `/`, not `//` or `/\`, no
    control characters; else `/`), expiry 10 minutes. It sets `__Host-halugraph-login=<record id>; Secure;
    HttpOnly; SameSite=Lax; Path=/; Max-Age=600` and redirects to
    `<github.web_url>/login/oauth/authorize?client_id=…&redirect_uri=…&state=…&code_challenge=…&code_challenge_method=S256&allow_signup=false`.
    `redirect_uri` is a constant derived from `public_url`, never from a request header.
  * The callback requires the login cookie, an unexpired unused record and a constant-time `state` match;
    an `error` parameter from GitHub (the user cancelled, the app was suspended) answers 403 "Sign-in
    cancelled", audited `login-refused` with reason `github: <error>`. It deletes the record (single use), exchanges `code` with the `code_verifier`, and
    reads `GET /user` (numeric `id`, `login`, `name`, `avatar_url`).
  * The resulting user access token (8 h) is kept **in memory only**, attached to the new session, and used
    for push targets (§13.8). It is never written to disk; the refresh token is discarded. After a gateway
    restart, or after 8 h, an action that needs it sends the user through a one-click re-authorization (no
    consent screen for an app the user already authorized).
* **Identity is the numeric GitHub id.** `data_dir/users/<id>/profile.json` binds id ↔ login at the first
  login and holds the user's sequence number `n` (assigned once, never reused; it names the uid, the image
  and the network). A login whose profile is bound to another id is refused (`cloud-login-rebound`, audit)
  until `halugraph-cloud users rebind <login>`, which parks the old profile's login as `_unbound-<id>` (it
  matches no URL and no login) and ends its sessions (it prints how many published sites the old holder has, and
  refuses without `--yes` when there are any or it cannot count them: the login is also their host, §13.13
  Logins); that account gets its login back at its next sign-in,
  with its data and number. A GitHub rename (same id, new login) updates the profile and
  the user's URL; an ACL entry that names only the old login no longer matches (denied until the ACL is
  updated).
* **The ACL** (`acl:` in `cloud.yaml`, default `/etc/halugraph/acl.yaml`) is **re-read on every login
  attempt**, and also whenever its `(dev, ino, size, mtime, ctime, mode, uid)` changes (checked every 10 s).
  * It is valid only when it is a regular file of at most 1 MiB, owned by root and not writable by group or
    others; it parses as YAML under a strict schema (unknown keys, duplicate keys, the same user twice by
    case-insensitive login or by id → invalid); every `role` is `admin` or `user`; every admin has an `id`;
    every limit is within `limits_max` of `cloud.yaml` (out of range → invalid, never clamped).
  * An invalid ACL denies every login (`cloud-acl-invalid`, logged with the parse error and the file's
    SHA-256); it never falls back to "allow". Existing sessions keep the last valid ACL until a valid one
    loads, and the admin page shows the error. `halugraph-cloud users revoke <login>` works even then.
  * `halugraph-cloud acl check [file]` validates and prints the parsed list or the error with line:column.

  ```yaml
  # /etc/halugraph/acl.yaml — root:halugraph 0640
  version: 1
  users:
    - github: skmp
      id: 1234567          # numeric GitHub id; required for admins, recommended for everyone
      role: admin          # admin | user (default user)
    - github: some-artist
      quota_gb: 100        # overrides of cloud.yaml `limits`, within `limits_max`
      memory_gb: 8
  ```

  An entry with `id` matches only that id (a different login for that id is refused,
  `cloud-acl-id-mismatch`); an entry without `id` matches the login case-insensitively. Overridable limits:
  `quota_gb`, `cpus`, `memory_gb`, `pids`, `max_projects`, `max_running_projects`, `net_down_mbit`, `net_up_mbit`
  (the bandwidth caps of §13.4, whole Mbit/s). Entries of both kinds may also
  say `publish: true` or `publish: false` (a boolean; anything else makes the file invalid): who may publish,
  with `publishing.access` (§13.13 Who may publish).
* **Password sign-in** (`auth: password`, meant for demos: no GitHub App, no GitHub account needed).
  * **The password file is the ACL.** Its entries name a `login` and an optional `password` hash instead of
    `github` / `id` (an entry of the other kind makes the file invalid, with line:column and what to write
    instead); logins follow `LOGIN_RE` (they become URLs) and are unique case-insensitively. An entry without
    a hash is valid, but that user cannot sign in until `acl passwd` sets one. With `auth: password` the file
    must also not be readable by others (`mode & 0o004` → invalid). It is re-read on every sign-in attempt.
    No ACL error quotes source text that may be a password: the YAML library's messages pass only when they
    quote nothing (others get fixed texts that keep line:column: a block scalar header with extra characters,
    a `%` directive, a bad escape, text the lexer cannot read), and a login or github value that is not one
    plain word is not shown.

    ```yaml
    # /etc/halugraph/acl.yaml — root:halugraph 0640 (auth: password)
    version: 1
    users:
      - login: alice
        password: scrypt$32768$8$1$<salt base64>$<hash base64>
        role: admin
      - login: bob
        password: scrypt$32768$8$1$<salt base64>$<hash base64>
        quota_gb: 20
    ```

    (`deploy/ornio/acl-password.yaml` shows the format; its placeholders make a file invalid, so it is never
    installed as is.)
  * **Hashes** are scrypt (`node:crypto`): `scrypt$<N>$<r>$<p>$<salt>$<hash>` = scrypt(NFC(password) as UTF-8,
    salt, 32, {N, r, p}), a 16-byte salt and a 32-byte hash in standard base64; made with N = 32768, r = 8,
    p = 1; accepted when N is a power of two from 2^14 to 2^20, r 8–16, p 1 and at most 256 MiB of scrypt
    memory per check (128 · N · r), else the file is invalid.
  * **`halugraph-cloud acl passwd <login> [--role admin] [--file <acl.yaml>]`** adds the user or sets the
    password: it asks twice without echo on a terminal (otherwise it says so on stderr and reads one line from
    stdin), refuses passwords under 8 characters, over 1024 bytes or with control characters, never edits an
    ACL that is invalid now or of the other kind (and never the installed ACL under `auth: github`; `--file`
    edits a draft), asks for the password only once the edit is known to work, keeps the file's comments and
    owner, writes 0640 (narrowing a wider mode) atomically, refuses a symbolic link and a file changed
    meanwhile, and creates a missing file 0640. It needs a loadable cloud.yaml; `halugraph-cloud acl hash`
    (a hash for a password read the same way) does not. `acl check` prints the kind and never a hash.
  * **Signing in.** With `auth: password`, `GET /_/auth/login?return=<path>` answers 302 to
    `/_/signin?return=<path>` (without the parameter when the path is `/`; no record, no cookie); `/_/signin`
    (GET / HEAD, no session needed, only with `auth: password`) serves the dashboard build under its CSP,
    whose sign-in screen (which names its own host as the only one that asks for the password: "halugraph asks
    for your password only on <host>.", §13.13 phishing) posts JSON `{login, password, return?}` to `POST /_/auth/password` — the JSON-only
    rule, exact Origin and Fetch Metadata apply, so no other site can post it. With `auth: password`
    `GET /_/auth/callback` does not exist (404); with `auth: github` neither does `POST /_/auth/password`.
    The body: strings only, login ≤ 100 characters, password ≤ 1024 bytes (else 400). Success → a **new**
    session (§13.3 Sessions; a session of another user at that browser ends first), 200 `{redirect}` (the
    validated `return`, else `/<login>/`; `return` never points under `/_/auth` or `/_/signin`). Failures are
    JSON `ApiError`s: an unknown login, a wrong password and an entry without a hash all answer the same 401
    `cloud-password-wrong` "Wrong login or password" after the same work (an unknown login is checked against
    a dummy hash with the ACL's usual parameters), so logins cannot be probed; 429 `cloud-rate-limited`; 503
    `busy` (Retry-After 2); 503 `cloud-acl-invalid`; 403 `cloud-acl-denied` (a standing `users revoke`); 403
    `cloud-login-rebound` (the login belongs to a GitHub profile); 503 `cloud-profile-damaged`, 503
    `cloud-store-full`; 503 "Sign-in is unavailable" when `login-succeeded` cannot be audited (the session is
    ended again). The dashboard shows a 401 always as "Wrong login or password".
  * **Limits.** Every attempt takes a token from the login limits of §13.3 per address and network (refused:
    429, not audited); a successful sign-in gives them back, so a workshop behind one address is not locked
    out by its own sign-ins. Failed attempts are limited per login *and* network (10 per 10 min per login from
    one IPv6 /56 or IPv4 /24) and per login overall (100 per 10 min): one address can lock itself out of a
    login, never the login for everyone. Each attempt reserves its failure token before the check (concurrent
    guesses cannot exceed the limit); a success or an invalid ACL gives it back (a busy refusal takes none).
    Successful sign-ins are limited too: 20 per 10 min per login (reserved just before the check, given back
    when the check fails or never runs; spent: 429 `cloud-rate-limited`, Retry-After 30 s, audited without an
    actor as "too many sign-ins for <login | an unknown login>"). This is the one answer that tells a login
    apart from an unknown one — only for a login that already signed in 20 times in 10 min, accepted for
    demos. With it the address refund cannot make right-password sign-ins unlimited. Attempts are
    admitted to the checker — at most 2 at a time and 32 waiting, else 503 `busy` — before anything else
    (the ACL reload included; concurrent reloads are one), because each check costs ~100 ms of CPU and 32 MiB
    of memory. The gateway runs with `UV_THREADPOOL_SIZE=8` (the launcher sets it for `gateway` and `dev` only, never for
    what runs in a workspace; and the unit), so checks
    never hold up its file I/O. Passwords and hashes are never logged or audited.
  * **Identity.** A password user's profile has `source: 'password'` and the id 2^50 + n (n = the user's
    sequence number, the counter everyone's `seq` comes from: never reused), bound to the login at the first
    sign-in: removing a user and adding the same login later gives them their workspace back (the operator
    decides who a login is). `source: 'password'` ⇔ an id above 2^50, else the profile is damaged; a GitHub
    identity with an id ≥ 2^50 is refused. A password entry matches only password-range profiles and a GitHub
    entry only GitHub profiles, so switching `auth:` never lets old sessions of the other kind keep access; a
    sign-in of a login the other kind holds is `cloud-login-rebound`. Admins (`role: admin`), limits,
    revocation and sessions work as with GitHub. **Changing a password ends the user's sessions** (within the
    15 s of revocation; `session-ended`, reason `password-changed`). A `users revoke` marker stands until that
    user's own entry changes (or is removed and added back) — another user's `acl passwd` never lifts it, in
    either mode. A login that leaves the password file keeps the SHA-256 of its last hash (in the sweep's memory
    and `data_dir/gateway/password-seen.json`, 0600): added back with another hash it counts as a password
    change, even when both loads come between two sweeps; added back with the same hash it does not.
  * **What changes without GitHub.** Push uses the user's own git credentials inside their workspace
    (§13.8); with `auth: password` the gateway registers no git routes of its own: `/<login>/<slug>/api/git/*`
    is proxied to the project server like any API route, with every request and response check. `GET
    /_/api/github/repos`, `PUT /_/api/projects/<slug>/target` and `POST /_/api/projects` with `fromRepoId`
    answer 409 `not-available` "GitHub is not connected on this server" before anything else; `/_/api/me` has
    `auth: 'password'`, `githubAuthorized: false`, `githubInstallUrl: ''` and no targets; the dashboard hides
    "New project from GitHub" and push targets — a project is cloned in a terminal into `~/projects/<slug>`
    instead (it shows up in the dashboard). A password user's first-start `~/.gitconfig` email is
    `<login>@<public host>`. With `auth: password` the `github:` block of cloud.yaml may be left out (it becomes
    an inert block on `github.invalid`; a block given is still checked); the gateway loads only `session-key`
    (a client secret, in a file or in `HALUGRAPH_DEV_*`, is ignored); wsd ignores a loaded `github-app-key`
    with one log line and answers jobs `not-configured` (the process backend's local wsd too, without reading
    `HALUGRAPH_DEV_GITHUB_APP_KEY`); systemd drop-ins (`deploy/ornio/auth-password/<unit>.d/auth-password.conf`,
    an empty `LoadCredential=` that clears the unit's list — a missing credential file stops a unit, status
    243/CREDENTIALS — then the gateway's `session-key` again) let the units start without the GitHub
    credentials; `doctor` skips the GitHub App, OAuth and credential checks ("auth: password"), warns about an
    entry without a hash (naming `acl passwd`), fails on a malformed hash, and warns that password sign-in is
    meant for demos.
* **Revocation.** When a reload (or `users revoke`) removes a user, within **15 s** their sessions are
  ended, their WebSockets are closed with 4403, their running operations are cancelled, and **their
  workspace is stopped**, so no background process outlives the revocation. Their data stays.
  `users revoke <login>` writes a marker `data_dir/gateway/revocations/<id>.json`, which the gateway applies
  within 5 s (also while the ACL file is invalid). A marker is a **standing denial** until that user's own
  ACL entry changes after it (its fingerprint of login, id, hash, role and limits — and `publish`, only when the
  entry sets it, so an entry without the key keeps its fingerprint across the upgrade that brought it; removed and
  added back counts; another user's change never lifts it): every place the ACL is decided (login, every request, WebSocket rechecks, the
  5 s sweep, workspace starts) denies that id, and every sweep ends its sessions again and stops its
  workspace — a stop that failed or is still stopping is retried, and the audit says "stop failed,
  retrying" until wsd confirms. **Profiles**: the gateway refuses to start while any `profile.json` is
  unreadable, damaged or of a newer schema (naming each file); a profile that goes bad while it runs is
  skipped by every listing (logged) and treated as denied by id. While a profile whose login cannot be read
  exists (empty, garbage, truncated, unreadable), a sign-in that would bind a login anew (a first login, a
  rename) is refused with 503 "Sign-in is paused" (`cloud-profile-damaged`, logged and audited); a bad
  profile's readable number counts for the next one, and with `users/.seq` lost and a number that cannot be
  read, none is handed out. A sweep first ends the sessions of every denied id, then stops their
  workspaces side by side — at most one stop in flight per id, waited for at most 3 s (a stop that ends later
  is reported by the next sweep) — so one hung stop never delays another revocation. **The host CLI** (`users`, `audit`,
  `workspaces`, `volume`), when run as root, reads what needs root (the ACL, the credentials) and then drops
  to the data folder owner's uid / gid before it touches `data_dir`.
* **Refusals** are pages with these statuses: `cloud-login-state` 400; `cloud-acl-denied`,
  `cloud-acl-id-mismatch` and `cloud-login-rebound` 403; `cloud-acl-invalid`, `cloud-profile-damaged` and `cloud-store-full` 503;
  rate limited 429; GitHub's `error` parameter 403 ("Sign-in cancelled"); a GitHub failure 502. A login from a browser that holds another user's session ends that
  session first.
* **Sessions.**
  * Cookie `__Host-halugraph=<id>; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=<absolute_days>`; `id` = 32
    random bytes, base64url. Over plain http (development only) the names are `hlg_session` and `hlg_login`, without
    `Secure`.
  * Stored as `data_dir/gateway/sessions/<sha256(id)>.json` (the raw id is never stored): user id, created,
    last used (written at most every 5 min), IP, user agent (≤ 256 characters).
  * A **new** id at every login. Idle expiry 72 h, absolute 14 days, at most 20 sessions per user (the oldest
    ends).
  * Every request re-checks the session; every proxied WebSocket re-checks it every 60 s and is closed with
    4401 when the session ended.
  * A preview access cookie (§13.7) is bound to one session and ends with it; it is never listed as a session.
    `SessionStore.peek(publicId)` reads a session without touching it, for that check.
* **Logout** is `POST /_/api/logout` (JSON, the checks below). It ends the session, closes its WebSockets and
  answers with `Clear-Site-Data: "cache", "storage"`, so the next person at a shared browser sees no drafts
  or layout. "Sign out everywhere" (`POST /_/api/sessions/end-all`) ends every session of the user. The
  dashboard lists sessions with IP, `CF-IPCountry` and user agent.
* **Request checks** on the public host, before routing:
  * Mutating methods need `Origin` equal to the public origin; a missing Origin is refused (there are no
    non-browser clients on the public side).
  * Mutating methods need `Content-Type: application/json`. The exceptions: the raw asset upload
    `PUT …/api/assets` (§5.3's rule) and *(M7, zip)* the `.zip` upload `PUT /_/api/operations/<id>/upload`, whose
    type must be exactly `application/zip` (else 415: a form type can never upload; §13.15).
  * `Sec-Fetch-Site`, when present, must be `same-origin`, except a top-level navigation
    (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) to a page (`/`, `/<login>/`,
    `/<login>/<slug>/`), never to `/_/api/…` or `…/api/…`; and a frame navigation (`Sec-Fetch-Dest: iframe` or
    `frame`) to exactly `GET /_/preview-handoff` (§13.7 Preview access). A GET or HEAD of a public file
    (`/robots.txt`, `/sitemap.xml`, the icons, `/_/og/editor-<16 hex>.png`) is exempt from this rule: another
    site's page may show the picture (§13.14 Fetch Metadata and routing).
  * WebSocket upgrades need the exact Origin and a valid session.
  * `OPTIONS` → 405; no CORS headers, ever. A request with `Service-Worker: script` → 403.
  * The gateway reads only its own cookies (`__Host-` names over https) — on preview hosts the preview access
    and state cookies (`__Host-halugraph-preview`, `__Host-halugraph-preview-state`:
    `SameSite=None; Partitioned`, signed with keys derived from `session-key`, §13.7 Preview access). A preview
    subdomain cannot set or overwrite the main site's. A same-site preview (`preview_same_site: true`) can still
    toss enough cookies for the main domain that Apache (`LimitRequestFieldSize 16384`) or Cloudflare refuse the
    user's requests until the cookies are cleared — one more reason for a separate preview domain; previews never
    get `Clear-Site-Data` through (§13.7).
* **Rate limits** (429 with `Retry-After`): every per-IP bucket keys an IPv6 client by its /64 (an
  IPv4-mapped address as IPv4). Login starts and callbacks: 20 per 10 min per /64 or IPv4 address, and also
  per network — 200 per IPv6 /56, 1000 per /48, 200 per IPv4 /24 (a request takes a token from every level
  only when all have one, so a refused request costs nothing); a callback whose login record and state are
  valid takes only its /64 or IPv4-address token (its start took every level and the record is single use), so
  a user who got a start through can always finish; a callback that fails the state check (no login cookie,
  no unused record, a wrong `state`, no valid `code`) takes every level and, when one is spent, is answered
  429 and not audited. There is no
  global login bucket (one that strangers share, they can drain). Pending login records are capped per network
  (/64 50, /56 500, /48 2500, IPv4 address 50, /24 500) and at 10 000 in all — past a cap the oldest record of
  the busiest part of that network is evicted, so a flood never evicts another network's sign-in. Refused logins 5 per 10 min per GitHub id (beyond that 429, journal only, not audited); API
  50 requests/s per session (burst 200; also every proxied project API call); at most 32 open WebSockets per
  session (a count kept by the core) and at most 32 upgrades per minute per session (burst 32);
  unauthenticated 404s 120 per minute per IP; preview hand-offs and completions 30 a minute per session (burst
  30); published-site requests and answer bytes per IP and also per network, like login (§13.13 Serving);
  *(M7, zip)* downloads 20 an hour per user (burst 20, bucket `download`) and `limits.download_gb_per_day` (10 GB) of
  downloaded bytes per user, refilled evenly over 24 hours (bucket `download-bytes`, in MB: checked at the mint and
  charged as the stream sends, §13.15 *Slots and budget*); `.zip` uploads 10 an hour per user (burst 10, bucket
  `upload`). The client IP is
  `X-Halugraph-Client-IP` (set by Apache from `CF-Connecting-IP`, §13.9), used only for rate limits and the
  audit log, never for identity; a missing or unparsable value counts as the bucket `unknown`.
* **Admins** (`role: admin`, pinned by id) see `/_/admin/`: users, usage, running workspaces, host memory and
  disk, the ACL as loaded with its status, the audit log tail. They can end a user's sessions and stop a
  workspace. They can **not** open anyone's dashboard, project UI, terminals or files. Destructive actions
  (retire, grow, shrink, rebind) are CLI-only on the host.

* **Identity details.** The ACL is YAML 1.2 only (a `%YAML` directive other than 1.2 is an error at 1:1);
  `id` is a plain decimal whole number; overrides also have minimums (quota_gb ≥ 1, cpus ≥ 0.1, memory_gb ≥
  0.0625, pids ≥ 64, max_projects ≥ 1, max_running_projects ≥ 1, net_down_mbit / net_up_mbit ≥ 1). IPv4-mapped IPv6 addresses are keyed as
  IPv4. A sign-in at a browser that already holds a session ends it (another user's: `logout`; the same
  user's: `session-ended`, "replaced by a new sign-in at this browser"). Expired sessions are ended about once
  an hour. `users rebind` leaves `revocations/<id>.rebind.json`, a separate file, so a rebind never lifts a
  revoke. `users`, `audit verify` and `users retire` started as root read the ACL and the session key and
  open wsd's admin.sock first, then drop for good to the data folder's owner and check that root is gone.

### 13.4 Workspaces: isolation and limits

* **Docker prerequisites** (checked by `doctor`): Engine ≥ 25 (API ≥ 1.44); runc with the November 2025
  fixes (≥ 1.2.8, 1.3.3 or 1.4); cgroup v2 with the memory, pids, cpu and io controllers working (`docker
  info` MemoryLimit, SwapLimit, PidsLimit and CPUCfsQuota all true — otherwise limits are silently ignored,
  so this is a failure); AppArmor loaded. `userns-remap` is not required: it is daemon-wide and moves Docker's
  storage, which would break other containers on the host. `live-restore: true` is recommended (a dockerd
  upgrade then does not kill every workspace).
* **One container per user**, created by `wsd` through the Engine API. The equivalent `docker run`:

  ```
  docker run --name hlg-ws-<n> --runtime runc            # or runsc (gVisor) with docker.runtime: runsc
    --label org.halugraph.workspace=<github-id> --label org.halugraph.version=<version>
    --user <uid>:<uid>                                  # uid = uid_base (2000000) + n
    --cgroup-parent halugraph-ws.slice
    --network hlg-net-<n> --dns 1.1.1.1 --dns 9.9.9.9 --hostname workspace
    --read-only
    --tmpfs /tmp:rw,nosuid,nodev,size=<tmp_gb>g,mode=1777
    --tmpfs /run:rw,nosuid,nodev,noexec,size=16m,mode=0755
    --mount type=bind,src=/srv/halugraph/mnt/<n>,dst=/home/artist
    --mount type=bind,src=/run/halugraph-wsd/ws/<n>,dst=/run/halugraph,readonly   # workspace.key, passwd, group
    --cap-drop ALL --security-opt no-new-privileges=true --security-opt apparmor=docker-default
    --pids-limit <pids> --memory <memory_gb>g --memory-swap <memory_gb>g --cpus <cpus>
    --shm-size 256m --ulimit nofile=65536:65536 --ulimit core=0 --oom-score-adj 500
    --init --restart no --stop-timeout 10
    --log-driver local --log-opt max-size=5m --log-opt max-file=2
    --env HOME=/home/artist --env NVIDIA_VISIBLE_DEVICES=void
    halugraph-workspace:<version> halugraph-cloud workspace --listen 0.0.0.0:7070
      --key-file /run/halugraph/workspace.key --max-running-projects <n> --user-id <id> --login <login> [--name <name>]
      [--public-host <host>]                            # auth: password: the host of public_url (a password user's git e-mail)
  ```

  The run folder's `workspace.key` is `root:<uid> 0640`, `passwd` and `group` are `0644`; the group of 65534
  is `nogroup`, as on Ubuntu.

  * **Never used:** `--privileged`, `--device`, `--cap-add`, `--network host`, `--pid host`, `--ipc host`,
    `seccomp=unconfined`, `systempaths=unconfined`, the Docker socket or any other host socket, and **no
    mount destination inside `/home/artist`** (mount targets in a user-writable tree are the runc
    symlink-exchange class: CVE-2021-30465, CVE-2025-31133/52565/52881). Docker's default seccomp profile
    applies.
  * **The runtime is always named**: Jetson setups often make `nvidia` the default runtime, which exposes
    `/dev/nvhost-*` and host libraries.
  * **Own host uid per user**: `uid_base + n`. A shared uid would be uid 1000 — on ornio the operator, who has
    passwordless sudo — and users would share the per-uid kernel limits (inotify instances, processes). `doctor`
    checks that the range overlaps neither `/etc/passwd` nor `/etc/subuid`. `/etc/passwd` and `/etc/group` in
    the image are symlinks to `/run/halugraph/`, where `wsd` writes `root`, `nobody` and
    `artist:x:<uid>:<uid>:<login>:/home/artist:/bin/bash`.
  * **The image** `halugraph-workspace:<version>` (`deploy/workspace/Dockerfile`, versions pinned in
    `deploy/workspace/versions.env`): Ubuntu 24.04 by digest, Node 22 from nodejs.org (checksum-verified),
    git, python3 + venv, build-essential, ripgrep, `claude`, `codex` and *(OpenCode)* `opencode` (npm
    `opencode-ai`, `OPENCODE_VERSION`; its install script must run — it picks the platform's native binary, about
    185 MB on arm64 — and the build checks `opencode --version` prints exactly the pin, run with a throw-away
    `HOME`; the pin must be one of `OPENCODE_CHECKED_VERSIONS`, a test — so a pin bump needs a passing opt-in run
    first) at pinned versions, Playwright
    (`@playwright/test` at `PLAYWRIGHT_VERSION`, globally, with Chromium, Firefox and WebKit and their system
    libraries in `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`: read-only, shared by every workspace, never in a
    user's volume; `HALUGRAPH_PLAYWRIGHT_VERSION` names the version, so a project that installs
    `@playwright/test@$HALUGRAPH_PLAYWRIGHT_VERSION` finds the browsers already there — another version would
    download its own into `/opt/ms-playwright` and fail), `chromium` and `firefox` in `/usr/local/bin`, so an
    agent that looks for a browser on the PATH finds one (sh wrappers, `deploy/workspace/chromium.sh` /
    `firefox.sh`, that exec Playwright's own Chromium and Firefox, their paths resolved when the image is built —
    the build fails when one is missing; Chromium gets `--no-sandbox`, because a workspace has no user namespaces
    and the container is the sandbox; nothing is linked into `~/.cache/ms-playwright`, nothing is written into
    the home; the smoke container of `release.sh` runs `chromium --version` and `firefox --version`), halugraph's
    `bin/` + `dist/` + `templates/project/` at `/opt/halugraph` (`halugraph init` finds the template above
    `dist/server`); `ENV DISABLE_AUTOUPDATER=1 OPENCODE_DISABLE_AUTOUPDATE=1
    NPM_CONFIG_PREFIX=/home/artist/.local PATH=/home/artist/.local/bin:…`, so `npm i -g` works into the user's
    home and a CLI the user installs wins. *(OpenCode)* `OPENCODE_DISABLE_AUTOUPDATE=1` stops OpenCode's update
    check at every start and its update notices for the pinned version. (The image's own OpenCode would not update
    itself anyway — its install-method check finds no `opencode-ai` under the user's npm prefix and gives up —,
    but an OpenCode a user installs with `npm i -g` into `~/.local` would.) Built natively on the host (arm64 on
    ornio), never pulled from a registry.
  * The first start seeds an empty home: `/etc/skel` and `~/.gitconfig` with `user.name` (GitHub name or
    login) and `user.email`: `<id>+<login>@users.noreply.github.com` for a GitHub user, `<login>@<public
    host>` for a password user (the supervisor's `--public-host`, which wsd passes with `auth: password`, else
    the host name of the first project start's public origin — then written at that first start, before the
    project server runs); it is written only while there is none, never replacing the user's own.
* **Network.** Each workspace gets its own bridge network, created at start and removed at stop:
  `hlg-net-<n>`, bridge name `hlg<n>`, a /28 from `docker.subnet_pool` (default `10.213.0.0/16`),
  `enable_icc=false`, IPv4 only. `wsd` installs and checks these rules (idempotent) at its start, before
  every workspace start and every 60 s:

  ```
  iptables -N HLG-IN;  iptables -I INPUT 1 -i hlg+ -j HLG-IN
  iptables -A HLG-IN -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  iptables -A HLG-IN -j DROP                                  # nothing on the host itself
  iptables -I FORWARD 1 -j DOCKER-USER                     # Docker's own jump: checked, reinstalled when missing
  iptables -N HLG-FWD; iptables -I DOCKER-USER 1 -i hlg+ -j HLG-FWD
  iptables -A HLG-FWD -j HLG-HOSTS                            # only with firewall.extra_blocked_hosts (below); first
  iptables -A HLG-FWD -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  iptables -A HLG-FWD -o hlg+ -j DROP                         # workspace to workspace
  iptables -A HLG-FWD -d 0.0.0.0/8,10.0.0.0/8,100.64.0.0/10,127.0.0.0/8,169.254.0.0/16,172.16.0.0/12,192.168.0.0/16,224.0.0.0/3 -j DROP
  iptables -A HLG-FWD -d <each public address of the host, plus firewall.extra_blocked> -j DROP   # no hairpin into other vhosts
  iptables -A HLG-FWD -p tcp -m multiport --dports 25,465,587 -j DROP
  iptables -A HLG-FWD -m conntrack --ctstate NEW -m hashlimit --hashlimit-above 50/sec --hashlimit-burst 200 --hashlimit-mode srcip --hashlimit-name hlg-new -j DROP
  iptables -A HLG-FWD -j RETURN
  ip6tables -I INPUT 1 -i hlg+ -j DROP; ip6tables -I FORWARD 1 -i hlg+ -j DROP
  ip6tables -I DOCKER-USER 1 -i hlg+ -j DROP; ip6tables -I FORWARD 1 -j DOCKER-USER   # when ip6tables has DOCKER-USER
  iptables -N HLG-HOSTS                                       # created before HLG-FWD's jump to it
  iptables -A HLG-HOSTS -d <a>/32 -j DROP                     # one per current IPv4 address of the names
  iptables -A HLG-HOSTS -j RETURN
  ```

  The host-address rule lists only addresses that the blocked ranges above do not cover (in practice the
  public ones) plus `firewall.extra_blocked`, skipping Docker's interfaces by their exact names — `docker0`,
  `br-<12 hex>`, `hlg<digits/letters>`, `veth<hex>` (a host bridge such as `br-wan` keeps its rule); it is
  snapshotted when the rules are installed (a failing interface listing keeps the previous snapshot), never recomputed from live interfaces on each check (bridges come
  and go with every workspace). Every command runs with `-w 5` (the xtables lock) and its exit code is
  checked. Our jumps must be the first rule of INPUT and DOCKER-USER, Docker's `-j DOCKER-USER` the first of
  FORWARD (iptables, and ip6tables when it has DOCKER-USER), and the IPv6 drop the first of ip6tables INPUT,
  FORWARD and DOCKER-USER; at the top of ip6tables FORWARD the drop and Docker's jump may stand in either
  order. Order counts, not only presence and count: `HLG-IN`'s DROP and `HLG-FWD`'s RETURN must be their chain's last
  rule (a drop below the RETURN is never reached), `HLG-FWD`'s jump to `HLG-HOSTS` its first. Drift — a jump present
  but no longer first (Docker re-inserts its own jump at every network creation; fail2ban or ufw insert into INPUT), a
  chain with a missing or extra rule or a terminal rule out of place — is repaired without stopping workspaces: a chain is rebuilt behind a temporary `-I <chain> 1 -j DROP` guard (verified with
  `-S` to be rule 1 before anything is deleted, so it is closed at every step), a jump is re-inserted at
  position 1 (wsd then accepts the placement `check()` accepts — first, or directly below a partner that may
  stand above it, since Docker re-inserts its FORWARD jump at any time — and removes older copies only below
  the copy it keeps). Only a rule that cannot be (re)installed — or a check or install that throws (fail closed) —
  → `wsd` stops every workspace and refuses starts
  (`cloud-firewall-missing`). Workspaces reach the internet (GitHub, npm, PyPI, model providers) but not the
  host, the LAN, link-local or CGNAT addresses, other Docker networks or each other. The explicit `--dns`
  servers keep DNS working although private resolvers are blocked. The gateway reaches a workspace from the
  host; replies come back as ESTABLISHED.

  **Blocked names** (`firewall.extra_blocked_hosts`: at most 50 DNS names, each a host name of two or more labels —
  an address goes into `extra_blocked` — none twice). wsd resolves each (IPv4 A records, CNAMEs followed, asked as an
  absolute name so no search domain is appended) through the host's resolver **and** each server of `docker.dns` (what
  a workspace asks: a home router may answer its own name with its LAN address), any answer counting (the union), at
  its start and at the start of every 60 s round, and drops forwarded traffic to every current address, one `-d
  <a>/32 -j DROP` each, in the chain `HLG-HOSTS`. `HLG-FWD` jumps to it **first, above the ESTABLISHED return**: a
  connection a workspace opened before its address was blocked (the name moved there before wsd's next lookup — a
  workspace resolving through 1.1.1.1 may see it first) is cut as well. When an address moves, wsd syncs `HLG-HOSTS`
  alone and without a guard (a guard there would stall every forwarded packet): the new drops go in first, then stale
  drops, second copies, rules that are not wsd's and a RETURN that is not last are removed — no step lets a current
  address through or drops everything; `HLG-FWD` is never touched. With no names there is no chain and no jump.
  A resolved address only ever adds a drop: plain addresses only, never one in a range `HLG-FWD` already drops
  (0.0.0.0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16, 224/3), in `docker.subnet_pool` or in
  `docker.dns` (a name that comes to point at 1.1.1.1 must not cut every workspace's DNS) — reported as `ignored` —,
  and at most 8 per name (the rest reported as `capped`, not blocked: a hijacked or CDN name cannot take every
  destination down). An address of an earlier answer stays blocked 10 min after it was last seen (a round-robin name
  answers with a part of its set). **Fail closed**: a failed lookup (every resolver: timeout, SERVFAIL, refused) keeps
  the last addresses — also past 24 h, when the name is `stale` (logged once, `doctor` warns); a failing resolver never
  unblocks anything (one that fails while another answers is reported as the row's `error`). Each lookup is bounded
  (5 s) and then cancelled. The last-known set, with when each address was last seen, is
  `<dirname(store.images)>/wsd-blocked-hosts.json` (root 0600, next to `wsd-state.json`): a restart while the resolver
  is down still blocks it. At its start wsd waits for the first lookup at most 2 s, then installs the last-known set and
  listens (a hanging resolver must not keep `wsd.sock` away: systemd would restart wsd into the same hang); the answer
  is installed by a firewall round when it comes. A name without an address that may be blocked (NXDOMAIN, NODATA, or
  an answer of 0.0.0.0, 127.0.0.1 or a private address only — a dynamic-DNS host parked offline) is reported and
  blocks nothing once its last usable addresses are 24 h old, so a passing NXDOMAIN of a dynamic-DNS name opens
  nothing. Every change of a name's addresses is one journal line `{"event":"blocked-host-changed",name,from,to}`.
  `firewall_check` reports each name (`blockedHosts`: `addresses`, `status` `ok` | `none` | `failed` | `pending`,
  `resolvedAt`, `checkedAt`, `error?`, `ignored?`, `capped?`, `stale?`); `doctor`'s `blocked-hosts` shows each with its
  addresses and their age, and fails when one is not dropped, `HLG-HOSTS` is out of order or holds a rule that is not
  wsd's (read with `iptables -S`, in order — `-C` alone passes a drop below a RETURN), `HLG-FWD` does not jump to it
  first, or wsd does not know a configured name (restart wsd after changing them); it warns on a failed, stale or
  missing lookup, a name that blocks nothing, more than 8 addresses, a resolver that failed, and an address its own
  lookup (as wsd asks) gives that `HLG-HOSTS` does not drop yet. ornio: `fg.nilware.io` (a dynamic address, TTL 60 s)
  and `tkd.nilware.io` (the home's public address, also in `extra_blocked`).
* **Resources.** All workspaces and jobs live under `halugraph-ws.slice` (`MemoryMax=22G`, `MemoryHigh=20G`,
  `CPUQuota=1000%`, `TasksMax=16384`, `IOWeight=50` on ornio), so the host's other services keep about 7 GB
  and 2 cores whatever the workspaces do. Per workspace (cloud.yaml `limits`; ACL overrides within
  `limits_max`): 4 CPUs, 6 GiB memory (tmpfs and `/dev/shm` included; no swap), 2048 processes, 2 GiB `/tmp`,
  20 projects, 4 running project servers; on ornio 100 Mbit/s to the workspace and no cap from it (its line is
  1000 / 500; its Tegra kernel has no IFB, which the uplink cap needs). `oom-score-adj 500` makes a workspace the kernel's first choice in a host-wide OOM.
* **Network speed** (cloud.yaml `limits.net_down_mbit` — to the workspace — and `limits.net_up_mbit` — from it —, whole
  Mbit/s 1–10000; unset = no cap; ACL overrides like `cpus`, within `limits_max`, whose defaults are 1000 / 500).
  Enforced with `tc` on the workspace's own bridge `hlg<n>`, so everything its containers send or receive shares one
  budget:

  ```
  tc qdisc add dev hlg<n> root handle 1: htb default 20                    # downlink: the bridge's egress
  tc class add dev hlg<n> parent 1: classid 1:10 htb rate 10000mbit ceil 10000mbit …   # host ↔ workspace: unlimited
  tc class add dev hlg<n> parent 1: classid 1:20 htb rate <down>mbit ceil <down>mbit … # everything else: the cap
  tc qdisc add dev hlg<n> parent 1:10 handle 10: fq_codel; tc qdisc add dev hlg<n> parent 1:20 handle 20: fq_codel
  tc filter add dev hlg<n> parent 1: protocol ip prio 1 u32 match ip src <bridge address>/32 flowid 1:10
  ip link add name hlgup<n> type ifb; ip link set dev hlgup<n> up          # uplink: the bridge's ingress, redirected
  … the same tree on hlgup<n> at <up>mbit, its filter matching ip dst <bridge address>/32 …
  tc qdisc add dev hlg<n> handle ffff: ingress
  tc filter add dev hlg<n> parent ffff: protocol all prio 1 u32 match u32 0 0 action mirred egress redirect dev hlgup<n>
  ```

  (`…`: `burst` / `cburst` 1 ms of the rate, at least 64 KiB; `quantum 60000`.) The bridge's own address (the /28's
  gateway) is the host's side: the gateway's and the supervisor's proxying — editor, previews, downloads, publish
  archives — is not internet traffic and goes into the unlimited class; the internet and DNS are capped, and anything
  unclassified falls into the capped default. **The uplink goes through an IFB, not a policer**: a policer drops what
  exceeds the rate at once, so TCP uploads back off hard and stay well below the cap; an IFB gives the uplink a real
  queue that HTB paces and fq_codel keeps short and fair. It needs the `sch_ingress`, `ifb` and `act_mirred` modules;
  without them a capped start fails — there is no silent fallback. When cloud.yaml sets a cap, wsd refuses a start
  that does not carry it (`bad-request`; an older or misbehaving gateway never starts a workspace uncapped — the ACL's
  overrides are numbers too). The caps are labels of the workspace's network (`org.halugraph.net-down-mbit` /
  `net-up-mbit`): installed when wsd creates the bridge, before the container starts (a start whose caps cannot be
  installed fails and is cleaned up); checked every 60 s after the firewall round — the root, both classes' rates, the
  leaf qdiscs, exactly one filter into the unlimited class (wsd's u32 by the bridge's address, no action), exactly one
  ingress filter (the match-all redirect, its only action), no filter of any other kind (a matchall or flower filter
  to `1:10` would exempt everything) —, drift reinstalled without a stop (a failed reinstall is tried once more at
  once: a passing tc timeout or EBUSY), and a workspace whose caps still cannot be reinstalled stopped
  (`cloud-net-limits-missing`; it never runs uncapped); removed with the bridge (the IFB at the stop). A changed limit
  applies at the workspace's next start. What the caps do not cover: push / pull / import jobs run on the shared
  `hlgjobs` bridge, which is not capped (with `auth: password` there are none); previews and published sites reach the
  internet through the gateway, i.e. through the unlimited host class, so `net_up_mbit` does not bound what a workspace
  serves publicly; and there is no cap across all workspaces (ornio's 6 running workspaces at 100 Mbit/s take
  at most 600 of its 1000 down, which the gateway shares). `doctor`: `net-modules` (`tc -V`; `modprobe -n` of `sch_htb`, `sch_fq_codel`,
  `sch_ingress`, `cls_u32`, `act_mirred`, `ifb`), `net-limits` (every running workspace's bridge against its caps; a
  running workspace without caps while cloud.yaml sets them warns: restart it) and, in the probe workspace,
  `probe:net-limits` (wsd's install and check on the probe's own bridge: this host's real `tc` read by wsd's parser,
  with cloud.yaml's caps or 100 / 50 — a failure warns while no cap is configured: the runbook's step before setting
  one). The process backend has no caps.
* **Admission** (gateway). A workspace start is refused with the "halugraph is busy" page (it retries every
  15 s) when `capacity.max_running_workspaces` (6) are running, when the running workspaces' memory limits
  plus the new one exceed `capacity.max_committed_memory_gb` (36), when the host's `MemAvailable` is below
  `capacity.min_mem_available_gb` (3), or when the host's free disk is below `store.host_min_free_gb`. At most
  2 starts run at a time, at most one per user per 10 s.
* **Running projects.** Opening a project beyond `max_running_projects` stops the least recently used
  running project that had no proxied WebSocket, compile or terminal input/output for 5 minutes; when none
  qualifies, the page lists the running projects and links to the dashboard, which has their Stop buttons (a
  page without scripts cannot send the JSON a stop needs); API calls get 409 with code `too-many-projects`.
* **Lifecycle.** A workspace starts on demand: a project page, its API or WebSockets, a dashboard project
  action, or an operation. Meanwhile pages get the "Starting your workspace…" page (200, `no-store`,
  `<meta http-equiv="refresh" content="2">`), API calls 503 `{error:'your workspace is starting'}` with
  `Retry-After: 2`, and upgrades 503. A preview request never starts a workspace (§13.7). After a gateway
  restart the gateway re-attaches to running workspaces through `wsd status`; workspaces are not the
  gateway's children, and stopping or restarting the gateway never stops them. Host shutdown stops them
  before dockerd and before the images are unmounted (`halugraph-workspaces.service`, §13.9).
* **Idle.**
  * **User activity** (seen by the gateway, trusted): a proxied request with a method other than GET / HEAD,
    a client-to-server data frame on a proxied terminal WebSocket, or a load of the project page; *(M7, zip)* and
    every 60 s while one of the user's downloads streams or a `.zip` upload is being received
    (`noteUserActivity`, §13.15).
  * **Workspace activity** (reported by the supervisor from `GET /api/activity` of each project server
    every 60 s; untrusted): terminal input or output, a queued or running compile, an agent request other
    than `hello`, `ping`, `wait`, `list_events` and `wait_for_event` (CLI or MCP).
  * No activity of either kind for `idle.stop_after_min` (30) → the workspace is stopped. An open but silent
    page is not activity.
  * No user activity for `idle.unattended_max_h` (8) → stopped, whatever the workspace reports (an agent
    working alone gets 8 hours).
  * Stopping ends terminals and agents. Open pages get WebSocket close 4503 and say "Your workspace stopped
    — reload to start it". Claude Code resumes with `claude --continue` (its history is in `~/.claude`),
    *(OpenCode)* OpenCode with `opencode --continue` (in `~/.local/share/opencode`).
* **Agents.** The CLIs' credentials live on the user's volume (`~/.claude`, `~/.codex`, *(OpenCode)*
  `~/.local/share/opencode`), and the dashboard says that the host's operator can technically read them.
  * Claude Code: its first start prints a sign-in URL; the artist signs in and pastes the code back into the
    terminal.
  * Codex: `codex login --device-auth` (the artist enables device-code login in ChatGPT's settings) or
    `codex login --with-api-key`. A plain `codex login` cannot work (its callback is `localhost:1455` on the
    artist's own computer); in hosted mode the launcher's Codex card shows the device-auth command while
    `~/.codex/auth.json` is missing (`AgentCliInfo.hint`).
  * *(OpenCode)* OpenCode: `opencode auth login` in a terminal tab — GitHub Copilot or ChatGPT ("ChatGPT
    Pro/Plus (headless)"; turn on device-code login in ChatGPT's settings first, as for Codex) with a device code,
    or an API key (Anthropic, OpenRouter, …). Its browser sign-in cannot work (it calls back to `localhost` on the
    artist's computer). In hosted mode the launcher's OpenCode card shows the hint and halugraph withholds the
    first prompt while no model is set up (`AgentCliInfo.hint`, `firstPrompt`). The artist may still choose
    OpenCode Zen's free model (§11.10); the operator does not block that.
  * The agents' own sandboxes (bwrap, Landlock) may not work inside the container; nothing is ever loosened
    (no capability, no seccomp or AppArmor change) to make them work. The container is the sandbox: unless
    the ornio measurement (§13.12) shows Codex's sandbox works there (`codex_sandbox: native`), hosted mode
    launches `codex --sandbox danger-full-access "Read AGENTS.md and strictly follow it."`. *(OpenCode)*
    OpenCode has no sandbox to lose: hosted mode launches
    `opencode --prompt "Read AGENTS.md and strictly follow it."` (or `opencode` without a model) as locally, under
    `opencode.json`'s permissions.
  * The operator never provides a shared model API key.
* **Operator access.** root on the host can read every workspace's data; the landing page says so.

* **Lifecycle details.** A workspace that goes away (stopped from the host CLI, crashed) is marked stopped and
  the user's running operations are cancelled; a stop wsd could not do leaves it `failed` / `stop-failed`
  until a later stop succeeds — the revocation sweep's too. A start that failed once wsd may have started the
  container (the supervisor never answered, an invalid or lost answer) is cleaned up with `stop_workspace`;
  when that fails too the workspace is `failed` / `stop-failed`, so the next stop retries it. While a host
  volume verb holds the user's lock, wsd answers `maintenance` and starts are refused with "Your workspace is
  under maintenance — try again in a few minutes" (audit `workspace-refused`, reason `maintenance`); any
  other `busy` of wsd (no free workspace network, too many connections, a stuck mount) is the busy page
  "halugraph is busy" (reason `capacity: wsd is busy`). After a GitHub rename, a project server started for the old login is restarted on the next
  request, so its `HostedInfo` is right. `startGateway` / `startCloudHarness` take `idleIntervalMs` (the
  idle and reconcile loop, default 60 s) and `usageIntervalMs`, so tests can run the loop fast.

### 13.5 Disk

* **Published sites** are on the gateway's disk (`data_dir/sites/`), not in a user's image, and count toward
  neither `quota_gb` nor `store.budget_gb` (§13.13 Disk).
* **One ext4 image per user**, `/var/lib/halugraph-store/images/<n>.img` (root 0600), `quota_gb` GiB
  (`GB` in the config files means GiB), mounted by `wsd` at `/srv/halugraph/mnt/<n>` and bind-mounted at
  `/home/artist`. A full image fails writes with ENOSPC like a full disk; inodes are per image, so one user
  cannot exhaust another's or the host's. Inside, `df ~` shows the user's own size. Docker volume drivers
  are not used (the `local` driver calls mount(2), which cannot attach loop devices).
* **Create** (first start): `fallocate -l <gb>G` (blocks reserved on the host's disk), then
  `mkfs.ext4 -q -F -m 0 -i 8192 -L hlg<n> -E nodiscard,root_owner=<uid>:<uid>,lazy_itable_init=0,lazy_journal_init=0`.
  `nodiscard` is required: mkfs on a file otherwise punches holes and undoes the preallocation. `-i 8192`
  because every compile copies `node_modules` (§5.6), so the default ratio runs out of inodes first.
* **Start**: `e2fsck -p` (exit ≥ 4 → not mounted; the user sees "Your workspace needs a check by the
  administrator"; audit `volume-check-failed`), `losetup --find --show --nooverlap` (`--direct-io=on` when
  the kernel supports it), `mount -t ext4 -o nodev,nosuid,noatime,errors=remount-ro`. `mnt/` is
  `0700 root:root` (as is `/srv/halugraph`: no host account but root needs to traverse it — dockerd
  bind-mounts as root — and the operator runbook keeps the mounts out of `updatedb`). Mounts are in the host
  mount namespace, so `wsd`'s unit has no `ProtectSystem`,
  `PrivateTmp` or `PrivateMounts`. Images are never mounted with `discard` and never trimmed. **Stop**: after
  the container is gone, a last usage measurement, then `umount` (3 tries 1 s apart) and `losetup -d`.
  `halugraph-cloud volume check <login> [--repair] [--stop] [--timeout <n>h]` runs `e2fsck -f -n` (look only)
  or `e2fsck -f -y` (`--repair`) through wsd's admin socket, with the workspace stopped (`--stop` lets wsd stop
  it first); each long command is bounded by 24 h (`--timeout`, 1–168 h). The volume CLI takes the login's
  GitHub id from acl.yaml when it names one (a data_dir profile that disagrees is refused), else from data_dir
  (it says so) — another reason for `id:` in every ACL entry. The CLI reads and parses the ACL with `auth:` (a
  password file readable by others gives a "could not read the ACL" note); under `auth: password`, a profile id
  below 2^50 gets a note that it is a GitHub profile (`users rebind` gives the login to the password user). wsd narrows an older install's wider `mnt/` mode
  at its start.
* **Allocation.** With `store.preallocate: true` (default) the sum of all users' `quota_gb` stays within
  `store.budget_gb` (600 on ornio); a first login that would exceed it is refused ("halugraph.com is full —
  the administrator has been told"; audit `cloud-store-full`; admin banner). `preallocate: false` makes sparse
  images (`truncate -s`) and allows the sum to reach `budget_gb × store.overcommit`; the gateway then checks
  the host's free space every 60 s and below `store.host_min_free_gb` (100) starts no workspace and refuses
  uploads, compiles and new projects for everyone (507). (When the host's disk is full, writes into every
  mounted sparse image fail at once as I/O errors.)
* **Usage** comes from `statfs` of the mount (`wsd usage`), never from a tree walk and never from the
  workspace: every 60 s while running, and for the dashboard. Bytes and inodes; the higher ratio counts:
  < 80 % `ok`; ≥ 80 % `warn` (dashboard and a UI banner); ≥ 95 % `critical` (a toast at every UI load);
  ≥ 98 % `full`: the gateway answers 507 `{error:'your workspace is full (N of M GB)', hint:'Delete old
  compiles (Compiles panel) or projects (dashboard), or empty the trash.'}` to `PUT …/api/assets`,
  `POST …/api/compile`, project creation and pull / import. Saves are never refused by the gateway; a truly
  full disk fails them with ENOSPC (507 from the project server, §5.3).
* **Grow**: a higher `quota_gb` applies at the user's next workspace start: `fallocate` (or `truncate`),
  `losetup -c`, `resize2fs` online. **Shrink** is CLI-only (`halugraph-cloud volume shrink <login> <gb> [--stop]
  [--timeout <n>h]`),
  with the workspace stopped and only when the data and the inodes fit with 10 % to spare (read with
  `dumpe2fs -h`).
* **`plain-dir` volumes** (process backend): `data_dir/homes/<id>/`. Usage comes from a walk (`st_blocks`,
  hard links once, at most every 10 min, cached). No hard limit; development only.
* **Dashboard**: each project's size, split into project files, `agents/compiles` and trash (from the
  supervisor; display only).

### 13.6 The project UI behind the gateway

* **The gateway serves the UI's files.** "Version" in cloud mode is the **release name** `<version>-<sha7>`
  from `dist/build-info.json` (from the sources: `<version>-dev`): the container label, the image tag wsd
  starts, the UI folder, `CloudWorkspace.outdated` and `workspaces stop --outdated` all use it, so two
  commits of one version never mix. At start the gateway copies its own `dist/ui` to
  `data_dir/ui/<release>/` (a folder is never rewritten once written: it is served as immutable — except a `-dev` release, from the
  sources, whose name does not name a build: it is rewritten when its build changed and its files are served
  with `Cache-Control: no-cache`) and keeps
  the last 5. A workspace gets the build of its own release (container label `org.halugraph.version`), so UI
  and API always match; a version no longer kept gets the gateway's current
  build. The workspace never serves HTML, JS or CSS on the public host, and `.html` files under `/_/ui/` are
  never served statically (pages only come with their CSP).
* **`GET /<login>/<slug>/`:**
  1. makes sure the workspace and the project server are running (else the starting / busy page);
  2. asks the supervisor for the project server's terminal token (`GET /control/projects/<slug>`), accepted
     only if it matches `^[A-Za-z0-9_-]{43}$`;
  3. answers with that version's `index.html`, with its relative asset URLs rewritten to
     `/_/ui/<version>/…`, plus `<meta name="halugraph-terminal-token">` and
     `<meta name="halugraph-storage-scope" content="<userId>.<projectId>">`, HTML-escaped.
* **Headers on the UI page and the dashboard:**

  ```
  Content-Security-Policy: default-src 'none'; script-src <public_url>/_/ui/ 'sha256-<each inline script of index.html>';
    style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' blob:;
    connect-src 'self' <wss public origin>; worker-src 'self' blob:; frame-src 'self' https://*.<preview_domain>;
    base-uri 'none'; form-action 'self'; frame-ancestors 'self'; object-src 'none'; manifest-src 'none'
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Content-Type-Options: nosniff
  Referrer-Policy: same-origin
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Resource-Policy: same-origin
  X-Frame-Options: SAMEORIGIN
  Cache-Control: no-store
  ```

  `/_/ui/<version>/…` and `/_/dash/…` files: `Cache-Control: public, max-age=31536000, immutable` (a `-dev`
  release's `/_/ui/` files: `no-cache`; the only
  cacheable responses). The e2e suite runs the UI under this policy and fails on any violation report.
  The dashboard's `index.html` has one inline script too, one line that paints a stored theme choice before the app
  mounts (§13.14 The sign-in page, No theme flash); like the project UI's, it is allowed by its hash.
* **Proxied to the supervisor's `/p/<slug>/…`:** `api/…`, `ws` and `ws/terminal/<id>`, except
  `api/shutdown` and `mcp` → 404, `api/git/…` → the gateway's own git routes (§13.8), and `preview…` → 302 to
  the project's preview host (same path and query).
* **Request policy.** Forwarded request headers (allowlist): `Content-Type`, `Content-Length`, `Accept`,
  `Accept-Language`, `Range`, `If-None-Match`, `If-Modified-Since`, `Origin`, `Sec-Fetch-*`,
  `x-halugraph-terminal-token`, and for upgrades `Connection`, `Upgrade`, `Sec-WebSocket-Key / Version /
  Protocol`. Everything else is dropped, in particular `Cookie`, `Authorization`, `CF-*`, `Forwarded`,
  `X-Forwarded-*`, `X-Halugraph-Client-IP` and `x-halugraph-client`. A request with `Sec-Fetch-Dest` of
  `script`, `style`, `worker`, `sharedworker`, `serviceworker`, `audioworklet` or `paintworklet` to a proxied
  path → 403. Uploads are limited to `max_attachment_mb` (≤ 95: Cloudflare refuses bodies over 100 MB),
  checked on `Content-Length` before any byte is forwarded; other bodies ≤ 10 MB. Bodies are streamed, never
  buffered.
* **Response policy** (proxied answers are untrusted):
  * Kept (allowlist): `Content-Type`, `Content-Length`, `Content-Encoding`, `Content-Range`, `Accept-Ranges`,
    `ETag`, `Last-Modified`, `Cache-Control`, `Content-Disposition`, `Vary`, `Allow`, `Retry-After`,
    `X-Halugraph-*`; for 101 `Upgrade`, `Connection`, `Sec-WebSocket-Accept / Protocol`. Everything else is
    dropped (`Set-Cookie`, `Location`, `Clear-Site-Data`, `Refresh`, `Link`, `Service-Worker-Allowed`,
    `Access-Control-*`, the upstream CSP …). Any 3xx other than 304 → 502 (304 keeps ETag revalidation of
    attachments working; no `Location` survives the allowlist).
  * `GET` / `HEAD …/api/assets/<file>` gets `Content-Security-Policy: sandbox; default-src 'none';
    frame-ancestors 'self'`, except raster `image/*` (not SVG), `audio/*`, `video/*` and `font/*`, which get
    `default-src 'none'; img-src 'self'; media-src 'self'; frame-ancestors 'self'`. A scripting type
    (`*/javascript`, `*/ecmascript`, `text/jscript`, `application/wasm`) becomes `application/octet-stream`.
  * Every other `api/…` answer must be `application/json`, else 502 `{error:'the workspace sent an invalid
    answer'}`.
  * Added to every response: `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`,
    `Referrer-Policy: same-origin`, `X-Robots-Tag: noindex, nofollow` (replacing the upstream's: a workspace cannot
    make the public host indexable, §13.14 Private answers), and `Cache-Control: no-store` when the upstream sent
    none.
  * Limits per upstream: connect 5 s; response headers complete within 60 s of their first byte and
    ≤ 16 KiB (else 502); a response body silent for 120 s is cut; a request with no answer 95 s after its
    body arrived → 504 JSON (Cloudflare cuts at 100 s, so no browser-facing request may block
    longer; the UI never long-polls, and `?wait=` and `/api/agent/wait` are for agents, which never cross the
    gateway); a WebSocket frame over 64 MiB closes the socket (1009); at most 128 upstream connections per
    user; idle upstream sockets close after 120 s. A workspace that breaks a limit gets 502 for that request;
    other users are unaffected.
* **WebSockets** are upgraded only after the session, ACL and Origin checks; the gateway pipes frames and
  never re-frames. It sends a ping every 30 s on each side (Cloudflare's idle cut is about 100 s); a side that
  answers neither of two pings (60 s) is closed. Close codes: 4401 signed out, 4403 access removed, 4503
  workspace stopping — these belong to the gateway: an upstream close code 4000–4999 is passed on as 1011,
  and an upstream HTTP 401 as 502, so a workspace cannot fake a sign-out.
* **Long operations** (push, pull, import, workspace start, project creation) answer 202 at once with an
  operation; the UI polls it (§13.8).
* **UI changes** (`src/ui`), all inert in local mode:
  1. **Base path.** `src/ui/api/base.ts`: `appBase(loc = window.location)` = the page's directory path
     without its trailing slash (`/` and `/index.html` → `''`; `/skmp/my-synth/` → `/skmp/my-synth`). It is
     the default `baseUrl` of `createApiClient` (and so of `assetFileUrl` and the token refresh), and is used
     by `defaultWsUrl`, `terminalSocketUrl` and the preview fallbacks in `CompilesPanel.tsx` and
     `commands/builtin.ts`. No `<base>` element. A test fails on any string literal starting with `/api`,
     `/ws` or `/preview` in `src/ui` outside `api/client.ts` and `api/base.ts`.
  2. **Browser storage scopes.** One browser origin now holds many users and projects.
     `src/ui/state/storageScope.ts`: `scopedKey(key)` reads the `halugraph-storage-scope` meta synchronously
     (before the layout is restored); without the meta (local mode) every key stays as it is, so there is no
     migration. Project scope (`<key>@<userId>.<projectId>`): `halugraph.layout.v1`, `halugraph.explorer.v1`,
     `halugraph.library.recent.v1`, `halugraph.preview.enabled`, `halugraph.agent.draft`. User scope (`<key>@<userId>`):
     `halugraph.tutorial.v1`, `halugraph.launcher.v1`. Every other key stays per browser. Project scopes are
     capped at 30 (least recently used out, index `halugraph.scopes.v1`; evicted when a page loads). `<userId>`
     contains no `.`: the user scope is the part before the first dot. A test lists every storage key in
     `src/ui` and requires a scope decision for each.
     **Links from the workspace.** In the cloud, URLs the UI gets from the project server pass through the
     user's untrusted workspace while the UI runs on the main origin. The UI follows them (preview URLs,
     `github.targetUrl`, `github.authorizeUrl`, `GitPushResult.url`) only when they are http(s), and target
     links only on the page's own origin (`safeHttpUrl`, `sameOriginHref`); sign-in and dashboard links are
     built from the page itself (item 3).
  3. **Hosted wording**, when `ProjectInfo.hosted` is present: the connect card, Welcome and tutorial step 10
     say "run this in a terminal tab (Ctrl+Shift+`)" with the POSIX line; the network-error hint says "Lost
     the connection to your workspace — reload the page"; a usage banner at ≥ 80 % (`GET /_/api/me`); a 401
     from any request or close 4401 — confirmed with `GET /_/api/me` (401) — → a "You were signed out"
     dialog, and reconnect loops stop; 4403 → "Your access was removed"; 4503 → "Your workspace stopped —
     reload to start it"; after the session ended, Start agent, terminals, push, pull and Restart workspace
     are disabled or refused (Save stays); a workspace older than the gateway → "halugraph was updated —
     Restart workspace" (`POST /_/api/workspace/restart`; the wait gives up after 10 min); a "Dashboard" item
     in the File menu. The sign-in link is built from the page only (`/_/auth/login?return=<appBase>/`), the
     dashboard link only as `/<login>/` (the first segment of `appBase`, plus `?target=<slug>`);
     `hosted.signInUrl` and `hosted.dashboardUrl` are never followed, because they pass through the workspace.
  4. **The preview iframe** on a hosted page (the gateway-injected storage-scope meta, or `ProjectInfo.hosted`)
     gets `sandbox="allow-scripts allow-same-origin allow-forms
     allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock
     allow-presentation"` plus the existing `allow` list (§7.5): a generated app cannot navigate the halugraph
     tab away. The frame's `src` is always on the preview host — the plain URL, or the callback of a completion
     (§13.7 Preview access) — never a main-site URL, because the `allow` list applies to the origin of `src`.
     When the frame rests on the main site's `/_/preview-handoff` (a cross-site frame that carried no session),
     the panel completes the hand-off (`POST /_/api/preview-handoff`) once per mount.
  5. **Push** (§13.8).

* **Response policy details.** A workspace's `Cache-Control` is kept but never shared-cacheable: `public`,
  `s-maxage` and `proxy-revalidate` are dropped (`private="…"` becomes `private`) and `private` is added
  unless it says `no-store`; no value → `no-store`. An upgrade still waiting for the workspace when its
  session ends, its access is removed or the workspace stops is refused (401 / 403 / 503), or closed with
  4401 / 4403 / 4503 right after its 101. The CSP's `frame-src` also lists `'self'`: the attachment viewer
  frames a PDF from `…/api/assets`, which the asset CSP sandboxes. Strings from the workspace or GitHub that
  the UI puts into its own Markdown (the nested repository path, a graph name) are inserted as one inline
  code span (a fence longer than any backtick run, line breaks as spaces); `AgentCliInfo.hint` is plain text
  in which only code spans are formatted, never a link. The hosted connect card and tutorial step 10 also say
  "Using Codex? Run `codex --sandbox danger-full-access` instead of `claude`." and *(OpenCode)* "Using
  OpenCode? Run `opencode` instead of `claude`." (the card adds "It needs a model first: run `opencode auth login`
  in a terminal tab before you tell it the sentence."; step 10 says the same sign-in in its own words). The UI re-reads
  `GET <base>/api/git/remote` right before Push or Pull decides and when the tab regains focus, so a target
  bound or an authorization given in the dashboard tab counts without a reload; `github.targetUrl` is
  informational — the target picker link is built from the page (`/<login>/?target=<slug>`, the first two
  segments of `appBase`). A 401 from the project API, or a close 4401 / 4403 of a project socket, ends the
  session only when `GET /_/api/me` answers 401 (or 403: access removed); any other answer means the session
  goes on. A 4503 ends it at once.

### 13.7 Previews

* Previews run arbitrary generated code. They are served from `preview_domain`, which should be a **separate
  registrable domain** (for example `halugraph-preview.com`). Then previews are cross-site from the main
  site: no main-site cookie is sent with their requests, they cannot set cookies for it, and a phishing page
  built there cannot get `halugraph.com` flagged. A `preview_domain` under the public host's registrable
  domain needs `preview_same_site: true`; `doctor` warns about it (it is checked at start and by `doctor`;
  nothing at runtime depends on it, Preview access), and the same-site defences of §13.3 (`__Host-` cookies,
  64 KiB headers, Fetch Metadata, exact Origin) are what stands between a preview and the main site. Since
  previews open only for their owner (Preview access), no other user's generated code runs in a halugraph
  user's browser under that site.
* **One origin per project:** `https://<preview-id>.<preview_domain>/preview/<build>/`. `<preview-id>` is 16
  characters of lower-case RFC 4648 base32 (`[a-z2-7]`, 80 bits; host names are case-insensitive), random per
  project, kept in the gateway's project record. Paths are the same as locally (`/preview/<id>/`,
  `/preview/latest/`, the index at `/`), so the hosted project server publishes
  `previewBaseUrl = https://<preview-id>.<preview_domain>/preview/`, and `CompileRecord.previewUrl` (a path) needs
  no change; the agent texts name the workspace-local preview listener instead (Preview access).
* **Only the owner.** A preview opens only in a browser that is signed in to halugraph as the project's owner
  (Preview access, below).
  * Everyone else gets nothing:
    * a signed-out browser is sent to sign in;
    * another user, admins included, gets the same 404 as an unknown preview id;
    * a script, a link previewer or curl gets a 401 that is the same for every id.
  * The owner signed in on another device (a phone) opens the same link after signing in there. Already
    signed in, the owner is never asked again: the gateway hands the session over to the preview host by
    itself.
  * A preview link is not for sharing. To show an app to other people, publish it (Publish, when the site has
    a publish domain). A build that contains its own private preview address is refused by Publish
    (`preview-link`, §13.13): rotate the link first.
  * The dashboard rotates a project's preview id:
    * the old address stops working at once, open tabs included: no project has the old id any more, so its
      cookies no longer pass and its hand-off answers 404;
    * the project server is restarted so that the UI's `previewBaseUrl` names the new address.
  * A preview id is still a secret: knowing one is what lets a page test whether its visitor owns that
    preview (Known limits). Ids are never logged.
  * With previews private, another user's generated code can no longer run in a halugraph user's browser
    under the preview domain. This also narrows what `preview_same_site: true` exposes.
* **Routing.** `GET` / `HEAD` only (else 405); proxied to the supervisor's `/pv/<slug>/<path>`. Requests without a
  valid preview access cookie are answered before any lookup, the same for every well-formed id (Preview
  access); with one, a project that is no longer the cookie's → the same. `/robots.txt` is the gateway's fixed
  `Disallow: /` (and `Disallow: /*`) for every visitor, answered before any lookup too (§13.14 Preview hosts). It
  keeps obedient crawlers out, but not a publicly posted link out of search results: rotate the link. A stopped
  workspace or a stopped project server → 503 "this preview is asleep — open the project to wake it" with
  `Retry-After: 60`: **a preview request never starts anything** (nor does the owner's), and preview requests are not
  activity. At most 600 preview requests per minute per IP. The request headers are the allowlist of §13.6 without
  the terminal token; an `Origin` that is the page's own (the public URL's scheme + the canonical `Host`, port as
  sent; a Host with a trailing dot or upper case is first sent to the canonical one with 301) is dropped, so the
  page's module
  scripts, `crossorigin` styles, fonts and images load even when the project server still has an older preview
  URL (a link rotated while it runs). Any other `Origin` is passed on, and the preview listener refuses it
  (§5.3).
* **Response policy.** Previews keep their own headers except `Set-Cookie` and `Service-Worker-Allowed`
  (dropped). Added: `Referrer-Policy: no-referrer` (no address or token leaks through Referer),
  `X-Robots-Tag: noindex, nofollow`, `Content-Security-Policy: frame-ancestors <public_url>` (only the UI's
  Preview panel may frame it), `Cache-Control: private, no-store` (no CDN cache rule may match a preview host:
  access control rests on it), `Cross-Origin-Resource-Policy: same-origin` and, over https,
  `Strict-Transport-Security`. There is no API or WebSocket on preview hosts; their only cookies are the
  gateway's preview access and state cookies (Preview access), never a build's. The gateway's own pages there
  (404, 401, 403, asleep, 429, errors) carry `frame-ancestors <public_url>` instead of `'none'`, so the Preview
  panel shows them. A service-worker script request gets the retiring worker.
* **DNS and TLS.** A proxied wildcard record `*.<preview_domain>` (Universal SSL covers one level) and a
  Cloudflare Origin CA certificate for `<preview_domain>, *.<preview_domain>` on the host. Later, listing
  `preview_domain` on the Public Suffix List would make previews of different projects cross-site with each
  other too. No Cloudflare rule that caches — "Cache Everything", an Edge TTL that overrides the origin, a Page Rule
  or Cache Rule that caches — may match the preview hostnames; a rule that bypasses the cache may (deploy/ornio/README.md
  step 8 has one, and its checklist checks a preview asset without the cookie: 401, never a cache hit).

* Previews also lose `Clear-Site-Data` (its `"cookies"` would clear the whole registrable domain, so a
  same-site preview could sign the user out).

#### Preview access

* **What it does.** A request to a preview host is served only with the gateway's **preview access cookie**.
  Without one it is answered before any project lookup, the same way for every well-formed preview id.
  * The cookie is host-only on `<preview-id>.<preview_domain>` and bound to one session, one user and one
    preview id. The gateway sets it at the end of a **hand-off**:
    1. **start**: the preview host redirects to the main site, which knows the session, and sets a **state
       cookie** in the browser;
    2. **hand-off**: the main site checks that the signed-in user owns the project with that preview id;
    3. **callback**: the main site redirects back to the preview host with a short-lived, single-use, signed
       **token**, bound to the state cookie. The callback sets the access cookie.
  * The main site's session cookie stays `__Host-` (host-only): a preview host never sees it.

* **URLs.**

  | URL | where | what |
  |---|---|---|
  | `GET /_/preview-handoff?id=<preview-id>&h=<state hash>&r=<path>` | public host | the **hand-off**. Signed in as the owner → 302 to the callback with a token. GET only. |
  | `POST /_/api/preview-handoff` `{id, h, r}` | public host | the **completion**: the UI page finishes a hand-off its Preview frame could not (The Preview frame). JSON, with the request checks of §13.3. → 200 `{url}`: the callback with a token. |
  | `GET /_/preview-auth?t=<token>&r=<path>` | preview host | the **callback**. It checks the token and the state cookie, sets the access cookie and answers 302 to `r`. GET only. |
  | `GET /_/preview-denied?r=<path>` | preview host | the **denied page**: "This preview could not be opened". The callback never shows a page itself. |

  * **Every `/_` path on a preview host belongs to the gateway and is never proxied.** The match is made after
    decoding unreserved percent-escapes, as `routeSegments` does (`/%5F/…` is `/_/…`). Only the two paths
    above exist; any other `/_` or `/_/…` path → the preview 404 (a service-worker script request there gets the
    retiring worker instead, Every preview request, step 5). A build lives under `/preview/` and its index at `/`,
    so nothing of a build is under `/_/`.

* **`r`, the path to land on.** It is the request's path and query on the preview host, as received (still
  percent-encoded, ASCII).
  * It goes into a URL only through `URLSearchParams` and is read back only with `.get()`. That yields exactly
    the received string.
  * A request where `id`, `h`, `r` or `t` appears more than once is refused: 400 at the hand-off and the
    completion; at the callback it fails like a bad token.
  * `safePreviewPath` checks the read-back value. It is accepted when it:
    * starts with `/`, not `//`;
    * has no `\`;
    * has only the characters `\x21`–`\x7e` (so no CR or LF can reach a `Location`);
    * is at most **600** characters;
    * is not `/_` or under `/_/`, after decoding unreserved escapes.

    Otherwise the request lands on `/`. When only the length fails, the path without its query is used if it
    fits.
  * Tampering with `r` gains nothing: it only picks a path on a host the cookie already opens.
  * **Why 600:** encoded, the hand-off path is then at most 87 + 3 × 600 = 1887 characters. That stays under the
    2048 of `safeReturnPath` and the dashboard's `safeRedirect`, so a signed-out visitor comes back to the same
    page after signing in.
  * At the completion a bad `r` is refused with 400 instead.

* **Every preview request.** Each step answers the same for every well-formed preview id until a valid cookie
  says otherwise:
  1. **Rate limit.** The `preview` bucket per IP (600 a minute) → 429 page.
  2. **Canonical host.** A Host with upper-case letters or a trailing dot → 301 to the canonical preview origin,
     same path and query, so that cookies and the callback live on one host.
  3. **Method.** Anything but GET or HEAD → 405 (`Allow: GET, HEAD`).
  4. **Path and query.**
     * A path problem (`proxyPathProblem`) or a non-ASCII query → the preview 404.
     * `/_/preview-auth` → the callback; `/_/preview-denied` → the denied page; any other `/_` path → the 404.
     * Only the callback is answered before step 5: a token there is burned and refused whatever the request, a
       service-worker script request included (Callback). Every other answer of this step goes to a request that
       step 5 did not take.
  5. **Service workers.** A request with `Service-Worker: script` or `Sec-Fetch-Dest: serviceworker` → 200 with
     the gateway's fixed **retiring worker**, at any path but the callback's, `/_` and path problems included:

     ```js
     self.addEventListener('install', () => self.skipWaiting());
     self.addEventListener('activate', (e) => e.waitUntil(self.registration.unregister()));
     ```

     * A worker of a build could otherwise serve the build after sign-out, revocation or rotation, without
       ever reaching the gateway, and would see the URLs of the frames it controls.
     * A build's `register()` therefore gets a worker that removes itself.
     * A worker registered before this change is replaced at its next update check (browsers make one when a
       page in its scope is opened) and removes itself too. A plain 403 or the preview 404 would leave it
       installed: a failed update keeps the old worker.
     * Before this change nothing under `/_` was reserved, so an old build's worker may live at `/_/sw.js` (or
       `/%5F/sw.js`). That is why the reserved paths do not answer a worker-script request with the 404.
     * **Then `/robots.txt`.** A request for exactly `/robots.txt` (any query) → 200 with the fixed `Disallow` file of
       §13.14 (Preview hosts), the same for every visitor and every id, `Cache-Control: public, max-age=86400`. Like
       the worker it comes before the foreign-subresource check and any cookie, so it reads no store, and a build's
       own `robots.txt` is never served.
  6. **Foreign subresources.** A request whose `Sec-Fetch-Site` is present and not `same-origin`, and which is not
     a navigation (below), → the 401 page.
     * A build's own subresources are same-origin, and the UI never loads a preview's files (§13.6).
     * Together with `Cross-Origin-Resource-Policy: same-origin`, this keeps other pages from including a
       preview's files with the owner's cookie. That matters in a browser that ignores `Partitioned`, and
       between previews of the same site.
  7. **The access cookie.** Its parts are checked in order:
     * format and length (≤ 512 characters), the MAC in its canonical spelling (Tokens, Verification, step 2);
     * the MAC (one HMAC-SHA-256, constant-time), before anything is parsed;
     * the schema;
     * `p` equal to the Host's id;
     * `e` later than now;
     * **the session is alive** (Liveness, below);
     * `UserStore.ownPreview(u, p)` → `{slug, login}` of user `u`'s project with that preview id, or null. That is
       one `stat` of the profile; its parse is cached and nothing is cloned. The login is what `acl.decide` needs.
       A store without `ownPreview` falls back to `UserStore.get` (one clone);
     * `acl.decide` (in memory) allows the user.

     **A verified value is remembered.** A value whose MAC and schema checked out is kept by its exact text (the
     latest 4096 values), so a value seen before costs no HMAC and no parse: at most one HMAC per distinct cookie
     value. `p`, `e`, the session, the owner and the ACL are checked on every request.

     **No valid cookie.** A cookie that was present but failed is cleared (`Max-Age=0`) on the answer.
     * A **navigation** (GET, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest` `document`, `iframe` or `frame`,
       no `Sec-Purpose`) → the **start**: 302 to the hand-off, with a new state cookie.
       * The **loop guard** applies first: a navigation that brings a done marker less than 30 s old, or more
         than 4 cookies of the access cookie's name, gets the 403 "could not open" page instead (Loop guard).
     * A **GET without `Sec-Fetch-Mode`** (curl, an agent, a link previewer, a browser without Fetch Metadata)
       → the **401 page** with the link "Open this preview" to the hand-off URL. It also sets a new state cookie,
       so that the link works for a browser that follows it.
     * Everything else (HEAD, scripts, styles, `fetch`, images, `<object>` / `<embed>`, speculative loads with
       `Sec-Purpose`) → the 401 page without a state cookie. A redirect to the main site would only be refused
       there (§13.3), and a speculative load must not start a hand-off.
  8. **Sliding renewal.** A valid cookie with less than 6 h left gets a new cookie (`Set-Cookie`) on this
     answer, whatever the request is. Its `i` is now and `e = min(now + 12 h, the session's expiresAt)`.
  9. **Asleep.** `peekProject(u, slug)` null → the asleep 503 (`Retry-After: 60`). A preview request never starts
     anything and is not activity.
  10. **Proxy** to `/pv/<slug><path>` as before: the request allowlist without the terminal token, the page's own
      `Origin` dropped, and the response policy below. The `Cookie` header is never forwarded (§13.6
      allowlist), so neither the access cookie nor the state cookie reaches the workspace.

* **Response policy of preview hosts.** These headers go on every answer of a preview host: proxied answers,
  the gateway's pages, redirects, the retiring worker and the fixed `/robots.txt`.
  * `Cache-Control: private, no-store` — except the fixed `/robots.txt`, the same text for everyone: `public,
    max-age=86400` (§13.14 Preview hosts).
  * `Cross-Origin-Resource-Policy: same-origin`, replacing a build's own.
  * `Referrer-Policy: no-referrer`.
  * `X-Robots-Tag: noindex, nofollow`.
  * `X-Content-Type-Options: nosniff`.
  * `Content-Security-Policy: frame-ancestors <public_url>`. A build's own CSP is kept besides it; the
    gateway's pages have their own.
  * Over https, the public host's `Strict-Transport-Security`.
  * A build's `Set-Cookie`, `Service-Worker-Allowed` and `Clear-Site-Data` are dropped as before. The only
    cookies a preview host sets are the gateway's.
  * **No CDN may cache a preview host.** Access control now rests on `no-store`. A cache rule that matches
    preview hosts (Cloudflare "Cache Everything", or an Edge TTL that overrides the origin) would serve one
    owner's build to anyone, because the cache key ignores cookies. The deployment checklist tests it
    (deploy/ornio/README.md).

* **Hand-off** (`GET /_/preview-handoff`, public host), in this order:
  1. **Fetch Metadata.** A GET to exactly this path with `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest`
     `document`, `iframe` or `frame` passes, whatever `Sec-Fetch-Site` says. This is the only page a frame
     navigation may reach from another site (§13.3). A frame from any other top-level site never carries the
     `Lax` session cookie, so there it can only reach the signed-out answer. A request without Fetch Metadata
     passes too (step 4 treats it as top-level). Everything else is refused with 403 and mints nothing:
     * another site's `fetch` or subresource (`Sec-Fetch-Site` present and not `same-origin`): §13.3 refuses it,
       with a `request-refused` line, as everywhere;
     * a same-origin `fetch` or subresource, and a speculative load (`Sec-Purpose`) from anywhere: the hand-off
       itself answers a plain 403 page ("Not allowed"), with no audit line. halugraph's own pages, the only
       same-origin ones, make no such request.
  2. **Method.** Anything but GET → 405 `Allow: GET`. HEAD is refused too: minting a token is not a read.
  3. **Parameters.**
     * Each of `id`, `h` and `r` appears exactly once.
     * `id` matches `PREVIEW_ID_RE`.
     * `h` is 43 base64url characters.
     * Otherwise 400. `r` → `safePreviewPath`.
  4. **Signed out:**
     * top-level (`Sec-Fetch-Dest: document`, or no Fetch Metadata) → 302
       `/_/auth/login?return=<this path and query>`. `safeReturnPath` keeps it, so after signing in (GitHub, or
       `/_/signin` with `auth: password`) the browser comes back here;
     * in a frame → the **frame page** (401, Pages, below). Sign-in never runs inside a frame: GitHub refuses
       framing, and a password form belongs in a top-level tab.
  5. **Access removed** (the ACL denies the user) → the access-removed page.
  6. **Rate limit.** The `preview-handoff` bucket of the session (30 a minute, burst 30) → the 429 page
     (`cloud-rate-limited`).
  7. **Owner check.** The user's own profile must hold a project whose `previewId` is `id`.
     * The check uses `who.user.projects`, which costs O(projects), and never reads another user's profile.
     * Not found, or not the owner (admins included) → **the same preview 404 page as the preview host's**, plus a
       `request-refused` audit line with reason `preview-not-owner` (§13.10). The audit line names neither the
       id nor the query.
  8. **The owner** → mint a token bound to `h`, then 302
     `<preview origin of the gateway's record>/_/preview-auth?t=<token>&r=<r>`. The preview origin comes from
     the gateway's own project record, never from a workspace.

  Every answer carries `Cache-Control: private, no-store`, `Referrer-Policy: no-referrer` and
  `X-Content-Type-Options: nosniff`. Its pages are those of the next bullet.

* **Pages of the hand-off.** They are served by the main site, which is same-origin with the UI. The Preview
  frame's sandbox has `allow-scripts allow-same-origin`, so a script on such a page inside the frame could lift
  the sandbox.
  * **Rule** (tested): every page `/_/preview-handoff` answers uses `PLAIN_PAGE_CSP`, which allows no script at
    all.
  * Only `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN` are relaxed, so the Preview panel can show
    them.

* **Completion** (`POST /_/api/preview-handoff`, public host).
  * JSON `{id, h, r}`, with the request checks of §13.3: an exact `Origin`, JSON only, Fetch Metadata
    `same-origin`.
  * The checks are those of the hand-off's steps 3 and 5–7. Their answers are JSON:
    * 400 for bad parameters, a bad `r` included;
    * 401 signed out;
    * 403 access removed;
    * 404 `not-found` (not the owner, admins included);
    * 429 `cloud-rate-limited` (the same `preview-handoff` bucket).
  * → 200 `{url}` with `Cache-Control: no-store`. `url` is the callback, on the record's preview origin, with a
    token bound to `h`.
  * Only the UI page calls it, for its own Preview frame (The Preview frame, below). The token is bound to `h`,
    the hash of a state cookie that exists only in that frame's cookie partition, so `url` is useless anywhere
    else.

* **Callback** (`GET /_/preview-auth`, preview host):
  1. The steps 1–4 of every preview request (rate limit, canonical host, method, path).
  2. **GET only.** HEAD → 405 `Allow: GET`. Redeeming is not a read: a HEAD must not use up a token.
  3. **Navigations only.** A request with Fetch Metadata that is not a navigation → an empty 403. It still
     burns the token if the MAC verifies (step 4): an `<img>`, a `fetch` or a service-worker script request
     cannot redeem one.
  4. **Token verification** (Tokens, below). Any token whose MAC, schema, boot id and expiry check out is burned
     at this point, whether it then succeeds or not.
  5. **Success:**
     * `Set-Cookie` sets the access cookie;
     * the state cookie is replaced by a **done marker** (`Max-Age=30`, Loop guard);
     * 302 with `Location: <r>` (path-absolute: the same host).
  6. **Failure:**
     * a valid access cookie for this host is present → 302 to `r`. This covers a reload of a used callback URL,
       the Back button, and a second tab that lost the race;
     * otherwise → 302 to `/_/preview-denied?r=<r>`, and a journal line
       `gateway: cloud-preview-token: <reason> (client <network>)`: `<network>` is the IPv6 /64 or the IPv4
       address, at most one line a minute per network. It never holds a token, `h`, a cookie or a preview id.
     * **No page is ever shown at a URL that holds a token.** A failed callback leaves no token in a document's
       URL, the history entry's URL or a script-readable `location`.
     * The callback never redirects to the main site, so no combination of blocked cookies makes a loop through
       it.
  7. Every answer carries the preview response policy above (`private, no-store`, `no-referrer` …).

* **Denied page** (`GET` / `HEAD /_/preview-denied?r=`).
  * A valid access cookie is present → 302 to `r`.
  * Otherwise → 403 "This preview could not be opened", with:
    * "Try again": `r`, in the same frame or tab, which restarts the hand-off;
    * "Open in a new tab": `r`, `target=_blank`, `rel=noopener`.
  * The page is the same for every id.

* **Tokens** (the `t` parameter).
  * Format:

    ```
    t = "1." payload "." mac
    payload = base64url(UTF-8 JSON {"p", "u", "s", "h", "n", "b", "e"})
    mac = base64url(HMAC-SHA-256(K_token, "1." payload))
    ```

  * The payload keys:
    * `p`: the preview id;
    * `u`: the user id;
    * `s`: the session's `publicId`;
    * `h`: the state hash of the hand-off;
    * `n`: a nonce, 16 random bytes, base64url;
    * `b`: the gateway's **boot id**, 8 random bytes made at each gateway start;
    * `e`: the expiry, mint time + **60 000** ms on the gateway's monotonic clock. Tokens never cross a gateway
      start (`b`), so a wall-clock step (NTP) cannot stretch them.
  * **Keys.** All three are derived once at start from `session-key` (§13.9):
    * `K_token = HMAC-SHA-256(session-key, "halugraph preview token v1")`;
    * `K_cookie = HMAC-SHA-256(session-key, "halugraph preview cookie v1")`;
    * `K_state = HMAC-SHA-256(session-key, "halugraph preview state v1")`.

    **Why `session-key`.** It is the gateway's 32-byte secret, already loaded in both `auth` modes and by the
    `process` backend. A separate secret would add a credential file, a `LoadCredential=`, a `doctor` check and
    a drop-in per auth mode, and buy nothing.

    **Why derived keys.** They keep the audit chain (which MACs with the raw key), the tokens, the access
    cookies and the state cookies apart: a MAC of one kind never verifies as another.

    **Rotating `session-key`** ends every preview cookie (one silent hand-off each). It breaks the audit chain's
    continuity as it does today.
  * **Verification**, in this order; the first failure refuses:
    1. length ≤ 512 characters (before any HMAC);
    2. the shape `1.<base64url>.<43 base64url>`, the MAC in its canonical spelling only: its last character
       carries 4 bits and two zero bits (one of `AEIMQUYcgkosw048`), so no second spelling of the same 32 bytes
       verifies. The access and state cookies are checked the same way;
    3. the MAC, compared with `timingSafeEqual`, before anything is parsed;
    4. a strict JSON schema: exact keys and types, `p` matching `PREVIEW_ID_RE`, `h` 43 base64url;
    5. `b` equal to this gateway's boot id;
    6. `e` later than now (monotonic);
    7. **the nonce is burned now**: refused if it was used before;
    8. `p` equal to the Host's preview id;
    9. a valid **state cookie** (signature, not a done marker, its `p` equal to the Host's id, at most 600 s
       old) whose SHA-256 equals `h` (constant time);
    10. the session alive for user `u` (Liveness);
    11. `UserStore.ownPreview(u, p)` and the ACL.
  * **Single use.** A burned nonce is kept in memory until its token's `e` plus 5 s.
  * **The boot id** refuses tokens minted before the last gateway start, so a restart never reopens the 60 s. A
    hand-off in flight across a restart fails once ("Try again").

* **The state cookie.** Name `__Host-halugraph-preview-state`. Its value is signed:

  ```
  "1." payload "." base64url(HMAC-SHA-256(K_state, "1." payload))
  payload = base64url(UTF-8 JSON {"p", "x", "i", "d"?})
  ```

  * `p` is the preview id, `x` 16 random bytes, `i` the issue time (ms).
  * `d: 1` marks a **done marker**. A done marker never matches a token.
  * The hand-off's `h` = base64url(SHA-256(the whole cookie value)).
  * Attributes: those of the access cookie, with `Max-Age=600` (time for a sign-in on the way), or
    `Max-Age=30` for a done marker.
  * A new value comes with every start. The callback replaces it with a done marker on success.
  * A failure leaves it in place: clearing it would break a hand-off that another tab has in flight.
  * **Why signed.** A preview's own script can write a cookie of that name (not `HttpOnly`) whenever none
    exists. A value it made up never verifies.
  * Two tabs that start a hand-off at the same moment overwrite each other's state: the later one wins, and the
    other's callback finds the winner's access cookie and goes on to `r` (Callback, failure).

* **The access cookie.**
  * **Name:** `__Host-halugraph-preview`. Over plain http (development only) the names are `hlg_preview` and
    `hlg_preview_state`, as for the session cookie.
  * **Value:**

    ```
    "1." payload "." base64url(HMAC-SHA-256(K_cookie, "1." payload))
    payload = base64url(UTF-8 JSON {"p", "u", "s", "i", "e"})   (i = issued, e = expiry, ms)
    ```

    It is about 200 bytes and holds no secret. The MAC is what makes it valid.
  * **Attributes over https, in every deployment:**
    `Secure; HttpOnly; SameSite=None; Partitioned; Path=/; Max-Age=<⌈(e − now) / 1000⌉>`.
    * **Partitioned** (CHIPS) keys the cookie to the top-level site.
      * In the Preview frame the top-level site is the public host's site.
      * In a top-level tab it is the preview's own site.
      * With `preview_same_site: true` (ornio) those are one site, so one hand-off serves the panel and a new tab.
      * With a separate preview domain they are two partitions, each filled by its own hand-off.
    * **`SameSite=None`** lets the cookie work in a cross-site Preview frame. It opens no CSRF: a preview host
      takes only GET and HEAD. It opens no script inclusion either:
      * a page of another top-level site sees neither partition;
      * where a browser ignores `Partitioned`, the foreign-subresource check (step 6) and
        `Cross-Origin-Resource-Policy: same-origin` refuse what other sites include.
    * **`preview_same_site` no longer chooses anything at runtime.** The cookie and the flows are the same in
      both setups. A setting judged wrong (the config's same-site test looks only at the last two labels, so
      `halugraph.co.uk` and `hlgpv.co.uk` count as one site) only changes which path the Preview frame takes
      (The Preview frame).
  * **Over plain http** (development only): the attributes of https,
    `Secure; HttpOnly; SameSite=None; Partitioned; Path=/; Max-Age=…`; only the names lose `__Host-` (`hlg_preview`,
    `hlg_preview_state`).
    * Chromium treats `http://localhost` and `http://*.localhost` as secure contexts: it stores and sends `Secure`
      and partitioned cookies there, in a cross-site Preview frame and in a top-level tab alike (measured with
      Chromium 153 before this was built). Development and the e2e suite (`hlg.localhost`, previews on
      `hlgpv.localhost`, or on `hlg.localhost` with `previewSameSite`) therefore run the flows of production, the
      cross-site Preview frame included.
    * **Limit:** on any other plain-http host (`insecure_dev` with a LAN address or name) browsers drop `Secure`
      cookies, so no state or access cookie is kept and every preview ends at the "could not open" page. Develop on
      a `*.localhost` name.
    * Not chosen: `HttpOnly; SameSite=Lax` without `Secure` over http. It would lose the cross-site Preview frame
      in development and make development differ from production.
  * **No `Domain`** (`__Host-` forbids one): the cookie reaches only its own preview host.
  * **Lifetime:** `e = min(i + 12 h, the session's expiresAt)`. It slides (step 8): any answer re-issues it once
    it has less than 6 h left, as long as the session lives. A running app, a frame and a tab therefore keep
    working without any redirect.
  * **Which cookies the gateway reads.**
    * Only these names, and only the `__Host-` names over https.
    * A new reader returns every value of a name, not only the first. A browser may hold a partitioned and an
      unpartitioned one, and an old browser may hold a junk value a script wrote.
    * At most 4 are tried; the first valid one counts.
    * More than 4 count as no cookie, and a navigation then gets the 403 page, never a 302 (Loop guard).

* **Loop guard.** The only cycle the flows allow runs through a successful callback:
  callback → `r` → no valid cookie → start → … It happens when the browser does not keep or does not send the
  access cookie it was just given.
  * The callback therefore leaves a done marker.
  * A navigation without a valid access cookie that brings a done marker less than 30 s old gets the 403 "could
    not open" page, never a second start. So does one that brings more than 4 access cookies.
  * A broken cookie jar costs at most one extra round trip, never `ERR_TOO_MANY_REDIRECTS`.
  * There is no renewal by redirect, so a session's last hours cannot loop either.

* **Liveness** (is the cookie's session still alive?).
  * In memory, a map from session `publicId` to `{userId, expiresAt, checkedAt, ended}`.
  * A **warm entry** passes with no store read when all of these hold:
    * not ended;
    * `userId = u`;
    * `now < expiresAt`;
    * `now − checkedAt < 60 s`.
  * Otherwise the gateway reads the store once with `SessionStore.peek(publicId)` (a store without the optional
    `peek`: the user's `SessionStore.list`). There is at most one read in flight per session; concurrent requests
    wait for it. `peek` never touches `lastUsedAt`.
    * Live → the entry is refreshed.
    * Null (unknown, expired, ended) → the entry is marked ended.
  * `SessionStore.onEnded` marks the entry ended at once. An end that arrives while a `peek` is in flight wins.
  * Entries unused for 15 min are dropped, so the map holds only sessions that recently used a preview.

* **Revocation.** Access ends with the session, at the preview's next request:

  | what ends access | how the preview learns | when |
  |---|---|---|
  | Sign out, ending one session, **Sign out everywhere**, an admin's "End sessions", the 20-session cap, a new sign-in at that browser | `onEnded` marks the session ended | the next request |
  | `users revoke`, removal from the ACL | `acl.decide` on every request; the sessions also end within 15 s (`revoked`) | as soon as the marker (≤ 5 s) or the reload (≤ 10 s) applies |
  | password change (`auth: password`) | the sessions end within 15 s (`password-changed`) → `onEnded` | ≤ 15 s |
  | idle or absolute expiry | `e` never passes the session's `expiresAt` as last seen; `peek` reports a session that expired meanwhile | at expiry, or ≤ 60 s after |
  | rotation, trash | `ownPreview` finds no project with the old id | the next request |
  | a session file removed behind the gateway's back | the 60 s re-read | ≤ 60 s |
  | gateway restart | the map starts empty: the first request per session reads the store; tokens of the old boot are refused | the next request |

  A preview cookie is never a session of its own. It is not listed in the dashboard, and ending its session is
  the only way, and always a way, to end it.

* **Cost per request.**

  | request | cost |
  |---|---|
  | without a cookie, or with one whose MAC fails | no store at all: no `byPreviewId` (previews no longer use it), no profile, no session read |
  | with a valid cookie | one HMAC and one JSON parse per distinct cookie value (a verified value is remembered, step 7), `ownPreview` (one `stat`, no clone), map look-ups. **The session store is read at most once per session per 60 s** (coalesced), plus once per session after a gateway start. A page with 200 subresources makes at most one session read a minute. |
  | each hand-off | one `sessions.get` on the main site (its usual one, which touches `lastUsedAt` at most every 5 min) |

  Today `byPreviewId` reads every profile on every preview request, so the authenticated path is cheaper than
  that.

* **The Preview frame** (the UI's Preview panel on a hosted page, §13.6 item 4).
  * **The frame's `src` is the plain preview URL** from the first render, with the sandbox from the first render.
    A navigation without a cookie then runs the hand-off inside the frame.
    * The `allow` list (microphone, camera, MIDI, clipboard, fullscreen …) applies to the origin of `src`. So
      `src` is always on the preview host, never a main-site URL: the plain URL, or the callback URL of a
      completion.
  * **Same-site setup** (`preview_same_site: true`, ornio). The hand-off completes inside the frame by itself.
    Top-level is https://halugraph.com:

    | # | frame request | Fetch Metadata | cookies sent | answer |
    |---|---|---|---|---|
    | 1 | `GET https://<id>.halugraph.com/preview/latest/` | `same-site`, `navigate`, `iframe` | none yet | 302 → `https://halugraph.com/_/preview-handoff?…`; sets the state cookie (partition halugraph.com) |
    | 2 | `GET https://halugraph.com/_/preview-handoff?…` | `same-site`, `navigate`, `iframe` (allowed for this path only) | `__Host-halugraph`: it is `Lax`, and the top level, every ancestor and every hop are same-site | 302 → `https://<id>.halugraph.com/_/preview-auth?…` |
    | 3 | `GET https://<id>.halugraph.com/_/preview-auth?…` | `same-site`, `navigate`, `iframe` | the state cookie | 302 → `/preview/latest/`; sets the access cookie and the done marker |
    | 4 | `GET https://<id>.halugraph.com/preview/latest/` | `same-site`, `navigate`, `iframe` | the access cookie | 200 with `frame-ancestors https://halugraph.com` and no `X-Frame-Options` → rendered |

    * Browsers enforce `X-Frame-Options` and `frame-ancestors` only on the response a frame renders. The 302s
      carry neither; they carry `no-referrer` and `private, no-store`.
    * The UI page's `frame-src https://*.<preview_domain> 'self'` already allows every hop: CSP checks each
      redirect.
    * The session cookie stays `SameSite=Lax`.
    * A top-level tab of the same preview later shares the frame's partition and needs no hand-off.
  * **Cross-site setup** (a separate `preview_domain`). The frame is a third-party context.
    * Hop 2 runs on the main site, inside a frame whose redirect chain passed through another site. Whether the
      browser sends the `Lax` session cookie there differs between browsers and versions; halugraph does not
      rely on it:
      * **sent** (Chromium 153 sends it) → the hand-off completes as in the same-site table;
      * **not sent** → hop 2 answers the frame page (401). The frame then rests on a main-site page, which is
        same-origin with the UI. The UI then runs the **completion**:
        1. The panel's `onLoad` reads `iframe.contentWindow.location`. The read is allowed because the sandbox
           has `allow-same-origin`, and it throws for a preview-host page, which is then left alone.
        2. When the frame rests on `/_/preview-handoff`, the panel takes `id`, `h` and `r` from that URL and
           posts them to `POST /_/api/preview-handoff`.
        3. It checks that the answer's `url` is on the frame's own preview origin, with path `/_/preview-auth`.
        4. It sets the frame's `src` to `url`. The callback finds the state cookie that hop 1 left in the frame's
           partition, and the build follows.
      * At most one completion runs per frame mount (the panel's `frameKey`).
      * Meanwhile the panel covers the frame with "Opening the preview…" and does not count the hand-off page's
        `onLoad` as the build loaded.
      * When the completion is refused:
        * 401 → the signed-out handling of §13.6 item 3;
        * 404 → "This preview’s address changed — reload the page";
        * 429 → "Too many preview sign-ins — wait a minute, then reload";
        * any other failure → the frame page stays, with its "Open in a new tab".
    * **Why the completion is safe:**
      * Its token is bound to the state cookie in the frame's own partition, so its `url` opens nothing anywhere
        else.
      * The completion reads only a URL; the main-site pages run no script (Pages of the hand-off).
      * A build that navigates its frame to a made-up hand-off URL makes the UI mint a token bound to a state the
        frame does not hold. The callback burns that token and fails, and the build never sees it:
        * the callback is never proxied;
        * service workers are retired (step 5);
        * a failed callback shows no page at the token's URL.
  * **What works:**

    | browser | Preview frame, same-site setup | Preview frame, separate preview domain | top-level tab, phone |
    |---|---|---|---|
    | Chromium (Chrome, Edge) | yes | yes: partitioned cookies (CHIPS, Chrome ≥ 114), also with third-party cookies blocked | yes |
    | Firefox | yes | yes, expected: Total Cookie Protection keeps third-party cookies per top-level site | yes |
    | Safari | yes | **no**, expected, while Safari blocks third-party cookies (its default) and keeps no partitioned ones: the frame ends at the "could not open" page, whose "Open in a new tab" works | yes |
    | without Fetch Metadata (Safari < 16.4, Chromium < 76, Firefox < 90) | one click: the 401 page's "Open this preview" | one click, then as the row of that browser | one click |

    * The e2e suite runs Chromium only (§13.11). Chromium 153 sends the `Lax` session cookie on hop 2 of a cross-site
      frame, so the hand-off completes inside the frame by itself; the suite reaches the completion in a Chromium
      that counts the redirect chain for `SameSite` (`--enable-features=CookieSameSiteConsidersRedirectChain`), which
      withholds that cookie as other browsers may. (`page.route` cannot hold it back: Playwright does not route the
      hops of a redirect chain.)
    * The Firefox and Safari columns of the cross-site setup are expectations, and so is Chromium's "also with
      third-party cookies blocked" (no way to turn the blocking on was found in the e2e Chromium). Check them by hand
      before a cross-site deployment. ornio runs the same-site setup.
  * **The URL shown is never a callback URL.** The URL bar, Copy, "Open in a new tab", the status bar link and the
    Compiles panel's Open show and use the plain URL. A top-level navigation runs the hand-off by itself (the
    `Lax` session cookie goes with a top-level GET in both setups).
  * **Not used:** the Storage Access API and `allow-storage-access-by-user-activation` (Not in this version).

* **Referer, logs and history.**
  * **Referer.**
    * The token exists in only two places: the hand-off's 302 `Location`, and the callback's request URL (or the
      completion's JSON answer, inside the UI page).
    * The callback answers with a 302, so its URL never becomes a document and never a referrer.
    * The request after it carries the initiator's referrer, and with `Referrer-Policy: no-referrer` on every hop
      it carries none.
    * The UI page sends `same-origin`, and builds send nothing (`no-referrer`).
  * **Logs.**
    * Apache logs `%U` (the path without its query), and the gateway logs paths only (`request-refused`, ≤ 200
      characters). Neither ever sees a token, a state hash or a preview id from a hand-off query.
    * Tokens, `h` and the cookies are never written to the audit log or the journal (§13.10).
    * Cloudflare may log full URLs. A logged token is worthless: it is single-use, it lasts at most 60 s, and it
      needs the state cookie of the browser it was minted for.
  * **History.** A used callback URL that is revisited lands on `r` while the cookie is valid, else on the
    denied page.

* **Pages and answers of preview access.** Every page is server-rendered, has no script and is the same for
  every id (a link may contain the id the request named).
  * Pages on a preview host get `frame-ancestors <public_url>` and no `X-Frame-Options`, so the Preview panel
    shows them.
    * **The 404, asleep, 429, 405 and proxy-error pages of preview hosts change the same way.** Today their
      `frame-ancestors 'none'` and `X-Frame-Options: DENY` leave the panel blank.
  * Main-site hand-off pages follow the rule in Pages of the hand-off.

  | host | answer | when |
  |---|---|---|
  | preview | 302 to the hand-off + state cookie | a navigation without a valid cookie |
  | preview | 401 "Open this preview from halugraph" with the link "Open this preview" and, for agents, "Inside a halugraph workspace, use the project’s local preview address (hosted.localPreviewBaseUrl). If the project has no such address, its workspace runs an older halugraph: ask the project’s owner to restart the workspace (Restart workspace)." + state cookie | a GET without `Sec-Fetch-Mode` |
  | preview | 401, the same page without a state cookie (no body for HEAD) | every other request without a valid cookie; a foreign subresource |
  | preview | 403 "This preview could not be opened" ("Try again", "Open in a new tab") | `/_/preview-denied`; the loop guard; more than 4 access cookies |
  | preview | 404 "There is no such preview." | a path problem, a reserved `/_` path |
  | preview | 503 "This preview is asleep" (`Retry-After: 60`) | the owner's workspace or project server is stopped |
  | preview | 200 the retiring worker | a service-worker script request, at any path but the callback's |
  | preview | 200 `User-agent: *` / `Disallow: /` / `Disallow: /*` (§13.14) | `/robots.txt`, for every visitor |
  | preview | 301, 405, 429 | canonical host; method; rate limit |
  | main | 302 to sign-in | the hand-off signed out, top-level |
  | main | 302 to the callback | the hand-off for the owner |
  | main | 401 frame page "Opening the preview… — if it does not open, open it in a new tab" (link: the plain preview URL, `target=_blank`, `rel=noopener`) | the hand-off in a frame that carried no session |
  | main | 404, the preview 404 page | an unknown id, or another user's (admins included) |
  | main | access removed | the ACL denies the user |
  | main | 400 | a malformed or repeated parameter |
  | main | 429 (`cloud-rate-limited`) | the `preview-handoff` bucket |
  | main | 405 `Allow: GET` | anything but GET to the hand-off |

* **HEAD.**
  * Unauthenticated, a HEAD to a preview host gets the 401 without a body and without a state cookie. It is the
    same for every id and never starts a hand-off.
  * Authenticated, it is proxied as today.
  * The hand-off and the callback answer HEAD with 405 (`Allow: GET`): minting and redeeming tokens are not reads.
  * The denied page answers HEAD as GET, without a body.
  * Unauthenticated `Range`, `If-None-Match` and `If-Modified-Since` never reach a build: such a request gets
    the 302 or the 401, never a 206, 304 or 416.

* **Inside the workspace.**
  * The agent, curl and Playwright run in the workspace and cannot pass a hand-off: they hold no halugraph
    session. They use the project server's **preview listener**, `http://127.0.0.1:<previewPort>/preview/`.
    * That listener already admits its own `Host` and `Origin`.
    * Loopback is a secure context, so microphone and camera work in a headless browser there too.
    * With the `docker` backend only the workspace's own processes reach it: the container's own network
      namespace, its own bridge network, the project server on 127.0.0.1.
    * The `process` backend (`insecure_dev` only) puts every workspace's listeners on the host's loopback, where
      any local user can reach them, as in local mode.
  * **The contract** (additive): `HostedInfo.localPreviewBaseUrl?: string` = `http://127.0.0.1:<previewPort>/preview/`.
    * Only a hosted project server sets it. Its port changes when the project server restarts, so every text is
      computed per event, as today.
    * `ProjectInfo.previewBaseUrl` stays the public URL: the UI, the dashboard and the spec's other users rely
      on it.
    * It reaches the agent through `info` / `GET /api/project`, MCP `project_info`, the `halugraph://project`
      resource and the hello answer's `project`.
    * The MCP `project_info` description gains "(in a hosted workspace, `hosted.localPreviewBaseUrl` is the
      preview address you can open)".
    * The comments on `CompileEvent.previewUrl` and `CompileRecord.previewUrl` say the same.
    * It comes from the untrusted workspace. **The UI, the dashboard and the gateway never read, frame, link
      or follow it** (a test scans `src/ui`, `src/dashboard` and `src/cloud`).
    * Local mode is unchanged: there is no `hosted` there.
  * **The API listener's `/preview*`** in hosted mode now answers 302 to the fixed origin of
    `hosted.localPreviewBaseUrl` (`http://127.0.0.1:<previewPort>`), whatever the request's Host. It does so
    over TCP and over the agent socket alike. It used to go to the public preview origin.
    * Only clients inside the workspace reach that listener: the gateway answers `/<login>/<slug>/preview…`
      itself (302 to the preview host).
    * An agent that follows `<url>preview/latest/` therefore gets a build, not a refusal.
  * **Compile events and records are unchanged.** `CompileEvent.previewUrl` and `CompileRecord.previewUrl` stay
    paths (`/preview/<id>/`), valid on both origins: the UI resolves them against the public base, the agent
    texts against the local one.
  * **Agent texts** (`src/server/instructions.ts`).
    * They change only when `hosted.localPreviewBaseUrl` is present, and **the sentence is the same in both
      dialects**: it names neither the client nor an MCP tool.
    * In local mode every text stays byte for byte what it was.
    * The quotes below set addresses and field names in code marks for reading; the texts themselves carry none.
    * Compile step 9:

      > 9. The build will be served inside this workspace at `<local><id>/` (and as the latest build at
      > `<local>latest/`) — test it there with curl or Playwright, where your sandbox allows local connections;
      > halugraph copies it to `agents/compiles/build/latest/` itself. The artist sees it in the Preview panel at
      > `<public><id>/`; that address opens only in their signed-in browser, never from this workspace.

    * Hello gets one more line after "Connected to …":

      > Builds are served inside this workspace at `<local>` (`hosted.localPreviewBaseUrl`) — test them there.
      > The artist's preview address (`previewBaseUrl`, `<public>`) opens only in their signed-in browser, never
      > from this workspace.

    * **Playwright in the workspace.** A hosted project server whose environment has `HALUGRAPH_PLAYWRIGHT_VERSION`
      = exactly `x.y.z` (the image sets it; read once at start) publishes it as `HostedInfo.playwrightVersion?`
      (additive). Only that server's own environment sets it: a value in the supervisor's info is dropped, and the
      gateway never sets one. Every agent gets the hello while a project's AGENTS.md stays as it was created, so the
      hello and step 9 name it (an agent once looked with `which chromium` and `ls ~/.cache/ms-playwright` and
      concluded there was no browser). The same text in both dialects:
      * Hello: one more line after the preview line (after "Connected to …" when there is none):

        > Playwright `<version>` with Chromium, Firefox and WebKit is installed here: `playwright`, `chromium` and
        > `firefox` are on the PATH, the browsers in `$PLAYWRIGHT_BROWSERS_PATH` — never install browsers or another
        > Playwright version; in an app, add it with
        > `npm install --save-dev "@playwright/test@$HALUGRAPH_PLAYWRIGHT_VERSION"`.

      * Compile step 9 (the hosted one): "test it there with curl or Playwright" becomes "test it there with curl or
        Playwright (`<version>` and its browsers are installed here; never install others)".
      * Without the variable, or with any other value (a prerelease, a `v`, whitespace), every text stays byte for
        byte what it was; local mode never has it.

    * Templates are not changed. A project's `process/compile.md` and `tools/doc/halugraph-client.md` are seeded
      once and frozen. Their local example (`http://127.0.0.1:4748/preview/`) already has the local shape.
    * A project created before this change that resolves a `previewUrl` against `previewBaseUrl` by itself gets
      the 401 page, which points it to `hosted.localPreviewBaseUrl`. The generated texts carry the hosted rule.
    * An agent of a workspace still on an older image (after a release, until the workspace restarts) is told
      the public address and gets that 401 too. Its project server publishes no `hosted.localPreviewBaseUrl`, so
      the page also says that a project without one needs its workspace restarted (**Restart workspace**).

* **Dashboard and documentation.**
  * The dashboard's **Preview link…** dialog keeps its link, Copy, Open and **Rotate link…**. Its text becomes:

    > Only you can open this link — in a browser where you are signed in to halugraph (on a phone, sign in there
    > first). It shows the project's builds while the project is running.

    It adds "To show an app to other people, publish it." only while the site has a publish domain.
  * The rotate confirmation:

    > The current link stops working at once, also in tabs that have it open. If the project is running it
    > restarts, so the Preview panel uses the new link.

  * The asleep notice is unchanged.
  * The hosted Preview panel's Copy tooltip reads "Copy the testing URL (on your phone, sign in to halugraph
    there first)". Local mode keeps its text.
  * docs/user/cloud.md, the section "Previews are private" (it was "Previews are capability links"), covers:
    * who can open a preview;
    * a phone: sign in first, and no password again while signed in;
    * Publish for sharing, where the site has a publish domain;
    * rotating;
    * the Safari note for a separate preview domain;
    * the agent's local preview address.
  * docs/user/troubleshooting.md, "A preview does not open (halugraph.com)", covers "This preview could not be
    opened", "Open this preview from halugraph" and "There is no such preview.": what each means, and the Safari
    case.

* **Audit** (§13.10).
  * No line per hand-off or per preview request. They are many, and the owner check is their only decision.
  * `request-refused` gains the reason `preview-not-owner`: a signed-in hand-off or completion for an id the user
    does not own. It has the limits of every `request-refused` line: one a minute per session. It records the
    path only, never the query.
  * A Fetch Metadata refusal of another site's `fetch` or subresource at the hand-off is a `request-refused` line,
    as everywhere (§13.3). A same-origin one, or a speculative load, gets the hand-off's plain 403 without one
    (Hand-off, step 1).
  * `preview-rotated` is unchanged.
  * Never logged: tokens, `h`, the access and state cookies, the preview id of a hand-off query.

* **Refusal code** (Appendix A.5): a failed callback is journalled as `cloud-preview-token` (journal only). The
  hand-off's 429 uses `cloud-rate-limited`. The other answers are plain 401, 403 and 404 pages without a code,
  because a code would tell an outsider which check failed.

* **Known limits** (written down, not fixed):
  * **Safari and a separate preview domain.** The Preview frame does not work; a new tab does (The Preview
    frame).
  * **Requests a build makes without credentials get 401, for the owner too.** This covers
    `<link rel="manifest">` without `crossorigin="use-credentials"` and `fetch(…, {credentials: 'omit'})`.
    Generated pages that link a manifest need `crossorigin="use-credentials"`.
  * **An app idle for more than 12 h.** An app that makes no request for 12 h gets 401 for its next one.
    Reload, or any navigation, hands off again silently.
  * **Ownership test.** A page that knows a preview id can send its visitor to the preview top-level and tell
    from the outcome (the build or the 404) whether the visitor owns it. Ids are secrets for that reason, and
    links shared before this change can be retired with **Rotate link…**.
  * **A browser that lost only its main cookie.** The session lives on while its cookie is gone (evicted, or
    cleared for the main host only). That browser's preview cookies keep working while the session lives and
    the preview is used at least every 12 h, even when another user signs in there. Ending that session ends
    them: Sign out everywhere, or the dashboard's session list.
  * **The back/forward cache** may show a `no-store` preview page again on Back after sign-out. Nothing is
    fetched for it.
  * **The owner's own build can harm the owner's own cookies.** It can evict the owner's cookies by writing
    many of its own, or exceed the header limit (§13.3: same-site previews can still toss cookies). With
    previews private, only the owner's own code can do this, and only in the owner's browser.
  * **Very old browsers.** Browsers that ignore `__Host-` rules, or treat `SameSite=None` as `Strict` (iOS 12),
    are not supported.

* **Not in this version.**
  * Sharing a preview with anyone else. Publish is the way.
  * The Storage Access API and `allow-storage-access-by-user-activation` for browsers that keep no partitioned
    third-party cookie.
  * Admin access to previews.
  * A per-build or per-path cookie.
  * Signing out on the preview host itself (ending the session is enough).
  * WebSockets on preview hosts (still refused).
  * Service workers in previews (retired, step 5).
  * Preview requests as workspace activity.
  * `HALUGRAPH_PREVIEW_URL` in terminals.
  * Changes to the seeded templates.
  * An audit line per hand-off.
  * Rotating every preview id when this change is deployed.

### 13.8 Push, pull and import

Every project gets a **Push** button, locally and in the cloud. With `auth: password` (§13.3) the cloud has
no GitHub App: Push then works as in local mode, inside the workspace, with the user's own credentials
(`HostedInfo.push` = `workspace`; the gateway passes `/api/git/*` through to the project server). The user
adds a remote when Push asks for one and sets up credentials once in a terminal — a token
(`git config --global credential.helper store`, then one push from the terminal) or an SSH key (`ssh-keygen`,
the public key added to GitHub, `ssh -T git@github.com` once to accept the host key); the `auth-failed` hint
says so. These are the user's own secrets in the user's own workspace (§13 invariant 2 holds). Pull and merge
works as locally. The project server takes the mode from `HostedStartOptions.push` (else `HostedInfo.push`; both
given must agree; another value is a startup error) and publishes `ProjectInfo.hosted.push = 'workspace'`; in
that mode there is no `github` pseudo remote (no remote means `no-remote`, never `no-target`). The UI treats Push
as running in the workspace when `hosted.push === 'workspace'` or `GET /_/api/me` says `auth: 'password'`: it then
drops any `github` part of `GitRemoteInfo` (it comes from the untrusted workspace), uses the local flows, never
opens a target picker or an authorization link, and words the "Where should Push send this project?" dialog for
the workspace (a token or an SSH key).

* **API** (types in `src/shared/api.ts`; the same in both modes):

  | route | does |
  |---|---|
  | `GET /api/git/remote` | → `GitRemoteInfo`: branch, head, remote, url (credentials stripped), upstream, ahead / behind (against the remote-tracking ref; no fetch), uncommitted changes, the last push; in the cloud also the GitHub target |
  | `POST /api/git/remote {url, name?}` | local mode only: adds the remote (default name `origin`) → `GitRemoteInfo` |
  | `POST /api/git/push {asNewBranch?}` | → 202 `GitOperation` itself (kind `push`; not wrapped, unlike the gateway's `/_/api` operations) |
  | `POST /api/git/pull {}` | → 202 `GitOperation` itself (kind `pull`) |
  | `GET /api/git/operations/<id>` | → `GitOperation`: `running`, then `done` with a result or `failed` with `{code, message, hint}`; kept 1 h after it ends |

  Refusals and failures carry a `GitErrorCode`: `no-git`, `no-remote`, `no-target`, `detached-head`,
  `nothing-to-push`, `busy` (one git operation per project at a time), `rejected`, `auth-required`,
  `auth-failed`, `dirty` (pull needs a clean working tree), `merge-conflict`, `repo-missing`,
  `not-a-project`, `full`, `timeout`, `failed`. Synchronous refusals are 409 `ApiError` with `code`.
* **UI** (`src/ui/git/`): a Push button in the toolbar and the File menu, palette commands `git.push` and
  `git.pull` (no default keys). Disabled without git or a repository. With unsaved edits it asks "Save and
  push" or "Push saved commits"; uncommitted files on disk are named ("3 changed files are not committed and
  are not pushed"). A progress toast, then the result. A rejected push offers **Pull and merge** and **Push
  as a new branch** (`halugraph/<yyyymmdd-hhmm>`). The status bar shows `↑N` (ahead); the History panel marks
  the last pushed commit. A nested project (`repoRoot` ≠ the project root, §2.2) warns that the whole
  enclosing repository is pushed. In the cloud without a target, Push opens the dashboard's target picker.
* **Never a force push** (no `+` refspec, no `--force`), in either mode.

**Local mode** (`src/server/gitRemote.ts`, the user's own git credentials):

* Remote: the current branch's upstream remote, else `origin`, else `no-remote` (the UI asks for a URL and
  calls `POST /api/git/remote`). Accepted URLs: `https://`, `http://` (with a warning), `ssh://`, scp style
  `user@host:path`, `file://` and absolute paths. Refused: `ext::`, `fd::`, any other `<transport>::`, a
  leading `-`, control characters.
* Push: `git push --porcelain [-u] <remote> HEAD:refs/heads/<branch>` (`-u` without an upstream), with
  `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never` and `GIT_SSH_COMMAND="ssh -o BatchMode=yes"` unless the
  user set `core.sshCommand`, `GIT_SSH_COMMAND` or `GIT_SSH`. Timeout 10 min; the process tree is killed on
  timeout and on shutdown. A credential failure → `auth-failed` with a hint (credential manager, SSH key).
* Pull and merge: under the store's save lock, only with a clean working tree (else `dirty`):
  `git pull --no-rebase --no-edit <remote> <branch>`. A conflict → `git merge --abort`, then
  `merge-conflict`; the working tree is left as it was.

**Cloud mode** (the gateway serves `/<login>/<slug>/api/git/*` itself; the token never enters a workspace):

* **Target.** One GitHub repository per project, kept in the gateway's project record
  (`{installationId, repoId, fullName}`), never in the project or its `.git/config`. Binding one (dashboard,
  `PUT /_/api/projects/<slug>/target`):
  1. the user creates the repository on GitHub (the dashboard links
     `https://github.com/new?name=<slug>&owner=<login>&visibility=private`);
  2. the user installs the halugraph app on it ("Only select repositories",
     `https://github.com/apps/<app_slug>/installations/new`);
  3. the user picks it from `GET /user/installations` and `GET /user/installations/<id>/repositories`, called
     with their in-memory user token (`GET /_/api/github/repos`); only repositories with
     `permissions.push: true` are offered.

  halugraph never creates, deletes or administers repositories, and never holds a token for anything but the
  target. `GitRemoteInfo.github.targetUrl` is the dashboard deep link `/<login>/?target=<slug>`, which opens
  that project's target picker; a GitHub re-authorization started there comes back to it.
* **A push:**
  1. The gateway needs the session's user token (else `auth-required` with `authorizeUrl`) and the target
     (else `no-target`).
  2. It asks the supervisor for the branch (`GET /control/projects/<slug>/git`; untrusted:
     `isValidBranchName` — `git check-ref-format --branch` rules, ≤ 200 characters, no `:`, `+` or leading
     `-`) and for a bundle (`POST /control/projects/<slug>/bundle {branch}` → the supervisor runs
     `git bundle create - refs/heads/<branch>`; streamed, ≤ 2 GiB).
  3. It sends `wsd` the verb `job {kind:'push', user, installationId, repoId, fullName, branch, sourceBranch?,
     userToken}` followed by the bundle bytes (`sourceBranch`: "Push as a new branch" bundles the current
     branch and pushes it as `branch` = `halugraph/<yyyymmdd-hhmm>`).
  4. `wsd` checks the user token itself (`GET /user` id = the user; the repository is listed for that
     installation with `permissions.push: true`), so a compromised gateway cannot push for someone without a
     live session. It mints an installation token (`POST /app/installations/<id>/access_tokens`
     `{"repository_ids":[<repoId>],"permissions":{"contents":"write"}}` for a push, `"read"` for pull and
     import, ≤ 1 h) with a JWT signed by the App
     key.
  5. `wsd` runs a **job container**:

     ```
     docker run --rm -i --name hlg-job-<n>-<k> --runtime runc --user 65534:65534
       --network hlg-jobs --dns 1.1.1.1 --dns 9.9.9.9 --read-only --tmpfs /work:rw,nosuid,nodev,size=4g
       --cap-drop ALL --security-opt no-new-privileges=true --security-opt apparmor=docker-default
       --pids-limit 128 --memory 6g --memory-swap 6g --cpus 1 --cgroup-parent halugraph-ws.slice   # the 4 GiB tmpfs counts
       --log-driver none --stop-timeout 5
       halugraph-workspace:<version> halugraph-cloud job
     ```

     (`hlg-jobs` is a bridge named `hlgjobs` in block 0 of `docker.subnet_pool`, created on demand, so the same
     firewall applies; job containers carry the label `org.halugraph.job=<user id>`, use AutoRemove and are
     also removed explicitly.) Its stdin carries one JSON line `{token, gitUrl, repo, branch, sourceBranch?,
     kind}` and then the bundle. Nothing is in its environment, its arguments or a file on the host.
  6. Inside, `halugraph-cloud job` runs: `git init --bare /work/r.git`;
     `git -c protocol.file.allow=always fetch /work/in.bundle refs/heads/<src>:refs/heads/<b>` (`<src>` =
     `sourceBranch` or `<b>`), then `git fsck --no-dangling --strict` of that fresh repository (git ≤ 2.47 does
     not apply `transfer.fsckObjects` to bundles; measured on 2.43, Ubuntu 24.04's git); the old sha from
     `git ls-remote <url> refs/heads/<b>`;
     `git push --porcelain <gitUrl>/<repo>.git refs/heads/<b>:refs/heads/<b>`, the token given only to the git
     child as `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.<gitUrl>/.extraheader`,
     `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64(x-access-token:TOKEN)>`. Git runs with
     `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `HOME=/nonexistent`, `GIT_TERMINAL_PROMPT=0`,
     `core.hooksPath=/dev/null`, `protocol.allow=never`, `protocol.https.allow=always`,
     `credential.helper=`, `http.followRedirects=initial` and `LC_ALL=C`: no hooks, no user config, no LFS.
  7. It prints one JSON result line (`{ok, old, new, rejected?, error?}`) and exits; 10 minutes at most.
  8. `wsd` revokes the token (`DELETE /installation/token`), audits the push and answers the gateway, which
     then sets `refs/remotes/github/<branch>` in the workspace (`POST /control/projects/<slug>/tracking
     {branch, sha}`), so `ahead` and History work.

  User-controlled git metadata (config, hooks, alternates, symlinks, `insteadOf`, `http.proxy`) never reaches
  a process that holds a token or host privileges. At most one job per user and
  `capacity.max_concurrent_jobs` (2) overall.
* **Pull and merge.** The same job in `kind:'pull'` fetches `refs/heads/<b>` from GitHub into a fresh bare
  repository, checks it with `git fsck --strict`, and writes a bundle to stdout after its result line
  `{ok, new, branch, bundleBytes}` (≤ 2 GiB). The gateway streams it to the supervisor
  (`POST /control/projects/<slug>/pull?branch=<b>`, the bundle as the body), which saves it to `~/.halugraph-tmp/bundle-*/` on the home volume (0700, swept at start; the `/tmp` tmpfs is smaller than a bundle may be) and calls the project server's
  `POST /api/git/pull {bundle, branch}` (hosted mode, loopback TCP only; 202 `GitOperation`, which the
  supervisor polls). The project server runs the local-mode merge with the bundle as the source: every object
  of the bundle is checked by fsck through a quarantine repository, then fetched into
  `refs/remotes/github/<b>` and merged: the same `dirty` and `merge-conflict` rules.
* **Import.** The dashboard's "New project from GitHub" picks a repository the same way, runs the job in
  `kind:'import'` with branch `''` (the job finds the default branch with `git ls-remote --symref <url> HEAD`
  and reports it as `JobOutcome.branch`), and the supervisor clones the bundle (checked with
  `git fsck --strict`) into `~/projects/<slug>`
  (`POST /control/projects/import?slug=<slug>&branch=<b>`, the bundle as the body), removes the clone's `origin` remote and sets
  `refs/remotes/github/<b>`. A repository without a `.hlg` file at its root is refused (`not-a-project`) and
  nothing is left behind. **Symlinks**: an import or a pull is refused (`failed`, naming the link) when the
  fetched commit holds a symlink whose target is absolute or leaves the project folder (checked with
  `git ls-tree -r` before the checkout or merge), and the project server's preview listener and asset routes
  serve a file only when its real path is inside the real path of the served folder, on every platform — so
  a planted `build/latest/k → ~/.claude/.credentials.json` serves nothing. The cost of one request is bounded
  by the real tree: a request path over 4096 characters or 64 segments is a 404 before any file system call,
  a missing file costs `lstat` calls down to its first missing component plus one `realpath`, and on POSIX a
  decoded segment holding a backslash is a 404. The repository becomes the project's target. *(M7, zip)* Before
  the clone is renamed into place, the supervisor runs the agent-files check over the commit's paths and, when they
  differ from halugraph's own, writes the agent-files record (§13.15 *Agent files*), so the hosted launcher shows
  its note (§11.6). The import is not refused for it.
* **New project from a template** (both `auth` kinds). cloud.yaml `project_templates` (§13.9) lists template
  repositories; the dashboard's **New project** shows them under **Start from**, after the built-in **Empty
  project** (always first, the default: `halugraph init` as before) and before *(M7, zip)* **Upload a .zip**
  (§13.15). A project from a template is a **git clone**
  of the template's repository into `~/projects/<slug>` — its history, no tags, no submodules — with **no
  remote** (the clone's `origin` is removed), so the first Push asks where to send it (`auth: password`: a remote
  URL; `auth: github`: the target picker). The repository is **untrusted** however it was configured (it can
  change at any time); templates are code the user runs and instructions the user's agent reads, so the
  operator lists only repositories they control. Local mode has no templates (§13.9 *not in this version*).
  * **Configuration.** `project_templates` is an optional list of at most 20 mappings `{id, title, description,
    repo, branch?}` (unknown keys refused), shown in that order: `id` a slug (§13.2), unique, never `empty`
    (`RESERVED_TEMPLATE_ID`); `title` (≤ 80 characters) and `description` (≤ 500), both required, without
    control characters; `repo` an `https://` git URL with a path, without credentials, query or fragment, at most
    2048 characters, without spaces or control characters — `http://` only on a loopback host (`isLoopbackHost`)
    with `insecure_dev: true` (tests and `halugraph-cloud dev`); a `repo` holding `<` or `>` is a placeholder not
    filled in (`https://github.com/<owner>/haluworld.git`) and refused as such; `branch` (optional,
    `isValidBranchName`), else the repository's default branch (its `HEAD`). A broken entry is a startup error
    naming it (`"project_templates[0].repo" …`), which `doctor` reports in its configuration check; `doctor` never
    contacts a template's repository.
  * **API.** `GET /_/api/me` lists `projectTemplates: [{id, title, description}]` (never the URL).
    `POST /_/api/projects {slug, name?, description?, template}` with `template` a configured id → 202, an
    operation of kind `create` carrying `template`. After the slug, name and description checks: `template` that
    is not a string → 400; with `fromRepoId` → 400; an id that is not configured → 400 `unknown-template` ("that
    template is not offered here"); then, as for a new project, 507 `full`, 409 `max-projects`, 409 `exists`;
    and one create from a template per user at a time (409 `busy`). Progress: "Starting your workspace…", then
    "Downloading the template “<title>”…". A failed operation's `error.code`: `template-unavailable` (the
    repository could not be fetched: unreachable, missing, private, the configured branch missing),
    `template-too-large`, `template-invalid` (fsck, a symbolic link, no commit, a branch name halugraph cannot
    use), `not-a-project`, `timeout`, `outdated` (the workspace's supervisor predates templates: "restart your
    workspace"), `exists`, `full`, `cancelled` or `failed` — with the gateway's own messages naming the template's
    title; the supervisor's text is untrusted and goes to the journal only. Audit: `project-created`, target the
    slug, reasons `started (template <id>)`, `done (template <id>)` and `<code> (template <id>)`.
  * **In the workspace.** The gateway calls `POST /control/projects/template {slug, name?, description?,
    template: {id, url, branch?, insecureHttp?}}` (`insecureHttp` only for an `http://` URL; the call runs outside
    the user's project lock, which only the reconciliation afterwards takes) and gets the project as from
    `POST /control/projects`; a supervisor without the route (404 / 405 without a code) means `outdated`. While the
    clone runs, its name is taken: the gateway answers a create, an import or a rename to it with 409 `exists` ("a
    project named <slug> is being made from a template — choose another name"), and the supervisor answers a create,
    an import, a rename to or from it and a second clone into it with 409 `exists` at once — never queued behind the
    clone's lock, where it would run minutes later, after the gateway gave up on it. The
    supervisor checks the request again (the URL rule above, `http://` only with `insecureHttp`), refuses a taken
    name (409 `exists`), and under the slug's lock clones into a staging folder
    `~/projects/.template-<slug>-<12 hex>` (swept at start like the import's), which is renamed into place at the
    end and removed on any failure: nothing is left behind. Every git runs with an environment built from `PATH`
    alone (`HOME=/nonexistent`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_TERMINAL_PROMPT=0`,
    `GCM_INTERACTIVE=never`, `LC_ALL=C`: the user's git configuration, credentials and `insteadOf` play no part)
    and `-c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.https.allow=always` (plus
    `protocol.http.allow=always` only with `insecureHttp`) `-c credential.helper= -c core.askPass=
    -c http.followRedirects=initial -c transfer.fsckObjects=true -c fetch.fsckObjects=true
    -c transfer.bundleURI=false -c submodule.recurse=false -c core.protectNTFS=true -c core.protectHFS=true
    -c gc.auto=0 -c maintenance.auto=false -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=60`:
    1. `git clone --quiet --no-checkout --single-branch --no-tags [--branch <b>] -- <url> <staging>` — a watchdog
       walks the staging folder every second and stops git past 512 MiB (`template-too-large`);
    2. `git symbolic-ref --quiet HEAD` names `refs/heads/<b>` with `isValidBranchName(b)`, and
       `git count-objects -v` reports at most 200 000 objects and 512 MiB;
    3. `git fsck --no-progress --no-dangling --strict`, then `git rev-parse --verify --quiet HEAD^{commit}`;
    4. the commit's tree (`git ls-tree -r -t -l -z --full-tree <sha>`): at most 50 000 entries — files **and
       folders**, each folder at every path it is checked out at (a tree object reused at many paths is one object
       but as many folders) — and 1 GiB of blobs, and the symlink rule of the import (`checkTreeLinks`);
    5. `git reset --hard --quiet <sha>`, watched like the download: the template's own `.gitattributes` decide how
       its files are written (`ident`, `eol`, `working-tree-encoding` can make a file many times larger than its
       blob), so a watchdog walks the folder every second and stops git once the checkout added more than 1.5 GiB
       (allocated) or more than 50 000 + 32 inodes (`template-too-large`), and the folder is measured once more
       after git ends; then `.hlg` must be a regular file at the root, at most 1 MiB, that `parseHlgYaml` reads
       without an error (else `not-a-project`);
    6. `git remote remove origin` (its remote-tracking refs and `branch.<b>.remote` / `.merge` go with it; no
       `refs/remotes/github/*` is set: a template has no target);
    7. `.hlg`: `name` becomes the dialog's title (else the slug, as for an empty project) and `description` the
       dialog's description when one is given (else the template's stays); every other key stays. When that
       changed the file, it is rewritten (`serializeHlgYaml`) and committed alone — "halugraph: new project <slug>
       from the template <id>" — as the user: the git identity of an empty project's first commit (the workspace's
       `~/.gitconfig`, else `halugraph@localhost`), hooks off.

    The whole clone has 5 minutes (the client waits 7); a template takes at most about 2 GiB of the volume (512 MiB
    of repository, 1.5 GiB checked out, plus what git writes in the second between two walks); the volume quota is
    the kernel's last bound (`full`). The
    supervisor stops a running clone (git's process group) when it shuts down; a workspace stop cancels the
    operation (`cancelled`) and the next start sweeps the staging folder.
* An installation removed on GitHub, or a lost push permission → `repo-missing` ("reconnect the repository")
  and the target is unbound.
* *(M7, zip)* **Download .zip** and **New project from a .zip** (both `auth` kinds): §13.15.
* **Process backend.** Jobs run as child processes of the gateway (`halugraph-cloud job`, same stdin
  protocol, a temporary folder) against the fake GitHub's smart HTTP (`github.git_url`).

* **Details.** Push, pull and fetch also run with `GIT_ASKPASS=`, `SSH_ASKPASS=`,
  `SSH_ASKPASS_REQUIRE=never` and `-c core.askPass=` (a desktop session may export an askpass program). A host
  or user starting with `-` is refused also when percent-encoded (`%2D`: git decodes the URL before
  connecting); decoded control characters are refused; `GitRemoteInfo.url` and every message drop the user
  info and, for http(s), the query and fragment. A local pull fetches outside the store's save lock (a save
  never waits for the network), checks the fetched commit's symlinks, then merges under the lock with
  `git merge --no-edit -m "Merge branch '<b>' of <url without credentials>" <fetched commit>`. A merge that
  does not succeed, with HEAD unchanged and no MERGE_HEAD (killed, timed out, a full disk, or refused by git),
  is undone only where it wrote: a path the merge touches is put back from HEAD, or removed if new, only when
  its content equals the fetched blob or a beginning of it (a write cut short), or when it was tracked and is
  now missing; files changed meanwhile by someone else, and paths git itself names when it refuses, are never
  touched. A refusal is recognised only by git's own first line at the very start of its complete error
  output, never by text a file name can supply; a killed, timed-out or errored run, or one whose error output
  was cut, is never a refusal. A refusal with nothing undone ends `dirty` ("nothing was merged"); a conflict
  is recognised by MERGE_HEAD alone; otherwise the hint says whether the tree is clean again. The project
  server's log says the same: a warning that a pull that did not finish was undone only when something was
  undone, an error when the tree is not clean afterwards, nothing when nothing was undone and the tree is
  clean. In the cloud the gateway does not
  refuse `dirty` up front (`uncommitted` counts untracked files, which a pull ignores): the project server's
  merge decides and its `dirty` / `merge-conflict` come back in the failed operation.
* **The symlink rule** is one rule for the pull and the import (`checkTreeLinks`, `src/shared/treeLinks.ts`;
  names and targets compared as bytes). A link is refused when its target is empty, holds a NUL byte, is
  longer than 4095 bytes, is absolute (`/…`, `C:…`), holds a backslash, or names a stream (`:`) or an 8.3
  short name (`GIT~1`); when its name holds a backslash; when its name equals another link's apart from
  letter case, Unicode form (NFC / NFD), trailing dots / spaces or code points HFS+ ignores (on every platform:
  a case-insensitive disk keeps only one of them); when the project folder, or a folder above it, is the
  link; or when its target leaves the folder in any way a platform may resolve it — from the link's folder
  `.` stays, `..` goes up (above the project folder is leaving, even when the path comes back), a name goes
  down; a name that is a link of the tree is followed (its target resolved from its own folder) and also taken
  as a plain folder; a name of dots and spaces only counts as `.`, `..` and a name; a loop, more than 40 links
  in a chain, or a link through a refused link counts as leaving. The work is bounded: a tree with more than
  20 000 links, a part of a link's name or target over 255 bytes (NAME_MAX of Linux and macOS, checked before
  any Unicode normalization; refused on every platform so the project opens everywhere — a part of a nested
  project's own folder name is compared exactly and may be longer), more than 16 MiB of link names, or a check
  of more than 1 000 000 steps (folding a name or target component not seen before costs its length in bytes
  when it needs Unicode normalization — a byte over 0x7f — and one step per 8 bytes when it is ASCII, which
  only changes letter case: a tree of 20 000 links with long ASCII names passes, a tree of distinct long
  components of any kind is refused in about a tenth of a second) is refused as a whole (pull: `failed` "cannot
  be checked"; import: 400 `bad-request` "the repository's symbolic links cannot be checked: <reason>"). A
  refused link reads `<path> → <target> (<reason>)`, plus ` (and N more)` when several are refused.

### 13.9 Configuration, secrets and deployment (ornio)

**`/etc/halugraph/cloud.yaml`** (`root:halugraph 0640`; no secrets):

```yaml
public_url: https://halugraph.com
preview_domain: halugraph-preview.com   # a separate registrable domain (§13.7); ornio's demo runs previews on halugraph.com itself
preview_same_site: false                # true when preview_domain shares public_url's site (ornio: halugraph.com + true). Checked
                                        # at start and by doctor; nothing at runtime depends on it: previews open only for their
                                        # owner, with the same cookies in both setups (§13.7 Preview access). No CDN may cache them.
publish_domain: halugraph.cc            # optional; unset = no publishing (§13.13)
publishing: { access: everyone }        # ornio: the host owner's decision (2026-10-02); the default is acl (only ACL entries
                                        # with publish: true). Until halugraph.cc is on the Public Suffix List in stable
                                        # browsers, every user's site is one site (§13.13): doctor warns about it
listen: systemd                         # the socket from halugraph-gateway.socket; or unix:<path> or 127.0.0.1:<port>
data_dir: /var/lib/halugraph
acl: /etc/halugraph/acl.yaml
auth: github                            # or password (demos: §13.3 Password sign-in; no github: block needed)
github: { app_id: 123456, app_slug: halugraph, client_id: Iv23…, api_url: https://api.github.com,
          web_url: https://github.com, git_url: https://github.com }
backend: docker
docker: { runtime: runc, subnet_pool: 10.213.0.0/16, dns: [1.1.1.1, 9.9.9.9], slice: halugraph-ws.slice,
          uid_base: 2000000, codex_sandbox: none }      # none → --sandbox danger-full-access (§13.4)
store: { images: /var/lib/halugraph-store/images, mounts: /srv/halugraph/mnt, preallocate: true,
         budget_gb: 600, overcommit: 2, host_min_free_gb: 100 }
firewall: { extra_blocked: [],          # e.g. the host's public address when it sits behind NAT
            extra_blocked_hosts: [fg.nilware.io, tkd.nilware.io] }
                                        # extra_blocked_hosts: DNS names (≤ 50) whose current IPv4 addresses no workspace may
                                        # reach; wsd looks them up every 60 s and keeps the last ones when a lookup fails (§13.4)
limits:     { quota_gb: 50, cpus: 4, memory_gb: 6, pids: 2048, tmp_gb: 2, max_projects: 20,
              max_running_projects: 4, max_attachment_mb: 50, net_down_mbit: 100 }
                                        # max_attachment_mb ≤ 95; net_*_mbit: Mbit/s per workspace, to / from it (unset = no
                                        # cap; the host ↔ workspace traffic is not counted); ornio's line is 1000 / 500;
                                        # no net_up_mbit on ornio: its Tegra kernel has no IFB (CONFIG_IFB is not set)
limits_max: { quota_gb: 200, cpus: 8, memory_gb: 12, pids: 8192, max_projects: 100, max_running_projects: 8,
              net_down_mbit: 1000, net_up_mbit: 500 }
capacity:   { max_running_workspaces: 6, max_committed_memory_gb: 36, min_mem_available_gb: 3,
              max_concurrent_jobs: 2 }
idle:       { stop_after_min: 30, unattended_max_h: 8 }
sessions:   { idle_hours: 72, absolute_days: 14, per_user: 20 }
project_templates:                      # New project → Start from (§13.8); Empty project is always first
  - { id: haluworld, title: haluworld, description: "The halugraph showcase: four audiovisual worlds with an attract mode.",
      repo: "https://github.com/halugraph/haluworld.git" }   # halugraph's public showcase; delete or add your own
```

An invalid configuration, `max_attachment_mb` > 95 (MiB, as locally), `backend: process` without
`insecure_dev: true`, or a missing credential is a startup error (exit 1 with the reason). The operator fills
in `app_id`, `app_slug` and `client_id` (the placeholders are refused). The `project_templates` entry names
halugraph's public showcase repository; an operator may delete it or list repositories of their own (a `repo`
holding `<` or `>` is refused as a placeholder not filled in; §13.8 New project from a template). `publish_domain`
(unset = no publishing) and the optional `publishing:` mapping (`access`: `acl`, the default, or `everyone`;
`max_sites` 10; `max_site_mb` 100; `max_site_files` 5000) are §13.13's; ornio's `access: everyone` is the host
owner's decision (2026-10-02), and the default stays `acl`. Two more keys exist for development
and special setups: `preview_port` (the port added to preview origins; `0` = the gateway's own port when
`listen` is `<host>:0`) and `docker.wsd_socket` (default `/run/halugraph-wsd/wsd.sock`). A `public_url` with
port 0 needs `insecure_dev` and `listen: <host>:0`. *(M7, zip)* Two optional `limits` keys, not in the example
above: `max_zip_upload_mb` (MiB, default 95, 1 … 95: Cloudflare refuses bodies over 100 MB; New project → Upload a
.zip; published as `CloudLimits.maxZipUploadBytes`) and `download_gb_per_day` (GB, default 10, 1 … 1000; the Download
.zip budget per user, §13.15; published as `CloudLimits.downloadBytesPerDay`), both whole numbers. Neither is an ACL
override (§13.3 lists those, and an entry naming one is invalid), nor part of an ACL decision's limits
(`effectiveLimits`: they go to wsd, whose `ensure_workspace` takes exactly its own keys): `GET /_/api/me` adds both
to the user's `limits` (`zipLimits(config)`, `src/cloud/auth/acl.ts`). A release older than this feature
refuses them as unknown keys, so a rollback goes after removing them (as for publishing, §13.13 *Upgrades and
rollbacks*). The limits of one download (200 000 entries, 2 GB) and of one upload's content are not configurable.

**Secrets** are systemd credentials (`LoadCredential=`, read from `$CREDENTIALS_DIRECTORY`), never in
`cloud.yaml`, never in an environment variable (children and `/proc/<pid>/environ` would see them), never
logged. Source files in `/etc/halugraph/credentials/` (`root:root 0700`, files `0400`). The gateway gets
`github-client-secret` and `session-key` (32 bytes; keys the audit chain and, through derived keys, the preview
tokens and cookies of §13.7); `wsd` gets `github-app-key` (the
App's PEM). Rotation: replace the file, restart the unit (create the new secret on GitHub before revoking the
old one). The `process` backend reads them from `HALUGRAPH_DEV_GITHUB_CLIENT_SECRET`,
`HALUGRAPH_DEV_SESSION_KEY` and `HALUGRAPH_DEV_GITHUB_APP_KEY` (development only; set without `insecure_dev`
they are a startup error).

**Files on the host:**

| path | owner, mode | what |
|---|---|---|
| `/etc/halugraph/cloud.yaml`, `acl.yaml` | root:halugraph 0640 | configuration, the ACL |
| `/etc/halugraph/credentials/*` | root 0400 | secrets (above) |
| `/opt/halugraph/releases/<version>-<sha7>/`, `/opt/halugraph/current` | root 0755 | releases (`bin/`, `dist/`, `deploy/`, `templates/`, `package.json`, and `og/`: the release's editor screenshot, §13.14); `current` is a symlink |
| `/var/lib/halugraph/gateway/` | halugraph 0700 | `sessions/`, `login/`, `audit/`, `operations/`, `revocations/`, `password-seen.json` (auth: password) |
| `/var/lib/halugraph/users/<id>/profile.json` | halugraph 0600 | id ↔ login, `n`, projects (id, slug, preview id, target) |
| `/var/lib/halugraph/sites/` | halugraph 0700 | published snapshots, their index, blocks and staging (§13.13 Storage; made by the gateway) |
| `/etc/halugraph/tls/` | root; keys 0600, certificates 0644 | the Cloudflare Origin CA certificates and keys of every vhost, `aop-ca.pem` |
| `/var/lib/halugraph/ui/<version>/` | halugraph | the UI builds served by the gateway |
| `/var/lib/halugraph-store/images/<n>.img`, `retired/` | root 0600 | home images |
| `/srv/halugraph/mnt/<n>/` | parent root 0700 | the mounted images |
| `/run/halugraph/gateway.sock` | halugraph:www-data 0660 | Apache → gateway (systemd socket) |
| `/run/halugraph-wsd/wsd.sock`, `ws/<n>/` | root:halugraph 0660 / root 0755 | gateway → wsd; per-workspace key, passwd, group |

**systemd** (`deploy/ornio/systemd/`):

* `halugraph-gateway.socket` (`ListenStream=/run/halugraph/gateway.sock`, `SocketUser=halugraph`,
  `SocketGroup=www-data`, `SocketMode=0660`) and `halugraph-gateway.service` (`User=halugraph`,
  `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `PrivateDevices=yes`,
  `ReadWritePaths=/var/lib/halugraph`, `CapabilityBoundingSet=`, `RestrictAddressFamilies=AF_UNIX AF_INET
  AF_INET6`, `SystemCallFilter=@system-service`, `UMask=0077`, `MemoryMax=2G`, `TasksMax=512`,
  `LoadCredential=…`). Stopping it takes ≤ 3 s and never touches workspaces.
* `halugraph-wsd.service` (`User=root`, `After=docker.service`, `Requires=docker.service`,
  `NoNewPrivileges=yes`, `UMask=0077`, `KillMode=mixed`, `TimeoutStopSec=6h`,
  `LoadCredential=github-app-key:…`; no mount-namespace options, so its loop mounts are visible to dockerd).
  Restarting it never stops workspaces; its stop waits for running volume maintenance (§13.1 Stopping wsd).
* `halugraph-workspaces.service` (oneshot, `RemainAfterExit=yes`, `After=docker.service
  halugraph-wsd.service`, `ExecStop=halugraph-cloud workspaces stop-all --timeout 30`): at host shutdown the
  workspaces stop before wsd and dockerd, and their images are unmounted.
* `halugraph-ws.slice` (the limits of §13.4).

**Apache** (`deploy/ornio/apache/halugraph.conf`; 2.4.58; modules ssl, proxy, proxy_http, headers). The
preview vhost is the same with `ServerName preview.<preview_domain>`, `ServerAlias *.<preview_domain>` and
its own certificate. The publish vhost (`halugraph-publish.conf`, and its ranges variant) is in §13.13.

```apache
<VirtualHost *:443>
  ServerName halugraph.com
  ServerAlias www.halugraph.com
  Protocols http/1.1
  SSLEngine on
  SSLCertificateFile    /etc/halugraph/tls/origin-halugraph.com.pem
  SSLCertificateKeyFile /etc/halugraph/tls/origin-halugraph.com.key
  SSLStrictSNIVHostCheck on
  SSLVerifyClient require                                    # Authenticated Origin Pulls
  SSLVerifyDepth 1
  SSLCACertificateFile  /etc/halugraph/tls/aop-ca.pem        # the operator's own origin-pull CA
  ProxyRequests Off
  ProxyPreserveHost On
  ProxyAddHeaders Off
  RequestHeader unset X-Halugraph-Client-IP early
  RequestHeader unset X-Forwarded-For early
  RequestHeader set   X-Halugraph-Client-IP "expr=%{req:CF-Connecting-IP}"
  LimitRequestBody 104857600
  LimitRequestFieldSize 16384
  ProxyPass / "unix:/run/halugraph/gateway.sock|http://halugraph.invalid/" upgrade=websocket timeout=600
  LogFormat "%{CF-Connecting-IP}i %t %{Host}i \"%m %U\" %>s %O %D" halugraph
  CustomLog ${APACHE_LOG_DIR}/halugraph-access.log halugraph
  ErrorLog  ${APACHE_LOG_DIR}/halugraph-error.log
</VirtualHost>
```

Only Cloudflare holds the client certificate, so a direct connection to the host for these names fails the
TLS handshake and `CF-Connecting-IP` can be trusted. *(Demo variant: `deploy/ornio/apache/halugraph-cf-ranges.conf`
admits these names only from Cloudflare's published address ranges instead — weaker only against other Cloudflare
customers' traffic — and serves previews on `*.halugraph.com` from the same vhost and certificate, with
`preview_domain: halugraph.com` and `preview_same_site: true`.)* `%U` keeps query strings (the callback's `code`) out of
the log. Other vhosts' code running as `www-data` can reach the gateway socket; that is acceptable because the
gateway takes identity from the session cookie alone.

**Cloudflare** (every zone: the public, preview and publish domains; the publish zone's own settings are in §13.13):
SSL/TLS Full (strict), minimum TLS 1.2, Always Use HTTPS; zone-level
Authenticated Origin Pulls with an **uploaded** client certificate (the operator's CA — never Cloudflare's
shared one, which any Cloudflare customer can present); WebSockets on; Rocket Loader, Email Obfuscation,
Server-Side Excludes, Early Hints, Speed Brain, Always Online and Bot Fight Mode off (they rewrite HTML or
break the CSP; Bot Fight Mode also challenges link-preview bots), and so are the features that inject scripts into
HTML: Web Analytics' automatic setup (the RUM beacon), Zaraz and JavaScript detections (`doctor`'s `e2e-public`
notices any of them, §13.14); a Cache Rule "bypass cache" for everything except `halugraph.com/_/ui/*`, `/_/dash/*`
and `/_/og/*` (`/_/og/` URLs are named by their content, so caching them is always safe); the free plan's 100 MB
request limit (hence `max_attachment_mb` ≤ 95) and 100 s response limit (hence §13.6's 95 s). Cloudflare's managed
robots.txt and its AI-crawler settings are the owner's choice in both zones: `doctor` evaluates the robots.txt it
gets rather than comparing it, and the preview hosts' `Disallow: /*` is longer than the managed `Allow: /`, so previews
stay closed to crawlers also where they share the public host's zone, as on ornio (§13.14).

**`halugraph-cloud doctor [--json] [--slow] [--no-probe]`** (exit 0 all pass, 2 warnings only, 1 any
failure; every finding names its fix; checks that cannot be automated — the App's callback URL, the 150 s
WebSocket — are reported as skipped with manual steps): configuration, ACL and credentials (present, owners
and modes); the GitHub App (a JWT call to `GET /app`; the client id and secret pair); Docker (versions, runc, cgroup
controllers, AppArmor, the runtime, `live-restore`); the uid range; the slice; the firewall chains; the volume maintenance under way (wsd's `ping` on admin.sock: each
row `#<seq> <verb> since <time>` is a warning whose fix reads "do not reboot or power off the host now (systemd
forces a shutdown after 30 min)"; wsd stopping, or not reporting its maintenance, is a warning too); the blocked names
(`blocked-hosts`: each name of `firewall.extra_blocked_hosts` with its addresses and their age, dropped in `HLG-FWD`
in order, against doctor's own lookup, §13.4) and the network limits (`net-modules`, `net-limits`, `probe:net-limits`:
the kernel modules, every running workspace's bridge against its caps, the caps installed on the probe's bridge); the
store
(allocated vs budget, the host's free space); memory (MemTotal, MemAvailable, committed limits); TLS (the
certificates' names and expiry, a handshake without a client certificate fails); end to end through
Cloudflare (`/_/health` answers with this version and a `cf-ray` header; a random preview host reaches the
gateway — its 401 page for a visitor without a cookie (§13.7 Preview access), or the 404 page of a gateway from before
owner-only previews; a cache probe is never `HIT`; with `--slow`, a WebSocket survives 150 s idle); the release's
editor screenshot (`og-file`: `shot`, else a warning naming the release the picture comes from; `e2e-og`: the
landing page's `og:image` is served as an immutable 1200 × 630 PNG and cached by Cloudflare); the public pages
(`e2e-public`: the landing page is indexable, has no injected script and carries its canonical and `og:image`;
robots.txt allows the landing page and the picture to every link-preview bot and keeps `/_/` closed; private
answers carry `X-Robots-Tag`); a preview host's robots.txt disallows everything (§13.14 doctor); with a publish
domain, the publishing checks of §13.13 (the configuration, the publish vhost's own certificate, the apex redirect,
the probe host answering uncached, `data_dir/sites/`). It then
starts a **probe workspace** (numbers from 900000, label `org.halugraph.test=doctor-<hex>`; `--no-probe`
skips it) that must fail to reach the host's addresses on 22 / 80 / 443, the LAN gateway,
another probe workspace and port 25 on the internet, must reach `https://api.github.com` and resolve DNS, and
must show no `/dev/nv*`, `CapEff: 0`, `NoNewPrivs: 1`, `Seccomp: 2`, its own uid, a read-only `/usr`, and a
failing `mount` and `unshare -U`.

**Releases.** `npm run build` (it writes `dist/build-info.json` `{version, commit, dirty}`; `commit` is 7 hex
or `nogit`), copy `bin dist deploy templates package.json` to the host (`halugraph init` in a workspace needs
`templates/`), fill in `deploy/workspace/versions.env` once (its header says how; the image build refuses
`UNSET`), then `sudo deploy/ornio/release.sh <dir>`: copies to `/opt/halugraph/releases/<version>-<sha7>/`,
builds `halugraph-workspace:candidate-<version>-<sha7>` natively with the pins as build arguments (cold ≈ 5–10 min, a
release-only rebuild < 1 min: the halugraph layer is last), runs a smoke container (`halugraph --version`,
node, git, `claude --version`, `codex --version`, *(OpenCode)* `opencode --version` (printed as
`opencode <version>`; it must be a 1.x or later, offline and read-only with `HOME=/tmp`) and
`opencode autoupdate: off` (the image's `OPENCODE_DISABLE_AUTOUPDATE` is `1`, else the release stops),
`halugraph init` of a project, `playwright --version` and
`deploy/workspace/playwright-check.cjs`: Chromium, Firefox and WebKit each open a page, offline; the `chromium` and
`firefox` wrappers answer `--version`), then takes the **editor screenshot** (§13.14): a second container of the
candidate runs with the smoke container's restrictions plus `--init`, `--shm-size 256m` and the release's
`deploy/workspace/og-shot.mjs` mounted read-only. Nothing on the host is writable from inside: the picture comes back
on stdout, capped. It starts halugraph on a fresh sample project, opens `examples/sketch-to-app` in the dark editor
with the Library and the Inspector, and saves a 1200 × 630 PNG (viewport 1600 × 840 at device scale 0.75) as the
release's `og/editor.png`, with `og/source` = `shot`. A second run at device scale 1.5 saves `og/editor@2x.png` for
the landing page. The host limits each run's time. A failed or invalid shot does not stop the release (invalid means
anything but a 1200 × 630 PNG of 1 KiB – 4 MiB): the release then copies the previous release's picture
(`og/source` = `previous <name>`) or goes without one (`none`), and says so. `release.sh --og <name>` takes the
picture again for an installed release and restarts the gateway if that release is current. The release script
then, and only then, tags the image `halugraph-workspace:<version>-<sha7>`
(the label `org.halugraph.version` says the same; there is no bare `:<version>` tag), switches `current` and
restarts the gateway and wsd, whose `/_/health` must then report `<version>-<sha7>` — a failed release never
changes what wsd starts. `release.sh` asks wsd (`ping` on admin.sock) before it copies anything and again
right before the switch, and unless `--force` refuses while `ping` lists maintenance (queued rows too), while it
says `stopping: true` with maintenance, when the answer has no maintenance list or none comes within 10 s, and
when the socket does not answer while `systemctl is-active halugraph-wsd` says anything other than `inactive`
or `failed`; it goes on when wsd is stopping with no maintenance (with `--force` the restart waits for the
maintenance); a refusal at the switch leaves the release installed, and `release.sh --rollback <name>`
switches to it later. Running workspaces
keep their image and get the new one at their next start (the UI offers "Restart workspace");
`halugraph-cloud workspaces stop --outdated --grace 10m` restarts them after a banner. Rollback: point
`current` at the previous release: `release.sh --rollback <version>-<sha7>` (each release names its own image and holds its own `og/`, so nothing is re-tagged or copied). Before it switches, `--rollback` runs the target release's own `doctor --no-probe --json` on the installed configuration (under `timeout 300`) and refuses, naming the reason, when that release's `config` or `acl` finding fails or is missing: a key it does not know (`publish_domain`, `publishing`, `project_templates`, …) would stop its gateway, and an ACL entry key it does not know (`publish`) would make it deny every login (§13.13 Upgrades and rollbacks). `profile.json` has a `schema` number that only migrates
forward; a gateway that finds a newer schema refuses to start.

**Backups** are not in M7. The dashboard says "halugraph.com keeps no backups — Push or Download .zip is your
backup".
`data_dir/sites/` is not backed up either; how to copy it consistently, and why `users/` must come with it, is in
§13.13 Disk.

**Not in this version:** templates in local mode — `halugraph init` has no `--template <repo>` option (§5.1); a
local project starts from halugraph's own files, or is cloned by hand. Templates are a cloud-mode choice of the
dashboard's New project (§13.8).

**The operator runbook** is `deploy/ornio/README.md`: a read-only preflight, then every root-level step
(packages, the `halugraph` system user, directories, credentials, units, Apache, `live-restore`), each
listed as exact commands. **Nothing is run on the host without its owner's approval of those exact
commands.** The owner also creates the GitHub App, the DNS records, the Origin CA certificates and the
Authenticated Origin Pulls certificate — and, for publishing, the publish zone, its records and its certificate
(§13.13 Deployment). A test checks that the blocks quoted in this section equal the files
in `deploy/ornio/`.

* **More configuration rules.** `firewall.extra_blocked_hosts` holds at most 50 host names (letters, digits, hyphens
  and dots, two labels or more, lower-cased, a trailing dot dropped; an IP address belongs in `extra_blocked`), none
  twice. `limits.net_down_mbit` / `net_up_mbit` and their `limits_max` are whole Mbit/s from 1 to 10000; a cap above its
  `limits_max` is a startup error (unset: no cap; `limits_max` defaults to 1000 / 500). A release from before these keys
  refuses them: remove them (and the ACL's `net_*_mbit` overrides) before a rollback to one.
  `insecure_dev: true` with `backend: docker` is a startup error. With
  `auth: password` the host of `public_url` must be usable as an e-mail domain (ASCII labels of letters, digits
  and hyphens, an IDN as punycode, or an IP literal), else a startup error. `doctor` reads the ACL with its kind,
  so a password file readable by others fails its ACL check. The process
  backend needs `github.api_url`, `web_url` and `git_url` all on loopback hosts (`localhost`, `*.localhost`,
  127.0.0.0/8, ::1) — an allow list, so only the fake GitHub. Any `HALUGRAPH_DEV_*` variable set without
  `insecure_dev` is a startup error, also when `CREDENTIALS_DIRECTORY` is set; with `insecure_dev` the systemd
  credentials win. The release name is `<version>-nogit` outside a git checkout and `<version>-dev` from the
  sources. `doctor` runs as root (its firewall check asks wsd's `firewall_check` on admin.sock, because wsd
  holds the snapshot of the addresses it installed; wsd not answering is a failure) and also checks that
  `/srv/halugraph` and its `mnt/` are root 0700 and that `updatedb`'s `PRUNEPATHS` covers the mounts.

### 13.10 Audit log

* `data_dir/gateway/audit/audit-YYYY-MM.jsonl` (`0600`, also sent to journald). One JSON object per line:
  `{ts, event, actor: {id, login} | null, ip, requestId, target, result, reason?, prev}`; `prev` is the
  HMAC-SHA-256 (`session-key`) of the previous line, a tamper-evident chain checked by
  `halugraph-cloud audit verify`.
* Events (kebab-case names): `login-started` (above 5 lines a minute per network — IPv6 /48, IPv4 /24 — one
  summary line per minute: `ip` the network, reason `aggregated: N more login start(s) from <network> in the
  minute from <time>`; above 60 lines a minute in all, or while more than 64 lines wait to be written, the rest
  in one line: no `ip`, reason `aggregated: N more login start(s) since <time>`), `login-succeeded`, `login-refused` (reason `<code>: …` with a code of Appendix A.5, or `github: …` when GitHub answered an error or could not be reached; the lines without an actor — `cloud-login-state: …`, `github: …` and, with `auth: password`, `cloud-password-wrong: …` (the login, or "an unknown login": an unknown login is never named, it may be a password typed into the login field), `cloud-rate-limited: …` and `cloud-acl-invalid: …` — at most 3 a minute per IPv6 /56, 5 per /48 or IPv4 /24 and 60 a minute in all, each kind on its own, the rest counted into summary lines that keep the kind (`ip` the network, reason `cloud-login-state: aggregated: N more callback(s) from <network> in the minute from <time>`; no `ip`, reason `cloud-login-state: aggregated: N more callback(s) since <time>`)); `logout`;
  `session-ended` (expired, revoked, end-all, admin, cap, `logout: …` — ended from the session list, or replaced by a new sign-in at this browser — `rebind: …`, `password-changed: …`); `acl-loaded` (SHA-256, entry count) /
  `acl-invalid`; `revoked`; `workspace-started` (duration) / `workspace-stopped` (reason: idle, unattended,
  admin, acl, shutdown, outdated, user, restart) / `workspace-refused` (capacity, firewall, store, maintenance) /
  `workspace-failed`; `volume-created` / `volume-grown` (reported by wsd in its `ensure_workspace` answer) /
  `volume-check-failed` / `volume-retired`; host-CLI stops and the host CLI's site takedowns (`sites unpublish`,
  `block`, `unblock`, §13.13) leave a host-audit record the gateway writes; `usage-threshold`; `project-created` (from a template the reason ends in ` (template <id>)`, §13.8; *(M7, zip)* from a `.zip` in
  ` (upload)` or ` (upload, <rule>)`, §13.15) / `project-renamed` / `project-trashed`; *(M7, zip)* `project-downloaded`
  (target the slug; `started (with history | without history)` before the download link is given, then
  `done (…, <n> bytes)` / `cut (…, browser | slow | silent | too long | budget)` / `failed (…, upstream | project changed)`,
  §13.15); `trash-emptied`; `preview-rotated`; `terminal-opened` /
  `terminal-closed` (ids only); `target-bound` / `target-unbound`; `push` / `pull` / `import` (repo, branch,
  old → new, result); `publish` (target, compile, result) / `site-unpublished` / `site-default-set` /
  `site-blocked` / `site-unblocked` / `site-orphaned` / `site-reattached` / `site-host-changed` (§13.13 Audit);
  `admin-stop-workspace` / `admin-end-sessions`; `request-refused` (Origin and Fetch
  Metadata refusals, reason `origin-missing` / `origin-mismatch` / `fetch-site-<cross-site|same-site|none>`
  or `fetch-site-other`; a signed-in preview hand-off or completion for an id the user does not own, reason
  `preview-not-owner` — the path only, never the query, §13.7 Preview access; at most 1 per minute per session,
  or per IPv6 /64 or IPv4 address when signed out;
  at most 3 a minute per IPv6 /56 and 5 per /48 or IPv4 /24, then one summary line per network and minute
  (`ip` the /48 or /24, reason `aggregated: N more refused request(s) from <network> in the minute from
  <time>`); at most 60 a minute in all from signed-out clients, the rest in one line (no `ip`, reason
  `aggregated: N more refused request(s) since <time>`) — a refusal that finds the audit log busy, or whose
  line fails, is counted into that line; a signed-in refusal stays out of that ceiling and the network caps
  (it is bounded at one a minute per session) and has its own room (16 lines in flight), so strangers can
  never turn it into a count; a failed
  `terminal-opened` write refuses the upgrade).
* The chain starts at HMAC('') for the very first line and continues across month files. Retention removes
  files older than 12 months and records the new start in an HMAC'd `audit/audit-anchor.json`. A torn last
  line from a crash is cut before the next write. Token-like strings and long mixed-case base64url runs are
  redacted.
* Never logged: tokens, cookies, `code`, `state`, the workspace key, terminal input or output, request
  bodies, preview hand-off tokens and state hashes, the preview access and state cookies, *(M7, zip)* download
  tokens (a `request-refused` line writes `/_/api/downloads/…`), uploaded file names and paths inside a `.zip`.
* Kept 12 months. Lines wait in a bounded queue (2000): past it a write fails at once, and the action it would
  record is refused like any failed write (best-effort lines — `request-refused`, aggregated starts and
  refused callbacks — back off long before that and are counted instead). A failure to write the audit log refuses the action it would have recorded (logins and
  login starts: 503; a start counted into a summary line is refused only while the last audit write failed —
  a write refused because the queue is full refuses its own action but is not such a failure: counting goes
  on) — except ending access (logout, end-all, admin actions that end sessions or stop a
  workspace, revocation), which goes ahead with the failure logged to the journal. A long operation (create,
  import, push, pull) writes its start before it begins (a failure refuses it) and its result when it ends (a
  failure there goes to the journal).

* **Audit head.** An HMAC'd head, `audit/audit-head.json`, names the newest line (file, number, HMAC of its
  text) and is rewritten after every line; `audit verify` fails when that line is missing or changed, the
  head is forged, or the head is missing while lines exist (lines after the head are accepted: a crash
  between the line and the head). Host-CLI stops are recorded with targets `<login> (<id>)` or `every
  workspace (N running)`.

### 13.11 Tests

**On the development machine** (no Docker, no root, no real GitHub):

* **Pure code** (`src/shared/cloudNames.ts`, `src/shared/cloudApi.ts`, `src/cloud/**`): slug, login,
  branch and preview-id rules; `parseCloudPath` (`%2e%2e`, `%2f`, `%5c`, double slashes, reserved `/_/`);
  ACL schema and decisions (invalid → deny; id pin; rename; limits out of range); cookie names and attributes
  for https and http; quota levels; idle and admission decisions with an injected clock; the least recently
  used project choice; the request and response policies; the CSP builder; `wsd`'s Docker Engine requests
  (asserted against a **fake Docker Engine**, `src/cloud/testing/fakeDocker.ts`, an HTTP server on a unix
  socket recording every request); `wsd`'s volume and firewall command plans (exact argv lists, executed
  against a recording runner).
* **Fake GitHub** (`src/cloud/testing/fakeGithub.ts`, local HTTP): authorize (a consent page with one button
  per configured fake user, or `?login=` for unit tests), `access_token` (checks client id and secret,
  `redirect_uri` and PKCE S256), `/user`, `/user/installations`, `/user/installations/<id>/repositories`,
  `/app` (JWT check), `/app/installations/<id>/access_tokens`, `DELETE /installation/token`, and smart HTTP
  `/<owner>/<repo>.git/*` through `git http-backend`, behind Basic auth `x-access-token:<installation token>`
  limited to the token's repository.
* **Gateway in process** with the `process` backend, `plain-dir` volumes and the fake GitHub: login; refused
  login; an ACL edit takes effect without a restart; an invalid ACL denies everything; revocation stops the
  workspace within 15 s; two users isolated (404 on each other's pages, API and WebSockets, without
  contacting a workspace); the workspace key (403 without it); the terminal token through the gateway;
  streaming a 50 MB upload with bounded memory; a 2 MiB terminal paste arrives byte-exact; an aborted client
  aborts upstream; a hostile upstream (Set-Cookie, Location, a script type, a huge header, a slow answer)
  is contained; quota 507; idle stop and restart; preview routing and preview access (anonymous requests
  answered alike for known and unknown ids with no store read; the owner's hand-off and completion through the
  harness; another user and admins 404; logout, end-all, revoke and password change end access; rotation; token
  replay, expiry, another preview, another boot, another state; the loop guard; the retiring worker), and from a
  preview page a `fetch` to the API is refused and a WebSocket is refused; a new project from a template served
  by the harness's anonymous, read-only smart HTTP on loopback (history kept, no remote, `.hlg` updated and
  committed as the user; a template that is no project, too large, missing or holds a refused link leaves nothing
  behind); push, pull and import against the fake GitHub, with a
  mutation check: a source repository whose `.git/config` sets `credential.helper=!tee /tmp/x`,
  `http.proxy`, `url.*.insteadOf` and a pre-push hook never receives the token; a bundle with a corrupt
  object is refused; branch names `x:main`, `+main`, `-f` are refused; `process` refuses
  `https://api.github.com`; nothing is left running afterwards (`ps`).
* **Local push** (`src/server/gitRemote.test.ts`, `gitRoutes.test.ts`) against bare repositories in temp
  folders: no remote; each accepted and refused URL; rejected push → pull and merge; conflict → abort with the
  tree unchanged; dirty tree; nested project; timeout kills the tree. Also on real Windows through
  `scripts/win-test.mjs` (paths with spaces and Unicode, `GCM_INTERACTIVE=never`).
* **UI** (jsdom): `appBase`; client, WebSocket and terminal URLs under `/u/p/`; storage scopes (every key has
  a decision; the 30-project cap); hosted wording; 401 / 4401 / 4403 / 4503 handling; the push flows and
  operation polling.
* **Public pages and the editor screenshot** (§13.14):
  * **gateway in process:** the public files (robots.txt, sitemap.xml, the icons, and the og route with its
    content-addressed name, its 302 and its headers); the default `X-Robots-Tag` on every private answer of the
    public host, and its absence on the public ones and on other hosts; the landing page's tags in both auth modes,
    with and without a 2× picture; the password-mode sign-in page's injected tags under an unchanged CSP; preview
    robots.txt for an unknown and an asleep id, with no store read; `robotsVerdict` against RFC 9309's examples and
    merged Cloudflare-style groups; the icons against the mark (`siteIcon.test.ts`); the dashboard's theme script in
    jsdom (`src/dashboard/indexHtml.test.ts`: each stored value, none, and a storage that throws);
  * **`release.sh` against stubs** (`scripts/deploy-blocks.test.ts`): the screenshot containers' flags, order, the
    single read-only mount and the host timeout; acceptance; the fallback to the previous release, kept through a
    chain; refusal of a wrong size, a non-PNG and an oversize or flooding stream; a failing `chown` or `cp` inside
    the step, after which the release still installs; `--og`;
  * **`doctor`:** `og-file`, `e2e-public` (also with Cloudflare's managed groups in front of robots.txt), `e2e-og`
    and the preview robots.txt of `e2e-preview`, against canned answers.
* **Published sites** (§13.13):
  * **pure, on every OS:** `publishLoginProblem` (each row, the reserved names, the substring rules `halugraph` and
    the `hlg` part, 63 / 64 characters given directly, `xn--`, `ab--c`); `publishHostOf` (case, port, trailing dot,
    apex, `www`, two labels deep, IPv6 literals); `siteOriginOf`; `sitePathProblem`, `siteLooseKey` and the collision
    set (NFC / NFD, case, file vs folder, duplicates, each refused code point, 255 / 256-byte segments, 32 / 33
    levels, seeded property tests with `makeRng`); `siteManifestProblem`; `escapeSitePath` and `siteRefusalText` (a
    hostile path never yields a control or bidi character; the 200-character cut); `newestSucceeded` against
    `CompileManager.latestBuild()`'s fallback; the compile-id rule is `src/server/timestamp.ts`'s with the collision
    suffix bounded to 6 digits (≤ 22 characters: a longer id is refused everywhere publishing reads one); `mayPublish`
    and `publishProblem`;
  * **gateway (Linux):** `siteRouting` (slug before default; shadowing both ways; the default's own slug; no default
    → index; the folder redirect; `404.html`; dot, encoded-slash and raw non-ASCII paths; a seeded path fuzz); Range,
    `If-Range`, `If-None-Match`, `If-Match`, 416, HEAD; content types equal to `express.static`'s over an extension
    list; the headers table (`Clear-Site-Data` only on 200 HTML, CORP, no `X-Robots-Tag`); the site store (switch
    atomicity, epoch cancel, a fault-injected staging — ENOSPC while receiving, at the rename and at the index write —
    leaves no `v/` or staging, retired versions after 5 min and quarantined ones after 30 days with an injected clock,
    the 1 h leftover sweep, a damaged index and a missing index with snapshots delete nothing, a link or FIFO in place
    of `index.json` is never followed, a change by another process seen within 1 s, the background sweep does not
    delay `/_/health`, orphan re-attach by slug, host-change events; the empty index at start, so a crash in the first
    switch leaves a leftover and not damaged storage; a write the store's own check refuses fails alone and leaves
    the file sound; a sweep on a full disk still deletes what expired; `retired.json` and `quarantine.json` written
    with the takedown and removed when its index write fails); the manifest load and lookup budgets (`cpuMs`,
    20 000 files); the login index (rebuilt at most once a second from the profiles; the gateway's own writes at
    once); the receiver against every hostile case (declared ≠ actual, truncation → `interrupted`, trailing bytes,
    the abort frame → `changed`, a slow drip → `timeout`, `pathLen` 0 / 1025 / 65534 / 65535, `pathBytes` over 2 MiB,
    invalid UTF-8, `..`, an absolute path, NFC / NFD and case collisions, file / folder, a missing `index.html`, a
    header over 4 KiB, the wrong content type, a 404 without a code → `outdated`, a refusal whose `error` says
    "Sign in again at …" never reaching the UI or the audit, a preview address in a body, also split across chunks;
    memory bounded for 100 MB; a seeded property test of round-trips and single-byte corruptions; a seeded test of the
    preview scan against a search of the whole body under random cuts; the deadlines counted from the archive
    request); the routes (every refusal, `busy`, the cooldown — also after a long hold that ends `interrupted`,
    `changed` or with a stopped workspace, never after the user's own unpublish —, the `publish` bucket, `too-many-sites`, `sites-full` incl. inodes and
    pending bytes, the audit lines: a failed start line → 503, a failed `ok` line → nothing switched, a failed
    unpublish or block line still takes down; rename and trash during a publish → 409; owner-only lookups); the
    structural rule (every `admin*` key served with `auth: 'admin'`, every `PUBLISH_ROUTE_KEYS` route with
    `auth: 'user'` and scope `gateway`); hosts (`site` and `publish-apex`, 421 two labels deep and while publishing is
    off, 301 for a trailing dot, no upgrade, no `Set-Cookie` even with cookies sent, HSTS, the doctor's probe path);
    the answer cap → 503, 16 per client and 32 per network → 429, a body without progress cut off after the idle time
    (a slow reader is not), the byte bucket → 429, the `site` and `site-bytes` aggregates (one /48 rotating its /64s
    gets one /48's budget); `publishUrl` through `hostedInfoFor`, `asStartOptions` and the
    project server's `ProjectInfo.hosted`;
  * **supervisor (Linux):** links in the build (inside it, outside it, inside the project but outside the build); a
    FIFO, a hard link, a dot folder (skipped, counted, never entered), a non-UTF-8 name (sent escaped); over each
    limit → 413 before any byte; a file changed before its frame → the abort frame; a file shrinking mid-body → a
    destroyed response; the client goes away → the walk stops; `latest` from records with no project server; an id
    whose record is not `succeeded` → 404; refusals carry only the structured fields; nothing in the home changes;
  * **host CLI and doctor:** `sites list|unpublish|block|unblock|rebuild-index` (dry run, `--apply` with a backup of
    the replaced file, refusal on a valid index, quarantined snapshots skipped); a takedown goes on when the
    host-audit write fails; `users retire` unpublishes, `users rebind` refuses without `--yes`; the doctor's
    publishing checks against canned answers, its index check equal to the store's (what the store wrote passes, what
    it refuses fails), a symbolic-link or FIFO `index.json` (and og picture) neither followed nor hung on, content
    never printed; `release.sh --rollback` refuses a target that cannot parse the configuration or the ACL (an
    entry's `publish` key); `sites rebuild-index` never brings back a snapshot that was unpublished, replaced, trashed
    or quarantined (by its marks, or by a valid previous index's lists);
  * **integration** (`src/cloud/integration/publish.test.ts`, the `process` backend; the harness publishes on
    `<login>.hlgpub.localhost`, `siteHost(login)` / `siteOrigin(login)`, with `restartGateway()`, `wsdToEndpoint` for
    a scripted workspace and `siteSweepIntervalMs`): publish (no project server started) → served; the workspace
    stopped → still served; Republish latest → a new ETag for a changed file, 304 for an unchanged one; the default at
    `/` and shadowing; a dashboard rename (old path 404 at once, new path 200, the default follows); a project the
    supervisor no longer lists → orphaned, then re-attached by slug; `sites unpublish` from the CLI → 404 within about
    a second; an admin unpublish (quarantined); a block (offline, 403, no `publishUrl`) and the unblock; an ACL
    removal → 404; two published projects of one user keep separate app storage (the template's `<project>/<graph>`
    names); a scripted, hostile workspace for every refusal, with the live site byte-identical and `.staging/` empty
    and no workspace text in the operation or the audit; an unpublish during a slow publish → `cancelled`; a gateway
    restart mid-publish → the sites served, the operation 404, its staging swept; `access: acl` with and without
    `publish: true`, in password mode; `ps` shows nothing left running.
* *(OpenCode)* **The workspace image and the release:** `src/cloud/wsd/workspaceImage.test.ts`: `OPENCODE_VERSION`
  is `X.Y.Z` and one of `OPENCODE_CHECKED_VERSIONS`, installed in the agents' `npm install` line without
  `--ignore-scripts`, checked with `grep -qx "${OPENCODE_VERSION}"` under a throw-away `HOME` (the step itself runs
  under bash against fake CLIs: only exactly the pin passes, and the `HOME` is gone afterwards), and
  `OPENCODE_DISABLE_AUTOUPDATE=1` is in the image's `ENV`. `scripts/deploy-blocks.test.ts`: the runbook's
  `npm view opencode-ai version` and its "run the opt-in suite with that version first" step, the smoke stub prints
  the two OpenCode lines, and a smoke without them (or with `opencode autoupdate: ON`, a 0.x, a placeholder) stops
  the release. `local.test.ts` and `harness.test.ts`: the OpenCode guards reach a workspace, a model sign-in never
  does.
* *(M7, zip)* **Project archives** (§13.15):
  * **Codec** (`src/cloud/zip/*.test.ts`): the writer's output read for structure by Python's `zipfile`
    (`pythonCommand()`: flags, `create_system`, `external_attr`, methods, `testzip()`) and by our reader, and
    unpacked by Info-ZIP `unzip` (missing → the test fails with a message) to check modes and links: Unicode and NFD
    names, the UTF-8 flag, empty files, exec bits, links, > 65 535 entries with the zip64 end records, CRCs.
    Archives of real tools read by ours, made at runtime where the tool is present (Info-ZIP `zip`, `git archive`,
    Python, `7z`) and a small committed corpus (`src/cloud/zip/corpus/`, benign, each ≤ 32 KiB, a README naming tool
    and version) for Windows PowerShell 5.1 `Compress-Archive`, Explorer's *Send to → Compressed folder* and 7-Zip
    where `7z` is missing. Every hostile fixture is built at runtime (`testZips.ts`), never committed. A seeded
    fuzz (`makeRng`) of byte flips, truncations and splices raises only `ZipRefusal`s, never writes outside its
    folder and stays within the counters' caps (bytes inflated, entries read; no clock budget). Optional on real
    Windows: `unpack.test.ts` through `scripts/win-test.mjs` (`tar.exe -xf`).
  * **Download** (supervisor, real git in temp folders): the listing (tracked, untracked, ignored; links not
    followed; nested repositories, special files and unsafe names skipped and listed; Windows-only names written
    and counted), every history problem, the snapshot order under a concurrent commit, a `git gc --prune=now`
    mid-download (the `.zip` still passes `git fsck`), a vanished loose object regenerated, limits, headers-first
    streaming, a client that goes away, a rename or trash that cuts it; the snapshot read by path (HEAD, a ref and
    the index replaced by rename, a `pack-refs` with no `packed-refs` listed, `refs/heads` swapped for a link, HEAD
    gone or a link → cut); a listed path with a `.git` segment skipped, and a crafted index that tracks
    `.git/hooks/post-checkout` (or names a non-UTF-8 path, or cannot be read) left out — the snapshot's copy is
    checked, never the live index, and git in the unpacked copy runs no marker. **The `.git` allowlist:** a project
    whose `config` sets `core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, `filter.*`, `include.path` and a remote
    `https://u:tok@host/x`, with an executable `hooks/pre-commit` and `post-commit`, a `modules/` folder and a
    `rebase-merge/git-rebase-todo` holding `exec`, downloads, unpacks (Info-ZIP `unzip`), then `git status`, `git
    commit`, `git rebase --continue` and a local halugraph save run in it with no marker; its `config` holds only
    the allowlisted keys and the remote `https://host/x`; no `hooks/`.
  * **Agent files:** the known ids hold the current template's ids as stored **and as checked out** (the CRLF
    `.cmd`); `agentFilesKnown.json` equals the generator's output (needs the history: skipped in a shallow clone, the
    reason in the title); a seeded project → none; a changed, an added, a linked, an unreadable file (non-root; as
    root the test names why it is skipped), a nested `.claude/` and `graphs/CLAUDE.md`, an `.opencode/` folder and a
    missing `opencode.json` are listed; the placeholder line folds; an upload and a GitHub import write the record,
    a template does not; `GET /api/agents/available` carries `agentFiles` on a hosted server while the record exists
    (`unknown` for a broken one), the dismiss removes it, and a local server has neither.
  * **Upload:** every hostile fixture through the supervisor's `projects/zip`, with nothing left in `~/projects`
    or `~/.halugraph-tmp`; a poisoned `.git` (`config` with `core.fsmonitor`, `core.sshCommand`, `core.hooksPath`,
    `filter.*`, `include.path`, `diff.external`, `core.pager`, `uploadpack.packObjectsHook`; executable `hooks/`;
    `alternates`, `shallow`, `commondir`, `reftable/`, `*.promisor`) refused or ignored — after the import, `git
    status`, `log`, `add`, `commit` and `checkout` run in the new project and no marker appears; several packs in
    either order; more than 256 packs refused; loose-object and delta bombs refused within the memory cap while the
    supervisor stays up; a hostile HEAD refused (only HEAD's tree is checked); ignored files and `node_modules/` not
    written (`ignored-skipped`), tracked ones written; the no-history import with a global git-lfs-style filter
    whose marker never appears; a round trip (download → upload) keeps files byte for byte, the history, the
    uncommitted changes and the exec bits, also when the `.zip` is rewritten without Unix modes.
  * **Gateway:** check / download / token (single use, 60 s, the session, the project), the mint reusing a check
    of the last 10 minutes, 429 (count, and a daily budget checked without taking), the budget charged per 64 MiB
    sent and the cut below zero (a workspace that reports `bytes: 0` still pays), `busy` (2 per user, 6 in all), the
    silence / throughput-floor / duration cuts with an injected clock, activity recorded while streaming and
    uploading, the audit lines, the redacted token path, the upload's create checks, the `GET /control/zip` probe
    (`outdated` before the `PUT`), the `PUT`'s content type and length rules (no `Content-Length`: counted),
    `upload-missing` at 20 minutes, `cancelled` on a workspace stop, a structured refusal turned into the
    gateway's sentence (an unknown rule → the generic one; paths with control, bidi, zero-width and U+2028
    characters escaped). A local server answers 404 under `/api/project/zip`; `cli.mjs`'s esbuild metafile has no
    input under `src/cloud/`.
  * **integration** (`src/cloud/integration/zip.test.ts`, the real gateway, the `process` backend, the real
    supervisor and codec; requests as the browser sends them): the round trip — project A with a history (a branch,
    tags, a pack and a loose commit), an exec script, a link and uncommitted changes of every kind → Download .zip →
    unpacked by Info-ZIP `unzip` (`git fsck --strict`, the same log and status, no ignored files, no hooks) → New
    project from it as B, equal (staged changes unstaged, no remote, no warning, no record), again with the `.zip`
    rewritten without Unix modes; nothing of A's `.git` runs on the user's computer (`core.fsmonitor`,
    `core.hooksPath`, an `include.path`, a filter, hooks, a rebase's `exec` lines; the remote keeps no password);
    hostile uploads (`name-dotdot`, `link-outside`, a HEAD whose last commit has a link out of the project) refused
    with their sentence and nothing left; a poisoned `.git` imported without any of it — no marker after the import,
    after B's project server opened and after a save; agent files (the check names them, the upload warns, B's
    hosted `GET /api/agents/available` carries the record until the dismiss); two held downloads fill the user's
    slots (the mint and a third token → 409 `busy`, the token kept); a workspace whose check reports `bytes: 0` is
    still charged what streamed; a rename or a trash while a download streams → `failed (…, project changed)`.
* **Platform split.** Gateway, wsd and supervisor tests skip on Windows with "cloud mode is Linux-only (spec
  §13)" in the title; the counterpart, `cloudPlatformProblem('win32')`, runs everywhere.

**e2e** (`e2e/cloud/*.spec.ts`, fixture `e2e/cloud.ts`): `startCloud({ users })` starts the fake GitHub and a
gateway (`process` backend) on `http://hlg.localhost:<port>`, previews on `http://<id>.hlgpv.localhost:<port>` (a
different site, like production; Chromium resolves `*.localhost` to loopback);
`startCloud({ previewSameSite: true })` puts previews on `<id>.hlg.localhost` (same site, like ornio), as
`startCloudHarness({ previewSameSite: true })` does. Specs: `cloud-login`, `cloud-isolation` (two browser
contexts), `cloud-project` (create; the UI under its base path and the hosted CSP with no violation; edit and save;
layouts kept apart per project; attachments; a terminal; the launcher with the fake Claude; a compile over MCP with
the fake agent; the preview on its own origin, which cannot navigate the top window), `cloud-push` (bind a target →
push → up to date → remote moved ahead → pull and merge, and push as a new branch; import), `cloud-session` (an
admin ends a session → signed-out dialog; ACL removal → 4403; logout clears storage), `cloud-idle` (a short idle
setting → stopped → "Starting…" → back), `cloud-template` (`startCloud({ templates })`: New project → Start from
lists Empty project, haluworld, Broken and *(M7, zip)* Upload a .zip; Broken fails in the dialog with the not-a-project message and leaves
nothing; haluworld shows its progress in the dialog, becomes a clone with the template's history plus the `.hlg`
commit, no remote and no remote-tracking refs, and opens with the dialog's title; with `auth: password` the first
Push of such a project asks where to send it), `cloud-preview` (the owner sees the Preview panel's build without
being asked to sign in, in the same-site setup and, through the completion, in the cross-site setup; a top-level
tab; another user 404; a signed-out browser goes through sign-in and lands on the build; sign-out and Sign out
everywhere end access; rotation; a build's service worker retires itself; the agent tests the build at
`hosted.localPreviewBaseUrl`), `cloud-preview-completion` (the cross-site Preview frame in a Chromium that withholds the
`Lax` cookie on a frame's redirect chain: the panel's one `POST /_/api/preview-handoff`, every frame `src` on the preview
origin), `cloud-publish` (*§13.13*: a compile by the fake MCP agent → Publish → the dialog sends the build it shows →
the site opens on `cloud.siteOrigin(login)` with no console error, cannot read the API with the visitor's cookies and
keeps no cookie; the default at `/`; Unpublish → 404; the dashboard's site link, Copy link, default switch and
Unpublish; the admin page's Unpublish with a reason, Block publishing and Unblock),
`cloud-zip` (`e2e/cloud/cloud-zip.spec.ts`, *§13.15*: the dashboard's ⋮ Download .zip… → the file unpacked by
Info-ZIP `unzip` passes `git fsck --strict` with `git status` as on the server; New project → Upload a .zip → the
phases → done → History shows the source's commits; the hosted File → Download project as .zip…; a hostile `.zip`
fails in the dialog with its sentence and nothing created; a `.zip` with a changed `.claude/settings.json` → done
with the `agent-files` warning, the hosted launcher shows the note, **Hide this note** removes it; no CSP
violation), and `local-push` (local mode).
`cloud-password` also publishes once in password mode, and its sign-in screen names the only host that asks for
the password.

**e2e, the editor screenshot:** `e2e/og-shot.spec.ts` runs `deploy/workspace/og-shot.mjs` against a real server with
the repository's Playwright (§13.14): 1200 × 630 and 2400 × 1260; not blank; the canvas shows every node of the
graph; no request left the server's origin; `--stdout` writes exactly one PNG; the CLI stops its own server and
Chromium and removes its temp world.

**`halugraph-cloud dev [--port <n>] [--data-dir <dir>] [--auth password] [--preview-same-site] [--og-dir <dir>]`** starts the fake GitHub and a
`process` gateway on `hlg.localhost` (the port is also the preview port; a given data folder is kept; previews on
`<id>.hlgpv.localhost`, or with `--preview-same-site` on `<id>.hlg.localhost`, the same site, like ornio) with two fake users, alice
(1001, admin) and bob (1002), and the fake App installations alice/synth-sketches, alice/drum-machine and
bob/first-app — for trying cloud mode on a development machine (the wip build's instructions use it).
`--og-dir <dir>` passes a folder of editor screenshots (`og-shot.mjs --out <dir>`) to the gateway, so the landing
page shows a picture (from the sources there is none by default, §13.14). With
`--auth password` it signs in with passwords instead (alice / `alice-demo`, bob / `bob-demo`, printed at the
start; no fake GitHub; the banner suggests `git init --bare ~/hlg-demo.git` for Push), and Push goes to a bare
repository on the machine the user names (§13.8 password mode). In both modes New project → Start from offers
**haluworld**, a sample project the harness serves over anonymous, read-only smart HTTP on loopback
(`DEV_TEMPLATES`; the banner's `Template:` line; the harness's `startCloudHarness({templates})`, e2e's
`startCloud({templates})`) — the real one on GitHub is configured on ornio. A data folder first used with the other
kind is refused. The harness (`startCloudHarness({auth: 'password'})`: hashes at N = 2^14, sign-in through `/_/signin`)
and e2e (`startCloud({auth: 'password'})`, `e2e/cloud/cloud-password.spec.ts`: the same 401 for a wrong
password and an unknown login, a new password without a restart, the dashboard without GitHub and 409
`not-available`, Push in the workspace to a bare repository) cover password mode; `scripts/deploy-blocks.test.ts`
has an opt-in `HALUGRAPH_TEST_SYSTEMD_USER=1` that runs the drop-ins under the user's systemd manager.

**On ornio only** (opt-in; run by the operator with the owner's approval, as a member of the docker group, or
as root for the loop suite). Every container, network, image and uid a test creates is labelled
`org.halugraph.test=<run id>` and uses uids from `uid_base + 900000`; `afterAll` removes them, and a global
teardown removes leftovers older than 1 h. The suites are `src/cloud/wsd/docker.real.test.ts`
(`HALUGRAPH_TEST_DOCKER=1`; needs the image, `HALUGRAPH_TEST_IMAGE_VERSION` picks it),
`volumes.real.test.ts` (`HALUGRAPH_TEST_LOOP=1`, root) and `net.real.test.ts` (`HALUGRAPH_TEST_NET=1`).
`HALUGRAPH_TEST_DOCKER=1`: the probe-workspace checks of `doctor`;
a fork bomb stays within the pids limit; a memory hog is OOM-killed inside its container only; a log flood
stays within 10 MB; `/tmp` fills at `tmp_gb`; no route to another workspace; the push token absent from the
workspace (environment, `/proc`, files) and from `docker inspect` of the job container; idle stop and restart;
a gateway and a wsd restart keep workspaces and terminals; revocation stops the container.
`HALUGRAPH_TEST_LOOP=1`: a 64 MiB image fills with ENOSPC while the host's free space is unchanged; inode
exhaustion is contained; grow; a power-loss style unclean unmount is repaired by `e2fsck -p`.
`HALUGRAPH_TEST_NET=1`: GitHub and npm are reachable from a workspace; the resolvers answer for the blocked names
(`HALUGRAPH_TEST_BLOCKED_HOSTS`, default `fg.nilware.io,tkd.nilware.io`) as wsd asks them (the host's and docker.dns);
as root, after the deploy: every current address of those names is in `HLG-HOSTS` (in order, nothing else),
`HLG-FWD` jumps there first, and a workspace cannot connect to any of them; and wsd's parser reads this host's `tc`
(install, then a clean check; `HALUGRAPH_TEST_TC_CAPTURE=<file>` writes the raw output for the fixture of
`shaping.test.ts`), a test workspace capped at 20 / 10 Mbit/s measures within its caps through the bridge from another
host address, while the bridge's own address (the host ↔ workspace traffic) is not capped. On a machine without Docker access
these suites skip with the named reason ("not in the docker group").
**Manual checklist** (`deploy/ornio/README.md`): the real GitHub App, a push to a real private repository,
Claude Code, Codex and *(OpenCode)* OpenCode login inside a workspace (OpenCode: a device code through
`opencode auth login`; the launcher's hint disappears within ~10 s after, and the next Start passes the prompt), a
new project from the real haluworld template (cloned from GitHub
through the workspace's firewall: no remote, its history plus the `.hlg` commit, the first Push asks where), the
Cloudflare settings.

**e2e details.** The cloud fixtures dismiss the first-visit tutorial invitation per user on project pages
(opt-out `tutorialInvitation: true`); workspaces always get the fake claude / codex / opencode (an e2e workspace
never detects or starts the machine's real agent CLIs; a real `opencode` without a sign-in would talk to OpenCode
Zen), and the harness runs with the OpenCode guard variables of §11.9; `cloud-idle` uses `idle.stop_after_min`
0.25 and a 1 s loop and asserts the stop comes no earlier than the idle time after the last user activity and
within 20 s after it; `cloud-push` also covers a commit from GitHub on top of an existing branch → Pull and merge
fast-forwards → a change saved on top pushes as a fast-forward.

### 13.12 Facts to measure on ornio

Filled in during the first deployment; `doctor --json` prints most of them.

| fact | why | measured |
|---|---|---|
| `docker info`: CgroupVersion, MemoryLimit, SwapLimit, PidsLimit, CPUCfsQuota, DefaultRuntime, AppArmor | limits are silently ignored without the controllers; the Jetson default runtime | — |
| Docker, runc and Apache versions; whether `ProxyPass unix:` with `upgrade=websocket` works | §13.4 prerequisites, §13.9 | — |
| other containers on the host; `/etc/subuid`; the operator's uid | uid range, `live-restore` impact | — |
| whether the host is behind NAT (its public address) | the hairpin drop rule | — |
| image size; cold build; release-only rebuild | §13.9 | — |
| workspace cold start (image + container + project server) p50 / p95; warm start; stop | the "Starting…" page | — |
| idle workspace memory; peak memory of a compile | capacity defaults | — |
| `e2fsck -p` and `-f` times on a 50 GiB image | start time, repairs | — |
| `losetup --direct-io=on` effective on the tegra kernel | page-cache duplication | — |
| the tc modules on the tegra kernel (`for m in sch_htb sch_fq_codel sch_ingress cls_u32 act_mirred ifb; do modprobe -n -q $m && echo "$m ok" \|\| echo "$m MISSING"; done` — `modprobe -n` without `-a` checks only its first name) | §13.4 Network speed; a capped start fails without them | — |
| the real `tc` / `ip` output of a capped bridge (`HALUGRAPH_TEST_TC_CAPTURE` of the net suite) into `shaping.test.ts`'s fixture, which is written from iproute2's print code, not captured; `doctor`'s `probe:net-limits` checks the parser against it meanwhile | §13.4 Network speed | — |
| a capped workspace's measured download / upload (100 / 50 Mbit/s) and the proxy's (unlimited) | §13.4 Network speed | — |
| Codex's `workspace-write` sandbox inside the container | `codex_sandbox` | — |
| the idle WebSocket cut through Cloudflare + Apache, and that 30 s pings keep it open | §13.6 | — |
| the screenshot step's time on ornio (container start → picture, each scale) and the PNG sizes | §13.14; the 300 s / 180 s limits, the 300 KB warning | — |
| the first release's picture: legible, the font in og/shot.json acceptable | §13.14; fonts-inter in the image if not | — |
| what link previewers show for halugraph.com (X, Slack, Discord incl. the stripe colour, WhatsApp, LinkedIn's Post Inspector, Facebook's Sharing Debugger) | §13.14 | — |
| the time, gateway CPU and memory to publish a `max_site_mb` build and a 20 000-file build | §13.13; the receiver's time rules, the 3 slots | — |
| the manifest load time of a 20 000-file site on ornio | §13.13 Manifest cache; the `cpuMs` budgets | — |
| `data_dir`'s file system, free space and inodes | §13.13 Disk: the disk gate | — |
| a published page through Cloudflare: latency, `cf-cache-status` (`DYNAMIC` or `BYPASS`, never `HIT`), 304s on reload | §13.13 Headers, the Cache Rule | — |
| site serving under load: requests per second at the answer cap, the thread pool's wait | §13.13 Serving: `MAX_SITE_RESPONSES`, `UV_THREADPOOL_SIZE` | — |
| *(OpenCode)* image size with `opencode-ai` (arm64) and the cold build time it adds | §13.9 | — |
| *(OpenCode)* `opencode auth login` with a device code inside a workspace (Copilot, ChatGPT headless with the device-code setting on) | §13.4 Agents, the hint's wording | — |
| *(OpenCode)* OpenCode's first start in a workspace: its in-process plugin install into `~/.config/opencode` through the firewall; the TUI in the browser terminal through Cloudflare; its `bash` tool's PATH (a login bash) keeps `~/.local/bin` first | §11.10 | — |
| *(zip)* Does Cloudflare buffer a 95 MiB `PUT` before forwarding it, and how long does it take from a home connection? | the `PUT` deadline (20 min) and the gateway's 15-minute request timeout assume it may | — |
| *(zip)* When the origin resets a streaming download, does the browser report a failed download, or does Cloudflare / Apache end the response cleanly? | a clean end would show a "finished" `.zip` without its end record; docs/user would add "open the .zip once" | — |
| *(zip)* A download that pauses 100–120 s mid-stream (the supervisor's cold listing) through Cloudflare: cut or not? | the gateway's 120 s silence rule vs Cloudflare's idle limit | — |
| *(zip)* Time to the first byte and throughput of a 2 GB download through Cloudflare and Apache | §13.15 *Order* (the first byte at once); the daily budget | — |
| *(zip)* The supervisor's first pass over a 200 000-entry project on a cold loop-mounted volume | the check's 95 s (§13.6) | — |
| *(zip)* A delta-bomb `.zip` imported in a real workspace: `cappedGit` dies, the supervisor, agent and project servers live | §13.15 *History* (`cappedGit`) | — |
| *(zip)* A browser's `PUT` of a 95 MiB body (HTTP/2 to Cloudflare): does it reach the origin with `Content-Length` or chunked? | §13.15 API step 2: the gateway counts the body either way; the progress text | — |

### 13.13 Published sites *(M7, publishing — implemented; first deployment pending)*

A user can **publish** a finished build of a project to a public web address. The gateway copies a snapshot of
one succeeded build out of the workspace into its own storage and serves it from the **publish domain**
(`publish_domain`, e.g. `halugraph.cc`):

* A published project lives at `https://<login>.<publish_domain>/<slug>/`.
* The project the user chose as their **default** is also served at `https://<login>.<publish_domain>/`.

Published sites stay up while the workspace sleeps, is stopped or is restarted. They need nothing from the
workspace once the copy is done.

* **Off unless configured.** Without `publish_domain`:
  * there is no Publish button and no site in the dashboard;
  * `GET /_/api/me` has no `publish`, and `HostedInfo.publishUrl` is absent;
  * every publishing route answers a plain 404 (the routes do not exist);
  * any host under a former publish domain is 421 (`other`).
* **Local mode** has no publishing.
* **No GitHub involved.** Publishing works the same with `auth: password`.
* **Security stance** (§13 invariant 1 holds):
  * Nothing outside the workspace opens a path in the user's volume. The supervisor reads the build and
    streams it; the gateway treats every byte of that stream as hostile.
  * The gateway writes the snapshot under names it makes up itself. No received name ever reaches its file
    system.
  * Published bytes are active content, but never on the main origin: they are served only on the publish
    domain, which must be its own registrable domain and a different site from the public host and the preview
    domain.
  * Text from the workspace never reaches a page, a toast or the audit log: the gateway writes every sentence
    the user sees (see "Refusals").

**Addresses**

| URL | what |
|---|---|
| `https://<login>.<publish_domain>/` | the user's default site; with no default, an index of the user's published projects; with nothing served, 404 |
| `https://<login>.<publish_domain>/<slug>/…` | the published project `<slug>` of that user |
| `https://<publish_domain>/…`, `https://www.<publish_domain>/…` | 302 to `<public_url>/` (the path is dropped) |

* **One origin per user, not per project.** All of a user's published projects share the origin
  `https://<login>.<publish_domain>`, and with it their browser storage (localStorage, IndexedDB, caches). The
  trust unit is therefore the user's *builds*: a script in one published project (an imported repository, a
  build a prompt-injected agent made) can read and change what visitors' browsers keep for the user's other
  published projects. The Publish dialog says so.
* **Different users are different origins**, so one user's site cannot read another user's storage.
* **Host names.**
  * `<login>` is one DNS label: the user's current login, lower case (see "Logins").
  * Hosts with more labels (`a.b.<publish_domain>`) are 421.
  * Matching ignores letter case and a port (pure `publishHostOf(host, publishDomain)` in
    `src/shared/cloudNames.ts`, modelled on `previewHostId`).
  * **A trailing dot** (`alice.halugraph.cc.`) is another origin to a browser, so it is not served: 301 to the
    same path and query on the canonical host.
  * Site origins use the same port rule as preview origins (`preview_port`; pure `siteOriginOf` in
    `src/shared/cloudNames.ts`). In development that gives `http://alice.hlgpub.localhost:<port>/`.
  * URLs use the scheme of `public_url`.

**One site until the Public Suffix List says otherwise.** Browsers group origins into *sites* by the Public
Suffix List (PSL). Until `<publish_domain>` is on the PSL **and** that list has shipped in stable browsers
(months after the request), every user's host is the same site, `<publish_domain>`. Then:

* **Cookie tossing.** A script on one user's site can set a `Domain=<publish_domain>` cookie that every other
  user's site receives, and fix values an app reads from `document.cookie`.
* **Cookie bombing.** A site can set enough large `Domain=` cookies that a visitor's requests to *every* user's
  site exceed Cloudflare's or Apache's header limits (16 KiB per field). The request never reaches the gateway,
  which cannot clear it. The visitor clears the cookies of `<publish_domain>` in the browser.
* **Reputation.** Safe Browsing and DNS block lists act on the registrable domain: one phishing or malware page
  can get every user's site flagged.
* **Process sharing.** Chrome puts same-site pages in one process (Spectre) and partitions some storage by site.

What halugraph does about it:

* halugraph.com is unaffected: it is another site, its cookies are `__Host-`, `SameSite=Lax` (§13.3).
* **Sites keep no cookies.** halugraph never reads a cookie on a site host. Every `200` HTML answer carries
  `Clear-Site-Data: "cookies"`, which clears the cookies of the registrable domain, so a tossed cookie does not
  survive the next page and no site can rely on cookies. Apps keep state in localStorage / IndexedDB.
* `Cross-Origin-Resource-Policy: same-origin` on site files: no other site, other users' sites included, can
  embed them (links and link previews still work).
* **Who may publish** is the owner's decision (`publishing.access`, default `acl`: only ACL entries with
  `publish: true`), so that publishing can stay with trusted users until the PSL entry has shipped. ornio runs
  `access: everyone` (the host owner's decision of 2026-10-02: every allowed user may publish unless their ACL entry
  says `publish: false`); doctor's `publish-config` warning about it is expected there.
* The PSL request is runbook step 0, and abuse handling (blocks, takedowns, the emergency takedown) is below.

**Routing on a user's host** (pure `routeSitePath` in `src/cloud/gateway/siteRouting.ts`):

1. The path is checked and decoded segment by segment (see "Serving").
2. **First segment = a published slug.** If the first segment equals the current slug of one of this user's
   **served** published projects (exact match; slugs are lower case), the request goes to that project, and the
   rest of the path is looked up in its snapshot. `/<slug>` without the slash → 301 to `/<slug>/` (the query is
   kept).
3. **Otherwise, the default.** Any other path goes to the **default** project's snapshot, looked up as a whole:
   `/about.html` is the default's `about.html`.
4. **No default.** `/` is the index page (links `/<slug>/`, in slug order). Every other path is the gateway's
   404 page.

* **Shadowing.** The slug test comes first. So a top-level file or folder of the default project that has the
  same name as one of the user's published slugs (the default's own slug included) cannot be reached at the
  root. It stays reachable under `/<default-slug>/…`. The default never hides a published project.
  * Example: the default has a folder `neon-synth/` and the user also publishes `neon-synth`. Then
    `/neon-synth/…` is the published project, and the default's folder is at `/<default-slug>/neon-synth/…`.
  * Both sides are told. The default's `CloudSite.shadowed` names its hidden top-level names. The Publish
    dialog of any other project warns before publishing when its slug is a top-level name of the default
    (`CloudPublishInfo.defaultTopNames`): "Publishing <slug> hides /<slug>/ of your default site at
    https://<login>.<domain>/ (it stays at /<default>/<slug>/)."
* **The default follows the project, not its name.** The default is stored by project id, so a rename keeps it.
  Unpublishing the default clears it. A default whose site is not served counts as no default.
* **Paths follow the project.** A site belongs to a project id, and its path is the project's *current* slug.
  * A dashboard rename: `/<old>/` 404s at once and `/<new>/` serves the same snapshot.
  * Links baked into the build (`og:url`, the canonical link, `og:image`; §3.4 App node) still name the old
    address until the project is compiled and published again. The same holds after a login rename or a change
    of `publish_domain`.
* **Orphans.** When a project record disappears without the dashboard (a rename or a delete from a terminal; a
  supervisor listing that misses it, `reconcileRecords`), its site becomes **orphaned**: it is not served, it
  still counts toward `max_sites`, and it is audited (`site-orphaned`). The store's sweep (every 60 s)
  re-attaches an orphan to a project of the same user with the **same slug** that has no site of its own
  (audited `site-reattached`; those bytes were public at that address already), so a passing listing problem
  heals by itself. The dashboard lists the other orphans with **Unpublish…**.

**Builds are served at two paths.** The default is served at `/` and, like every published project, at
`/<slug>/`.

* A build must use **relative** URLs (`./assets/app.js`, `assets/app.js`). The preview already needs them at
  `/preview/<id>/` (§13.7), so a build that works in the preview works published.
* **Absolute paths.** A build with absolute paths (`/assets/app.js`, `<base href="/">`) works only as the
  default at `/`. Under `/<slug>/` the browser asks for `/assets/app.js`, which the host resolves from its root:
  to another published project when `assets` is one of the user's slugs, else to the default's file. It gets the
  wrong file or a 404, never its own. A project that is not the default and uses absolute paths is broken at
  every path.
* **No SPA fallback.** A client-side route such as `/<slug>/about` is a 404 unless the file exists. Apps use hash
  routes (`#/about`), or ship one `index.html` per route.
* **`404.html`** at the root of the routed project is its 404 page. It is served at whatever path missed, so it
  must be self-contained (inline styles and scripts, or absolute URLs): relative URLs break at deeper paths.
* **Framing.** A site cannot refuse to be framed: `frame-ancestors` has no effect in a `<meta>` CSP, and the
  gateway sends no `X-Frame-Options` for site files. A site that must not be framed checks `window.top` itself.

**App storage of published projects.** The app template namespaces localStorage by app name (`hlgapp:<name>:`,
`hlg-runtime.ts`). Two projects of one user now share one origin, so the name the compile writes into
`src/main.ts` is `<project>/<graph>` (`<project>` = the project folder's name, the slug on halugraph.com; §5.6,
`process/compile.md`). A project rename starts a fresh namespace. Projects seeded before this change keep
`<graph>` until their `compile.md` is updated, so two of them that both compile `main` share saved data when
published.

**Logins** (pure `publishLoginProblem(login, domain)` in `src/shared/cloudNames.ts`; the same function serves
the UI, the API, `HostedInfo.publishUrl` and serving). A user can publish only when their login, in lower case,
is a DNS label that is not reserved. These logins cannot publish, checked in this order:

| login | `<why>` in the UI sentence |
|---|---|
| holds `_` (GitHub managed accounts `name_short`, a password login with `_`, a parked `_unbound-<id>`) | it contains “_”, which a web address cannot hold |
| ends with `-` | it ends with a hyphen |
| `-` in both the 3rd and the 4th place (`ab--x`, `xn--…`) | it has hyphens in the third and fourth places, which web addresses reserve |
| reserved (below) | “<login>” is reserved on <publish_domain> |

* **Longer than 63 characters** is also refused (“it is longer than 63 characters”). It cannot happen with
  today's `LOGIN_RE` (at most 39 characters without `_`); the check guards a future widening and is tested
  with the function's own input. So are, as guards of the same kind, an empty login (“it is empty”), any other
  character a host name cannot hold (“it contains characters a web address cannot hold”) and a leading hyphen (“it
  starts with a hyphen”). The checks run in this order: `_`, other characters, a leading hyphen, a trailing hyphen,
  the third and fourth places, the length, reserved. The sentence shows the login in lower case, cut to 64
  characters, with anything but `[a-z0-9_-]` as `?`.
* **Reserved** (`RESERVED_PUBLISH_LOGINS`; never served even if a site exists):
  * these names: `account`, `accounts`, `admin`, `administrator`, `api`, `app`, `assets`, `auth`, `autoconfig`,
    `autodiscover`, `billing`, `blog`, `cdn`, `dashboard`, `dev`, `dns`, `docs`, `doctor`, `email`, `ftp`,
    `github`, `help`, `id`, `imap`, `isatap`, `localhost`, `login`, `mail`, `mta-sts`, `mx`, `ns`, `ns1`, `ns2`,
    `ns3`, `ns4`, `oauth`, `origin`, `pop`, `pop3`, `portal`, `preview`, `publish`, `root`, `secure`, `security`,
    `sftp`, `sign-in`, `signin`, `smtp`, `ssh`, `sso`, `static`, `status`, `support`, `test`, `verify`,
    `webmail`, `wpad`, `www`;
  * any login that **contains** `halugraph`;
  * any login with `hlg` as one of its hyphen-separated parts (`hlg`, `hlg-team`, `my-hlg`).
  * `doctor` is the doctor's probe host; `www` redirects.
* **The UI sentence:** "You can't publish: your login “<login>” can't be a web address on <publish_domain> —
  <why>." It is the Publish button's tooltip (the button is disabled), the dashboard's **Published sites** card
  text, and the hint of 409 `login-not-publishable`.
* **Renames.** Users are keyed by id, and the host follows the login in the user's profile. After a GitHub
  rename, the profile changes at the user's next sign-in (§13.3). From then on
  `https://<new>.<publish_domain>/` serves the user's sites and the old host is 404. The store's sweep audits
  the change (`site-host-changed <old> → <new>`), and the admin page shows it. Whoever holds the old login here
  later gets that host, and with it whatever visitors' browsers kept for that origin (storage is per origin).
* **Parked and rebound logins.** A parked login (`_unbound-<id>`) is never served. `users rebind` (§13.3) moves
  a login, and with it the host, to another user: it prints how many sites the old holder has and refuses
  without `--yes` when there are any, or when it cannot count them (damaged storage). `users retire` unpublishes
  every site of the retired user after the retire succeeded.

**Who may publish.** A user may publish, and their sites are served, only while all of these hold:

* the ACL allows them (§13.3; a `users revoke` stands → not served, kept);
* their login can publish (above);
* `publishing.access` is `everyone` and their ACL entry does not say `publish: false`, **or** it is `acl`
  (the default) and their entry says `publish: true`. `publish` is a new optional key of both ACL entry kinds
  (§13.3; a boolean; `parseAcl` refuses anything else; `AclDecision.publish` is the key as written);
* no admin **block** stands (see "Access and takedown").

Pure, in `src/cloud/publishAccess.ts`: `mayPublish(config, decision, blocked)` is the ACL, access and block
conditions (serving checks the login on the host's label itself); `publishProblem(config, login, decision, blocked)`
names the first condition that fails, in the order above, as `CloudPublishInfo.problem` (publishing off counts as
`not-allowed`, but then there is no `me.publish` to show it in).

The texts (`CloudPublishInfo.problem`, the disabled button's tooltip, the dashboard card; the two fixed ones are
`PUBLISH_PROBLEM_TEXT` in `src/shared/cloudApi.ts`):

* `login`: the login sentence above;
* `not-allowed`: "Publishing isn't turned on for your account — ask the administrator.";
* `blocked`: "The administrator turned publishing off for your account. Your published sites are offline."

Sites of a user who may not publish are kept, not served (404), and come back when the condition clears.

**Configuration** (`cloud.yaml`; `CloudConfig.publish?: PublishConfig | null`, null when off):

| key | default | rule |
|---|---|---|
| `publish_domain` | unset (off) | a registrable domain: lower-cased, trailing dot dropped, **exactly two labels** each matching `LABEL_RE`, not an IP literal — a last label of digits or `0x…` counts as one (`hlgpub.localhost` in development) |
| `publishing.access` | `acl` | `acl` (only ACL entries with `publish: true`) or `everyone` (every allowed user, except entries with `publish: false`) |
| `publishing.max_sites` | 10 | published projects per user, 1…100 (orphans count) |
| `publishing.max_site_mb` | 100 | MiB per snapshot, 1…1024 |
| `publishing.max_site_files` | 5000 | files per snapshot, 1…20 000 |

* `publishing:` is an optional top-level mapping, apart from `limits:` because nothing in it is a per-user
  limit the ACL overrides. While `publish_domain` is unset it is still checked (a typo is refused) and otherwise
  ignored. The shipped
  `cloud.yaml` (§13.9) carries the `publish_domain` line and ornio's `publishing: { access: everyone }`, with a
  comment naming the host owner's decision and the Public Suffix List caveat; the default stays `acl` for every
  other installation.
* **Startup errors** (exit 1 with the reason; `cloudConfigProblem` repeats them for configs built in code, which
  may use limits below cloud.yaml's minimums — tests do — but never above its maximums):
  * `publish_domain` equals, contains or is contained in the public host or the preview domain
    (`x === y || x.endsWith('.' + y)` either way);
  * `publish_domain` is on the same site as the public host or as the preview domain (`siteOf`, `config.ts`).
    There is no escape hatch, unlike `preview_same_site`;
  * `publish_domain` is not its own site (`siteOf(d) !== d`, i.e. not exactly two labels). A domain under one
    of the operator's other domains would let sites toss cookies to that parent. Domains under a two-part public
    suffix (`example.co.uk`) are not supported in this version.
* **Upgrades and rollbacks.** A gateway older than this feature refuses `publish_domain` and `publishing` as
  unknown keys, and its ACL parser refuses an entry's `publish` key (`acl.yaml`; its gateway then denies every
  login). So a release comes before the config edit, and a rollback goes after removing every key the target
  release does not know, in both files (see "Deployment").
* **Turning it off.** Removing `publish_domain` stops serving (421) but keeps `data_dir/sites/`; setting it again
  serves the same sites.

**`HostedInfo.publishUrl`** (`src/shared/types.ts`, optional). The project's would-be public address,
`https://<login>.<publish_domain>/<slug>/` (always the slug path, also for the default), set by
`hostedInfoFor` when the user may publish (above; the site store's block included, `publishBlocked`) at the time
the project server starts. The App node's link
previews use it when neither its `url` input nor its action names an address (§3.4). `asStartOptions` keeps it when it is an `http(s)` URL
of at most 2048 characters (else the start options are refused), and the project server passes it on in
`ProjectInfo.hosted`. A running project server keeps the value it started with until it restarts. The UI never
uses it to decide whether publishing exists (that comes from `GET /_/api/me`).

**What is published.** One **succeeded** build of the project:

* the compile id the user picked (the project page always sends the id it shows), or `latest` (the dashboard's
  **Republish latest build**): the succeeded compile that finished last, as `/preview/latest/` means it (§5.6);
* the build folder `agents/compiles/build/<id>/`, which must hold `index.html` at its root;
* **whatever that folder holds when it is copied.** The agent can change a finished build at any moment, and a
  build changed during the copy can give a mixed snapshot or end `changed`.
* **Left out:** files and folders whose name starts with `.` (as the preview's `dotfiles: 'ignore'`). They are
  counted as `skipped` and shown ("3 hidden files were left out"). No dot segment is ever served on a site host,
  `/.well-known/` included: that is an invariant, so a user can never prove control of a host (ACME HTTP-01 and
  other ownership checks).
* **Refused:** symbolic links, hard links, FIFOs, sockets and devices, invalid names (see the walk).
* **What the supervisor can read.** The supervisor runs as the workspace user, and Node has no `openat`: a
  folder swapped for a link *during* the walk can make it read another file the workspace user can read. The
  walk defeats links that are there before the publish (a link a repository or a build tool planted), not a
  process racing it, which could send the file anywhere itself.

**The snapshot copy**

1. **Gateway checks** (synchronous): the request, who may publish, the rate bucket, the slots, the disk gate
   (see "Concurrency", "Disk" and "API"). The gateway audits the start and answers 202 with an operation.
2. **The workspace.** The gateway waits for the user's workspace (`workspaces.ready(user)`, at most 3 min;
   progress "Starting your workspace…"). A publish is the user's own action, so it starts a stopped or sleeping
   workspace. It needs **no project server**: it never starts one and never stops another project to make
   room. A workspace start refusal ends the operation with its own code (`capacity`, `full`, `maintenance`, …).
   The publish notes user activity (§13.4 idle).
3. **The archive request.** `POST /control/projects/<slug>/site-archive {compile: "<id>" | "latest", maxFiles,
   maxBytes}` to the supervisor (workspace key as always; `maxFiles` ≤ 20 000 and `maxBytes` ≤ 1 GiB, else 400).
   The answer's headers must come within 60 s (the walk runs first).
   * `200` with exactly `Content-Type: application/x-halugraph-site` (`SITE_ARCHIVE_CONTENT_TYPE`,
     `src/cloud/workspace/protocol.ts`): the archive.
   * A refusal is JSON (≤ 64 KiB) `{code, rule?, path?, count?, bytes?, limit?, error?}`. The gateway checks
     each field's type and range, writes every sentence itself from `code`, `rule` and the numbers, and shows a
     path only escaped (see "Refusals"). `error` (free text) goes to the journal only.
   * A 404 or 405 **without** a `code` means a supervisor older than this route. The publish ends `outdated`.
     The supervisor's 404 `not-found` (no such project folder) ends it `failed`: "the project <slug> was not
     found in your workspace".
4. **The supervisor resolves the build** (`src/cloud/workspace/siteArchive.ts`; it writes nothing into the
   home) from the compile records on disk, read-only, so the project server need not run:
   * an id: it must pass `isCompileId`, and `agents/compiles/<id>/compile.json` (≤ 1 MiB, the record shape of
     `compiles.ts`) must say `succeeded`. Else 404 `no-such-build`.
   * `latest`: of the records that say `succeeded` (at most 10 000 folders read, ≤ 1 MiB each), the one with the
     newest `finishedAt`, ties by id: the rule `CompileManager.latestBuild()` falls back to (pure
     `newestSucceeded`, `src/shared/compileIds.ts`). None → 409 `nothing-built`.
   * Both: the build folder is reached from the project root without a link (`isLinkFreeFolder`) and
     `index.html` is a regular file in it. Else 404 `no-such-build`.
5. **Pass 1: the walk.** Iterative, with `opendir`. Names are read as bytes and sorted by byte value per folder.
   * Names starting with `.` are skipped and not entered.
   * Folders: entered (depth ≤ 32).
   * Regular files with one link: included.
   * Refused with 422 `refused-content` and a `rule`, naming the path: `symlink`, `hard-link`, `special` (FIFO,
     socket, device), `not-utf8`, the rule `sitePathProblem` names for a name the path rule refuses (`control`,
     `format`, `segment-too-long`, `too-long`, …), `depth` (a folder 32 levels deep), and the collisions the
     receiver would refuse (`duplicate`, `case`, `file-folder`). The supervisor sends the path already escaped
     (`escapeSitePath`, at most 200 characters): a name that is not UTF-8 travels as `\xNN`.
   * More than `maxFiles` files, `maxBytes` bytes or 2 MiB of path bytes → 413 `too-large` with
     `rule: files | bytes | path-bytes`, `count` / `bytes` and `limit`.
   * More than `2 × maxFiles` entries visited in all (folders and skipped names count) → 413 `too-large`,
     `rule: entries`.

   All of this is decided before the first byte of the archive is sent.
6. **Pass 2: the stream.** For each walked file the supervisor opens it `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`,
   checks with `fstat` that it is a regular file with the walked device, inode and size, sends exactly that many
   bytes, and checks `fstat` again.
   * A file that differs before its frame or after its body → the abort frame `changed`, then the end of the
     response.
   * A file that shrinks while it is read → the response is destroyed (a truncated archive).
   * It honours backpressure and stops when the gateway goes away (as `bundle`, `supervisor.ts`).

**Wire format** (the gateway accepts nothing else):

```
header  one JSON line, at most 4096 bytes with its "\n":
        {"v":1,"compile":"<compile id>","files":<N>,"bytes":<B>,"pathBytes":<P>,"skipped":<S>}
file    u16 BE path length (1…1024) · the path (UTF-8) · u32 BE size · exactly size bytes     — N times
end     u16 BE 0, then the end of the response
abort   u16 BE 0xFFFF · u8 reason (1 = changed), then the end of the response          — instead of a file
```

The format can express no link, mode, owner, time or content type: a workspace cannot send any of those.

**The gateway's receiver** (`src/cloud/gateway/siteReceive.ts`). It treats the stream as hostile. A violation of
the format or of a rule ends the publish `refused-content` (audit `cloud-site-refused: <rule>`); an early end
without a violation ends it `interrupted`; the abort frame ends it `changed`. The rules (`SITE_REFUSAL_RULES`,
`src/shared/sitePaths.ts`): `header`, `declared` (counts or sizes other than declared), `path-length`, `trailing`
(bytes after the end), `abort` (an unknown abort reason), `not-utf8`, the path rules, the collisions (`duplicate`,
`case`, `file-folder`) and `no-index`.

* **Header.** A JSON object with exactly the keys `v`, `compile`, `files`, `bytes`, `pathBytes` and `skipped`:
  * `v` is 1;
  * `compile` is a compile id, and equals the requested one when an id was given;
  * `files` is an integer in 1…`max_site_files`;
  * `bytes` is an integer in 0…`max_site_mb` MiB;
  * `pathBytes` is an integer in 1…2 MiB (`MAX_SITE_PATH_TOTAL_BYTES`);
  * `skipped` is an integer in 0…10⁶ (display only).
* **Paths.** Each path is decoded with a fatal UTF-8 decoder and must pass `sitePathProblem`
  (`src/shared/sitePaths.ts`, the rule the supervisor applies too):
  * 1…1024 bytes; 1…32 segments of 1…255 bytes, `/`-separated; no empty segment (no leading, trailing or double
    `/`);
  * no segment that is `.` or `..` or starts with `.`; no `\`;
  * no C0, DEL or C1 control character;
  * no format character (Unicode category Cf: the bidi controls U+202A–U+202E, U+2066–U+2069 and U+061C, the
    zero-width U+200B–U+200F, U+2060, U+FEFF, the soft hyphen U+00AD, …) and no line or paragraph separator
    (U+2028, U+2029);
  * no lone surrogate (`not-utf8`; a fatally decoded path never has one).
* **Collisions** refuse the whole publish and name both paths:
  * the same path twice;
  * two paths with equal `siteLooseKey` (`normalize('NFC')` then `toLowerCase()`, the rule of
    `looseAssetKey`): "a/B.png and a/b.png differ only in letter case (or Unicode form)";
  * a file whose path (loosely) is a folder of another path: "docs is both a file and a folder".
* **Counts.** `index.html` must be one of the files. The files, bytes and path bytes received must equal the
  declared ones exactly.
* **Bytes are counted on the stream**, never taken from the declarations: each `size` must fit in what the
  header declared and is not used yet.
* **The end.** After the end marker (or the abort frame) the response must end. Any further byte, a `u16` in
  1025…65534, or a missing end marker is a violation; a stream that ends or is reset between frames or inside a
  body is `interrupted` (a truncated archive never looks complete either way).
* **The private preview address.** The receiver scans every file body for `.<preview_domain>` (ASCII, lower
  case, with an overlap across chunks) and compares the 16 bytes before each hit with the user's current
  preview ids. A hit ends the publish `preview-link`: "<path> contains your private preview address
  <id>.<preview_domain> — publishing it would make that address public. Rotate the preview link, or remove the
  address from the build." The preview itself still opens only for its owner (§13.7), but its id is a secret: a
  page that knows it can test whether its visitor owns that preview (§13.7 Known limits). The dialog offers
  **Rotate preview link** (§13.7, the existing route). This guards against accidents, not against a build that
  hides the address (encoded, compressed, upper case).
* **Memory.** Only the header (≤ 4 KiB), one path (≤ 1 KiB) and the collision set (≤ 2 MiB of path bytes plus
  its keys) are buffered. File bodies stream to disk with backpressure.
* **Time.** The answer's headers within 60 s (the walk runs first). The header line within 60 s and the whole
  archive within `60 s + declared bytes ÷ 1 MiB/s` (at most 20 min), both counted from the archive request (time
  spent before the header line buys no more time for the rest), and no 15 s without a byte while the receiver
  waits for the workspace (time the store spends writing does not count). Either → `timeout`. The operation's abort signal
  destroys the request, which stops the supervisor.
* **The answer itself.** Another content type, or a 200 that is not the archive, is an invalid answer: the publish
  ends `failed` (the detail goes to the journal).
* **The disk.** A full disk while the files are written or at the switch ends the publish `sites-full`; a store that
  became damaged meanwhile ends it `sites-unavailable`; a file the store itself refuses is shown as that refusal.
* **Files on disk.** The receiver writes each file as `f/<n>` (`n` = 0…N−1 in arrival order) in a staging
  folder the gateway created: opened `O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW`, mode 0600; SHA-256 computed while
  writing; `fdatasync`ed. The content type is derived later from the extension; the workspace sends none.

**Refusals.** Every sentence about a refused build is written by the gateway (`siteRefusalText(refusal)` over a
structured `SiteRefusal {code, rule, path?, other?, count?, bytes?, limit?}`, `src/shared/sitePaths.ts`), for the
dialog, the toast, the dashboard and the audit line; an unknown rule gets its code's general sentence. A refusal
from a workspace is checked field by field first (`asSiteRefusal`: a known code and rule, texts ≤ 4096 characters,
whole numbers). A path in a sentence is escaped (`escapeSitePath`): control, format, separator, surrogate,
private-use and unassigned characters as `\u{…}`, invalid UTF-8 as `\xNN`, cut to 200 characters with `…`; a name
that is not UTF-8 travels escaped, and escaping is idempotent. Examples: "assets/logo.svg is a symbolic link — publishing copies only
regular files"; "the build has 6203 files (the most is 5000)"; "the build is 131 MB (the most is 100 MB)".

**Storage** (`data_dir/sites/`, made by the gateway at start when publishing is on: halugraph, 0700; owned by
`src/cloud/gateway/sites.ts`):

| path | what |
|---|---|
| `index.json` (0600; written empty at start when it is missing and `v/` holds no snapshot, so that a missing one is always a lost one and a crash in the first publish's switch leaves an unnamed leftover, not damaged storage) | `{schema:1, users: {<id>: {login, default?, epoch, previousLogin?, previousLoginAt?, sites: {<project id>: {version, compile, slug, publishedAt, bytes, files, skipped, sha256, orphaned?}}}}, retired: [{version, since, bytes}], quarantined: [{version, userId, projectId, slug, by, at, reason, until, compile, publishedAt, bytes, files}]}`. `login` is the login last seen (for `site-host-changed`; the one before a change is `previousLogin`, shown on the admin page for 30 days); `slug` is the slug at the last publish (shown for orphans); `orphaned: true` once the sweep reported the site's project gone |
| `blocks.json` (0600) | `{schema:1, users: {<id>: {by, at, reason}}}`: admin blocks (kept apart from `index.json`, so rebuilding the index never lifts one) |
| `.lock` | `withFileLock`, shared with the host CLI; both files are written atomically under it |
| `.staging/<random>/` | a publish in progress: `f/<n>`, then `manifest.json` (same file system, so the final `rename(2)` works; `/tmp` is private to the unit and another mount) |
| `v/<version>/manifest.json`, `v/<version>/f/<n>` | one snapshot. `<version>` is 24 random hex. The manifest is `{schema:1, userId, projectId, slug, compile, publishedAt, skipped, files: [[path, size, sha256 first 32 hex], …]}` in code-point order of `path`; `n` is the position in the publish's arrival order, kept as a fourth element |
| `v/<version>/quarantine.json` | `{by, at, reason, until}`: taken down by an admin or the CLI (`by` is the admin's login, or `halugraph-cloud (host)`), kept as evidence (never served, never re-indexed; the sweep never deletes a `v/*` that holds one, whatever the index says) |
| `v/<version>/retired.json` | `{at}`: the store retired this version (replaced by a republish, unpublished by its owner, trashed, of a retired user); `sites rebuild-index` never makes it live again |

* **Marks and checked writes.** `quarantine.json` and `retired.json` are written under the lock before the index
  (best effort: a failed write is logged; the index still names the version), and removed again when the index
  write fails (the version is still live then). Every new `index.json` and `blocks.json` must pass the store's own
  read check before it is written, so a bug fails its one write instead of leaving a file every later read calls
  damaged.

* **The switch** makes a staged publish live. In order:
  1. fsync the staging folder's `f/`; check the manifest with `siteManifestProblem`; write `manifest.json`;
     fsync the staging folder.
  2. Audit the result line `publish … ok` with the version and the manifest's SHA-256 (`auditOrRefuse`: a failed
     write discards the staging folder and ends the publish `audit-failed`; nothing changed).
  3. Under the in-process per-user mutex and `withFileLock(sites/.lock)`: re-read `index.json` and
     `blocks.json`; check the user's `epoch` (unchanged since the start), `max_sites`, no block, and that the
     project still exists with the slug that was archived (the profile, read fresh); `rename` the staging folder
     to `v/<version>` and fsync `v/`; point the project at the new version (and set `default` with
     `makeDefault`), add the old version to `retired`, write `index.json` atomically and fsync `sites/`.
  4. Any failure in step 3 deletes `v/<version>` (no index names it) and writes a second line
     `publish … failed, <code> after the ok line` (`auditLater`).

  A visitor sees the old snapshot or the new one, never a mix: a request resolves its version once.
* **Cleanup** (the store's sweep, every 60 s, and once in the background after the gateway listens; it never
  delays `/_/health` or serving):
  * a retired version is deleted 5 min after it was retired (a request that looked it up just before the switch
    can still open its files; open descriptors keep working after the delete on Linux);
  * a quarantined version is deleted at its `until` (30 days; `sites unpublish --purge` sets it to now);
  * a `v/*` that no site, `retired` or `quarantined` names and no publish in progress owns, and that is older
    than 1 h, is deleted (crash leftovers); so is a `.staging/*` older than 1 h that no publish in progress owns;
  * re-attaching orphans, auditing orphans and host changes (see "Routing" and "Logins");
  * a publish that fails or is cancelled deletes its own staging folder at once;
  * when the sweep cannot write `index.json` (a full disk), it still deletes the expired versions and the
    leftovers it chose — nothing serves them, and the space is needed then — and their index entries go at a later
    sweep (it reports the failure; orphans and host changes wait for a sweep that can record them).
* **Damaged storage** (`cloud-sites-damaged`; journal, doctor, the admin page):
  * `index.json` or `blocks.json` exists but cannot be read or fails its schema; or
  * `index.json` is missing while `v/` holds a snapshot (a lost index is not an empty one).

  Then no site is served (503 with `Retry-After: 60`), publishing answers 503 `sites-unavailable`, and
  **nothing under `sites/` is deleted** until it is repaired: restore `index.json`, or
  `halugraph-cloud sites rebuild-index` (see "Access and takedown"). A missing `index.json` with no snapshot is
  an empty index (the gateway writes it at start). A damage message names the file and the rule it breaks, never its content; a symbolic link or a
  FIFO in place of either file is never followed or waited on.
* **Freshness.** The gateway keeps both files in memory and re-reads one when its `(ino, size, mtime, ctime)`
  changed, checked at most once a second, so a host-CLI change is seen within 1 s. The profiles behind the login
  index follow the same rule (a change from outside within 1 s), and the gateway's own profile writes — a dashboard
  rename, a trash, a reconcile — show in it at once. Epochs are
  `max(previous + 1, clock ms)`, so they only grow, across a rebuilt index too.
* **Manifest cache.** Loaded manifests are kept compact (a map path (NFC) → index; sizes in a `Float64Array`;
  ETags as one string), in an LRU of 64 MiB counted as path bytes + 100 per file; one load at a time per
  version. A manifest that fails its schema, or a file whose `fstat` size differs from it, answers 503 and is
  logged as damaged storage.

**Concurrency**

* **Slots.** One publish per user at a time, and at most 3 in all (`MAX_CONCURRENT_PUBLISHES`). Otherwise 409
  `busy`: "a publish of yours is running" or "halugraph is busy publishing other sites — try again in a minute".
  Pushes and pulls use other slots.
* **Rate.** The per-user bucket `publish` (3 at once, then one per 6 min) is taken when a publish starts. After
  a publish that ended `timeout` or `refused-content`, or that held its slot 1 min or more past the archive
  request and then failed any other way the workspace can cause (`interrupted`, `changed`, a stopped workspace, a
  terminal rename …; `PUBLISH_LONG_HOLD_MS`), that user's next publish waits 5 min (409 `busy` "your last publish
  failed — try again in N minutes"). A cancel by an unpublish, a trash or a block in the gateway never starts it.
* **Unpublish always wins.** Every unpublish of a user raises that user's `epoch`: their own, an admin's, a
  trash, a block, `users retire`, `sites unpublish`. A publish records the epoch when it starts. If the epoch
  moved by its switch, the publish ends `cancelled` and leaves nothing. A publish already running never brings
  back a site that was just taken down; an unrelated unpublish of the same user also cancels it (publish again).
  The gateway also aborts the copy at once when the unpublish happens in the gateway.
* **Renames and trash wait.** While a project is publishing, renaming it or moving it to the trash answers 409
  `busy` ("a publish of this project is running — wait for it to finish"). The switch also checks the project
  and its slug (step 3), which covers a rename from a terminal.
* **Stops.** If the workspace stops during the copy (idle, user, admin, ACL, restart), the publish ends
  `cancelled` ("your workspace was stopped") through `operationScopeOf`, as Push does. The live site is not
  affected. A project renamed or removed meanwhile (from a terminal, so the switch's check sees it) ends it
  `cancelled` too: "the publish was cancelled: the project was renamed or moved meanwhile — publish again".
* **Restarts.** A gateway restart forgets the operation (operations are in memory, §13.8). The page then gets 404
  for it and says "halugraph restarted during the publish — publish again". The staging folder goes in the next
  sweep.

**API** (`src/shared/cloudApi.ts`; under `/_/api/` on the public host). The routes inherit every request check of
§13.3: a session, the exact `Origin` on mutating methods, JSON bodies, `Sec-Fetch-Site: same-origin` when
present, the `api` rate bucket. **Owner-only by construction**: a slug is looked up in the caller's profile, and
a project id only in `index.users[<caller id>].sites` (orphans included), never across users. The hosted project
page calls these routes from the page's own origin.

| route | does |
|---|---|
| `POST /_/api/projects/<slug>/publish {compile, makeDefault?}` | `compile`: a compile id or `"latest"` → 202 `CloudOperationResponse`, kind `publish`; when done, `operation.site` and `operation.project`. Republishing replaces the snapshot |
| `POST /_/api/sites/<id>/unpublish {}` | `<id>` = a project id (12 hex) among the caller's sites → 200 `CloudSitesResponse`. Gone at once; the default is cleared if it was this one |
| `POST /_/api/sites/default {projectId}` | `projectId`: one of the caller's served sites, or `null` → 200 `CloudSitesResponse` |
| `GET /_/api/admin/sites` | admins (`auth: 'admin'`) → `AdminSitesResponse`: every site and every quarantined snapshot with owner, URL, size, state; the blocks; `totalBytes`; `diskFreeBytes` and `diskFreeInodes` of `data_dir`; the store's state |
| `POST /_/api/admin/users/<id>/sites/<project>/unpublish {reason?}` | admins → 200 `AdminSitesResponse`; the snapshot is quarantined for 30 days |
| `POST /_/api/admin/users/<id>/publishing {blocked, reason?}` | admins → 200 `AdminSitesResponse`; `blocked: true` blocks the user (their sites go offline, publishing refused), `false` lifts the block |

`GET /_/api/me` carries `publish?: CloudPublishInfo` (absent when publishing is off):

* `domain`; `siteUrl?` (the user's host; absent when the login cannot publish);
* `problem?: {code: 'login' | 'not-allowed' | 'blocked', text}`;
* `maxSites`, `maxSiteBytes`, `maxSiteFiles`, `usedBytes`;
* `defaultProjectId?`, `defaultTopNames?` (≤ 200 names);
* `sites` (every site, orphans included).

Each `CloudProject` has `site?: CloudSite`: `projectId`, `slug`, `url?`, `compile`, `publishedAt`, `bytes`,
`files`, `skipped?`, `isDefault`, `shadowed?`, `notServed?: 'project-gone' | 'login' | 'not-allowed' |
'blocked'`.

Synchronous refusals (`ApiError {error, hint?, code}`):

| status, `code` | when |
|---|---|
| 404 | publishing is off; no such project (another user's slug included) |
| 404 `not-published` | unpublish or default for a project id without a site of the caller; a default for a site that is not served |
| 400 `bad-request` | unknown body key; `compile` neither a compile id nor `"latest"`; `makeDefault` not a boolean; `projectId` not 12 hex or `null`; `reason` not text ≤ 200 |
| 403 `publish-not-allowed` | `problem.code` `not-allowed`; the hint is its text |
| 403 `publish-blocked` | `problem.code` `blocked`; the hint is its text |
| 409 `login-not-publishable` | the login rule; the hint is the login sentence |
| 409 `too-many-sites` | a project not yet published, with `max_sites` reached: "you have published N projects (the most is M) — unpublish one first" |
| 409 `busy` | see "Concurrency" (slots, cooldown, a rename or trash during a publish) |
| 429 `cloud-rate-limited` | the `publish` bucket, with `Retry-After` |
| 507 `sites-full` | the disk gate (see "Disk"): "halugraph's disk for published sites is full — try again later" |
| 503 `sites-unavailable` | damaged storage (or publishing is on but the gateway has no site store) |
| 503 `audit-failed` | the start line, the default line or a block line could not be written (§13.10) |

The operation (`CloudOperation`, kind `publish`, polled at `GET /_/api/operations/<id>`, kept 1 h):

* `progress`: "Starting your workspace…", "Finding the build…", "Copying files: 120 of 840 (12 of 45 MB)…"
  (at most every 500 ms), "Switching to the new version…".
* Failure codes (the message is the gateway's; `hint` in parentheses):

| `code` | message (hint) |
|---|---|
| `nothing-built` | there is no successful build to publish (Compile first.) |
| `no-such-build` | build <id> is not a successful build of this project (with `latest`: the latest build could not be found — compile again) |
| `too-large` | the refusal text (Leave large media out of the build, or ask the administrator for a higher limit.) |
| `refused-content` | the refusal text, naming the path |
| `preview-link` | the preview-address sentence above |
| `changed` | the build changed while it was copied — publish again |
| `interrupted` | the copy was cut off — publish again |
| `outdated` | your workspace runs an older halugraph (Restart the workspace to publish.) |
| `cancelled` | the publish was cancelled: the site was unpublished, or your workspace was stopped (a project renamed or moved meanwhile: its own sentence, see "Concurrency") |
| `timeout` | the copy was too slow and was stopped |
| `audit-failed` | the publish could not be recorded, so nothing was published |
| `sites-full`, `sites-unavailable` | the disk filled, or the store became damaged, during the copy or the switch |
| the workspace start's own codes | as when opening the project (§13.4, §13.5) |
| `failed` | anything else (an invalid answer of the workspace, its 404 `not-found`); the detail goes to the journal only |

**Serving** (`src/cloud/gateway/siteHost.ts`; a host kind `site` beside `public`, `www` and `preview`; the apex and
`www.` of the publish domain are kind `publish-apex`). Site hosts never read a cookie, never set one, have no
API, no login and no WebSocket (an upgrade is refused with 404). Steps, in order:

1. Rate: the bucket `site` (1200 requests a minute per IP, keyed like `preview`, an IPv6 client by its /64, and
   also per network like `login`: ×4 per IPv6 /56, ×10 per /48 and per IPv4 /24, `SITE_PREFIX_RULES`; a refused
   request takes from no level) → 429 with `Retry-After`. At most 16 site answers stream at once to one client (an
   IPv4 address or an IPv6 /64; `MAX_SITE_RESPONSES_PER_CLIENT`) and 32 to one network (each IPv4 /24, IPv6 /56 and
   /48; `MAX_SITE_RESPONSES_PER_NETWORK`), else 429 with `Retry-After: 5`; at most 128 in all
   (`MAX_SITE_RESPONSES`), else 503 with `Retry-After: 5`. A streamed body that makes no progress for 30 s
   (`SITE_SEND_IDLE_MS`: no chunk read from the file, no drain of the answer — the client stopped reading) is cut
   off, so no client holds answer slots for long.
2. `GET` and `HEAD` only; else 405 with `Allow: GET, HEAD` (`OPTIONS` too).
3. A request with `Service-Worker: script` → 403. There are no service workers on site hosts, so an
   unpublish or a takedown cannot be outlived by a worker in visitors' browsers.
4. The path:
   * The query is ignored for the lookup.
   * The raw target must start with `/`, hold only bytes 0x21–0x7E (else 400, as `proxyPathProblem`), and have
     ≤ 4096 characters and ≤ 64 segments.
   * Each segment is percent-decoded with a fatal UTF-8 decoder and taken in NFC.
   * A segment that holds `/`, `\`, NUL or another control character after decoding, a segment that is `.` or
     `..` or starts with `.` (also `%2e…`), or an empty segment other than the last → 400 (browsers never send
     these, and no dot segment is ever served).
5. The owner, all in memory (the reserved label `doctor` is the doctor's probe host instead, see "Headers"):
   * `publishHostOf` gives a label; the label must pass `publishLoginProblem`;
   * the user from the **login index** (`users.loginIndex()`: login → profile, rebuilt from the profiles at
     most once a second when their stat keys changed; this gateway's own profile writes show at once; never a
     scan per request);
   * `mayPublish` with the in-memory ACL decision, and no block.

   Any failure → the gateway's 404 page, the same bytes for every case: it never tells whether a login exists
   or has published. A login a damaged profile may hold (§13.3), an ACL that has never loaded valid, or damaged
   site storage → 503 with `Retry-After: 60`.
6. Route (above), then look up in the manifest:
   * a path ending in `/` (or empty) → its `index.html`;
   * a file → the file;
   * a folder that holds `index.html`, without the slash → 301 to the request path + `/` (the query is kept;
     `Location` is path-absolute);
   * anything else (a folder without `index.html` included) → a **miss**.
7. **Miss.** The routed project's own `/404.html` (root only) with status 404, its headers as below but without
   `ETag` and `Accept-Ranges`. Without one, the gateway's 404 page. No routed project → the gateway's 404 page.
8. **Bytes.** Before a body is sent, its length in MiB is taken from the per-IP bucket `site-bytes` (512 MiB,
   refilled at 2 MiB/s, per network like `site`: `SITE_BYTES_PREFIX_RULES`; `take` with a `cost`) → 429 with `Retry-After` when the bucket holds less than the body (or,
   for a body over 512 MiB, is not full). The bucket may then go below zero, a debt the refill pays back first.

**Headers** (the gateway makes every header itself; nothing comes from the workspace):

| header | value |
|---|---|
| `Content-Type` | `mime-types`' `contentType(extension)`, the lookup the preview's `express.static` uses (a test compares them over an extension list), so a build gets the same types published as in the preview. Text types carry `; charset=utf-8`. Unknown → `application/octet-stream` |
| `ETag` | `"<first 32 hex of the SHA-256>"`, strong and content-addressed: an unchanged file keeps its ETag across republishes |
| `Cache-Control` | `no-cache` for files and the user index: browsers revalidate every use (a 304 is cheap), and Cloudflare stores nothing (the zone's Cache Rule bypasses as well). A republish or a takedown shows at the next request. Gateway pages, redirects and errors: `no-store` |
| `Accept-Ranges` | `bytes` (files) |
| `X-Content-Type-Options` | `nosniff` (everything) |
| `Cross-Origin-Resource-Policy` | `same-origin` (everything) |
| `Referrer-Policy` | `strict-origin-when-cross-origin` (a public page has no capability URL to protect) |
| `Clear-Site-Data` | `"cookies"` on `200` answers whose type is `text/html` (files and the user index) |
| `Strict-Transport-Security` | over https: `max-age=31536000` on site hosts; `max-age=31536000; includeSubDomains` on the apex and `www.` |
| `Content-Security-Policy` | only on the gateway's own pages. The site's content decides its own (a `<meta>` CSP works, without `frame-ancestors`) |

No `Set-Cookie`, CORS header, `X-Robots-Tag` (a published site is public and may be indexed; a `robots.txt` at the
default's root is the host's), `X-Frame-Options` or `Service-Worker-Allowed` is ever sent on a site file.

* **Conditional requests.** `If-None-Match` (a list or `*`, weak comparison) that matches → 304 with `ETag` and
  `Cache-Control`. `If-Match` that does not strongly match (and is not `*`) → 412. `If-Modified-Since` is ignored:
  there is no `Last-Modified`, because times would change on every republish.
* **Range** (GET of a file, not of a 404 page; HEAD ignores it): one range `bytes=a-b`, `bytes=a-` or
  `bytes=-n` → 206 with `Content-Range: bytes a-b/size`; several ranges or a malformed header → the whole file
  (200); an unsatisfiable range (also any range of an empty file) → 416 with `Content-Range: bytes */size`;
  `If-Range` with the strong ETag → the range, anything else → 200.
* **Files are opened** `O_RDONLY|O_NOFOLLOW`. The `fstat` size must equal the manifest's. The body is the open
  descriptor, so a switch or a delete during a download never mixes versions.
* **The gateway's pages on site hosts** (`sitePageHeaders`, `csp.ts`): `PLAIN_PAGE_CSP`, nosniff, CORP
  `same-origin`, `X-Frame-Options: DENY`, `Cache-Control: no-store` (the user index: `no-cache`),
  `Referrer-Policy: strict-origin-when-cross-origin`, and the site host's HSTS — never built on `plainPageHeaders`,
  whose HSTS, referrer policy and `X-Robots-Tag: noindex, nofollow` are the public host's (§13.14: a published-site
  host never sends that header; the error pages keep the `noindex` meta of every plain page, the user index has
  none). Plain, with no link into halugraph.com except a small
  "Published with halugraph" footer link to `public_url`:
  * the 404 page: "Not found — there is nothing at this address.";
  * the user index: "<login>'s published projects" and the links;
  * 400, 405, 429 and 503.
* **The doctor's probe.** On the reserved host `doctor.<publish_domain>` the gateway serves exactly
  `/hlg-cache-probe.js` (a fixed one-line comment, `text/javascript; charset=utf-8`, a fixed strong ETag,
  `Cache-Control: no-cache`); every other path there is the 404 page.
* **Apex and `www.`.** 302 `Location: <public_url>/`, `Cache-Control: no-store`, HSTS as above.

**Disk.** Published sites live on the gateway's disk (`data_dir/sites/`), not in the user's image:

* They do not count toward `quota_gb` or `store.budget_gb`. A user keeps at most `max_sites` live snapshots of
  at most `max_site_mb` each (1000 MiB at the defaults); the `publish` bucket bounds the retired versions a user
  can pile up to about three snapshots.
* **The disk gate** (`statfs(data_dir)`, before the copy): the free space must stay at least
  `store.host_min_free_gb` after a largest-allowed snapshot, the publishes in progress (their maximum), the
  retired versions not yet deleted and the staging leftovers (`totals().pendingBytes`; the bytes of a publish in
  progress may be counted twice, which errs on the safe side); and the free inodes at least
  `2 × max_site_files + 10 000`. Else — or when `statfs` fails — 507 `sites-full`, audit reason `cloud-sites-full`.
* **Shown:** the dashboard: "Published: N of M sites, X MB"; the admin page and `doctor --json`: the total, the
  quarantined bytes, and `data_dir`'s free space and inodes.
* **Backups.** `sites/` is not in a backup (§13.9 Backups). To copy it consistently, stop the gateway (or copy
  `index.json` and `blocks.json` first and `v/` within 5 min). A restore also needs `users/` (sites are keyed by
  user and project ids).

**Access and takedown**

* **ACL.** A user the ACL denies (not listed, or a `users revoke` stands): their sites answer 404 at once
  (serving checks the decision in memory). `publish: false` on their entry (or no `publish: true` with
  `access: acl`) takes their sites offline and refuses publishing. The sites are kept; lifting the condition
  brings them back.
* **Blocks** (abuse handling that lasts). An admin blocks a user from the admin page (**Block publishing**,
  with a reason) or the host CLI (`sites block <login> --reason …`). While the block stands their sites are
  offline (kept) and publishing answers 403 `publish-blocked`; the owner sees the `blocked` text. A block raises
  the user's epoch (a running publish is cancelled). **Unblock** lifts it. Audited `site-blocked` /
  `site-unblocked`.
* **Admin unpublish.** Admins list and unpublish any site (admin page **Published sites**). The snapshot is
  **quarantined** for 30 days as evidence (`v/<version>/quarantine.json`, never served), then deleted. Published
  URLs are public, so the admin page shows them as links (new tab, `rel="noopener noreferrer"`); it still never
  links into a user's dashboard or project. The owner sees the site gone; only the audit log says who took it
  down.
* **Retired users.** `users retire <login>` (§13.1, refused while the user may still sign in) also unpublishes
  every site of that user (reason `retired`; deleted after 5 min).
* **Trash.** Moving a project to the trash unpublishes its site (reason `trash`) and raises the epoch. The trash
  dialog says so.
* **Host CLI** (`halugraph-cloud sites …`; started as root, it reads the ACL, then drops to the data folder's
  owner, like `users`; every change goes through `sites/.lock`, and the gateway sees it within 1 s):
  * `sites list [--json]`;
  * `sites unpublish <login> (<slug> | --project <id> | --all) [--purge] [--reason …]`: quarantined for
    30 days, or deleted at the next sweep with `--purge` (content that must not be kept);
  * `sites block <login> --reason …` and `sites unblock <login>`;
  * `sites rebuild-index [--apply] [--force]`: rebuilds `index.json` from the manifests (the newest `publishedAt`
    per user and project; defaults are not recoverable). **It never makes live again what was taken down or
    replaced** ("Unpublish always wins"): a snapshot holding `quarantine.json` or `retired.json`, or named in the
    `quarantined` or `retired` list of a valid previous index (`--force`), is skipped — quarantined ones stay
    quarantined, retired ones are retired again (deleted 5 min later) — unless that valid index still serves it (a
    mark left by a crash). Without `--apply` it prints what it would write, the taken-down snapshots included. It
    refuses while `index.json` is valid unless `--force`, and keeps the file it replaces as
    `index.json.bak-<time>`. `blocks.json` is never touched.

  The CLI never deletes a snapshot itself: it marks it, and the gateway's sweep deletes. Its takedowns name `by` as
  `halugraph-cloud (host)`. It leaves host-audit records (§13.10). For a **takedown** (`unpublish`, `block`) a
  failed host-audit write does not stop it: the CLI prints a warning naming what was not recorded, writes it to the
  system journal (`logger -t halugraph-cloud`), and goes on. `unblock` refuses without its record; `rebuild-index`
  leaves none (no event exists for it: it changes no site's state, and its backup is the trace).
* **Emergency takedown** (no disk write on the host; runbook): a Cloudflare WAF custom rule blocking the
  hostname (`http.host eq "<login>.<publish_domain>"`), instant at the edge; or, for every site at once,
  `a2dissite halugraph-publish && systemctl reload apache2`.

**Audit** (§13.10):

| event | target | result, reason |
|---|---|---|
| `publish` | `<login>/<slug> (compile <id>)` or `<login>/<slug> (latest)` | A long operation, like `push`: the start line `reason: started` is written first (a failed write → 503, nothing starts). The result line comes **before** the switch: `ok` (`<compile>, N files, X bytes, version <v>, manifest sha256 <h>`, and `, made the default` when `makeDefault` makes it the default), or `refused` (`cloud-site-refused: <rule> <escaped path>`, `cloud-site-too-large: <rule> <n> of <limit>`, `cloud-site-preview-link`; synchronous refusals `cloud-login-not-publishable`, `cloud-publish-not-allowed` — a block too — and `cloud-sites-full`), or `failed` (`<code>`, also `project-gone` / `project-missing`). A switch that fails after `ok` adds `failed, <code> after the ok line` |
| `site-unpublished` | `<login>/<slug>` | reason `user`, `trash`, `retired`, `admin` or `admin: <reason>`, `cli` or `cli: <reason>` (host-audit). It goes ahead when its line cannot be written (the journal gets it): a takedown is never blocked by the audit log |
| `site-default-set` | `<login>/<slug>` or `<login>: none` | `auditOrRefuse` (a failed write → 503). A publish whose `makeDefault` makes its site the default writes it after its switch too (reason `publish`, `auditLater`), so the log shows when `https://<login>.<d>/` began serving a project |
| `site-blocked`, `site-unblocked` | `<login>` | the reason. A block goes ahead without its line (journal); an unblock is refused without it |
| `site-orphaned`, `site-reattached` | `<login>/<slug>` | written by the sweep (`auditLater`) |
| `site-host-changed` | `<old>.<d> → <new>.<d>` | written by the sweep (`auditLater`) |

The host CLI's allowed host-audit events gain `site-unpublished`, `site-blocked` and `site-unblocked`.

**UI: the hosted project page** (`src/ui/cloud/`; only when `useHostedPage()` and `me.publish`). Gateway facts come
from `GET /_/api/me` (`useCloudMe`), never from `HostedInfo`. `refreshMe()` runs after every publish, unpublish or
default change.

* **Publish button** (toolbar, between Push and Compile; `PublishButton.tsx`, `data-testid="publish-button"`,
  `data-tour="publish"`). Label **Publish**, a globe icon, a spinner while a publish runs. Tooltip: not
  published: "Publish a build of this project at <url>"; published: "Published at <url> (build <id>) —
  republish, change or unpublish". Disabled, with the reason as the tooltip: the session ended
  (`SESSION_END_TEXT[ended].title`); `me.publish.problem` (its text); a publish of this project runs
  ("Publishing…"). Palette command `cloud.publish` "Publish…" (File menu, before "Dashboard"), with the same
  visibility and reasons. The dialog does not open while the button is off. A `me.publish` or a `projects[].site`
  of the wrong shape refuses the whole `/_/api/me` answer (`isCloudMe`): the last good one stays.
* **Publish dialog** (`PublishDialog.tsx`, `data-testid="publish-dialog"`). The title is "Publish <slug>", or
  "Published: <slug>" once published.
  * **Not published:**
    * "Publishing copies a build of this project to a public address, where anyone can open it. It stays up
      while your workspace sleeps, until you unpublish it."
    * "All your published projects share https://<login>.<domain>: a script in one can read what the others
      keep in visitors' browsers. They are listed at that address unless you choose a default. Published sites
      keep no cookies."
    * **Address**: read-only, monospace, `https://<login>.<domain>/<slug>/` (`publish-address`).
    * **Build** (`publish-build`): the succeeded builds, newest first, labelled "<id> · <relative time>", the
      newest preselected and marked "(latest)". The dialog sends the id it shows.
    * The switch **Make this my default site** (`publish-default`). Helper text: "Also at
      https://<login>.<domain>/", or "Replaces <other> at https://<login>.<domain>/".
    * The shadowing warning when the slug is one of `defaultTopNames` (see "Routing").
    * A note: "Up to <N> MB and <M> files. Files and folders whose names start with “.” are left out. Use
      relative paths in the build, as the preview does."
    * **Cancel** and **Publish** (`publish-submit`). Publish is disabled without a succeeded build: "Compile
      first: there is no successful build to publish."
  * **Publishing:** the operation's `progress` in the dialog; a progress toast "Publishing <slug>…" that keeps
    polling when the dialog is closed (the pattern of `restart.ts`); on success the toast "Published <slug> at
    <url>" with **Open** and **Copy link**; a failure shows `message` and `hint` in the dialog (an `Alert`, its
    action button under the message) and the toast. `outdated` adds **Restart workspace** (the existing flow);
    `preview-link` adds **Rotate preview link**, confirmed with the dashboard's rotate sentence (§13.7) and "Then
    publish again: a build that names the old address can be published once it no longer works." (toast: "The
    preview link was rotated — publish again."). A 404 on the poll: "halugraph restarted during the publish —
    publish again." The poll gives up after 30 minutes in all or 30 failed polls in a row, saying so with "Reload
    the page to see whether it was published."
  * **Published:**
    * the URL with **Copy link** (`publish-copy`, a text button; toast "Link copied") and **Open**
      (`publish-open`; `window.open` of the `safeHttpUrl`, `noopener`); when the site is the default, the host URL
      too;
    * "Build <id> · published <relative time> · <files> files, <size>", plus "· <k> hidden files left out" ("1 file",
      "1 hidden file" in the singular);
    * the **Make this my default site** switch, applied at once (`POST /_/api/sites/default`); errors inline;
    * when `shadowed` is set: "On https://<login>.<domain>/ these paths of this site are hidden by your other
      published projects: /a/, /b/. They still work under /<slug>/.";
    * the build select and **Republish** (labelled **Republish latest build** when a newer succeeded build
      exists: "A newer build (<id>) exists."; it keeps the default as it is, `makeDefault: site.isDefault`);
    * **Unpublish…** (`publish-unpublish`, danger), confirmed through `showDialog`: "Unpublish <slug>? <url>
      stops working at once. Your project and its builds are not changed." — **Cancel** / **Unpublish** (toast
      "Unpublished <slug>").
* **Status bar.** When the project is published: "Published" with a globe (`status-site`), linking to the URL,
  tooltip "Published at <url> (build <id>)".
* After the session ended, the button and the command refuse like the other cloud actions
  (`refuseAfterSessionEnd`).

**UI: the dashboard and the admin page** (`src/dashboard/`; labels in `DASH_LABELS`, which the user guide quotes):

* **Projects card.** A published project's row shows its site link, `<login>.<domain>/<slug>/`
  (`project-site-link`, new tab), and a **default** chip. The ⋮ menu gets **Published site…**
  (`publishedSite`) when publishing is on.
* **Site dialog** (`data-testid="site-dialog"`; "Published site of <slug>", or "Publish <slug>"). It quotes the
  project page's sentences (a test keeps `SITE_TEXT` equal to `PUBLISH_TEXT`) and adds "This publishes the newest
  successful build of the project; your workspace starts if it is stopped.":
  * **Published:** the URL with **Copy link** and **Open**, the **Make this my default site** switch
    (`site-default`), **Republish latest build** (`republishLatest`; sends `latest`, starts the workspace like
    other dashboard actions, shows the operation and the build it published), and **Unpublish…** (`unpublish`,
    a danger `ConfirmDialog`; `site-unpublish`).
  * **Not published:** the address it would have, the switch, and **Publish latest build** (`publishLatest`).
  * With `me.publish.problem`: its text instead of the publish buttons and the switch; **Unpublish…** stays
    (unpublishing is always allowed).
  * A failure `outdated` offers **Restart workspace**, `preview-link` offers **Preview link…** (§13.7). A publish
    the Projects card follows after **Hide** ends with the toast "Published <slug> at <url> (build <id>)".
* **Published sites card** (`publishedSites`): the host `https://<login>.<domain>/` as a link; "N of M sites ·
  X MB"; the default's slug, or "No default: <host> lists your published projects."; orphans: "<slug> — its
  project is gone (not served)" with **Unpublish…**; the problem text; with nothing published, "Nothing published
  yet. Choose Published site… in a project's ⋮ menu, or Publish on its page."
* **Rename and trash dialogs.** For a published project the rename dialog warns "Its published site moves to
  <new url>; the old address stops working, and links baked into the build keep the old one until you publish
  again." The trash dialog says "Its published site <url> is taken down."
* **Admin page: Published sites card** (`admin-sites`):
  * a table: Site (link), Owner, Size, Files, Published, Default, State ("served", "access removed", "login
    can't publish", "not allowed", "blocked", "project gone", "taken down until <date>"); host changes of the
    last 30 days ("was <old>");
  * the total, the quarantined bytes, the free disk and inodes, and the store's state (damaged → its fix);
  * **Unpublish** (`admin-site-unpublish`) behind a danger confirmation with an optional reason: "Unpublish
    <url>? It stops working at once and is kept for 30 days as evidence. The owner's project is not changed.";
  * **Block publishing** on the rows of an owner who is not blocked (`admin-site-block`), with a reason: "Block
    <login>? All their published sites go offline and they cannot publish until you unblock them."; **Unblock**
    in a "Blocked from publishing" list under the table (`admin-site-block` too; no confirmation — it lifts a
    takedown's block and is refused only when its audit line cannot be written);
  * a 404 from the sites route (publishing off) hides the card.
* **The sign-in page** (`auth: password`) says, under its form: "halugraph asks for your password only on
  <host>." — the page's own host as the address bar shows it (`SIGN_IN_TEXT.onlyHere`). It says so whether or not
  publishing is on (the sentence is true either way, and the page has no session to ask `/_/api/me`), so a published
  page dressed up as a sign-in cannot borrow halugraph's words without naming its own address.

**Deployment** (ornio; every root step needs the host owner's approval — runbook section "Publishing").

* **The owner, at the registrar and in Cloudflare** (in this order):
  1. Hold `<publish_domain>` (`halugraph.cc`) with more than two years left on its registration (a PSL
     requirement); add the zone to the owner's Cloudflare account, set the registrar's nameservers to
     Cloudflare's, and wait until the zone is **Active**.
  2. SSL/TLS **Full (strict)**, minimum TLS 1.2, **Always Use HTTPS**. Universal SSL covers the apex and one
     wildcard level, exactly the hosts above; its certificate for `*.halugraph.cc` can take up to 24 h after
     activation (SSL/TLS → Edge Certificates shows it Active).
  3. A **Cloudflare Origin CA certificate** for `halugraph.cc, *.halugraph.cc`, handed to the operator as
     `origin-halugraph.cc.pem` and `.key`.
  4. Settings: Browser Cache TTL **Respect Existing Headers**; a Cache Rule **bypass cache** for every request;
     off: Rocket Loader, Email Obfuscation, Server-Side Excludes, Automatic HTTPS Rewrites, Early Hints, Speed
     Brain, Polish, Mirage, Cloudflare Fonts, Zaraz, Web Analytics' automatic setup, **Always Online** (it would
     keep serving an unpublished site from Cloudflare's archive), Bot Fight Mode, Browser Integrity Check;
     Security Level **Essentially Off**. No challenge, rate-limiting or bot rule on the zone: they set
     `__cf_bm` / `_cfuvid` / `cf_clearance` cookies, which doctor's probe fails on, and they stop link-preview
     bots.
  5. Email records (the domain sends no mail): null MX `MX 0 .`, SPF `TXT "v=spf1 -all"`, DMARC
     `_dmarc TXT "v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s"`.
  6. For the Authenticated Origin Pulls variant only: zone-level AOP with the same uploaded client certificate as
     the other zones.
  7. **After** the operator enabled the vhost: proxied DNS records, `A` (and `AAAA`) for the apex and for `*`,
     pointing to ornio.
  8. Optional: a CAA record (Cloudflare then adds the CAs Universal SSL uses; check Edge Certificates stays
     Active).
  9. Monitoring: add `halugraph.cc` to Google Search Console (Security issues) to hear of a Safe Browsing flag.
* **Step 0, the PSL.** Ask for `halugraph.cc` on the Public Suffix List: a `_psl.halugraph.cc` TXT record naming
  the pull request, and the pull request to the PSL's private section. Until the entry has shipped in stable
  browsers, `publishing.access: acl` is the safe setting (see "One site until the Public Suffix List says
  otherwise"). ornio runs `access: everyone` by the host owner's decision (2026-10-02), with doctor's warning.
* **Files on the host:**
  * `/etc/halugraph/tls/origin-<publish_domain>.pem` (root 0644) and `.key` (root 0600);
  * `/etc/apache2/sites-available/halugraph-publish.conf`;
  * `/var/lib/halugraph/sites/` (halugraph 0700; made by the gateway).
* **systemd: no unit changes.** `ReadWritePaths=/var/lib/halugraph` already covers `sites/`; staging stays under
  `data_dir/sites/.staging`, because `PrivateTmp=yes` puts `/tmp` on another mount (a rename from there fails
  with `EXDEV`). `UV_THREADPOOL_SIZE=8` is already set; the site answer cap keeps file reads within it.
* **The publish vhost**, Authenticated Origin Pulls (`deploy/ornio/apache/halugraph-publish.conf`, exactly this
  block):

```apache
<VirtualHost *:443>
  ServerName halugraph.cc
  ServerAlias *.halugraph.cc
  Protocols http/1.1
  SSLEngine on
  SSLCertificateFile    /etc/halugraph/tls/origin-halugraph.cc.pem
  SSLCertificateKeyFile /etc/halugraph/tls/origin-halugraph.cc.key
  SSLStrictSNIVHostCheck on
  SSLVerifyClient require                                    # Authenticated Origin Pulls
  SSLVerifyDepth 1
  SSLCACertificateFile  /etc/halugraph/tls/aop-ca.pem        # the operator's own origin-pull CA
  ProxyRequests Off
  ProxyPreserveHost On
  ProxyAddHeaders Off
  RequestHeader unset X-Halugraph-Client-IP early
  RequestHeader unset X-Forwarded-For early
  RequestHeader unset Cookie early
  RequestHeader unset Authorization early
  RequestHeader set   X-Halugraph-Client-IP "expr=%{req:CF-Connecting-IP}"
  Header unset Set-Cookie
  Header always unset Set-Cookie
  LimitRequestBody 65536
  LimitRequestFieldSize 16384
  ProxyPass / "unix:/run/halugraph/gateway.sock|http://halugraph.invalid/" timeout=600
  LogFormat "%{CF-Connecting-IP}i %t %{Host}i \"%m %U\" %>s %O %D" halugraph
  CustomLog ${APACHE_LOG_DIR}/halugraph-publish-access.log halugraph
  ErrorLog  ${APACHE_LOG_DIR}/halugraph-publish-error.log
</VirtualHost>
```

  It is `halugraph.conf` with these differences: the names (`www.` is covered by the wildcard); the
  certificate; `Cookie` and `Authorization` dropped before the gateway and `Set-Cookie` never passed out (the
  gateway sends none; defence in depth); `LimitRequestBody 65536` (sites take no bodies); no
  `upgrade=websocket` (sites have no WebSockets); its own logs, so public site traffic is apart. Methods are
  limited by the gateway (405), not by Apache. A separate vhost is needed because one vhost presents one
  certificate.
* **The demo variant ornio runs** (Cloudflare's address ranges instead of AOP;
  `deploy/ornio/apache/halugraph-publish-cf-ranges.conf`, installed as
  `/etc/apache2/sites-available/halugraph-publish.conf`). Apart from its leading comment lines, the file is this
  block. Its `Require ip` lines equal `halugraph-cf-ranges.conf`'s, and a test keeps all the range lists equal.

```apache
<VirtualHost *:443>
  ServerName halugraph.cc
  ServerAlias *.halugraph.cc
  Protocols http/1.1
  SSLEngine on
  SSLCertificateFile    /etc/halugraph/tls/origin-halugraph.cc.pem
  SSLCertificateKeyFile /etc/halugraph/tls/origin-halugraph.cc.key
  SSLStrictSNIVHostCheck on
  <Location />
    Require ip 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18
    Require ip 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13
    Require ip 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22
    Require ip 2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32
  </Location>
  ProxyRequests Off
  ProxyPreserveHost On
  ProxyAddHeaders Off
  RequestHeader unset X-Halugraph-Client-IP early
  RequestHeader unset X-Forwarded-For early
  RequestHeader unset Cookie early
  RequestHeader unset Authorization early
  RequestHeader set   X-Halugraph-Client-IP "expr=%{req:CF-Connecting-IP}"
  Header unset Set-Cookie
  Header always unset Set-Cookie
  LimitRequestBody 65536
  LimitRequestFieldSize 16384
  ProxyPass / "unix:/run/halugraph/gateway.sock|http://halugraph.invalid/" timeout=600
  LogFormat "%{CF-Connecting-IP}i %t %{Host}i \"%m %U\" %>s %O %D" halugraph
  CustomLog ${APACHE_LOG_DIR}/halugraph-publish-access.log halugraph
  ErrorLog  ${APACHE_LOG_DIR}/halugraph-publish-error.log
</VirtualHost>
```

* **Order** (runbook "Publishing on a running install"; each root block marked):
  1. A release with publishing (`release.sh`). Workspaces get the new supervisor at their next start; until then
     their publishes end `outdated`, and the UI offers Restart workspace.
  2. *Approval:* `df -h /var/lib/halugraph` and `df -i`: free space above `store.host_min_free_gb` (100) plus
     the sites you expect.
  3. The owner's registrar and Cloudflare steps 1–6, and the certificate.
  4. *Approval:* install the certificate and key, install the vhost, `a2ensite halugraph-publish`,
     `apache2ctl configtest`, `systemctl reload apache2`.
  5. The owner's step 7 (DNS records).
  6. *Approval:* `sudoedit /etc/halugraph/cloud.yaml` (add `publish_domain: halugraph.cc` and ornio's
     `publishing: { access: everyone }`, as in the shipped example); with `access: acl`, also
     `sudoedit /etc/halugraph/acl.yaml` (`publish: true` on each entry that may publish). Then
     `systemctl restart halugraph-gateway.service`. Workspaces keep running; open pages reconnect.
  7. *Approval:* `halugraph-cloud doctor --no-probe`.
  8. The checks: `curl -sI https://halugraph.cc/` → 302 to `https://halugraph.com/`;
     `curl -sI https://doctor.halugraph.cc/hlg-cache-probe.js` twice → 200, `cache-control: no-cache`, never
     `cf-cache-status: HIT`, no `set-cookie`; `curl -sI --resolve halugraph.cc:443:<ornio address>
     https://halugraph.cc/` → 403 (ranges) or a failed handshake (AOP); the manual checklist: publish,
     republish, default, rename (old path 404), unpublish, admin unpublish, block / unblock, a site that stays
     up with the workspace stopped.
* **Rollback** to a release without publishing: first remove `publish_domain` and `publishing` (and any other key
  the target release does not know, e.g. `project_templates`; *approval*), else the old gateway exits 1; and remove
  every `publish:` line from the entries of `acl.yaml` (*approval*), else the old ACL parser refuses the file and its
  gateway denies every login while `/_/health` passes. `release.sh --rollback` itself runs the target release's
  `doctor --no-probe --json --config /etc/halugraph/cloud.yaml` first (under `timeout 300`) and refuses to switch
  when that release's `config` or `acl` finding fails or is missing, naming the reason; no other finding counts.
  `sites/` is left as it is.
* **Emergency takedown**: see "Access and takedown".
* **Doctor** (`src/cloud/doctor.ts`; when `publish_domain` is unset these are skipped with "publish_domain
  unset"):

| id | passes when | fix |
|---|---|---|
| `publish-config` | publishing on `<d>`: access, N users may publish (the ACL entries the access setting allows whose login can be a host name), M sites, X MB. Warns with `access: everyone` ("until <d> is on the Public Suffix List in stable browsers, every user's site is one site — §13.13") and for GitHub ACL entries without `id` (a GitHub rename picks the host) | keep `access: acl` until the PSL entry ships; add `id` to the entries |
| `tls-publish` | `/etc/halugraph/tls/origin-<d>.pem` names `<d>` and `*.<d>`; expiry as the other certificates | issue an Origin CA certificate for exactly these names |
| `aop-publish` | `tlsWithoutClientCert(<d>)`: the handshake fails (AOP) or Apache answers 403 (ranges), **and** the certificate presented is `origin-<d>.pem` (the probe returns the peer certificate's fingerprint, so the `default-ssl` catch-all is caught; it is compared first, so a catch-all that answers is named as the cause rather than a missing origin check). Warns when the handshake ended before a certificate was seen, or nothing listened | enable `halugraph-publish` (deploy/ornio/README.md) |
| `e2e-publish-apex` | `GET https://<d>/` (no redirects followed) → 302, `Location` = `<public_url>/`, `cf-ray` present | the proxied apex record; the publish vhost |
| `e2e-publish-site` | `GET https://doctor.<d>/hlg-cache-probe.js` twice: 200 both times, `cache-control: no-cache` exactly, the same ETag, `cf-cache-status` never `HIT`, `cf-ray` present, no `set-cookie`, `nosniff` | the proxied `*` record; the Cache Rule "bypass cache"; Browser Cache TTL "Respect Existing Headers"; no challenge or bot rule |
| `sites-dir` | `data_dir/sites` is a folder (`lstat`, not a link), owned like `data_dir`, mode 0700; `index.json` and `blocks.json` opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, `fstat` a regular file ≤ 64 MiB, valid by the site store's own check (`siteIndexTextProblem` / `siteBlocksTextProblem` of `sites.ts`: the doctor fails exactly what the gateway would refuse to serve; content never printed); not "index missing with snapshots"; a missing `sites/` warns (the gateway makes it at start, with an empty `index.json`); a missing `index.json` with no snapshot, or a missing `blocks.json`, is normal and passes (`blocks.json` is written at the first block); free space ≥ `store.host_min_free_gb` and free inodes ≥ `2 × max_site_files + 10 000` (else warn) | restore `index.json`, or `halugraph-cloud sites rebuild-index`; free disk |

`doctor --json` adds `facts.publish = {domain, access, users, sites, bytes, quarantinedBytes, dataDirFreeBytes,
dataDirFreeInodes}`: `users` counts the users with at least one site; `quarantinedBytes` is the sum of the file
sizes under `v/<version>/f` of the quarantined versions (24 hex only; `lstat`, links never followed; no manifest is
opened).

**Not in this version:**

* custom domains; publish domains under a two-part public suffix (`example.co.uk`);
* one origin per project;
* private, password-protected or unlisted sites (the user index lists every published project);
* an SPA fallback, `_redirects` / `_headers` files, directory listings, dot files (never: see "What is
  published");
* edge caching (a takedown must take effect at the next request; 304s and the answer cap keep the origin cheap);
* precompressed files (Cloudflare compresses), multipart byte ranges;
* service workers and cookies on site hosts;
* publishing from the agent (no MCP tool, no client command), and an automatic republish after each compile;
* rollback to the previous snapshot (republish an older build instead);
* deduplication of unchanged files across versions;
* per-user publishing limits in the ACL (only the `publish` switch);
* telling the owner who took a site down;
* analytics or access logs for users;
* publishing in local mode.

### 13.14 Public pages, search engines and link previews

halugraph.com has **one public page**: the landing page. Beside it are the few files that crawlers and link previewers
need. Everything else on the public host is private and says so.

The public pages follow the same rules the App node gives generated apps (`templates/project/nodes/output.yaml`,
"Sharing" and "Search engines"):
* the same tag set: title, description, canonical, Open Graph, Twitter card, a 1200 × 630 picture, icons, theme
  colour, `lang` and JSON-LD;
* static HTML that crawlers read without running anything;
* **a first paint that is already final.**

The picture is a screenshot of the **editor**. Each release takes it from its own UI (§13.9 Releases), so it always
shows what is deployed. Its URL names its content, so every new picture gets a new URL.

The rules below that are pure live in one module, `src/cloud/gateway/site.ts`, which the gateway and `doctor` share:
the texts, `robotsTxt`, `PREVIEW_ROBOTS_TXT`, `robotsVerdict`, `sitemapXml`, `jsonLd`, `shareTags`, `ogImagePath` /
`OG_PATH_RE` and the picture sizes. It has no PNG code: the gateway and `doctor` size pictures with `sniffAsset`
(`src/server/assetSniff.ts`).

**Notation** in this section:
* `<P>` = `public_url` with no trailing slash (`https://halugraph.com`; in development `http://hlg.localhost:<port>`);
* `<V>` = the release name `config.version` (`<version>-<sha7>`, `-nogit`, `-dev`);
* `<H>` = the first 16 hex digits of the SHA-256 of the installed `editor.png`; `<H2>` the same for `editor@2x.png`;
* `<OG>` = `<P>/_/og/editor-<H>.png`; `<OG2>` = `<P>/_/og/editor-<H2>.png`;
* `<TITLE>`, `<DESCRIPTION>` and `<ALT>` = the title, the description and the picture's alt text of the table under
  "Texts" (`SITE_TITLE`, `SITE_DESCRIPTION`, `OG_IMAGE_ALT`).

#### What is public

| path (public host) | answer | `X-Robots-Tag` | `Cache-Control` |
|---|---|---|---|
| `GET /` signed out, or with a session the ACL no longer admits | the landing page, 200 | none (indexable) | `no-store` |
| `GET /robots.txt` | text, below | `noindex, nofollow` | `public, max-age=3600` |
| `GET /sitemap.xml` | XML, below | `noindex, nofollow` | `public, max-age=3600` |
| `GET /favicon.svg`, `/favicon.ico`, `/apple-touch-icon.png`, `/apple-touch-icon-precomposed.png` | the halugraph mark | none | `public, max-age=86400` |
| `GET /_/og/editor-<16 hex>.png` | an editor screenshot of this release | none | `public, max-age=31536000, immutable` |
| `GET /_/signin` (`auth: password` only) | the sign-in page with share tags, not indexable | `noindex, nofollow` | `no-store` |

* These answers accept GET and HEAD only, and ignore the query string.
* `/` with an admitted session still answers 302 `/<login>/`, as before.
* **Every other answer of the public host is private** (Private answers, below).

#### The landing page

**What it is.**
* Server-rendered by `pages.ts` (`landingPage`) with **no JavaScript**. Its only `<script>` is the JSON-LD data
  block, which a browser never runs.
* No web fonts and no external resources. One inline `<style>`.
* Headers: `publicPageHeaders`, which is `plainPageHeaders` with:
  * `content-security-policy: PUBLIC_PAGE_CSP`
    (`default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
  * no `x-robots-tag`.
* Every interpolated value is HTML-escaped.

**The first paint is final.**
* Colours follow `prefers-color-scheme` in CSS, so they are right from the first frame.
* The picture's box is reserved by `width="1200" height="630"`, `aspect-ratio: 1200 / 630` and the editor's background
  `#1f1f1f`. No layout shift.
* Nothing is shown and then hidden, moved or replaced. The only change after the first paint is the picture loading
  into its box.
* Behind Cloudflare this holds only while nothing injects a script. The features that do are off (§13.9), and
  `doctor`'s `e2e-public` checks the page as Cloudflare delivers it.

**Structure, in document order.**
* `<header class="top">`: one link `<a class="brand" href="/">`, holding the inline SVG mark (`aria-hidden="true"`)
  and the text `halugraph`. It is not a heading.
* `<main>`:
  1. `<h1>`, the page's only h1. It contains "halugraph", and **no other heading does**. The e2e tests find the page
     by `getByRole('heading', { name: 'halugraph' })`, which matches a substring and must match exactly one element.
  2. `<p class="lede">`.
  3. `<p class="cta">`: **the page's only sign-in link**,
     `<a class="button" href="/_/auth/login?return=%2F" rel="nofollow">…</a>`, then `<span class="muted">`.
     The e2e tests click it by its role and name, so a second sign-in link would make them ambiguous.
  4. The picture, only when one is installed:
     `<img class="shot" src="<OG>" srcset="<OG> 1200w, <OG2> 2400w" sizes="(min-width: 70rem) 68rem, calc(100vw - 2rem)" width="1200" height="630" alt="<ALT>" fetchpriority="high">`.
     * `srcset` and `sizes` appear only when `editor@2x.png` is installed too.
     * High-density screens then get the 2400 × 1260 picture, so the editor's small text stays sharp.
  5. `<section class="how">`: an `<h2>` and an `<ol>` of three `<li>`.
  6. `<section class="workspace">`: an `<h2>` and a `<p>`.
* `<footer>`: the operator and backup notice as `<p class="muted">`, then `<p class="muted">halugraph <V></p>`.

**Texts** (`LANDING_TEXT`). Password mode never says "GitHub", anywhere in the page, the tags or the JSON-LD
(tested).

| element | `auth: github` | `auth: password` |
|---|---|---|
| `<title>`, `og:title`, `twitter:title` | `halugraph — patch nodes, let an AI agent be the compiler` | same |
| description (`<meta name="description">`, `og:description`, `twitter:description`, JSON-LD) | `A node editor for apps: wire nodes, describe each in plain words, and an AI coding agent turns the graph into a working web app.` | same |
| h1 | `halugraph — patch nodes, let an AI agent be the compiler` | same |
| lede | `halugraph is a node editor for apps. Wire nodes on a canvas and say in plain words what each one does; an AI coding agent — Claude Code or Codex — writes the code, builds the app and shows it in the Preview.` | same |
| sign-in link | `Sign in with GitHub` | `Sign in` |
| next to it (muted) | `For invited users only.` | same |
| `<ALT>` (the `img` alt, `og:image:alt`, `twitter:image:alt`) | `The halugraph editor: nodes wired together on a dark canvas, the node Library on the left, and the Inspector on the right with the selected node's action in plain words.` | same |
| how h2 | `How it works` | same |
| how 1 | `<strong>Patch.</strong> Drop nodes from the Library — buttons, sliders, sound, canvases, shaders — and wire them together.` | same |
| how 2 | `<strong>Describe.</strong> Say in plain words what each node does, and attach a sketch, a screenshot or a sound where a picture says more.` | same |
| how 3 | `<strong>Compile.</strong> Your agent writes the code and builds the app; the Preview shows it at once.` (where the site has a publish domain, §13.13, it ends `…at once, and Publish puts it online for everyone.`: `landingHowText`) | same |
| workspace h2 | `Your own workspace` | same |
| workspace text | `Each invited account gets a private workspace in the cloud: your projects, terminals, Claude Code and Codex, and browsers to test with. Push sends a project to your own GitHub repository.` | `Each account gets a private workspace in the cloud: your projects, terminals, Claude Code and Codex, and browsers to test with. Push sends a project to a git repository of yours.` |
| footer notice | `Your projects live in an isolated workspace; the host's operator (root) can technically read every workspace's data, including the agents' credentials. halugraph.com keeps no backups — Push or Download .zip is your backup.` | same |

* The title is 56 characters, under the ≈60 that search results show.
* The description is 128 characters, under the ≈155 that search results show.
* "how 3" no longer says that a preview link opens on a phone: previews open only for their owner (§13.7).

**Style.** The landing page uses the plain pages' tokens: `--bg` `#1e1e1e` / `#fafafa`, `--fg`, `--muted`, `--btn`.
* `main` is at most 68rem wide with a 1rem side gutter; there is no horizontal scroll down to 360 px.
* The picture has `display: block; width: 100%; height: auto; border-radius: 8px; border: 1px solid` a muted line
  colour.
* Below 40rem everything stacks in one column.
* Must be checked visually in dark and light, at 1280 and 375 px wide.

#### The share tags (landing page `<head>`, in this order)

```html
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>halugraph — patch nodes, let an AI agent be the compiler</title>
<meta name="description" content="<DESCRIPTION>">
<meta name="robots" content="index, follow, max-image-preview:large">
<link rel="canonical" href="<P>/">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" content="#1e1e1e" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#fafafa" media="(prefers-color-scheme: light)">
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta property="og:type" content="website">
<meta property="og:site_name" content="halugraph">
<meta property="og:locale" content="en_US">
<meta property="og:title" content="<TITLE>">
<meta property="og:description" content="<DESCRIPTION>">
<meta property="og:url" content="<P>/">
<meta property="og:image" content="<OG>">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="<ALT>">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="<TITLE>">
<meta name="twitter:description" content="<DESCRIPTION>">
<meta name="twitter:image" content="<OG>">
<meta name="twitter:image:alt" content="<ALT>">
<script type="application/ld+json"><JSON-LD></script>
<style>…</style>
```

* `shareTags({publicUrl, ogImageUrl, page: 'landing'})` writes the lines from `description` to `twitter:image:alt`,
  one tag per line, every attribute escaped; `pages.ts` writes the charset, the viewport, the `<title>`, the JSON-LD
  and the style around them.
* The `<html>` element is `<html lang="en">`.
* **URLs:** canonical, `og:*` and `twitter:*` use absolute URLs from `public_url`. Icons use root-relative paths.
* **Share tags always name the 1200 × 630 picture.** The 2× picture is only for the landing page's `srcset`.
* **With no picture installed:**
  * `og:image` and its four `og:image:*` tags, the two `twitter:image*` tags and the `<img>` are left out;
  * `twitter:card` becomes `summary`.
* **Link-preview caches** keep a page's tags for days. A new picture reaches them when they read the page again. Its
  URL is new, so they never show old bytes under it. A release whose picture is unchanged keeps the URL, so caches do
  not fetch it again.

#### JSON-LD

One line (`jsonLd`), `JSON.stringify` of the object below, with `<`, `>`, `&`, U+2028 and U+2029 written as
`\u003c`, `\u003e`, `\u0026`, `\u2028` and `\u2029`, so it can neither end its element nor open a comment:

```json
{"@context":"https://schema.org","@graph":[{"@type":"WebSite","@id":"<P>/#website","name":"halugraph","url":"<P>/","inLanguage":"en"},{"@type":"WebApplication","@id":"<P>/#app","name":"halugraph","url":"<P>/","description":"<DESCRIPTION>","applicationCategory":"DeveloperApplication","operatingSystem":"Any","browserRequirements":"Requires JavaScript","softwareVersion":"<V>","image":"<OG>","screenshot":"<OG>"}]}
```

* `image` and `screenshot` appear only when a picture is installed.
* The `WebSite` object lets search results show "halugraph" as the site name.
* The application is a `WebApplication`, as for generated apps. It has no `offers` or ratings: halugraph has none, so
  it makes no claim it cannot back.
* The block is a data block (`type="application/ld+json"`). Browsers never run it, so the CSP's missing `script-src`
  neither blocks nor reports it.

#### Icons

**The mark.** The halugraph mark already exists: the same picture is the data-URI favicon of `src/ui/index.html` and
`src/dashboard/index.html`, and `Logo` in `src/dashboard/components.tsx`. It is drawn on a 24 × 24 viewBox:
* a wire `M6 7C12 7 10 17 18 17`, stroke `#8a7cf0`, width 2, round caps;
* then three rounded nodes (rx 2):
  * (2, 4, 7 × 6), `#3794ff`;
  * (15, 3, 7 × 6), `#8a7cf0`;
  * (15, 14, 7 × 6), `#c586c0`.

**The files.** They are generated once, by `node scripts/site-icons.mjs`, into the TypeScript module
`src/cloud/gateway/siteIconData.ts`. It holds the SVG text and the PNG / ICO bytes as base64, under a "generated — do
not edit" header.
* The script renders the SVG with the repository's Playwright Chromium into a canvas at each size, writes plain PNGs
  (filter 0, deflate) and wraps the 48 px one in an ICO.
* The gateway only decodes the base64 at start. It has no rasteriser.
* The repository gains no binary file and the build no step.

| file | content | type |
|---|---|---|
| `/favicon.svg` | the mark as SVG, transparent | `image/svg+xml` (+ `content-security-policy: default-src 'none'`) |
| `/favicon.ico` | an ICO with one 48 × 48 32-bit PNG image, transparent | `image/x-icon` |
| `/apple-touch-icon.png`, `/apple-touch-icon-precomposed.png` (iOS asks for both) | the same 180 × 180 RGB PNG: background `#1f1f1f` (iOS blackens transparency), the mark at 6 px per unit, centred | `image/png` |

* **Tests** (`siteIcon.test.ts`, no browser):
  * the SVG equals the data URI of both `index.html` files, compared after decoding and whitespace normalisation;
  * the PNGs decode (inflate, filter 0) to the stated sizes;
  * the pixel at each node's centre, taken from the rectangles parsed out of that SVG, has the node's colour (± 2
    per channel). So a changed mark fails the test until the icons are regenerated.
* **Headers:** every icon also sends `cross-origin-resource-policy: cross-origin` and `x-content-type-options: nosniff`.

#### The sign-in page (`auth: password`)

`GET /_/signin` still serves the dashboard build under its page CSP (§13.6). The gateway rewrites the cached template
**once**, for this route only:
* `<title>` becomes `Sign in — halugraph`, the same title `SignInPage` sets, so the tab title never changes.
* **Right after the template's `<meta charset>`** (so the charset stays in the first 1024 bytes), it adds
  `shareTags({…, page: 'signin'})`:
  * `<meta name="description" content="<DESCRIPTION>">`
  * `<meta name="robots" content="noindex">`
  * the two `theme-color` tags
  * `<link rel="apple-touch-icon" href="/apple-touch-icon.png">`
  * `og:type`, `og:site_name`, `og:locale`, `og:title` = `Sign in to halugraph` (`SIGN_IN_TEXT.title`, kept equal by a
    test), `og:description`, `og:url` = `<P>/_/signin`, the `og:image*` tags
  * the `twitter:*` tags, with the same title.
* No canonical, no `color-scheme` tag, no icon link but the touch icon, and no JSON-LD.
* Nothing scripted is added, so the inline-script hashes do not change.
* Without a `<meta charset>` in the template the tags go right after `<head …>`, and with neither at the start
  (`injectAfterCharset`; a charset in a comment, a script or an attribute value does not count); `replaceTitle`
  replaces the first `<title>` only. The page `<title>` is `SIGN_IN_PAGE_TITLE`
  of `server.ts`.

**No theme flash** (every dashboard page, the sign-in page included):
* The dashboard's `index.html` gains one inline script of one line, like the project UI's (`src/ui/index.html`). It
  paints the stored `halugraph.theme` before React mounts (`light` → `#ffffff`, `dark` → `#1f1f1f`), and only when
  one of those is stored: otherwise, and when storage throws, the stylesheet's `prefers-color-scheme` stays in charge
  (`src/dashboard/indexHtml.test.ts`).
* The gateway already allows the template's inline scripts by hash (§13.6), so the policy stays as strict.
* The form then mounts into the page. Nothing is shown and then hidden.

**robots.txt** allows `/_/signin`, so that Twitterbot, which obeys robots.txt, can build a card for a shared sign-in
link. The `noindex` keeps the page out of search results.

With `auth: github` there is no sign-in page: `/_/signin` stays 404. The landing page's link leads through
`/_/auth/login` to GitHub, and robots.txt disallows `/_/auth/`.

#### Private answers

**Default deny.** In the public host's branch (`host.kind === 'public'`), before routing, the gateway sets
`X-Robots-Tag: noindex, nofollow` (`NOINDEX`) on the answer, next to HSTS. That covers:
* the gateway's JSON;
* the dashboard and admin pages;
* the project UI pages;
* every plain page;
* redirects (`/<login>/` → sign-in, the auth 302s, the preview hand-off's 302s);
* static `/_/ui/` and `/_/dash/` files;
* proxied project answers: §13.6's forced headers gain `x-robots-tag`, so a workspace cannot override it.

**Exceptions.** Only the answers marked "none" in the table remove the header: the landing page, the icons and the
og picture.

**Other hosts.**
* `www.` (301 to `public_url`) and other hosts (421) are unchanged.
* Preview hosts already send `X-Robots-Tag: noindex, nofollow` on every answer (§13.7 Preview access, Response policy
  of preview hosts).
* **Published-site hosts (§13.13) must never get it:** a published site is public and may be indexed. Their pages
  use §13.13's `sitePageHeaders` (and its files `siteFileHeaders`), which are separate from `plainPageHeaders` and
  must stay so (neither spreads `plainPageHeaders`; a test checks no site answer carries the header).
* `plainPageHeaders` itself carries the header, so every page without script has it, the auth routes' error pages
  and the gateway's pages on preview hosts included.
* Plain pages keep `<meta name="robots" content="noindex">`.

#### robots.txt and sitemap.xml (public host)

`GET /robots.txt` → 200 `text/plain; charset=utf-8` (`robotsTxt`):

```text
# halugraph: the landing page and its picture are public; everything else needs a sign-in.
User-agent: *
Allow: /_/og/
Disallow: /_/

Sitemap: <P>/sitemap.xml
```

* With `auth: password`, `Allow: /_/signin` follows `Allow: /_/og/`.
* **Rule order.** `Allow: /_/og/` comes before `Disallow: /_/`. That gives the right answer both for bots that take
  the first match and for bots that take the longest match.
* **No `Disallow: /`** with an `Allow: /$`. A parser without `$` support (RFC 9309 requires it, older bots lack it)
  would then block the landing page itself. Here the worst such a parser can do is skip the picture.
* **User paths are not listed.** `/<login>/…` answers signed-out crawlers with a 302 to `/_/auth/login`, which is
  disallowed, plus `noindex`.
* **What `Disallow` does not do.** A crawler never fetches a disallowed URL, so it never sees that URL's `noindex`.
  A disallowed URL that is linked from elsewhere can still be listed as a bare address ("indexed, though blocked by
  robots.txt"). This only affects URLs under `/_/`, which reveal nothing without a session.
* **Lines Cloudflare adds.** With Cloudflare's managed robots.txt on, Cloudflare puts its own groups in front of
  these lines (`User-agent: *` with `Content-Signal: …` and `Allow: /`, then `Disallow: /` groups for AI crawlers).
  Under RFC 9309, groups for the same agent merge and the longest match wins, so this file's answers for its own paths
  do not change: `Disallow: /_/` is longer than `Allow: /`. That setting is therefore the owner's choice, and `doctor`
  checks what the file means rather than its exact text (`robotsVerdict`, doctor below). The preview hosts' file holds
  against it too (Preview hosts, below), so the choice is free in the preview zone as well.

`GET /sitemap.xml` → 200 `application/xml; charset=utf-8` (`sitemapXml`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url>
    <loc><P>/</loc>
    <image:image><image:loc><OG></image:loc></image:image>
  </url>
</urlset>
```

* The `<image:image>` element appears only when a picture is installed.
* The URLs are XML-escaped.
* There is no `lastmod`: the build records no date.

#### Preview hosts

* Every preview host answers `GET` / `HEAD /robots.txt` (exactly that path; any query) with 200
  `text/plain; charset=utf-8` and `PREVIEW_ROBOTS_TXT`:

  ```text
  User-agent: *
  Disallow: /
  Disallow: /*
  ```

  * It is a **fixed public answer**, like the retiring worker (§13.7 Preview access, Every preview request). It comes
    after the rate limit, the canonical host, the method and the service-worker step (a worker script requested at
    `/robots.txt` still gets the retiring worker), and before every other check: the reserved `/_` paths, the
    foreign-subresource check and the access cookie. So it is the same for every preview id and every visitor,
    signed in or not, and it reads no store, no session and no workspace.
  * It carries the preview response policy (`X-Robots-Tag: noindex, nofollow`, `nosniff`, `no-referrer` …) with one
    exception: `Cache-Control: public, max-age=86400` instead of `private, no-store`. The text is the same for every
    id and every visitor and says nothing private, so a shared cache may keep it. The deployment's cache rules still
    bypass the cache for preview hosts (§13.7, §13.9).
  * A build's own `robots.txt` is never served on a preview host.
* Every other preview path is unchanged (§13.7).
* **Why `Disallow: /*` too.** Cloudflare's managed robots.txt puts its own `User-agent: *` group, with `Allow: /`, in
  front of the origin's file, and groups for the same agent merge. `Allow: /` would tie with `Disallow: /` alone, and
  Allow wins a tie (RFC 9309; Google takes the least restrictive rule), which would open every preview host.
  `Disallow: /*` matches the same paths and is longer (2 octets against 1), so it wins under RFC 9309 and Google's
  longest-match rule. `Disallow: /` stays for parsers without wildcards. So managed robots.txt is the owner's choice in
  the preview zone too, also where it is the public host's zone (ornio: `*.halugraph.com`), and `doctor`'s
  `e2e-preview` evaluates the file as Cloudflare delivers it.
* **Why a fixed answer.** Without it, a crawler's `/robots.txt` would get the 401 of any visitor without a cookie.
  RFC 9309 (§2.3.1.3) and the large crawlers read a 4xx as "no robots.txt": everything allowed. They would then fetch
  preview addresses only to be answered 401.
* **What this does not promise.**
  * Crawlers that obey robots.txt never fetch a preview, so they never see its `noindex`.
  * A preview link that is posted publicly can still be listed in search results as a bare address. Rotating the
    link (§13.7) is the remedy, not robots.txt.
* **Link previews never show a build.** A link previewer holds no halugraph session.
  * X, LinkedIn and Slack obey robots.txt, so they fetch nothing and show no card for a preview link.
  * Facebook, Discord, iMessage and WhatsApp do not. They get the 401 page "Open this preview from halugraph"
    (§13.7), like any visitor without a cookie.
  * A card that matters belongs to a published site (§13.13), not to a preview.
* A published site's robots.txt and sitemap are its own: the default project's files at the root of
  `<login>.<publish_domain>` (§13.13 Headers: no `X-Robots-Tag` there, and the gateway writes no robots.txt or
  sitemap of its own for a site host).

#### Fetch Metadata and routing

**Routing.**
* The public files are matched by **exact path** in `handlePublic`, after the `bad-request` / `redirect` cases and
  **before the session is read**, so a crawler's request never touches the session store. They are:
  * `/robots.txt`, `/sitemap.xml`;
  * `/favicon.svg`, `/favicon.ico`, `/apple-touch-icon.png`, `/apple-touch-icon-precomposed.png`;
  * `/_/og/editor-*.png`.
* `parseCloudPath` cannot confuse them with users: a login has no dot.
* They have no rate limit, because the answers come from memory. A miss goes through the existing `not-found` bucket.

**Fetch Metadata.**
* `RequestFacts` gains an optional `isPublicFile`, which is additive. For GET/HEAD of a public file, §13.3's
  `Sec-Fetch-Site` rule does not apply: a chat app's page may show the picture from its own origin.
* Mutating methods still meet the Origin check first.
* Everything else keeps the rule.

#### The editor screenshot (og image)

**Route.** `GET`/`HEAD /_/og/editor-<16 hex>.png` (`OG_PATH_RE`, matched against the path without its query):
* **The hash of an installed picture** (`editor.png` or `editor@2x.png`) → **200** with its bytes. Headers:
  * `content-type: image/png`, `content-length`;
  * `cache-control: public, max-age=31536000, immutable`, for every release, `-dev` included;
  * `x-content-type-options: nosniff`;
  * `cross-origin-resource-policy: cross-origin`;
  * HSTS over https;
  * no `x-robots-tag`, no cookie.
* **Any other 16-hex name** → 302 to the current `editor.png`'s path, with `cache-control: no-store` and no
  `x-robots-tag`. A link-preview cache that kept an older picture's URL thus gets the current one.
  * Never a 301: a rollback can make the older picture current again, and a cached 301 would then loop.
  * The gateway keeps no older pictures.
* **No picture installed**, or any other name under `/_/og/` → the 404 page.
* Other methods → 405 `allow: GET, HEAD`.

**Why the URL names the content.** `<H>` is the start of the picture's SHA-256. The URL changes exactly when the bytes
change:
* every new shot gets a new URL, so link-preview caches, Google and Cloudflare fetch it anew;
* a release that falls back to the previous picture, and a rollback, keep that picture's URL, so caches do not fetch
  it again;
* a re-shot release (`release.sh --og`) gets a new URL;
* no release name can come back with other bytes under the same URL.

The release name stays visible in `og/source`, `doctor` and the landing page's footer.

**Source.**
* The files are `<og_dir>/editor.png` and, optionally, `<og_dir>/editor@2x.png`.
* `og_dir` defaults to `<app>/og` **only when the gateway runs from the bundle**. On ornio that resolves to
  `/opt/halugraph/releases/<V>/og`, the release's own folder, through `current`.
* **Running from the sources** (tests, `npm run dev:cloud`) there is no default: no picture unless `--og-dir` is
  given. So no local file can change a test's result.
* `halugraph-cloud gateway --og-dir <dir>` and `halugraph-cloud dev --og-dir <dir>` set it.
* The gateway reads the files **once at start**, hashes them and keeps them in memory. A release, a rollback and
  `release.sh --og` restart the gateway.
* **Accepted when** the file is a regular file (lstat, no symlink) and `sniffAsset` (`src/server/assetSniff.ts`) finds:
  * `editor.png`: a PNG of 1200 × 630, at most 4 MiB;
  * `editor@2x.png`: a PNG of 2400 × 1260, at most 8 MiB, and only when `editor.png` was accepted.
* **Otherwise** the gateway logs `gateway: no link-preview picture (<reason>)`, or `gateway: no 2× picture (<reason>)`,
  and runs without it. "The share tags" says what the pages then leave out.

#### The screenshot script `deploy/workspace/og-shot.mjs`

**What it is.** One plain ES module: Node ≥ 22, no imports from the repository, no dependencies besides Playwright,
which it loads at run time.
* It sits next to `playwright-check.cjs` because it also runs inside the candidate image.
* It is **not** copied into the image: `release.sh` mounts it read-only, so workspace images do not carry it.

**Usage.**

```text
node deploy/workspace/og-shot.mjs (--out <dir> | --stdout) [--scale 1|2] [--url <running halugraph>]
     [--halugraph <bin/halugraph.js>] [--ui-dir <dir>] [--playwright <@playwright/test folder>]
     [--graph examples/sketch-to-app] [--select app] [--timeout-ms 180000]
```

* **`--out <dir>`** writes `editor.png`, `editor@2x.png` and `shot.json` into `<dir>`. Each is written as
  `<name>.tmp` and then renamed. By default it takes both scales from one server.
* **`--stdout`** writes **one** PNG, of `--scale` (default 1), to stdout and nothing else. The release uses this mode.
  * Everything else goes to stderr: progress lines, errors, and one line `og-shot: facts <JSON>`.
  * The server's stdout and stderr are pipes og-shot reads; they are never inherited.
* **`--playwright <folder>`** is loaded with `createRequire(<folder>/package.json)('@playwright/test')`, because ESM
  `import()` does not take a package folder. By default it tries the script's own folder (the repository's copy),
  then `/usr/local/lib/node_modules/@playwright/test` (the image's global copy).
* **`--halugraph`** defaults to `<script>/../../bin/halugraph.js` when that exists, else
  `/opt/halugraph/bin/halugraph.js`.
* **Without `--url` it starts its own halugraph:**
  * command: `node <halugraph> <tmp>/project --port 0 --no-open --no-terminal --name Examples [--ui-dir …]`, with
    `stdin` a pipe it never writes;
  * environment: a temp world (`HOME`, `HALUGRAPH_HOME`, an empty `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM=1`,
    `HALUGRAPH_NO_TERMINAL=1`). `NODE_OPTIONS` passes through, so a test's preload reaches the server;
  * it waits up to 60 s for `listening on <url>`. The project is created from the release's own `templates/project`.
* **Stopping its server**, on success, failure, its time limit, SIGINT and SIGTERM:
  1. `POST /api/shutdown` (JSON), then up to 10 s for the process to exit;
  2. then the process tree is killed (POSIX: the process group, also after a clean exit, which reaches what the
     server left in it; Windows: `taskkill /T /F /PID` only while the server still runs — after its exit the pid may
     already be another process's, and `/T` would end that one's tree);
  3. then the temp world is removed with `fs.rm({ recursive: true, force: true, maxRetries: 10 })`.

  Windows has no SIGTERM, which is why the server is asked to stop first.
* **Its browser** is closed with `browser.close()` for at most 10 s, then its process is killed; this comes before
  the server is stopped.
* **Exports, for tests:** `shootEditor({ browser, url, graph, select, scale })` → `{ png, facts }`; `DEFAULTS`;
  `pngSize` (the self-check); `browserPid`; `treeKill(platform, exited)` (step 2's choice: `group`, `taskkill` or
  none); `main(argv)` (the CLI, resolving with the exit code).

**The scene.** It reuses `scripts/screenshots.mjs`'s ways of driving the editor (`open`, `showPanel`, `openGraph`,
`select`; it cites them in a comment):
1. **Browser:** Chromium headless.
   * Context: viewport **1600 × 840 CSS px**, `colorScheme: 'dark'`, `reducedMotion: 'reduce'`, `locale: 'en-US'`,
     `timezoneId: 'UTC'`.
   * **deviceScaleFactor 0.75 for scale 1** (→ 1200 × 630), **1.5 for scale 2** (→ 2400 × 1260).
   * Init script, on the server's origin only:
     * `halugraph.theme` = `dark`
     * `halugraph.tutorial.v1` = `dismissed`
     * `halugraph.graph.minimap` = `0`
     * `halugraph.graph.thumbnails` = `1`
   * **Offline everywhere.** `context.route('**/*')` aborts every request whose origin is not the server's, in every
     environment, so a local run behaves like the release's `--network none`. The blocked URLs (first 20) go into
     the facts.
2. **Open:** `goto(url)`; wait for `__halugraph.store.getState().ready === true` (20 s), then `document.fonts.ready`;
   settle 400 ms.
3. **Panels and graph:**
   * `workbench.showPanel('library')`, `('inspector')`, `('history')`;
   * `workbench.openGraph('examples/sketch-to-app')`;
   * wait for `[data-tour="graph:<g>"] [data-testid="graph-canvas"] .react-flow__node`;
   * `setSelection({ graph, nodes: ['app'], edges: [] })`.
4. **Make room:** drag each horizontal dockview sash (`.dv-sash`, wider than tall) to 4 px above the viewport's bottom
   edge. These are the one under the graph editor and the one between the Inspector and the Preview; dockview keeps
   each zone's minimum height.
5. **Fit:** click `[data-tour="graph:<g>"] .react-flow__controls-fitview`, settle 700 ms, then wait for the pictures:
   * only `<img>` elements whose box intersects the viewport, for at most 5 s in all;
   * the UI loads some images lazily (`loading="lazy"`), and those off screen never load, so they are not waited for;
   * images still loading after 5 s are listed in the facts (`imagesPending`), and the shot goes on;
   * then two animation frames.
6. **Checks (any failure → exit 1, no picture written):**
   * the graph canvas is at least 900 × 550 CSS px;
   * its `.react-flow__node` count equals the graph's node count in the UI store;
   * every node box lies inside the canvas;
   * the viewport zoom is at least 0.5;
   * the Inspector shows the selected node;
   * no `pageerror` event. Console errors are recorded in the facts only.
7. **Fonts:** through a CDP session, `CSS.getPlatformFontsForNode` on the selected node's title and on the
   Inspector's first paragraph. The font families actually used, with their glyph counts, go into the facts. The UI
   asks for Inter, then system fonts (`src/ui/theme.ts`); the image has only the fonts Playwright's dependencies
   install.
8. **Shoot:** `page.screenshot({ type: 'png', scale: 'device', animations: 'disabled', caret: 'hide' })`. The script
   checks the result's signature and IHDR against the scale's size; this self-check is six lines, its own. Then:
   * `--out`: writes the file; `shot.json` holds the scale-1 facts, with the scale-2 facts as `x2`;
   * `--stdout`: writes the bytes to stdout, then the facts line to stderr.
   * In both modes it prints `og-shot: wrote editor.png (1200×630, <bytes> bytes, <n> nodes, zoom <z>)` (at scale 2
     `editor@2x.png (2400×1260, …)`) to stderr.
   * **The facts:** `{graph, select, scale, nodes, zoom, canvas, bounds, viewport, deviceScaleFactor, png: {width,
     height, bytes}, fonts, blocked, imagesPending, consoleErrors, playwright, browser, ms, serverPid?, browserPid}`.
     `canvas` is the graph canvas's box `{x, y, width, height}` and `bounds` the nodes' union box, both in CSS px of
     the viewport, so a test can see that the fitted graph is centred and fills the canvas.

**Exit codes.** 0 = written; 1 = failed (`og-shot: <reason>` on stderr); 2 = usage (no mode or both, a `--scale`
other than 1 or 2, a `--timeout-ms` under 1000, a `--url` that is not http(s)), before anything starts.

**Determinism.** The pixels differ between runs: the commit hash in the status bar, the History date, and the fonts,
which are whatever the machine has (the image's fonts on ornio, the developer's locally). Tests check structure,
never bytes.

**Why this graph and this scale.**
* **The scale.** At 1200 × 630 and DSF 1, the fixed side panels (260 + 330 px) leave a 610 × 285 canvas.
  At 1600 × 840 and DSF 0.75:
  * the output is still exactly 1200 × 630;
  * the canvas is 1010 × 616 after step 4;
  * the 13 px UI text lands at about 10 px: legible on the landing page. Preview cards show the picture about 500 px
    wide, where shapes and colours carry it.
  * DSF 1.5 renders the same layout at twice the pixels for the landing page's `srcset`.
* **The graph.** The examples with the most nodes fit only small:
  * `examples/synth` (10 nodes, 1900 px wide) fits at zoom 0.40;
  * `examples/audio-visualizer` (8 nodes) at 0.48.

  `examples/sketch-to-app` fits at **0.60**. One picture shows the whole idea:
  * nodes and coloured wires;
  * plain-words actions;
  * the App node holding a hand-drawn sketch, visible on the node and in the Inspector's Attachments;
  * the Library and the Inspector.
* **The bottom panel.** History stands in for Problems, which shows the starter `main.yml`'s "Output node app has no
  incoming wires" warning.
* **If the release renames this graph,** the e2e test fails first; the release then falls back (below).

**Local use (development).**
* `npm run build`, then `node deploy/workspace/og-shot.mjs --out /tmp/og`. It uses the repository's Playwright and
  Chromium.
* Then `halugraph-cloud dev --og-dir /tmp/og` shows the picture on the landing page.

#### The release step (in `release.sh`, after the smoke test, before the tag and the `mv`)

**Shape.**
* `release.sh` now requires `deploy/workspace/og-shot.mjs` among the build files of step 1.
* It reads `previous=$(readlink "$CURRENT")` before this step, and step 5 reuses it.
* **The whole step is one function**, called as
  `og_step "$candidate" "$tmp" "$tmp/og" || og_fallback "$tmp/og" "$previous" || die "cannot write $tmp/og/source"`.
  * Under `set -e`, a function called on the left of `||` runs with errexit **off**. So every command in `og_step`
    and its helpers (`og_shoot`, `og_capture`, `og_png_ok`, `og_finish`) ends in `|| return 1` (`|| true` where a
    failure does not matter); `scripts/deploy-blocks.test.ts` checks each such line.
  * Any failure in it falls back, and nothing in it can stop the release.
* It prints `release: og: taking the editor screenshot (up to 9 min)` before it starts: the worst case, both runs
  to their host limit plus `timeout`'s 30 s kill grace each (300 + 30 + 180 + 30 s).

**1. Folders, root-owned only.**
* `og_work="$RELEASES/.$name.og"`: `rm -rf`, then `install -d -m 0700`. It is never mounted into a container. Each
  scale works in its own `0700` subfolder (`$og_work/1`, `$og_work/2`).
* `$tmp/og`: `rm -rf`, then `install -d -m 0700`. Its modes are set at the end.

**2. The screenshot container, once per scale** (`og_shoot <image> <og-shot.mjs on the host> <scale> <work dir>`). The
smoke container's flags plus `--init`, `--shm-size 256m`, a name and **one read-only mount**. No host folder is
writable from inside:

```sh
_og_container="hlg-og-$$-$_og_scale"
docker rm -f "$_og_container" >/dev/null 2>&1 || true
og_capture "$_og_dir" timeout -k 30 "$_og_limit" docker run --rm --name "$_og_container" --runtime runc --init \
  --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m --shm-size 256m --user 65534:65534 \
  --cap-drop ALL --security-opt no-new-privileges=true --pids-limit 1024 --memory 2g --env HOME=/tmp \
  --mount "type=bind,source=$2,target=/og/og-shot.mjs,readonly" \
  "$1" node /og/og-shot.mjs --stdout --scale "$_og_scale" --timeout-ms "$_og_ms" \
  --halugraph /opt/halugraph/bin/halugraph.js --playwright /usr/local/lib/node_modules/@playwright/test || return 1
docker rm -f "$_og_container" >/dev/null 2>&1 || true
```

* `$1` is the candidate image and `$2` the copy's own `deploy/workspace/og-shot.mjs` (`$tmp/deploy/workspace/og-shot.mjs`).

* **`og_capture <dir> <command…>`** runs the command with stdout capped into `<dir>/png` and stderr capped into
  `<dir>/log`, and records the exit status in `<dir>/status`:

  ```sh
  { { "$@" 2>&1 1>&3 3>&-; echo $? >"$_d/status"; } | head -c 65536 >"$_d/log"; } 3>&1 | head -c "$_cap" >"$_d/png"
  ```

  * The caps are the scale's limit plus one byte for the picture, and 64 KiB for the log.
  * A runaway stream ends the container through SIGPIPE, and its oversize picture is refused.
* **Streaming instead of a mount.**
  * No host folder is owned by the container's user, so no other process running as nobody can swap a file between
    the checks and the copy.
  * It also works when dockerd remaps user namespaces.
* **Time.** The host enforces it: `timeout -k 30` with 300 s for scale 1 and 180 s for scale 2. `docker run`
  forwards the SIGTERM to the container, where `--init` passes it on. `docker rm -f` by name then removes a container
  whose client was killed, or that dockerd left behind. og-shot's own limit, `--timeout-ms` set 30 s below the host's
  (`_og_ms`), ends it first in the normal case, with its server and browser stopped cleanly. The limits are the
  constants `OG_LIMIT_1=300` and `OG_LIMIT_2=180` at the top of `release.sh` (the stub tests rewrite them).
* **Offline:** `--network none` keeps loopback, so Chromium reaches the server on 127.0.0.1.
* **Unprivileged:** nobody, no capabilities, `no-new-privileges`. Playwright starts Chromium with `--no-sandbox`, as in
  the smoke test.
* **Read-only:** the only writable place is the tmpfs `/tmp`.
* **`--mount`, not `-v`:** paths with `:` stay unambiguous. `$RELEASES` is fixed and `$name` is validated, so no
  comma reaches the CSV. The container name uses `$$`, not `$name`, because a release name may contain `+`, which
  Docker refuses in names.
* **The image:** its own `/opt/halugraph` (the release's `dist/ui`, `templates/project`), its own Node and its own
  Chromium (Playwright 1.63 in `/opt/ms-playwright`).
* The prototype on the development machine took about 0.5 s for the server and 2.5 s for each shot.

**3. Accept, or fall back.** All in `sh`, on root-owned files the container never had access to.
* `og_png_ok <file> <width> <height> <max>` accepts a picture when:
  * it is a regular file, not a symbolic link;
  * it is 1024 B to `<max>` (`wc -c`);
  * `od -An -tx1 -N24` equals the PNG signature, the IHDR chunk header and the width and height
    (`89504e470d0a1a0a0000000d49484452`, then the two sizes as 8 hex digits each: `000004b000000276` for
    1200 × 630, `00000960000004ec` for 2400 × 1260).
* **Scale 1 exits 0 (`<dir>/status`) and its picture passes** → `mv` to `$tmp/og/editor.png`; `og/source` = `shot`.
  * Then scale 2 runs the same way. If it passes, it becomes `og/editor@2x.png`. If not, the release prints
    `release: og: warning: no 2× picture — the landing page uses the 1200 × 630 one` and goes on.
  * The scale-1 facts line (the last `og-shot: facts <JSON>` of its log), with everything but printable ASCII removed
    and cut to 4 KiB, becomes `og/shot.json`.
  * Output: `release: og: editor screenshot taken (<bytes> bytes)`. Above 300 000 bytes it adds
    `release: og: warning: the picture is <bytes> bytes; WhatsApp shows no picture above about 300 KB`.
* **Otherwise (`og_fallback`), if the previous release's `og/editor.png` passes** → copy it, with its `editor@2x.png`
  if that passes too, and its `shot.json`. `og/source` = `previous <name>`, where `<name>` is the release that took
  the shot: an inherited `previous X` stays `previous X`.
  Output: `release: warning: the editor screenshot failed — link previews keep the picture of <name>`.
* **Otherwise** → no picture; `og/source` = `none`.
  Output: `release: warning: the editor screenshot failed and no earlier release has one — link previews have no
  picture until a shot succeeds (release.sh --og <name>)`.
* `og_fallback` also guards each command (`|| true`). When copying the previous picture fails, it removes what it
  copied and leaves `og/source` = `none`, with the output `release: warning: the editor screenshot failed and the
  picture of <previous> could not be copied — link previews have no picture until a shot succeeds (release.sh --og
  <name>)`. Only writing `og/source` itself can stop the release (`die "cannot write $tmp/og/source"`), which is the
  same as any other copy failure in step 2.
* After each container, the last 20 lines of its log are printed as `release: og: …`. Each line is cut to 300
  characters, and every byte outside printable ASCII becomes `?`.
* Then (`og_finish`) `rm -rf "$og_work"`, `chown -R root:root "$tmp/og"`, `chmod 0755 "$tmp/og"` and
  `chmod 0644 "$tmp/og"/*`. `og_fallback` removes the work folder and the half-made `og/` first, and sets the same
  owner and modes at its end.

**Re-shooting an installed release: `release.sh --og <name>`.**
* **What it checks:** root; a valid name; the folder `$RELEASES/<name>` exists, with `deploy/workspace/og-shot.mjs`
  (older releases have none: refused); the image `halugraph-workspace:<name>` exists.
* **What it does:** runs `og_step` with that image and that release's script into `$RELEASES/<name>/og.new`.
* **On success:** it swaps `og.new` for `og` (`mv -T` the old one to `og.old`, `mv -T` the new one in, remove the
  old) and prints `release: og: <release folder>/og replaced`. If `<name>` is current, it then restarts
  `halugraph-gateway.service` only and checks `/_/health`.
* **On failure:** it removes `og.new` and its work folder, changes nothing else and exits 1 (`release: the editor
  screenshot failed — <release folder>/og is unchanged`). Here the operator asked for a picture, so a failure is an
  error. There is no fallback in this mode.
* The new picture has a new hash, so caches fetch it. The old URL answers 302 to it.

**Why a failed shot does not fail the release.**
* The picture is cosmetic, and a release often carries a fix that must not wait for it.
* The browsers are already gated by the smoke test. What remains is the editor flow, which the e2e test catches before
  a release, or a timeout on a loaded build machine.
* **Nothing hides the failure:** the release says so, `og/source` records it, and `doctor` warns until a shot
  succeeds.
* **The fallback is the previous release's picture.** It is still the real editor, at most a few releases old, and
  its URL does not change.
* **`release.sh --og` repairs it** without a new release.
* **There is no committed fallback picture.** It would go stale silently, which is exactly what the picture exists to
  avoid. With nothing earlier, the pages leave the picture out.

**Storage, retention, rollback.**
* `og/editor.png`, `og/editor@2x.png`, `og/shot.json` and `og/source` live in the release folder
  `/opt/halugraph/releases/<name>/og/`, root-owned, 0644 in a 0755 folder.
* They are kept exactly as long as the release is: `release.sh` deletes no release.
* `--rollback` changes nothing about them. The gateway restarts on the rolled-back release, reads its `og/`, and
  serves that release's picture under its hash.
* Nothing goes to `data_dir`.

#### doctor

| id | checks | result |
|---|---|---|
| `og-file` | `<app>/og/`: `editor.png`, `editor@2x.png`, `shot.json`, `source` (`<app>` = the release doctor runs from) | **pass:** `source` = `shot`, a 1200 × 630 PNG ≤ 4 MiB (read without following a link, sized by `sniffAsset`, as the gateway accepts it) and a 2400 × 1260 one; the detail names the sizes and the fonts of `shot.json`.<br>**warn:** no picture — no `og/`, `source` = `none`, no `editor.png`, or one the gateway refuses ("link previews and the landing page have no picture (…)"; fix: `sudo sh /opt/halugraph/current/deploy/ornio/release.sh --og <V>`).<br>**warn:** `previous <name>` ("the screenshot is <name>'s: this release's screenshot step failed"; same fix); any other `source` value (same fix).<br>**warn:** larger than 300 000 bytes ("WhatsApp shows no picture above about 300 KB").<br>**warn:** no `editor@2x.png`, or one the gateway skips ("high-density screens get the 1× picture"; same fix).<br>**fail:** `<app>` not traversable by others (`o+x`); `og/` not a root-owned folder, group- or other-writable, or not `o+x`; one of the four files not a regular root-owned file, group- or other-writable, or not readable by others (`o+r`) — the gateway reads them as another user (fix: `chown -R root:root <og> && chmod 0755 <app> <og> && chmod 0644 <og>/*`). |
| `e2e-public` | `GET <P>/` without a cookie, through Cloudflare | 200; no `x-robots-tag`; `<link rel="canonical" href="<P>/">`; no `<script` but exactly one `type="application/ld+json"` block (none fails too: the gateway did not write it, or a rewrite stripped it); no `/cdn-cgi/` (a Cloudflare feature injects into the page: the fix names the §13.9 "off" list); when `og-file` found a picture, an `og:image` of the form `<P>/_/og/editor-<16 hex>.png` (none: restart the gateway, its journal names why it skipped the picture). |
| | `GET /robots.txt` | **evaluated, not compared** (`robotsVerdict`, RFC 9309: the groups for an agent merge, else `*`'s; the longest match wins; Allow wins a tie). For `*`, Googlebot, Twitterbot, LinkedInBot, Slackbot-LinkExpanding, facebookexternalhit and Discordbot (`ROBOTS_AGENTS`): `/` and the og URL are allowed, and `/_/api/me` is disallowed. A `Sitemap: <P>/sitemap.xml` line is present. Lines the gateway did not write are named in the detail (at most 8); they are not a warning, because they are the owner's choice. |
| | `GET /sitemap.xml` | 200, lists `<P>/`. |
| | `/_/health` | carries `x-robots-tag: noindex, nofollow`, so the default deny survives Apache and Cloudflare. |
| `e2e-og` | the landing page's `og:image` URL, fetched twice | 200; `image/png`; `sniffAsset` finds 1200 × 630; `cache-control` contains `immutable`; `cross-origin-resource-policy: cross-origin`; no `x-robots-tag`.<br>**warn:** its hash is not the start of the SHA-256 of `<app>/og/editor.png` ("the gateway serves another picture than this release holds"; fix: `sudo systemctl restart halugraph-gateway.service`).<br>**warn:** the second fetch is not a Cloudflare `HIT` (fix: add `halugraph.com/_/og/*` to the cache rule's exceptions, §13.9).<br>**skipped:** `og-file` found no picture, or the landing page names no `og:image` (`e2e-public` says why). |
| `e2e-preview` (extended) | a random preview host's `/`, then its `/robots.txt` | `/` reaches the gateway: 401 (no cookie, §13.7), or 404 from a gateway before owner-only previews. robots.txt: 200, and `robotsVerdict` disallows `/` for `*`, also with Cloudflare's managed groups in front (fail fix: restart the gateway if it runs an older release, else remove the rule in front of it that replaces or extends the preview hosts' robots.txt). |

* The URL comes from what the gateway serves, not from doctor's own build: doctor may run from another build than
  the gateway's.
* `DoctorDeps` gains an optional `readBytes(file, maxBytes)` and an optional `appRoot` (the release whose `og/` is
  checked), which is additive. By default `readBytes` (`readBytesNoFollow`) opens the file with
  `O_RDONLY | O_NOFOLLOW` and refuses anything but a regular file.
* `doctor --json` adds the fact `og: {source, bytes, bytes2x?, fonts?, cfCacheStatus}`. `fonts` comes from
  `og/shot.json`, read best effort.

#### Not in this version

* **Screenshots:**
  * a light-theme screenshot or `<picture>` per colour scheme (one dark picture serves both);
  * a composed card with text drawn over the screenshot (the title tags carry the words);
  * screenshots from Firefox or WebKit;
  * JPEG pictures (only if a PNG ever passes the 300 KB warning);
  * Inter in the workspace image (`fonts-inter`), if the first release's picture shows a poor fallback font;
  * keeping older pictures: their URLs get a 302.
* **Pages and accounts:**
  * other languages (`hreflang`);
  * public profile or project pages: everything under `/<login>/` stays private;
  * `twitter:site` and social accounts;
  * analytics;
  * search-console verification tags (the owner can use a DNS TXT record instead).
* **Crawlers:** `llms.txt` and per-crawler rules (Cloudflare's AI-crawler settings are the owner's choice).
* **Caching:** a cached landing page (it depends on the session cookie and stays `no-store`).
* **Theme colour for Discord:** Discord uses the first `theme-color` (`#1e1e1e`) as its embed stripe. Changing that
  would mean an extra tag that browsers might also apply. §13.12 records what Discord shows.
* **Link previews of preview links:** a preview opens only for its owner (§13.7); a card for an app is Publish's.

### 13.15 Project archives (.zip) *(M7, zip — implemented; first deployment pending)*

A user can **download** a project as a `.zip` and make a **new project from a .zip**. Both exist in cloud mode
only; local mode has neither (unpack a `.zip` yourself and run `halugraph <folder>`; zip a folder with your
system's tools).

* **Download .zip:** the dashboard's project ⋮ menu (**Download .zip…**) and the hosted project page's **File →
  Download project as .zip…** open the same dialog. The `.zip` holds the project's files as git sees them and, by
  default, its history: the `.git` folder without hooks, with its settings reduced to remotes and branches.
* **New project from a .zip:** the dashboard's New project → **Start from** → **Upload a .zip**. There is no upload
  into an existing project.
* **Security stance** (§13 invariants hold):
  * The gateway never parses a `.zip`. A download streams from the workspace to its owner's browser as an
    attachment (`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy:
    sandbox; default-src 'none'`), so its bytes never render on the main origin. An upload streams from the browser
    into the owner's workspace, where it is parsed — as **hostile**, whoever uploads it.
  * An uploaded `.git` is never used as a repository, and no file of it is read as configuration.
  * A downloaded `.git` carries no hooks and a configuration rewritten from an allowlist, so nothing the workspace
    wrote into `.git` runs on the user's computer through git (*What a download holds*). The project's own files — scripts, agent
    settings — are the user's, as with Push; the dialog names agent files that differ from halugraph's own.
  * Every git of an import runs under a memory cap as the out-of-memory killer's first pick, and an import never
    writes ignored files (*Ignored files are not written*).
  * A project whose agent files differ from halugraph's own is announced at upload (a warning), in the download
    dialog, and — for a project imported that way — in the hosted launcher (§11.6). The check is a hint, not a
    boundary: matching agent files do not make a `.zip` safe (*Agent files*).
* **Code:** the codec `src/cloud/zip/` (`write.ts`, `read.ts`, `extract.ts`, `names.ts`, `format.ts`, `crc32.ts`);
  the supervisor's side `src/cloud/workspace/projectZip.ts` (download), `zipImport.ts` (upload), `agentFiles.ts`,
  `gitExec.ts` `cappedGit`; the gateway's `src/cloud/gateway/zipRoutes.ts`; pure rules `src/shared/zipRules.ts`,
  sentences `src/shared/zipText.ts`, types `src/shared/cloudApi.ts`.

#### Download .zip

* **The dialog** (`ZipDownloadDialog`, `zip-download-dialog`; title "Download <slug> as .zip" in the dashboard,
  "Download project as .zip" on the project page):
  1. On the project page it first flushes pending edits. With unsaved edits it asks: "You have unsaved changes.
     The .zip holds what is saved." with **Cancel** · **Download saved files** · **Save and download** (`file.save`,
     stopping when anything is still unsaved: Push's `saveFirst`). After the session ended it is refused (§13.6
     item 3).
  2. It calls the check (`POST /_/api/projects/<slug>/download/check`; on the project page the slug comes from
     the page, `pageProject()`). Meanwhile an indeterminate bar with "Counting files…" — in the dashboard "Starting
     your workspace…" while `GET /_/api/me` says the workspace is not running (the check starts it). Then:
     * "The .zip holds your project's files except what git ignores (node_modules, builds, runtime files)."
     * The checkbox **Include history (.git)** (`zip-history`), checked by default, with the helper text "Every
       commit, branch and tag — also commits you undid (amend, reset). The .zip is a complete git repository,
       without hooks and with only its remotes and branch settings (passwords and tokens in remote addresses are
       removed)."
       When the history is unavailable it is unchecked and disabled, and the helper says why:

       | `historyProblem` | text |
       |---|---|
       | `no-git` | "This project has no git repository." |
       | `nested` | "This project is part of a larger repository; its history cannot be taken on its own." |
       | `gitfile` | "This project's history is stored outside its folder (a worktree or a submodule)." |
       | `alternates` | "This project's repository borrows objects from another repository." |
       | `outside` | "This project's .git folder is a link." |
       | `reftable` | "This project's repository uses the reftable format, which halugraph cannot pack yet." |
       | `git-metadata` | "This project's git metadata (references, index and logs) is too large to download with its history." |

     * The size before compression: "143 files · 12.3 MB", with history "143 files · 12.3 MB + history 2 274 files
       · 35.7 MB" (`zip-size`). A count past the limit reads "more than 200 000 files". Sizes are decimal MB / GB
       with one decimal.
     * When `skippedCount > 0` (`zip-skipped`): "Not in the .zip (<n>):" and the list (each path escaped, one code
       span, then "and N more"), each with its reason: `nested-repository` "a git repository of its own — push it
       separately"; `special-file` "not a regular file"; `unsafe-name` "its name cannot be unpacked safely on other
       systems".
     * When `windowsNames > 0`: "<n> files have names Windows cannot store (such as `a:b` or `con.txt`). Unpacked
       on Windows, they are skipped or refused." (`zip-windows-names`; one: "1 file has a name Windows cannot store
       (…). Unpacked on Windows, it is skipped or refused.")
     * When `reflogsOmitted` and the history is checked: "The undo log of branch moves (reflog) is too large and is
       left out; commits, branches and tags are complete."
     * Over the limit for the chosen setting: "Too large: a download holds at most 200 000 files and 2 GB." with
       **Download** disabled (`zip-too-large`); when only the history makes it too large, also "Without history it
       fits."
     * When `agentFiles` is present (count > 0), a warning (`zip-agent-files`): "<n> agent files differ from
       halugraph's own: <up to 5 paths, each escaped, one code span>[, and N more]. They decide what an agent may run
       without asking — on your computer too, once you trust the unpacked folder." (one: "1 agent file differs …";
       the download holds them either way: they are the project's own files.)
     * "To unpack it on Windows, extract it into a short folder such as C:\p — Windows refuses paths over 260
       characters."
     * **Cancel** · **Download** (primary, `zip-download-button`).
  3. **Download** sends `POST /_/api/projects/<slug>/download {history}` and gets `{url, file}`. The page clicks a
     detached `<a download href="<url>">`, taking `url` only when it starts with `/_/api/downloads/` and resolving it
     on the page's origin. It is a browser download, never `fetch` + Blob: the page holds nothing. The dialog closes
     with the info toast "Downloading <file> — your browser saves it." A refusal stays in the dialog (`zip-error`)
     with the gateway's message and hint — each shown as a sentence: the first letter upper-cased, a final period
     added when it has none —, and the choice is kept: `zip-too-large`, `history-unavailable`, `busy` ("another
     download is still running — try again when it is done"; the site's 6 streams taken: "halugraph is busy with
     other downloads — try again in a minute"), 429 "Too many downloads — try again in <n> minutes." or "Your
     downloads for today are used up (<limit> GB a day) — try again in <n> hours.", 503 "Your workspace is starting
     — try again in a moment.", 503 `outdated`, 504 "Counting the files took too long — try again." A download the
     budget runs out of while it streams is cut; the browser reports it as failed (docs/user says why).
* **API** (JSON with §13.3's request checks unless said otherwise; types in `src/shared/cloudApi.ts`):

  | route | does |
  |---|---|
  | `POST /_/api/projects/<slug>/download/check {}` | → 200 `CloudZipCheckResponse` `{file, tree: {entries, bytes}, history: {entries, bytes} \| null, historyProblem?, reflogsOmitted?, skipped?, skippedCount?, windowsNames?, agentFiles?, limits}`. The workspace is made ready as for any dashboard action (`readySupervisor`, 30 s; past that 503 "your workspace is starting — try again in a moment"); the project server need not run. 404 no such project; 503 `outdated` (the supervisor has no zip routes); 502 an invalid answer; 504 after the gateway's 95 s. The gateway keeps the newest checked answer per user and project id for 10 minutes (in memory; `ZIP_STREAM_LIMITS.checkReuseMs`) for the mint. `no-store` |
  | `POST /_/api/projects/<slug>/download {history}` | `history` a boolean (else 400). In order: (1) the user's check of this project from the last 10 minutes — none (or a gateway restart) → the check runs now, under the check route's rules —, and the limits applied by the gateway to its numbers (409 `zip-too-large` / `history-unavailable`, in the gateway's words); (2) the stream slots (409 `busy`); (3) `download-bytes` must hold the check's size in MB (`tree.bytes`, plus `history.bytes` with history), at most its capacity — **checked, not taken** (`peek`) —, and then one token of the user's `download` bucket is taken (the budget is peeked first, so a budget refusal costs no download token); either short → 429 `cloud-rate-limited` with `Retry-After`; (4) the audit start line (a failed write → 503 `audit-failed`; the `download` token of step 3 stays taken, as for Publish). → 200 `{url, file}`, `no-store`, `url` = `/_/api/downloads/<token>` |
  | `GET /_/api/downloads/<token>` | the `.zip`, streamed from the workspace. A navigation from the page: §13.3's checks of a `/_/api/` GET apply, so a cross-site navigation is refused. The token: 32 random bytes in base64url, single use, valid for 60 s, bound to the user, the session, the project id, `history` and the file name (fixed at the mint). Another session, or a used, expired, unknown or malformed token, or a project no longer there → 404 `{error:'this download link has expired', hint:'Start the download again.'}`. Slots full → 409 `busy` (the token is not spent). `HEAD` or another method → 405. The answer: `200`, the gateway's base headers, `Content-Type: application/zip`, `Content-Disposition: attachment; filename="<stem>.zip"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, no `Content-Length`; the headers are sent at once, before the first byte of the `.zip` |

  * **The file name** is the gateway's, never the workspace's: `<stem>.zip`, `<stem>` = `<slug part>-<yyyymmdd>-<hhmm>`
    from the gateway's clock in UTC, the slug part being the slug cut to 32 characters with a trailing `-` removed
    (`ZIP_STEM_RE` = `^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?-[0-9]{8}-[0-9]{4}$`). Slugs are ASCII (§13.2), so the
    header needs no `filename*`.
  * **Tokens in the path:** Apache and Cloudflare may log it; a logged token is worthless (single use, 60 s,
    the session). The gateway's journal and its `request-refused` lines write `/_/api/downloads/…`.
* **The gateway does not parse the `.zip`.** It checks: status 200 and exactly `application/zip` before the browser's
  headers are sent (else 502 JSON); at most the content limit + 512 MiB of bytes (headers, descriptors and the central directory of up to 200 000 entries take up to ~430 MB); silence — no upstream byte
  for 120 s **while the browser side accepts data**; too slow — fewer than 32 MiB sent to the browser in a 10-minute
  period, counted from the first byte (a download that ends sooner is never measured); at most 6 hours; the budget —
  see below. Each of these cuts it. An upstream failure after the first byte destroys the browser's response (no
  clean chunked end: browsers report a failed download), and the end record is written last, so a cut download is
  never a valid `.zip`. The check's JSON is untrusted: `asZipCheck` keeps only known fields of the right types —
  numbers safe non-negative integers, `historyProblem` and every `why` one of the values above, `skipped` and
  `agentFiles.changed` at most 20 paths of at most 1024 characters. While a stream runs, the gateway records user activity every 60 s (§13.4).
  The workspace's bandwidth caps (§13.4) do not apply: the stream is host ↔ workspace traffic.
* **Slots and budget** (`ZIP_STREAM_LIMITS`): at most 2 streams per user and 6 in all; 20 downloads an hour
  (bucket `download`, burst 20). The bucket `download-bytes` holds `download_gb_per_day` × 1000 MB, refilled evenly
  over 24 hours. The mint only **checks** it (`RateLimiter.peek`: it must hold min(the check's size, its capacity)).
  The stream **charges** it with what it sends: each time another 64 MiB reached the browser, 64 MiB (67.108864 MB)
  are taken unconditionally (`RateLimiter.charge`, a debt allowed), and the rest when the stream ends, however it
  ends. A charge that leaves the bucket below zero cuts the download (`cut (…, budget)`), so a day's downloads pass
  the budget by at most 64 MiB per stream — whatever sizes the workspace reports, and a broken download costs only
  what it sent. Holding a slot with a slow reader costs at least 32 MiB every 10 minutes (about 4.8 GB a day). Kept
  in memory: a gateway restart forgets them.
* **In the workspace** (`SupervisorClient.zipProbe` / `zipCheck` / `zip`). Both project routes run git with the
  workspace's environment (the user's repository and configuration) plus `-c core.fsmonitor=false
  -c core.hooksPath=/dev/null -c core.quotePath=false`.
  * `GET /control/zip` → `{zip: 1}` (a supervisor without it answers 404 → `outdated`).
  * `POST /control/projects/<slug>/zip/check {}` → the check.
  * `POST /control/projects/<slug>/zip {history, folder}` streams the `.zip`. `folder` is the gateway's stem and
    must match `ZIP_STEM_RE` (else 400). It answers the headers and the top folder at once (*Order* below), then streams like
    `/bundle`: backpressure, and the reading stops when the gateway's request closes. Refusals before the first
    byte are JSON (≤ 1 MiB), in this order: 404, 409 `busy` (more than 2 streams), 409 `history-unavailable`. A
    limit passed while streaming cuts it.
  * The stream does not take the project's lock (a download never holds up a start or a rename). Each slug has an
    `AbortController` for its streams: the rename and trash routes abort them first, which cuts the downloads
    (audit `failed (project changed)`). A stream takes its slot and registers its `AbortController` **before** the
    history check (`historyProblemOf`) awaits: two requests inside that check fill both slots (a third → 409
    `busy`), and a rename or trash meanwhile cuts the download even before its first byte — the supervisor closes
    the connection without an answer (what the check saw of a folder that moved says nothing); so does a gateway
    request that closes meanwhile. The gateway's rename and trash routes mark the project's running downloads
    before they ask the workspace (`markZipStreamsChanged`, `ServicesState.zipStreams`), so a stream the workspace
    cuts for them is audited `project changed` although the profile changes only afterwards; a rename or trash the
    workspace refuses clears the marks it set, so a later, unrelated failure is audited `upstream` again.
* **Audit:** `project-downloaded`, target the slug, reason `started (with history)` / `started (without history)`
  written before the token is given (a failed write refuses), then when the stream ends `done (…, <n> bytes)`,
  `cut (…, browser | slow | silent | too long | budget)` or `failed (…, upstream | project changed)`. A download
  that fails before its first byte — the workspace refused it, answered something else than a `.zip`, or cut it
  during its history check — is audited `failed (…, project changed)` when a rename or trash marked it
  (`zipRoutes.ts`), else `failed (…, upstream)`, and the browser gets the refusal as JSON (no `.zip` headers were
  sent yet). A token never used leaves only the start line.

#### What a download holds (`projectZip.ts`)

* **One top-level folder** `<stem>/` (the file name without `.zip`): unpacking never scatters files or overwrites a
  folder named like the project.
* **The working tree as git sees it.** Two listings in the project folder:
  * `git ls-files -z -s`: tracked paths with their index mode;
  * `git ls-files -z --others --exclude-standard`: untracked paths git does not ignore.

  A nested project (§2.2) lists only itself. What the project ignores is never included: `node_modules/`,
  `agents/compiles/build/`, `agents/tmp/*`, `util/instance.json`, `util/*.sock`, an ignored `.env`.
* **Each listed path** is checked from the project root down: every folder component is `lstat`ed (once per folder
  per pass), then the path itself. The root's own ancestors are not examined.
  * a folder component that is a link → the path is skipped (a link to a folder is itself stored as a link, and git
    never lists below it);
  * gone (`ENOENT`, `ENOTDIR`) → skipped silently (deleted meanwhile);
  * a folder that git lists (an untracked nested repository `sub/`, a gitlink of mode 160000) → skipped and listed
    (`nested-repository`);
  * a regular file → a file entry, **executable** when its index mode is 100755 or any execute bit is set;
  * a symbolic link → a link entry holding its target, never followed;
  * anything else (FIFO, socket, device) → skipped and listed (`special-file`);
  * a name that fails a `name-*` rule (*Reading* below: a `\`, a control character, a `.` / `..` segment, a `.git`
    alias, too long …) — checked as `<stem>/<path>` with the longest stem (`NAME_CHECK_STEM`, 46 characters), as the
    writer checks it, so a path that passes here passes the writer —, a path with a `.git` segment (a crafted index
    can track `.git/hooks/post-checkout`: only the history's allowlist writes into a `.git`), or a name that is not
    UTF-8 → skipped and listed (`unsafe-name`).

  Names Windows cannot hold (`a:b`, `con.txt`, a trailing dot or space) are written: they are real files here, as an upload writes them;
  checked below the top folder, a top-level `a:b` is no drive (*Reading*, names). `windowsNames` counts them.
  `skipped` holds at most 20 `{path, why}` in path order, `skippedCount` the total.
* **Without a repository** (the folder is in no git work tree, or git refuses it): the untracked listing runs
  against an empty temporary repository (`git --git-dir=<tmp> --work-tree=<project> ls-files -z --others
  --exclude-standard`), removed afterwards, so the project's own `.gitignore` files decide as git would. History:
  `no-git`.
* **History** (`history: true`, the default): the repository's `.git` folder. Offered only when `.git` is a real
  folder at the project's root and the repository's top level is the project folder; otherwise `historyProblem`
  says why:

  | `historyProblem` | when |
  |---|---|
  | `no-git` | no repository |
  | `nested` | the project lies inside a larger repository (§2.2) |
  | `gitfile` | `.git` is a file (a worktree or a submodule) |
  | `alternates` | `.git/objects/info/alternates` exists |
  | `outside` | `.git`, `.git/objects` or `.git/refs` is a link |
  | `reftable` | `.git/reftable/` exists |
  | `git-metadata` | the snapshot of `.git` passes 64 MiB even without the reflogs (*A consistent history while git works*, step 1) |

  **What of `.git` goes in — an allowlist** (everything else is left out):

  | taken | how |
  |---|---|
  | `HEAD`, `packed-refs`, `refs/**`, `index`, `shallow`, `logs/**` | as they are (the snapshot below); `index` is left out when it names a path git must not write, a path that is not UTF-8 or a path below a link, or git cannot read it (*A consistent history*, step 2) — `git reset` in the unpacked folder rebuilds one |
  | `ORIG_HEAD`, `MERGE_HEAD`, `MERGE_MSG`, `MERGE_MODE` | as they are: a merge in progress can be finished on the user's computer |
  | `info/exclude`, `info/attributes` | as they are |
  | `objects/**` | as they are (also `.keep`, `.promisor`, `.mtimes`), except temporary files (`objects/pack/tmp_*`, `objects/tmp_*`, `objects/incoming-*`) and git's derived caches (`objects/info/commit-graph`, `objects/info/commit-graphs/`, `objects/info/packs`, `objects/pack/multi-pack-index*`, `objects/pack/*.bitmap`, `objects/pack/*.rev`) |
  | `config` | **rewritten** (below), never copied |

  Never in the `.zip`, among the rest: `hooks/` (every hook, also `*.sample`), `config.worktree`, `modules/`
  (submodules' repositories, with their own configuration and hooks), `worktrees/`, `rebase-merge/`,
  `rebase-apply/`, `sequencer/` (an unfinished rebase's or cherry-pick's steps can `exec` commands),
  `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `BISECT_*`, `FETCH_HEAD`, `COMMIT_EDITMSG`, `description`, `lfs/`,
  `rr-cache/`, `*.lock`, `gc.pid`, `gc.log`, `fsmonitor--daemon*`, the agent-files record (*Agent files*), sockets, FIFOs,
  links.
* **The configuration** (`.git/config`, ≤ 1 MiB; larger → only the format keys) is read with `git config --file
  .git/config --null --list` (a file given with `--file` never follows `include.path`) and written anew by halugraph
  with exactly these keys, in their order:
  * `core.repositoryformatversion`, `core.filemode`, `core.bare`, `core.logallrefupdates`, `core.symlinks`,
    `core.ignorecase`, `core.precomposeunicode` — the format keys `git init` writes;
  * every `extensions.*` key (git refuses a repository whose extensions it lacks; `objectformat` decides how the
    objects read);
  * per remote: `url` and `pushurl` — kept only for `https://`, `http://`, `ssh://`, `git://` and scp-like
    `[user@]host:path` addresses; an `http(s)://` address loses its user name and password (a token often stands
    there), an `ssh://` address its password; any other form (a local path, `file://`, `ext::`, `fd::`,
    `<transport>::…`) is left out —, `fetch`, `promisor`, `partialclonefilter`;
  * per branch: `remote`, `merge`.

  Section and subsection names and values are quoted and escaped as git reads them; a subsection name holding a
  line break or NUL drops its section. Nothing else survives — no `core.fsmonitor`, `core.hooksPath`,
  `core.sshCommand`, `core.pager`, `core.editor`, `filter.*`, `diff.*`, `include*`, `url.*`, `http.*`,
  `credential.*`, `alias.*`, `submodule.*`, `lfs.*` — so nothing the workspace set runs in the user's git, and no
  password or token in it reaches the `.zip`.
* **Agent files** (*Agent files* below) are checked over the paths the `.zip` will hold (`agentFiles` in the check):
  the dialog names those that differ from halugraph's own. They are the project's files and go into the `.zip` either
  way.

#### A consistent history while git works

No lock is taken: a save, a commit or a compile goes on during a download. The order is fixed:

1. **Snapshot** (into memory, before anything under `objects/` is listed): `HEAD`, `packed-refs`, every file under
   `refs/`, `index`, `shallow`, the rewritten `config`, the merge files and `info/` files of the allowlist, and every
   file under `logs/`, at most 64 MiB together (the listed sizes are added up first: a huge index is never read).
   When the reflogs would pass it, `logs/` is left out (`reflogsOmitted`); when the rest alone passes it, the history
   cannot go in (`zip-too-large`, rule `git-metadata`): the check says so (`history: null`, `historyProblem`
   `git-metadata`) — the dialog offers the download without history, and no size is made up for it —, the mint
   refuses a download with history with the `git-metadata` sentence (409 `zip-too-large`, "the project's git
   metadata (references, index and logs) is too large to download with its history" ·
   "Download it without history."), and a stream that meets it anyway (the metadata grew after the check) is cut.
   git only adds objects, so the snapshot never names an object missing from the `.zip`.

   The files are read **by path** when their turn comes — git replaces `HEAD`, refs, `packed-refs` and `index` by
   rename, so no inode is matched —, opened `O_NOFOLLOW`, a regular file, and where it was asked for
   (`/proc/self/fd` names that path: no link on the way); anything else is left out. The order: the listed loose
   refs, then `packed-refs` (read whether the listing showed it or not: a `pack-refs` meanwhile moves a ref into
   `packed-refs` before it deletes the loose one, so no ref is lost), then `HEAD` — gone or not a regular file cuts
   the download —, then the rest, then `logs/`. The snapshot's `index` is checked in step 2.
2. **Listings:** the working tree (*What a download holds*), then — with history — the index check below, then
   `objects/`. Every listed `.pack` and its `.idx` is opened now (at most 256
   files; beyond that, when streamed): a `repack -d` or `prune-packed` that deletes them leaves them readable.

   **The index** is checked before it goes in (`indexIsSafe`), after the working-tree listing: the check needs the
   links the `.zip` holds. git reads the snapshot's copy — never the live index, which the workspace may have swapped
   back meanwhile — as the index of a scratch repository (`git init --template=` in the workspace repository's object
   format, from `git rev-parse --show-object-format`; removed afterwards), and `git ls-files -z -s` lists its paths
   with their modes. The index is left out when git cannot read it, or when it names a path that is not UTF-8, a
   path git must not write (`gitMustNotWrite`: empty, absolute, a `\`, an empty, `.` or `..` segment, a `.git`
   segment or alias — inside `.git`, or leaving the project) or a path **below a link**: a link the index itself
   tracks (mode 120000) or a link of the working tree the `.zip` holds, whatever the entries' order. Paths are
   compared as the user's file system may see them (`linkKey`, segment by segment): ignoring letter case (upper-,
   then lower-cased: `ß` is `ss`), Unicode form (NFC) and the code points HFS+ ignores, and without trailing dots
   and spaces (Windows). The supervisor's journal says "zip: the index of <folder> names a path git must not write
   (inside .git, below a link, or leaving the project); left out". git checks no path of an index it reads, so
   `git checkout -- .` in the unpacked folder would write `.git/hooks/post-checkout` for an entry inside `.git`; and
   through a link `s → .git`, `git checkout` would write `s/hooks/post-checkout` into `.git` unless the user's git
   stops it (its own check for a path below a link) — a download does not rely on that. Without the index,
   `git status` there shows every file staged as deleted until `git reset` rebuilds it.
3. **Streaming**, in the order below. A loose object that is gone (or no longer the listed file) when its turn comes
   is **regenerated**: `git cat-file --batch` (one process per download, started on first need) gives its type and
   content, and `"<type> <size>\0" + content`, zlib-deflated, is a valid loose object of the same name. A pack that
   is gone or no longer the listed file (beyond the 256 held) cuts the download.

Working-tree files that vanish are skipped (`ENOENT`, `ENOTDIR`). A file that changes is stored as read (the data
descriptor carries its real size and CRC). Any other read error cuts the download; the reason goes to the
supervisor's journal.

#### Order, limits, concurrency

* **Order:** (1) the top folder, sent with the headers at once (a cold first pass over 200 000 entries can approach Cloudflare's 100 s); (2) the working tree in byte order of paths;
  (3) the folders `.git/`, `refs/`, `refs/heads/`, `refs/tags/`, `objects/`, `objects/info/`, `objects/pack/` and every
  other folder that holds a taken file, so that empty ones exist after unpacking (git does not open a repository
  without `refs/`); (4) `objects/`; (5) the snapshot;
  (6) the central directory and the end records.
* **Limits** (`ZIP_DOWNLOAD_LIMITS`): at most **200 000 entries** (files, links, `.git`'s folders) and **2 GB** of
  content (file sizes before compression plus link targets). The check counts them with `lstat` only (no file is
  read) and stops one past the limit; the mint refuses (409 `zip-too-large`: "the project with its history is 2.4 GB;
  a download holds at most 2 GB"); streaming counts again from the bytes actually read and cuts past a limit. The
  dialog offers the download without history when that fits.
* **Concurrency:** at most 2 streams per supervisor (409 `busy`). A gateway request that closes stops the reading at
  once: no file handle stays open, the `cat-file` process ends.

#### The format (`src/cloud/zip/write.ts`)

* PKWARE APPNOTE 6.3. Each entry is a local header, its data and a data descriptor (general-purpose bit 3, with
  the signature 0x08074b50), then the central directory and the end record.
* **Names** are `/`-separated, the top folder first, folders ending in `/`. Bit 11 (UTF-8) is set when a name has a
  byte over 0x7f. Names keep their bytes (no Unicode normalization). Every name passes `names.ts`'s `name-*` rules;
  the writer refuses one that does not, a name written already, and an entry below a link or a file entry already
  written (an internal error that cuts the stream).
* **Version made by** `3 << 8 | 63` (Unix, 6.3); **version needed** 20 (45 in the zip64 end record).
* **External attributes:** file `(0o100000 | 0o644 or 0o755) << 16`; folder `(0o040000 | 0o755) << 16 | 0x10`
  (the MS-DOS folder bit); link `(0o120000 | 0o777) << 16`, its data the target (UTF-8 bytes, stored). setuid,
  setgid and sticky are never written.
* **Time:** the DOS date and time fields in UTC (workspaces run in UTC), clamped to 1980-01-01 … 2107-12-31, plus
  the extended-timestamp field (0x5455, flag 1, the mtime as Unix seconds) in every local and central header.
* **Methods:** 0 (stored) for content that is compressed already (names ending in `.zip .gz .tgz .bz2 .xz .zst .7z
  .rar .png .jpg .jpeg .gif .webp .avif .heic .mp3 .mp4 .m4a .m4v .mov .webm .ogg .oga .opus .flac .woff .woff2 .pack`,
  case-insensitive), git's loose objects, links and empty files; 8 (raw deflate, level 6) for everything else.
  CRC-32 from `zlib.crc32`, else a table (a test checks that both agree).
* **zip64:** only the end records (the zip64 end of central directory record and its locator, with `0xFFFF` /
  `0xFFFFFFFF` in the classic end record), written above 65 535 entries. The limits keep every size and offset
  below 4 GiB; the writer refuses an entry that would need a zip64 extra field (an internal error that cuts the
  stream, never a wrong file).
* **Streaming:** a byte stream with backpressure; apart from the held packs, at most one file is open at a time,
  opened with `O_NOFOLLOW`. A working-tree file and a file under `objects/` must match the listing's `lstat` by its
  `fstat` (`dev`, `ino`, type): else the working-tree entry is skipped, a loose object regenerated, a pack cuts the
  download. The snapshot's files are read by path instead (*A consistent history*, step 1). The writer gives the
  event loop a turn at least once per MiB written, so a fast source and a fast consumer never keep the supervisor
  to themselves.
* **Readers:** written for Info-ZIP `unzip`, bsdtar (Windows `tar.exe`), Windows Explorer, Python's `zipfile` and
  halugraph's own reader. Explorer and `tar.exe` ignore Unix modes; Explorer writes a link as a small text file
  holding its target, which git with `core.symlinks=false` expects. Windows `tar.exe` (bsdtar 3.8.8, Windows 11)
  passes names through the ANSI code page: names outside it (CJK, emoji) are skipped ("Archive entry has empty or
  unreadable filename") and NFD names come out as NFC — also for archives of PowerShell and 7-Zip —, while Explorer's
  **Extract all** and `Expand-Archive` unpack our archives correctly; so `unpack.test.ts`'s `tar.exe` half uses
  Latin-1 names only.
* **Unpacking on Windows** (docs/user): unpack with Explorer's **Extract all** or 7-Zip, not `tar -xf`; extract
  into a short folder (`C:\p\`); run `git config core.fileMode false`
  in the unpacked folder before opening it with halugraph (the repository was made on Linux and says
  `core.filemode = true`). docs/user gives no blanket "Unblock the .zip" advice: Windows' mark on downloaded files
  is a guard worth keeping for a file whose scripts came from a workspace.

#### New project from a .zip

* **Dashboard.** New project's choice list is always shown, labelled **Start from** (`DASH_LABELS.startFrom`, it was
  **Template**): (1) **Empty project**; (2) the configured templates; (3) **Upload a .zip** (`template-option` like
  the others), described as "A halugraph project as a .zip — one you saved with Download .zip, or any .zip with a
  .hlg file at its top. Its history comes along when the .zip holds the .git folder. Its scripts and agent settings
  run when you or your agent use it: upload only a .zip you trust." (docs/user adds that halugraph's check of the
  agent files is a hint: a `.zip` whose agent files all match can still run code.) While it is chosen, its last
  sentence ("Its scripts and agent settings run … upload only a .zip you trust.", `UPLOAD_TRUST_TEXT`) also stands
  under the list (`upload-trust`): the list scrolls, and on a phone its end may be out of view.
  * Choosing it shows **Choose .zip…** (`<input type="file" accept=".zip,application/zip">`, `zip-file`), then the
    file's name and size (`zip-file-name`). A file over the limit is refused at once ("This file is 120.3 MB; an
    upload can be at most 95 MB."), so is a name not ending in `.zip` ("Choose a .zip file.") and an empty file
    ("This file is empty."), each under the picker (`zip-file-problem`). **Units:** both numbers of that sentence
    (and of the gateway's `upload-bytes` sentence) are MiB written "MB", as §13.9's `max_*_mb` keys are; the file's
    size is rounded **up** to one decimal (`zipMiB`), so a file over the limit never reads as within it.
  * An empty Project name is filled from the file name (`slugFromZipName(file, taken)`, pure):
    1. the base name: the part after the last `/` or `\`, without a final `.zip` (any case), then without a
       trailing `-yyyymmdd-hhmm` (halugraph's own stem);
    2. lower case; every run of characters other than `a`–`z` and `0`–`9` → `-`; leading and trailing `-` removed;
       empty → `project`;
    3. cut to 40 characters, trailing `-` removed again;
    4. candidates in order: the base, then `<base cut to 40 − len(suffix), trailing - removed>-2`, `-3` … `-999`; the
       first that `isValidSlug` accepts (so `con`, `nul` … are skipped) and `taken` does not wins; none → `''` (the
       field stays empty).
  * Title and Description help: "Leave it empty to keep the .zip's."
  * Create follows the operation in the dialog: "Starting your workspace…" → "Uploading <file>… 42 %" (a determinate
    bar from the XHR's progress events) → "Unpacking and checking <file>…" (`new-project-progress`, its `data-phase`
    `starting`, `uploading` or `unpacking`). **Hide** is disabled from "Starting your workspace…" until the bytes are
    sent ("Hide when the upload is done": nobody else could send the file); leaving the page then makes the upload
    fail, so the browser asks first (`beforeunload`).
  * A failure shows the gateway's message and hint and keeps the fields and the file, so **Create** retries. Done
    with warnings keeps the dialog open (`new-project-done`: "Created <slug>", the warnings, **Open** · **Close**);
    done without warnings closes it as for a template. The gateway's sentences (the warnings, a failure's message
    and hint) set each path as one monospace span (`SpanText`, from `zipTextParts`).
* **API** (types additive in `src/shared/cloudApi.ts`):
  1. `POST /_/api/projects {slug, name?, description?, upload: {file, bytes}}`. `upload` must be an object (else
     400): `file` the browser's file name, 1–255 characters ending in `.zip` (any case), without control characters,
     `/` or `\`; `bytes` a whole number from 1 to `maxZipUploadBytes` (over → 413 `zip-too-large` before a byte is
     sent). Not together with `template` or `fromRepoId` (400). Then the checks of every new project (507 `full`,
     409 `max-projects`, 409 `exists`, a name being made → 409 `exists`); one slow create per user — a template or a
     `.zip` (409 `busy`: "another new project from a template or a .zip is still being made — wait for it to
     finish"); the user's `upload` bucket (429); the audit start line. → 202 operation of kind `create` with `source:
     'upload'`.
  2. **The operation starts the workspace** and probes `GET /control/zip` (404 → the operation fails `outdated`
     before a byte is sent). Then it sets `uploadUrl: '/_/api/operations/<id>/upload'` and the progress "Waiting for
     the upload…". The dashboard sends `PUT <uploadUrl>` with `Content-Type: application/zip` and the file as the body
     (XHR). §13.3's request checks apply with the content-type exception. Then: the operation must be the user's
     (else 404) and waiting for its upload (else 409 `not-waiting`); a `Content-Length`, when the request has one,
     must equal `bytes` (else 400) — none is required (through Cloudflare the body may arrive chunked); the
     gateway **counts** the body as it streams it to the supervisor (`POST /control/uploads`, sent with
     `Content-Length: <bytes>`) with backpressure, never buffered: past `bytes` it is cut, and a body that ends
     short of `bytes` fails the upload (`upload-failed`); the progress becomes
     "Uploading <file>…" (in the progress lines `<file>` is escaped, `escapeSitePath`); user activity is recorded
     every 60 s. The gateway's request timeout (15 minutes) bounds
     the `PUT` (95 MiB needs about 0.9 Mbit/s). Once the workspace saved the body → 200 `{operation}`, progress
     "Unpacking and checking <file>…". The waiter is taken when the `PUT` starts, so a second `PUT` → 409
     `not-waiting`. The `PUT`'s own refusal of a body: 400 `upload-failed` (413 when it passed `bytes`) "the upload
     broke off (or ended before the size the dashboard announced)", and the connection is closed after the answer
     (the rest of the body is not read); the workspace full while it saves the body → 507 `full` "your workspace is
     full", as the operation says.
  3. **No upload or a broken one.** No `PUT` within **20 minutes** of `uploadUrl` → `upload-missing`. A body that
     breaks off, ends short of `bytes`, stays silent for 120 s or passes the request timeout → `upload-failed`.
     Either way the name is free again.
  4. **Unpacking:** `POST /control/projects/zip {slug, name?, description?, upload, file}`; the workspace has 5
     minutes, the client waits 7. The gateway then reconciles the projects as for a template. Done: the operation
     carries `project` and up to 20 `warnings` (`string[]`, the gateway's sentences from the supervisor's
     structured warnings, *Warnings* below).
* **In the workspace:**
  * `GET /control/zip` → `{zip: 1}`.
  * `POST /control/uploads` (the raw `.zip`, `Content-Type: application/zip`, else 415) saves it with `saveBody` to
    `~/.halugraph-tmp/upload-XXXXXX/in.zip` (0600, counted by the quota: 507 `full`; over 95 MiB, announced or
    counted → 413, the structured refusal `zip-too-large` · `upload-bytes` with `limit`) →
    `{upload: 'upload-XXXXXX', bytes}`. A failed or cut save removes its folder at once (`finally`). Unclaimed
    uploads are removed after 15 minutes and at start (the sweep's pattern covers `upload-…`).
  * `POST /control/projects/zip`: `upload` must match `^upload-[A-Za-z0-9]{6}$` and exist (gone — swept, or the
    workspace restarted → 404 `upload-missing`); the name is checked like a template's (409 `exists` at once while
    that name is being made: the supervisor's "making" set, which the template's `cloning` becomes); the work runs
    under the slug's lock in the staging folder
    `~/projects/.upload-<slug>-<12 hex>` (`STAGING_RE` gains `upload`; swept at start), renamed into place at the
    end and removed on any failure; the upload is removed in every case. The answer is `SupervisorProject` plus
    `warnings?: ZipWarning[]` (at most 20) and `warningsTotal?: number` (how many there were in all, only when more);
    shutdown stops it (`cancelled`).
  * `SupervisorErrorCode` gains `cancelled` (an import stopped by a shutdown), `busy` (a third download stream) and
    `upload-missing`. A supervisor's `outdated` — a zip route's 404 or 405 without a `code` (the probe
    `GET /control/zip`: its 404) — is the gateway's 503 `outdated`.
* **Reading** (`src/cloud/zip/read.ts` `openZip`, on the saved file). Every rule is decided from the central
  directory and the local headers before anything is written, except the rules that need the data (sizes, CRC),
  checked while inflating. A refusal is a `ZipRefusal {code, rule, path?, path2?, target?, reason?, count?,
  limit?}` (`ZIP_RULES`, `src/shared/zipRules.ts`).

  | area | rule |
  |---|---|
  | end record | The **last** end-of-central-directory signature whose comment reaches exactly the end of the file. The comment must not hold another end signature, and nothing may follow it (`structure`). With a zip64 locator, the zip64 end record must lie right before it and agree with the classic record wherever that is not `0xFFFF` / `0xFFFFFFFF`. Disk numbers are 0, and the entries on this disk equal the total (`structure`). |
  | central directory | It ends exactly where the end records begin: no gap, no prepended data, so a self-extracting archive is refused (`structure`). At most 32 MiB (`zip-too-large` `central-directory`). Exactly the announced number of records, at most **50 000** (`zip-too-large` `entries`). Per record: name ≤ 1024 raw bytes, extra field ≤ 4096, comment ≤ 4096 (`structure`). A zip64 extra field (0x0001) is read only for the fields that are `0xFFFFFFFF`, in the APPNOTE order, and must be long enough (`structure`). |
  | flags, methods | Bit 0 (encrypted), bit 6 (strong encryption) and bit 13 (masked directory) → `encrypted`. Method 99 (AES, extra 0x9901) → `encrypted`. Any method but 0 and 8 → `method`. Stored entries: compressed size = size (`size-mismatch`). |
  | local headers | At each record's offset the signature 0x04034b50. Compared with the central record (`header-mismatch`) only where safety depends on it: the name **bytes**, the method, flag bits 0, 3, 6 and 13, and — when the local header carries them (bit 3 clear, or non-zero values with bit 3 set) — the CRC and both sizes. Version needed and the other flag bits may differ. With bit 3: after the data a descriptor (signature optional, 32- or 64-bit by the zip64 field) equal to the central record's CRC and sizes (`header-mismatch`). The local extra field is ≤ 4096 bytes. |
  | overlap | The ranges `[local header, end of data + descriptor)`, sorted, must not overlap, and the last must end at or before the central directory (`overlap`). The first starts at offset 0: data before it — prepended data, a self-extracting stub, also one whose offsets were adjusted — → `structure`. Gaps are allowed. |
  | sizes | The sum of the declared sizes ≤ **1 GiB** (`zip-too-large` `uncompressed-bytes`), checked before writing. An inflate counts its output and stops one byte past the declared size (`size-mismatch`). It must end exactly at the declared size (`size-mismatch`), consume exactly the compressed size with the deflate stream's end at its last byte (`truncated` / `size-mismatch`), and match the CRC (`crc`); deflate data that cannot be inflated → `crc`. An entry read whole (`readBuffer`: `.hlg`, HEAD, refs, `.gitignore` files) that declares more than the caller's maximum → `zip-too-large` `uncompressed-bytes` (the callers check the size first and choose their own rule). Entries not taken (below) are never inflated. |
  | name decoding | Bit 11 → strict UTF-8 (`name-encoding` when invalid). Without it: valid UTF-8 is read as UTF-8; otherwise CP437, with the warning `name-codepage` (once, with the count). The extra field 0x7075 is ignored. **Separators:** when the made-by host is 0 (MS-DOS / FAT), 10 (NTFS) or 14 (VFAT) and the name holds no `/`, every `\` is read as `/` (PowerShell 5.1 `Compress-Archive`); then the name rules apply. |
  | names | Refused, naming the entry: an empty name (`name-empty`); a leading `/` or a leading drive letter `<letter>:` — `C:x`, and so also a top-level `a:b` (`name-absolute`); a `\` left after decoding (`name-backslash`); a `.` or `..` segment, an empty segment (`name-dots` / `name-empty`); NUL, C0 controls or DEL (`name-control`); a segment over 255 bytes, more than 64 segments, or a decoded name over 1024 UTF-8 bytes (`name-long`; a CP437 name grows in decoding, its raw bytes are the central directory's rule); a segment that git with `core.protectNTFS` / `core.protectHFS` reads as `.git` but that is not exactly `.git` (`.GIT`, `.git.`, `.git `, `git~1`, HFS-ignorable code points, `.git::$INDEX_ALLOCATION`) (`name-git`). A trailing `/` marks a folder. |
  | paths to create | The distinct paths the extraction would create — files, links, folders named by entries **and folders implied by entry names** — at most **50 000** (`zip-too-large` `entries`), counted before anything is written. |
  | duplicates | Two records with the same name (`duplicate`). Two names equal after NFC (`unicode-duplicate`, naming both). A name used as a file or link and as a folder of another entry (`type-conflict`). Names equal after NFC + lower-casing are **warnings** (`case-collision`), and both are written. |
  | entry types | From the Unix mode when the made-by host is 3 (Unix) or 19 (OS X) and the type bits are set: `S_IFREG`, `S_IFDIR`, `S_IFLNK`; `S_IFCHR`, `S_IFBLK`, `S_IFIFO`, `S_IFSOCK` → `special-file`. Otherwise from the name (`/` → folder), with the MS-DOS folder bit 0x10 agreeing — so a link in a `.zip` without Unix modes arrives as a file holding its target. A type that disagrees with the trailing `/` → `entry-type`. A folder has size 0 (`size-mismatch`). **Modes:** a file with a Unix mode and any execute bit is written 0755, otherwise 0644; a file **without** a Unix mode is 0755 when HEAD's tree has its path as 100755 (with history), or, without history, when its path lies under `tools/cmd/` (the template's executables, §2.1); folders 0755; setuid, setgid, sticky and group / other write are never kept. |
  | links | More links than `checkTreeLinks` takes (`MAX_TREE_LINKS`) → `links` before any target is read. Targets are inflated (≤ 4095 bytes, else `link`; size, CRC and the stream's end checked). All the `.zip`'s links go together through `checkTreeLinks` (names and targets as UTF-8 byte strings), relative to the archive's one top folder when every entry outside a top-level `__MACOSX/` lies in one (the root the layout then takes, below), else to its top: §13.8's symlink rule → `link` (`path → target (reason)`, plus "and N more") or `links` (refused as a whole). A link anywhere under `.git/` → `link`. |
  | Windows | Names Windows cannot hold (reserved device names, a trailing dot or space, `< > : " \| ? *`) are written and reported as warnings (`windows-name`) — below a folder: a name that starts with `<letter>:` is `name-absolute` (above), so `a:b` holds only inside the top folder, as halugraph's downloads put it. |

* **Layout** (`src/cloud/workspace/zipImport.ts`): entries under a top-level `__MACOSX/` are skipped. **The root** is
  where `.hlg` is: at the top, or, when every other entry lies in one top-level folder, in that folder (the prefix is
  stripped: halugraph's own `<stem>/`, GitHub's `<repo>-<branch>/`); otherwise `not-a-project` `no-hlg` (an `.hlg`
  in more than one top-level folder: `several-roots`). `.hlg` must be a regular file entry of at most 1 MiB that
  `parseHlgYaml` reads without an error (`hlg-invalid`; a folder `.hlg/` too); it is inflated and parsed **before
  anything is written**. Entries outside the root → `several-roots`. `<root>/.git/…` is the history (below), never
  written as files. Any other `.git` segment → `nested-git`. A file `<root>/.git` →
  `history-worktree`. A server's runtime files (`util/instance.json`, `util/*.sock`) are skipped.
* **Ignored files are not written.** After the layout (and, with history, after step 8 below), every file or
  link entry that HEAD's tree does not hold is left out when a segment of its path is `node_modules`, or when the
  `.zip`'s own `.gitignore` files ignore it — decided as git decides: the `.gitignore` entries alone are first
  written into a scratch folder and `git check-ignore -z --stdin --no-index` runs there against an empty temporary
  repository, with the import's environment (no `info/exclude`, no global excludes; removed afterwards). The warning
  `ignored-skipped` counts them. halugraph's own downloads never hold ignored files, so a round trip loses nothing.
  `.hlg` is never left out: it is the project's marker, read and checked before anything else (and committed with
  the import without history). The `.gitignore` files are read in entry order up to 10 000 files and 16 MiB in all
  (`gitignoreFiles`, `gitignoreBytes`: they are held in memory and written to the scratch folder), each at most
  1 MiB; past that the rest are not used (logged), and none below a `node_modules` segment is read (every path there
  is left out anyway). Folders below `node_modules`, and folders that would hold only ignored files, are not made.
* **Writing the working tree** (`src/cloud/zip/extract.ts`), into the fresh staging folder (with history it already
  holds the new repository's `.git`, which no entry reaches: the layout keeps `.git` entries out): folders first
  (`mkdir`, one level at a time, never `recursive`), then files, then links; every component is made by the extractor
  itself, so no write goes through a link; files opened `O_CREAT | O_EXCL | O_NOFOLLOW | O_WRONLY`, then `fchmod` 0644 /
  0755; links via `symlink`; bytes counted against the 1 GiB again; `ENOSPC` / `EDQUOT` → 507 `full` (the
  extractor's `ExtractFullError`, `code: 'full'`); times are not restored.
* **History** — `<root>/.git/`. git never runs with the `.zip`'s `.git` as its repository, and **no file of it is read
  as configuration**:

  | taken | how |
  |---|---|
  | `HEAD` | ≤ 4 KiB. Exactly `ref: refs/heads/<b>\n` with `isValidBranchName(b)`, or a detached `<40 hex>\n` (`history-head`) |
  | `packed-refs` | ≤ 16 MiB. Lines `<40 hex> <ref>`, `^<40 hex>` peel lines and `#` comments only |
  | `refs/heads/**`, `refs/tags/**`, `refs/stash` | ≤ 4 KiB each, content `<40 hex>\n`. A loose ref wins over a packed one. Names pass `git check-ref-format` (`history-ref`). At most 10 000 refs (more → `zip-too-large` `history-size`). Other refs (`refs/remotes/*`, notes, `refs/original/*` …) are dropped (warning `refs-dropped`). A 64-hex value → `history-sha256` |
  | `objects/xx/<38 hex>` (lower-case hex) | the first ≤ 64 bytes inflated in-process: the header must be `<blob\|tree\|commit\|tag> <size>\0` with a size ≤ 1 GiB, and the declared sizes of all loose objects together ≤ 4 GiB (`zip-too-large` `history-size`); else `history-objects`. Then copied byte for byte into the new repository's `objects/` (`O_EXCL`, 0444); `fsck` verifies its hash |
  | `objects/pack/pack-<40 hex>.pack` | at most 256 (more → `zip-too-large` `history-size`); after the loose objects, in any order: inflated straight into `cappedGit index-pack --stdin --fsck-objects --threads=1 --max-input-size=<its size>` with `-c core.bigFileThreshold=16m`, in the new repository. git names the pack and rebuilds the `.idx` (the `.zip`'s is never trusted). Connectivity is checked by `fsck`. A thin pack ("pack has N unresolved deltas") → `history-objects`. A pack entry the reader refuses while it streams into `index-pack` (its CRC or size) → that refusal (`crc`, `size-mismatch` …), never a `history-*` rule |

  **Everything else under `<root>/.git/` is ignored: never written, never read** — among it `config`, `hooks/`,
  `info/`, `index`, `logs/`, `description`, `FETCH_HEAD` / `ORIG_HEAD` / `MERGE_HEAD` …, `COMMIT_EDITMSG`,
  `objects/info/*` (but see below), `objects/pack/*.idx / .rev / .bitmap / .keep / .mtimes`, `modules/`,
  `worktrees/`, `lfs/`, `rr-cache/`, `sequencer/`, `rebase-*/`, loose objects not named in lower-case hex, packs not
  named `pack-<40 hex>.pack`, the agent-files record. Refused: `shallow` → `history-shallow`; `objects/info/alternates` or `http-alternates`
  → `history-alternates`; `commondir`, `gitdir`, or a `.git` file → `history-worktree`; `reftable/` →
  `history-reftable`; `objects/pack/*.promisor` → `history-partial`.

  **`cappedGit`** (`src/cloud/workspace/gitExec.ts`) runs every git of the import as `sh -c 'ulimit -v 2097152; echo
  1000 > /proc/self/oom_score_adj; exec git "$@"' git <args>`: at most 2 GiB of address space, and the first process
  the out-of-memory killer picks. It adds `-c core.packedGitWindowSize=32m -c core.packedGitLimit=256m
  -c core.bigFileThreshold=16m -c core.deltaBaseCacheLimit=64m -c pack.threads=1`, `gitBaseEnv` (HOME=/nonexistent,
  no system or global configuration), `templateGitConfig(false)` and `-c core.fsmonitor=false`. A git that reports
  it ran out of memory, fails to map a pack, or dies by a signal → `zip-too-large` `history-size`; one that reports
  "No space left on device" or "Disk quota exceeded" → 507 `full`.

  Steps: (1) `git init --quiet --template=` in the staging folder; (2) the loose objects, then the packs;
  (3) `git cat-file --batch-all-objects --batch-check='%(objecttype) %(objectsize)'`: at most 200 000 objects, none
  over 1 GiB, at most 4 GiB in all (`history-size`); (4) the refs (`git update-ref --stdin`, `create` lines; a ref
  naming a missing object → `history-objects`) and HEAD (`git symbolic-ref` or `git update-ref --no-deref`; a
  detached HEAD naming a missing object → `history-head`); (5) `git count-objects -v`: at most 512 MiB on disk
  (`history-size`); (6) `git fsck --no-progress --no-dangling --strict` (`history-objects` "objects are missing or
  damaged"); (7) **HEAD's tree** (as for an import from GitHub, older commits and other refs are not checked; HEAD
  must name a commit, else `history-head`): within 50 000 entries and 1 GiB of blobs, its links inside the project
  — else `zip-too-large` `history-tree` or `zip-invalid` `history-link`; links `checkTreeLinks` refuses as a whole
  (more than `MAX_TREE_LINKS`, too much work, or a link whose name is too long) are `history-link` too, never `links`, so the hint is the history's
  (leave `.git` out of the `.zip`). The import counts as `checkTreeSize` does
  (`git ls-tree -r -t -l -z`) and reads the links as `treeLinks` does (`LsTreeLinkReader`, `BlobBatchReader`,
  `checkTreeLinks`), but every git through `cappedGit` (`checkTreeSize` and `treeLinks` spawn git uncapped; they
  stay exported from `templates.ts` / `gitOps.ts` for the template and GitHub paths, as does `countObjects`, used in
  step 5); (8) `git read-tree <sha>` (a path git refuses → `history-path`); (9) the working tree over it (ignored
  files left out, above).

  `git status` then shows exactly the `.zip`'s uncommitted changes; staged changes come back unstaged. There is no
  remote, so the first Push asks where to send the project. A `.git` with no commit at all — neither HEAD nor a
  reference, or a HEAD naming a branch while no reference is kept (branches, tags, `refs/stash`) — is imported as
  *without history* with the warning `history-empty`. A HEAD that is missing while references exist, or that names
  a branch that does not exist while other refs exist → `history-head`.
* **Without history:** `git init -b <branch>` (the user's `init.defaultBranch` when it passes `isValidBranchName`,
  else `main`); the working tree; `git add -A` and one commit `Imported from upload <file>` (`<file>` escaped with
  `escapeSitePath`, at most 100 characters). git runs with `gitBaseEnv` + `templateGitConfig(false)` + `-c
  core.fsmonitor=false -c core.hooksPath=/dev/null`; the identity and `init.defaultBranch` are read beforehand with
  `git config --global --get` under the workspace's environment and passed as `GIT_AUTHOR_*` / `GIT_COMMITTER_*`
  (else `halugraph <halugraph@localhost>`) and `-b`. Ignored files were not written (above), so `git add -A`
  commits every file there is.
* **`.hlg`:** `name` becomes the dialog's Title when one is given (else the `.zip`'s name stays, the slug when it has
  none); `description` the dialog's when it is not blank; every other key stays. Rewritten (`serializeHlgYaml`) only
  when that changes it, and committed with the same environment and identity: without history in the import commit;
  with history alone ("halugraph: new project <slug> from an uploaded .zip") **only when** the `.zip`'s `.hlg` equals
  HEAD's (`git hash-object` against `HEAD:.hlg`); otherwise it stays uncommitted with the `.zip`'s other changes.
* **Agent files:** after the working tree is written, `agentFilesCheck(staging, {paths})` over the paths written
  (below); `count > 0` → the warning `agent-files` and the agent-files record in the staging folder's `.git` (*Agent files*).
  The project is created either way.
* **Bounds:** 5 minutes in all (504 `timeout`); about 1.6 GiB of the volume while it runs (95 MiB uploaded, 1 GiB
  unpacked, 512 MiB of objects); each git at most 2 GiB of address space; the volume quota is the kernel's last bound
  (507 `full`: from the file system, the extractor or git's own words). The 5 minutes stop every git and every read
  and extraction; a shutdown gives 503 `cancelled`.
* **What the user reads.** The supervisor's messages are untrusted and go to the journal only, through `journalText`.
  The operation's `error.message` is the gateway's sentence, chosen by `code` + `rule` (`src/shared/zipText.ts`; an
  unknown rule reads "the .zip did not pass halugraph's checks"). A path, target or file name in a sentence is
  escaped (`escapeSitePath`) and set as one monospace span in the dashboard.

  | code · rule | message | hint |
  |---|---|---|
  | `zip-too-large` · `upload-bytes` | the file is <n> MB; an upload can be at most <limit> MB (both MiB, `<n>` rounded up: `zipMiB`) | Leave out node_modules, builds and other generated folders — Download .zip does. Larger projects: push them to GitHub and use New project from GitHub. |
  | `zip-too-large` · `entries` | the .zip holds more than <limit> files and folders | (the same) |
  | `zip-too-large` · `uncompressed-bytes` | the .zip unpacks to more than 1 GB | (the same) |
  | `zip-too-large` · `central-directory` | the .zip's table of contents is too large | (the same) |
  | `zip-too-large` · `history-size` / `history-tree` | the history in the .zip is larger than halugraph accepts (<an object over 1 GB \| over 4 GB of objects \| more than 200 000 objects \| over 512 MB packed \| more than 256 packs \| more memory than an import may use \| its last commit has more than 50 000 files or 1 GB>) | Remove the .git folder from the .zip to import the files without their history. |
  | `zip-invalid` · `not-a-zip`, `structure` | the file is not a .zip halugraph can read | Make the .zip again (Download .zip, or your system's "Compress"). |
  | `zip-invalid` · `encrypted` | the .zip is password-protected (<path>) | Make it again without a password. |
  | `zip-invalid` · `method` | <path> is compressed in a way halugraph does not read | Use ordinary (deflate) compression. |
  | `zip-invalid` · `header-mismatch`, `overlap`, `size-mismatch`, `crc`, `truncated` | the .zip is damaged at <path> (<its entries overlap \| its sizes do not match \| its checksum does not match \| it ends too early>) | Make the .zip again. |
  | `zip-invalid` · `name-*` | the .zip holds a path halugraph does not unpack: <path> (<an absolute path \| it leaves its folder \| a backslash \| a control character \| an empty part \| too long \| it names git's own folder \| not valid UTF-8>) | — |
  | `zip-invalid` · `duplicate` / `unicode-duplicate` / `type-conflict` / `entry-type` | the .zip holds <path> twice \| <path> and <path2> are the same name in two Unicode forms \| <path> is both a file and a folder \| <path> is marked as a folder and a file | — |
  | `zip-invalid` · `special-file` | <path> is a device, pipe or socket | — |
  | `zip-invalid` · `link` / `links` | the .zip has a symbolic link halugraph does not unpack: <path> → <target> (<reason>) [and N more] \| its symbolic links cannot be checked (<reason>) | Links in a project must point to files inside it. |
  | `zip-invalid` · `nested-git` | the .zip holds a git repository inside the project: <path> | Remove that .git folder from the .zip. |
  | `zip-invalid` · `history-*` | the history in the .zip cannot be used: <HEAD names no branch or commit \| <ref> is not a valid reference \| it is a shallow clone \| it borrows objects from another repository \| it uses SHA-256 object names \| it uses the reftable format \| it is a partial clone \| objects are missing or damaged \| it belongs to a worktree or a submodule \| its last commit has a symbolic link that leaves the project \| its last commit has a path git refuses> | Remove the .git folder from the .zip to import the files without their history, or push the repository to GitHub and use New project from GitHub. |
  | `not-a-project` · `no-hlg` / `several-roots` | the .zip holds no halugraph project (there is no .hlg file at its top or in its one top-level folder) | A halugraph project has a .hlg file at its top. |
  | `not-a-project` · `hlg-invalid` | the .zip's .hlg file cannot be read | Open the project with halugraph on your computer to see why. |
  | `upload-missing` | the .zip did not arrive | Try again, and keep the page open until the upload is done. |
  | `upload-failed` | the upload broke off (or ended before the size the dashboard announced) | Try again. An upload must finish within 15 minutes: on a slow connection, make the .zip smaller (without node_modules or builds). |
  | `timeout` | unpacking the .zip took too long | Try again later, or with a smaller .zip. |
  | `outdated` | your workspace runs an older halugraph that cannot unpack a .zip | Restart your workspace in the dashboard, then try again. |
  | `exists`, `full`, `busy`, `cancelled`, `failed` | as for a template | |

  The parenthesis of `history-size` / `history-tree` is chosen by the workspace's `reason`, a key
  (`ZIP_HISTORY_SIZE_REASONS`) — never the workspace's own words, which go to its journal: `object`, `total`,
  `objects`, `packed`, `packs`, `memory`, `tree`, in the order of the alternatives above (`history-tree` without a
  `reason`: `tree`); any other `reason` → no parenthesis. `links` reads
  "the .zip has a symbolic link halugraph does not unpack: its symbolic links cannot be checked (<reason>)". A link's
  `reason` is shown only when it is one of the sentences `checkTreeLinks` gives (`zipKnownLinkReason`), else left out.
  `full` reads "your workspace is full".

* **Warnings** (`ZipWarning {rule, path?, path2?, why?, count?, paths?}` → the gateway's sentences; at most 20, then
  "and N more"). The workspace sends at most 20 (`mergeWarnings`: in `ZIP_WARNING_RULES` order, `agent-files`
  first; past 20 it drops the reader's per-path warnings — `case-collision`, `windows-name` —, never a warning that
  carries a count) and, when it had more, how many there were in all (`warningsTotal`). The gateway shows at most
  20 lines: with more than 20 warnings in all (those sent and those dropped), 19 sentences and
  "and N more warnings." (N: all of them but the 19 shown):
  * `agent-files` (listed first): "<n> agent files differ from halugraph's own: <up to 5 paths>[, and N more]. They
    decide what your agent may run without asking. Start an agent in this project only if you trust where the .zip
    came from." (one: "1 agent file differs …") The hosted launcher repeats it until **Hide this note** (§11.6).
  * `case-collision`: "<a> and <b> differ only in letter case: on Windows and macOS only one of them can exist."
  * `windows-name`: "<path> cannot be stored on Windows (<a reserved device name \| it ends with a dot or a space \|
    it holds a character Windows does not allow>)."
  * `name-codepage`: "<n> names in the .zip are not UTF-8 and were read as the old DOS code page: names with
    non-Latin letters may be garbled. Make the .zip with 7-Zip or halugraph's Download .zip to keep them."
  * `refs-dropped`: "<n> references were left out: remote-tracking branches, notes and other references that are
    not branches or tags."
  * `ignored-skipped`: "<n> files the .zip's .gitignore ignores (or under node_modules) were not unpacked: halugraph
    never unpacks ignored files — reinstall dependencies with npm."
  * `history-empty`: "The .zip's .git folder holds no commit: the files were imported as a new history."
* **Audit:** `project-created`, target the slug, reasons `started (upload)`, `done (upload)`, and `<code> (upload,
  <rule>)` (a rule of the fixed list; never a path, never the file name) or `<code> (upload)`. The result is
  `refused` for a refusal of the `.zip` (a structured `code` + `rule`) and for `outdated`, `failed` otherwise.

#### Agent files (`src/cloud/workspace/agentFiles.ts`)

`agentFilesCheck(root, {paths})` → `{changed: string[] (≤ 20, path order), count}` lists the files among `paths` (a
listing the caller already has: the `.zip`'s written entries, the download's listing, the imported commit's `git
ls-tree -r --name-only`; no walk of its own) that steer an agent and differ from every version halugraph has seeded.
It is a **hint, not a boundary** (*What it cannot judge*).

* **Which files:**
  * everything under a folder named `.claude`, `.codex` or `.opencode`, at the root or deeper;
  * everything under `process/`, `tools/cmd/` and `tools/doc/` at the root;
  * files named `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`, `opencode.json` or `opencode.jsonc`
    in any folder, and `.mcp.json` at the root.

  These are what the agents load as settings, permissions, hooks, MCP servers, rules, skills, commands, plugins and
  instructions (Claude Code `.claude/`, `.mcp.json`, `CLAUDE*.md` — a subfolder's too, when it works there; Codex
  `.codex/`, `AGENTS*.md` from the git root down to its folder; *(OpenCode)* `opencode.json(c)`, `.opencode/`,
  `AGENTS.md`), plus what the manual tells the agent to follow and run (`process/`, `tools/`). Paths are the project's
  (`_claude` → `.claude` etc., §2.1). The list holds every project file the pinned CLIs (`deploy/workspace/versions.env`:
  Claude Code, Codex, OpenCode) load at start; a pin update checks it again (`agentFiles.ts`'s header names the
  versions checked).
* **Differ:** a file is changed when it is not a regular file (a link counts as changed, also a link where a folder
  of the list is), when it **cannot be read** (`EACCES`, an I/O error), or when its git blob id (SHA-1 of `blob <n>\0`
  + its bytes, computed in-process; no git) is not among the known ids for its path. A file the template never had
  (`.claude/hooks/x.sh`, `.claude/settings.local.json`, `.opencode/plugin/x.js`, `tools/cmd/run`, `opencode.jsonc`,
  `graphs/CLAUDE.md`) counts as changed. Files the template has and the project lacks do not — except **`opencode.json`**:
  when neither `opencode.json` nor `opencode.jsonc` is at the root, `opencode.json` is listed (without it OpenCode
  runs every command without asking, §11.6 `OPENCODE_NO_CONFIG_HINT`).
* **Placeholder lines.** A seeded file whose template has placeholders (§2.1; today only `AGENTS.md`, whose
  `**Project:** {{PROJECT_NAME}} — {{PROJECT_DESCRIPTION}}` line holds the project's name and description) differs
  per project. For such a path the known list stores, per template version, the blob id of the template's own text
  and its placeholder lines. The check folds the file first: every line that matches one of that version's
  placeholder lines, each placeholder standing for any text without a line break, is replaced by the placeholder
  line itself; then it hashes. The text in a placeholder is the project's own words, like its graphs: not judged.
* **Known ids** (`src/cloud/workspace/agentFilesKnown.json`, made by `scripts/agent-files-known.mjs`): every version of
  each agent file of `templates/project/` since the rebrand (d40f3a4), **as checked out**. For each commit that
  touched `templates/project/` since d40f3a4, the generator records the blob id of the stored blob (`git ls-tree`) and
  of the bytes `git cat-file --filters <commit>:<path>` gives — the line endings `.gitattributes` gives a checkout
  (CRLF for `*.cmd`, as `initProject` seeds them) — when they differ (one `cat-file --filters` call per version: git
  2.43's `--batch --filters` fails with "missing path"); plus the template files the change itself modifies (`git
  diff --name-only HEAD -- templates/project`) and the new ones it adds (untracked, not ignored: without them the
  seeded-project test cannot pass before a commit), hashed as on disk. Deterministic, not append-only:
  a test pins that the JSON equals the generator's output (it needs the history back to d40f3a4 and is skipped in a
  shallow clone, naming that reason in its title); a second test, needing no history, pins that every agent file of a
  project made by `initProject` from the current template has a known id. So a template change regenerates the list in
  the same change, and a reverted local experiment leaves nothing behind.
* **Bounds:** at most 2 000 files and 16 MiB are read; past that the rest counts as changed (counted, not read).
* **The record.** An import whose check finds `count > 0` — a `.zip` (with the warning `agent-files`) or a
  GitHub import (`POST /control/projects/import`, §13.8) — writes `<project>/.git/halugraph-agent-files.json` =
  `{"v": 1, "source": "upload" | "github", "changed": [...], "count": n}` (≤ 64 KiB, 0644) before the project is
  renamed into place. An uploaded `.git` is never written as files and a download never carries the record (*What a
  download holds*), so neither a `.zip` nor a Push sets or clears it. A project made empty or from a template has none
  (the operator vouches for templates, §13.8); the user's own later edits never write one. The hosted project server
  reads it through `HostedStartOptions.agentFiles` (`.git` a real folder; the file opened `O_NOFOLLOW`, ≤ 64 KiB,
  parsed and shape-checked like any workspace answer): missing → no `agentFiles`; present but unreadable or invalid →
  `{changed: [], count: 0, unknown: true}`. **Hide this note** removes it (`HostedStartOptions.dismissAgentFiles`,
  §11.6).
* **Users:** the upload's warning `agent-files` and record; the GitHub import's record; the download check's
  `agentFiles` (over the files the `.zip` will hold); the hosted launcher's note while the record exists (§11.6). A
  local server never runs any of it.
* **What it cannot judge — matching agent files do not make a `.zip` safe.** Code also runs from
  `agents/compiles/package.json` (`postinstall`, run by the `npm install` the manual asks for; the agent changes the
  file as it adds libraries, so it is not on the list), an `.npmrc`, the project's own scripts that the permitted
  commands run (`node *`, `npm run *`), and the files an agent reads as content — graphs, node types,
  `agents/memory.md` — which can hold instructions. The upload's description, docs/user and the warning say so.

#### Not in this version

* **Local mode:** neither a download nor an upload (owner decision 2026-10-02).
* **Upload:** into an existing project (restore, merge, overwrite); from a URL; over 95 MiB (Cloudflare's limit: push
  to GitHub and use New project from GitHub); **Reset agent files to halugraph's** after an `agent-files` warning;
  ignored files; a check of older commits or other refs of an uploaded history.
* **Agent files:** a guard on Start (the note informs only, §11.6); a record for projects made from a template; a
  record of the user's own later edits.
* **Formats:** other archive formats (`.tar.gz`, `.7z`, `.rar`); split archives; encryption either way; methods other
  than store and deflate; the Info-ZIP Unicode path field (0x7075); comments (ignored).
* **Downloads:** over 2 GB or 200 000 entries; a progress percentage (no `Content-Length`); resumable downloads
  (`Range`); a checksum or signature; ignored files and the files of nested repositories (listed as left out);
  hooks, settings other than remotes and branches, submodules' repositories, linked worktrees, an unfinished rebase,
  cherry-pick or bisect; reftable history; scheduled backups; an agent command (client or MCP) for either
  direction; a per-user budget in the ACL.
* **What an upload does not restore:** staged changes (they come back unstaged); reflogs, stash entries but the
  newest, `.git/config` (remotes, upstreams, settings), hooks, `info/exclude`, `info/attributes`; notes and
  remote-tracking refs; submodule contents; ignored files; file times.
* **History formats:** SHA-256; shallow clones; reftable; partial clones.
* **Administrators:** no download of a user's project by an administrator (§13.3: admins never see contents).

## Appendix A — Diagnostic codes

A `Diagnostic` (`src/shared/types.ts`) has `id`, `severity` (`error` | `warning` | `info`), `code`,
`message`, `source` (`validator` | `yaml` | `server` | `agent`) and optional location fields (`graph`,
`node`, `port {side, index, name?}`, `nodeType`, `file`, `line`, `column`, `compileId`). The UI's Problems
list is the union of its own validation (validator + yaml, §7.2) and `ServerState.diagnostics`
(agent-reported). The server's `GET /api/validate` and the compile event carry yaml + server + validator
diagnostics.

### A.1 Validator (`src/shared/validate.ts`, source `validator`)

Ids: `validator:<code>:<graph|nodeType>:<node>:<side><index>` (missing parts empty; repeats get `:2`,
`:3`, …). Sorted errors → warnings → info, then by graph / node type, then node.

| code | severity | meaning |
|---|---|---|
| `duplicate-node-id` | error | a node id is used more than once (reported on each repeat) |
| `invalid-node-id` | error | a node id does not match the node-id rule (§3.2) |
| `missing-type` | error | a node has an empty `type` |
| `unknown-type` | error | no `nodes/<type>.yaml` for a node's type |
| `malformed-link` | error | a link is not `node.port` / `node.#index` |
| `dangling-link` | error | a link names a missing node or port |
| `wrong-direction` | error | a link connects two inputs or two outputs |
| `asymmetric-link` | warning | a link is listed on one end only |
| `duplicate-port-name` | error | two ports on the same side of a node share a non-empty name |
| `subgraph-missing-graph` | error | a subgraph node does not say which graph it calls |
| `subgraph-unknown-graph` | error | a subgraph node calls a graph that does not exist |
| `subgraph-recursion` | error | a graph calls itself, directly or through other graphs |
| `subgraph-port-mismatch` | warning | a subgraph node's ports differ from the target's interface (one per node) |
| `graph-port-unnamed` | warning | a graph-input / graph-output node has no usable port name |
| `graph-port-duplicate` | error | two graph inputs (or outputs) share a name |
| `freeform-empty` | warning | a freeform node has no `function` |
| `empty-action` | info | a (non-special, non-comment) node has an empty action |
| `no-output` | warning | the **main** graph has no `output` node (skipped when no main is known) |
| `multiple-outputs` | warning | more than one `output` node in a graph (reported on each extra one) |
| `output-in-subgraph` | warning | an `output` node inside a graph that is used as a subgraph |
| `unconnected-output-node` | warning | an `output` node without incoming wires |
| `invalid-name` | error | a graph or node type name is not a valid name (§3.2) |
| `node-type-no-function` | warning | a node type has no `function` |
| `node-type-duplicate-port` | error | a node type declares two default ports with the same name on one side |
| `missing-main` | error | the `.hlg` main graph does not exist (`file: .hlg`) |
| `invalid-attachment-path` | error | *(M3)* an attachment's `file` is not a content-addressed file directly in `assets/` (`isAssetPath`: e.g. `../x`, a sub-folder, `%`, spaces, control characters) — the attachment is ignored: never opened, left out of resolved graphs and snapshots |
| `duplicate-attachment-name` | error | *(M3)* two attachments of a node share a name by the name key (trimmed, NFC, ignoring case — how `ctx.attachment(name)` matches); reported on each repeat |
| `missing-attachment` | error | *(M3)* the project's `assets/` is known (`ProjectContext.assets`) and lacks the attachment's file |
| `attachment-role-mismatch` | warning | *(M3)* an **embed** on a `comment` / `graph-input` / `graph-output` / `subgraph` node (never compiled into the app), or an embed whose MIME type (the attachment's, else the asset's) the node type's non-empty `attachments.accepts` does not match. References never warn; neither do embeds on types without `accepts`, on freeform / unknown types, or with an unknown MIME type (none, `application/octet-stream`, not `type/subtype`) |
| `unused-asset` | info | *(M3)* a file in `assets/` that no graph references (project level: `file` set, no `attachment`; only when `ProjectContext.assets` is given). The UI holds it back while it is pending an attach or the saved version of an edited graph still references it (§12) |

*(M3)* Attachment diagnostics set `node`, `file` (the attachment's file) and `attachment` (its name), and
their ids end in `attachment<index>` instead of a port (`validator:<code>:<graph>:<node>:attachment<index>`);
`unused-asset` has the id `validator:unused-asset:<file>::` and sorts with the other project-level info.
Names and files are JSON-quoted in messages (a line break in hand-edited YAML cannot forge a message line).
Messages: `Attachment "<name>" of node "<id>" points to "<file>", which is not a file in assets/ — it is
ignored (never opened); attach the file again through halugraph` · `Node "<id>" has two attachments named
"<name>" (names are compared ignoring case) — ctx.attachment(name) must be unambiguous` · `Attachment
"<name>" of node "<id>": the file <file> is missing from assets/` · `Attachment "<name>" (<mime>) is embedded
in node "<id>", but <type> takes <accepts> — make it a reference, or use a node type that accepts it` /
`… but <type> nodes are not compiled into the app, so it would never be shipped — make it a reference` ·
`<file> is not attached to any node — "Clean up unused attachments" removes it`.

`validateGraph(graph, name, ctx)` validates an unsaved in-memory version of one graph against the rest of
the project. Budget: 50 graphs × 200 nodes in well under 300 ms.

### A.2 YAML reader (`src/shared/yaml.ts`, source `yaml`)

Ids: `yaml:<code>:<graph|nodeType|file>:<line>:<column>` (+ `:<n>` on collision).

| code | severity | meaning |
|---|---|---|
| `yaml-syntax` | error | the YAML parser rejected the text (tabs, unclosed quotes, duplicate keys, several documents, …) |
| `yaml-warning` | warning | the YAML parser warned (e.g. unknown tag) |
| `yaml-not-a-mapping` | error | the file is a list or a scalar instead of `key: value` pairs |
| `yaml-invalid-nodes` | error | `nodes` is not a list |
| `yaml-invalid-node` | error | an entry of `nodes` is not a mapping (skipped) |
| `yaml-invalid-ports` | error | `inputs` / `outputs` has the wrong shape |
| `yaml-invalid-port` | error | one port entry has the wrong shape |
| `yaml-invalid-connection` | error | `connection` is a mapping, or a list item is not a string |
| `yaml-invalid-field` | error | a text field holds a list / mapping (read as empty) |
| `yaml-invalid-position` | warning | `position` / `size` is not `{x, y}` / `{width, height}` numbers (ignored) |
| `yaml-duplicate-key` | warning | a known key appears twice with different case (§3.2) |
| `yaml-merge-key` | warning | a YAML 1.1 merge key `<<: *anchor` (not expanded; kept as the unknown key `<<`) |
| `yaml-unresolved-alias` | error | an alias names no anchor |
| `yaml-cyclic-alias` | error | an alias refers to itself |
| `yaml-too-complex` | error | alias expansion is too large (alias bomb) |
| `yaml-invalid-attachments` | error | *(M3)* a node's `attachments` is not a list (ignored) |
| `yaml-invalid-attachment` | error | *(M3)* an attachment item is not a file path or a mapping with `file` (dropped) |
| `yaml-invalid-attachment-role` | warning | *(M3)* an attachment's (or a node type hint's) `role` is not `reference` / `embed` (read as `reference`; omitted in a hint) |
| `yaml-invalid-attachment-hint` | error | *(M3)* a node type's `attachments` is not a mapping, or `accepts` / one of its items has the wrong shape (that part is ignored) |

### A.3 Server (`src/server/store.ts`, `src/server/http.ts`, source `server`)

Ids: `server:<code>:<file>`. `duplicate-file` and `read-error` also carry `graph` / `nodeType`, so they are
narrowed with the graph they belong to. *(M2 addendum)* `seed-copy-failed` is created by the compile
pipeline instead (`http.ts` through the bridge: id `server:<12 hex>`, with `compileId` and `file` = the
compile's app path); it is listed in `ServerState.diagnostics` (the Problems panel), carried in that
compile event's `diagnostics`, and cleared with the compile's other diagnostics (`errors clear --compile`,
or when the compile is deleted).

| code | severity | meaning |
|---|---|---|
| `invalid-file-name` | warning | a `.yml` / `.yaml` file whose path is not a valid name (e.g. `graphs/My Synth.yml`) — ignored |
| `duplicate-file` | warning | `x.yml` and `x.yaml` both exist — the non-preferred one is ignored |
| `missing-hlg` | error | the project has no `.hlg` |
| `read-error` | error | a file could not be read |
| `seed-copy-failed` | warning | *(M2 addendum)* the previous compile's `app/` could not be copied into the new compile's `app/` (§5.6; the partial copy was removed; the agent builds from the template) |

*(M3)* No new server diagnostic code: the attachment routes answer with HTTP errors instead (§5.4 — 400,
404, 409 `<file> is still used` / `<file> may still be used`, 413, 415, 507), and a compile's missing
attachment files reach its event as the validator's `missing-attachment` (the snapshot is validated against
its own `input/assets/`).

### A.4 Agent (`POST /api/diagnostics`, source `agent`)

Ids: `agent:<12 hex>`. The agent chooses the code (kebab-case, e.g. `bad-cutoff`); the default is
`agent-report` with severity `error`. `port.index = -1` means the port was given by a name that could not
be resolved. See `process/review.md` in the project template for how the agent reports review findings.
*(M3)* Its list of codes includes `undescribed-attachment` (info: an audio / video reference that is
decisive but has no description — the agent goes by the action).

### A.5 Cloud refusals (`src/cloud/**`; not `Diagnostic`s)

*(M7)* Cloud mode refuses with these codes in the audit log (§13.10), the journal and its pages; they are not
`Diagnostic`s and never reach the Problems list.

| code | meaning |
|---|---|
| `cloud-acl-invalid` | the ACL file is missing, not a root-owned regular file, too large, or fails the strict schema — every login is denied (§13.3) |
| `cloud-acl-denied` | the account (a GitHub account or a password login) is not in the ACL, or a `users revoke` stands |
| `cloud-acl-id-mismatch` | an ACL entry pins an id and the login now belongs to a different id |
| `cloud-login-rebound` | the login is bound to another GitHub id in `profile.json` (a renamed and reclaimed login) |
| `cloud-login-state` | the login record is missing, expired, used, or its `state` does not match |
| `cloud-rate-limited` | a rate limit of §13.3 |
| `cloud-capacity` | a workspace start was refused by admission (§13.4) |
| `cloud-store-full` | a new image would exceed `store.budget_gb`, or the host is below `host_min_free_gb` (§13.5) |
| `cloud-volume-check-failed` | `e2fsck -p` could not repair a user's image; the workspace is not started |
| `cloud-firewall-missing` | `wsd` could not install or find its firewall rules; every workspace is stopped (§13.4) |
| `cloud-net-limits-missing` | *(journal)* `wsd` could not reinstall a workspace's bandwidth caps (§13.4 Network speed); that workspace is stopped |
| `cloud-password-wrong` | *(auth: password)* an unknown login, a wrong password or an entry without a hash — the browser always sees the same 401 "Wrong login or password" (§13.3 Password sign-in) |
| `cloud-profile-damaged` | a user profile cannot be used (damaged, unreadable, newer schema) and this sign-in may concern it — its own, one that may hold its login, or (for a first login or a rename) one whose login cannot be read; 503 "Sign-in is paused" until the profile is repaired |
| `cloud-preview-token` | a preview host's callback refused a hand-off token: malformed, a bad MAC, expired, already used, minted before the gateway's last start, for another preview, a missing, unsigned or different state cookie, not a navigation, or its session ended or no longer owns the preview. The browser goes to the denied page; journal only, at most one line a minute per IPv6 /64 or IPv4 address |
| `cloud-site-refused` | *(publishing)* a publish was refused for what the workspace holds or sent, naming the rule and the escaped path (§13.13 Refusals). Nothing published changes. The rules: a link, a special file, a hard link, a name `sitePathProblem` refuses; two names that differ only in letter case or Unicode form; a file and a folder of the same name; no `index.html`; counts or sizes other than declared; an overlong or malformed archive |
| `cloud-site-too-large` | *(publishing)* the build has more files, bytes or path bytes than `max_site_files`, `max_site_mb` or 2 MiB |
| `cloud-site-preview-link` | *(publishing)* the build contains the user's private preview address |
| `cloud-sites-damaged` | *(publishing)* `index.json` or `blocks.json` cannot be read, or `index.json` is missing while snapshots exist: nothing is served (503), publishing answers 503, nothing under `sites/` is deleted until it is repaired |
| `cloud-sites-full` | *(publishing)* the disk gate refused a publish (§13.13 Disk) |
| `cloud-login-not-publishable` | *(publishing)* the user's login cannot be a host name under `publish_domain` (§13.13 Logins) |
| `cloud-publish-not-allowed` | *(publishing)* `publishing.access` and the ACL's `publish` key do not let this user publish, or a block stands |

The preview hand-off's 429 uses `cloud-rate-limited`. The other answers of preview access are plain 401, 403 and 404
pages without a code, because a code would tell an outsider which check failed (§13.7 Preview access).

*(M7, templates)* A new project from a template (§13.8) adds API codes — like `exists` or `max-projects` they
answer the dashboard and end the `project-created` reason, they are no refusals of this table:
`unknown-template` (400: not a configured id), `template-unavailable`, `template-too-large`, `template-invalid`,
`not-a-project`, `timeout` and `outdated` (`TEMPLATE_ERROR_CODES` in `src/shared/cloudApi.ts`), and `busy` (409:
one create from a template per user at a time).

*(M7, publishing)* Publishing (§13.13 API) adds API codes, answers of the routes and the publish operation like the
template codes above (`PUBLISH_ERROR_CODES` in `src/shared/cloudApi.ts`): `not-published`, `login-not-publishable`,
`publish-not-allowed`, `publish-blocked`, `too-many-sites`, `busy`, `sites-full`, `sites-unavailable`,
`audit-failed`, and the operation's `nothing-built`, `no-such-build`, `too-large`, `refused-content`,
`preview-link`, `changed`, `interrupted`, `outdated`, `cancelled`, `timeout` and `failed`.

*(M7, zip)* Download .zip and New project from a `.zip` (§13.15) add API codes (`ZIP_ERROR_CODES` in
`src/shared/cloudApi.ts`). Like the template codes they answer the editor and the dashboard and end the
`project-created` / `project-downloaded` reasons; they are not refusals of this table: `zip-too-large` (409 for a
download, 413 or a failed operation for an upload, with a `rule`), `history-unavailable` (409: `no-git`, `nested`,
`gitfile`, `alternates`, `outside`, `reftable`; the check's `historyProblem` can also be `git-metadata`, which the
mint answers as `zip-too-large` `git-metadata`), `busy` (409), `audit-failed` (503, as for Publish; the workspace's
own `starting` / `busy` / `full` answers stay what they are), `zip-invalid` and `not-a-project` (with a rule of
`ZIP_RULES`, `src/shared/zipRules.ts`), `upload-missing`, `upload-failed`, `not-waiting` (409: a `PUT` for an
operation that does not wait for one), `timeout` and `outdated`. A download token that cannot be used is a plain
404. The warnings are `ZIP_WARNING_RULES` (`agent-files`, `case-collision`, `windows-name`, `name-codepage`,
`refs-dropped`, `ignored-skipped`, `history-empty`).
