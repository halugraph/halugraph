# src/cloud/testing — fakes and the in-process harness (M7, spec §13.11)

Test-only code for cloud mode: fakes of everything outside the gateway (GitHub, git smart HTTP, the Docker Engine,
the gateway's own dependencies) and the harness that runs a real gateway with the `process` backend. Nothing here is
imported by product code, except `harness.ts` by `halugraph-cloud dev` (`../dev.ts`), which runs the fake GitHub and a
development gateway on a developer's machine. Cloud mode is Linux-only (the `process` backend also runs on macOS); the
tests that start servers skip on Windows with "cloud mode is Linux-only (spec §13)" in their title.

| file | what | owner (`../contracts.ts`) |
|---|---|---|
| `fakeGithub.ts` | `startFakeGithub`: one local HTTP server that is GitHub's web and API base — OAuth authorize (a consent page, or `?login=` for tests; PKCE S256, `redirect_uri`), `access_token`, `/user`, `/user/installations[/<id>/repositories]` (`permissions.push`, `default_branch`), `/app` and installation tokens with an App JWT check, `DELETE /installation/token`, and `/<owner>/<repo>.git/*` handed to a git handler; controls to rename users, revoke installations, expire tokens | identity |
| `fakeGitHttp.ts` | `createFakeGitHttp`: smart HTTP git (`info/refs`, `git-upload-pack`, `git-receive-pack`) through `git http-backend` as a CGI, behind Basic auth `x-access-token:<token>` valid only for the repository the token was issued for; bare repositories `<root>/<owner>/<repo>.git`, no developer git configuration. `anonymousRead` (spec §13.8 templates): a public read-only server — no authentication, upload-pack only, receive-pack 403 "Read only.", anything else 404; `startAnonymousGitServer({root})` serves it on 127.0.0.1 (the harness's templates, `halugraph-cloud dev`, the workspace's template tests) | wsd |
| `claudeGuards.ts` | *(plugins, spec §9.1)* `CLAUDE_GUARD_ENV` (`DISABLE_AUTOUPDATER=1`) and `withClaudeGuards(env)`: the environment without the developer's `ANTHROPIC_*`, `CLAUDE_*`, `CLAUDECODE`, `AWS_*`, `GOOGLE_*`, `CLOUD_ML_REGION`, `VERTEX_REGION_*` (sign-ins, Bedrock / Vertex / Foundry, Claude Code settings, and what a Claude Code running the tests gives its children), any letter case, plus the guard. Pure; e2e's `worldEnv` and gateway (`e2e/cloud.ts` `gatewayEnv`) use it | gateway |
| `fakeDocker.ts` | `startFakeDocker`: a fake Docker Engine on a temporary unix socket for wsd's tests — records every request and keeps minimal state (networks, containers, `wait`, `attach` with stdout / stderr multiplexing scripted by `onAttach`); like Docker, every start gives a container a new network namespace — its inspect's `NetworkSettings.SandboxKey` (`/var/run/docker/netns/<12 hex>` while it runs, `''` otherwise; the `sandboxKey` option gives odd keys, `sandboxKeyOf(c)` what inspect reports) and an inode `netnsIno` (`NETNS_INO_BASE` + a counter per fake) —, which `dockerSandboxes` (`../wsd/testHost.ts`) hands to the fake tc host (spec §13.4 Network speed) | wsd |
| `fakeGemini.ts` | *(halugraph AI, spec §13.17)* `startFakeGemini({key?, model?, models?, strict?, requireCallIds?, defaultReply?, countTokens?})`: the only upstream any test or `halugraph-cloud dev` reaches — never a real Google call or key. One HTTP server on 127.0.0.1:0 (`url` without a trailing slash) that answers like the Gemini API for one model or several (`models`; `strict` refuses what Google documents for the current ones, `requireCallIds` function calls without an id; a forced function call is answered with one): `:streamGenerateContent?alt=sse` (one `data:` event per chunk, CRLF, usage on the last event, or cumulative on every event with `usageEvery`, or exactly `usages[i]`; `finishReason: STOP` unless `noFinish`; writes wait for `drain`; `sentAt` is the fake's own timeline), `:generateContent` (one JSON), `:countTokens` (`countTokens(body)`, default body bytes / 4; its own `scriptCount` queue). Only `FAKE_GEMINI_KEY` (or `key`) is accepted: none → 403, another → 400 `API_KEY_INVALID`, checked before a scripted reply is used. `script(reply…)` queues errors in Google's shape (ready-made `quota429PerDay`, `spendCap429`, `rpm429(retryDelay)` — with Google's real "plan and billing details" text —, `unavailable503`, `apiKeyInvalid400`, `invalidArgument400`), streams with `delayMs` / `cutAfter`, a redirect (`{redirect, status}`) or a hang (`{hang: true}`). `requests` records method, path, query, lower-case headers, parsed body and raw bytes, status, `ended` / `cut` / `aborted`. `close()` ends every open request at once | gateway |
| `fakeLocalModel.ts` | *(the local model, spec §13.17 The local model)* `startFakeLocalModel({socket, model?, defaultReply?, keepBodies?})`: a model server in OpenAI's chat format on a unix socket — `/ready` (ready, loading, no answer), answers with heartbeats, held ones (`hold`, `release()`), a cut, an error event, errors (`contextError400`, `loading503`, `queueFull429`), a dropped connection, tool calls (`toolCalls`), an answer per request (`respond`); `close()` is a computer that is off, `power(on)` switches it off and on. No test reaches a real one | gateway |
| `harness.ts` | the in-process harness and its helpers (below) | gateway |
| `opencodeGuards.ts` | *(OpenCode, spec §11.9)* `OPENCODE_GUARD_ENV` (`OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_MODELS_FETCH=1`, `OPENCODE_CONFIG_CONTENT={"disabled_providers":["opencode"]}`) and `withOpencodeGuards(env)`: the environment without a model sign-in (`*_API_KEY`) or any `OPENCODE_*` setting of the developer's, any letter case, plus the guards. Pure; the harness and e2e's gateway (`e2e/cloud.ts`) use it | gateway |
| `samplePack/`, `samplePack.ts` | *(brands, spec §13.18)* a made-up brand pack, complete under `brand check --strict`; `packCopy(edit, files)`: a changed copy in a temporary folder | gateway |
| `serviceFakes.ts` | fakes of `GatewayDeps` for the gateway's unit tests: `fakeWsd` (ensure / stop / status / usage / jobs with hooks; pull / import report the branch they fetched, like the real job), `fakeSupervisor` (a scripted `SupervisorClient` with hooks: projects, create, `createFromTemplate` — throw a `FakeHttpFailure(status, message, code)` to script a supervisor refusal —, start, git, bundle, pull, import …; *(M7, zip)* the five project-archive methods `zipProbe`, `zipCheck`, `zip`, `saveUpload`, `createFromZip` with hooks — answers (also untrusted ones: a check that reports `bytes: 0` for a large stream), stalls and cuts (`heldStream`), large streams made as they are read (`generatedStream`), refusals (`ZipWorkspaceError` with a `refusal`) —, `fakeSupervisor(…, {preZip: true})` for a supervisor without them (`zipProbe` false, the rest a 404 without a code: `outdated`), `uploads` counted and hashed, never kept, `zipRequests`, `defaultZipCheck()`; *(agent compiles)* `disk` records each pushed disk state in `disks` — apart from `calls`, the gateway pushes in the background —, a `disk` hook, `{preDisk: true}` for a supervisor without the route: every push a `FakeHttpFailure(404, …, 'outdated')`), `memoryUserStore` (with `ownPreview` — no clone — and `calls`, a count per lookup: spec §13.7 preview access reads no store without a valid cookie), `fakeAcl`, `memoryAudit` (`fail`, or `failIf` for chosen lines), `memoryTokens`, `fakeGithubApi`, `fakeSessions` (`peek` of `s-<user id>`), `manualClock`, `testConfig`, `fakeDeps`, and `invokeRoute` (calls a `GatewayRoute` like the core's router, with a recording response; *(M7, zip)* `headers` and a `rawBody` for a route with `body: 'raw'`) | gateway |

`*.test.ts` siblings test the fakes themselves (`fakeGithub.test.ts`, `fakeGitHttp.test.ts`, `harness.test.ts`,
`opencodeGuards.test.ts`, `claudeGuards.test.ts` — which also checks its two users —, `fakeDocker.test.ts`: a new key
and inode at every start, never shared, never the fake host's own, and the fake tc host linked through them).

## harness.ts

* **`startCloudHarness({ users, admins?, auth?, installations?, aclYaml?, config?, uiDir?, dashboardDir?, clock?, log?, wrapWsd?, idleIntervalMs?, usageIntervalMs?, templates?, previewSameSite?, ogDir? })`**
  — a temporary data dir and ACL file, the fake GitHub with smart HTTP git and a test GitHub App key pair, and a real
  gateway (`startGateway`) with the `process` backend on `http://hlg.localhost:<port>` (previews on
  `http://<id>.hlgpv.localhost:<port>`, a different site, like production), all on 127.0.0.1 and free ports; its
  version is the release name from the sources, `<version>-dev`. *(OpenCode, spec §11.9)* The local wsd gets this
  process's environment through `withOpencodeGuards` (read once, at the start): every workspace runs with the OpenCode
  guards and without the developer's model sign-ins or OpenCode settings — in tests and in `halugraph-cloud dev` alike,
  so a real `opencode` there never talks to OpenCode Zen and never updates itself (sign in with `opencode auth login`
  inside the workspace).
  `wrapWsd` wraps the local wsd (fake usage numbers, a hostile or relayed workspace endpoint …); `idleIntervalMs` /
  `usageIntervalMs` run the workspace manager's idle loop and usage poll that often (e2e's idle test: 1 s). `close()` stops the
  gateway, every workspace of the local wsd and the fake GitHub, and removes the temp folders.
* **`auth: 'password'`** (spec §13.3 Password sign-in) — no GitHub at all: no fake GitHub (`h.github` is `null`;
  the overloads type it), the configuration's `github:` block is `INERT_GITHUB` (`.invalid` URLs), the secrets hold only
  the session key and the local wsd has no GitHub App (its jobs answer `not-configured`). The ACL is a password file
  (`passwordAclYaml(users, admins)`: each user's `password` hashed with scrypt at `HARNESS_PASSWORD_N` = 2^14, the
  cheapest cost the ACL accepts — tests sign in often; a user without one gets an entry without a hash, which never
  signs in); a user's `id` is ignored (password users get 2^50 + n at their first sign-in).
* **`h.signIn(login, password?)`** — the real login → a session whose `get` / `post` / `put` / `del` send the exact
  Origin, JSON and same-origin Fetch Metadata (`redirect`: where the sign-in sent the browser); `request` sends raw
  ones. GitHub: gateway → fake GitHub `?login=` → callback. Password: the way the dashboard's sign-in screen goes —
  `GET /_/auth/login` → 302 `/_/signin?return=…` → the screen → `POST /_/auth/password` — each sign-in from its own
  address in 198.18.0.0/15 (`X-Halugraph-Client-IP`, believed from a loopback peer), so the per-address limit never
  decides a test that did not ask for it. **`h.tryPassword(login, password, { return?, ip? })`** sends one attempt and
  returns the raw answer (401 / 429 / 503 tests).
* **`templates: HarnessTemplate[]`** (spec §13.8 New project from a template) — each becomes a bare repository
  `<h.templateGit.root>/templates/<id>.git` (`seedTemplateRepo(bareDir, t)`: `content` `{kind: 'project', name?,
  description?, files?}` = `halugraph init` committed, then the files in a second commit; `{kind: 'files', files}` =
  only those, one commit; `{kind: 'missing'}` = nothing at the URL; a file `{symlink: target}` is a link;
  `defaultBranch` (default `main`); `branch` = cloud.yaml's `branch`, pushed too) served by `startAnonymousGitServer`
  on 127.0.0.1, and `config.projectTemplates` lists them in order (`http://` on loopback, as `insecure_dev` allows) —
  both `auth` kinds. An explicit `config.projectTemplates` wins. **`h.templateGit`** = `{url, root}` (null without
  templates); `close()` stops the server. `e2e/cloud.ts` passes `startCloud({ templates })` through.
* **`previewSameSite: true`** (spec §13.7, §13.11) — previews on `http://<id>.hlg.localhost:<port>`, the public host's
  own site (`preview_same_site: true`, like ornio); the default stays `<id>.hlgpv.localhost`, a separate site.
  **`h.previewHost(id)`** / **`h.previewOrigin(id)`** follow the setup.
* **Published sites** *(spec §13.13)* — publishing is on: `harnessConfig` sets `publish` to `PUBLISH_DOMAIN`
  (`hlgpub.localhost`, a site of its own) with `publishing.access: everyone` and the defaults of §13.13 (10 sites of
  100 MiB and 5000 files; `store.host_min_free_gb` is 0, so the disk gate never decides a test that did not ask).
  `config: { publish: null }` turns it off; a test's own `publish` replaces the whole configuration (smaller limits, or
  `access: 'acl'` with `aclYaml` entries that say `publish: true`). **`h.siteHost(login)`** =
  `<login>.hlgpub.localhost:<port>` and **`h.siteOrigin(login)`** = `http://` + that (`siteOriginOf`: the preview port
  rule); both throw while publishing is off. Send requests to a site with `h.request({ host: h.siteHost(login), … })`
  (or any http client with `loopbackLookup`). A hostile workspace for the publish pipeline is a `wrapWsd` whose
  workspace endpoint is a fake supervisor (`../gateway/serverTestKit.ts`'s `site-archive` modes) — `wsdToEndpoint`
  makes one; `wrapWsd` is applied once and kept across restarts. **`siteSweepIntervalMs`** runs the site store's
  background sweep (orphans, re-attaches, host changes, leftovers) that often instead of every 60 s.
* **Featured works** *(spec §13.16)* — **`h.apexHost()`** = `hlgpub.localhost:<port>` and **`h.apexOrigin()`** =
  `http://` + that (`<A>`, the publish domain itself with the preview port rule): the Featured page, a 302 to `h.url`
  while nothing is featured; both throw while publishing is off. **`featuredSweepIntervalMs`** runs the featured sweep
  that often (default 60 s), **`featuredGraceMs`** sets its unpin grace (default 10 minutes of the harness's `clock`:
  an offset clock passes it at once), **`siteCardConcurrency`** the card extractions at once (default 4).
  `harnessGatewayOptions(o)` is what reaches `startGateway` of these and the other pass-through options (`ogDir`,
  `downloadsDir`, `downloadKeys`, the intervals): exactly the ones given, so an absent one keeps the gateway's default;
  `restartGateway` starts the next gateway with the same.
* **`h.restartGateway()`** *(spec §13.13 Restarts)* — closes the gateway and starts a new one with the same
  configuration (data folder, port), secrets, clock, builds and wsd: a restart of halugraph-gateway.service. Workspaces
  keep running; sessions, profiles and published sites stay; in-memory operations are gone (a poll of one answers 404).
  Resolves to the new gateway, which `h.gateway` is from then on; `close()` closes it.
* **`ogDir`** *(spec §13.14)* — the gateway's link-preview pictures folder (`editor.png`, `editor@2x.png`), passed to
  `startGateway` as is (`halugraph-cloud dev --og-dir`); absent: the gateway's default, which is none from the sources.
* **Preview access** (spec §13.7 Preview access) — **`h.previewStart(id, path?, { dest? })`**: the preview host's start
  of a hand-off, a navigation without a cookie (default path `/preview/latest/`) → `{stateCookie, handoffUrl,
  response}`; it throws unless the answer is a 302 to `<url>/_/preview-handoff` that sets a state cookie.
  **`h.previewAccess(session, id, path?, { dest? })`**: the whole hand-off as that session's browser walks it — the
  start, the hand-off on the public host with the session cookie, the callback on the preview host with the state
  cookie → `{cookie, doneMarker, location, hops}`, `cookie` being the access cookie to send to `h.previewHost(id)`; a
  hop that does not answer as expected throws with its status (another user's preview: `hand-off … answered 404`). Both
  send the Fetch Metadata of a top-level navigation (`dest: 'document'`, the default) or of the Preview frame
  (`'iframe'`), `same-site` or `cross-site` as the setup is.
* **`h.seedRepo(fullName, files, branch?)`** — commits files into a bare repository of the fake GitHub (with
  `auth: 'password'` a bare repository under `h.gitRoot`, a remote a workspace can push to with its own git) → the sha.
* **`h.writeAcl(yaml)`**, `defaultAclYaml(users, admins)`, `passwordAclYaml(users, admins)`, `harnessConfig(…)`,
  `freePort()`, `rawRequest(…)`.
* **`descendantProcesses()`** — the processes below the test process (`ps`), for "nothing is left running" checks.
* **`makeFakeBuilds(dir)`** — a minimal UI and dashboard build (an `index.html` with a relative module script).
* Flow helpers: `eventually`, `finishedOperation`, `createProject`, `openProject`, `loopbackLookup` (resolves
  `*.localhost` to 127.0.0.1 for http / ws clients).
* Load-robust measurements (AGENTS.md: no single time sample decides):
  * **`retainedArrayBuffers()`** — `process.memoryUsage().arrayBuffers` after full GCs (it turns on `--expose-gc` at
    run time): what the process holds in Buffers, not the garbage a busy stream leaves until the next GC.
  * **`waitForStall({ progress, blocked, limit })`** — waits until a sender is held back by backpressure: `blocked()`
    (its stream waits for 'drain') stays true and `progress()` does not move over several checks, each in a later
    turn of the event loop after I/O was polled (a slow stream moves between two of them); ends early when
    `progress()` reaches `limit`.
  * **`startPauseRelay()`** — a transparent TCP relay between the gateway and a real workspace (point the gateway at
    it with `wrapWsd`); `holdOn(marker)` stops reading the connection that sends `marker` (a workspace that does not
    read an upload) until `release()`.

The bounded-memory upload tests (`../gateway/serverProxy.test.ts`, `../integration/project.test.ts`) use these three:
while the workspace does not read, the browser must stall long before the end and the retained memory stay small;
then all of it must arrive intact. They are checked 5 runs in a row and under a CPU burner (one busy loop per core).

* *(halugraph AI, spec §13.17)* **`ai: true | Partial<AiConfig>`** turns halugraph AI on (`harnessAiConfig`: `ai:`'s
  defaults with a price from 2000-01-01, so any clock has one): the fake Gemini (`FAKE_GEMINI_KEY`,
  `geminiReply` its default reply) and the broker **in process** (`createAiBroker` with the fake's loopback origin,
  never `remoteUpstream`; its usage store in `<data_dir>/halugraph-ai`), handed to the gateway as its transport. `h.ai`
  holds the fake, the state folder, the broker and `restartBroker()` (a restart of `halugraph-ai.service` on the same
  state); `close()` closes them after the gateway. The harness refuses to start — before anything, with or without
  `ai` — when `GEMINI_API_KEY`, `GOOGLE_API_KEY` or `GOOGLE_GENERATIVE_AI_API_KEY` is set (`geminiKeyEnvProblem`,
  `../dev.ts`). **`ai: harnessAiModels(over?)`** is the same with two models, Gemini Helium (the default) and Gemini 4 Carbon; with a
  list the fake serves each of them and is `strict`.

## Running

```bash
npx vitest run src/cloud/testing             # the fakes and the harness (Linux / macOS)
npx vitest run src/cloud/integration         # what the harness is for
```
