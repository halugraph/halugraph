# AGENTS.md — working on e2e/

Read [`README.md`](README.md) (running, the `hlg` fixture, how to write tests) and the repo-level
[`AGENTS.md`](../AGENTS.md) first. The contract under test is [`docs/spec.md`](../docs/spec.md) (§5–§7, §9).

## Rules

1. **One world per test.** Always go through the `hlg` fixture (or `startProject()`): temp project, temp
   `HALUGRAPH_HOME`, deterministic git, `--port 0`. Never a fixed port, path or the real `~/.halugraph`.
2. **Real pieces only.** Real server process from source, the real UI build from `global-setup.ts`, the
   project's real python client. Do not mock the API in e2e tests (that is what `src/ui` unit tests do).
3. **The agent is scripted through the client.** Anything an agent does goes through `hlg.client([...])`;
   UI behaviour is asserted in the page. `hlg.api` is only for setup that is not under test. *(M6)* An agent
   connected via MCP is the fake MCP agent (`startMcpAgent` from `fake-agents/mcp-agent-driver.ts`: the
   official MCP client through the project's own relay, as Claude Code / Codex start it) — never a
   hand-rolled MCP client in a spec, never a real agent. It records itself and its relay in the run's
   leftover ledger (`HALUGRAPH_E2E_LEDGER` by default); give it the test's title as `label`, so a leak names
   the test, and stop it (`stop()`) before the test ends.
4. **Stable selectors.** `data-tour` hooks and accessible roles / text; no MUI / dockview class names.
5. **No sleeps.** Web-first assertions (`toBeVisible`, `toHaveText`) and `expect.poll`. *(M6)* Polling
   can miss what stands only a moment (a tutorial done text: 0.9 s) on a loaded machine — record it in
   the page (`recordTexts`, `transient.ts`); a timing promise ("debounced") is checked against the
   page's own timeline, never a fixed count that holds only on an idle machine (README › Writing tests).
6. **Keep the fixture contract.** `project.ts` parses `halugraph: listening on <url>` — if the CLI output
   changes, change both (and spec §5.1) together. Changes to the fixture's API go into the README table.
   Harness logic lives in `project.ts` (no Playwright import) and is tested by
   `src/server/e2e-project.test.ts`; `fixtures.ts` only wires it into Playwright.
7. **Parallel by default.** `fullyParallel: true` — tests must not depend on each other or on order.
8. **Previews are untrusted and cross-origin.** Load builds from `hlg.previewBaseUrl`; never weaken the
   separation to make a test easier (no CORS, no same-origin shortcuts). `server-preview.spec.ts` guards it.
   To prove the *server* refused something the browser also blocks (CORS, `Cross-Origin-Resource-Policy`),
   read the status lines over CDP (`Network.responseReceivedExtraInfo`) — Playwright emits no `response`
   event for a response Chromium blocked. A CORS write stops at its preflight (`OPTIONS … 403`).
9. **Never leak a process.** Anything the harness spawns is killed on every failure path (start timeout,
   early exit, test failure) and its temp folder removed — a leaked server outlives the Playwright worker.
   That includes a worker killed without teardown: servers go through `launchServer`, whose stdin pipe +
   `parent-watch.mjs` preload stop them when the worker dies. Never spawn a server around it (and keep
   `stdin` a pipe). Add a failing case to `e2e-project.test.ts` before changing that code. vitest suites
   that start servers use the same preload through `spawnNodeWatched` (`src/server/testSpawn.ts`).
   The leftover guard (`global-setup.ts` → `assertNoLeftovers`) fails the run when anything of a test's
   world outlives it (terminal children too) — never weaken it to get green; find what leaked (README
   › "The leftover guard"). *(M6)* A process whose command line names no world (the MCP relay:
   `node tools/cmd/halugraph-mcp.mjs`) is recorded by pid (`recordProcess`), or Windows never sees it.
   Restart a server with `hlg.restart()`, never with a hand-built `launchServer` environment.
10. **Private output folder when others run e2e too.** Playwright empties its output folder at the start
    of a run; runs sharing `test-results/` delete each other's traces mid-run. Pass
    `--output <private dir>` or set `PW_OUTPUT_DIR=<private dir>` (see README "Running").
11. **The tutorial invitation is off by default.** The fixture pre-dismisses it on the UI origin (never
    overwriting stored progress). Don't add your own `addInitScript` for it; a spec that tests the
    invitation or the tour declares `test.use({ tutorialInvitation: true })`. *(Chat first)* The same goes for the view: the project
    opens in the full editor, unless the spec declares `test.use({ startView: null })`.
12. **Real input for what you claim.** A test that claims a gesture works drives it with `page.mouse`
    / `page.keyboard` / `locator.dragTo` on the real canvas and panels; `window.__halugraph` is for
    setup that is not under test and for assertions (the journeys use it for assertions only).
13. **List new spec files** in the README's Files tables (what each covers) in the same change.
14. **Files from the desktop are the one synthetic input.** Playwright cannot start an OS drag, so a file
    drop is a `DragEvent` whose `DataTransfer` carries real `File`s, dispatched on the real target; the
    upload, the attach and everything after it are real (server, `assets/`, git). Pastes use the real
    clipboard and a real `Ctrl+V`; microphone and camera use Chromium's fake devices. Claims about sound
    ("one at a time") are checked on the media elements, not on button labels (README › Writing tests).
15. **Windows is a supported test platform (M4).** Keep `project.ts` / `parent-watch.mjs` working there
    and run the smoke on real Windows after changing them (README › Windows): no signals to stop a
    server (`requestStop` → `POST /api/shutdown`), `forceKill` (`taskkill /T /F`) as the last resort,
    `pythonCommand()` for the client, temp folders removed with bounded retries (`removeTreeSync`: at most 10 s in total — never `rmSync({ maxRetries })`, which retries per entry), no `detached` process groups.
    A spec that cannot run on Windows says why in a `test.skip(process.platform === 'win32', '<reason>')`
    and names its counterpart. The whole suite passes there: after a change to a spec, run it on Windows too.
16. **Browser flags go through `BROWSER_ARGS`** (`project.ts`). A spec with its own `launchOptions`
    spreads them first (`args: [...BROWSER_ARGS, …]`) — `test.use` replaces the config's launch options.
    Media never uses the machine's sound output (`--disable-audio-output`).
17. **Performance budgets measure the app, not the machine.** No wall-clock budgets (frame intervals,
    long-task durations) — they fail when other processes take the cores. Use the page's main-thread
    CPU (CDP `Performance.getMetrics` → `ThreadTime`) per input event or per step, and mutation-check the
    budget against a real slowdown (README › Writing tests).
18. *(M5)* **Agents are fakes, terminals are real.** Launcher tests use `test.use({ fakeAgents: … })`
    (README › Fake agent CLIs) — never start a real `claude` / `codex` (account, model, cost). Terminal
    tests type into a real PTY through the page (`page.keyboard`): wait for an output **marker** the
    echoed command line cannot match (compute it: `echo ready-$((40+2))` → `ready-42`), never for the
    command text itself. On Windows the default shell is Git Bash under ConPTY: a measured quirk (the first
    key after a resize, a lost Ctrl+C, slow pastes) is worked around with its reason in a comment, never by
    a silent skip. Everything a terminal starts lives in the test's world, so the leftover guard catches it.
    *(OpenCode)* Never a real `opencode` either: without a model of yours it sends the project to OpenCode Zen.
    Every server runs with the OpenCode guards and the world's own `XDG_*` folders (`worldEnv`); a test that
    needs "a model is set up" writes `opencodeAuthPath(<world>)`, and a launch test first asks the terminal's
    shell where it finds the CLI (`shellFinds` in `launcher.spec.ts`). The only real OpenCode run is the opt-in
    `opencode-tui.spec.ts` (`HALUGRAPH_TEST_OPENCODE`), against a scripted fake model.
19. *(M7)* **Cloud specs run a real gateway, never a real GitHub.** `e2e/cloud/*.spec.ts` extend Playwright's `test`
    with `cloudFixtures` from `cloud.ts` (README › The cloud fixture): one gateway with the `process` backend and the
    fake GitHub per test, in its own world, launched through `launchServer` like every server here. Sign in through
    the fake GitHub's consent page (`cloud.signIn`); `cloud.api(login)` is for setup and checks that are not under
    test. Never another host, Docker, a real GitHub or a real agent. Cloud mode is Linux-only: each spec skips on
    Windows with that reason (`cloudPlatformProblem` is the counterpart, tested on every OS). Keep `cloud.ts` free
    of Playwright imports — it is also the gateway process's entry (types are structural; a spec that needs the
    real type of `newContext()` extends with `CloudFixtures<BrowserContext>`). Password sign-in (the demo setup,
    `cloudOptions: { auth: 'password' }`) has no fake GitHub at all: sign in through the dashboard's sign-in screen
    (`cloud.signIn` fills *Login* / *Password*), never by writing a session file or a cookie; a raw attempt is
    `cloud.passwordSignIn`. Push in that mode goes to a bare repository inside `cloud.world`, never anywhere else.
20. *(M7)* **The cloud fixtures own the browser set-up and the agents.** Another person's browser is
    `newContext()`, never `browser.newContext()` (it gets the fixtures' init scripts and is closed before the gateway
    stops). The first-visit tutorial invitation is dismissed per user (`halugraph.tutorial.v1@<userId>`) on project
    pages only — no spec adds its own `addInitScript` for it; a test about it uses `test.use({ tutorialInvitation:
    true })`. Workspaces always get the fake `claude` / `codex` (first on PATH and `HALUGRAPH_AGENT_PATH`); choose
    versions or leave one out with `cloudOptions.fakeAgents`, never let a workspace find the machine's real CLIs. Idle
    tests shorten the idle loop (`cloudOptions.idleIntervalMs`) instead of waiting for the production minute.
    `cloud.seedRepo` on a branch that exists commits on top of its tip (a fast-forward) — a regression of that shows
    as a rejected push in `cloud-push.spec.ts`.
