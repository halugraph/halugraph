# e2e — end-to-end tests (Playwright)

Real server process + real UI build + real python agent client, in Chromium. Each test gets its own
temp project, server and ports, so the suite runs fully parallel (spec §9).

## Running

```bash
npm run test:e2e                         # playwright test (builds the UI once per run, see below)
npx playwright test e2e/smoke.spec.ts    # one file
npx playwright test --headed --workers 1 # watch it
```

`global-setup.ts` builds the UI **once per run** into a unique temp folder
(`vite build --outDir <tmp>`), exposes it to the workers as `VIBEGRAPH_E2E_UI_DIR` and deletes it at the
end. It must be registered in `playwright.config.ts` as `globalSetup: './e2e/global-setup.ts'`.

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
| `url` | server base URL, e.g. `http://127.0.0.1:41234/` (parsed from the `listening on` line) |
| `root` | absolute project root — `<tmp>/e2e project ✨` (space + unicode on purpose) |
| `name` | project name given at init (`E2E Project ✨`) |
| `client(args, { timeoutMs?, stdin? })` | run the project's python client (cwd = root) → `{ code, stdout, stderr, json }`; `json` is parsed stdout on success, parsed stderr (`{error, hint, status}`) on failure |
| `api.get / post / put / delete(path, body?)` | JSON calls as the UI makes them; throw on HTTP errors with the response body |
| `output()` | everything the server printed |
| `stop()` | SIGTERM the server, resolve with its exit code (SIGKILL after 5 s) |

Per test the fixture creates a temp base folder with the project, a private `VIBEGRAPH_HOME`, an empty
`GIT_CONFIG_GLOBAL` (deterministic git, no user identity needed) and starts
`node --import tsx src/server/cli.ts <root> --port 0 --no-open --ui-dir <ui build> --name "E2E Project ✨"`.
Teardown stops the server and deletes the folder. `startProject({ uiDir, name?, extraArgs?, tmpRoot?,
startTimeoutMs? })` is exported for tests that need a second project, a custom name or extra CLI options.

**Nothing leaks, even when a start fails**: `launchServer` kills a process that did not print
`listening on <url>` within 30 s, and `startProject` removes its temp folder when the start failed
(before, a hung start left a server running after the Playwright worker was gone).

`project.ts` holds the helpers without importing Playwright, so vitest tests them
(`src/server/e2e-project.test.ts` — vitest does not collect from `e2e/`, and Playwright would pick up a
`*.test.ts` here): `startProject`, `launchServer({ args, env?, cwd?, startTimeoutMs? })`,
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
* Nothing global: no fixed ports, no shared folders, no `~/.vibegraph` — the fixture handles all of it.

## Files

| file | what |
|---|---|
| `global-setup.ts` | UI build once per run → `VIBEGRAPH_E2E_UI_DIR`, removed afterwards |
| `fixtures.ts` | `test` with the `vg` fixture, `expect`, `startProject()` (Playwright wiring only) |
| `project.ts` | the harness: `startProject`, `launchServer`, `runClient`, `makeApi` (plain Node, unit-tested) |
| `smoke.spec.ts` | UI loads (project name, menu bar, status bar); python `notify` → toast; API + preview placeholder |
| `compile-loop.spec.ts` | spec §9 in the browser: Compile button → fake agent (`wait` → `compile start` / `progress` → writes the build → `compile done`) → button label, status bar, success toast → `/preview/latest/` and `/preview/<id>` (redirect) serve the build; a cancel reaches the waiting agent |

Not covered in the browser yet: editing + saving from the UI (the graph editor is still a placeholder);
saves and their git commits are covered by `src/server/http.test.ts` and `client/client.integration.test.ts`.
