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
`python`; `HALUGRAPH_TEST_PYTHON` overrides), git, and *(M7, zip)* Info-ZIP `unzip` for `cloud/cloud-zip.spec.ts` (a
missing one fails with a message, never skips: `apt install unzip`). No prior `npm run build` is needed — the server runs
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
| `fakeAgents` | *(M5)* with the `fakeAgents` option: `{ dir, launches() }` — the folder of fake `claude` / `codex` / *(OpenCode)* `opencode` CLIs on the server's PATH, and every launch so far (`{ agent, args, cwd, refused? }`, oldest first; `--version` calls are not launches; `refused: true` = the fake `opencode` refused a bare prompt as the real one does) |

**Fake agent CLIs *(M5)*** for the agent launcher — never a real Claude Code, Codex or OpenCode (they need an
account and a model). The option installs fakes from [`fake-agents/`](fake-agents/README.md) that answer
`--version` and, when launched, run the project's real client (`hello`, `status`, a `wait` loop that
answers messages):

```ts
test.use({ fakeAgents: {} });                            // all three, default versions (2.1.285 (Claude Code), codex-cli 0.159.2, 1.18.34)
test.use({ fakeAgents: { claude: false } });             // Claude Code missing — even when one is installed for real
test.use({ fakeAgents: { codex: '0.1.2504251709' } });   // the obsolete Codex: the launcher refuses it (409 + update hint)
test.use({ fakeAgents: { opencode: '0.0.55' } });        // (OpenCode) the archived Go opencode: refused the same way
// in the test: expect(hlg.fakeAgents!.launches()).toEqual([{ agent: 'claude', args: ['Read AGENTS.md and strictly follow it.'], cwd: hlg.root }])
```

