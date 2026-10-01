# e2e — end-to-end tests (Playwright)

Real server process + real UI build + real python agent client, in Chromium. Each test gets its own
temp project, server and ports, so the suite runs fully parallel (spec §9).

## Running

```bash
npm run test:e2e                         # playwright test (builds the UI once per run, see below)
npx playwright test e2e/smoke.spec.ts    # one file
npx playwright test --headed --workers 1 # watch it
npx playwright test e2e/x.spec.ts --workers=3 --output <private dir>   # while others run e2e in this checkout
```

`global-setup.ts` (registered in `playwright.config.ts` as `globalSetup`) builds the UI **once per run**
into a unique temp folder (`vite build --outDir <tmp>`), exposes it to the workers as
`HALUGRAPH_E2E_UI_DIR` and deletes it at the end.

**Parallel runs in one checkout need their own output folder.** Playwright empties its output folder
(traces, screenshots of failures; default `test-results/`) when a run starts, so two runs sharing it
delete each other's artifacts mid-run (`ENOENT … .trace`, false failures). Give every concurrent run a
private folder — `--output <dir>` on the command line, or `PW_OUTPUT_DIR=<dir>` in the environment
(`playwright.config.ts`: `outputDir: process.env.PW_OUTPUT_DIR || 'test-results'`; `--output` wins).

To iterate quickly, build once and reuse it (the setup then skips building and keeps the folder):

```bash
npx vite build --outDir /tmp/hlg-ui
HALUGRAPH_E2E_UI_DIR=/tmp/hlg-ui npx playwright test
```

Requirements: `npx playwright install chromium` (already done on the dev machine), python3 (Windows:
`python`; `HALUGRAPH_TEST_PYTHON` overrides), git. No prior `npm run build` is needed — the server runs
from source (`node --import tsx src/server/cli.ts`).

### Windows *(M4)*

The harness runs on real Windows unchanged. From WSL (a Windows-side copy of the working tree, Windows
Node / git / python, Chromium installed on first use):

```bash
node scripts/win-test.mjs --key <your key> --playwright -- npx playwright test --workers=2 --reporter=line --output test-results-<your key>
```

The **whole suite** runs there (M4: 196 passed, 1 skipped — the Linux-only sound-server check in
`harness.spec.ts` — in about 11 minutes with 2 workers; green in consecutive runs. M5: 229 passed, 1
skipped (the same), about 17 minutes; the terminal specs run in Git Bash under ConPTY. M6: 254 passed, 2
skipped — the same, and the POSIX-only SIGTERM case of `mcp-fake-agent.spec.ts`, whose counterpart is its
stdin-end case — in 16–22 minutes; green in eight runs in a row, three of them while the Linux side kept
every core busy). The fake agent is the
real python client, which uses TCP on Windows. No spec needs a Windows exception: paths are joined with
`node:path`, git prints LF on both, and the connect-card test asserts the Windows shells there. What
differs, all inside `project.ts` / `src/server/testSpawn.ts`: servers are stopped with
`POST /api/shutdown` (Windows has no SIGTERM; `child.kill()` would terminate the server without
cleanup) and forced with `taskkill /PID <pid> /T /F` (the server's git / tsx children too); servers are
spawned **detached** there (outside Node's kill-on-close job object — otherwise a killed worker would
take the server down at once, without removing its temp world); temp folders are removed with retries
bounded to 10 s in total (antivirus / indexers hold just-closed files for a moment); the client runs as `python` (`python3` on
Windows may be the Microsoft Store stub). Leftovers fail the run by themselves (the leftover guard below);
to look by hand (PowerShell): `Get-CimInstance Win32_Process | ? CommandLine -like '*<checkout>*'`, and
for terminal children also processes whose parent is gone — a headless `conhost.exe` or a `git.exe` whose
only thread is *Suspended* (`(Get-Process -Id <pid>).Threads | ft ThreadState, WaitReason`) is an orphan
of a killed Git Bash.

## The `hlg` fixture (`fixtures.ts`, helpers in `project.ts`)

```ts
import { test, expect } from './fixtures';

test('the agent can talk to the user', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const res = await hlg.client(['notify', 'Hello ✨']);   // the project's tools/cmd/halugraph-client
  expect(res.code).toBe(0);
  await expect(page.getByText('Hello ✨')).toBeVisible();
});
```

| member | what |
|---|---|
| `url` | server base URL (UI + API), e.g. `http://127.0.0.1:41234/` (parsed from the `listening on` line) |
| `previewBaseUrl` | previews — **their own origin** (another port), e.g. `http://127.0.0.1:41235/preview/` (from `GET /api/project`). `${previewBaseUrl}latest/` is the newest build; resolve a record's `previewUrl` path with `new URL(record.previewUrl, hlg.previewBaseUrl)` |
| `root` | absolute project root — `<tmp>/e2e project ✨` (space + unicode on purpose) |
| `name` | project name given at init (`E2E Project ✨`) |
| `client(args, { timeoutMs?, stdin? })` | run the project's python client (cwd = root) → `{ code, stdout, stderr, json }`; `json` is parsed stdout on success, parsed stderr (`{error, hint, status}`) on failure |
| `api.get / post / put / delete(path, body?)` | JSON calls as the UI makes them; throw on HTTP errors with the response body |
| `output()` | everything the server printed |
| `stop()` | stop the server (SIGTERM; Windows: `POST /api/shutdown`), resolve with its exit code (forced after 5 s: SIGKILL; Windows `taskkill /T /F`) |
| `fakeAgents` | *(M5)* with the `fakeAgents` option: `{ dir, launches() }` — the folder of fake `claude` / `codex` CLIs on the server's PATH, and every launch so far (`{ agent, args, cwd }`, oldest first; `--version` calls are not launches) |

**Fake agent CLIs *(M5)*** for the agent launcher — never a real Claude Code or Codex (they need an
account and a model). The option installs fakes from [`fake-agents/`](fake-agents/README.md) that answer
`--version` and, when launched, run the project's real client (`hello`, `status`, a `wait` loop that
answers messages):

