# AGENTS.md — working on the vibegraph codebase

You are working on **vibegraph itself** (the tool), not on a vibegraph *project*. (Projects get their own
AGENTS.md from `templates/project/AGENTS.md`.)

## Read first

1. `docs/spec.md` — the binding specification (formats, API, protocol, UI behaviour, diagnostic codes).
   If you change a contract, update the spec in the same change.
2. `src/shared/types.ts`, `src/shared/api.ts` — the typed contracts shared by server, UI and client.
3. `PROCESS.md` — how we work (TDD, parallel tests, milestones, reviews, wip builds).
4. `docs/architecture.md` — how the pieces fit.
5. The `README.md` / `AGENTS.md` / `PROCESS.md` of the folder you are changing (table below).

## Repository map

| path | what | read |
|---|---|---|
| `src/shared/` | isomorphic model: types, YAML io, links, graph ops, node attachments (`attachments.ts`: asset names / paths, ops, drop targets, unused assets), validation, resolution, JSON coercion (no Node/DOM deps) | [README](src/shared/README.md) · [AGENTS](src/shared/AGENTS.md) · [PROCESS](src/shared/PROCESS.md) |
| `src/server/` | Node server + CLI: init, store, git, watcher, instances, agent bridge, compiles, security, HTTP API, WebSocket, the preview origin (`preview.ts`), attachment assets (`assets.ts`, `assetSniff.ts`, `assetRoutes.ts`) | [README](src/server/README.md) · [AGENTS](src/server/AGENTS.md) · [PROCESS](src/server/PROCESS.md) |
| `src/ui/` | React web UI (MUI, dockview-react, @xyflow/react, zustand, CodeMirror): graph editor, Inspector, panels, node type editor, docs, tutorial, attachments (`attachments/`: viewer, capture, upload progress, drop guard; `attachments/sketch/`: the sketch pad, own README / PROCESS) — built by Vite into `dist/ui` | [README](src/ui/README.md) · [AGENTS](src/ui/AGENTS.md) · [PROCESS](src/ui/PROCESS.md) · [attachments](src/ui/attachments/README.md) · [sketch pad](src/ui/attachments/sketch/README.md) |
| `templates/project/` | files seeded into new projects (AGENTS.md, process/, tools/, nodes/, graphs/, assets/ …) — product content | [README](templates/README.md) · [AGENTS](templates/AGENTS.md) · [PROCESS](templates/PROCESS.md) |
| `templates/project/tools/cmd/vibegraph-client` | the python3 agent client (stdlib only); its reference is `tools/doc/vibegraph-client.md` next to it | [client/tests/README](client/tests/README.md) |
| `templates/*.test.ts`, `templates/tsconfig.json`, `templates/example-assets.ts` | template tests (never inside `project/`, which is copied verbatim); `example-assets.ts` regenerates the seeded example's `assets/` files deterministically (`npx tsx templates/example-assets.ts`) | [templates/README](templates/README.md) |
| `client/tests/` | python unittest suite for the client + `client-server.test.ts` (real server) | [README](client/tests/README.md) |
| `client/client.integration.test.ts` | every client command against an in-process server | — |
| `e2e/` | Playwright end-to-end tests (real server + real UI build + python client as the fake agent); `parent-watch.mjs` stops servers whose runner died | [README](e2e/README.md) · [AGENTS](e2e/AGENTS.md) |
| `docs/` | `spec.md`, `architecture.md`, user docs (`docs/user/*.md`, bundled into the UI) | — |
| `bin/vibegraph.js` | launcher: bundled `dist/server/cli.mjs`, else the sources through tsx | — |
| `scripts/` | `build.mjs` (UI + server bundle), `dev.mjs` (dev mode), `make-wip.mjs` (wip builds), `screenshots.mjs` (visual QA: every panel / state / tutorial step, dark + light, real server) | — |
| `wip/<timestamp>/` | work-in-progress builds for the user to try (each has a README.md; index in `wip/README.md`) | — |

## Commands

