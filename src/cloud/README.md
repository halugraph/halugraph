# src/cloud — cloud mode (M7)

One halugraph deployment for many artists: GitHub sign-in (or, for demos, password sign-in: `auth: password`), one
isolated workspace per user, the same web UI as locally. The binding specification is [`docs/spec.md` §13](../../docs/spec.md); the seams between the build areas are
[`contracts.ts`](contracts.ts) (server side) and [`../shared/cloudApi.ts`](../shared/cloudApi.ts) /
[`../shared/cloudNames.ts`](../shared/cloudNames.ts) (shared with the browser). Local mode (§5) does not use any of this.

Cloud mode runs on **Linux only** (the `process` backend also on macOS). On Windows `halugraph-cloud` exits 1 with
`cloudPlatformProblem` (tested on every OS); the cloud tests skip there with "cloud mode is Linux-only (spec §13)" in
their title.

## Entry points

| file | what |
|---|---|
| `../../bin/halugraph-cloud.js` | the launcher: `dist/server/cloud.mjs` when built, else these sources through tsx |
| `cli.ts` | `run(argv)`: `--help`, the platform check, dispatch by dynamic import (`DEFAULT_LOADERS`); unknown subcommand → exit 2; *(installers)* `downloads --check <dir> [--release <R>]` (`gateway/downloads.ts` `runDownloads`: reads a `dist/downloads/` folder exactly as the gateway would; `release.sh` runs it from the candidate) |
| `entry.ts` | `cloudCommand(sub)`: how cloud mode starts its own children (`node bin/halugraph-cloud.js <sub…>`); `appRoot`, `runningFromSource` |
| `config.ts` | `cloud.yaml` (§13.9): `parseCloudConfig` (pure, strict; `backend: process` only with `insecure_dev`, a loopback listen and a loopback GitHub — api, web and git URL; `insecure_dev` never with `backend: docker`), `loadCloudConfig` (its `version` is `releaseName()`: `<version>-<sha7>` from `dist/build-info.json` in the bundle, `<version>-dev` from the sources — the container label, the image tag wsd starts, `data_dir/ui/<name>/`, "outdated"), `resolveListenPort` (development port 0), `loadGatewaySecrets` (systemd credentials; `HALUGRAPH_DEV_*` only with `insecure_dev` — any of them set without it is a startup error), `isLoopbackHost` (re-exported from the leaf `loopback.ts`); `auth` (§13.3: `github`, the default, or `password` — then the `github:` block may be left out and is `INERT_GITHUB` on `.invalid`, exempt from the process backend's loopback rule, and the secrets are the session key only); `project_templates` (§13.8 New project from a template: ≤ 20 `{id, title, description, repo, branch?}`, `id` a slug never `empty`, `repo` by `templateRepoProblem`, a `repo` holding `<` / `>` refused as the example's placeholder not filled in; `cloudConfigProblem` re-checks a list built in code); *(featured, spec §13.16)* `publishing.max_featured` (a whole number 0…200, optional: `PublishConfig.maxFeatured` is set only when the key is written, readers take `featuredMax` — 50 when absent; `cloudConfigProblem` holds a value built in code to the same bounds; `publishConfig()` leaves it out unless given) |
| `templateRepo.ts` | the URL rule of a template repository (§13.8), shared by the config, the supervisor client and the supervisor: `templateRepoProblem(url, {allowHttp})` (https:// with a path; no credentials, query, fragment, spaces, control characters or backslash; ≤ 2048 characters; a host not starting with `-`, also percent-encoded; http:// only with `allowHttp` on a loopback host; never normalised), `isTemplatePlaceholder` |
| `loopback.ts` | `isLoopbackHost` (localhost, `*.localhost`, 127/8, ::1) — a leaf, so `config.ts` and `templateRepo.ts` share it without an import cycle |
| `publishAccess.ts` | *(spec §13.13)* who may publish, pure: `mayPublish(config, decision, blocked)` (the ACL, `publishing.access` with the entry's `publish` key, no block) and `publishProblem` (the first condition that fails as `CloudPublishInfo.problem`, with the UI's sentence) |
| `dev.ts` | `halugraph-cloud dev`: the fake GitHub and a `process` gateway on `hlg.localhost`; `--auth password`: no fake GitHub, alice / `alice-demo` (admin) and bob / `bob-demo` (printed in the banner), Push to a remote the user names (e.g. a bare repository on the machine); both modes offer the template **haluworld** (`DEV_TEMPLATES`: a sample the harness makes and serves on loopback; the real one is configured in cloud.yaml); `--preview-same-site`: previews on `<id>.hlg.localhost`, the site of halugraph itself like halugraph.com's (spec §13.7), instead of `<id>.hlgpv.localhost` — the banner says where previews are, and that they open only for their owner; *(spec §13.14)* `--og-dir <dir>`: a folder of editor screenshots (`deploy/workspace/og-shot.mjs --out <dir>`) for the landing page and link previews; *(installers, spec §13.14 Downloads)* `--downloads-dir <dir>`: a `dist/downloads/` folder for the landing page's downloads, `/_/download`, `/install.sh` and `/_/dl/…` (a test-key set is trusted through `HALUGRAPH_UPDATE_KEYS`; dev runs with `insecure_dev`); *(featured, spec §13.16)* the banner's `Featured:` line names the apex `http://hlgpub.localhost:<port>/`, the Featured page once alice pins a published work on the admin page |
| `doctor.ts` | `halugraph-cloud doctor` (§13.9); with `auth: password` it skips the GitHub App and its credentials, needs a usable hash for every ACL entry (none: a warning, malformed: a failure; never printed) and warns that password sign-in is meant for demos; a `project_templates` entry whose `repo` still holds the shipped `<owner>` placeholder fails its configuration check with the parser's message — doctor never contacts a template's repository; *(spec §13.14)* `og-file` (the release's `og/`: `source` = `shot`, else a warning naming the release the picture comes from or saying there is none, with the `release.sh --og` fix; owner and modes; a 1200 × 630 PNG ≤ 4 MiB; > 300 000 bytes warns; no 2× picture warns), `e2e-public` (through Cloudflare: the landing page indexable, exactly one JSON-LD block and no other script, no `/cdn-cgi/`, its canonical and `og:image`; robots.txt **evaluated** with `site.ts` `robotsVerdict` for `*` and the link-preview bots — Cloudflare's managed lines are named, not warned about —, its `Sitemap:` line; sitemap.xml; `/_/health` carries `x-robots-tag`), `e2e-og` (the landing page's `og:image` fetched twice: an immutable 1200 × 630 PNG with CORP `cross-origin` and no `x-robots-tag`; its hash against the release's file; a Cloudflare `HIT` the second time), the optional deps `readBytes` (`readBytesNoFollow`) and `appRoot`, the fact `og` of `--json`, and `e2e-preview` now takes a random preview host's 401 (owner-only previews; 404 from an older gateway) as reaching the gateway and also checks its robots.txt (`Disallow: /` for `*`, evaluated: the gateway's `Disallow: /*` outranks the `Allow: /` of Cloudflare's managed robots.txt, so that setting is the owner's choice in the preview zone too); *(spec §13.13, skipped while `publish_domain` is unset)* `publish-config`, `tls-publish`, `aop-publish`, `e2e-publish-apex`, `e2e-publish-site` (the probe path fetched twice) and `sites-dir` (the folder, the index and blocks files opened `O_NOFOLLOW \| O_NONBLOCK` and checked by the site store's own rules, never printed; free space and inodes), the fact `publish` of `--json`; *(featured, spec §13.16)* `e2e-publish-apex` takes the apex's three outcomes — the 302 (a warning while `featured.json` holds pins and `max_featured` is not 0: "N pins, none shown"), the Featured page (200: `no-cache`, an ETag, `clear-site-data: "cookies"`, `x-frame-options: DENY`, no cookie, no `x-robots-tag`, no `/cdn-cgi/`, never a `HIT`, a `frame-src`, `script-src` exactly the hashes of the executable inline scripts — `inlineScripts`, `cspHashOf`, never the JSON-LD block's —, pins in `featured.json`; its first `/_/featured/` picture fetched twice, never a `HIT`) or a 503 warning — and checks `www.`'s 302; `sites-dir` reads `featured.json` like the other two and checks it with `featuredTextProblem` (fix: restore it or delete it); `facts.publish.featured` (0 without the file, null while damaged); `publish-config`'s `access: everyone` warning names the Featured page while pins exist; `readBytesNoFollow` opens `O_NONBLOCK` too (a FIFO planted as an og picture never hangs the doctor); *(installers, spec §13.14 doctor)* `downloads`: `<app>/dist/downloads/` through `readDownloads` (`DoctorDeps.readDownloads`) — pass names the release, seq, key and files; none warns; refused fails with the reason |

| subcommand | module | runs as |
|---|---|---|
| `gateway` | `gateway/server.ts` `runGateway` | `halugraph` (no host privileges) |
| `wsd` | `wsd/server.ts` `runWsd` | root, unix socket only |
| `workspace` | `workspace/supervisor.ts` `runSupervisor` | the user, inside the container |
| `project-server` | `workspace/projectServer.ts` `runProjectServer` | the user, inside the container |
| `job` | `job/job.ts` `runJob` | a job container (one push / pull / import) |
| `doctor` | `doctor.ts` `runDoctor` | the operator |
| `acl`, `users`, `audit` | `auth/cli.ts` | root on the host |
| `workspaces` | `gateway/workspacesCli.ts` | root on the host |
| `volume` | `wsd/volumeCli.ts` | root on the host |
| `sites` | `gateway/sitesCli.ts` | root on the host (*(spec §13.13)* `list`, `unpublish`, `block`, `unblock`, `rebuild-index`; *(featured, spec §13.16)* `featured`, `pin`, `unpin` — the Featured page's pins; drops to the data folder's owner) |
| `dev` | `dev.ts` `runDev` | a developer |

## Folders

| folder | area | what |
|---|---|---|
| [`gateway/`](gateway/README.md) | gateway core + services | the web front: request checks, routing, response policy, proxy, WebSockets, previews and their access (the owner only: hand-off, cookies, liveness), UI files, the public pages — landing page, robots.txt, sitemap, icons, the release's editor screenshot, the default `X-Robots-Tag` (core, spec §13.14); workspaces, admission, idle, operations, the dashboard / git / admin API (services); published sites — the site store, serving on the publish domain, the publish pipeline's receiver and routes, the `sites` CLI (spec §13.13); *(M7, zip)* project archives — the download check, mint and stream, the upload `PUT`, budget and slots (`zipRoutes.ts`, spec §13.15); *(M7, featured)* Featured works — the pins (`featuredFile.ts`), the cards (`siteCard.ts`, `siteCards.ts`), the view and its sweep (`featuredView.ts`, `featuredSweep.ts`), the routes (`featuredRoutes.ts`), the apex and its page (`featuredHost.ts`, `featuredPage.ts`) (spec §13.16) |
| [`auth/`](auth/README.md) | identity | login, ACL, sessions, tokens, audit log, rate limits, revocation |
| [`workspace/`](workspace/README.md) | workspace | the supervisor (*(spec §13.13)* also the site archive of a build, `siteArchive.ts`), hosted project servers, the `process` backend (`wsd/local.ts`) |
| `wsd/`, `job/` | wsd | the privileged daemon (Docker Engine API, loop images, firewall — with the blocked host names of `firewall.extra_blocked_hosts` —, the per-workspace bandwidth caps (tc on the bridge and inside the container's network namespace), GitHub App key) and push / pull / import jobs |
| `zip/` | project archives *(M7, zip)* | the `.zip` codec (writer, reader, extractor, name rules; spec §13.15): only `workspace/` parses a `.zip` — the gateway streams one, never reads it |
| [`testing/`](testing/README.md) | all (owner per file) | fakes: GitHub, git smart HTTP, Docker Engine, the gateway's dependencies; the in-process harness and its load-robust measurements |
| [`integration/`](integration/README.md) | services | the gateway in process with the `process` backend and the fake GitHub |

## Password sign-in (`auth: password`, spec §13.3)

For demos without a GitHub App: the ACL is a password file (`login` + scrypt `password`, `auth/passwords.ts`), the
dashboard's sign-in screen (`GET /_/signin`) posts to `POST /_/auth/password` (identity, `auth/routes.ts`), password
users get ids from 2^50 + n. Nothing talks to GitHub: the `github:` block is inert, the gateway builds no GitHub user
API (every call 409 `not-available`), the GitHub-only routes answer 409 `not-available`, the local wsd's jobs answer
`not-configured`, and the gateway registers no git routes of its own — a project's `api/git/*` is proxied to its
project server, which pushes with the user's own credentials inside the workspace (`HostedInfo.push = 'workspace'`,
`SupervisorStartOptions.push = 'workspace'`, §13.8). `halugraph-cloud dev --auth password` tries it on a development
machine; `integration/password.test.ts` covers it end to end.

## Rules

* Library code takes a `Clock` (never `Date.now`) and never uses `localeCompare`.
* Everything a workspace sends is attacker-controlled input (spec §13 invariant 1); no secret enters a workspace that
  is not the user's own (invariant 2); the gateway has no host privileges (invariant 3).
* No new npm dependencies: hand-rolled on `node:http` / `node:net` / `node:crypto` (+ `yaml`, `ws` in tests).
* Security checks get a mutation check (break it, watch the test fail, restore — never through git).

## Testing

```bash
npx vitest run src/cloud                      # everything (Linux / macOS)
npx vitest run src/cloud/cli.test.ts src/cloud/config.test.ts src/cloud/gateway   # entry points + gateway
npx vitest run src/cloud/integration          # the gateway in process with the process backend
npx vitest run src/cloud/testing              # the fakes and the harness
```

Tests that measure streaming or memory follow AGENTS.md "load-robust": they wait for a stall by backpressure and
measure retained memory after a GC (`testing/harness.ts` `waitForStall`, `retainedArrayBuffers`), never one time
sample; they are checked repeatedly and under a CPU burner.
