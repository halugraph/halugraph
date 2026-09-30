# PROCESS.md — how vibegraph is built

## Principles

* **Spec first.** `docs/spec.md` + `src/shared/{types,api}.ts` define the contracts before code is written,
  so independent parts (shared model, server, UI, client, templates) can be built in parallel.
* **TDD.** Red → green → refactor. Tests are the executable spec; aim for exhaustive edge-case coverage.
* **Parallel everything.** vitest runs files concurrently; Playwright runs fully parallel with one temp
  project + server per test; python tests are independent.
* **Integrate continuously.** After every milestone: full test suite, typecheck, build, a `wip/` build
  with a README describing what can be tried, and a git commit.
* **Document as you go.** Every area keeps its own `README.md` (what it does), `AGENTS.md` (rules for
  changing it) and `PROCESS.md` (loop, test techniques, review checklist, review log); the root docs link
  them (see the repository map in `AGENTS.md`).

## Milestones

| # | milestone | status | contents |
|---|---|---|---|
| M0 | Scaffold & contracts | **done** | toolchain, configs, spec, shared types/api, repo docs |
| M1 | Headless core + UI foundation | **done** | shared model library, server (CLI/init/API/agent bridge/compiles/previews), python client, project templates & standard node library (75 types, 8 graphs), UI foundation (workbench shell, store, commands, dialogs, notifications), e2e harness; first wip build `wip/20260928-221128/` |
| M2 | Web UI | **done** | graph editor (incl. custom per-instance ports: a `+` after the last port of each side, named / described / wired in one step, `custom: true` in resolved graphs — spec §7.3), Inspector, Explorer / Library / Problems / Agent / Preview / Compiles / History / Welcome panels, node type editor, Docs panel + 13 user-guide pages, shortcuts dialog, interactive tutorial (13 steps); TypeScript vite-app template (type-check step); previews on their own origin; `scripts/screenshots.mjs` (visual QA); e2e journeys with real mouse and keyboard. Addendum: seeded compile folders — each compile starts from a copy of the previous app incl. `node_modules` (`seedCopy.ts`, `seededFrom`, compile.md Steps 6–7 update in place) — and deleting compiles (`DELETE /api/compiles/<id>`, Delete compile / Delete old compiles… in the Compiles panel) (spec §5.6) |
| M3 | Node attachments | **done** | files on node instances (spec §12): **reference** attachments guide the agent (layout sketches, screenshots, mood boards, example sounds), **embedded** ones ship inside the app (a sample for media/audio, a picture for media/image, data, fonts …). Content-addressed `assets/` with streamed, sniffed, size-limited uploads served inert (CSP sandbox); saves commit referenced files only; conservative clean-up; snapshots into `input/assets/`; typed `ctx.attachment()` in vg-runtime 2.1.0. UI: Inspector Attachments section, viewer, record audio / take photo, the sketch pad (PNG + editable strokes in an iTXt chunk, Draw over it…), canvas badges / thumbnails / inline audio / file drops / screenshot paste, Problems actions; the `examples/sketch-to-app` graph; an attachments e2e journey |
| M4 | Windows support | planned — next | named-pipe/TCP transport, `.cmd` launchers, path/line-ending/atomic-write hardening, docs; verified on real Windows via WSL interop (Windows Node + Git + Python) |
| M5 | Integrated terminal & agent launcher | planned | terminal panel in the web UI (xterm.js over a WebSocket to a server-side PTY in the project root); "Start agent" launcher: Claude Code, Codex, or manual instructions; Codex compatibility of the agent protocol and project template (spec §11); incl. Windows (ConPTY, `.cmd` CLIs) since M4 comes first |
| M6 | MCP transport | planned | MCP server over the same agent bridge: stdio shim `tools/cmd/vibegraph-mcp` → unix socket, `.mcp.json` in the project template, tools/resources/prompts mirroring the CLI client (CLI stays) |
| M7 | Integration | planned | e2e suite incl. scripted fake agent loop (CLI and MCP, launched from the terminal), real-agent smoke tests with Claude Code and Codex, polish |
| M8 | Review & hardening | planned | multi-lens review (correctness, UX, security, docs), fixes, final docs, final wip |

## How a milestone is built

The milestones are built by several engineers (human or agent) **in parallel in one working tree**, then
reviewed and integrated:

1. **Plan & split.** The coordinator splits the milestone into areas with **strict file ownership**
   (e.g. `src/shared/**`, `src/server/**`, one UI panel folder). Cross-area contracts are fixed first
   (spec, `types.ts` / `api.ts`, and for the UI `src/ui/state/*`, the command registry and the event bus).
2. **Build.** Each engineer works test-first inside the paths they own, keeps their files compiling at all
   times, and documents the area as they go. Nobody installs dependencies, edits `package.json`, or runs
   `git commit` / `stash` / `reset` / `checkout` — the coordinator commits. A failure caused by someone
   else's in-progress files is waited out, not fixed in their files. Needed changes outside one's paths go
   into the result as **requests for others**; contract-visible decisions go in as **deviations**.
3. **Adversarial review.** A reviewer per area re-reads the spec and the code, hunts real bugs (and
   test gaps: a test that cannot fail is a finding), writes a **failing test first** for each, fixes it,
   **mutation-checks** the fix (undo it, see the test fail, restore — using a scratch copy, never git) and
   records the result in the area's `PROCESS.md` review log.