```bash
npm test                          # vitest: projects "node" (shared/server/templates/client/scripts) + "ui" (jsdom), parallel
npx vitest run src/shared         # just one area
npx vitest run templates/         # the template tests (trailing slash: excludes src/server/templates.test.ts)
npm run test:py                   # python client tests (client/tests, unittest discover)
npm run typecheck                 # tsc --noEmit for the repo AND for templates/tsconfig.json
npm run build                     # dist/ui (vite) + dist/server/cli.mjs (esbuild bundle)
npm run test:e2e                  # playwright; global setup builds the UI into a temp dir (no prior build needed)
npx playwright test e2e/x.spec.ts --workers=3 --output <private dir>   # one spec; own output dir (or PW_OUTPUT_DIR=<dir>)
npm run test:all                  # typecheck + test + test:py + build + test:e2e
npm run dev                       # server from source on .dev-project/ + Vite dev server with proxy
npm run wip -- --notes <file.md> --title "<title>"   # wip/<timestamp>/ with a README (see PROCESS.md)
node scripts/screenshots.mjs <outDir> [--theme dark|light|both] [--size 1600x1000,1280x800] [--only <regex>]
                                  # visual QA screenshots against a real server (builds the UI unless --ui-dir)
```

Typecheck only your paths while others work in parallel:
`npx tsc --noEmit -p tsconfig.json 2>&1 | grep -E '<your paths>'` must print nothing.

## Rules

* **TDD.** Write the failing test first. Every module gets a sibling `*.test.ts(x)`; cover edge cases
  exhaustively (empty/malformed input, unicode, paths with spaces, concurrency, timeouts).
* Keep `src/shared` pure (no `node:*`, no DOM). Server code may use Node APIs; UI code must not.
* Never block the UI: long operations show progress but keep the app interactive.
* Mutating HTTP requests are JSON only (the single exception: the raw attachment upload `PUT /api/assets`,
  which still refuses CORS-safelisted content types — spec §5.3); never add CORS.
* **Deleting user files is conservative.** Anything that decides "unused, so delete" (attachment clean-up,
  untracked uploads at save) treats a file as used when in doubt: another Unicode form or letter case, a
  graph file that cannot be parsed, an upload still in flight (spec §12).
* Don't add dependencies casually; if you must, say why in the commit message.
* Tests must be parallel-safe: temp dirs via `fs.mkdtemp(os.tmpdir())`, ephemeral ports (`--port 0`),
  `VIBEGRAPH_HOME` pointed at a temp dir, no shared global state. Nothing a test spawns may outlive it —
  not even a killed runner: spawn servers with `spawnNodeWatched` (`src/server/testSpawn.ts`; e2e: `launchServer`).
* **Seeded randomness only.** Randomized / property tests use `makeRng(seed)` from
  `src/shared/testHelpers.ts` and name the seed on failure — never `Math.random` in tests. Library code
  also avoids `Date.now` and `localeCompare` (guarded by `src/shared/index.test.ts`).
* **Load-robust performance budgets.** Measure with `cpuMs(fn, { runs })` from `src/shared/testHelpers.ts`
  (JIT warm-up, best of N on the thread CPU clock), never one `performance.now()` / `Date.now()` sample —
  that also counts time the test spends descheduled on a busy machine. Keep the budget itself tight.
* **Private Playwright output.** Several Playwright runs in one checkout delete each other's
  `test-results/`: always pass `--output <your dir>` (or set `PW_OUTPUT_DIR`).
* **UI changes get a visual check** in dark AND light (`scripts/screenshots.mjs`, then look at the images).
* **The spec is tested.** `client/tests/test_spec.py` enforces the spec §6.1 command table against the
  python client, and `templates/seed.test.ts` parses spec §3.4, §4, §4.3, §6.1 and §6.2 against the seeded
  project. A change to those tables needs the matching client / template change **in the same commit**,
  and those sections must not gain other tables (spec §9.1).
* **Contracts are additive.** `types.ts` / `api.ts` only gain optional fields; new diagnostic codes go into
  the module header, the area README and spec Appendix A.
* Mutation-check review fixes: temporarily undo the fix (copy the file to your scratch dir — never use git
  for this, others share the working tree), watch the test fail, restore.
* Keep docs current: README (user-facing overview), docs/user (how to use), docs/spec (contracts),
  the folder's README/AGENTS/PROCESS, CHANGELOG.md (what changed).
