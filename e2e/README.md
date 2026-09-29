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
`VIBEGRAPH_E2E_UI_DIR` and deletes it at the end.

**Parallel runs in one checkout need their own output folder.** Playwright empties its output folder
(traces, screenshots of failures; default `test-results/`) when a run starts, so two runs sharing it
delete each other's artifacts mid-run (`ENOENT … .trace`, false failures). Give every concurrent run a
private folder — `--output <dir>` on the command line, or `PW_OUTPUT_DIR=<dir>` in the environment
(`playwright.config.ts`: `outputDir: process.env.PW_OUTPUT_DIR || 'test-results'`; `--output` wins).

To iterate quickly, build once and reuse it (the setup then skips building and keeps the folder):

```bash
npx vite build --outDir /tmp/vg-ui
VIBEGRAPH_E2E_UI_DIR=/tmp/vg-ui npx playwright test
```

Requirements: `npx playwright install chromium` (already done on the dev machine), python3, git. No
prior `npm run build` is needed — the server runs from source (`node --import tsx src/server/cli.ts`).

## The `vg` fixture (`fixtures.ts`, helpers in `project.ts`)

```ts
import { test, expect } from './fixtures';

test('the agent can talk to the user', async ({ page, vg }) => {
  await page.goto(vg.url);
  const res = await vg.client(['notify', 'Hello ✨']);   // the project's tools/cmd/vibegraph-client
  expect(res.code).toBe(0);
  await expect(page.getByText('Hello ✨')).toBeVisible();
});
```

| member | what |
|---|---|
| `url` | server base URL (UI + API), e.g. `http://127.0.0.1:41234/` (parsed from the `listening on` line) |
| `previewBaseUrl` | previews — **their own origin** (another port), e.g. `http://127.0.0.1:41235/preview/` (from `GET /api/project`). `${previewBaseUrl}latest/` is the newest build; resolve a record's `previewUrl` path with `new URL(record.previewUrl, vg.previewBaseUrl)` |
| `root` | absolute project root — `<tmp>/e2e project ✨` (space + unicode on purpose) |
| `name` | project name given at init (`E2E Project ✨`) |
| `client(args, { timeoutMs?, stdin? })` | run the project's python client (cwd = root) → `{ code, stdout, stderr, json }`; `json` is parsed stdout on success, parsed stderr (`{error, hint, status}`) on failure |
| `api.get / post / put / delete(path, body?)` | JSON calls as the UI makes them; throw on HTTP errors with the response body |
| `output()` | everything the server printed |
| `stop()` | SIGTERM the server, resolve with its exit code (SIGKILL after 5 s) |

**No tutorial invitation by default.** The fixture's browser context runs an init script
(`dismissTutorialInvitation` in `project.ts`) that marks the first-visit tutorial invitation as dismissed
(`localStorage['vibegraph.tutorial.v1'] = 'dismissed'`) — on the UI origin only, and only when nothing is
stored yet, so a tour started in a test survives reloads and the preview origin's storage stays the
builds'. It applies to every page of the context (also `page.context().newPage()`), not to contexts a
test creates itself with `browser.newContext()`. Specs do not set the key themselves. Specs about the
invitation or the tour opt out:

```ts
test.use({ tutorialInvitation: true });   // a first-time visitor (e2e/tutorial.spec.ts)
```

Per test the fixture creates a temp base folder with the project, a private `VIBEGRAPH_HOME`, an empty
`GIT_CONFIG_GLOBAL` (deterministic git, no user identity needed) and starts
`node --import tsx src/server/cli.ts <root> --port 0 --no-open --ui-dir <ui build> --name "E2E Project ✨"`
(with `--port 0` the preview port is ephemeral too; `VIBEGRAPH_PORT`, `VIBEGRAPH_PREVIEW_PORT`,
`VIBEGRAPH_POLL`, `VIBEGRAPH_UI_DIR` are removed from the environment).
Teardown stops the server and deletes the folder. `startProject({ uiDir, name?, extraArgs?, tmpRoot?,
startTimeoutMs? })` is exported for tests that need a second project, a custom name or extra CLI options.

**Nothing leaks, even when a start fails**: `launchServer` kills a process that did not print
`listening on <url>` within 30 s, and `startProject` removes its temp folder when the start failed
(before, a hung start left a server running after the Playwright worker was gone). **Nor when the
worker itself is killed** (a tool or CI timeout SIGKILLs it, so no teardown runs): every launched server
gets a stdin pipe the harness never writes and the preload `parent-watch.mjs` (`node --import`); when
the pipe ends, the server stops itself (graceful SIGTERM, exit forced after 10 s; at once while still
starting) and removes startProject's temp world (`removeOnOrphan`). Only the global setup's UI build
folder (`vg-e2e-ui-*`) stays behind when the Playwright runner itself is SIGKILLed.

