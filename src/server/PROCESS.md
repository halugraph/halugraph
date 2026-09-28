# PROCESS.md — how work on the server is done (`src/server`)

Follows the repo-wide [`../../PROCESS.md`](../../PROCESS.md). [`README.md`](README.md) says what the
modules do; [`AGENTS.md`](AGENTS.md) lists the hard rules. This file is the working loop, the testing
techniques that proved their worth here, and the review checklist.

## Loop for every change

1. **Spec check.** `docs/spec.md` §2 / §5 / §6 / §8 and `src/shared/api.ts` are binding. If behaviour
   must deviate, write it down (module header + README) and hand the spec line to the coordinator.
2. **Red.** Write the failing test in the module's sibling `*.test.ts`. Cover: the happy path; empty and
   malformed input; invalid names (`''`, `../x`, `/abs`, `a/../../b`, `with space`, `ünicode`,
   `__proto__`); project roots with spaces and unicode; nested folders; both extensions; concurrency
   (`Promise.all` of the same operation); idempotency (run twice); timeouts. Watch it fail for the
   right reason.
3. **Green.** Implement with the existing machinery: `entityFile` / `safeJoin` for paths, `atomicWrite`,
   `Mutex` for serialization, `StoreError` for user-facing failures.
4. **Mutation check.** Temporarily break the fix (copy the file to your scratch dir first — never use git
   for this, other engineers share the working tree) and confirm a test fails; restore the file.
5. **Verify.**
   ```bash
   npx vitest run src/server client                                                               # ≈ 30 s
   npx tsc --noEmit -p tsconfig.json --noUnusedLocals --noUnusedParameters 2>&1 | grep src/server  # empty
   npx playwright test e2e/smoke.spec.ts          # needs globalSetup (e2e/README.md) or VIBEGRAPH_E2E_UI_DIR
   ```
   `client/` is not in the root tsconfig's `include`; typecheck `client/*.test.ts` with a scratch
   tsconfig that extends the root one and includes it. For timing-sensitive changes (watcher, locks,
   liveness, long polls, WebSocket coalescing) also run the suite 3–5× in a row and once as part of the
   full node project (`npx vitest run --project node`) to catch flakiness under load.
6. **Docs.** Module header, `README.md` (behaviour, codes, tables), `AGENTS.md` (rules); hand the
   CHANGELOG / spec lines to the coordinator.

## Test techniques

* **Real everything.** Real temp folders (`fs.mkdtemp(os.tmpdir())`, `realpathSync`'d because git and
  chokidar report resolved paths), real git, real chokidar, real HTTP servers on port 0. Mocks hide the
  bugs that matter here (lock files, rename semantics, inotify quirks).
* **Deterministic git.** Each git-using test file builds an env with `GIT_CONFIG_GLOBAL` = an empty temp
  file, `GIT_CONFIG_NOSYSTEM=1`, `HOME` = temp, `GIT_CEILING_DIRECTORIES` = `os.tmpdir()`, and without
  `GIT_AUTHOR_*` / `GIT_COMMITTER_*` / `GIT_DIR`. Pass it with `new Git(root, { env })` or
  `initProject(root, { git: { env } })`. Identity tests write `[user]` into that temp config.
* **Private parents.** When a test asserts that nothing was created outside the project, nest the
  project in its own temp folder and list *that* — `/tmp` itself is shared with parallel tests.
* **Polling, not sleeping.** `waitFor(predicate)` with a generous timeout (8 s) instead of fixed sleeps.
* **Barrier events for "nothing happened".** To prove the watcher did *not* report something, trigger an
  external change to a sentinel file afterwards and wait for *its* event; everything earlier has been
  delivered by then (see `harness().barrier()` in `watcher.test.ts`).
* **Injectable time.** `ProjectStore({ clock })` for the echo window, `CompileManager({ clock })` and
  `request(graph, now)` for ids and timestamps.
* **Dead pids / closed ports.** Spawn `node -e ''` and wait for exit to get a dead pid; bind port 0 and
  close it to get a closed port; a server that never answers tests the liveness timeout.
* **Bundle check.** `paths.test.ts` bundles a tiny entry with esbuild into `<tmp>/dist/server/cli.mjs`
  and runs it with node, proving `findTemplatesDir` works from the shipped layout.
* **Hung processes.** A fake `git` shell script that sleeps proves the per-call timeout.
* **Repository states, not just contents.** Build the state with raw git in the test (a conflicting
  merge, a parent repository whose `.gitignore` says `*`, a failing `pre-commit` hook) and then call the
  wrapper. Before writing wrapper code, try the exact git command in a scratch repository — git's
  behaviour (exit codes, refusals like "cannot do a partial commit during a merge") is the spec.
