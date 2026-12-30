# AGENTS.md — working on templates/

Read `README.md` in this folder first (what is here and who reads it), then the repo-level
`AGENTS.md`, `docs/spec.md` (§2, §3, §4, §6, §8 and §10 are binding for this area) and `PROCESS.md`.

**Do not confuse the two manuals.** This file is for you, changing halugraph's template.
`project/AGENTS.md` is the manual of the compiler agent inside a user's project — you edit it as
content, you do not follow it.

## Hard rules

1. **`project/` contains only files that belong in a user's project.** No tests, no dotfiles (use the
   `_` prefix: `_hlg`, `_gitignore`, `_gitattributes`, `_claude/`, `_codex/`, `_mcp.json`; `opencode.json` is no
   dotfile; never a `.opencode/` folder — OpenCode installs a package into each one), no `node_modules`, no JavaScript sources (generated
   apps and the vite-app template are TypeScript) — except the MCP relay `tools/cmd/halugraph-mcp.mjs`, which
   the agent CLI runs with plain `node` (no build step, no dependencies, Node >= 18). Tests go directly into `templates/*.test.ts`; the
   python client `project/tools/cmd/halugraph-client` is tested by `client/tests/` (python unittest).
   The only binary files are the example's attachments in `project/assets/`, written by
   `example-assets.ts` (never by hand, never by another tool — their names are content addresses).
2. **Placeholders**: only `{{PROJECT_NAME}}`, `{{PROJECT_DESCRIPTION}}`, `{{HALUGRAPH_VERSION}}`,
   `{{CREATED}}`, and only in `.md .yml .yaml _hlg _gitignore` files (never in `.ts .css .html .json`).
3. **The spec is the contract.** Node type names and default ports equal spec §4 / §3.4 exactly
   (`SPEC_TYPES` / `SPECIAL_TYPES` in `templates.test.ts` mirror the tables; `seed.test.ts` also parses
   §3.4, §4, §4.3, §6.1 and §6.2 straight from `docs/spec.md`, so a spec edit fails the tests until the
   template follows). Client commands and flags equal spec §6.1. Folder conventions and steps equal
   spec §8. If something must change, change the spec through its owner in the same change.
4. **Graph and node-type YAML is canonical.** Files must be byte-identical to what
   `serializeGraphYaml` / `serializeNodeTypeYaml` (src/shared) write, so the user's first save does not
   produce a noisy diff. Links are stored on both ends and already normalized (`normalizeGraph` is a
   no-op). Seeded graphs validate with zero errors; warnings and infos must equal the `ALLOWED` list
   in `seed.test.ts` (today only `unconnected-output-node` on `main`), each entry with its reason.
   Fix content rather than growing that list.
5. **Every command the agent is told to run is verified.** Literal `tools/cmd/halugraph-client …` lines
   must parse with the real client (`docs-client.test.ts`); shell commands in `process/compile.md`
   (copy, reuse, type-check, build, verify) must be in the `CMD` table of `compile-procedure.test.ts`,
   which runs them. A procedure never uses `cd` (Claude Code's shell keeps its working directory;
   everything is project-root-relative) and never `sleep`s (waiting for halugraph is `ping --wait`).
   Shell commands stick to what Git Bash on Windows provides (`mkdir cp diff tee tail grep ls cat`,
   `node` one-liners), use relative `/` paths, and never pass a Windows program (node, npm, the client's
   python) an argument that *starts* with `/` — Git Bash rewrites it into a Windows path (a
   `compile-procedure.test.ts` guard checks every `CMD` entry).
9. **Windows is a first-class platform (M4, spec §10).** Tests that run the agent's commands use the
   helpers in `testPlatform.ts`: `sh()` (Git Bash on Windows, found through `git --exec-path` — never
   `bash` from the PATH, which is WSL's there), `findPython()` (never a bare `python3`: on Windows it may be
   the Microsoft Store stub), `linkDir()` (a junction) and `copyDir()` (never `fs.cpSync` into a
   non-ASCII path). A Windows-only skip names its reason and its counterpart. `project/tools/cmd/halugraph-client`
   stays LF with its `#!/bin/sh` launcher lines first; `halugraph-client.cmd` stays CRLF. Verify on real
   Windows with `node scripts/win-test.mjs --key <k> -- npx vitest run --project node templates/`.