The fakes' folder goes first on the server's PATH (so a terminal's shell runs them) and into
`HALUGRAPH_AGENT_PATH`, the PATH the server uses only to *find* agent CLIs — a CLI left out is missing
although a real one is installed further down PATH. Without the option the server sees the machine's
real CLIs (`launcher.spec.ts` checks it reports them, and never starts one).

**The OpenCode guards *(OpenCode, spec §11.9)*.** Every test server — with or without fakes — runs with
`worldEnv` (`project.ts`): no `*_API_KEY` and no `OPENCODE_*` variable of the developer's (any letter case), plus
`OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_MODELS_FETCH=1` and `OPENCODE_CONFIG_CONTENT`
`{"disabled_providers":["opencode"]}` (`withOpencodeGuards` of `src/cloud/testing/opencodeGuards.ts`, the cloud
harness's too), and the four `XDG_*` folders inside the world, absolute — on Windows `HOME` alone would leave
OpenCode and the launcher's model check in the developer's `USERPROFILE`. So a real `opencode` reached by mistake
talks to no model, and the launcher sees **no model set up**: the fake `opencode` starts without `--prompt` and waits
for a typed line (`fake opencode: no first prompt — type it and press Enter`, then `fake opencode: prompt typed:
<line>`). A test that wants a model writes `opencodeAuthPath(<world>)` (`<XDG_DATA_HOME>/opencode/auth.json`, as
`opencode auth login` would) before the page asks for the agents; the launch then carries `--prompt` and the prompt.

**The Claude Code guards *(plugins, spec §9.1)*.** `worldEnv` also applies `withClaudeGuards`
(`src/cloud/testing/claudeGuards.ts`): no `ANTHROPIC_*`, `CLAUDE_*`, `CLAUDECODE`, `AWS_*`, `GOOGLE_*`,
`CLOUD_ML_REGION` or `VERTEX_REGION_*` variable of the developer's (any letter case) — nor what a Claude Code the run
itself is in gives its children (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_PID` …:
a nested `claude` refuses to start, or reaches that session) —, plus `DISABLE_AUTOUPDATER=1`. So a real `claude`
reached by mistake finds no sign-in, and halugraph's terminals set `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` themselves
whatever the runner's environment says. A test that sets one of those on purpose passes it in `env` (applied after
the guards); `startProject({ baseEnv })` builds the world from an allow list instead of `process.env`
(`claude-plugins-tui.spec.ts`).
Before it clicks Start, `launcher.spec.ts` asks a terminal of that server where its shell finds `opencode`
(`shellFinds`: `command -v` in the tab) — it must be the fake.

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

**The full editor by default.** *(Chat first)* A new project opens in the chat (spec §7.1). The fixture's init script
`rememberFullEditor` (and `rememberCloudFullEditor` in `cloud.ts`, per user and project page) remembers the full editor for the test's
project instead, under the same rules as the invitation. A spec about the start in the chat declares
`test.use({ startView: null })`, and also `tutorialInvitation: true` for the guide of a first visit. *(mobile first)* A window narrower than 768 px gets
the phone form; a spec about the desktop's own narrow window sets `phoneLayout: 'never'`.

**Extra server options.** `test.use({ serverArgs: ['--poll'] })` starts the test's server with extra
command-line options (default none) — e.g. the file watcher's mode: `['--poll']` (polling) or
`['--no-poll']` (native events); `external-changes.spec.ts` runs every test in both.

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

**A server started by a script under test** *(spec §13.14)*: `og-shot.spec.ts` runs
`deploy/workspace/og-shot.mjs`, which starts its own halugraph — not through `launchServer`. The spec spawns the
script with `spawnNodeWatched` and records it with `recordProcess`, and passes
`NODE_OPTIONS=--import=<file URL of e2e/parent-watch.mjs>`: og-shot hands `NODE_OPTIONS` on to its server, whose
stdin is a pipe og-shot never writes, so the server stops by itself when og-shot dies, even by SIGKILL (the preload
watches the main thread only, as everywhere). `HALUGRAPH_FROM_SOURCE=1` makes `bin/halugraph.js` run the sources, so
a stale `dist/` never decides a run. Afterwards the spec requires `ESRCH` for the server's and the browser's pids
(from the facts) and the script's temp world gone.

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

## The cloud fixture (`cloud.ts`) *(M7, spec §13.11; Linux only)*

`e2e/cloud/*.spec.ts` run cloud mode for real: the fake GitHub and a gateway with the `process` backend
(`src/cloud/testing/harness.ts` `startCloudHarness`) in their own process, on `http://hlg.localhost:<port>/`,
previews on `http://<id>.hlgpv.localhost:<port>/` (another site, like production) — or, with `cloudOptions: {
previewSameSite: true }`, on `http://<id>.hlg.localhost:<port>/` (the same site, like ornio). Previews open only for
their signed-in owner (spec §13.7 Preview access): the browser walks the hand-off by itself, so a spec opens a preview
like a user does. Workspaces are the gateway's
children (supervisor → project servers → terminals); nothing is mocked. The project UI is the run's build
(`HALUGRAPH_E2E_UI_DIR`); the dashboard is built once per run (vite.dashboard.config.ts) into the run's folder next to
the leftover ledger — or `HALUGRAPH_E2E_DASHBOARD_DIR` names a build to reuse. `cloud.ts` imports no Playwright (the
same file is the gateway process's entry: `node --import parent-watch --import tsx e2e/cloud.ts serve <spec.json>`),
so a spec wires it in itself:

```ts
import { test as base, expect, type BrowserContext } from '@playwright/test';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, type CloudFixtures } from '../cloud';

const test = base.extend<CloudFixtures<BrowserContext>>(cloudFixtures);   // <BrowserContext>: the type of newContext()
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });   // *.localhost → 127.0.0.1
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');
test.use({ cloudOptions: { config: { idle: { stopAfterMin: 0.25, unattendedMaxH: 8 } }, idleIntervalMs: 1000 } });   // optional

test('…', async ({ page, newContext, cloud }) => {
  const alice = await cloud.api('alice');                 // node-side session: setup, not under test
  await alice.createProject('my-synth', { name: 'My synth' });
  await cloud.signIn(page, 'alice', { returnPath: '/alice/my-synth/' });   // the real sign-in in the browser
  const bobsBrowser = await newContext();                 // another person's browser (closed before the gateway)
});
```

Fixtures (`cloudFixtures`): `cloud` (the test's own cloud, closed after its browser contexts; its output is attached
to a failed test as *gateway output*), the options `cloudOptions`, `tutorialInvitation` and `startView`, `newContext(options?)`
(another browser context with the same init scripts as `context`, closed before the gateway stops — never
`browser.newContext()` in a cloud spec), and `context` (closed before the gateway stops).

`cloudOptions` (`startCloud(opts)`): `auth` (`github`, the default, or `password` — below), `previewSameSite` (previews
on the public host's site, `hlg.localhost`, like ornio; `startCloud` checks the gateway's `preview_domain` says so),
`users` (default alice 1001
admin, bob 1002; `{ id, login, name?, admin?, invited?, password? }` — `invited: false` is a GitHub account the ACL
does not list), `aclYaml`, `installations` (the fake
GitHub App's; each repository is a bare repository on its smart HTTP), `config` (cloud.yaml overrides), `idleIntervalMs`
(how often the gateway's idle / usage loop runs, production 60 s: with a short `config.idle.stopAfterMin` a silent
workspace stops in seconds), `templates` (*(spec §13.8 New project from a template)* `HarnessTemplate[]` of
`src/cloud/testing/harness.ts`: the harness seeds each as a bare repository — `content` a halugraph project, plain
files, or `missing` — serves them over anonymous, read-only smart HTTP on 127.0.0.1 and lists them, in order, in
cloud.yaml `project_templates`; the server stops and the repositories go with the harness's temporary folder when the
cloud closes), `fakeAgents`, `uiDir`, `dashboardDir`.

**Password sign-in** *(spec §13.3 "Password sign-in", the demo setup without GitHub)*: `test.use({ cloudOptions: {
auth: 'password' } })` starts no fake GitHub at all (`cloud.githubUrl` is `''`); the ACL is a password file
(`cloudAclYaml(users, 'password')`: each invited user's `password` — default `demoPassword(login)`, `<login>-demo`, as
`halugraph-cloud dev --auth password`; `null` an entry without a hash — hashed at `CLOUD_PASSWORD_N`, 2^14, the cheapest
cost the ACL accepts). `cloud.signIn(page, login, { password? })` goes the screen's way (`/_/auth/login` → `/_/signin` →
*Login*, *Password*, *Sign in*), `cloud.api(login, password?)` posts `/_/auth/password` from its own client address
(198.18.x.y, so setup never counts against the browser's per-address sign-in limit), and `cloud.passwordSignIn(login,
password, { return? })` is one raw attempt as the screen sends it. A password user's id is 2^50 + n:
`(await (await cloud.api('alice')).me()).user.id` for `projectDir`. Push then runs in the workspace (spec §13.8): any bare
repository in `cloud.world` is a remote its own git reaches.

**Published sites** *(spec §13.13)*: the harness turns publishing on, on `PUBLISH_DOMAIN` (`hlgpub.localhost`) with
`publishing.access: everyone`; `cloudOptions: { config: { publish: null } }` turns it off, and a whole `PublishConfig` of
the test's replaces it (`access: 'acl'`, small limits). `startCloud` refuses to start when the gateway's publish domain
is not the one asked for. A browser opens `cloud.siteOrigin(login)` like any visitor (no cookie, another site); node
side, `cloud.request({ host: cloud.siteHost(login), path })`. A build to publish without an agent is a succeeded record
written into the home before the project server starts (`agents/compiles/<id>/compile.json` with `state: succeeded`,
and `agents/compiles/build/<id>/index.html`): the Publish dialog lists it, the supervisor archives it
(`cloud/preview-steps.ts` `seedBuild`, with any other files of the build, e.g. a link-preview picture; `shareHtml` writes
the share tags the App node writes, `solidPng` a picture that decodes; `publishVia` publishes through the API).
*(featured, spec §13.16)* The publish domain itself is the apex: `cloud.apexOrigin()` = `http://hlgpub.localhost:<port>`
(`<A>`), the Featured page while works are pinned, else a 302 to `cloud.url`; `cloud.apexHost()` for node-side requests.

**halugraph AI** *(spec §13.17)*: `cloudOptions: { ai: true | Partial<AiConfig> }` turns it on: `startCloudHarness({ ai })`
runs the broker in process against the fake Gemini — never a real call or key. `aiModels: true` (alone or with `ai`) offers two models,
Gemini Helium (the default) and Gemini 4 Carbon (`harnessAiModels`), and the fake is then strict. The gateway process opens a control port
to that fake (127.0.0.1, a random token in `x-hlg-e2e-control`), and `cloud.ai` drives it: `script(reply)`,
`scriptCount(reply)`, `requests()` (method, path, query, lower-case headers, parsed body, status), `queued()`,
`geminiUrl`, `defaultText`. `startCloud` fails at once when `ai` was asked for and the harness has no fake. A user spec's
`aiDailyUsd` becomes the ACL's `ai_daily_usd`. `cloud.fakeAgentAi()` lists the fake `opencode`'s halugraph AI steps;
`cloud.fakeAgentLaunches()` lists only the launches. The UI's halugraph AI `/me` poll (60 s) is shortened with
`window.__halugraph.cloudMe.setState({ aiPollMs })`.

**Workspaces never see the machine's real `claude` / `codex` / `opencode`.** The fake CLIs of [`fake-agents/`](fake-agents/README.md)
are always installed (`fakeAgents`, default `{}`: all three, default versions; `{ claude: false }` leaves Claude Code
missing even when one is installed for real, `{ codex: '0.1.2504251709' }` is the obsolete Codex): their folder
(`cloud.fakeAgentsDir`, in the world; `installFakeAgents` of `project.ts`, the same fakes as `hlg`'s) goes first on
the gateway's PATH, which the process backend passes to every workspace, and into `HALUGRAPH_AGENT_PATH` — the PATH the
project servers use only to *find* agent CLIs. The process backend passes that and the fakes' `HLG_FAKE_*` variables
(node, versions, launch log) on to workspaces, never to jobs (`src/cloud/wsd/local.ts` `WORKSPACE_ENV_PASSTHROUGH`).
*(OpenCode)* The gateway runs with the OpenCode guards (`withOpencodeGuards`, as `worldEnv` above), which the process
backend passes on to workspaces too: a real `opencode` without a sign-in would talk to OpenCode Zen. *(plugins)* And with
the Claude Code guards (`withClaudeGuards`; `gatewayEnv` in `cloud.ts` builds the gateway's environment).
`cloud-project.spec.ts` › *with no fake CLI* proves all three are missing on a machine that has real ones.

**No tutorial invitation by default.** Every context of the test (`context`, `newContext()`) runs the init script
`dismissCloudTutorialInvitation`: on a project page of the gateway's origin it marks the first-visit invitation
dismissed for **that page's user** — the tutorial's progress is per user in the cloud (`halugraph.tutorial.v1@<userId>`,
spec §13.6 item 2), and the user is the first part of the page's storage scope (the gateway-injected
`halugraph-storage-scope` meta, read once the document is parsed, before the UI's scripts run). It never overwrites a
stored value, and it touches no other page (landing page, dashboard, *Starting…*: their storage stays as the test
left it — `cloud-session.spec.ts` checks that Sign out leaves it empty) and no other origin. Specs do not set the key
themselves. A test about the invitation opts out: `test.use({ tutorialInvitation: true })`.

| member | what |
|---|---|
| `url`, `origin`, `host`, `port` | `http://hlg.localhost:<port>/` (the gateway listens on 127.0.0.1) |
| `auth` | `github` or `password` (`cloudOptions.auth`) |
| `signIn(page, login, { returnPath?, password? })` | `/_/auth/login?return=<path>` → the fake GitHub's consent page → *Authorize as &lt;login&gt;* → `returnPath` (default `/<login>/`); with `auth: 'password'` → the sign-in screen `/_/signin` → *Login*, *Password* (default the user's), *Sign in* → `returnPath`; throws at once (*already signed in … sign out first*) where the gateway sends a signed-in browser straight to the account (spec §13.3: with `auth: 'password'` always, with GitHub for `returnPath` `/`) — sign out first |
| `completeSignIn(page, login, { password? })` | finish a sign-in a navigation sent `page` to (a project or a preview opened signed out): the consent page's *Authorize as &lt;login&gt;*, or the sign-in screen; resolves once the page left it (the next committed URL — a preview's build is on another origin) |
| `api(login, password?)` | a node-side session through the real login (`?login=`, or `POST /_/auth/password`): `get` / `post` / `put` / `del` with the exact Origin and same-origin Fetch Metadata, `me()`, `createProject(slug, { name?, description?, fromRepoId?, template? })` (`fromRepoId`: an import; `template`: a configured template's id), `openProject(slug)` (until the UI page, not *Starting…*), `finished(operationPath)`, `cookie` |
| `templateGitUrl` | the templates' git server (`<url>/templates/<id>.git`, anonymous, read-only; `http://127.0.0.1:<port>`), null without `cloudOptions.templates` |
| `passwordSignIn(login, password, { return? })` | *(auth: password)* one `POST /_/auth/password` as the sign-in screen sends it → the raw answer (200 `{redirect}` + the cookie, 401 `cloud-password-wrong`, 429, 503) |
| `request({ path, host?, cookie?, headers?, method?, body? })` | one raw request to the gateway (`host: cloud.previewHost(id)` for previews) |
| `previewHost(id)`, `previewOrigin(id)`, `previewDomain`, `previewSameSite` | a project's preview origin: `<id>.hlgpv.localhost:<port>`, or `<id>.hlg.localhost:<port>` with `previewSameSite` |
| `siteOrigin(login)`, `siteHost(login)`, `publishDomain` | *(spec §13.13)* a user's published sites: `http://<login>.hlgpub.localhost:<port>` (`PUBLISH_DOMAIN`, a site of its own; the preview port rule), its host for `cloud.request({ host })`, and the gateway's own publish domain (null while `cloudOptions.config.publish` is `null`: then both throw) |
| `apexOrigin()`, `apexHost()` | *(featured, spec §13.16)* the publish domain itself, `http://hlgpub.localhost:<port>` (`<A>`): the Featured page while works are pinned, else a 302 to `cloud.url`; both throw while publishing is off |
| `writeAcl(yaml)`, `aclYaml(users?)` | replace the ACL atomically (the gateway notices within 10 s; a login re-reads it at once); `aclYaml` writes this cloud's kind (a password file with `auth: 'password'`) |
| `seedRepo(fullName, files, branch?)` | commit `files` into the fake GitHub's bare repository → the sha: on a branch that exists, **on top of its tip** (a clone of that branch: "A commit from GitHub", a fast-forward — someone else pushed; never forced), else a first commit (`seed`); the repository is created when missing |
| `gitRoot`, `git(cwd, args)` | the fake GitHub's bare repositories (`<gitRoot>/<owner>/<repo>.git`); git with a clean configuration and an identity |
| `homeOf(id)`, `projectDir(id, slug)`, `dataDir`, `aclPath`, `world` | where things are on disk (`plain-dir` homes under the world's data folder) |
| `fakeAgentsDir`, `fakeAgentLaunches()` | the fake CLIs' folder and their launches (`{ agent, args, cwd }`, oldest first; `--version` calls are not launches) |
| `output()` | everything the gateway process printed (its log) |
| `close()` | stop the gateway (the harness stops every workspace) and remove the world; the fixture does it after the test's browser contexts closed |

`recordWebSocketCloses` is a browser init script (`context.addInitScript(recordWebSocketCloses)` before the page
loads): it records the close code of every WebSocket the page opens in `window.__hlgWsCloses` (`WebSocketClose[]`) —
the gateway's 4401 / 4403 / 4503, which neither Playwright's `websocket` events nor CDP report.

`recordRequests(context)` records every request of a context from then on — each redirect hop of a navigation is one
(`{ method, url, navigation, frame: 'main' | 'sub' | null, page, resourceType }`) — from Playwright's events, so a spec
can prove what did *not* happen (no navigation reached the sign-in, no `POST /_/api/preview-handoff`) and which way a
preview's hand-off went (`cloud-preview.spec.ts`). `recordCspViolations(context)` (before the first page loads)
collects the `securitypolicyviolation` events of every page and frame and the console's CSP errors; the specs that
use it fail on any. Both are structural (no Playwright import).

**Previews in a test.** A browser signed in as the owner opens `previewBaseUrl` like a user: a navigation without the
preview cookie goes start → `/_/preview-handoff` → `/_/preview-auth` → the build, by itself (spec §13.7). Node-side,
`cloud.request({ host: cloud.previewHost(id), … })` without the cookie gets the 302 / 401 of every unknown visitor;
take the cookie from the browser (`context.cookies(previewOrigin)`, `hlg_preview`) when a raw request must pass. A
successful hand-off leaves a done marker for 30 s (the loop guard): a test that ends the session sooner and expects
the sign-in drops it first (`context.clearCookies({ name: 'hlg_preview_state' })`), as the browser does after 30 s.
`page.route` cannot stand in for a browser that withholds a cookie on a redirect hop — Playwright does not route the
hops of a redirect chain; `cloud-preview-completion.spec.ts` uses a Chromium feature flag instead.

Nothing leaks, as for `hlg`: the gateway goes through `launchServer` (stdin pipe + `parent-watch.mjs`, recorded in
the leftover ledger with the test's title, `removeOnOrphan` = the world `hlg-e2e-cloud-*`); the world holds the data
folder, so every supervisor, project server and terminal (HOME = `<world>/data/homes/<id>`) belongs to it for the
leftover guard; supervisors run with `--exit-with-stdin`, so they end with the gateway even when it is killed.
Checked by killing the runner with SIGKILL while a workspace ran: gateway, supervisor and project server gone and
the world removed within the parent-watch grace.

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
| `fixtures.ts` | `test` with the `hlg` fixture and the `tutorialInvitation`, `startView`, `phoneLayout`, `fakeAgents` and `serverArgs` options, `expect`, `startProject()`, *(OpenCode)* `opencodeAuthPath()` (Playwright wiring only) |
| `project.ts` | the harness: `startProject` (*(M6)* + `hlg.restart()`; *(plugins)* `baseEnv`), `worldEnv` (the guards: OpenCode, *(plugins)* Claude Code), `launchServer`, `runClient`, `makeApi`, `dismissTutorialInvitation`, `rememberFullEditor`, `uiLoadProblem`, `BROWSER_ARGS`, the leftover guard (`readLedger`, `recordProcess`, `findLeftovers`, `assertNoLeftovers`), *(M6)* the global setup's folders (`prepareRun`) (plain Node, unit-tested in `src/server/e2e-project.test.ts`) |
| `parent-watch.mjs` | preload of every server `launchServer` starts: it stops (and removes `removeOnOrphan`) when the launching process dies, even by SIGKILL. *(M5)* Only the **main thread** watches (`isMainThread`): worker threads inherit `--import`, and node-pty reads ConPTY output in a worker on Windows — a watching worker exited and left every Windows terminal blank |
| `fake-agents/` | *(M5)* fake `claude` / `codex` / *(OpenCode)* `opencode` CLIs (`fake-agent.mjs` + sh and `.cmd` wrappers) for the `fakeAgents` option — see [`fake-agents/README.md`](fake-agents/README.md); tested by `client/tests/fake-agents.test.ts`. *(M6)* `mcp-agent.mjs` + `mcp-agent-driver.ts` (`startMcpAgent`; *(OpenCode)* `client: 'opencode'` connects as OpenCode does): a scripted agent that talks MCP through the project's relay with the official MCP client; tested by `mcp-fake-agent.spec.ts` |
| `transient.ts` | *(M6)* `recordTexts(page, selector)`: every text an element shows from now on, recorded in the page — for messages that stand only a moment (a tutorial step's done text: 0.9 s), which polling can miss under load (Writing tests); *(M7)* `recordAttributes(page, selector, attribute)`: every value an attribute takes (the Preview frame's `src` during a hand-off's completion) |
| `claude-plugins-tui.driver.ts` | *(plugins)* `runClaudeTui(job)`: one Claude Code session in a halugraph terminal for `claude-plugins-tui.spec.ts` (see there), in-process or as a script inside a network namespace (`node --import tsx claude-plugins-tui.driver.ts <job.json>`, the result in `job.out`); `approveFakeKey(home)`, `firstMainRequest`, `FAKE_ANSWER` |
| `cloud.ts` | *(M7)* the cloud harness (above): `startCloud` (also `auth: 'password'`: `cloudAclYaml(users, 'password')`, `demoPassword`, `passwordSignIn`; `previewSameSite`), `cloudFixtures` / `CloudFixtures` (`cloud`, `cloudOptions`, `tutorialInvitation`, `startView`, `newContext`), `CLOUD_BROWSER_ARGS`, `dashboardBuild`, `completeSignIn`, the recorders `recordRequests` and `recordCspViolations`, the init scripts `dismissCloudTutorialInvitation` and `recordWebSocketCloses`, the fake agent CLIs for workspaces (always, `installFakeAgents`: first on PATH and `HALUGRAPH_AGENT_PATH`), the template repositories (`templates`: served by the harness, `templateGitUrl`; stopped and removed with it), *(spec §13.13)* `PUBLISH_DOMAIN`, `siteOrigin` / `siteHost` / `publishDomain`, *(featured)* `apexOrigin` / `apexHost`, and the gateway process's entry (`serve`), *(plugins)* `gatewayEnv` (the gateway's environment: the guards); no Playwright import |
| `featuredDemo.ts` | *(featured, spec §13.16)* the Featured page without a gateway: `startFeaturedDemo()` — an in-process server for `featuredPage()` under its real headers on `http://hlgpub.localhost:<port>/` (`demoPath(query)`: how many works, the kinds of the hero and the other places, text cards, broken pictures, pictures refused once with a 429), generated posters (`demoPng`), demo works on `<login>.hlgpub.localhost` that swallow wheel and touch, focus themselves, navigate away, hold their load or are gone, `runs()` counting loads; the fixtures `FIXTURE_WORKS`, `fixtureItem`, `fixtureView` (also the unit tests' and `scripts/screenshots-featured.mjs`'s) |
| `harness.spec.ts` | the fixture in a real browser: no invitation by default, the key only on the UI origin, stored progress kept across reloads and pages, `tutorialInvitation: true` shows it; media starts at once with a sound server that never answers (the fake sound output of `BROWSER_ARGS`; Linux) |

Server, agent loop and security:

| file | what |
|---|---|
| `smoke.spec.ts` | UI loads (project name, menu bar, status bar); python `notify` → toast; API + preview placeholder |
| `compile-loop.spec.ts` | spec §9 in the browser: Compile button → fake agent (`wait` → `compile start` / `progress` → writes the build → `compile done`) → button label, status bar, success toast → `/preview/latest/` and `/preview/<id>` (redirect) serve the build; *(M6)* a late answer to Compile (the real answer held until the agent's `compile start` showed) never takes the button back to *Queued…*; a cancel reaches the waiting agent; the next compile is seeded (spec §5.6: its `app/` holds the previous app incl. `node_modules`, without `dist/`, before the agent gets the event, which says `seededFrom`) |
| `mcp-compile-loop.spec.ts` | *(M6)* the compile loop over **MCP** (spec §6.5): the fake MCP agent (`fake-agents/mcp-agent.mjs`, the official MCP client) starts the project's relay → Agent panel / Welcome / status bar say *connected via MCP* → F5 → `wait_for_event` gets the compile → `compile_start` / `compile_progress` (status bar) → `get_attachment` returns the uploaded reference picture as MCP image content → `ask_user` answered in the UI returns to the agent → `report_error` in Problems → build → `compile_done` → toast, Preview shows the build with the answer; closing the agent's stdin drops the presence at once. A server restart mid-session (stop + start on the same project and port): the blocked wait ends with `shutdown`, the relay reconnects (`tools/list_changed`), the UI shows it via MCP again and a message typed in the Agent panel reaches it. An agent on the python client shows *via the command-line client*. *(OpenCode)* The loop once more as OpenCode connects (`startMcpAgent({ client: 'opencode' })` + `--no-hello-name`): the prompts read with `$1` first (halugraph's placeholder texts, `$1` once, never in JSON), *Agent is ready*, connected via MCP, stored as `OpenCode` from its clientInfo, F5 → the build in the Preview, a late cancel after every call, two messages each delivered exactly once |
| `agent-requested-compile.spec.ts` | *(agent compiles)* compiles the agent requests (spec §5.6 “Compiles the agent requests”, §6.1, §6.2, §7.5, §7.6; the python client as the agent): a typed “…and compile” → `wait` gets the message (its text offers `compile request`) → the YAML edit, `validate`, `compile request --reason` (answered at once: `requestedBy`, the reason, the message line, `commit` = HEAD) → one info toast in the clean window (reason, `For: “…”`, **Cancel compile**), the exact server line, the **Agent** chip (row, card, tooltip) → the agent's next `wait` gets that compile → built, the Preview shows it, the editor the edit (clean), nothing committed; **Cancel compile** in the toast withdraws the event (the agent gets `cancel`); unsaved edits → a lasting warning naming them (still up past 6 s on the page's clock) → **Save and compile again** (a commit, the agent's compile cancelled, an artist compile without the chip); refusals (409 no message / working on a compile / after `hello` naming the queued compile; 400 no App node, not counted; Problems › Ask agent to fix and the Inspector's empty review: 409, and the message text says so; the 5th request: 429 — one toast at a time, one compile event); replacing (two messages → one build, `replaced by compile <id>`; F5 while the agent edits → `… (the agent's, with its changes)`); an `answer` to a question of the message reopens it, one asked outside does not; an older client (`CLIENT_VERSION` 0.1.0) gets the F5 text; two windows (info toast / warning, relabelled when built; a reload while queued shows no request toast for the compile's later updates); a window disconnected while the agent requested: with unsaved edits the warning after the reconnect (resync), a clean one nothing. Toasts are recorded in the page (`recordTexts`, and a local `recordToastsWith`: most at once, distinct toast elements); “nothing shown” is checked behind a barrier (a later `notify` on the same WebSocket) |
| `mcp-requested-compile.spec.ts` | *(agent compiles)* the same over **MCP** (spec §6.2, §6.5): the fake MCP agent with `compileOnMessage` (`--compile-on-message`): a typed message (its MCP text offers `compile_request`, never the client) → the YAML edit, `validate`, `compile_request {reason}` → the info toast, the **Agent** chip → its next `wait_for_event` gets that compile → built, nothing committed; a project whose AGENTS.md predates compile requests: the tool is still offered, with the one factual sentence; Problems › Ask agent to fix: `compile_request` is an `isError` result (409, the generated-message sentence), nothing compiles |
| `mcp-fake-agent.spec.ts` | *(M6)* the fake MCP agent itself against a stub MCP server (no server, no browser): the call sequence of a compile (each reference picture once, ask / report / build / done), escaped answers, cancelled / pending answers, messages, resuming after `shutdown` or a relay -32000 once `tools/list_changed` arrives, other errors fatal, a relay that dies, no relay (exit 1), stopping on stdin end (cancels the blocked wait, ends the relay) and SIGTERM (POSIX), usage errors (exit 2); *(OpenCode)* `--late-cancel` (a `notifications/cancelled` ~300 ms after every finished call, never for one still running), `--placeholder-prompts` (`prompts/list` + `prompts/get` with `$1` before `hello` and between two waits), `--no-hello-name`, and the driver's `client: 'opencode'` (clientInfo `opencode`, the relay environment from the project's `opencode.json`; refused without one) |
| `server-preview.spec.ts` | security of the preview origin: it differs from the UI origin; an iframe in the UI page loads the build (relative module script included); from a preview page, `fetch` / CORS POST (stopped at its preflight) / no-cors POST / no-cors GET / `<img>` / WebSocket to the API are refused by the server (403, statuses read over CDP) and change nothing; a preview page cannot frame the UI (clickjacking); old UI-origin links redirect; the preview origin has no API, only builds, an index and 404 pages that link back (to the UI too) |
| `desktop-start.spec.ts` | *(installers, spec §14.6; POSIX — Windows: the vitest suite)* the start page in a real browser: the fake `BROWSER` (a script recording each URL) gets the one-time token URL, the page lands on `/start/`; the cookie is HttpOnly / SameSite=Strict and another browser profile gets 404 for the token and every route; New folder `my synth ✨` → the project opens (the browser was opened only once, the start listener is gone); a non-empty folder → the question (*Choose another folder*, then *Make it a project*) → it opens, its files kept; the home folder, Documents and the name `con` refused, nothing created; a project already running → its URL, exit 3; dark / light at 1280 and 375 px (no sideways scroll; screenshots attached and in the output folder). Two ways in: `halugraph --desktop` with `HALUGRAPH_DIALOGS=none` and a harness script that calls `startStartPage` with the real `startServer` and opener |
| `install-sh.spec.ts` | *(installers, spec §14.10; Linux: the gateway is)* the one-liner end to end: a server bundle built into a temp folder (`scripts/build.mjs --server-only --no-cloud --outdir`, the run's UI), two full package sets from `scripts/package.mjs` (`--release-name <R1> --seq 1000` / `<R2> --seq 2000`, a test key made by the test; zig and makensis needed — the gateway serves only complete sets, so the file skips naming a missing tool), each served by its own gateway (`startCloud({ downloadsDir, downloadKeys })`); `curl -fsSL <gateway>/install.sh \| sh` in a temp `HOME` → `current`, `install.json` (`source` = the gateway), `~/.local/bin/halugraph`; the installed copy starts a project (`GET /api/project` names the installed release) and `halugraph stop <project>` stops it; `halugraph update` against the second gateway (the test channel) → `<R2>`; the first set served again keeps `<R2>` (replay); `halugraph uninstall --yes` → `HOME` exactly as before. The same install / uninstall under busybox sh. The servers and the updater are recorded in the leftover ledger (`recordProcess`; the updater's pid from `update.lock`) |

Editors (spec §7.3, §7.4):

| file | what |
|---|---|
| `graph-editor.spec.ts` | graph canvas with a real mouse: open, quick-add (double-click, wire dropped on empty canvas from an output or an input), Library drop, wiring both ways, re-assigning / deleting wires, context menu, Delete, undo / redo (a drag, a paused drag, a comment resize = one step each), inline action edit, Ctrl+S → commit |
| `graph-keyboard.spec.ts` | copy / paste (system clipboard YAML, pasted YAML from outside), cut / duplicate / select all, arrow nudges (one undo step per burst), Space quick-add, F fit, Ctrl+G extract to subgraph, Source view (apply, broken YAML refused), `revealNode`, rename undo keeps the selection |
| `phone.spec.ts` | *(mobile first, spec §7.1 The phone form)* the editor on a touch screen of 390×844, 360×640 and 844×390: `scripts/phone-audit.mjs` and no page scroll on every screen, no pinch or double-tap zoom but the graph's own, Allow zoom, Back, notifications and questions beside the graph, the message box above a simulated keyboard, Phone layout Never and back, the guide through the screens; Back with links followed inside the app; the keyboard after a turn, over a sheet and the command palette; the invitation; a narrow window on a computer keeps the text; a desktop has nothing of it until Always |
| `finger.ts` | *(mobile first)* `Finger`: real touch input over CDP (`drag`, `pinch`, `hold`) |
| `atto-view.spec.ts` | *(atto view)* the drawing of an atto program: read with the keyboard alone, opened by mouse and by zooming, wires that end at the word that reads, one colour for a name in the drawing and the text (dark, light), at most 150 boxes in the page for 300 functions, an error in sight with its causes and not under the details, a function found with Ctrl+P, and a phone with real fingers |
| `graph-touch.spec.ts` | the graph with real fingers (CDP touch events): pan from a node and a wire, pinch, tap to select, drag of the selected node, wiring by two taps and by a drag, long press (its `contextmenu` is sent by the test: headless Chromium has none), Add in a sheet, Back closes a sheet |
| `graph-rewire.spec.ts` | bulk rewire (right-drag / Shift+left-drag from a port), port menu, pan with middle / right drag (also starting on a node or wire), menu moves on a second right-click, wheel zoom, box select |
| `graph-ports.spec.ts` | custom ports (spec §7.3): `+` click / Enter / Esc / double-click, drops on `+` of a new wire (both directions), wire ends (source and target), Shift and right-drag bulk rewires and a self-loop — one undo step each; right-click and drag on `+` (no port, no wire); the subgraph mirror with F2 rename and undo in both graphs; save to YAML; Add to node type defaults; the node menu from the keyboard; the port editor above neighbouring nodes; the agent's resolved graph (`custom: true`) |
| `inspector.spec.ts` | edit action, id, label and ports → YAML + commit; subgraph “New graph…”; graph description and main graph; multiple selection delete; keyboard loop with the real canvas (Enter, Esc, F2, Delete + Ctrl+Z); “Ask the agent about this node”; one-click fixes (taken id, dangling link) |
| `maps.spec.ts` | a map (spec §3.2): an idea with its status, quick-add of an idea, status and links through a save, opening what an idea became, compiling it refused and no map in the snapshot of another graph |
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
| `atto.spec.ts` | *(atto view, spec §15)* atto programs that another program writes, changes, renames and deletes (native events and polling), files that cannot be read, a check that takes too long, the types of one use, tabs of functions, an example, the phone form |
| `external-changes.spec.ts` | files changed on disk by the agent, an editor or git reach the open UI (spec §5.5, §7.2), each test with native events (`--no-poll`) and polling (`--poll`, `serverArgs`): an open graph's canvas follows an in-place write, a temp file renamed over it (as Claude Code saves), delete + create and `git checkout` — viewport and selection kept, one undo step each (`Ctrl+Z`); a subfolder graph and a node type with its editor open; a graph deleted and written again seconds later keeps its tab (*Graph not found* meanwhile); an outside revert to the version the UI just saved (`Ctrl+S` A, agent B, `git checkout` A) is reloaded; a message with unsaved edits (a real drag) saves them first, so the agent's edit reloads (no conflict); an agent's change is merged into edits made while it works (one undo step, a save writes both), and into text typed in the Source view; the same thing changed on both sides gets the conflict banner (*Keep mine* keeps the edits, *Reload* takes the agent's); with the `files` messages held back, a save merges (409 `stale` first) or writes nothing until the user chose |
| `local-push.spec.ts` | *(M7)* Push in local mode against a bare repository in the test's world (space + unicode in its path): no remote → *Where should Push send this project?* → pushed (a new branch on the remote, upstream set) → Push again → *Already up to date* → a save from elsewhere → `↑1` (`status-git`) and History's PUSHED mark (`history-pushed`) on the pushed commit → the `↑1` item pushes; the remote moved ahead → *Push rejected* (never forced) → **Pull and merge** (a merge commit, `↑2`) → its **Push** sends the merge; a rejected push → **Push as a new branch** → `halugraph/<yyyymmdd-hhmm>` on the remote, its `main` and the project's branch and upstream untouched. Result toasts are recorded in the page (`recordTexts`: they stand 6 s) |
| `problems.spec.ts` | agent errors grouped by graph, click reveals the node, unknown ports by name, dismiss / clear, “Ask agent to fix” → message event, keyboard (arrows, Enter, Tab, Delete), severity and source filters |
| `agent.spec.ts` | Agent panel: message → the waiting agent, Shift+Enter and quick prompts, draft kept over a reload, presence / statuses / notifications, client commands before hello (ping, graphs, log) show no agent while hello → working and wait → ready (Welcome card and panel), a question postponed with Later answered from the panel |
| `agent-compile-updates.spec.ts` | compile updates in the Agent panel's timeline (spec §6.4, §7.5; the python client as the agent): the agent's `log` lines during a compile grouped into one compile card — queued before an agent connects, live while it runs (the newest update marked, a line before `compile start` included, the artist's message above it), a reload meanwhile speaks only the next update; when it ends the card collapses to its outcome in the same place (*Show details*: every line), kept across a reload; failed: the outcome, the last update and its problems; what the agent writes after the end (or its next `wait`) is an ordinary line below the card |
| `background-tasks.spec.ts` | *(background tasks)* the lead hands work to a background worker (spec §6.6, §7.5; the python client as both): a compile with `task start --compile` → the **Background** chip and the worker's `task update` lines on its card while the lead waits, a message answered meanwhile, a second F5 held until `compile done` → the `task` event, then that compile; a task without a compile → its card, `status-tasks`, the presence line, a question (`--state blocked`) wakes the lead, **Cancel** (asks first) → the `task` event and 409 for the worker, kept across a reload |
| `stored-conversation.spec.ts` | *(tracked prompts)* the stored conversation (spec §6.7, §7.5; the python client as the agent): talk, save, restart, reload → the old items are back and in the next hello, a delete by keyboard warns about earlier commits; a message and an answer left out, and the notification about them, are in no file and no commit; an unset project stores nothing until **Store from now on**, then stop, restart, delete all; Push asks once per destination, and again in other words when only earlier commits hold the conversation; **What is stored?** opens the docs at that part |
| `assistants.spec.ts` | *(assistants, spec §13.19)* a message and an answer with the gateway's header show "via Claude", also after a reload and a restart; a question that begins with `[in the window]` refuses that header and is answered in the chat |
| `compiles.spec.ts` | Compiles panel: a finished compile and its Preview action, the build the Preview follows, Cancel (asks first) → cancel event, a problem's compile chip opens that compile (even when filtered out), filters and the folder path, success toasts never cover the row actions (1600×1000 and 1280×760); Delete compile (row and folders gone, the latest build refused) and Delete old compiles… (lists what goes, deletes exactly that; the rendered label) |
| `preview.spec.ts` | Preview panel: empty state → first build → auto-reload on the next, pinning an older build, device presets without a reload, the testing URL (copy / open) on the preview origin |
| `bottom-panel.spec.ts` | the bottom panel: a fresh layout gives a real terminal 15–18 rows at 1280×800 and 1600×1000; View → Auto-collapse bottom panel is off by default; on, a click in the graph collapses it to its tabs (`data-bottom-panel`, `aria-expanded`), a tab click, Ctrl+` or Ctrl+Shift+M expand it to the old height, `stty size` is unchanged, the setting survives a reload (starts collapsed); Shift+Tab into the collapsed panel expands it and Tab on out of it collapses it again; the terminal's size never changes while collapsed or when a page starts collapsed (resize frames recorded in the page); a native drag never collapses it midway; the pin at the far right of the strip (`aria-pressed`, the tooltip) toggles the same setting as the View menu, keeps a focused terminal focused, and pins a collapsed panel open |
| `chat-first.spec.ts` | *(chat first)* the first visit (spec §7.8): the guide from the first message (with `view: "chat"` to the agent) over a question and a build to the graph, Compile and the full editor with its offer of the tour; the fake Claude Code started in the card; reloads, Skip; Help → Tutorial after a restart and at 390 px; who does not get it |
| `chat.spec.ts` | *(chat first)* the plain chat of the simple view (spec §7.5, §7.6, §11.1): the box in the middle, then at the bottom; a question answered in the conversation while the user types; toasts keep off the message box at 390 px; Claude Code (fake) started from the conversation, its terminal goes and still runs |
| `graph-changes.spec.ts` | *(graphs by default)* the agent's graph changes (spec §5.5, §7.3, §7.5): message → `edit` → card → Show → into the subgraph and up → Undo (the file as before) → the line in the next message → back again → Save; work done since an edit stays, or the undo is refused; Follow the agent; the card in the simple view; the first wish of a new project, drawn as the text of the message says (main graph, subgraph, map) |
| `simple-view.spec.ts` | *(chat first)* the simple view (spec §7.1): the first build appears beside the conversation while the user types, the graph joins without restarting the app, the full layout and the view over a reload, a terminal without its tab keeps running, one part at a time at 1024 and 390 px; the first build while the user types in the Inspector at 1024 px, the connection note at seven widths, a terminal and unapplied Source view text over a change of width, the focus after a switch by keyboard, the notification of a conflict without its graph on screen |
| `main-area.spec.ts` | the main area never collapses (spec §7.1, VS Code's editor area): every tab closed or dragged out (into the bottom group, onto the conversation's edge) → the placeholder fills the same group without a tab strip, the side columns and the bottom panel do not move; its commands with their registry keys (Tab + Enter, a click); Open main graph / a graph dragged from the Explorer / a tab dragged back / the Welcome page fill it again (the strip back, the content exactly where it was); a click in it makes it where Quick Open opens next; Shift+press on its strip floats its tabs and keeps it, an empty one never floats (Shift+press / Shift+drag, dockview's own gesture event), a reload restores one placeholder; theme and a small window (nothing overflows) |
| `installable-app.spec.ts`, `installableApp.ts` | the vite-app starter, built (icons by the seeded picture helper): installable as a preview by Chromium's own verdict (`withInstallBrowser`: the full Chromium with its own profile — the headless shell reports no error for any page), with PNG icons and with `icon.svg` alone, and not without a manifest; at a phone's size a real two-finger pinch does not zoom the page, also with `touch-action` alone, while scrolling and an element's own pinch work; it zooms once the viewport tag allows it; nothing is locked on a desktop |
| `preview-toggle.spec.ts` | Preview on / off with a real build: off removes the iframe from the DOM and the app's frame from `page.frames()`; a build while off attaches no frame and shows no badge; off survives a page reload (no frame attached after it); *Turn on* (keyboard) loads the newest build and leaves the focus on the toggle; **Run → Turn preview off / on**; Compiles → Preview on a build turns it on; at 1280×800 a running compile's banner stays inside the panel, below *Turn on* (bounding boxes) |
| `welcome.spec.ts` | Welcome page: quick actions, inline project rename (saved into `.hlg`, focus returns), example cards, New app graph, recent compiles |
| `docs.spec.ts` | Documentation panel: Help → Documentation, links / anchors / back / forward inside the panel, search, the node reference opening node types, keyboard (Ctrl+F, Enter, Alt+←) |
| `shortcuts.spec.ts` | shortcuts dialog (Ctrl+/, Help menu): commands, canvas keys, mouse gestures, search, “Full reference” → docs |
| `tutorial.spec.ts` | the tutorial (opts into the invitation): first-visit invitation and “Not now”, the whole 13-step walk with real Ctrl+S / F5 in a scratch graph (graph edits through the store), resume after reload, Esc and Help → Hands-on tour, “Do it for me” / “Delete it”, card placement on a laptop screen, a user graph named `tutorial` left alone |

Terminal and agent launcher *(M5; real server PTYs — Linux: the user's shell, Windows: Git Bash under ConPTY)*:

| file | what |
|---|---|
| `terminal.spec.ts` | the integrated terminal: Ctrl+` opens one in the project folder and runs commands; resize follows the dock; a reload reattaches (replay, no query answers typed into the shell); exit → Restart; closing a running one asks first; Ctrl+` / Ctrl+Shift+`; F5 / Ctrl+S / Ctrl+P go to the shell; Find; `--no-terminal` (the reason + manual instructions); dark / light themes and ANSI colours; links (project path → its graph, URL → new tab); Ctrl+W protection |
| `terminal-button.spec.ts` | *(terminal button, spec §11.1 Hide)* a real shell hidden and shown: Terminal in the simple view's bar, Hide on the tab strip and in the phone's top bar; the same session and text, no question, where the keyboard goes; nothing overlaps at 390, 640, 768 and 1440 px, with pictures, dark and light |
| `terminal-touch.spec.ts` | *(spec §11.1 By touch)* touch at 390×844: the first start and sign-in of the fake Claude Code, Codex and OpenCode with swipes, the key row, a tapped link and Paste; two fingers, Scroll, Ctrl, hold and Copy, the paste field without the clipboard; with a mouse no key row |
| `terminal-real-use.spec.ts` | the terminal in real use: fast typing (checksum), a 2 MiB paste in ≤ 256 KiB frames (300 KiB on Windows: ConPTY takes pastes at ~7 KB/s), vim and less, mouse reporting, a splitter-drag resize storm (debounced: at most one message per pause of ≥ 100 ms in the page's own refit timeline, plus the last), a reload during heavy output, two browser tabs on one session, Ctrl+C / Ctrl+D / Ctrl+Z (never an editor undo), copy / menu paste, no leaks after 50 terminals (sockets, observers, listeners, heap), a server restart with the page open (the stale token is refreshed; Restart works), screen reader mode |
| `terminal-clipboard.spec.ts` | the terminal and the system clipboard: Ctrl+Shift+C after a drag and after a double-click, the menu's Copy, Ctrl+Shift+V — with the clipboard permissions granted and without them (read back by a real Ctrl+V into a field of the page) —; the legacy copy (`execCommand`) on a page without the async Clipboard API; a small program that takes the mouse like Claude Code's full-screen view (any-event SGR mouse tracking, copy on select through OSC 52): its copy reaches the clipboard, Shift+drag + mouse moves + Ctrl+Shift+C copies and sends no ^C, OSC 52 without the keyboard focus or replayed after a reload does not; a Windows server's Ctrl+C (with / without a selection) and Ctrl+V. Positions come from xterm's cell grid (WebKit draws glyphs a cell off it) |
| `claude-plugins-tui.spec.ts` | *(plugins, opt-in: `HALUGRAPH_TEST_CLAUDE=<path to claude>` + `HALUGRAPH_TEST_CLAUDE_SESSION=1`, else skipped with the reason; `HALUGRAPH_TEST_CLAUDE_ONLINE=1`: the online variant)* the REAL Claude Code typed by hand (`claude "Read AGENTS.md and strictly follow it."`, not through the launcher) into a halugraph terminal of a new, untrusted project — against the fake Messages API only (`templates/claudeFakeApi.ts`; its scripted answer must show on the screen), never a model. The plugin marketplaces are cloned once per run at the catalogue's commits (`templates/claudeTestEnv.ts` `cloneMarketplaces`: the only network step); each test gets a new scratch home with the clones and no plugin installed (`claudeTestHome`, the dummy key approved) and a server whose environment is an allow list (`claudeTestEnv`, `TMPDIR` under the test's folder) under `worldEnv`'s guards. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` in every variant. Linux: the fake API, the server, its PTY and Claude Code run inside an empty network namespace (`bwrap --unshare-net` / `unshare -rn`) through the driver script `claude-plugins-tui.driver.ts` (`node --import tsx`, never `node -e`); the online variant and other OSes run it in the worker (the title says where) — with network: GitHub for the marketplaces, maybe Anthropic's non-model endpoints with the dummy key, never a model. The driver opens the terminal as the UI does (token from the page, `POST /api/terminals`, `/ws/terminal/<id>`), answers the terminal queries as xterm.js does, answers the trust question, reads the first main-loop request, types `/exit`, closes the tab. (1) with halugraph's terminal environment the first request lists `frontend-design:frontend-design`, the twelve `example-skills:…` (the catalogue) and the eight `hlg-` skills (the template's folders); (2) the control, a halugraph started with `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=` (the user's off switch): no plugin skill, the eight `hlg-` skills. Each: the session's processes gone with its tab, nothing of the run left (`/proc` mark), nothing in the real temp folder |
| `opencode-tui.spec.ts` | *(OpenCode, opt-in: `HALUGRAPH_TEST_OPENCODE=<path to opencode>`, else skipped with the reason)* the REAL OpenCode started by the launcher in a terminal tab, against a scripted fake model (`templates/opencodeFakeModel.ts`, injected with `OPENCODE_CONFIG_CONTENT`; the OpenCode guards and an empty world, never a real model): the launch carries `--prompt` (the config names a model), the TUI shows the prompt, the fake model makes it call `halugraph_hello` / `halugraph_wait_for_event` → *Agent is ready*, connected via MCP; screenshots of the window in dark and light (attached, and `opencode-tui-dark.png` / `-light.png` in the test's output folder); a Shift-drag selects text in the TUI and `Ctrl+Shift+C` copies it; closing the tab (*Close terminal?*) leaves no `opencode`, relay, `node` or `npm` process (a mark variable in their environment; Windows: the server's process tree) |
| `launcher.spec.ts` | the agent launcher: `--no-terminal` → only Manual, with the reason; the CLIs the server really found; with fake `claude` / `codex` on the PATH (`fakeAgents`): Start → a terminal tab runs the CLI with the prompt → hello → connected (Agent panel, status bar, the Preview's empty state); a refused launch (the 8-terminal cap) fails at once and says why; *Check again* bypasses the cache; an outdated Codex shows the update command; no CLI → install hints + manual card; *(OpenCode)* four options; the terminal's shell finds the fake `opencode` before any Start; no model set up → plain `opencode` (launch log `[]`), the model note and the no-model hint, the card's *type the prompt* with the prompt, typed into the agent's tab → connected; an `auth.json` in the world → the status bar starts `opencode --prompt "…"` (two arguments; a bare prompt would be refused); `0.0.55` → *Needs an update*, never started; a project without `opencode.json` → the hint names `halugraph init .` |

Cloud mode *(M7, spec §13.11; `e2e/cloud/`, the `cloud` fixture of `cloud.ts`; Linux only — they skip on Windows with
the reason, `cloudPlatformProblem` is the counterpart tested on every OS)*:

| file | what |
|---|---|
| `cloud/cloud-login.spec.ts` | the landing page → *Sign in with GitHub* → the fake GitHub's authorize page (PKCE S256, the constant `redirect_uri`, `allow_signup=false`) → *Authorize as alice* → the dashboard; `hlg_session` HttpOnly / Lax (http), the login cookie single use; signed in, `/` stays the landing page and its *Sign in with GitHub* opens the dashboard with no GitHub round trip, another user's page the 404; a second account at the same browser (a sign-in link that names its return) ends the first one's session (its old cookie → 401); an account not in the ACL → *Not invited yet* (403, no cookie), the administrator adds it → the next sign-in works without a restart; *Cancel* → *Sign-in cancelled*; a used callback → *This sign-in link expired* (400); a deep link to a project survives the sign-in and opens it; `//…`, `/\…`, `https://…` and control characters as the return path end on the dashboard; signed out: pages 302 to the sign-in with the return path, API 401 `signed out`, WebSocket upgrades 401; `www.` + the public host and `/<Login>/` → 301 to the canonical URL, any other host → 421 with `Connection: close` |
| `cloud/cloud-atto.spec.ts` | *(atto view)* a program in a hosted project: the check worker under the gateway's policy, the listing over the gateway's socket, 404 for another user |
| `cloud/cloud-isolation.spec.ts` | alice and bob in two browser contexts at once, each in their own project (API 200, live socket open): for bob, alice's dashboard, project, deep links and preview path are byte-for-byte the 404 of a path that does not exist; her API (reads and writes: graph, save, compile, push) → 404 and her graph file unchanged; her UI socket and terminal sockets → refused (404 on the wire, 1006 in the page); `/_/api/me` lists only his projects; admins included (alice gets the same for bob's); with alice's workspace stopped, bob's attempts never start it |
| `cloud/cloud-session.spec.ts` | an admin's *End sessions* on `/_/admin/` → bob's open project: `session-dialog` *You were signed out* (close 4401, recorded in the page), its *Sign in again* link returns to the project, *Close* → `status-session` shows it again, Push disabled, the launcher says why (`launcher-session-ended`), the UI socket stays down, the old cookie 401 → signing in again brings the page back; *Sign out everywhere* in another browser does the same; bob removed from the ACL → *Your access was removed* (4403) within 15 s, his workspace stopped (`acl`), a reload's sign-in refused; dashboard *Sign out* → `Clear-Site-Data: "cache", "storage"`: the agent draft and the layout are gone for the next person at the browser |
| `cloud/cloud-project.spec.ts` | a project in the cloud, every test under the gateway's real CSP (no violation allowed, every page and frame): create from the dashboard → the UI under `/alice/<slug>/` (every API call and socket under that base path, scripts from `/_/ui/<version>/`, the hosted headers, the storage-scope and terminal-token metas, `ProjectInfo.hosted`) → edit in the Inspector and save → a commit; no tutorial invitation (the fixture's default: the key `halugraph.tutorial.v1@<userId>` only); layouts kept apart per project (storage scopes); an attachment upload through the gateway; a terminal in `~/projects/<slug>`; the first-visit invitation is per user (`tutorialInvitation: true`: alice's *Not now* is hers, bob at the same browser is invited); the launcher starts the fake Claude Code (the shell finds the fake first) and the Agent panel turns connected; with no fake CLI all three (Claude Code, Codex, *(OpenCode)* OpenCode) are *missing* although the machine may have real ones (`HALUGRAPH_AGENT_PATH`); a compile over MCP with the fake MCP agent through the project's relay → the build in the Preview on the project's own preview origin (opened for alice by the hand-off, its `src` the plain URL), whose sandboxed frame cannot navigate the tab and cannot reach the API or the main origin's WebSockets |
| `cloud/cloud-preview.spec.ts` | preview access (spec §13.7 Preview access), every test under the real CSP (`recordCspViolations`), requests recorded (`recordRequests`). *Same-site setup, password sign-in (ornio's)*: the owner sees the build in the Preview panel — its heading, a module script that ran, a picture that loaded — with no navigation to the sign-in and no completion (the hand-off ran inside the frame: plain URL → `/_/preview-handoff` → `/_/preview-auth` → the build), the frame's `src` only ever the plain URL (`recordAttributes`), the `allow` list reaching the build (`featurePolicy` microphone), *Open in a new tab* with no hand-off at all (one partition); a build's service worker gets the gateway's retiring worker and unregisters itself (the build's own `sw.js` never ran); the fake MCP agent (`--probe-previews`) gets its build at `hosted.localPreviewBaseUrl` (200) and a 401 naming that field at the public one, as the compile event's instructions say; *Sign out* on the dashboard → the frame's subresource 401, the tab's reload → the sign-in. bob → the 404 of an id nobody has (byte-for-byte), never a sign-in; a signed-out browser → the sign-in (its return is the hand-off) → the build; *Sign out everywhere* elsewhere ends access. *Rotate link…* → the open tab's cookie 401 (and cleared), alice's own hand-off 404 at the old address, the Preview panel on the new origin after the project server restarted. *Separate preview site, GitHub*: the panel and a new tab, each through a silent hand-off of its own |
| `cloud/cloud-preview-completion.spec.ts` | the Preview panel's **completion** (spec §13.7 The Preview frame, cross-site): in Chromium with `CookieSameSiteConsidersRedirectChain` the frame's main-site hop carries no session, so the frame rests on the hand-off page; the panel posts `POST /_/api/preview-handoff` once, sets `src` to the callback on the preview origin and the build shows (every `src` on the preview origin, *Opening the preview…* recorded, the `allow` list intact, the URL bar plain); a new tab needs no completion. Its own file: a browser flag is per file |
| `cloud/preview-steps.ts` | the steps the two preview specs share: `test` (the cloud fixtures + the `csp` fixture), project / agent / compile steps (`openUi(page, cloud, slug, login?)`), the readers of `recordRequests` (`signIns`, `completions`, `hops`, `expectInOrder`), `accessCookie`, `dropDoneMarker` (the loop guard's marker), `expectSignInScreen`, `signOutOnDashboard`; *(spec §13.13, §13.16)* the published-site setup without an agent shared by `cloud-publish.spec.ts` and `cloud-featured.spec.ts`: `seedBuild` (a succeeded compile in the home: `index.html` and other files), `shareHtml` (the App node's share tags), `solidPng` (a picture that decodes), `publishVia` |
| `cloud/cloud-push.spec.ts` | push / pull / import against the fake GitHub's App installations and smart HTTP (spec §13.8): Push without a target opens the dashboard's target picker (`/<login>/?target=<slug>`, a new tab) → bind → Push (a new branch on GitHub, History's PUSHED mark) → *Already up to date* → GitHub moved ahead and a save here (`↑1`) → *Push rejected* → **Push as a new branch** (`halugraph/<yyyymmdd-hhmm>`) → **Pull and merge** (a merge commit) → Push (a fast-forward, never forced; no GitHub token anywhere in the workspace); *New project from GitHub* imports a repository with `.hlg` (it becomes the target; Push: up to date), one without `.hlg` is refused and leaves nothing behind; a commit from GitHub on top of an existing branch (`seedRepo` on a branch that exists) → **Pull and merge** from the command palette fast-forwards the project → a change saved on top → Push moves GitHub's branch forward |
| `cloud/cloud-installable.spec.ts` | the vite-app starter, built, on halugraph.com's hosts: Chromium finds no error in its manifest and nothing that stops an installation, for two published projects (each an app of its own) and for the owner's private preview; no service worker |
| `cloud/cloud-publish.spec.ts` | *(spec §13.13)* published sites, every test under the real CSP: a compile by the fake MCP agent → **Publish** → the dialog (the address on `cloud.siteOrigin('alice')`, the build just made preselected, **Make this my default site**) sends `{compile: <id shown>, makeDefault: true}` → *published*, the status bar's **Published** links the site → **Open** shows it in a new tab with no console error, where a `fetch` of the API with credentials is refused and `document.cookie` is empty; the default at `/`; **Unpublish…** (confirmed) → 404 at once. The dashboard: the row's site link (`noopener noreferrer`), **Published site…** → **Copy link** (the clipboard), the default switch (the host's `/` follows), **Unpublish…** → 404. The admin page: **Unpublish** with a reason (quarantined: *taken down until*), **Block publishing** (offline, 403 `publish-blocked`), **Unblock** (back) |
| `cloud/cloud-featured.spec.ts` | *(featured, spec §13.16)* Featured works in the browser, every page under the real CSP (the `csp` fixture); users alice (admin), bob, carol and dave, each publishing at most 3 times (the `publish` bucket): nothing pinned → the apex (`cloud.apexOrigin()`) and `www.` redirect to halugraph; alice pins bob's work from **Published sites** (`admin-site-pin`; the body `{}` or the build it shows) → the apex's hero runs it (its frame's heading); bob's dashboard row (`project-site-featured`, a link to `<A>/`) and his project page's Publish dialog say **Featured at hlgpub.localhost** (and the republish sentence); bob's second work without `og:image` → a text card, the first's poster `/_/featured/<32 hex>.png` decoded (`naturalWidth > 0`, reduced motion: posters only), alice's Featured works card shows its thumbnail (the card-picture route, `?build=<compile>`); bob republishes with another picture → off the apex, **Awaiting review at hlgpub.localhost**, and alice's page — refreshing on its own, no reload — shows the new build's picture (its pixel) next to **Approve**, which sends `{approve: true, build}` → back, audited `approved build …`; bob renames himself → "Artist profile changed since approved" with **Approve** on the shown pin, which approves the same build again and clears it; **Make hero**, **Move down**, **Move to…** send only `{at}` and reorder the card and the page; **Unpin** sends `{}`, the toast's **Undo** re-pins `{at, build}` at the former place; the last unpin → the 302. carol unpublishes from her project page (the confirmation says it is also taken off hlgpub.localhost) → unpinned, `featured-unpin … unpublished`, publishing again brings nothing back; dave turns on **Don't feature my works** (the confirmation `optOutConfirm`) → unpinned (`opted-out`), and alice's `admin-site-pin` for his work is disabled with the refusal as its tooltip (409 `feature-opt-out` from the API). The admin card's pins are `admin-featured-pin` with `data-login` / `data-slug` |
| `cloud/cloud-assistant.spec.ts` | *(assistants, spec §13.19)* the user's assistant (`scripts/assistant-try.mjs`) beside their open project page and the fake agent (`fakeAgents: {talks: true}`): its message and answer appear as "via …", its answer closes the question on the page, and a question for the window stays there |
| `cloud/cloud-assistant-connect.spec.ts` | *(assistants, spec §13.19)* connecting an assistant, phone and computer, dark and light, with pictures: sign-in, Connect, a tool call, the notice, Disconnect; the password after 10 minutes (`movableClock`, `cloud.advance(ms)`), refuse, Not you?, an ended request, five connected; a window the assistant opened hears back; nobody frames the page. claude.ai is played by `context.route` |
| `cloud/cloud-idle.spec.ts` | `idle.stop_after_min` 0.25 with the idle loop every second (`idleIntervalMs`; production: every 60 s): a silent open project is stopped (status `stopped`, reason `idle`) not before 15 s after its page loaded and within 20 s more → *Your workspace stopped — reload to start it* (close 4503), the UI socket stays down → **Reload** → *Starting your workspace…* (200, `no-store`, refresh 2 s) → the project again, with its files |
| `cloud/cloud-password.spec.ts` | password sign-in, the demo setup without GitHub (`auth: 'password'`, spec §13.3, §13.8): no fake GitHub; the landing page says *Sign in* (no GitHub anywhere) → the sign-in screen `/_/signin` → a wrong password and an unknown login get the same 401 `cloud-password-wrong`, *Wrong login or password* (the password cleared and focused, no cookie) → the right one → the dashboard (`hlg_session` HttpOnly / Lax), `me.auth` `password`, an id of the password range; signed in, `/` stays the landing page, its *Sign in* and `/_/signin` open the dashboard without the form; a deep link signed out → the sign-in screen with the return path; a new password in the file counts at the next sign-in, the old one 401, no restart; the dashboard without GitHub: *New project* works, no *New project from GitHub*, no *Connect a repository* / *Push target…*, `?target=` opens nothing, `GET /_/api/github/repos`, `PUT …/target` and an import → 409 `not-available`; Push in the workspace (`hosted.push` `workspace`, `/api/git/*` passed through): no remote → *Where should Push send this project?* (the workspace sign-in words) → a bare repository in the world (a space and unicode in its path) → *Pushed the new branch main to origin.* (the project's HEAD on the remote, no dashboard tab) → *Already up to date*; *(spec §13.13)* the sign-in screen names the only host that asks for the password, and the project page publishes a build to alice's own host without GitHub |
| `cloud/cloud-signup.spec.ts` | *(spec §13.3 Sign-up with a CD-Key)* the sign-up page with keys from `src/cloud/auth/testSignup.ts`: at 390×844 and 1280×800, dark and light, from the landing page to the new dashboard with a pasted key and the keyboard only (nothing wider than the screen, targets ≥ 44 px, no CSP violation; pictures in the output folder); mistakes without a request, a taken login, a used key → the sign-in with its return; closed; without `signup:` a 404 |
| `cloud/cloud-phone.spec.ts` | *(spec §7.1, §13.6)* touch at 390×844: sign-in and sign-up fit, do not scroll and do not zoom; dashboard → project → dashboard, a tap each, no second dashboard in the history, no CSP violation; the loading page with the scripts held back, gzip; Phone layout and Allow zoom are one choice in both; the whole way of a first visit with a thumb, from sign-in over the fake `claude`'s first start, questions, Undo and a build to the Preview and back |
| `cloud/cloud-dashboard-phone.spec.ts` | *(spec §13.6 The dashboard on a phone)* touch at 360×740 and 844×390: `scripts/phone-audit.mjs` on every screen, the menu and New project; a project made with taps; Back closes the menu, the dialog, the screen; a tap on the row opens it; Phone layout Never (phone) and Always (1440×900) over a reload |
| `cloud/cloud-brand.spec.ts` | *(brands, spec §13.18)* the sample pack with a list of AIs: the launcher and the status bar's menu show only those, the server refuses another, `codex` typed in a terminal still runs (the fake), an account without a budget; pictures of the launcher, dark and light |
| `cloud/cloud-brand-look.spec.ts` | *(brands, spec §13.18)* the sample pack's name and look in sign-in, dashboard, admin page and editor, laptop and phone, dark and light: the first frame with every file of the page held back, titles, icons, logo, colours, no other name, nothing the CSP refuses; and the bars with a short and with a 40-character name from 360 to 1440 px: every button in the window, the login readable |
| `cloud/cloud-brand-leaks.spec.ts` | *(brands, spec §13.18)* every screen of a site with the sample pack and three lists of AIs, laptop and phone, names neither halugraph nor another AI, but for its `REVIEWED` list |
| `cloud/cloud-template.spec.ts` | New project → Start from (spec §13.8, `cloudOptions.templates`: haluworld — a project with a second commit — and Broken — plain files): the dialog's *Start from* group lists *Empty project* (checked), haluworld, Broken with their descriptions and *(M7, zip)* *Upload a .zip* last; Broken → the gateway's not-a-project message and hint in the dialog (*Create* enabled again, the name kept), no project and no staging folder in `~/projects`; haluworld in the same dialog → its progress recorded in the page (`recordTexts`: *Starting your workspace…*, *Downloading the template “haluworld”…*) → toast *Created hello* → the row with the dialog's title; the folder is a clone with the template's history plus the `.hlg` commit (name = the title, the template's description kept), no remote, no remote-tracking refs or tags, `.git/config` without `remote.*` / `branch.*`; the project opens with the title, `GET …/api/git/remote` has no upstream and no target. *(auth: password)* a project from haluworld without a title is named after its slug, and its first Push asks *Where should Push send this project?* |
| `cloud/cloud-downloads.spec.ts` | *(installers, spec §13.14 Downloads, §14.10)* the desktop downloads on the public pages, both sign-in kinds: a `dist/downloads/` set from `src/cloud/gateway/downloadsTestKit.ts` signed with a **test key** (`startCloud({ downloadsDir, downloadKeys })`: the key reaches the gateway as `HALUGRAPH_UPDATE_KEYS`); the landing page — h1, **Run it on your computer** (Windows, macOS with *preview — not yet tested on a Mac*, Linux; the one-liner on this site), "or", the one sign-in link —; **Download for Windows** saves the bytes the manifest names; **All downloads and checksums** → `/_/download` lists every SHA-256; at 360 px nothing scrolls sideways; password mode: the landing page keeps the downloads while `/_/signin` shows only the sign-in (no downloads card, no "or", Login focused), signing in works, and the Workspace card links *Run halugraph on your computer* → `/_/download` |
| `cloud/cloud-zip.spec.ts` | *(M7, zip; spec §13.15)* Project archives in the browser, under the gateway's CSP (the `csp` fixture: no violation): alice's project A (a save through its project server, an uncommitted note, an ignored `node_modules/`) → the dashboard's ⋮ → *Download .zip…* → the dialog's `data-state` *ready*, *Include history (.git)* checked → a browser download (`page.waitForEvent('download')`, `a-<yyyymmdd>-<hhmm>.zip`, the toast *Downloading … — your browser saves it.*) → unpacked by Info-ZIP `unzip` (`src/cloud/zip/unpackOracle.ts`): one top folder, `git fsck --strict`, `git status --porcelain` and `git log` as on the server, `tools/cmd/halugraph-client` executable, no `node_modules`, no `.git/hooks`; unchecked → no `.git`; New project → Start from → *Upload a .zip* with that file: the name filled from the file (`a-2`), the recorded phases (*Starting your workspace…*, *Uploading … %*, *Unpacking and checking …*) → *Created a-2* → B's history and status equal A's; B opens, History shows A's commits; File → *Download project as .zip…* with an unsaved edit → *Save and download* → the edit is in the `.zip`, and the page loaded the dialog's lazy chunk (`ZipDownloadHost-*.js` / `downloadFlow-*.js`); a hostile `.zip` (the catalogue's `name-dotdot`, `src/cloud/zip/testZips.ts`) → the gateway's sentence in the dialog, nothing in `~/projects`; a `.zip` whose `.claude/` differs (made with `initProject` + `buildZip`) → done with the *agent files differ* warning, the record in `.git/`, the launcher's note (`launcher-agent-files`) until **Hide this note** (the record removed). *Local mode* (`e2e/fixtures.ts`): the File menu has no `.zip` item and the page never requests the dialog's chunk |
| `cloud/cloud-ai.spec.ts` | *(halugraph AI, spec §13.17)* halugraph AI in the browser under the real CSP (`cloudOptions.ai` with the site's price; the fake Gemini only, never a real call). **The journey:** alice's Agent panel → OpenCode → **Model for OpenCode** (halugraph AI preselected, "today $0.00 of $5.00", the note names Google); the status bar with nothing remembered → the "choose first" toast (recorded), nothing launched; Start → the tab "OpenCode · halugraph AI", where the fake `opencode` (started by the workspace's launcher with `OPENCODE_CONFIG`) prints "halugraph AI said: …"; the fake Gemini saw the broker's rewrite (`thinkingLevel: "medium"` for the fake's "high", no `thinkingBudget`, `maxOutputTokens` 32 000, the site's key, `labels.safety_identifier`); the dashboard card "Today: $0.02 of $5.00"; the tab closed → after the command-line agent's 90 s presence window, the status bar's "OpenCode (halugraph AI)" starts it; **Restart** of the exited tab starts it with halugraph AI again; the admin's **halugraph AI** card (title not upper-cased) and **AI today** column. **(case 4)** A compile whose first step leaves less than one step's bound → the second step refused `budget-request` (a `lastError`, no `problem`) → the toast and the Agent panel's notice (`ai-stopped`) with **Open terminal**, **Cancel compile** (the fake gets `cancel`) and **Use your own AI** (OpenCode without `OPENCODE_CONFIG`). **(case 5)** bob with `ai_daily_usd: 0.1` → used up from the start: the dashboard card and the launcher say so, Start is off for halugraph AI only, Your own AI starts. **(case 9)** `aiModels: true`: **Gemini model** → Carbon → the fake got `/models/gemini-4-carbon:`; after a restart of the workspace it starts by itself with Carbon; the dashboard's and the admin's cards; a budget too small for Carbon: its line, Start off, Helium starts by itself |
| `cloud/cloud-ai-autostart.spec.ts` | *(auto start, spec §13.17)* halugraph AI starts by itself: the chat (laptop, phone), the full editor and a page in the background, a message typed meanwhile, two pages → one start, stopped stays stopped, **Use my own AI** with an untaken message, a used-up budget, agent files of the project's own, a message after it was stopped, the tour, the first visit's guide in a slow workspace. Other specs with `cloudOptions.ai` turn it off for their project with `noAutoStart` (`preview-steps.ts`) |
| `cloud/cloud-ai-local.spec.ts` | *(the local model, spec §13.17)* the picker, a start, Restart and a reload with it, its computer off and back, Google's budget used up: nothing reaches the fake Gemini; pictures of each state, laptop and phone, dark and light |

The publish domain's Featured page *(featured, spec §13.16; every OS — no gateway: a static render)*:

| file | what |
|---|---|
| `featured-page.spec.ts` | the Featured page in the browser against a static render: `e2e/featuredDemo.ts` serves `featuredPage()` for fixture views and demo works on `hlgpub.localhost` — the layout at 1600, 900 and 390 px, scrolling past a hero that swallows wheel and touch, the frames' `allow` (no `autoplay` for the auto-started hero), the skip link and Tab from a running frame, the one-time focus return, one live work and ■ Stop, *Starting…*, ⛶ and the full-window fallback, ⓘ, a work that navigates itself blocked by `frame-src`, a picture that fails → its text card (asked once more 5 s later), text cards that never overflow and no sideways scroll down to 280 px, ⓘ with a mouse on a fake clock (a quick click is a click; a click elsewhere returns focus without scrolling), a picture refused for a moment that comes back, no other CSP violation |

The release's editor screenshot *(spec §13.14; the script also runs locally and on Windows)*:

| file | what |
|---|---|
| `og-shot.spec.ts` | `deploy/workspace/og-shot.mjs` with the repository's Playwright and the global setup's UI build: `shootEditor` against `startProject({ name: 'Examples' })` → a PNG of exactly 1200 × 630 (scale 1) and 2400 × 1260 (scale 2), within its cap, kept in the test's output folder to look at (`editor-scale-1.png`, `editor-scale-2.png`); not blank (decoded in a page canvas: many colours, a luminance spread, a canvas region that is not uniform); `facts.nodes` = the nodes of the project's `graphs/examples/sketch-to-app.yml`, zoom ≥ 0.5, canvas ≥ 850 × 550, the graph centred (`facts.bounds` against `facts.canvas`); nothing left the server's origin: `facts.blocked` is empty at scale 1 and exactly the probe at scale 2 (an init script the test adds asks for `http://og-shot-probe.invalid/probe.png`), and every request off the origin is one og-shot blocked — the request recorder and the probe live on a Chromium the test launches for itself, never on the worker's shared browser (a probe left there reached later tests' pages; the test checks that the shared browser gains no listener); fonts recorded; no page error. The CLI: `--out` writes `editor.png`, `editor@2x.png` and `shot.json`; `--stdout --scale 1` writes exactly one PNG of `png.bytes` bytes and the facts line on stderr; `--graph examples/nope` → exit 1, no picture; no mode, both modes or a bad `--scale` → exit 2 before anything starts; `treeKill`: the server's process group on POSIX, `taskkill /T` on Windows only while the server still runs; every run leaves no server, browser or temp world behind (above: *A server started by a script under test*). The default graph exists in `templates/project` with a node `app` |

Journeys (the whole thing with the real mouse and keyboard; `window.__halugraph` only for assertions):

| file | what |
|---|---|
| `journey.spec.ts` | the artist journey at 1920×1200: Explorer opens main → native Library drags → handle wiring → Inspector action → right-drag and Shift+drag bulk rewire → undo / redo → Ctrl+S (commit + YAML) → F5 with a fake agent (busy status bar, Compiles, Preview on its own origin) → an agent question answered in the UI → an agent error in Problems reveals the node → Ctrl+P node type edit + save → History. Plus: a port under a raised wire can still be wired; a Library add on a small canvas lands in view, clear of the minimap (Fit view too) |
| `attachments-journey.spec.ts` | the attachments journey (spec §12) at 1920×1200: `Ctrl+V` a screenshot on empty canvas → a sticky; the App's Inspector *Sketch…* → pen, rectangle, text → Attach (paperclip + thumbnail; the canvas keeps the keyboard); a WAV dropped on empty canvas → a `media/audio` embed; inline play, then the viewer's player — only one sound plays (media elements recorded, not just labels); a custom `element` output (+) wired to App.content; the sketch described; an upload attached and removed → `Ctrl+S` (graph YAML + referenced assets committed, the removed upload untracked) → `F5`: a scripted agent gets the compile, `input/assets` has both files, `graph main --resolved --compile` lists role / mime / size / dimensions / duration → the agent ships the WAV under `app/public/assets/<node>/` → the Preview (own origin) loads it → Edit sketch + a stroke → a new file; `Ctrl+S`; `Ctrl+Z` restores the old one (Problems follows the saved graph) → Clean up removes the orphans in one commit. Plus `examples/sketch-to-app`: opens, its sketch opens in the pad, its chime really plays |
| `tutorial-real.spec.ts` | the whole tutorial through the real Library (search + Enter, drag), canvas handles, Inspector and keyboard, with a scripted agent attached via `wait` building the main and the tutorial graph — at 1600×1000 and 1280×760 |