* **Races by construction.** To test "X arrives while Y is in progress", start Y without awaiting it
  (make it slow: a build of a few hundred files), call X in the same tick, then await both and assert
  one consistent end state (record, `compile.json` and `build/latest` agree).
* **Permission failures.** `chmod 0555` a folder to make a copy fail (skip when running as root) and
  assert the state machine recovers (the compile stays running and cancellable).
* **Fake timers for the bridge.** `vi.useFakeTimers()` + `advanceTimersByTimeAsync` for wait / dialog
  timeouts and the 90 s / 10 s presence rules; `vi.getTimerCount()` proves `dispose()` leaves no timer.
  "Still pending" = `Promise.race([p, setImmediate-resolved 'pending'])`.
* **supertest on a listening server.** `http.createServer(createApp(ctx)).listen(0)` and
  `request(server)`, so the Host / Origin checks see the real port (`security.port` returns it).
* **Connections we control.** Long-poll tests use a raw `http.request`, wait until `bridge.waiting === 1`,
  then `req.destroy()` and assert the waiter is gone and the next event stays queued. Traversal tests
  use raw `http.get` with un-normalized paths (`../`, `%2e%2e`, `%5c`, `%00`, double-encoding) and a
  marker file outside the build folder.
* **Real processes for the CLI.** `node --import tsx src/server/cli.ts … --port 0 --no-open` with a temp
  `VIBEGRAPH_HOME` and git environment; parse `listening on <url>`; assert exact printed lines, exit codes
  (0 / 1 / 3) and that SIGTERM / `stop` / `POST /api/shutdown` remove instance.json. Parsing and `init`
  run in-process via `main(argv, io)` with a capturing `io`.
* **The shipped layout.** `scripts.test.ts` bundles with `scripts/build.mjs --server-only --outdir` into a
  temp `<app>/dist`, copies `bin/` and `templates/project` next to it (no `node_modules` anywhere above)
  and runs a whole server from it; it also drives `scripts/dev.mjs` through the real Vite proxy.
* **The real agent client.** `client/client.integration.test.ts` starts `startServer()` in-process and
  runs the project's own `tools/cmd/vibegraph-client` (python3, unix socket) for every command, incl. a
  scripted fake agent for the compile loop and a `wait` killed with SIGKILL mid-flight.
* **Leaked handles show up as a lingering process.** Run the code under test in a child process
  (`node --import tsx --input-type=module -e "…"`), print a marker after `close()` and assert the process
  exits on its own within a moment. In-process checks miss it, and the CLI's 2 s force-exit hides it.
  `process.getActiveResourcesInfo()` in a scratch script names the culprit (`Timeout`, `TCPServerWrap`…).
* **Signals like a terminal sends them.** Spawn with `detached: true` (own process group) and
  `process.kill(-pid, 'SIGINT')`: every process in the group gets it, and wrappers forward it again. A
  single `child.kill()` never exercises that doubled delivery. Kill the group in `afterAll`.
* **Fail-closed checks against dead connections.** Destroy the request's socket inside the handler and
  call the check again on `setImmediate`: properties like `localPort` / `remoteAddress` vanish.
* **Windows command lines from WSL without side effects.** To see what cmd.exe receives, run the chosen
  command with `echo` in place of `start` (`/mnt/c/Windows/System32/cmd.exe /c echo …`) — no browser
  opens, and the printed line shows the quoting WSL interop applied.
* **Harness code is code.** The Playwright helpers (`e2e/project.ts`) have their own vitest file
  (`e2e-project.test.ts`) including the failure paths (early exit, start timeout → process killed, temp
  folder removed).

## Mutation checks done so far

Each of these was reverted temporarily and made at least one test fail:

| mutation | caught by |
|---|---|
| `commit` / `add` without the `-- .` pathspec | git: nested project test |
| socket rule `<` instead of `<=` 100 bytes | instance: boundary test |
| save skips request validation | store: 5 tests |
| restart recovery disabled | compiles: 2 tests |
| `build/latest` not swapped out | compiles: 2 tests |
| template writes without exclusive create | templates: 2 tests |
| liveness ignores the pid | instance: 5 tests |
| watcher echo suppression disabled | watcher: echo test |
| commit always with `-- .` (also at the top level) | git: merge-in-progress + full-history tests |
| `EMAIL` ignored by the identity fallback | git: EMAIL test |
| ignored parent repository not detected by init | init: dotfiles-parent test |
| re-init always commits | init: pending-changes test |
| blocked template folder rethrows | templates: blocked-folder test |
| save skips the folder-in-the-way check | store: save 409 test |
| cancel ignores a finishing `done` | compiles: cancel-during-copy test |
| finishing guard never cleared | compiles: failed-copy test (and the suite hangs) |
| bridge ignores `alive()` at delivery | bridge: 2 tests (dead waiter skipped, event kept) |
| answer with no live waiter queues no event | bridge: 4 tests |
| end of a wait does not refresh `lastSeen` | bridge: presence flicker test |
| wait handler without cancel-on-close | http: disconnected wait test |
| cancel keeps the undelivered compile event | http: cancel test |
| `compile/start` skips the status sync | http: lifecycle test |
| WebSocket state not throttled | ws: 2 tests |
| Host check skipped | security: 2 tests |
| `close()` without `bridge.shutdown()` | server: close test (the wait gets no shutdown event) |
| watcher echo re-check disabled | watcher: 50 ms throttle test |
| watcher-ready wait via `Promise.race` with a plain sleep (the original code) | server: process-exits-after-close test |
| duplicate-signal window 0 (every second signal forces) | scripts: dev.mjs process-group Ctrl+C test; cli: burst test |
| `isUnixSocketRequest` back to "no local port" | security: destroyed-connection test |
| e2e harness: no kill on start timeout / no temp cleanup on failure | e2e-project: 2 tests |