```ts
test.use({ fakeAgents: {} });                            // both, default versions (2.1.285 (Claude Code), codex-cli 0.159.2)
test.use({ fakeAgents: { claude: false } });             // Claude Code missing — even when one is installed for real
test.use({ fakeAgents: { codex: '0.1.2504251709' } });   // the obsolete Codex: the launcher refuses it (409 + update hint)
// in the test: expect(hlg.fakeAgents!.launches()).toEqual([{ agent: 'claude', args: ['Read AGENTS.md and strictly follow it.'], cwd: hlg.root }])
```

The fakes' folder goes first on the server's PATH (so a terminal's shell runs them) and into
`HALUGRAPH_AGENT_PATH`, the PATH the server uses only to *find* agent CLIs — a CLI left out is missing
although a real one is installed further down PATH. Without the option the server sees the machine's
real CLIs (`launcher.spec.ts` checks it reports them, and never starts one).

**No tutorial invitation by default.** The fixture's browser context runs an init script
(`dismissTutorialInvitation` in `project.ts`) that marks the first-visit tutorial invitation as dismissed
(`localStorage['halugraph.tutorial.v1'] = 'dismissed'`) — on the UI origin only, and only when nothing is
stored yet, so a tour started in a test survives reloads and the preview origin's storage stays the
builds'. It applies to every page of the context (also `page.context().newPage()`), not to contexts a
test creates itself with `browser.newContext()`. Specs do not set the key themselves. Specs about the
invitation or the tour opt out:

```ts
test.use({ tutorialInvitation: true });   // a first-time visitor (e2e/tutorial.spec.ts)
```

**A page that ran without the app's own files is named.** The fixture's context records the browser's
failed requests. When a test failed and a request for the UI's own files (the document, `/assets/*`,
docs — not `/api/*`, `/ws`, other origins, nor loads a navigation aborted) failed too, a second error
lists them (`uiLoadProblem` in `project.ts`): a stylesheet that never arrived renders no layout, and the
test then fails far away (seen once on real Windows: `/assets/index-….css (net::ERR_NO_BUFFER_SPACE)`,
then a menu click timed out 60 s later). `ERR_NO_BUFFER_SPACE` / `ERR_INSUFFICIENT_RESOURCES` are marked
as a machine running out of socket buffers — an environment problem, not a halugraph bug. Passing tests
are never failed by it.

