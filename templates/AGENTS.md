# AGENTS.md — working on templates/

Read `README.md` in this folder first (what is here and who reads it), then the repo-level
`AGENTS.md`, `docs/spec.md` (§2, §3, §4, §6, §8 are binding for this area) and `PROCESS.md`.

**Do not confuse the two manuals.** This file is for you, changing vibegraph's template.
`project/AGENTS.md` is the manual of the compiler agent inside a user's project — you edit it as
content, you do not follow it.

## Hard rules

1. **`project/` contains only files that belong in a user's project.** No tests, no dotfiles (use the
   `_` prefix: `_vg`, `_gitignore`, `_claude/`), no `node_modules`. Tests go directly into
   `templates/*.test.ts`. `project/tools/**` belongs to the client area — read it, never edit it.
2. **Placeholders**: only `{{PROJECT_NAME}}`, `{{PROJECT_DESCRIPTION}}`, `{{VIBEGRAPH_VERSION}}`,
   `{{CREATED}}`, and only in `.md .yml .yaml _vg _gitignore` files (never in `.js .css .html .json`).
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
5. **Every command the agent is told to run is verified.** Literal `tools/cmd/vibegraph-client …` lines
   must parse with the real client (`docs-client.test.ts`); shell commands in `process/compile.md`
   must be in the `CMD` table of `compile-procedure.test.ts`, which runs them. A procedure never uses
   `cd` (Claude Code's shell keeps its working directory; everything is project-root-relative).
6. **The runtime stays tiny and dependency-free.** `vg-runtime.js` is copied verbatim into every
   compile. Additive API changes only (node modules reused from older compiles must keep working);
   bump `VG_RUNTIME_VERSION`; every export is documented in `process/templates/vite-app/README.md`
   (a test enforces it).
7. **Keep the pairs in sync** — each of these says the same thing twice, for different readers:
   - `vg-runtime.js` ↔ `process/templates/vite-app/README.md` ↔ `process/compile.md` §4;
   - `nodes/output.yaml` ↔ the reference `src/nodes/examples/hello-button/app.js`;
   - `graphs/examples/hello-button.yml` ↔ the reference compile (a test compares nodes and wires);
   - `process/compile.md` §6 port conventions ↔ port descriptions in `nodes/**`;
   - `project/AGENTS.md` ↔ `project/tools/README.md` (who may add tools) ↔ spec §6.2 event table;
   - `process/review.md` §2 (what each validator finding means for a compile) ↔ the codes in
     `src/shared/validate.ts` (`seed.test.ts` fails when a new code is not covered);
   - `process/compile.md` Step 11 ↔ the notifications the server sends on `compile done` (spec §5.6):
     the agent must not repeat them;
   - the colour palette in `process/node-authoring.md` ↔ `README.md` here ↔ the node files.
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
Check Vite's actual output when you document log markers or error codes — the test asserts them.