`project.ts` holds the helpers without importing Playwright, so vitest tests them
(`src/server/e2e-project.test.ts` — vitest does not collect from `e2e/`, and Playwright would pick up a
`*.test.ts` here): `startProject`, `launchServer({ args, env?, cwd?, startTimeoutMs?, removeOnOrphan? })`,
`runClient(root, args)`, `makeApi(url)`, `waitForExit(child, ms)`.

## Writing tests

* Use stable hooks from the UI contract (spec §7.1): `data-tour="menubar" | "statusbar" |
  "compile-button" | "save-button"` and the panel ids; avoid CSS classes of MUI / dockview.
* Drive the agent side only through `vg.client([...])` — exactly what a real agent can do. A scripted
  fake agent: `await vg.client(['wait', '--timeout', '10'])` returns the next event; follow its fields
  (`compileId`, `paths.build`…), write the build files into `vg.root`, then `compile done`.
* Use `vg.api` for UI-side shortcuts that are not under test (e.g. seeding a graph with `PUT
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
* **Previews are another origin.** Load builds from `vg.previewBaseUrl` (the UI's Preview panel does the
  same). `${vg.url}preview/…` still works but is a 302 to the preview origin. A frame showing a build is
  cross-origin to the UI page: reach into it with `page.frameLocator(...)` / `frame.evaluate(...)`, not
  through `page.evaluate`. Requests the browser blocks by CORS show up as `requestfailed`, not `response`.
* Nothing global: no fixed ports, no shared folders, no `~/.vibegraph` — the fixture handles all of it.

## Files

Harness:

| file | what |
|---|---|
| `global-setup.ts` | UI build once per run → `VIBEGRAPH_E2E_UI_DIR`, removed afterwards |
| `fixtures.ts` | `test` with the `vg` fixture and the `tutorialInvitation` option, `expect`, `startProject()` (Playwright wiring only) |
| `project.ts` | the harness: `startProject`, `launchServer`, `runClient`, `makeApi`, `dismissTutorialInvitation` (plain Node, unit-tested in `src/server/e2e-project.test.ts`) |
| `parent-watch.mjs` | preload of every server `launchServer` starts: it stops (and removes `removeOnOrphan`) when the launching process dies, even by SIGKILL |
| `harness.spec.ts` | the fixture in a real browser: no invitation by default, the key only on the UI origin, stored progress kept across reloads and pages, `tutorialInvitation: true` shows it |

Server, agent loop and security:

| file | what |
|---|---|
| `smoke.spec.ts` | UI loads (project name, menu bar, status bar); python `notify` → toast; API + preview placeholder |
| `compile-loop.spec.ts` | spec §9 in the browser: Compile button → fake agent (`wait` → `compile start` / `progress` → writes the build → `compile done`) → button label, status bar, success toast → `/preview/latest/` and `/preview/<id>` (redirect) serve the build; a cancel reaches the waiting agent; the next compile is seeded (spec §5.6: its `app/` holds the previous app incl. `node_modules`, without `dist/`, before the agent gets the event, which says `seededFrom`) |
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
| `welcome.spec.ts` | Welcome page: quick actions, inline project rename (saved into `.vg`, focus returns), example cards, New app graph, recent compiles |
| `docs.spec.ts` | Documentation panel: Help → Documentation, links / anchors / back / forward inside the panel, search, the node reference opening node types, keyboard (Ctrl+F, Enter, Alt+←) |
| `shortcuts.spec.ts` | shortcuts dialog (Ctrl+/, Help menu): commands, canvas keys, mouse gestures, search, “Full reference” → docs |
| `tutorial.spec.ts` | the tutorial (opts into the invitation): first-visit invitation and “Not now”, the whole 13-step walk with real Ctrl+S / F5 in a scratch graph (graph edits through the store), resume after reload, Esc and Help → Tutorial, “Do it for me” / “Delete it”, card placement on a laptop screen, a user graph named `tutorial` left alone |

Journeys (the whole thing with the real mouse and keyboard; `window.__vibegraph` only for assertions):

| file | what |
|---|---|
| `journey.spec.ts` | the artist journey at 1920×1200: Explorer opens main → native Library drags → handle wiring → Inspector action → right-drag and Shift+drag bulk rewire → undo / redo → Ctrl+S (commit + YAML) → F5 with a fake agent (busy status bar, Compiles, Preview on its own origin) → an agent question answered in the UI → an agent error in Problems reveals the node → Ctrl+P node type edit + save → History. Plus: a port under a raised wire can still be wired; a Library add on a small canvas lands in view, clear of the minimap (Fit view too) |
| `tutorial-real.spec.ts` | the whole tutorial through the real Library (search + Enter, drag), canvas handles, Inspector and keyboard, with a scripted agent attached via `wait` building the main and the tutorial graph — at 1600×1000 and 1280×760 |