Per test the fixture creates a temp base folder with the project, a private `HALUGRAPH_HOME`, an empty
`GIT_CONFIG_GLOBAL` (deterministic git, no user identity needed) and starts
`node --import tsx src/server/cli.ts <root> --port 0 --no-open --ui-dir <ui build> --name "E2E Project ✨"`
(with `--port 0` the preview port is ephemeral too; `HALUGRAPH_PORT`, `HALUGRAPH_PREVIEW_PORT`,
`HALUGRAPH_POLL`, `HALUGRAPH_MAX_ATTACHMENT_MB`, `HALUGRAPH_UI_DIR`, *(M5)* `HALUGRAPH_NO_TERMINAL`,
`HALUGRAPH_AGENT_PATH`, `GIT_DIR`, `GIT_WORK_TREE` and `BROWSER` are removed from the environment, so
terminals are on unless a test passes `--no-terminal`).
Teardown stops the server and deletes the folder. `startProject({ uiDir, name?, extraArgs?, tmpRoot?,
startTimeoutMs?, extraPath?, env?, fakeAgents?, ledger?, label? })` is exported for tests that need a
second project, a custom name, extra CLI options (`--no-terminal`), *(M5)* folders first on the server's
PATH (and so on its terminals' PATH), extra environment variables or the fake agent CLIs.

**Restarting a server *(M6)***: `await hlg.restart()` stops the server (when it still runs) and starts a
new one on the same project, world, arguments and environment (fake agents, `extraPath`, `env` included)
— on the same port and preview port when they are free, so an open page and an agent's relay find it
again by themselves; a port another program took meanwhile gets a new one (`{ url, samePort: false }`;
`restart({ samePort: true })` refuses instead, for a test whose page must stay on its URL). `url`,
`previewBaseUrl`, `api`, `stop`, `dispose` and `output` follow the new server (`output()` keeps what the
earlier ones printed), the ledger records it as `<label> (restart N)`, and the fixture's teardown stops
it. Calls run one after the other. Never rebuild `startProject`'s environment by hand for a restart.

**Nothing leaks, even when a start fails**: `launchServer` kills a process that did not print
`listening on <url>` within 30 s, and `startProject` removes its temp folder when the start failed
(before, a hung start left a server running after the Playwright worker was gone). **Nor when the
worker itself is killed** (a tool or CI timeout SIGKILLs it, so no teardown runs): every launched server
gets a stdin pipe the harness never writes and the preload `parent-watch.mjs` (`node --import`); when
the pipe ends, the server stops itself (its own stop handler, called in-process — the same graceful stop
as SIGTERM, also on Windows; exit forced after 10 s; at once while still starting) and removes
startProject's temp world (`removeOnOrphan`). Only the global setup's UI build
folder (`hlg-e2e-ui-*`) stays behind when the Playwright runner itself is SIGKILLed.

**The leftover guard *(M5)***: every server `launchServer` starts is recorded in the run's ledger
(`HALUGRAPH_E2E_LEDGER`, set by `global-setup.ts`: pid, temp world, the test's title). When the run ends,
anything still alive that belongs to one of those worlds fails the run, named with its test, after a 10 s
grace (servers still ending their terminals), and is ended: a process whose command line names a world;
on Linux also one whose environment points into it (the server gives `HOME=<world>` to everything it
starts, so a terminal's shell and its jobs are caught); on Windows also a pseudo console (`conhost.exe` /
`OpenConsole.exe`) of a recorded server that is gone — a leaked terminal child keeps it alive. It found
the Git Bash orphans of M5 (a suspended `git.exe` from the prompt, see src/server/terminal/README.md »
Kill), which a green suite had hidden. *(M6)* Processes nothing of that names are recorded by pid:
`recordProcess(ledger, { pid, base, label, command })` — a leftover while that pid still runs a command
line containing `command` (a reused pid running something else is not ours). The fake MCP agent's driver
records the agent and, from the agent's `relay` step, its relay: `node tools/cmd/halugraph-mcp.mjs` (a
relative path, as `.mcp.json` says) names no world, and Windows cannot read its environment — before this,
a leaked relay there was invisible (`e2e-project.test.ts` proves both on real Windows).

`project.ts` holds the helpers without importing Playwright, so vitest tests them
(`src/server/e2e-project.test.ts` — vitest does not collect from `e2e/`, and Playwright would pick up a
`*.test.ts` here): `startProject`, `launchServer({ args, env?, cwd?, startTimeoutMs?, removeOnOrphan?, ledger?, label? })`,
`runClient(root, args)`, `makeApi(url)`, `waitForExit(child, ms)`, `requestStop(child, url, platform?)`,
`readLedger(file)`, `recordProcess(ledger, entry)`, `findLeftovers(entries, platform?)`,
`assertNoLeftovers(ledger, { graceMs? })`, `portInUse(output)` (which port a restart found taken),
*(M6)* `prepareRun({ build, env?, tmpRoot?, leftovers? })` (the global setup: ledger + UI build folders, the
teardown; a failed build removes both).
The process handling (`spawnNodeWatched`, `forceKill`, `pythonCommand`) is shared with the vitest suites
(`src/server/testSpawn.ts`).

## Writing tests

* Use stable hooks from the UI contract (spec §7.1): `data-tour="menubar" | "statusbar" |
  "compile-button" | "save-button"` and the panel ids; avoid CSS classes of MUI / dockview.
* Drive the agent side only through `hlg.client([...])` — exactly what a real agent can do. A scripted
  fake agent: `await hlg.client(['wait', '--timeout', '10'])` returns the next event; follow its fields
  (`compileId`, `paths.build`…), write the build files into `hlg.root`, then `compile done`.
* Use `hlg.api` for UI-side shortcuts that are not under test (e.g. seeding a graph with `PUT
  /api/graph`), never to fake what the test claims to check in the UI.
* Wait with `expect(...).toBeVisible()` / `expect.poll`, never with fixed sleeps.
* **Real drags.** `locator.dragTo(canvas, { targetPosition })` does native HTML5 drag and drop from a
  Library or Explorer row onto the canvas in headless Chromium — no synthetic `DataTransfer` needed.
  Wires: `page.mouse` down on one handle, move in steps, up on the other. After anything that animates
  the viewport (fit view, the tutorial's auto-fit, 250 ms) wait for it to settle before dragging
  handles (`settled()` in `tutorial-real.spec.ts`).
* **Is the active row really visible?** `elementFromPoint` at the row's centre must land inside the
  row — this also catches sticky headers covering it (`activeRowVisible` in `explorer.spec.ts`,
  `activeItemVisible` in `library.spec.ts`).
* **Previews are another origin.** Load builds from `hlg.previewBaseUrl` (the UI's Preview panel does the
  same). `${hlg.url}preview/…` still works but is a 302 to the preview origin. A frame showing a build is
  cross-origin to the UI page: reach into it with `page.frameLocator(...)` / `frame.evaluate(...)`, not
  through `page.evaluate`. Requests the browser blocks by CORS show up as `requestfailed`, not `response`.
* Nothing global: no fixed ports, no shared folders, no `~/.halugraph` — the fixture handles all of it.
* **OS files** (attachments): Playwright cannot start a drag from the desktop — dispatch a synthetic
  `DragEvent` whose `DataTransfer` carries real `File`s on the target (`graph-attachments.spec.ts`).
  Pastes use the real clipboard: grant `clipboard-read` / `clipboard-write` (`test.use({ permissions })`
  or `context.grantPermissions`), write a PNG with `navigator.clipboard.write`, then a real `Ctrl+V`. Uploads can be slowed with CDP
  `Network.emulateNetworkConditions` to see progress, cancelling and races (`attachments-flows.spec.ts`,
  `attachments-finish.spec.ts`).
* **Browser flags**: every browser gets `BROWSER_ARGS` (`project.ts`, set in `playwright.config.ts`).
  `test.use({ launchOptions })` *replaces* the config's launch options, so a spec that sets its own
  spreads them first: `args: [...BROWSER_ARGS, …]` (`src/server/e2e-project.test.ts` checks every spec).
  Today that is `--disable-audio-output`: media plays into Chromium's fake sound output, never the
  machine's. With the real output an audio test hangs on the sound server — one that does not answer
  (WSLg's PulseAudio under load) delays `playing` by Chromium's 5 s connect timeout per stream; that was
  the `played: false` failure of `attachments-journey.spec.ts` under load. `harness.spec.ts` proves it
  with a sound server that never answers (Linux).
* **Microphone and camera**: Chromium's fake devices — `test.use({ launchOptions: { args:
  [...BROWSER_ARGS, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }, permissions:
  ['microphone', 'camera'] })` (`attachments-capture.spec.ts`).
* **Performance budgets measure the app, not the machine.** Wall-clock numbers (frame intervals, a long
  task's duration) grow when other processes take the cores — the 2000-stroke test's frame p90 went from
  50 ms idle to 117–133 ms with every core busy and failed its 70 ms budget. Measure the page's
  main-thread CPU instead: CDP `Performance.enable` + `Performance.getMetrics` → `ThreadTime`, per input
  event or per step (`sketch-tools.spec.ts`: ~5–8 ms per event idle, ~9 ms with every core busy, budget
  16 ms; a whole-paper repaint per move measures ~70 ms).
* *(M6)* **A text the app shows only for a moment is recorded, not polled.** A tutorial step's done text
  ("Button added!") stands 0.9 s before the card moves on; a web-first assertion polls for it, and under
  load it came and went between two polls (`tutorial-real` failed 1 in 10 runs with every core busy, the
  card already on the next step). `recordTexts(page, selector)` (`transient.ts`) notes every text the
  element shows from then on, in the page (a MutationObserver, before the paint): start it before the
  action, then `await expect.poll(recorded).toContain('Button added!')`. Proof: with the flash cut to
  30 ms the polled assertion failed every run, the recorded one passed.
* *(M6)* **Timing promises are checked against the page's own timeline.** "Resizes are debounced" was
  checked as "fewer than 15 messages for a 40-step drag" — true only while the drag's frames come faster
  than the 100 ms debounce; with every core busy the frames were far apart, each pause may legitimately
  send, and it failed with 15 and 22 (2 of 6 runs). `terminal-real-use.spec.ts` now records the page's
  refits (frame start, time after the refit) and allows one message per pause of ≥ `RESIZE_DEBOUNCE_MS`
  plus the last: idle 1–2 allowed and sent, loaded 8–24 allowed and 1–6 sent; without the debounce 77–80
  sent against ≤ 6–11 allowed (red). The same for "one undo step per burst" of arrow-key nudges
  (`graph-keyboard.spec.ts`): a burst is nudges ≤ `COALESCE_WINDOW_MS` apart, so the expected steps come
  from the times the store gave the edits (`lastEdit.at`, recorded by a store subscription) — idle the
  presses are 50–300 ms apart (one step); one loaded run had them further apart (two steps, red before).
* *(M6)* **A race between two connections is reproduced, not waited out.** An HTTP answer and the live
  updates (WebSocket) arrive in either order. To pin the slow order, hold the real answer:
  `page.route(url, async (r) => { const res = await r.fetch(); await held; await r.fulfill({ response: res }); })`
  (the server handles the request at once; nothing is mocked), and learn when the page handled it from a
  task queued after the app read the body (`compile-loop.spec.ts` › a late answer: the answer to Compile
  took a running compile back to *Queued…* — seen only with every core busy, red every run this way).
* **Sound**: the inline players are `new Audio()` elements outside the DOM, and their *Pause* label flips
  before the sound starts. To prove "one sound at a time", record every `HTMLMediaElement.prototype.play`
  in an init script and require the element to reach `playing` and then be paused (`recordMedia` in
  `attachments-journey.spec.ts`). Headless Chromium sends no key events to the page while native
  `<audio controls>` have focus — close such a viewer with its Close button, not `Esc`.

## Files

Harness:

| file | what |
|---|---|
| `global-setup.ts` | UI build once per run → `HALUGRAPH_E2E_UI_DIR`, removed afterwards; the leftover ledger (`HALUGRAPH_E2E_LEDGER`) and the end-of-run leftover check (*(M6)* `prepareRun` in `project.ts`: a failed build leaves no folder behind) |
| `fixtures.ts` | `test` with the `hlg` fixture and the `tutorialInvitation` option, `expect`, `startProject()` (Playwright wiring only) |
| `project.ts` | the harness: `startProject` (*(M6)* + `hlg.restart()`), `launchServer`, `runClient`, `makeApi`, `dismissTutorialInvitation`, `uiLoadProblem`, `BROWSER_ARGS`, the leftover guard (`readLedger`, `recordProcess`, `findLeftovers`, `assertNoLeftovers`), *(M6)* the global setup's folders (`prepareRun`) (plain Node, unit-tested in `src/server/e2e-project.test.ts`) |
| `parent-watch.mjs` | preload of every server `launchServer` starts: it stops (and removes `removeOnOrphan`) when the launching process dies, even by SIGKILL. *(M5)* Only the **main thread** watches (`isMainThread`): worker threads inherit `--import`, and node-pty reads ConPTY output in a worker on Windows — a watching worker exited and left every Windows terminal blank |
| `fake-agents/` | *(M5)* fake `claude` / `codex` CLIs (`fake-agent.mjs` + sh and `.cmd` wrappers) for the `fakeAgents` option — see [`fake-agents/README.md`](fake-agents/README.md); tested by `client/tests/fake-agents.test.ts`. *(M6)* `mcp-agent.mjs` + `mcp-agent-driver.ts` (`startMcpAgent`): a scripted agent that talks MCP through the project's relay with the official MCP client; tested by `mcp-fake-agent.spec.ts` |
| `transient.ts` | *(M6)* `recordTexts(page, selector)`: every text an element shows from now on, recorded in the page — for messages that stand only a moment (a tutorial step's done text: 0.9 s), which polling can miss under load (Writing tests) |
| `harness.spec.ts` | the fixture in a real browser: no invitation by default, the key only on the UI origin, stored progress kept across reloads and pages, `tutorialInvitation: true` shows it; media starts at once with a sound server that never answers (the fake sound output of `BROWSER_ARGS`; Linux) |

Server, agent loop and security:

| file | what |
|---|---|
| `smoke.spec.ts` | UI loads (project name, menu bar, status bar); python `notify` → toast; API + preview placeholder |
| `compile-loop.spec.ts` | spec §9 in the browser: Compile button → fake agent (`wait` → `compile start` / `progress` → writes the build → `compile done`) → button label, status bar, success toast → `/preview/latest/` and `/preview/<id>` (redirect) serve the build; *(M6)* a late answer to Compile (the real answer held until the agent's `compile start` showed) never takes the button back to *Queued…*; a cancel reaches the waiting agent; the next compile is seeded (spec §5.6: its `app/` holds the previous app incl. `node_modules`, without `dist/`, before the agent gets the event, which says `seededFrom`) |
| `mcp-compile-loop.spec.ts` | *(M6)* the compile loop over **MCP** (spec §6.5): the fake MCP agent (`fake-agents/mcp-agent.mjs`, the official MCP client) starts the project's relay → Agent panel / Welcome / status bar say *connected via MCP* → F5 → `wait_for_event` gets the compile → `compile_start` / `compile_progress` (status bar) → `get_attachment` returns the uploaded reference picture as MCP image content → `ask_user` answered in the UI returns to the agent → `report_error` in Problems → build → `compile_done` → toast, Preview shows the build with the answer; closing the agent's stdin drops the presence at once. A server restart mid-session (stop + start on the same project and port): the blocked wait ends with `shutdown`, the relay reconnects (`tools/list_changed`), the UI shows it via MCP again and a message typed in the Agent panel reaches it. An agent on the python client shows *via the command-line client* |
| `mcp-fake-agent.spec.ts` | *(M6)* the fake MCP agent itself against a stub MCP server (no server, no browser): the call sequence of a compile (each reference picture once, ask / report / build / done), escaped answers, cancelled / pending answers, messages, resuming after `shutdown` or a relay -32000 once `tools/list_changed` arrives, other errors fatal, a relay that dies, no relay (exit 1), stopping on stdin end (cancels the blocked wait, ends the relay) and SIGTERM (POSIX), usage errors (exit 2) |
| `server-preview.spec.ts` | security of the preview origin: it differs from the UI origin; an iframe in the UI page loads the build (relative module script included); from a preview page, `fetch` / CORS POST (stopped at its preflight) / no-cors POST / no-cors GET / `<img>` / WebSocket to the API are refused by the server (403, statuses read over CDP) and change nothing; a preview page cannot frame the UI (clickjacking); old UI-origin links redirect; the preview origin has no API, only builds, an index and 404 pages that link back (to the UI too) |

Editors (spec §7.3, §7.4):

| file | what |
|---|---|
| `graph-editor.spec.ts` | graph canvas with a real mouse: open, quick-add (double-click, wire dropped on empty canvas from an output or an input), Library drop, wiring both ways, re-assigning / deleting wires, context menu, Delete, undo / redo (a drag, a paused drag, a comment resize = one step each), inline action edit, Ctrl+S → commit |
| `graph-keyboard.spec.ts` | copy / paste (system clipboard YAML, pasted YAML from outside), cut / duplicate / select all, arrow nudges (one undo step per burst), Space quick-add, F fit, Ctrl+G extract to subgraph, Source view (apply, broken YAML refused), `revealNode`, rename undo keeps the selection |
| `graph-rewire.spec.ts` | bulk rewire (right-drag / Shift+left-drag from a port), port menu, pan with middle / right drag (also starting on a node or wire), menu moves on a second right-click, wheel zoom, box select |
| `graph-ports.spec.ts` | custom ports (spec §7.3): `+` click / Enter / Esc / double-click, drops on `+` of a new wire (both directions), wire ends (source and target), Shift and right-drag bulk rewires and a self-loop — one undo step each; right-click and drag on `+` (no port, no wire); the subgraph mirror with F2 rename and undo in both graphs; save to YAML; Add to node type defaults; the node menu from the keyboard; the port editor above neighbouring nodes; the agent's resolved graph (`custom: true`) |
| `inspector.spec.ts` | edit action, id, label and ports → YAML + commit; subgraph “New graph…”; graph description and main graph; multiple selection delete; keyboard loop with the real canvas (Enter, Esc, F2, Delete + Ctrl+Z); “Ask the agent about this node”; one-click fixes (taken id, dangling link) |
| `nodetype.spec.ts` | node type editor: quick open, form edits, YAML tab (valid / broken), File → New node type, usages and “Add to”, keyboard focus, repairing a broken file → YAML on disk + commit |

Attachments and the sketch pad (spec §12):

| file | what |
|---|---|
| `attachments.spec.ts` | the Inspector's Attachments section against a real server: file picker → thumbnail served by `/api/assets`, Save → YAML `attachments` + the asset committed; a real `Ctrl+V` of an image into the Inspector (→ `screenshot.png`, one undo step); Reference / Embed toggle, description and rename → YAML (a WAV embeds on `media/audio` by default, its hint text); the viewer (thumbnail → lightbox, `→` to a CSV table, `Esc` → focus back); File → Clean up unused attachments… (the file deleted, one commit) |
| `attachments-capture.spec.ts` | Record audio (live meter, stop, review, attach → an embedded WebM on `media/audio` that plays inline, saved) and Take photo (live preview, shutter, retake, attach → a JPEG reference shown in the viewer) with Chromium's fake media devices |
| `attachments-flows.spec.ts` | beyond the happy path: a file over the upload limit (error with the limit + hint, nothing attached); a throttled upload with progress, cancelled (nothing attached, no error); Clean up never deletes a file only an unsaved graph uses; Problems: a missing attachment → Open → the viewer → Replace file, `unused-asset` → Clean up…; keyboard reorder (`Alt+↑/↓` keeps the focus, `Ctrl+Z` undoes it); the PDF viewer's *Open in new tab* / *Download* bar; one sound at a time (viewer ↔ Inspector) |
| `attachments-finish.spec.ts` | the M3 finish: a file dropped outside every drop target (dock panels, status bar) is kept from the browser and shows the hint, node drops still attach; *0.5 s* on the canvas chip, in the Inspector and in the viewer; a missing audio file has a dashed *missing* row that opens the viewer; *Draw over it…* from the Inspector and the node menu attaches a NEW sketch and keeps the picture; no `unused-asset` flash during a slow multi-file upload (CDP-throttled); Clean up skips a file a broken graph file may still use (409) and removes the rest; Explorer `Enter` / `Ctrl+P` on the already-open graph keeps the keyboard on its canvas (`Ctrl+Z` works at once) |
| `graph-attachments.spec.ts` | attachments on the canvas: an image dropped on a node → paperclip + thumbnail from `/api/assets`, one undo step; a WAV dropped on empty canvas → a `media/audio` embed; several files → one node each, all selected, one undo step; a real `Ctrl+V` of a clipboard PNG → a sticky (nothing selected) / attached (one selected) / a hint and no stale nodes pasted (several selected); inline audio play / pause, one at a time, `Enter` / `Space` on a play row; *Show attachment thumbnails* remembered across reloads; the node menu opens the viewer and its capture items act on THAT node (Record audio… dialog, Sketch… pad). Drops are synthetic `DragEvent`s carrying real `File`s |
| `server-assets.spec.ts` | upload and serving security (§12, §5.3): the UI origin uploads raw bytes and reads them back (`<img>` shows, `<audio>` knows its duration and seeks with Range); a CORS-safelisted content type → 415 even from the UI; a page on the preview origin or a foreign site cannot upload, list or read attachments (statuses read over CDP: OPTIONS / GET / POST 403, no CORS headers); SVG / HTML / XHTML / XML attachments with a script, a declared `text/html` and a PNG-headed HTML polyglot never run it, framed by the UI or opened directly; the browser's own MediaRecorder / canvas output is sniffed right (`audio/webm`, `video/webm`, PNG / JPEG / WebP with their size) |
| `sketch.spec.ts` | the sketch pad with the real mouse / keyboard / clipboard: Inspector *Sketch…* → pen, rectangle (+ fill), text, `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` → *Attach sketch* → `assets/<hash>-sketch.sketch.png` served as a 1280×800 PNG with the drawing in its pixels and the strokes in the `halugraph-sketch` iTXt chunk; Save commits it; *Edit sketch* reopens the strokes, an arrow is added, *Save changes* replaces the file (name and role kept). A real clipboard screenshot → the background (the paper takes its shape), opacity; closing with changes asks *Keep this sketch?* |
| `sketch-keys.spec.ts` | the pad as a modal key scope: `Ctrl+S` / `F5` / `Ctrl+Enter` / `Ctrl+P` never save, compile or open anything behind the pad (paper, margin after a stray click, Background menu, paper-size list, prompt); `Ctrl+Z` undoes a stroke; `Ctrl+S` attaches the sketch; after a stray click beside the pad its tool letters and `Ctrl+Z` still work |
| `sketch-tools.spec.ts` | every tool by its key with one undo step per gesture; select / move / recolour / delete; double-click text; the attached PNG checked by an independent decoder (`node:zlib`: CRCs, iTXt before IEND, pixels); reopening gives the same strokes; stylus pressure + palm rejection (CDP); strokes from the margin; background from a file or the node's picture, opacity drag = one undo step, fit, remove; compressed / garbled / chunk-less sketch files open; 2000 strokes stay responsive (main-thread CPU per pointer event and per undo, not frame times); a phone-sized window (no sideways scroll, a finger draws) |

Panels (spec §7.5) and help (spec §7.7, §7.8):

| file | what |
|---|---|
| `explorer.spec.ts` | create / rename (F2) / delete / move graphs and node types, Undo of a delete, keyboard, drag onto folders, Set as main graph, new folder / duplicate / reveal usages, drag onto the canvas, rows never hidden under the sticky header, open folders and sections remembered after a reload → files on disk + commits |
| `library.spec.ts` | search + double-click / Enter adds to the open graph (or opens main first), Recent, the dragged dataTransfer and a drop on the canvas, rows never hidden under the sticky headers, keyboard use and remembered collapsed categories, right-click menu (Open definition / Add) |
| `history.spec.ts` | the git log: initial commit, a row per Save (HEAD, copyable sha), saves from elsewhere live, Refresh for terminal commits |
| `problems.spec.ts` | agent errors grouped by graph, click reveals the node, unknown ports by name, dismiss / clear, “Ask agent to fix” → message event, keyboard (arrows, Enter, Tab, Delete), severity and source filters |
| `agent.spec.ts` | Agent panel: message → the waiting agent, Shift+Enter and quick prompts, draft kept over a reload, presence / statuses / notifications, client commands before hello (ping, graphs, log) show no agent while hello → working and wait → ready (Welcome card and panel), a question postponed with Later answered from the panel |
| `compiles.spec.ts` | Compiles panel: a finished compile and its Preview action, the build the Preview follows, Cancel (asks first) → cancel event, a problem's compile chip opens that compile (even when filtered out), filters and the folder path, success toasts never cover the row actions (1600×1000 and 1280×760); Delete compile (row and folders gone, the latest build refused) and Delete old compiles… (lists what goes, deletes exactly that; the rendered label) |
| `preview.spec.ts` | Preview panel: empty state → first build → auto-reload on the next, pinning an older build, device presets without a reload, the testing URL (copy / open) on the preview origin |
| `welcome.spec.ts` | Welcome page: quick actions, inline project rename (saved into `.hlg`, focus returns), example cards, New app graph, recent compiles |
| `docs.spec.ts` | Documentation panel: Help → Documentation, links / anchors / back / forward inside the panel, search, the node reference opening node types, keyboard (Ctrl+F, Enter, Alt+←) |
| `shortcuts.spec.ts` | shortcuts dialog (Ctrl+/, Help menu): commands, canvas keys, mouse gestures, search, “Full reference” → docs |
| `tutorial.spec.ts` | the tutorial (opts into the invitation): first-visit invitation and “Not now”, the whole 13-step walk with real Ctrl+S / F5 in a scratch graph (graph edits through the store), resume after reload, Esc and Help → Tutorial, “Do it for me” / “Delete it”, card placement on a laptop screen, a user graph named `tutorial` left alone |

Terminal and agent launcher *(M5; real server PTYs — Linux: the user's shell, Windows: Git Bash under ConPTY)*:

| file | what |
|---|---|
| `terminal.spec.ts` | the integrated terminal: Ctrl+` opens one in the project folder and runs commands; resize follows the dock; a reload reattaches (replay, no query answers typed into the shell); exit → Restart; closing a running one asks first; Ctrl+` / Ctrl+Shift+`; F5 / Ctrl+S / Ctrl+P go to the shell; Find; `--no-terminal` (the reason + manual instructions); dark / light themes and ANSI colours; links (project path → its graph, URL → new tab); Ctrl+W protection |
| `terminal-real-use.spec.ts` | the terminal in real use: fast typing (checksum), a 2 MiB paste in ≤ 256 KiB frames (300 KiB on Windows: ConPTY takes pastes at ~7 KB/s), vim and less, mouse reporting, a splitter-drag resize storm (debounced: at most one message per pause of ≥ 100 ms in the page's own refit timeline, plus the last), a reload during heavy output, two browser tabs on one session, Ctrl+C / Ctrl+D / Ctrl+Z (never an editor undo), copy / menu paste, no leaks after 50 terminals (sockets, observers, listeners, heap), a server restart with the page open (the stale token is refreshed; Restart works), screen reader mode |
| `launcher.spec.ts` | the agent launcher: `--no-terminal` → only Manual, with the reason; the CLIs the server really found; with fake `claude` / `codex` on the PATH (`fakeAgents`): Start → a terminal tab runs the CLI with the prompt → hello → connected (Agent panel, status bar, the Preview's empty state); a refused launch (the 8-terminal cap) fails at once and says why; *Check again* bypasses the cache; an outdated Codex shows the update command; no CLI → install hints + manual card |

Journeys (the whole thing with the real mouse and keyboard; `window.__halugraph` only for assertions):

| file | what |
|---|---|
| `journey.spec.ts` | the artist journey at 1920×1200: Explorer opens main → native Library drags → handle wiring → Inspector action → right-drag and Shift+drag bulk rewire → undo / redo → Ctrl+S (commit + YAML) → F5 with a fake agent (busy status bar, Compiles, Preview on its own origin) → an agent question answered in the UI → an agent error in Problems reveals the node → Ctrl+P node type edit + save → History. Plus: a port under a raised wire can still be wired; a Library add on a small canvas lands in view, clear of the minimap (Fit view too) |
| `attachments-journey.spec.ts` | the attachments journey (spec §12) at 1920×1200: `Ctrl+V` a screenshot on empty canvas → a sticky; the App's Inspector *Sketch…* → pen, rectangle, text → Attach (paperclip + thumbnail; the canvas keeps the keyboard); a WAV dropped on empty canvas → a `media/audio` embed; inline play, then the viewer's player — only one sound plays (media elements recorded, not just labels); a custom `element` output (+) wired to App.content; the sketch described; an upload attached and removed → `Ctrl+S` (graph YAML + referenced assets committed, the removed upload untracked) → `F5`: a scripted agent gets the compile, `input/assets` has both files, `graph main --resolved --compile` lists role / mime / size / dimensions / duration → the agent ships the WAV under `app/public/assets/<node>/` → the Preview (own origin) loads it → Edit sketch + a stroke → a new file; `Ctrl+S`; `Ctrl+Z` restores the old one (Problems follows the saved graph) → Clean up removes the orphans in one commit. Plus `examples/sketch-to-app`: opens, its sketch opens in the pad, its chime really plays |
| `tutorial-real.spec.ts` | the whole tutorial through the real Library (search + Enter, drag), canvas handles, Inspector and keyboard, with a scripted agent attached via `wait` building the main and the tutorial graph — at 1600×1000 and 1280×760 |
