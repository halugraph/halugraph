# AGENTS.md — working on templates/

Read `README.md` in this folder first (what is here and who reads it), then the repo-level
`AGENTS.md`, `docs/spec.md` (§2, §3, §4, §6, §8 and §10 are binding for this area) and `PROCESS.md`.

**Do not confuse the two manuals.** This file is for you, changing halugraph's template.
`project/AGENTS.md` is the manual of the compiler agent inside a user's project — you edit it as
content, you do not follow it.

## Hard rules

1. **`project/` contains only files that belong in a user's project.** No tests, no dotfiles (use the
   `_` prefix: `_hlg`, `_gitignore`, `_gitattributes`, `_claude/`, `_codex/`), no `node_modules`, no JavaScript sources (generated
   apps and the vite-app template are TypeScript). Tests go directly into `templates/*.test.ts`; the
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
   - `project/AGENTS.md` §8 (the compact command table the agent uses every day) ↔
     `project/tools/doc/halugraph-client.md` (the full reference, opened on demand) ↔ the client's
     parser (`client/tests/test_docs.py`, `test_spec.py`) ↔ spec §6.1;
   - `process/review.md` §2 (what each validator finding means for a compile) ↔ the codes in
     `src/shared/validate.ts` (`seed.test.ts` fails when a new code is not covered);
   - `process/compile.md` Step 11 ↔ the notifications the server sends on `compile done` (spec §5.6):
     the agent must not repeat them;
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

## How to change the client (`project/tools/`)

The client's first lines are its sh launcher (`#!/bin/sh`, then `"""":` — a no-op for sh, the start of a
string for python — up to the closing `"""`): never put `"""` or a backslash inside that block, end every
path with `exec` or `exit`, and change `tools/cmd/halugraph-client.cmd` alongside (`test_launcher.py`
covers both, on Windows for real). TDD in `client/tests/` (python, stdlib unittest — see its README): add the failing test, change
`project/tools/cmd/halugraph-client`, then document the command/flag in
`project/tools/doc/halugraph-client.md` (in the command's own section — `test_docs.py` checks that)
and, if the agent needs it every day, in the §8 table of `project/AGENTS.md`. A new flag also goes
into spec §6.1 (through its owner) and `CLIENT_COMMANDS` in `templates.test.ts`; until the spec has
it, list it in `PENDING_SPEC_FLAGS` in `seed.test.ts`.
