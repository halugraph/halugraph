# AGENTS.md — working on the halugraph codebase

You are working on **halugraph itself** (the tool), not on a halugraph *project*. (Projects get their own
AGENTS.md from `templates/project/AGENTS.md`.)

## Read first

1. `docs/spec.md` — the binding specification (formats, API, protocol, UI behaviour, diagnostic codes).
   If you change a contract, update the spec in the same change.
2. `src/shared/types.ts`, `src/shared/api.ts` — the typed contracts shared by server, UI and client.
3. `PROCESS.md` — how we work (TDD, parallel tests, milestones, reviews, wip builds).
   `DEPLOY.md` — how halugraph is deployed (local, cloud on ornio) and what it depends on.
4. `docs/architecture.md` — how the pieces fit.
5. The `README.md` / `AGENTS.md` / `PROCESS.md` of the folder you are changing (table below).

## Repository map

| path | what | read |
|---|---|---|
| `src/shared/` | isomorphic model: types, YAML io, links, graph ops, node attachments (`attachments.ts`: asset names / paths, ops, drop targets, unused assets), validation, resolution, JSON coercion (no Node/DOM deps) | [README](src/shared/README.md) · [AGENTS](src/shared/AGENTS.md) · [PROCESS](src/shared/PROCESS.md) |
| `src/server/` | Node server + CLI: init, store, git, watcher, instances, agent bridge, compiles, security, HTTP API (incl. *(M6)* `createAgentOps`, the agent operations shared with MCP), WebSocket, the preview origin (`preview.ts`), attachment assets (`assets.ts`, `assetSniff.ts`, `assetRoutes.ts`), Windows / platform helpers (`platform.ts`, `staticGuard.ts`) | [README](src/server/README.md) · [AGENTS](src/server/AGENTS.md) · [PROCESS](src/server/PROCESS.md) |
| `src/server/mcp/` | *(M6)* the MCP transport (spec §6.5): the `/mcp` upgrade endpoint (TCP + agent socket / pipe), sessions, line framing, the hand-rolled protocol core (no SDK at runtime), the 25 tools over the same bridge / store / compiles / `AgentOps` as the HTTP routes, resources, prompts, per-client wait caps; `testTransport.ts` for tests | [README](src/server/mcp/README.md) (rules: [server AGENTS](src/server/AGENTS.md) 37) |
| `src/server/terminal/` | *(M5)* integrated terminals and the agent launcher: PTY backends (`@lydell/node-pty` → `node-pty` → python helper), shells, sessions (replay, flow control, typed launch command), process-tree kill per OS + the Windows orphan sweep, the POSIX reaper, token, on / off config, REST + `/ws/terminal/<id>` routes, `agents.ts` (detect `claude` / `codex`, the per-shell launch line) | [README](src/server/terminal/README.md) (rules: [server AGENTS](src/server/AGENTS.md) 35–36) |
| `src/ui/` | React web UI (MUI, dockview-react, @xyflow/react, zustand, CodeMirror): graph editor, Inspector, panels, node type editor, docs, tutorial, attachments (`attachments/`: viewer, capture, upload progress, drop guard; `attachments/sketch/`: the sketch pad, own README / PROCESS), *(M6)* how the agent is connected (`panels/agent/transport.tsx`: via MCP / via the command-line client) — built by Vite into `dist/ui` | [README](src/ui/README.md) · [AGENTS](src/ui/AGENTS.md) · [PROCESS](src/ui/PROCESS.md) · [attachments](src/ui/attachments/README.md) · [sketch pad](src/ui/attachments/sketch/README.md) |
| `src/ui/terminal/` | *(M5)* terminal tabs: the tab manager (`terminals.ts`, `openTerminal`, `launchAgentTerminal`), `TerminalView` (xterm.js 6, lazy chunk, modal key scope), connection (256 KiB input frames, reconnect, debounced resize), replay gate, keys, links, theme, token | [README](src/ui/terminal/README.md) · [PROCESS](src/ui/terminal/PROCESS.md) |
| `src/ui/launcher/` | *(M5)* the agent launcher ("Start agent": Claude Code / Codex / Manual) in the Agent panel, Welcome, Preview, status bar and tutorial step 10 | [README](src/ui/launcher/README.md) |
| `src/cloud/` | *(M7)* cloud mode (spec §13): `contracts.ts` (the seams between the areas below), `cli.ts` (`halugraph-cloud`), `config.ts`; `gateway/` (the unprivileged web front: routing, request / response policy, proxy, UI files, previews, workspaces, operations, dashboard / git / admin API); `auth/` (GitHub login, ACL, sessions, users, audit, rate limits); `workspace/` (the supervisor inside a workspace, the hosted project server entry); `wsd/` (the root daemon: Docker Engine API, loop images, firewall, GitHub App tokens, jobs; `local.ts` = the process backend); `job/` (push / pull / import inside a job container); `testing/` (fake GitHub, fake Docker Engine, fake git HTTP, the in-process harness). Linux only | [README](src/cloud/README.md) · [gateway](src/cloud/gateway/README.md) · [auth](src/cloud/auth/README.md) · [workspace](src/cloud/workspace/README.md) · [wsd](src/cloud/wsd/README.md) · [job](src/cloud/job/README.md) · [integration](src/cloud/integration/README.md) · [spec §13](docs/spec.md#13-cloud-mode-m7--implemented-first-deployment-pending) |
| `src/shared/cloudNames.ts`, `src/shared/cloudApi.ts` | *(M7)* pure cloud rules (slugs, logins, preview hosts, branch names, `parseCloudPath`, usage levels) and the gateway's JSON API types (`/_/api/…`) | — |
| `src/dashboard/` | *(M7)* the cloud dashboard and admin page (React + MUI, the UI's theme; a separate Vite entry `vite.dashboard.config.ts` built into `dist/dashboard`, served at `/_/dash/`); `src/cloud/dev.ts` = `halugraph-cloud dev` | [README](src/dashboard/README.md) |
| `DEPLOY.md` | how to deploy halugraph and its dependencies (local mode, the cloud release on ornio, pins, owner steps); kept current by every change that touches them | — |
| `deploy/` | *(M7)* `workspace/` (the workspace image's Dockerfile + pinned `versions.env`), `ornio/` (systemd units, Apache vhost, example `cloud.yaml` / `acl.yaml`, `release.sh`, the operator runbook `README.md`) — every root-level step needs the host owner's approval | [ornio runbook](deploy/ornio/README.md) · [workspace image](deploy/workspace/README.md) |
| `templates/project/` | files seeded into new projects (AGENTS.md, process/, tools/, nodes/, graphs/, assets/ …) — product content | [README](templates/README.md) · [AGENTS](templates/AGENTS.md) · [PROCESS](templates/PROCESS.md) |
| `templates/project/tools/cmd/halugraph-client` | the agent client (python ≥ 3.8, stdlib only; its first lines are its own sh launcher) + `halugraph-client.cmd` (cmd.exe / PowerShell); its reference is `tools/doc/halugraph-client.md` | [client/tests/README](client/tests/README.md) |
| `templates/project/tools/cmd/halugraph-mcp.mjs` | *(M6)* the MCP relay (Node ≥ 18, no dependencies) the agent CLI starts from `.mcp.json` / `.codex/config.toml`: a byte pipe to `GET /mcp`, offline handshake, reconnect + replay; frozen in every project, so the server stays compatible with every relay; its reference is `tools/doc/halugraph-mcp.md`, the agent's loop AGENTS.md §13 | [templates/README](templates/README.md) · [templates/AGENTS](templates/AGENTS.md) |
| `templates/*.test.ts`, `templates/tsconfig.json`, `templates/example-assets.ts` | template tests (never inside `project/`, which is copied verbatim; *(M6)* `mcp-relay.test.ts` + `mcpRelayHarness.ts`: the relay against a fake halugraph; `mcp-template.test.ts`: the MCP config files against spec §6.5, opt-in real CLIs); `example-assets.ts` regenerates the seeded example's `assets/` files deterministically (`npx tsx templates/example-assets.ts`) | [templates/README](templates/README.md) |
| `client/tests/` | python unittest suite for the client + `client-server.test.ts` (real server) | [README](client/tests/README.md) |
| `client/client.integration.test.ts` | every client command against an in-process server | — |
| `e2e/` | Playwright end-to-end tests (real server + real UI build + python client as the fake agent); `parent-watch.mjs` stops servers whose runner died (main thread only); the leftover guard fails a run that leaves processes behind (*(M6)* also processes recorded by pid: `recordProcess`); `project.ts` *(M6)* `hlg.restart()` (same project, world, env, port) and `prepareRun` (the global setup's folders); *(M6)* `transient.ts` (`recordTexts`: a text that shows only a moment, recorded in the page) | [README](e2e/README.md) · [AGENTS](e2e/AGENTS.md) |
| `e2e/fake-agents/` | *(M5)* fake `claude` / `codex` CLIs (Node + sh / `.cmd` wrappers) for the launcher tests: `startProject({ fakeAgents })` / `test.use({ fakeAgents })`; *(M6)* `mcp-agent.mjs` + `mcp-agent-driver.ts` (`startMcpAgent`): a scripted agent on the official MCP client that runs the compile loop through the project's relay (`mcp-compile-loop.spec.ts`; tested by `mcp-fake-agent.spec.ts`) | [README](e2e/fake-agents/README.md) |
| `docs/` | `spec.md`, `architecture.md`, user docs (`docs/user/*.md`, bundled into the UI) | — |
| `bin/halugraph.js`, `bin/halugraph.cmd` | launcher: bundled `dist/server/cli.mjs`, else the sources through tsx; the `.cmd` runs it from cmd.exe / PowerShell | — |
| `scripts/` | `build.mjs` (UI + server bundle; *(M5)* + the PTY packages for six platforms in `dist/server/node_modules/`, `--no-pty`), `dev.mjs` (dev mode; `viteTerminalToken.mjs` gives Vite's page the terminal token), `make-wip.mjs` (wip builds), `screenshots.mjs` (visual QA: every panel / state / tutorial step, dark + light, real server), `win-test.mjs` (run a command on real Windows from WSL), `test-py.mjs` (`npm run test:py`), `repo-hygiene.test.ts` (names, case collisions, line endings) | — |
| `.gitattributes` | LF everywhere, CRLF for `*.cmd` / `*.bat`, binary media — checked by `scripts/repo-hygiene.test.ts` | — |
| `wip/<timestamp>/` | work-in-progress builds for the user to try (each has a README.md; index in `wip/README.md`) | — |

## Commands

```bash
npm test                          # vitest: projects "node" (shared/server/templates/client/scripts) + "ui" (jsdom), parallel
npx vitest run src/shared         # just one area
npx vitest run templates/         # the template tests (trailing slash: excludes src/server/templates.test.ts)
npm run test:py                   # python client tests (client/tests, unittest discover; scripts/test-py.mjs finds a working python)
npm run typecheck                 # tsc --noEmit for the repo AND for templates/tsconfig.json
npm run build                     # dist/ui (vite) + dist/server/cli.mjs (esbuild bundle)
npm run test:e2e                  # playwright; global setup builds the UI into a temp dir (no prior build needed)
npx playwright test e2e/x.spec.ts --workers=3 --output <private dir>   # one spec; own output dir (or PW_OUTPUT_DIR=<dir>)
npm run test:all                  # typecheck + test + test:py + build + test:e2e
npm run dev                       # server from source on .dev-project/ + Vite dev server with proxy (terminals work: the token plugin)
npm run wip -- --notes <file.md> --title "<title>"   # wip/<timestamp>/ with a README (see PROCESS.md)
node scripts/screenshots.mjs <outDir> [--theme dark|light|both] [--size 1600x1000,1280x800] [--only <regex>]
                                  # visual QA screenshots against a real server (builds the UI unless --ui-dir)
npx vitest run scripts/repo-hygiene.test.ts   # repository hygiene (case collisions, Windows names, line endings)
npx vitest run src/server/mcp templates/mcp-relay.test.ts templates/mcp-template.test.ts   # (M6) the MCP transport
HALUGRAPH_TEST_CLAUDE=$(command -v claude) HALUGRAPH_TEST_CODEX=<codex> npx vitest run templates/mcp-template.test.ts
                                  # opt-in: real claude / codex with a scratch home, no model (claude mcp list …)

# (M7) CLOUD MODE (spec §13; Linux only)
npm run dev:cloud                 # halugraph-cloud dev: fake GitHub + gateway (process backend) on http://hlg.localhost:<port>/ (alice = admin, bob)
npx vitest run src/cloud          # gateway, identity, workspace, wsd, jobs, integration (process backend + fake GitHub)
npm run build:dashboard           # dist/dashboard only (npm run build also bundles dist/server/cloud.mjs + the dashboard)
node scripts/screenshots-cloud.mjs <outDir>   # dashboard / admin screenshots, dark + light
# opt-in, ON ORNIO ONLY and only with the owner's approval (real Docker / root / network):
HALUGRAPH_TEST_DOCKER=1 [HALUGRAPH_TEST_IMAGE_VERSION=<v>] npx vitest run src/cloud/wsd/docker.real.test.ts
HALUGRAPH_TEST_LOOP=1 npx vitest run src/cloud/wsd/volumes.real.test.ts      # as root
HALUGRAPH_TEST_NET=1 npx vitest run src/cloud/wsd/net.real.test.ts

# REAL WINDOWS from WSL (spec §10): syncs the tree to %USERPROFILE%\halugraph-win-<key>, npm ci with Windows Node
node scripts/win-test.mjs --key <key> -- npx vitest run src/server           # cmd.exe
node scripts/win-test.mjs --key <key> --shell bash -- 'templates/project/tools/cmd/halugraph-client --help'   # Git Bash
node scripts/win-test.mjs --key <key> -- npm run test:py                     # python client tests
node scripts/win-test.mjs --key <key> --playwright -- npx playwright test e2e/smoke.spec.ts --workers=2 --output test-results-<key>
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
  `HALUGRAPH_HOME` pointed at a temp dir, no shared global state. Nothing a test spawns may outlive it —
  not even a killed runner: spawn servers with `spawnNodeWatched` (`src/server/testSpawn.ts`; e2e: `launchServer`).
* **Seeded randomness only.** Randomized / property tests use `makeRng(seed)` from
  `src/shared/testHelpers.ts` and name the seed on failure — never `Math.random` in tests. Library code
  also avoids `Date.now` and `localeCompare` (guarded by `src/shared/index.test.ts`).
* **Load-robust performance budgets.** Measure with `cpuMs(fn, { runs })` from `src/shared/testHelpers.ts`
  (JIT warm-up, best of N on the thread CPU clock), never one `performance.now()` / `Date.now()` sample —
  that also counts time the test spends descheduled on a busy machine. Keep the budget itself tight.
  *(M4)* `cpuMs` repeats `fn` until the thread CPU clock moved at least 10 steps (Windows steps are
  15.6 ms), so `fn` must tolerate extra calls; in e2e measure the page's main-thread CPU (CDP `ThreadTime`)
  per event, never frame times (e2e/AGENTS.md).
* **Private Playwright output.** Several Playwright runs in one checkout delete each other's
  `test-results/`: always pass `--output <your dir>` (or set `PW_OUTPUT_DIR`).
* **Windows is first-class** (spec §10). Platform rules live in pure helpers that take a `platform`
  argument (`src/server/platform.ts`, `paths.ts`, `staticGuard.ts`, `src/shared/shellCommands.ts`,
  `names.ts` …) so both variants are tested on every OS. Verify behaviour that touches processes, files,
  paths, shells or git on real Windows with `scripts/win-test.mjs` (your own `--key`; never share one).
  A test that runs on one OS only names its reason in the title or a comment and has a counterpart on the
  other — never a silent skip. Traps: on Windows `python3` may be the Microsoft Store stub (tests use
  `pythonCommand()` / `findPython()`), `bash` on the PATH is WSL's (use Git Bash via `git --exec-path`),
  there is no SIGTERM (stop servers with `POST /api/shutdown`), never use `fs.cp` / `fs.cpSync` (Node 22
  loses non-ASCII paths there), remove temp folders with a bounded whole-tree retry (`removeTree` /
  `rmrf`), and take test ports from 20000–31999, never "ephemeral + 1".
* **Repository hygiene** (`scripts/repo-hygiene.test.ts` + `.gitattributes`): file and module names must
  differ in more than letter case (also across extensions: `Foo.tsx` vs `foo.ts`, `Foo/index.ts` vs
  `foo.ts`); no `< > : " | ? * \`, control characters, device names (`con`, `nul.txt`, `COM1` …) or a
  trailing dot / space in any path; paths under 200 characters; LF everywhere except `*.cmd` / `*.bat`
  (CRLF). Test fixtures build Windows-illegal names at runtime instead of committing them.
* **UI changes get a visual check** in dark AND light (`scripts/screenshots.mjs`, then look at the images).
* **The spec is tested.** `client/tests/test_spec.py` enforces the spec §6.1 command table against the
  python client, and `templates/seed.test.ts` parses spec §3.4, §4, §4.3, §6.1 and §6.2 against the seeded
  project. A change to those tables needs the matching client / template change **in the same commit**,
  and those sections must not gain other tables (spec §9.1).
  *(M4)* The Windows parts of `docs/user` quote the product word for word (`src/ui/panels/docs/windows.test.ts`:
  `agentStartLine` per shell, the connect card's `startAgentCommand` / `SHELL_INFO`, `portableNameProblem`,
  `fileAccessProblem`, `deniedPortProblem`): change one of them and update getting-started.md /
  troubleshooting.md in the same commit. `scripts/doc-commands.test.ts` requires documented
  `%USERPROFILE%` / `$env:USERPROFILE` arguments to be quoted (a user folder may contain a space).
* **Terminals are code execution** (spec §11). Every terminal / launcher route stays TCP-only, behind
  the token and the Host / Origin guard; the token goes only into UI pages served over TCP. A terminal (and
  its whole process tree) never outlives its session or the server — prove it with `ps` /
  `Win32_Process` in the test, on both OSes. **Never start a PTY from a `node -e` script**: node-pty's
  Windows output worker inherits `execArgv` (`-e`, `--import`), so test servers run from script files and
  preloads act on the main thread only (`isMainThread`). Test the launcher with the fake CLIs
  (`e2e/fake-agents/`), never by launching a real agent. *(M6)* A test server that starts shells runs with
  `HOME` = an empty temp world (the user's `~/.bashrc` can put a real `claude` first — it did once), and a
  launch test asks the session's shell where it finds the CLI before launching
  (`src/server/terminal/agents.test.ts` `shellFinds`).
* **MCP is a second adapter** *(M6, spec §6.5; [server AGENTS](src/server/AGENTS.md) 37)*. Every MCP tool calls
  the function its HTTP route calls (`createAgentOps` for cross-module behaviour); agent-facing text lives in
  `instructions.ts` in both dialects (the `cli` texts never change for MCP, the `mcp` texts never name the
  client); an event or a dialog answer is never lost and never doubled. No MCP SDK at runtime
  (`@modelcontextprotocol/client` is a test driver). The relay is frozen in every project: keep negotiating
  every version of `MCP_PROTOCOL_VERSIONS`, keep the wire constants of `src/shared/api.ts` (the relay
  mirrors them, a template test compares), and answer `/mcp` with 503 only for “retry later” (shutting down, too many connections) — a relay
  reports any other refusal to the agent as “halugraph may be older than this relay”.
* **Load-robust e2e** *(M6)*. A text that stands only a moment is recorded in the page
  (`e2e/transient.ts` `recordTexts`), never polled; timing promises (debounce, undo bursts) are checked
  against the page's own timeline, never a fixed count; a race between an HTTP answer and the WebSocket is
  reproduced by holding the real answer (`page.route` + `route.fetch`). Hunt flakes with the full suite
  under a CPU burner.
* **Contracts are additive.** `types.ts` / `api.ts` only gain optional fields; new diagnostic codes go into
  the module header, the area README and spec Appendix A.
* Mutation-check review fixes: temporarily undo the fix (copy the file to your scratch dir — never use git
  for this, others share the working tree), watch the test fail, restore.
* **DEPLOY.md stays current.** A change that adds or changes a dependency (npm, host package, image pin), a
  config key, a domain, a certificate, a vhost, a systemd unit or a release step updates `DEPLOY.md` in the same
  commit (and the runbook `deploy/ornio/README.md` for the steps themselves).
* Keep docs current: README (user-facing overview), docs/user (how to use), docs/spec (contracts),
  the folder's README/AGENTS/PROCESS, CHANGELOG.md (what changed).