6. **The runtime stays tiny, typed and dependency-free.** `hlg-runtime.ts` is copied verbatim into every
   compile. Additive API changes only (node modules reused from older compiles must keep working);
   bump `HLG_RUNTIME_VERSION`; every exported value and type is documented in
   `process/templates/vite-app/README.md` and every export and interface member has TSDoc (tests enforce
   both); no `any`, no `@ts-…` suppressions. Generated code must not need casts for ordinary Web APIs:
   when typical code for a node type needs one (an event type, a missing DOM declaration), fix the
   runtime's types or document the pattern in `process/compile.md` §4.4 — with a test that type-checks it.
   It must type-check under both the vite-app `tsconfig.json` (what users get, `vite-app.test.ts`) and
   the repo options (`templates/tsconfig.json`).
7. **Keep the pairs in sync** — each of these says the same thing twice, for different readers:
   - `hlg-runtime.ts` ↔ `process/templates/vite-app/README.md` ↔ `process/compile.md` §4;
   - the vite-app `tsconfig.json` ↔ `process/compile.md` §4.4 (TypeScript conventions) and the Step 10
     error-code table (`compile-procedure.test.ts` produces every code for real);
   - `nodes/output.yaml` ↔ the reference `src/nodes/examples/hello-button/app.ts`;
   - `graphs/examples/hello-button.yml` ↔ the reference compile (a test compares nodes and wires);
   - `process/compile.md` §6 port conventions ↔ port descriptions in `nodes/**`;
   - `project/AGENTS.md` ↔ `project/tools/README.md` (who may add tools) ↔ spec §6.2 event table;
   - *(manual split)* `project/process/client.md` (the compact command table with every flag, and what you need →
     which command) ↔ `project/AGENTS.md` §8 (every command by name) ↔ `project/tools/doc/halugraph-client.md`
     (the full reference, opened on demand) ↔ the client's parser (`client/tests/test_docs.py`, `test_spec.py`) ↔
     spec §6.1;
   - *(manual split, spec §2.3)* `project/AGENTS.md` is THE LOOP, every rule the loop and its safety need, and an
     index of `process/`: its 13 headings ↔ spec §2.3's heading table (an API — the server's texts, the frozen
     relay, the client's `--help`, `tools/doc` and `process/` cite them; a new section is appended as §14); each
     `project/process/agent-<agent>.md` ↔ its loader (`CLAUDE.md`'s second line, `opencode.json` `instructions`,
     AGENTS.md §12 for Codex) ↔ `AGENT_NOTES` in `agentsMdBudget.ts` ↔ spec §2.3's file table. A notes file is for
     the lead agent only (subagents load it too), stands alone (no `§`: `halugraph init` may put it next to an
     older manual) and holds no loop command; a loop rule stays in AGENTS.md until `manual-load.test.ts` proves the
     agent's loader. `manual.test.ts` checks all of it, `manual-load.test.ts` (opt-in) what the real CLIs load;
   - *(M6)* `project/AGENTS.md` §13 (the MCP loop in a few lines; *(manual split)* §2 the rule for a wait that comes
     back unfinished, "moved to the background") ↔ `project/tools/doc/halugraph-mcp.md` (one
     row per tool, the spec's arguments) ↔ spec §6.5's tools table, resources and wait limits ↔ the server's
     MCP tools (`src/server/mcp/`); the relay's constants ↔ `src/shared/api.ts` (`MCP_*`); `_mcp.json` ↔ spec
     §6.5's literal ↔ `[mcp_servers.halugraph]` in `_codex/config.toml` (same command line) ↔ the relay's
     error texts quoted in its reference (`mcp-template.test.ts` checks every one of these);
   - *(OpenCode)* `project/opencode.json` ↔ spec §6.5's literal (byte for byte, key order included: OpenCode applies
     the last matching rule) ↔ `_mcp.json` (`mcp.halugraph.command` = its command + args) ↔ `_codex/config.toml`
     (`tool_timeout_sec` = `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC` = `timeout` / 1000) ↔ `_claude/settings.json` (the bash
     allows = its `Bash(…)` / `PowerShell(…)` rules + exactly `OPENCODE_EXTRA_BASH`; the edit rules = its `Edit(…)`
     allows and denies, compile ids spelt by shape; *(OpenCode denies)* the bash denies = its `Bash(…)` denies, after
     every allow) ↔ the agent blocks (explore reads only, general has no halugraph
     tool and no client command, plan edits only `.opencode/plans/`) ↔ spec §11.10's verdict table ↔ `_gitignore`
     (`.opencode/plans/`). `opencode.test.ts` checks all of it with a copy of OpenCode's matcher (`opencodeRules.ts`,
     MIT, pinned to 1.18.34, unchanged in 1.19.6); OpenCode ignores keys it does not know, so only the opt-in run with the real OpenCode
     proves what it applies — run it for every version added to `OPENCODE_CHECKED_VERSIONS` (PROCESS.md). Other
     MCP servers' tools stay allowed (OpenCode's default; the README says so). AGENTS.md names OpenCode's tools
     (`halugraph_…`), its hello name and `opencode.json` in a few words only: its size budget is one constant,
     `agentsMdBudget.ts`. The budgets in bytes, with the same numbers in spec §2.3: `AGENTS.md` < 17000,
     `process/client.md` < 4600, `AGENTS.md` with an agent's loader and notes < 19700. *(graphs by default)*
     `process/graphs.md` < 9600;
   - *(M6)* the MCP settings ↔ the artist docs: `docs/user/agent.md` › *Connected via MCP* names the seeded
     files, and `docs/user/troubleshooting.md` › *MCP* quotes `.claude/settings.json`'s
     `"CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS": "0"` and both numbers of `[mcp_servers.halugraph]`
     (`tool_timeout_sec`, `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC`) — `src/ui/panels/docs/mcp.test.ts` fails until the
     docs follow a change; `claude mcp list`'s words there match `project/tools/doc/halugraph-mcp.md`;
   - `process/review.md` §2 (what each validator finding means for a compile) ↔ the codes in
     `src/shared/validate.ts` (`seed.test.ts` fails when a new code is not covered);
   - `process/compile.md` Step 11 ↔ the notifications the server sends on `compile done` (spec §5.6):
     the agent must not repeat them;
   - *(graphs by default)* `process/graphs.md` ↔ message step 2 (`src/server/instructions.ts` `drawStep`, the same rules for
     projects without the file) ↔ `project/AGENTS.md` §5 and §7 ↔ the operations of `src/shared/graphEdit.ts`
     (`graphs-guide.test.ts` applies its example and compares the operations);
   - the colour palette in `process/node-authoring.md` ↔ `README.md` here ↔ the node files;
   - *(M3)* the attachment hints in `nodes/**` ↔ `ATTACHMENT_HINTS` in `templates.test.ts` ↔ the hint
     table in `README.md` here ↔ spec §12 (which types get one) ↔ the artist docs: the drop table of
     `docs/user/attachments.md` (*Dropping files on the canvas*, which file becomes which node) and the
     `media/audio` hint example in `docs/user/file-formats.md` (not tested — check them by hand);
   - *(M3)* `project/assets/README.md` (for the artist in the project) ↔ `docs/user/attachments.md`
     (the in-app page: naming, never rename, Clean up, the 50 MB limit, Git LFS);
   - *(M3)* `graphs/examples/sketch-to-app.yml` ↔ `project/assets/*` ↔ `example-assets.ts` ↔ spec §4.3
     (regenerate with `npx tsx templates/example-assets.ts`, which also rewrites the graph's paths);
   - *(M3)* `hlg-runtime.ts` `ctx.attachment` ↔ the vite-app README "Attachments" ↔ `process/compile.md`
     Steps 2 / 7 / 11 and §4.1–4.2 (the `public/assets/<nodeId>/` copy, the `g.add` meta, the stale
     sweep) ↔ the `embed*` / `stale` commands in `compile-procedure.test.ts`.
8. **Write for the reader.** Agent-facing text is imperative, concrete and scannable (short sections,
   tables, exact commands). Node type texts name Web APIs, data types per port, defaults, ranges, edge
   cases and what "done" means — and describe the kind of node, never one particular use (that is the
   instance's `action`). Artist-facing text avoids jargon.
10. *(plugins)* **Plugins and skills.** `_claude/settings.json` enables exactly the plugins of
   `claude-plugins-catalog.json` (skills only: no hooks, MCP or LSP servers, commands or agents) and declares only
   `anthropic-agent-skills`, as a plain GitHub source (spec §2.1). halugraph's skills live twice, byte for byte, in
   `_claude/skills/` and `_codex/skills/`, follow spec §2.1's rules and compile.md §8's table; edit both copies.
   compile.md §8 bounds every skill. A new default plugin or skill needs the spec, the catalogue or the table, the
   docs and passing opt-in runs (`HALUGRAPH_TEST_CLAUDE_PLUGINS=1`, `HALUGRAPH_TEST_CLAUDE_SESSION=1`, the Codex and
   OpenCode listing checks). Its deny rules follow spec §2.1 (the settings bullet's list, in order); a change re-runs the opt-in session check
   (`HALUGRAPH_TEST_CLAUDE_SESSION=1`), and no command a procedure gives may match one
   (`claude-plugins.test.ts` #5b). *(OpenCode denies)* A change of its `Bash` denies changes `opencode.json` and spec
   §6.5's literal too (the same rules, after every allow) and re-runs `HALUGRAPH_TEST_OPENCODE`. Every opt-in run
   of the real Claude Code goes through `claudeTestEnv.ts` and
   `claudeFakeApi.ts`: a scratch home, the fake API as the only model address, never a permission-bypass flag; a
   run whose commands a deny rule must stop also gets `installCommandShims` first on the PATH and asserts that no
   shim was called (a regression must fail the test, never run the command).

## How to add or change a node type

1. Add/adjust the row in `SPEC_TYPES` (or `SPECIAL_TYPES`) in `templates.test.ts` — after the spec
   table changed — and run the tests: they fail.
2. Write `project/nodes/<category>/<name>.yaml` with lowercase keys in this order: `description`,
   `category`, `color` (the category's colour), `icon`, `function`, `approach`, `deliverables`,
   `preconditions`, `inputs`, `outputs`. Mention every port by name in the core fields. Port names
   YAML 1.1 reads as booleans (`y`, `on`) are quoted.
3. Make it canonical: parse and re-serialize it with `src/shared` (or copy the style of a sibling) until
   the serializer test in `seed.test.ts` passes. A quick way:
   `npx tsx -e "import fs from 'node:fs'; import {parseNodeTypeYaml, serializeNodeTypeYaml} from './src/shared/index'; const f='templates/project/nodes/<category>/<name>.yaml'; fs.writeFileSync(f, serializeNodeTypeYaml(parseNodeTypeYaml(fs.readFileSync(f,'utf8')).value))"`
   (the same with `parseGraphYaml`/`serializeGraphYaml` for a graph).
4. If an example graph should use it, see below. If it needs a runtime helper, add it with tests.

## How to change the attachment example or its files

Edit `buildSketch()` / `chimeSamples()` in `example-assets.ts`, run `npx tsx templates/example-assets.ts`
(it replaces the files in `project/assets/` and the `file:` paths in the example graph), `Read` the new
PNG, and run `npx vitest run templates/`. Only pen strokes and the shapes of the sketch pad (line,
arrow, rect, ellipse — `src/ui/attachments/sketch/model.ts`) may appear in the sketch, in the pad's
palette, so the PNG shows exactly what **Edit sketch** reopens. Use only deterministic arithmetic
(`dsin`/`dcos`, `mulberry32`, `Math.sqrt`) — never `Math.sin`, `Math.random` or zlib.

## How to change a seeded graph

Edit the YAML by hand or build it with `src/shared` graph operations; keep both ends of every link,
~260 px between columns, no overlaps (the test uses a 220 × (90 + 24·ports) box), a meaningful
artist-style `action` on every node and an explanatory `comment`. Examples have exactly one `output`
node with `content` wired. If you change `graphs/examples/hello-button.yml`, update the reference
compile in `process/templates/vite-app/src/` in the same change. Then run
`npx vitest run templates/seed.test.ts`: it validates, resolves and re-serializes every graph with the
real `src/shared` exactly as a seeded project would be loaded. A subgraph node's ports must equal the
target's `graphInterface` names in order (the editor's `syncSubgraphPorts` must be a no-op).

## How to change the compile procedure

Change `process/compile.md`, then the `CMD` table (and assertions) in `compile-procedure.test.ts`.
Check tsc's and Vite's actual output when you document log markers or error codes — the test produces
each one and asserts it. Keep the step numbers contiguous (a test checks the order generate →
type-check → build → fix, and every "Step N" cross-reference).

## How to change the MCP relay (`project/tools/cmd/halugraph-mcp.mjs`, M6)

It is seeded once and then **frozen in each project**, so treat its behaviour as a protocol: the server must
keep serving every relay generation ever seeded. TDD in `mcp-relay.test.ts` (helpers through the library
import; behaviour through the spawned relay against `FakeHalugraph` — extend the fake rather than the relay
when a test needs a server behaviour). Rules:

- Dependency-free Node ESM, Node >= 18 (run the relay tests on it: `HALUGRAPH_TEST_RELAY_NODE=<node 18>`, see
  PROCESS.md); `node:` built-ins only; stdout is JSON-RPC only (every test checks each stdout line; a line
  from the server that is not JSON is dropped, never forwarded), logs to stderr; never interpret MCP beyond
  what spec §6.5 lists (in-flight ids, the handshake, the log level, subscriptions); bytes are forwarded
  unchanged.
- Never block its event loop: no synchronous read of anything but a small regular file, and that one with a
  fixed size (`readInstance` → `readSmallFile`: stat, open without blocking, fstat the handle, read into a
  buffer of size + 1 — a FIFO or a link to `/dev/zero` as `util/instance.json` would otherwise hang the relay
  past end of stdin, SIGINT and SIGTERM, and a blocked event loop also silences the watchdog). A test forbids
  `readFileSync` / `readFile` / `createReadStream` in the relay. The client's `read_instance` follows the
  same rule. (The one runaway relay ever seen — 99% CPU, 13.8 GB and growing, orphaned under `/init` — had
  exactly this signature; see PROCESS.md, review log 2026-10-01 `watchdog`.)
- Nothing may grow without bound (`LIMITS`, each tested through the spawned relay with
  `HALUGRAPH_MCP_TEST_LIMITS`, which can only lower them): stdout full → stop reading halugraph (and stdin,
  for offline answers); halugraph full → stop reading stdin; client lines waiting for a connection attempt
  are capped; lines are capped both ways (`lineSplitter`'s `maxBytes`: a line is never held beyond it); log
  lines nobody reads are dropped. Every pause has its release (tested: a hold that is never released is a
  hung relay). A new buffer, queue or map needs its bound and a test that floods it.
- The watchdog (unref'd interval, `watchdogMs`): the agent CLI gone (`parentGone`: POSIX — the parent
  changed; Windows — the parent pid no longer runs) → exit 0; stdout or halugraph taking nothing for
  `stallMs` (counted in watchdog looks, not wall time: a process stopped with Ctrl+Z is not stalled) → exit 1
  / connection dropped; memory over `maxRssBytes` → exit 1. Each says why on stderr. On Windows, Node
  writes stdio pipes synchronously: a write to a client that does not read waits there (nothing piles up,
  but the watchdog cannot run until the client reads or goes away).
- A connection attempt costs syscalls: a burst of client messages while halugraph is down costs one
  attempt, not one each (`failedAttempts`).
- Retries back off (250 ms → 5 s) and start over only after a session that lasted (`STABLE_MS`): a
  halugraph that accepts and drops each connection must not get a reconnect storm (each reconnect sends
  `list_changed`, which makes the client re-list).
- Its constants mirror `src/shared/api.ts`; a change there needs a new relay generation (`RELAY_VERSION`)
  and a server that still accepts the old one.
- Offline it answers `initialize` with the client's version when it is in its `MCP_PROTOCOL_VERSIONS`, and on
  reconnect it replays the client's own `initialize` (the server's answer is swallowed): the server must keep
  negotiating every version a seeded relay lists, or relay and server would tell the client different ones.
- Trust and connection rules equal the client's (`tools/cmd/halugraph-client`: `instance_matches`,
  `is_local_address`, `socket_candidates`) and the server's (`src/server/instance.ts` `sameRoot`,
  `platform.ts` `rootKey`); change them together.
- Platform rules are pure helpers with a `platform` argument, tested for both platforms everywhere and for
  real on Windows (`node scripts/win-test.mjs --key <k> -- npx vitest run --project node templates/mcp-`).
- Change `tools/doc/halugraph-mcp.md` alongside (its error texts are quoted from the relay and checked).

## How to change the client (`project/tools/`)

The client's first lines are its sh launcher (`#!/bin/sh`, then `"""":` — a no-op for sh, the start of a
string for python — up to the closing `"""`): never put `"""` or a backslash inside that block, end every
path with `exec` or `exit`, and change `tools/cmd/halugraph-client.cmd` alongside (`test_launcher.py`
covers both, on Windows for real). TDD in `client/tests/` (python, stdlib unittest — see its README): add the failing test, change
`project/tools/cmd/halugraph-client`, then document the command/flag in
`project/tools/doc/halugraph-client.md` (in the command's own section — `test_docs.py` checks that)
and in the table of `project/process/client.md` (a new command also by name in `project/AGENTS.md` §8, *(manual
split)*). A new flag also goes
into spec §6.1 (through its owner) and `CLIENT_COMMANDS` in `templates.test.ts`; until the spec has
it, list it in `PENDING_SPEC_FLAGS` in `seed.test.ts`.