4. **Integrate.** The coordinator applies the requests for others, runs everything (below), fixes
   integration breaks, and the documentation steward folds every deviation and decision into
   `docs/spec.md`, `docs/architecture.md`, `CHANGELOG.md` and the root docs — verified against the code.
5. **Ship.** A wip build for the user, then one commit for the milestone.

Verification before a commit:

```bash
npm run typecheck && npm test && npm run test:py && npm run build && npm run test:e2e   # = npm run test:all
```

Run timing-sensitive suites (watcher, locks, long polls, WebSocket coalescing) several times in a row and
once under load (the full `node` project) to catch flakiness.

**Flake hunt** (before a milestone commit): repeat the timing-sensitive vitest suites 5× and the
timing-sensitive e2e specs with `--repeat-each=3`, then again while the full vitest suite (and a full
Playwright run) runs concurrently. Fix flakes at the root — CPU-time budgets (`cpuMs`), tracking in-flight
work, installing handlers before announcing readiness — never with retries or sleeps.

**Visual QA** (UI work): `node scripts/screenshots.mjs <outDir>` (options: `--help`) screenshots every
panel, state, menu, dialog and tutorial step in dark and light at 1600×1000 and 1280×800 against a real
server; look at the pictures (both themes) before calling UI work done. The older
`src/ui/test/screenshots.mjs` uses the mock server and covers less.

## WIP builds

```bash
npm run wip -- --notes <file.md> --title "<title>"      # --skip-build reuses an existing dist/
```

`scripts/make-wip.mjs` runs the build (`scripts/build.mjs`, unless `--skip-build`), then creates `wip/<YYYYMMDD-HHMMSS>/`:

```
wip/<ts>/README.md        title, source commit (+ "uncommitted changes"), how to run it, then your notes
wip/<ts>/vibegraph/       self-contained app: bin/, dist/ (bundled server + UI), templates/, docs/, README.md
```

and regenerates the index `wip/README.md` (newest first). Test files are not copied. Only the READMEs are
committed (`wip/*/vibegraph/` is git-ignored). The notes should say what works now, what to try (with
commands), and the known gaps. Run a build with:

```bash
node wip/<ts>/vibegraph/bin/vibegraph.js /path/to/some/project    # no npm install needed
```

## Lessons learned

* **M2: usage-limit interruption → resume procedure.** A run of parallel builders and reviewers was cut
  off by a usage limit mid-work. What made the resume cheap: every engineer's structured result (summary,
  deviations, docNotes, knownGaps) was saved as JSON in the scratch folder as soon as it arrived, and a
  backup of the working tree was taken. To resume: (1) collect the results that did arrive; (2) for each
  interrupted engineer, start a resume engineer that reads the previous transcript, checks every claimed
  fix against the files and tests (marking them "(prev)"), finishes or reverts half-done work — a red test
  left behind is either a real bug to fix or a test to correct — and only then continues; (3) run the full
  verification before integrating. Never assume interrupted work is complete, or absent.
* **Private Playwright output folders.** Parallel Playwright runs in one checkout shared `test-results/`
  and deleted each other's artifacts mid-run (ENOENT, "Target crashed"). Every run now gets its own
  folder — `--output <dir>` or `PW_OUTPUT_DIR=<dir>` — and `--workers=3` when several engineers run e2e at
  once.
* **Load-robust performance budgets.** Wall-clock budgets (a single `performance.now()` sample) failed
  about 1 run in 3 on a shared, loaded machine. Budgets now use `cpuMs` (warm-up + best of N on the thread
  CPU clock): the same tight budget, no false alarms.
* **Nothing outlives its runner.** A SIGKILLed Playwright worker left a server running for hours. Every
  test-started server now has a stdin pipe plus `e2e/parent-watch.mjs`, so the OS closing the pipe stops
  it however the runner dies.
* **M3: "unused" must mean unused everywhere.** Three places decided whether a file in `assets/` was used —
  the server's clean-up and save, the UI's clean-up, and the UI's Problems list — and each review found
  another way they disagreed (NFD vs NFC names, letter case, a graph file with YAML errors, an upload still
  in flight, an unsaved edit whose saved graph still references the file). Deletions are now conservative
  and share one rule (`unusedAssets` / `looseAssetKey`, plus the server's "mentioned by an unreadable graph
  file"). When a feature deletes user files, write that rule once and test every caller against it.
* **M3: `defaultPrevented` is not "handled".** dockview cancels file drags over its panels without taking
  the files, and an already-active editor tab re-renders without an activation event. Browser-level
  signals shared with a library need an explicit claim (`claimFileDrop`, `onEditorOpened`), and the only
  way to see such bugs is the real browser with real input — the attachments journey found two more that
  unit tests could not (focus lost after the sketch pad, Problems contradicting Clean up).
* **Real input finds real bugs.** The journey specs with the real mouse and keyboard (native HTML5 drag,
  handle drags at laptop size) found four canvas bugs the store-driven tests could not see. Drive at least
  one end-to-end path per feature with real input.

## Definition of done (per feature)

1. Spec updated (if behaviour/contract changed) — including spec tables that tests parse, together with
   the client / template change they check.
2. Unit tests + (where user-visible) e2e test, all green in parallel runs; review fixes mutation-checked;
   UI changes checked visually in dark and light (`scripts/screenshots.mjs`).
3. `npm run typecheck` clean (repo + `templates/tsconfig.json`).
4. User docs updated (`docs/user/…`) when user-visible; the area's README / AGENTS / PROCESS updated.
5. CHANGELOG.md entry.
