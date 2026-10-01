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
| `protocol.ts` | wire rules shared by supervisor, client and `local.ts`: `keyMatches` (constant-time, SHA-256 of both), `isValidWorkspaceKey`, `parseListen`, trash names (`trashEntryName` / `parseTrashEntryName`), limits (`MAX_BUNDLE_BYTES` 2 GiB, `USAGE_MAX_AGE_MS` 10 min, `TRASH_KEEP_MS` 7 days), and the shape checks of every untrusted answer (`asSupervisorProject`, `asActivityResponse`, `asSupervisorActivity`, `asSupervisorUsage`, `asGitRemoteInfo`, `asGitPullResult`, `asGitOperation`) and of the start options (`asStartOptions`) — they never throw |
| `supervisor.ts` | `startSupervisor(o)` → `{port, close(), closed}` and `runSupervisor(argv)` (the CLI: flags below; prints `{"ready":{"port":N}}` first; SIGTERM / SIGINT / `POST /control/shutdown` / the end of stdin with `--exit-with-stdin` → every project server stopped in parallel, then exit) |
| `runner.ts` | `ProjectRunner`: project servers as children (`cloudCommand(['project-server', spec, '--exit-with-stdin'])`, own process group, cwd = the project), the ready line, the limit (409 `too-many-projects` with `running`), the terminal check (409 `running-elsewhere` with `pid`), stop = `POST /api/shutdown` ≤ 3 s, then the whole tree (collected before the shutdown) |
| `projectServer.ts` | `runProjectServer(argv)`: reads the spec (`ProjectServerSpec`, checked), `startServer({root, host:'127.0.0.1', port:0, previewPort:0, open:false, uiDir:null, allowOrigins:[publicOrigin], maxAttachmentMb, hosted})`, prints `{"ready":{"port","previewPort","terminalToken"}}`; `{"alreadyRunning":{"pid","url"}}` + exit 3 when a server runs for the project; `{"error":{…}}` + exit 1 otherwise |
| `projects.ts` | `ProjectDirs`: discovery (`~/projects/*/` with a `.hlg`; a symlinked folder only when its real path is inside the real home), create (`initProject` into a staging folder, renamed into place), rename, trash (`-2`, `-3` … for two trashes in one second), purge (> 7 days, by name, else mtime), empty; `ProjectError(status, message, code, hint)` |
| `gitOps.ts` | `branchCommit`, `openBundle` (`git bundle create --quiet - refs/heads/<b>`), `cloneBundle` (import: `git clone --single-branch --branch <b>` with `transfer.fsckObjects`, `.hlg` must be a regular file at the root, `origin` removed, `refs/remotes/github/<b>` set; nothing left behind on failure), `setTracking` |
| `gitExec.ts` | `runGit` / `spawnGit`: fixed argv, no shell, no prompt, `GIT_DIR` & co. removed, its own process group; `killGit` (a timeout or an aborted bundle ends git and everything it started) |
| `home.ts` | `seedHome` (first start: the skeleton into an empty home, `~/.gitconfig` with the name or login and `<id>+<login>@users.noreply.github.com` — written with `git config --file`, never by hand —, `~/projects/`, which must resolve inside the home), `parseIdentity`, `identityFromEnv` |
| `usage.ts` | `walkUsage(root, seen)` (st_blocks × 512, each inode once, symlinks not followed, iterative) and `CachedMeasure` (at most every 10 min, one run shared) — also the plain-dir usage of `local.ts` |
| `children.ts` | `readJsonLine` (the first JSON-object line of a child's stdout; non-JSON lines skipped; timeout / abort / byte limit), `waitForExit`, `treeOf`, `killTree` (session, group and descendants; `taskkill /T /F` on Windows) |
| `proxy.ts` | `proxyHttp` (streaming both ways, abort propagation, 502 JSON when unreachable) and `proxyUpgrade` (the upstream's 101 passed on verbatim, then the two sockets piped; a refusal passed on and closed); hop-by-hop headers and the key are never forwarded; `Host: 127.0.0.1:<port>` |
| `client.ts` | `createSupervisorClient({host, port, key})` → `SupervisorClient`; `SupervisorError(status, message, code?, hint?, running?, pid?)` |
| `testFakes.ts` | test-only: `writeFakeProjectServer(dir)` (a plain-Node stand-in for `project-server`, markers in the project root change its behaviour; see its header) |

## The control API

Every request (upgrades included) needs `x-halugraph-workspace-key`; a wrong, missing or repeated header →
403 `Connection: close`, before routing. Errors are `{error, hint?, code?}` (+ `running` / `pid`).

| route | does |
|---|---|
| `GET /control/projects` | `{projects: SupervisorProject[]}` (running ones with `port`, `previewPort`, `terminalToken`, `startedAt`) |
| `POST /control/projects {slug, name?, description?}` | init in-process → `SupervisorProject`; 409 `exists` |
| `POST /control/projects/import?slug=&branch=` | body = the bundle (≤ 2 GiB, saved to a private temp folder) → clone → `SupervisorProject`; 409 `not-a-project` / `exists`; 400 bad bundle |
| `GET /control/projects/<slug>` | `SupervisorProject`; 404 |
| `POST /control/projects/<slug>/rename {to}` | stops its server first; 409 `exists` / `running-elsewhere` |
| `POST /control/projects/<slug>/trash` | stops its server first → `{trashedAs}` |
| `POST /control/projects/<slug>/start` | `SupervisorStartOptions` (+ optional `maxRunningProjects`, see below) → `SupervisorProject`; idempotent while running; 409 `too-many-projects` / `running-elsewhere`; 500 `start-failed` |
| `POST /control/projects/<slug>/stop` | `{ok:true}`; idempotent |
| `GET /control/projects/<slug>/git` | the project server's `GET /api/git/remote` (shape-checked); 409 `not-running` |
| `POST /control/projects/<slug>/bundle {branch}` | `application/x-git-bundle` stream; 404 no such branch; cut off (connection destroyed) above the limit |
| `POST /control/projects/<slug>/pull?branch=` | body = the bundle → the project server's `POST /api/git/pull {bundle, branch}` → polls its operation → `GitPullResult`, or 409 with the operation's `GitErrorCode`; the temp bundle is gone before the answer; 409 `not-running` |
| `POST /control/projects/<slug>/tracking {branch, sha}` | `git update-ref refs/remotes/github/<branch> <sha>` |
| `GET /control/activity` | `SupervisorActivity`: each running server's `GET /api/activity` (5 s, ≤ 64 KiB, invalid answers left out) and `lastActivityAt` = max(own create / import / rename / trash / empty, `lastIoAt`, `lastAgentActivityAt`, now while a compile is active) |
| `GET /control/usage` | per project `bytes` (the whole folder) and `compilesBytes` (`agents/compiles`, only when it resolves inside the project), `trashBytes`, `measuredAt`; at most every 10 min |
| `POST /control/trash/empty`, `POST /control/shutdown` | `{ok:true}` |
| `/p/<slug>/…`, `/pv/<slug>/…` | the proxy; 503 `not-running`; upgrades only under `/p/` |

## `halugraph-cloud workspace` flags

`--listen <host:port>` (default `0.0.0.0:7070`), `--key-file <f>` (default `/run/halugraph/workspace.key`; the key
is never read from the environment), `--home <dir>` (default `$HOME`), `--max-running-projects <n>` (default 4),
`--user-id <id> --login <login> [--name <name>]` (else `HALUGRAPH_USER_ID` / `_LOGIN` / `_NAME`; for the first
`.gitconfig`), `--skel <dir>` / `--no-skel` (default `/etc/skel` on Linux), `--exit-with-stdin` (stop when the
parent's pipe ends — the process backend; never in Docker, where stdin is `/dev/null`).

## `../wsd/local.ts` — the process backend's wsd

`createLocalWsd({config, clock, log, githubApp?, command?, env?})` → `LocalWsd` (`WsdApi` + `shutdown()`).
Supervisors are children with HOME = `data_dir/homes/<id>/` and a fresh 0600 key in `data_dir/run/<id>/` per start,
an **allow-listed environment** (`CHILD_ENV_ALLOWLIST`: no `HALUGRAPH_DEV_*` secret, no token reaches a workspace)
and `--exit-with-stdin`; `stopWorkspace` = SIGTERM, ≤ 10 s, then the tree. `usage` = a walk of the home, ≤ every
10 min, totals from the quota (inodes `quota / 8192`). `job`: `verifyUserCanPush` → `installationToken` (the wsd
area's `createGithubApp`, key in `HALUGRAPH_DEV_GITHUB_APP_KEY`) → `halugraph-cloud job --work-dir <temp>` with the
`JobWireRequest` line (+ the bundle) on stdin (`writeJobInput` / `readJobOutput` of `../job/protocol.ts`); one job
per user, `capacity.max_concurrent_jobs` overall (`busy`); 10 min; the token is revoked and the folder removed once
the job ended and its bundle was read. `grow` is a no-op, `firewallCheck` ok.

## Tests

```bash
npx vitest run src/cloud/workspace src/cloud/wsd/local.test.ts
```

* `supervisor.test.ts` — the key check (also upgrades, the proxy, a repeated header), every control route, the
  proxy (Host rewrite, no key forwarded, 20 MB streamed upload, abort propagation, a 2 MiB WebSocket pipe), limits
  and concurrency, the terminal 409, a stuck start, tree kill, activity aggregation, git / pull / bundle / import /
  tracking, usage caching, shutdown — against fake project servers (`testFakes.ts`).
* `supervisor.real.test.ts` — **real** project servers in temp homes (through a tsx launcher, so it does not need
  the gateway's `cli.ts`): hosted `ProjectInfo`, the UI WebSocket and the terminal token through the proxy, a
  terminal ended with its server (ps), activity, git, a bundle → bare repository → pull round trip, the 409 of a
  project started with the `halugraph` CLI, rename / trash of a running server, nothing left after close (ps).
* `client.test.ts` — every route against the real supervisor, and a hostile supervisor (invalid shapes, non-JSON,
  oversized answers and headers, timeouts, a refused connection, oversized / cut / cancelled bundles).
* `projects`, `gitOps`, `gitExec`, `home`, `usage`, `children`, `protocol`, `projectServer`, `proxy`, `runner` — unit
  tests (symlinks out of the home, corrupt bundles, a `.hlg` symlink, `+main`, a git alias outliving a timeout,
  hop-by-hop headers, starts in flight against the limit, seeded random trees and JSON).
* `../wsd/local.test.ts` — real supervisors (tsx launcher), a fake GitHub App and a fake job: keys and their mode,
  shared starts, two users, the environment allow-list (`/proc/<pid>/environ`), stop / stopAll / shutdown with no
  process left, a supervisor ending with a SIGKILLed gateway, usage, push / pull / import plumbing (the token only on
  the job's stdin, revoked afterwards), verification first, `busy`, abort.

POSIX only: cloud mode is Linux-only (spec §13); the tests are `describe.skipIf(win32)` with that reason in the
title, and `cloudPlatformProblem` is tested on every OS. Children are killed in `afterEach` and every suite
checks `/proc` for leftovers.