A mutation that **survived** and was acted on: removing the explicit `/preview/<id>` → `/preview/<id>/`
redirect changed nothing — serve-static already redirects at the mount point — so the redundant code
was deleted.

Not covered by an automated test: the *default* `usePolling` wiring in `watchProject` (it needs a real
9p / NFS mount); `pollingFilesystem` itself is unit-tested with a synthetic `/proc/mounts`.

## Review checklist

- **Traversal.** Every name / id / relative path from a request goes through `assertEntityName`,
  `safeJoin` or `isCompileId`. Symlinked roots and roots with spaces / unicode work.
- **Atomicity.** Files are replaced by rename; `build/latest` is swapped by renames of a finished copy;
  a failed operation cleans its temp files.
- **Concurrency.** Two requests at once: saves (serialized), commits (per-root mutex + index.lock retry),
  compile ids (reservation + exclusive mkdir), `compile.json` (chained writes, latest state wins),
  `done` racing `cancel` / another `done` (state re-checked after the copy).
- **Echo suppression.** Every write/delete by the server is recorded *before* it happens; direct writes
  emit `'files'`, saves emit `'saved'` only.
- **Git environments.** No identity, partial identity, configured identity, `EMAIL` env,
  `init.defaultBranch`, nested repository, folder ignored by a parent repository, merge in progress,
  failing hooks, `GIT_DIR` set by a hook, git missing, hung git.
- **Folders in the way.** A folder where a file should go (and a file where a folder should go) gives a
  StoreError / "skipped", never a raw `EISDIR` / `EEXIST`.
- **Name lengths.** Temp names derived from user names stay short (NAME_MAX is 255 bytes).
- **Restart.** Anything persisted must be readable by a fresh process (`load()`), and in-flight states
  must be resolved (interrupted compiles).
- **Hints.** Every StoreError a user or agent can trigger says what to do next.
- **Handles.** After `close()` nothing keeps the process alive: timers cleared or unref'd, no bare
  `Promise.race` with a sleep, child processes / watchers / sockets closed.
- **Signals.** One user action may deliver several signals (process group + forwarding parents).
- **Fail closed.** Trust decisions (transport, origin, host) need positive evidence.
- **Agent texts vs. the templates.** Event instructions must not contradict `process/compile.md` (file
  layout, language, commands) — name the procedure, not details that the template owns.

## Review log

- **2026-09-28, adversarial review of the server layer.** Found and fixed (failing test first, then a
  mutation check of the fix):
  1. **A closed server kept its process alive for 10 s**: the bounded wait for the watcher was
     `Promise.race([watcher.ready, sleep(10 s)])`; the sleep's timer outlived `close()`. Every Ctrl+C of
     the CLI took 2 s (its force-exit hid the leak), and in-process users kept a stray timer →
     `withTimeout` (cleared + unref'd).
  2. **`npm run dev` + Ctrl+C force-exited the server without cleanup** (stale instance.json, socket and
     registry entry): the terminal signals the process group and `dev.mjs` forwards SIGTERM, which the
     CLI took as "second signal → exit 1" → repeated signals within 1 s count as one
     (`createSignalHandler`); the dev-script test now signals the whole process group.
  3. **The unix-socket check failed open**: "no `localPort`" is also true for a destroyed TCP socket, which
     would skip the Host (DNS-rebinding) check → positive identification via the listening server's
     address.
  4. **`--open` did nothing on WSL without wslview** (this machine): `cmd.exe` is often not on PATH, and
     WSL interop / Node on Windows mangle the `""` title argument into `"\"\""` → cmd.exe from the C:
     mount, no empty title from WSL, `windowsVerbatimArguments` on Windows, `^`-escaping.
  5. **The e2e harness leaked a running server** (and its temp project) when a start timed out, and a
     temp project when it failed → kill + cleanup on every failure path; helpers moved to
     `e2e/project.ts` with their own tests.
  6. The compile instructions sent the agent to `validate --graph` for the "full list" of problems — that
     validates the files on disk, not the compile's snapshot → points at the event's `diagnostics`. They
     also hard-coded `src/nodes/<graph>/<nodeId>.js` while the spec moved generated apps to TypeScript →
     no extension; layout, language and type-check are `process/compile.md`'s.
  7. `vibegraph help` created and started a project folder named `help` → bare `help` / `version` are
     commands (`./help` still starts such a folder).
  Added: the spec §9 flow in the browser (`e2e/compile-loop.spec.ts`: Compile button → scripted agent →
  status bar / toast → preview; cancel reaches the agent). Checked and found sound: FIFO waiters and
  requeue on dead connections, Node's `requestTimeout` does not cut long polls (verified with a 1 s
  `requestTimeout` and a 3 s poll), the bundled build from a folder without `node_modules`
  (`node scripts/build.mjs --outdir <app>/dist` + `node <app>/bin/vibegraph.js <tmp> --port 0 --no-open`
  serves the real UI, seeds the templates, all example graphs validate with 0 errors).

