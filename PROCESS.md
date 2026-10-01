# PROCESS.md — how halugraph is built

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
| M3 | Node attachments | **done** | files on node instances (spec §12): **reference** attachments guide the agent (layout sketches, screenshots, mood boards, example sounds), **embedded** ones ship inside the app (a sample for media/audio, a picture for media/image, data, fonts …). Content-addressed `assets/` with streamed, sniffed, size-limited uploads served inert (CSP sandbox); saves commit referenced files only; conservative clean-up; snapshots into `input/assets/`; typed `ctx.attachment()` in hlg-runtime 2.1.0. UI: Inspector Attachments section, viewer, record audio / take photo, the sketch pad (PNG + editable strokes in an iTXt chunk, Draw over it…), canvas badges / thumbnails / inline audio / file drops / screenshot paste, Problems actions; the `examples/sketch-to-app` graph; an attachments e2e journey |
| M4 | Windows support | **done** | spec §10: named-pipe agent socket (TCP for the python client), `bin/halugraph.cmd`, the client as its own sh / python launcher + `halugraph-client.cmd`, per-shell start commands (cmd.exe / PowerShell / Git Bash, shared with the UI's connect card), Windows signals, port shadowing / excluded ranges, retried writes and bounded removals, case-insensitive containment, exact-spelling lookups, portable names (device names refused everywhere), one real name per served file (8.3 / streams), git portability flags + `.gitattributes`, UNC / WSL polling, symlink fallback, `scripts/repo-hygiene.test.ts`; every suite (vitest, python, the whole Playwright suite) run on real Windows through `scripts/win-test.mjs` |
| M5 | Integrated terminal & agent launcher | **done** | spec §11: terminal tabs in the web UI (xterm.js 6, lazy) over `/ws/terminal/<id>` to server-side PTYs in the project root (`@lydell/node-pty` → `node-pty` → a python pty helper; login shell / Git Bash / PowerShell), sessions that survive reloads (1 MiB replay), flow control and input back-pressure, whole-tree kill per OS (+ the Windows orphan sweep, the POSIX reaper for a hard-killed server), security (loopback only by default, TCP only, a per-start token, `--no-terminal` / `--allow-remote-terminal`); the **Start agent** launcher (Claude Code / Codex / Manual) in the Agent panel, Welcome, Preview, status bar and tutorial; CLI detection with versions and the outdated-Codex check; the per-shell typed launch line; Codex-ready projects (`.codex/config.toml`, `.codex/rules/halugraph.rules`, AGENTS.md §12, agent-aware wait instructions, the client's sandbox diagnosis); PTY packages for six platforms in `dist/` and wip builds; fake agent CLIs and an e2e leftover guard; everything verified on real Windows (cmd, PowerShell, Git Bash under ConPTY) |
| M6 | MCP transport | in progress | MCP server over the same agent bridge: stdio shim `tools/cmd/halugraph-mcp` → unix socket, `.mcp.json` in the project template, tools/resources/prompts mirroring the CLI client (CLI stays) |
| M7 | Cloud mode | planned | one multi-tenant server for many users (spec §13): GitHub login, an ACL file re-read on every login attempt, per-user projects at `halugraph.com/<login>/<project>/`, per-user isolation (a Docker workspace per user) with a 50 GB volume each, a Push button that pushes a project to GitHub, per-user preview origins; deployed on ornio behind Cloudflare (`halugraph.com` → `ornio.nilware.io`) |
| M8 | Integration | planned | e2e suite incl. scripted fake agent loop (CLI and MCP, launched from the terminal, local and cloud), real-agent smoke tests with Claude Code and Codex, polish |
| M9 | Review & hardening | planned | multi-lens review (correctness, UX, security, docs), fixes, final docs, final wip |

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

**On real Windows** (from WSL, spec §10 Verification) — the same suites in a Windows-side checkout with
Windows Node, Git for Windows and Python; one `--key` (checkout) per engineer or parallel run:

```bash
node scripts/win-test.mjs --key <k> -- npx tsc --noEmit -p tsconfig.json
node scripts/win-test.mjs --key <k> --no-sync -- npx tsc --noEmit -p templates/tsconfig.json
node scripts/win-test.mjs --key <k> --no-sync -- npx vitest run            # ~6 min for both projects
node scripts/win-test.mjs --key <k> --no-sync -- npm run test:py
node scripts/win-test.mjs --key <k> --playwright -- npx playwright test --workers=2 --reporter=line --output test-results-<k>   # 11–17 min
node scripts/win-test.mjs --key <k> --shell bash -- '<command>'           # in Git Bash (what Claude Code uses)
```

Never run two commands on one key at the same time (the second sync or command file clobbers the first);
`--no-sync` reuses the last sync. Afterwards check that nothing was left behind (`tasklist`, `%TEMP%\hlg-*`).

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
wip/<ts>/halugraph/       self-contained app: bin/, dist/ (bundled server + UI), templates/, docs/, README.md
```

and regenerates the index `wip/README.md` (newest first). Test files are not copied. Only the READMEs are
committed (`wip/*/halugraph/` is git-ignored), and only the newest build's `halugraph/` folder is kept on
disk: an older one is rebuilt from the commit its README names. The notes should say what works now, what
to try (with commands), and the known gaps. Run a build with:

```bash
node wip/<ts>/halugraph/bin/halugraph.js /path/to/some/project    # no npm install needed
wip\<ts>\halugraph\bin\halugraph.cmd C:\path\to\some\project     # Windows cmd.exe / PowerShell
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
* **M4: test on the real platform, not a simulation of it.** Pure helpers with a `platform` argument let
  both rule sets run on Linux, but most Windows bugs only showed up on real Windows through
  `scripts/win-test.mjs`: 8.3 short names serving `.env` from the preview, `Main` finding (and deleting)
  `main.yml`, halugraph silently shadowing another program's port, Git Bash rewriting a `/preview/latest`
  message into a Windows path, Node's kill-on-close job object terminating test servers without cleanup,
  `fs.cpSync` copying nothing into a non-ASCII folder, `fs.rm`'s `maxRetries` growing exponentially with
  the folder depth, Windows' sequential ephemeral ports stealing "the next port" in tests. A simulation
  encodes what you already believe; the real OS tells you what you did not know.
* **M4: portability is a rule for every platform.** Names Windows cannot store are refused on Linux too
  (like M2's case-only collisions), line endings are pinned by `.gitattributes`, and the repository itself
  is checked by `scripts/repo-hygiene.test.ts` — otherwise a project or commit made on Linux breaks the
  first Windows user.
* **M4: one source for text a user types.** The server's “Start your agent” line and the UI's connect card
  quoted paths differently (and wrongly for cmd.exe `%`); both now come from `src/shared/shellCommands.ts`,
  and a real-shell test runs the generated commands through sh, bash, cmd.exe, PowerShell and Git Bash with
  hostile folder names.
* **M4: know which shell the agent really uses.** Claude Code on Windows has a PowerShell tool next to the
  Bash tool; the procedures are POSIX, so the seeded manual now says which one to use. Check the real
  agent environment before assuming it.
* **M4: load is not a bug report, but name it.** Failures under a heavily shared machine (Windows timer
  granularity, `ERR_NO_BUFFER_SPACE`, a stalled sound server) were each traced to a root cause, then fixed
  (CPU-based budgets, a fake audio output) or named by the harness when they happen — never retried away.
* **M4: run the documentation, not only the code.** Two README lines that "obviously work" failed when
  typed on real Windows: PowerShell's `npm` is a script that Windows' default policy refuses, and an
  unquoted `%USERPROFILE%` splits at a user name with a space. A second one hid in the generated wip
  README, and the “no agent” compile warning still printed a POSIX `cd`. Type every documented command in
  every shell it names, under default settings, before calling the docs done.

* **M5: research before building.** The PTY backend, the Codex sandbox and Codex's command-polling were
  measured first (real installs of node-pty variants on Linux and Windows, codex-cli against a mock model)
  and the decisions written into the spec before the four builders started. Every one of them held; what
  the research could not settle (ConPTY's input rate, MSYS's suspended starts) was measured again by the
  reviews instead of guessed.
* **M5: a test preload runs in every thread.** `e2e/parent-watch.mjs`, loaded with `--import` into every
  test server, was also loaded into node-pty's ConPTY output **worker** (workers inherit `execArgv`) and
  exited it: every terminal of a test server stayed blank on Windows while Linux was green, and two
  builders chased it from opposite ends. Preloads now act on the main thread only, and nothing starts a PTY
  from a `node -e` script. When a process-level hook misbehaves, ask which threads and children inherit it.
* **M5: count what is left, not only what passed.** The first Windows e2e run was green, yet a process
  check found frozen `git.exe` / `bash` processes holding hidden consoles — about one per run. They are
  invisible to assertions about the test's own work; now the e2e teardown fails the run when anything a
  test started (terminal children included) is still alive, and every terminal test checks with `ps` /
  `Win32_Process`.
* **M5: a security token is only as strong as who can read the page.** The terminal token stops other
  web pages, not other local processes that can reach the port; the review wrote that limit into the spec
  instead of overstating it, and left the stronger design as an open decision.

## Definition of done (per feature)

1. Spec updated (if behaviour/contract changed) — including spec tables that tests parse, together with
   the client / template change they check.
2. Unit tests + (where user-visible) e2e test, all green in parallel runs; review fixes mutation-checked;
   UI changes checked visually in dark and light (`scripts/screenshots.mjs`).
3. `npm run typecheck` clean (repo + `templates/tsconfig.json`).
4. User docs updated (`docs/user/…`) when user-visible; the area's README / AGENTS / PROCESS updated.
5. CHANGELOG.md entry.
6. *(since M4)* Anything that touches processes, files, paths, shells, ports or git also passes on real
   Windows (`scripts/win-test.mjs`), with named skips and counterparts where a test is platform-specific.

## Documentation review log

The documentation steward's pass at the end of each milestone (spec, architecture, CHANGELOG, root docs),
verified against the code rather than the engineers' reports.

| milestone | what was checked | findings / changes |
|---|---|---|
| M4 | Every Windows claim of the four build and four review reports against the code (`platform.ts`, `staticGuard.ts`, `server.ts` `claimTcp`, `paths.ts` `canonicalRoot` / `safeJoin`, `fsutil.ts` retry policy, `store.ts` `fileAccessProblem` / portable names, `git.ts` `PORTABLE_CONFIG`, `watcher.ts` `windowsPollingReason`, `seedCopy.ts`, the client launchers, `.gitattributes` files, `shellCommands.ts`, `testSpawn.ts`, `win-test.mjs`, `test-py.mjs`, `repo-hygiene.test.ts`); spec-parsed tables re-run (`templates/seed.test.ts`, `client/tests/test_spec.py`); fresh full runs on Linux and real Windows (numbers in spec §10 and CHANGELOG) | Spec §10 rewritten as implemented; *(M4)* notes in §2, §2.1, §3.2 (portable names), §5.1–§5.6, §6.1 (exit 127, Ctrl+Break, UTF-8, TCP), §7.2 / §7.5 / §7.8, §8 (Git Bash), §9, §12 (413 after the drain). Corrected from the reports: the pipe's access rule is pinned as “only the user, SYSTEM and Administrators get more than read” (not an exact SDDL); the start line is the shared per-shell command, not the earlier `pushd` form; compile.md keeps `diff` / `tee` (the old “must not need tee/diff” plan line is gone). Found still open in code (reported, not mine): the “waiting for an agent” notification still prints the POSIX `cd` form on Windows (`http.ts`); `instance.ts` `sameRoot`'s comment says canonicalRoot keeps the typed case; `scripts/win-test.mjs`'s Git Bash example names `tools/cmd/halugraph-client`, which exists only under `templates/project/` |
| M4 (adversarial docs check, key `docs-check`) | The Windows claims of spec §5.1 / §5.2 / §6.1 / §8 / §10, the CHANGELOG M4 entry, the README Windows quick start and the docs/user Windows sections, **run on real Windows** through `scripts/win-test.mjs`: `bin\halugraph.cmd init` + start + `list` + `stop` (twice) in cmd.exe, Windows PowerShell 5.1 (also under the Restricted policy) and PowerShell 7.6, `node bin/halugraph.js` in Git Bash; `tools\cmd\halugraph-client.cmd ping` (cmd, PowerShell) and `tools/cmd/halugraph-client ping` (Git Bash, `-c` and login shell); the startup lines per shell (pipe name = sha1 of the lower-cased root, checked), the init `Start it with:` quoting, `HALUGRAPH_PYTHON` (a `C:\…` path works in Git Bash), exit 127 from both launchers without python, exit 3 hint quoting, PowerShell 5.1 decoding of the client's UTF-8; every relative link and anchor in 57 markdown files (256 links) | Wrong claims fixed: README's PowerShell `npm install; npm run build` fails under Windows' default policy (`npm.ps1`: *running scripts is disabled*) → `npm.cmd`; README's unquoted `%USERPROFILE%\…` argument breaks for a user name with a space (“too many arguments”, reproduced) → quoted, same in the wip README generator (`scripts/make-wip.mjs`), guarded by the new `scripts/doc-commands.test.ts` (red first, mutation-checked); getting-started said `npm` works in every shell; troubleshooting's script-policy entry now names `npm`, the exit-127 entry gives the Command Prompt form, the “Terminate batch job” entry no longer says the agent uses the `.cmd`; the connect-card table is labelled as what *Copy both* copies (the card shows two steps); agent.md gained the Windows paragraph (Git Bash / Bash tool, the `.cmd` client, the per-call cost, `[Console]::OutputEncoding` — verified); spec §5.1 stop output (`stopping (<signal>)…` only on a signal; `halugraph stop`'s own lines and exit 1); “Windows 10” added to Not verified (only 11 was run); fresh counts in spec §10 and CHANGELOG. Code: the “waiting for an agent” warning now uses `startAgentCommand` (test first, red on Windows, mutation-checked; spec §5.6 step 6, known gap removed); `sameRoot` comment and the win-test.mjs Git Bash example corrected. Fresh runs: Linux typecheck clean, vitest 6814 passed / 24 skipped (219 files), python 321 (15 skipped), build ok, Playwright 197/197 (`--workers=3`); Windows typecheck clean, vitest 6836 passed / 13 skipped (219 files), python 321 (20 skipped). Not verified by this check: a real console Ctrl+C / Ctrl+Break / window close, the firewall and SmartScreen prompts, the Store stub, OneDrive, Windows 10, a live Claude Code session on Windows (Claude Code is installed on the test machine; not run, since it would act on the user's account). |
| M5 | Every M5 decision and deviation in the four build and five review reports against the code: `src/server/terminal/*` (constants in `sessions.ts` / `routes.ts`, the guard order, `config.ts` loopback names, `token.ts`, `backend.ts` loader order, `shells.ts`, `agents.ts` detection / version shapes / program word / launch validation, `reaper.ts`, `killTree.ts`), `http.ts` token pages, `cli.ts` flags and `terminalLines`, `instructions.ts` `agentFamily`, the UI's `connection.ts` / `keys.ts` / `terminals.ts` / `placement.ts` / launcher `model.ts` / `state.ts`, `scripts/build.mjs`, `viteTerminalToken.mjs`, the Codex template files; run by hand on Linux: the CLI's stderr lines (`--host 0.0.0.0` with and without `--allow-remote-terminal`, `HALUGRAPH_NO_TERMINAL=maybe` → usage error), the route guard with curl (token page `no-cache, no-store`, 403 without the token, 404 over the unix socket and no token in the socket's page, 503 with `--no-terminal` but `/api/agents/available` 200, launch `rows: 501` → 400, a created session `t1-<hex>`); spec-parsed tables re-run (`templates/seed.test.ts` 320, `client/tests/test_spec.py` 6); every relative link and anchor of the root docs; fresh full runs on Linux and real Windows (counts in spec §11.9 and CHANGELOG) | Spec §11 rewritten as implemented (§11.1–§11.9) and *(M5)* notes in §1, §2 / §2.1 (`.codex/`), §5.1 (flags, env, the stderr lines), §5.2 (shutdown), §5.3, §5.4 (five routes, the token page, `state.terminals`), §6.1 (Codex sandbox exit 2, `--timeout` per agent), §6.2 (agent-aware wait instructions), §7.1 / §7.3 (Esc after a right-drag) / §7.5 / §7.7 / §7.8, §9, §10. Corrected from the reports and the old text: the replay is the WHOLE buffer, not "the output buffered while no client was attached" (api.ts JSDoc fixed too); ids are `t<n>-<hex6>`, not `t3`; the token "defense against local users" claim was wrong (any local process can read `GET /`); the launch request allows `rows` only up to 500 (sessions allow 1000 — documented as is); the Windows kill order is list → tree → rest → close (the build report's "node-pty kill first, then taskkill" was replaced in review); the trust answer is *Yes, I trust this folder* (the build report said *Yes, proceed*). Found while checking: the Windows vitest run had 5 failures while the Linux suites loaded the same machine (`server.test.ts` close lingered 3.2 s > 3 s, `sessions.test.ts` PowerShell emoji got U+FFFD and two 200 KB outputs saw no shell start, `http.test.ts` seed-copy timeout) — the three files pass alone (201 / 4 skipped); reported to the server owner as load sensitivity, not fixed here |
| M5 (adversarial docs check, key `docs-check`) | Spec §5.1 / §5.3 / §5.4 / §6.1–§6.2 / §7.5 / §7.7 / §11, the CHANGELOG M5 entry, README, `docs/user/terminal-and-agents.md` and the pages linking it, against the code and **live servers**. Linux (bundle and sources): every token page (`/`, `/index.html`, app route; `no-cache, no-store`), none over the unix socket or on the preview origin; 403 without / with a wrong token (REST and `/api/agents/*`), 404 over the socket, the WebSocket guard (no / two / wrong token 403, foreign Origin 403, unknown id 404, other `/ws/*` 404), replay start / end framing and OSC titles; 400s (size 0 / 1001, shell 5 / `fish` / `cmd` not on this system, launch `rows: 501`, bad agent), 415 without JSON, the 409 cap after 8 sessions (also for a launch), 409 for the outdated `/usr/bin/codex 0.1.2504251709`, DELETE 200 then 404; `--no-terminal` (503 + reason, `/api/agents/available` 200, launch 503), `HALUGRAPH_NO_TERMINAL` `maybe` → usage error, `yes` / `ON` off, `off` / empty on; `--host 0.0.0.0` with and without `--allow-remote-terminal` (both stderr lines exact), `--host localhost`; a tree kill with `nohup` and `trap '' HUP` jobs (gone; a `setsid` job escapes, as documented); the client's sandbox exit 2 vs 3; Claude Code 2.1.285's real trust dialog through `POST /api/agents/launch`. **Real Windows** (win-test, a script file — never `node -e`): Git Bash is the default (`CHERE_INVOKING`, the env vars), PowerShell and cmd on request; DELETE of each with a background `ping` (Git Bash `&`, cmd `start /b`, PowerShell `Start-Process -NoNewWindow`) ends it in ~0.5 s, nothing left in `Win32_Process`; `claude.exe` 2.1.76 detected and launched (typed line `claude "Read AGENTS.md and strictly follow it."` in Git Bash); shutdown with a live terminal 1.7 s, no leftovers. Links: 63 markdown files, every relative link and anchor | **Wrong claim fixed:** "Claude Code 2.1.x lists *No, exit* first and selected — checked in 2.1.285 and 2.1.76": live, 2.1.76 on Windows lists *1. Yes, I trust this folder* first and selected (2.1.285 on Linux: *No, exit* first, also in a folder without `.claude/`) — spec §11.6, terminal-and-agents.md (now: look which answer is selected; newer versions select *No, exit*), getting-started, troubleshooting, CHANGELOG, `src/ui/AGENTS.md`, `src/ui/PROCESS.md` (correction note) and the code comments; pinned by `panels/docs/terminal.test.ts` (no fixed order, "newer versions", "which one is selected"; red with the old paragraph, restored and diffed). Also: wip builds "open terminals on macOS" (CHANGELOG) / "on every OS" (spec §11.5) → verified on Linux and Windows only; README / agent.md called the panels' button **Start agent** (it is *Start Claude Code* / *Start Codex*; **Start agent** is the status bar's); "the card stays at *Start Claude Code*" → its real headline; `HALUGRAPH_NO_TERMINAL` takes any case; architecture's page count wording; fresh counts in spec §11.9 and CHANGELOG. Found, not mine (reported): Claude Code 2.1.285 prints three warnings at every start in a halugraph project — the template's `.claude/settings.json` deny rules `Write(…)` "are not matched by file permission checks — only Edit(path) rules are" (the `Edit(…)` twins already cover them). Fresh runs: Linux typecheck clean, vitest 7639 passed / 39 skipped, python 330 (15 skipped), build ok (7 of 7 PTY packages), Playwright 230/230 (`--workers=3`); Windows typecheck clean, vitest 7637 passed / 40 skipped, python 330 (20 skipped); no leftover processes (`ps`, `Win32_Process`) |
