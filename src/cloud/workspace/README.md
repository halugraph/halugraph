# src/cloud/workspace — what runs inside a workspace (M7, spec §13.1, §13.4, §13.5, §13.8)

One workspace per user (a Docker container in production, a child process of the gateway with the `process`
backend). Inside it runs the **supervisor** (`halugraph-cloud workspace`), the gateway's only way in, and up to
`max_running_projects` **project servers** (`halugraph-cloud project-server <spec.json>`, the §5 server in hosted
mode). The process backend's stand-in for `wsd` is `../wsd/local.ts` (same owner, described at the end).

```
gateway ── HTTP / WebSocket + x-halugraph-workspace-key ──▶ supervisor (0.0.0.0:7070 docker · 127.0.0.1:0 process)
                                                              ├ /control/*      projects, lifecycle, activity, usage, git, bundles
                                                              ├ /p/<slug>/…  ──▶ 127.0.0.1:<port>   project server (HTTP + WebSocket)
                                                              └ /pv/<slug>/… ──▶ 127.0.0.1:<pport>  its preview listener
```

Everything here runs **as the user**: nothing in this folder holds a GitHub token, a session or a secret, and
the gateway treats every answer as attacker-controlled (`client.ts`).

## Modules

| file | what |
|---|---|
| `protocol.ts` | wire rules shared by supervisor, client and `local.ts`: `keyMatches` (constant-time, SHA-256 of both), `isValidWorkspaceKey`, `parseListen`, trash names (`trashEntryName` / `parseTrashEntryName`), limits (`MAX_BUNDLE_BYTES` 2 GiB, `USAGE_MAX_AGE_MS` 10 min, `TRASH_KEEP_MS` 7 days), and the shape checks of every untrusted answer (`asSupervisorProject`, `asActivityResponse`, `asSupervisorActivity`, `asSupervisorUsage`, `asGitRemoteInfo`, `asGitPullResult`, `asGitOperation`) and of the start options (`asStartOptions`: every field; *(auth: password)* the push mode — top-level `push` and `hosted.push`, each exactly `gateway` or `workspace`, either alone enough, both must agree — is kept in both places for the project server; absent stays absent) — they never throw |
| `supervisor.ts` | `startSupervisor(o)` → `{port, close(), closed}` and `runSupervisor(argv)` (the CLI: flags below; prints `{"ready":{"port":N}}` first; SIGTERM / SIGINT / `POST /control/shutdown` / the end of stdin with `--exit-with-stdin` → every running template clone stopped (git killed, its staging folder removed; waits ≤ 10 s) and every project server stopped in parallel, then exit). Start-up never blocks on the home's leftovers: the expired trash, staging folders of a crashed import / create / template and old bundles in `~/.halugraph-tmp` are listed before it listens and removed in the background afterwards. `templateLimits` (tests) lowers the bounds of a template clone. `controlTarget` / `proxyTarget` (raw request targets, below), `saveBody` (a request body to a 0600 file; every destination failure rejects, ENOSPC / EDQUOT → 507 `full`), `BUNDLE_TMP_DIR` |
| `runner.ts` | `ProjectRunner`: project servers as children (`cloudCommand(['project-server', spec, '--exit-with-stdin'])`, own process group, cwd = the project), the ready line, the limit (409 `too-many-projects` with `running`), the terminal check (409 `running-elsewhere` with `pid`), stop = `POST /api/shutdown` ≤ 3 s, then the whole tree (collected before the shutdown) |
| `projectServer.ts` | `runProjectServer(argv)`: reads the spec (`ProjectServerSpec`, checked), `startServer({root, host:'127.0.0.1', port:0, previewPort:0, open:false, uiDir:null, allowOrigins:[publicOrigin], maxAttachmentMb, hosted})` (`hosted.push` = the spec's `push` when given: `workspace` → the server serves remote / push / pull itself and publishes `ProjectInfo.hosted.push`, spec §13.8), prints `{"ready":{"port","previewPort","terminalToken"}}`; `{"alreadyRunning":{"pid","url"}}` + exit 3 when a server runs for the project; `{"error":{…}}` + exit 1 otherwise |
| `projects.ts` | `ProjectDirs`: discovery (`~/projects/*/` with a `.hlg`; a symlinked folder only when its real path is inside the real home), create (`initProject` into a staging folder, renamed into place), `createFromTemplate` (spec §13.8: `cloneTemplate` into `.template-<slug>-<12 hex>`, `applyTemplateHlg`, renamed into place; a taken name before or after the download → 409 `exists`, ENOSPC / EDQUOT → 507 `full`, the staging folder removed on any failure), rename, trash (`-2`, `-3` … for two trashes in one second), purge (> 7 days, by the time in the trash name only — other names stay), empty; a `~/.halugraph-trash` that is no real folder (a link, a file) is never followed: purge and empty do nothing, trash answers 409; `stagingPath` / `stagingLeftovers` / `STAGING_RE` (`.import-<slug>-<12 hex>`, `.creating-<slug>-<12 hex>`, `.template-<slug>-<12 hex>`; real folders only); `ProjectError(status, message, code, hint)` (defined in the leaf `projectError.ts`, re-exported) |
| `gitOps.ts` | `branchCommit`, `openBundle` (`git bundle create --quiet - refs/heads/<b>`), `cloneBundle` (import: `git clone --no-checkout --single-branch --branch <b>` with `transfer.fsckObjects`, then `git fsck --no-dangling --strict` of the fresh clone — git ≤ 2.47 ignores `transfer.fsckObjects` for a bundle (measured on 2.43) —, then the symbolic links of the fetched commit (`treeLinks`: `git ls-tree -r -z` + `git cat-file --batch` through the linear readers of `src/shared/treeLinks.ts` — paths and targets as bytes, ≤ 4096 bytes kept per target, the listing stops after 20 001 links; `checkTreeLinks`, the ONE rule shared with the project server's pull: absolute, empty, too long, *(round 5)* a part of its name or of its target over 255 bytes (NAME_MAX of Linux / macOS, refused before any Unicode normalization), leaving the project once resolved through the tree's own links in every way a platform may — e.g. `d -> .` + `y -> d/d/d/../../..` —, or named like another link apart from letter case / Unicode form (*round 4*: `X -> .` + `x -> sub` no longer hides `X/X/../..`) → 400 naming the link, D7; a tree with more than 20 000 links or more than 1 000 000 resolution steps → 400 as a whole — the check of the verifier's 633-byte bundle with 101 links that stalled the event loop for 14 s takes ~5 ms; *(round 5)* folding a name part costs of that budget, its length in bytes when it needs Unicode normalization, *(round 6)* one step per 8 bytes when ASCII, so 20 000 links with long ASCII names still import), and only then `git reset --hard <sha>` checks it out; `.hlg` must be a regular file at the root, `origin` removed, `refs/remotes/github/<b>` set; nothing left behind on failure). The checks after the clone are `verifyAndCheckout`, shared with a template (fsck, the commit, a `beforeCheckout` hook, the links, the checkout — through a `watchCheckout` hook that gives `git reset --hard` the signal to stop it with —, `.hlg`; the caller words the refusals: import 400 `bad-request`, template 422 `template-invalid`). `setTracking`; `streamGit` (a git's stdout to a reader, bounded, stoppable by a signal) |
| `templates.ts` | *(spec §13.8 New project from a template)* `cloneTemplate` (the URL again by `templateRepoProblem`, the branch by `isValidBranchName`; every git with `gitBaseEnv` — PATH only, no global / system configuration, `HOME=/nonexistent` — and `templateGitConfig`: the job's safety configuration plus `core.askPass=`, `fetch.fsckObjects`, `transfer.bundleURI=false`, `submodule.recurse=false`, `core.protectNTFS` / `protectHFS`, no auto gc / maintenance, `http.lowSpeedLimit=1024` / `lowSpeedTime=60`; `git clone --quiet --no-checkout --single-branch --no-tags [--branch <b>]` watched every `watchIntervalMs` — past `maxRepoBytes` git is killed —, HEAD a usable branch, `count-objects` ≤ 200 000 objects / 512 MiB, `verifyAndCheckout` with the tree limits (`ls-tree -r -t -l -z`: ≤ 50 000 files and folders — every path a folder is checked out at —, ≤ 1 GiB of blobs) and the checkout watched like the download (`watchedCheckout`: `watchFolder` over `checkoutCaps` — ≤ 1.5 GiB and ≤ 50 000 + `CHECKOUT_EXTRA_INODES` inodes added, the template's own `.gitattributes` can write a file far larger than its blob — and measured once more after git ends), `.hlg` a regular file ≤ 1 MiB that parses without an error, `git remote remove origin`; all within 5 minutes; refusals 400 / 409 `not-a-project` / 413 `template-too-large` / 422 `template-invalid` / 502 `template-unavailable` / 503 (stopped) / 504 `timeout` / 507 `full`, the folder removed), `applyTemplateHlg` (`name` ← the title or the slug, `description` ← the dialog's when not blank; rewritten and committed alone — "halugraph: new project <slug> from the template <id>" — as the workspace user, hooks off, only when that changed something), `TEMPLATE_LIMITS`, `classifyCloneFailure`, `watchFolder` (the watchdog: `walkUsage` every `intervalMs`, one walk at a time, aborts its signal past `maxBytes` / `maxInodes` or with the outer signal) |
| `gitExec.ts` | `runGit` / `spawnGit` (stdin a pipe with `stdin: true`): fixed argv, no shell, no prompt, `GIT_DIR` & co. removed, its own process group; `killGit` (a timeout, an aborted bundle or an aborted `signal` — `GitRunResult.aborted` — ends git and everything it started) |
| `home.ts` | `seedHome` (first start: the skeleton into an empty home, `~/.gitconfig` with the name or login and `user.email` (`workspaceEmail`: `<id>+<login>@users.noreply.github.com` for a GitHub user; `<login>@<public host>`, e.g. `alice@halugraph.com`, for a password user — an id above 2^50, `isPasswordUserId` — whose host is the supervisor's `--public-host`, else (`emailHostOf(publicOrigin)`) learnt at the first project start: `seedHome` then reports `needsEmailHost` and the supervisor calls `seedGitConfig` before that project server starts, one at a time, a failure logged and tried again at the next start) — written with `git config --file` into a temporary file, then hard-linked into place so an existing `.gitconfig` is never replaced —, `~/projects/`: a folder or a link to one inside the home; anything else there — a file, a dangling link, a link out of the home or to the home — is moved aside to `~/projects.broken-<yyyymmddThhmmssZ>[-n]` and a new folder made, so the supervisor always starts and the user keeps a terminal), `parseIdentity`, `identityFromEnv`, `parseHostName`, `supervisorPublicHost` (wsd's `--public-host` with `auth: password`: the host of `public_url`) |
| `usage.ts` | `walkUsage(root, seen)` (st_blocks × 512, each inode once, symlinks not followed, iterative) and `CachedMeasure` (at most every 10 min, one run shared) — also the plain-dir usage of `local.ts` |
| `children.ts` | `readJsonLine` (the first JSON-object line of a child's stdout; non-JSON lines skipped; timeout / abort / byte limit), `waitForExit`, `treeOf`, `killTree` (session, group and descendants; `taskkill /T /F` on Windows) |
| `proxy.ts` | `proxyHttp` (streaming both ways, abort propagation, 502 JSON when unreachable) and `proxyUpgrade` (the upstream's 101 passed on verbatim, then the two sockets piped; a refusal passed on and closed); hop-by-hop headers and the key are never forwarded; `Host: 127.0.0.1:<port>` |
| `client.ts` | `createSupervisorClient({host, port, key})` → `SupervisorClient`; `SupervisorError(status, message, code?, hint?, running?, pid?)` |
| `testFakes.ts` | test-only: `writeFakeProjectServer(dir)` (a plain-Node stand-in for `project-server`, markers in the project root change its behaviour; see its header) |

## The control API

Every request (upgrades included) needs `x-halugraph-workspace-key`; a wrong, missing or repeated header →
403 `Connection: close`, before routing. Errors are `{error, hint?, code?}` (+ `running` / `pid`).

Request targets are never normalised (spec §13.1): a target under `/p/` or `/pv/` is proxied verbatim when its
slug part is a slug, else 400 (never parsed into a control path: `/pv/demo\..\..\control\projects`); a control
route is matched on the raw path, and a backslash, a `%`-escape, a `#`, an empty or a dot segment in it, or an
absolute-form target, is 400 (the query may hold escapes: branch names).

Bundles of a pull or an import are saved to a private folder on the home volume, `~/.halugraph-tmp/bundle-XXXXXX/`
(0700; never the `/tmp` tmpfs, which is smaller than a bundle may be; a link or a file in its place is moved
aside to `~/.halugraph-tmp.broken-<stamp>`), removed before the answer, and swept at the next start after a
crash; a full volume while saving → 507 `full`.

| route | does |
|---|---|
| `GET /control/projects` | `{projects: SupervisorProject[]}` (running ones with `port`, `previewPort`, `terminalToken`, `startedAt`) |
| `POST /control/projects {slug, name?, description?}` | init in-process → `SupervisorProject`; 409 `exists` |
| `POST /control/projects/template {slug, name?, description?, template: {id, url, branch?, insecureHttp?}}` | *(spec §13.8)* the request checked again (400 `bad-request`: slug, name ≤ 200, description ≤ 10 000, the template's id, URL — https://, http:// only with `insecureHttp` on a loopback host — and branch) → under the slug's lock `ProjectDirs.createFromTemplate` → `SupervisorProject`; 409 `exists` / `not-a-project`, 413 `template-too-large`, 422 `template-invalid`, 502 `template-unavailable`, 503 (shutting down), 504 `timeout`, 507 `full` — nothing is left behind. While it runs its name is taken: a create, an import, a rename to or from it and a second clone into it answer 409 `exists` ("… is being made from a template") at once instead of waiting behind the clone's lock. An older supervisor has no such route: its `GET /control/projects/<slug>` matches the path → 405 without a code (the gateway's `outdated`) |
| `POST /control/projects/import?slug=&branch=` | body = the bundle (≤ 2 GiB, saved to `~/.halugraph-tmp`, removed afterwards) → clone into a staging folder (`cloneBundle`: every object fsck-checked and every symbolic link checked before the checkout) → renamed into place → `SupervisorProject`; 409 `not-a-project` / `exists`; 400 bad bundle (unreadable, no such branch, an object `git fsck --strict` refuses, or a symbolic link that is absolute or leaves the project — named in the error); 507 `full` — nothing is left behind |
| `GET /control/projects/<slug>` | `SupervisorProject`; 404 |
| `POST /control/projects/<slug>/rename {to}` | stops its server first; 409 `exists` / `running-elsewhere` |
| `POST /control/projects/<slug>/trash` | stops its server first → `{trashedAs}` |
| `POST /control/projects/<slug>/start` | `SupervisorStartOptions` (+ optional `maxRunningProjects`, see below; *(auth: password)* `push` / `hosted.push` = `workspace` passed on to the project server) → `SupervisorProject`; idempotent while running; a password user's first `~/.gitconfig` is written before the server starts; 409 `too-many-projects` / `running-elsewhere`; 500 `start-failed` |
| `POST /control/projects/<slug>/stop` | `{ok:true}`; idempotent |
| `GET /control/projects/<slug>/git` | the project server's `GET /api/git/remote` (shape-checked); 409 `not-running` |
| `POST /control/projects/<slug>/bundle {branch}` | `application/x-git-bundle` stream; 404 no such branch; cut off (connection destroyed) above the limit |
| `POST /control/projects/<slug>/pull?branch=` | body = the bundle (saved to `~/.halugraph-tmp`) → the project server's `POST /api/git/pull {bundle, branch}` → polls its operation → `GitPullResult`, or 409 with the operation's `GitErrorCode`; the temp bundle is gone before the answer; 409 `not-running`; 507 `full` |
| `POST /control/projects/<slug>/tracking {branch, sha}` | `git update-ref refs/remotes/github/<branch> <sha>` |
| `GET /control/activity` | `SupervisorActivity`: each running server's `GET /api/activity` (5 s, ≤ 64 KiB, invalid answers left out) and `lastActivityAt` = max(own create / import / rename / trash / empty, `lastIoAt`, `lastAgentActivityAt`, now while a compile is active) |
| `GET /control/usage` | per project `bytes` (the whole folder) and `compilesBytes` (`agents/compiles`, only when it resolves inside the project), `trashBytes`, `measuredAt`; at most every 10 min |
| `POST /control/trash/empty`, `POST /control/shutdown` | `{ok:true}` |
| `/p/<slug>/…`, `/pv/<slug>/…` | the proxy (the rest of the target verbatim); 503 `not-running`; 400 when the slug part is no slug; upgrades only under `/p/` |

## `halugraph-cloud workspace` flags

`--listen <host:port>` (default `0.0.0.0:7070`), `--key-file <f>` (default `/run/halugraph/workspace.key`; the key
is never read from the environment), `--home <dir>` (default `$HOME`), `--max-running-projects <n>` (default 4),
`--user-id <id> --login <login> [--name <name>]` (else `HALUGRAPH_USER_ID` / `_LOGIN` / `_NAME`; for the first
`.gitconfig`), `--public-host <host>` (*auth: password*: the host of a password user's `user.email`
`<login>@<host>` — id 2^50 + n —, e.g. `halugraph.com`; checked by `parseHostName`; without it the host comes from
the first project start's `publicOrigin` and the `.gitconfig` is written then; ignored for a GitHub user), `--skel <dir>` / `--no-skel` (default `/etc/skel` on Linux), `--exit-with-stdin` (stop when the
parent's pipe ends — the process backend; never in Docker, where stdin is `/dev/null`).

## `../wsd/local.ts` — the process backend's wsd

`createLocalWsd({config, clock, log, githubApp?, command?, env?})` → `LocalWsd` (`WsdApi` + `shutdown()`).
Supervisors are children (with `auth: password` given `--public-host <host of public_url>`) with HOME = `data_dir/homes/<id>/` and a fresh 0600 key in `data_dir/run/<id>/` per start,
an **allow-listed environment** (`CHILD_ENV_ALLOWLIST`: no `HALUGRAPH_DEV_*` secret, no token reaches a workspace;
a workspace — never a job — also gets `WORKSPACE_ENV_PASSTHROUGH`: `HALUGRAPH_AGENT_PATH` and the `HLG_FAKE_*`
variables of `e2e/fake-agents`, so an e2e run gives its project servers the fake agent CLIs instead of the
machine's real ones) and `--exit-with-stdin`; `stopWorkspace` = SIGTERM, ≤ 10 s, then the tree. `usage` = a walk of the home, ≤ every
10 min, totals from the quota (inodes `quota / 8192`). `job`: `verifyUserCanPush` → `installationToken` (the wsd
area's `createGithubApp`, key in `HALUGRAPH_DEV_GITHUB_APP_KEY`) → `halugraph-cloud job --work-dir <temp>` with the
`JobWireRequest` line (+ the bundle) on stdin (`writeJobInput` / `readJobOutput` of `../job/protocol.ts`); the
request is checked like wsd's (`sourceBranch` — "Push as a new branch" — for a push only and a valid branch name,
passed on the job line only when given); the outcome is `jobOutcomeOf` (an import of branch `''` names the default
branch the job found; a pull / import naming no or another branch fails and its bundle is dropped); one job per
user, `capacity.max_concurrent_jobs` overall (`busy`); 10 min; the token is revoked and the folder removed once the
job ended and its bundle was read. `grow` is a no-op, `firewallCheck` ok.

## Tests

```bash
npx vitest run src/cloud/workspace src/cloud/wsd/local.test.ts
```

* `supervisor.test.ts` — the key check (also upgrades, the proxy, a repeated header), every control route, the
  proxy (Host rewrite, no key forwarded, 20 MB streamed upload, abort propagation, a 2 MiB WebSocket pipe), limits
  and concurrency, the terminal 409, a stuck start, tree kill, activity aggregation, git / pull / bundle / import /
  tracking, usage caching, shutdown — against fake project servers (`testFakes.ts`); raw request targets (a
  `\..\` or a non-slug after `/p/` / `/pv/` never reaches `/control`), `saveBody` (a write error while it waits
  for drain, an open failure while the body is still arriving, ENOSPC → 507), bundles in `~/.halugraph-tmp`, a
  planted link refused by the import route, and start-up (a purge that never ends does not delay readiness;
  staging folders (also `.template-*`) and old bundles swept, links and other names kept; a broken `~/projects` moved
  aside); *(templates, spec §13.8)* the template route against a real anonymous git server: the answer, the history,
  no remote, every 400, each refusal's status and code with nothing left, the 5-minute budget (a server that never
  answers, git killed), a shutdown during a clone (git killed, the staging folder gone before `close()` resolves), an
  older route set's 405 without a code; *(auth:
  password)* `push` reaches the project server's spec (top level and in `hosted`; a bad or contradicting one → 400),
  a password user's `.gitconfig` (`<login>@<public host>`) at the first project start — concurrent starts, an
  existing one kept, a home it cannot be written to (logged, the start still succeeds, tried again).
* `supervisor.real.test.ts` — **real** project servers in temp homes (through a tsx launcher, so it does not need
  the gateway's `cli.ts`): hosted `ProjectInfo`, the UI WebSocket and the terminal token through the proxy, a
  terminal ended with its server (ps), activity, git, a bundle → bare repository → pull round trip, the 409 of a
  project started with the `halugraph` CLI, rename / trash of a running server, nothing left after close (ps);
  *(auth: password)* `push: workspace` → `ProjectInfo.hosted.push` and `POST /api/git/remote` adds the remote the
  user names (without it: 409 `no-target`).
* `client.test.ts` — every route against the real supervisor, and a hostile supervisor (invalid shapes, non-JSON,
  oversized answers and headers, timeouts, a refused connection, oversized / cut / cancelled bundles);
  `createFromTemplate`: path and body, at least 7 minutes, local refusals never sent, codes kept, 405 without one.
* `templates.test.ts` — *(spec §13.8)* `cloneTemplate` against a real git over `startAnonymousGitServer`: history,
  default and configured branch, no tags, no remote; a hostile git configuration of the caller (`insteadOf`, a proxy,
  a credential helper, hooks, `core.fsmonitor`, a smudge filter the template's `.gitattributes` names,
  `GIT_CONFIG_PARAMETERS`) changes nothing; submodules never fetched; not a project (no `.hlg`, a link, a folder, a
  YAML error, too large); refused links; every size limit (objects, entries, blob bytes, repository bytes, the
  watchdog on a throttled download); the budget (a server that never answers); a signal; unreachable / missing
  repository / missing branch; an empty repository or a tag; URLs refused before git runs — each refusal leaves
  nothing and no git process. `applyTemplateHlg`: name / description rules, other keys kept, one commit of `.hlg` as
  the user (or `halugraph@localhost`), no commit when nothing changes, the user's hooks never run.
* `projects`, `gitOps`, `gitExec`, `home`, `usage`, `children`, `protocol`, `projectServer`, `proxy`, `runner` — unit
  tests (symlinks out of the home, corrupt bundles, a bundle with a bad-date commit that git 2.43 clones unchecked —
  refused by the fsck, mutation-checked, also through the import route —, symbolic links of an imported tree
  (the planted `build/latest/k → ~/.claude/.credentials.json`, absolute targets, escapes through other links of
  the tree, loops; links inside the project kept), a trash that is a link to the home or elsewhere, a file or a
  dangling link (nothing deleted), a `~/projects` that is a file or a link out of the home (moved aside), a `.hlg` symlink, `+main`, a git alias outliving a timeout,
  hop-by-hop headers, starts in flight against the limit, seeded random trees and JSON).
* `../wsd/local.test.ts` — real supervisors (tsx launcher), a fake GitHub App and a fake job: keys and their mode,
  shared starts, two users, the environment allow-list (`/proc/<pid>/environ`), stop / stopAll / shutdown with no
  process left, a supervisor ending with a SIGKILLed gateway, usage, push / pull / import plumbing (the token only on
  the job's stdin, revoked afterwards; `sourceBranch` on the job line only when given; the default branch of an
  import as `outcome.branch`, no branch → a failure), verification first, `busy`, abort; `HALUGRAPH_AGENT_PATH` and
  the fake agents' variables reach a workspace (`/proc/<pid>/environ`), never a job.

POSIX only: cloud mode is Linux-only (spec §13); the tests are `describe.skipIf(win32)` with that reason in the
title, and `cloudPlatformProblem` is tested on every OS. Children are killed in `afterEach` and every suite
checks `/proc` for leftovers.