- **2026-09-28, server layer (bridge, instructions, security, state, http, ws, server, cli, open, build /
  bin / dev scripts, e2e fixtures, client integration).** Built test-first on top of the reviewed core.
  Found and fixed in the core on the way (failing test first): the **watcher lost an external edit that
  landed within 50 ms after an own write** — chokidar throttles `change` per path for 50 ms without a
  trailing event, and the echo suppression had already read the server's content; suppressed echoes are
  now re-read after 80 ms. It showed up only as a flake under the full node project's load; the new
  test makes it deterministic (15 / 30 ms gaps). Decisions recorded in the README: additive response
  shapes, `GET /api/dialogs`, port-name → index resolution for agent diagnostics (-1 when unknown),
  Host check by hostname only (+ IP literals when bound to all interfaces), Origin == Host accepted
  (dev proxy) plus `--allow-origin`, withdrawing the undelivered compile event on cancel, the "no agent
  connected" warning on compile, the `compile` status derived from the oldest active compile, the
  temp-dir start lock, socket `chmod 0600`, `VIBEGRAPH_PORT` counting as explicit, `list --json`,
  `stop` exit 1 when nothing runs, second signal → exit 1.

- **2026-09-28, adversarial review of the M1 core.** Found and fixed (each with a failing test first):
  1. `git commit -- .` refuses to run during a merge, so saves failed in a project that is its own
     repository while the user resolved a merge → pathspec only when nested; `log` likewise shows the
     full history at the top level.
  2. A project inside a parent repository that ignores it (`$HOME` dotfiles repo with `*`) got no repo
     of its own, and every save failed (`git add` exits 1 on ignored paths) → init gives it its own
     repository (`Git.isIgnored()`); save's error hint explains the situation for existing projects.
  3. A pre-existing `.gitignore` (template skipped) lacked the spec §2 rules, so saves would commit
     `node_modules/`, builds and `util/instance.json` → `ensureGitignoreRules` appends missing rules.
  4. Re-running init on a complete project swept the user's pending changes into an init commit →
     commit only when files / the repository were created or `.gitignore` was amended.
  5. `cancel` during `done(succeeded)`'s copy left a *cancelled* compile in `build/latest`, and a
     concurrent `done(failed)` got 200 and was then overwritten by `succeeded` → `finishing` guard.
  6. `validate(graph)` silently returned project-level diagnostics for unknown / invalid names → 404 / 400.
  7. A folder at a file's path gave raw `EISDIR` (500) from writes and a partial save → 409 up front.
  8. A file blocking a template folder crashed init with raw `EEXIST` → reported as skipped.
  9. `atomicWrite` could not write names near 255 bytes (`ENAMETOOLONG` on the temp name).
  10. `duplicate-file` / `read-error` diagnostics had no `graph` / `nodeType`, so they leaked into every
      graph's compile diagnostics; `saveMessage` claimed deletions that save skips; the identity fallback
      overrode `EMAIL`; GitError messages read `git -c -c commit …`.
  11. Projects on WSL2 `/mnt/*` (9p) or network drives never saw edits made from the other side →
      `usePolling` now defaults to on for such mounts (`pollingFilesystem`).
  Also added guard tests: the real template's `.gitignore` has every required rule; seeding with a
  hostile project name keeps every JSON / YAML file parseable.

- **2026-09-28, M1 core (paths, fsutil, templates, init, git, store, watcher, instance, timestamp,
  compiles).** Built test-first; decisions recorded in the README: nested-repository policy (no nested
  repo, no init commit, pathspec-scoped commits), server diagnostic codes, `'files'` vs `'saved'`
  events, `validate(graph)` / compile diagnostics narrowed to the graph's closure, interrupted compiles
  may still be finished by the agent, `done` idempotent for the same status.
