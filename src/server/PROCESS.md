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
   npx tsc --noEmit -p tsconfig.json --noUnusedLocals --noUnusedParameters 2>&1 | grep -E 'src/server|client/|e2e/'  # empty
   npx playwright test e2e/smoke.spec.ts --output <scratch>/pw   # global setup builds the UI; private --output
   ```
   The root tsconfig includes `src`, `e2e`, `client` (and the config files), so the grep above covers the
   client suites and the e2e harness; `npm run typecheck` additionally checks `templates/tsconfig.json`
   (the template tests and the vite-app's TypeScript). For timing-sensitive changes (watcher, locks,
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
* **Hung processes.** A fake `git` that hangs proves the per-call timeout: `process.execPath` with
  `NODE_OPTIONS=--require "<blocking.cjs>"` (works on Windows too — a shebang script cannot be
  `execFile`d there).
* **Repository states, not just contents.** Build the state with raw git in the test (a conflicting
  merge, a parent repository whose `.gitignore` says `*`, a failing `pre-commit` hook) and then call the
  wrapper. Before writing wrapper code, try the exact git command in a scratch repository — git's
  behaviour (exit codes, refusals like "cannot do a partial commit during a merge") is the spec.
* **Races by construction.** To test "X arrives while Y is in progress", start Y without awaiting it
  (make it slow: a build of a few hundred files), call X in the same tick, then await both and assert
  one consistent end state (record, `compile.json` and `build/latest` agree).
* **Failures without chmod.** Make an fs call fail by spying on `fsp` (`vi.spyOn(fsp, 'copyFile')` →
  ENOSPC for one destination) — the same on every platform and as root. A folder whose entries cannot be
  removed: POSIX `chmod 0500`; Windows a child process whose **current folder** it is (`lockFolder` in
  compiles.test.ts — what an open terminal does; it also blocks renaming every folder above). An
  unreadable file on Windows: `icacls <file> /deny *S-1-1-0:(R)` (seedCopy.test.ts).
* **Windows rules on Linux.** Pure helpers take a `platform` argument (`isInside(c, p, 'win32')`,
  `transientRetryDelay(code, n, 'win32')`, `pollingFilesystem(root, mounts, 'linux')` on a Windows host);
  fs helpers take injected calls — `atomicWrite(file, text, { platform: 'win32', fs: { rename }, sleep })`
  with a rename that fails EBUSY twice, `copySeed(src, dst, { symlink })` failing EPERM — and a recording
  `sleep` makes the backoff exact and instant. Then run the same files on real Windows:
  `node scripts/win-test.mjs --key <k> -- npx vitest run --project node src/server/<files>`.
* **Fake timers for the bridge.** `vi.useFakeTimers()` + `advanceTimersByTimeAsync` for wait / dialog
  timeouts and the 90 s / 10 s presence rules; `vi.getTimerCount()` proves `dispose()` leaves no timer.
  "Still pending" = `Promise.race([p, setImmediate-resolved 'pending'])`.
* *(M6)* **MCP: drive the real thing, observe through the protocol.** The official client
  (`@modelcontextprotocol/client`) over `UpgradeTransport` (mcp/testTransport.ts) or the seeded relay
  (`relay.test.ts`); call `listTools()` first so every result is checked against its `outputSchema`.
  Long caps are observed as the progress `total` of a call that is then cancelled. Races (an event vs. a
  cancel / a closing pipe) run on seeded schedules against an in-memory duplex, feeding lines synchronously
  (`session.connection.handleLine`) to get exact orderings, and assert one invariant: delivered exactly once
  (answered, or back in the queue). The SDK reports our `-32002` as `ResourceNotFoundError` (with the 2026
  code): assert the class and the raw wire code (`UpgradeTransport.received`).
* **supertest on a listening server.** `http.createServer(createApp(ctx)).listen(0)` and
  `request(server)`, so the Host / Origin checks see the real port (`security.port` returns it).
* **Connections we control.** Long-poll tests use a raw `http.request`, wait until `bridge.waiting === 1`,
  then `req.destroy()` and assert the waiter is gone and the next event stays queued. Traversal tests
  use raw `http.get` with un-normalized paths (`../`, `%2e%2e`, `%5c`, `%00`, double-encoding) and a
  marker file outside the build folder.
* **Real processes for the CLI.** `node --import tsx src/server/cli.ts … --port 0 --no-open` with a temp
  `HALUGRAPH_HOME` and git environment; parse `listening on <url>`; assert exact printed lines, exit codes
  (0 / 1 / 3) and that SIGTERM / `stop` / `POST /api/shutdown` remove instance.json. Parsing and `init`
  run in-process via `main(argv, io)` with a capturing `io`.
* **The shipped layout.** `scripts.test.ts` bundles with `scripts/build.mjs --server-only --outdir` into a
  temp `<app>/dist`, copies `bin/` and `templates/project` next to it (no `node_modules` anywhere above)
  and runs a whole server from it; it also drives `scripts/dev.mjs` through the real Vite proxy.
* **The real agent client.** `client/client.integration.test.ts` starts `startServer()` in-process and
  runs the project's own `tools/cmd/halugraph-client` (python3, unix socket) for every command, incl. a
  scripted fake agent for the compile loop and a `wait` killed with SIGKILL mid-flight.
* **Leaked handles show up as a lingering process.** Run the code under test in a child process
  (`node --import tsx --input-type=module -e "…"`), print a marker after `close()` and assert the process
  exits on its own within a moment. In-process checks miss it, and the CLI's 2 s force-exit hides it.
  `process.getActiveResourcesInfo()` in a scratch script names the culprit (`Timeout`, `TCPServerWrap`…).
* **Signals like a terminal sends them.** Spawn with `detached: true` (own process group) and
  `process.kill(-pid, 'SIGINT')`: every process in the group gets it, and wrappers forward it again. A
  single `child.kill()` never exercises that doubled delivery. Kill the group in `afterAll`.
  *(M4)* Windows: spawn with `spawnNodeWatched(args, { signals: true })` (the child's own hidden console)
  and `signalChild(child, 'SIGINT', 'SIGBREAK')` — a real Ctrl+C / Ctrl+Break through PowerShell
  (FreeConsole → AttachConsole(pid) → GenerateConsoleCtrlEvent) that reaches the child and everything it
  spawned, like a terminal, and never the test runner. SIGHUP (console closed) cannot be generated there:
  the in-process test checks the handler is installed.
* **Windows from WSL.** `node scripts/win-test.mjs --key <k> -- <cmd>` runs in a Windows-side copy of the
  working tree (Windows Node / git / python); `--shell bash` for Git Bash; `--playwright` for e2e. Look for
  leftover processes afterwards (PowerShell `Get-CimInstance Win32_Process` filtered by the checkout path).
  Experiments that are not tests go into `.win-test-*` files of that checkout (the sync keeps them).
* **Fail-closed checks against dead connections.** Destroy the request's socket inside the handler and
  call the check again on `setImmediate`: properties like `localPort` / `remoteAddress` vanish.
* **Windows command lines from WSL without side effects.** To see what cmd.exe receives, run the chosen
  command with `echo` in place of `start` (`/mnt/c/Windows/System32/cmd.exe /c echo …`) — no browser
  opens, and the printed line shows the quoting WSL interop applied.
* **Hold a background copy with a gate.** `CompileManager({ seedCopy: { beforeEntry } })` (and
  `startServer({ seedCopy })`) runs a hook before every file the seed copy writes: an async hook that
  awaits a promise holds the copy mid-way (test "preparing" states, cancel / delete / shutdown during the
  copy), a throwing one makes it fail at a chosen file. Arm the gate only after the setup compiles (they
  seed too). To prove "no operation still in flight when the promise settled", wrap `fsp.copyFile` with
  `vi.spyOn` + an in-flight counter (seedCopy.test.ts).
* **Harness code is code.** The Playwright helpers (`e2e/project.ts`) have their own vitest file
  (`e2e-project.test.ts`) including the failure paths (early exit, start timeout → process killed, temp
  folder removed).

* **Formats built by hand.** Sniffer fixtures (PNG, JPEG + EXIF, WebP, WAV, MP3 frames, OGG pages, EBML,
  MP4 boxes…) are assembled byte by byte in the test (no binary fixtures in the repository); every one is
  also cut at every length and mutated with seeded random bytes (`makeRng`, the seed in the failure).
* **Streamed bodies past a limit.** Test the 413 with a *large streamed* body (25 MB in 64 KB chunks
  against a 64 KB limit) through a raw `http.request`: a small body fits in the socket buffers and hides
  a server that stops reading without answering (it did — `for await` over the request destroyed it).
* **Vacuous spies.** `vi.spyOn(module, 'fn')` cannot see calls inside that module (ESM bindings): count
  with an exported test counter instead (`factsReadCount()` in assets.ts) — and mutation-check the test.
* **Real PTYs, both OSes (M5).** Terminal behaviour is tested with real pseudo terminals for every backend
  (`@lydell/node-pty`; the python helper on POSIX) and every shell of the platform (sh / bash; cmd /
  PowerShell / Git Bash under ConPTY) from one table of command dialects (`terminal/testTerminal.ts`).
  Typed commands must produce output that is NOT in the typed text (the echo would match). Orphans are
  checked by command-line marker (`sleep <n>` / `ping -n <n>` found through ps / Win32_Process), and a
  background child that ignores SIGHUP proves the SIGKILL escalation. A test that fails mid-way still kills
  what it spawned (`afterEach`) — a mutation that deadlocks the python helper left processes behind until
  the tests did.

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
| *(M5)* python helper keeps SIGPIPE ignored in the shell | terminal/sessions: `yes \| head` test |
| *(M5)* python helper writes pty input blocking | terminal/backend: 1 MB echoed-paste test (deadlock) |
| *(M5)* no SIGKILL escalation after the hangup | terminal/sessions: kill-tree test (all shells) |
| *(M5)* PTY output not split on character boundaries | terminal/sessions: split-character test |
| *(M5)* terminal guard without the TCP-only check | terminal/routes: agent socket test |
| *(M5)* terminal guard without the token check | terminal/routes: 3 tests |
| *(M5)* WebSocket without the token / Origin check | terminal/routes: WebSocket refusals |
| *(M5)* index.html served raw (no token) | terminal/routes: token-in-the-UI test |
| *(M5)* ws.ts rejects `/ws/terminal/*` | terminal/routes: WebSocket refusals |
| *(M5)* equal-size resize not skipped | terminal/sessions: 4 tests |
| *(M5)* late `onExit` callbacks never called | terminal/backend: late-exit test |
| *(M5 review)* the manager never hands a shell pid to the reaper | cli: "a server killed HARD" (4 orphans on Linux) |
| *(M5 review)* reaper without the session-id match / without the SIGKILL step | terminal/reaper: "after their shell died first" / 2 tests |
| *(M5 review)* `close()` without `reaper.close()` | terminal/sessions: reaper lifecycle (both POSIX backends) |
| *(M5 review)* node-pty's EAGAIN retry left as `setImmediate` / the write-stream patch not applied | terminal/backend: backoff timing + EIO/dispose + real raw-mode paste CPU test / the CPU test |
| *(M5 review)* no `ws.pause()` on pending input | terminal/routes: 1 MiB-frame flood (max pending 8 MiB) |
| *(M5 review)* heartbeat drops a socket paused for back-pressure / closing a paused socket without resuming | terminal/routes: isolated heartbeat test / isolated close test (30 s close handshake) |
| *(M5 review)* no 'error' listener on node-pty's Windows input pipe | terminal/backend: fake win32 module test (the real crash: routes flood test on Windows, `write EOF`) |
| *(M5 review)* the token also in the page served on the agent socket / pipe | terminal/routes: "carries no token" |
| *(M5 review)* a loopback host NAME trusted without resolving it | terminal/config: 2 lookup tests |
| *(M5 win-e2e)* no orphan sweep after a Windows `delete` | terminal/sessions: 'delete ends a SUSPENDED program' (real Windows: the suspended ping outlives the delete) + fake-backend sweep test |
| *(M5 win-e2e)* sweep script without the Suspended / live-parent / window / console-gate filter (each alone) | terminal/killTree: 'ends a suspended process whose creator is gone — never …' on real Windows (each red: a running process, one with a live creator, 12 old processes, one behind the gate ended) |
| *(M5 win-e2e)* sweep also after a shell that exited on its own / not coalesced / window without the 3 s lead | terminal/sessions: fake-backend sweep tests (1 / 1 / 2 red) |
| *(M5 win-e2e)* `close()` not waiting for the sweep / waiting without the 2.8 s bound | terminal/sessions: fake-backend close test (1 / 2 red) |
| *(M5 win-e2e)* sweep without the roots pass (the killed shells' children) / the manager passing no roots | terminal/sessions: 'delete ends a child the shell started with its own (hidden) console' + terminal/killTree real-Windows test (both red) / fake-backend sweep tests (2 red) |
| *(M5 win-e2e)* Windows kill closing the console before the attached processes are listed and ended | terminal/sessions: fake-backend order test (red); measured on real Windows: leftover MSYS fork children in 3 of 5 runs of sessions.test.ts before, 0 of 4 after |
| *(M5 win-e2e)* close() waiting for a hung sweep without its 2.8 s bound | terminal/sessions: fake-timer close test (red) |
| *(M5 win-e2e)* node-pty's Windows kill() forking its console-list helper with the server's execArgv | terminal/backend: 'EMPTY execArgv' test (red); measured: a stop with a terminal took 4.6 s (the tsx + preload helper held the CLI's exit for its 2 s limit), 1.6 s after |
| *(M5 win-e2e)* the console list without its 1 s limit | terminal/sessions: fake-timer 'never answers' test (red) |
| *(M5 win-e2e)* the tree kill (taskkill /T) after the console close / tree before the list | terminal/sessions: fake-backend order test (red) / real Windows: Git Bash 'delete ends the whole process tree — also a background child' (red: the list, taken after the shell died, came back empty) |
| *(M5 win-e2e)* the sweep's suspended pass not ending anything | terminal/killTree real-Windows test (red: the orphan stays) |
| *(M5 win-e2e)* suspended pass without the `images` filter / the manager not deriving the Git root | terminal/killTree real-Windows test (red: another folder's orphan ended) / fake-backend images test (red) |
| *(M5 win-e2e)* the Windows kill waiting for node-pty's late exit event although the shell is gone / the fallback taskkill not injectable | terminal/sessions: fake-timer 'process is gone' test (red) / 'still alive (or reused)' test (red — and it would have run a real taskkill on a fake pid) |
| *(M5 win-e2e)* a session being killed still taking input / reporting it pending | terminal/sessions: 'being killed takes no more input' (red); real Windows: routes 'a delete while blocked is prompt' took 31.7 s |
| *(M5 win-e2e)* `isAlive` ignoring its `timeoutMs` (the 1 s default) | instance: 'gives up after the timeout' — now against a control timer on the same event loop (its wall-clock bound failed at 2 s under a parallel Windows e2e run) |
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
| echo bookkeeping back to "latest write only" | store: 2 tests; watcher: successive-writes test; server: unix-socket files test |
| direct writes without the save lock (case check not atomic) | store: concurrent `dup` / `Dup` test |
| `/preview/latest/` served from the `build/latest` folder again | preview: 3 tests (deterministic: `build/latest` removed) |
| API Origin check disabled | e2e/server-preview.spec.ts (a preview page reaches the API) |
| `latestBuild` ignores the tracked id (tie → newer id) | compiles: "older request finishes later" test |
| `isAlive` without the `isLocalUrl` gate | instance: remote-url spy test + committed-instance.json test |
| watcher re-check back to "any own write" (`isOwnWrite`) | watcher: external-revert test |
| unlink echo = any own delete in the window (no re-create check) | watcher: external-delete-after-re-create test |
| no Fetch Metadata check | security: 6 no-cors / cross-site tests; e2e/server-preview.spec.ts (no-cors GET / `<img>` reach the API) |
| no `Cross-Origin-Resource-Policy` | security: CORP test; e2e/server-preview.spec.ts (no-cors answers become readable-opaque) |
| no `frame-ancestors` / `X-Frame-Options` on the UI | http: framing test; e2e/server-preview.spec.ts (a preview page frames the UI) |
| `/preview/*` redirect always to previewBaseUrl's host | http: Host-name tests (localhost, [::1], LAN with 0.0.0.0) |
| main-port retry may take the explicit preview port | server: skip-reserved-port test |
| compile event queued at request time instead of after the seed copy | http: 3 seeded-compile tests |
| cancel during the seed copy keeps the partial `app/` | compiles: cancel-while-preparing test |
| `copySeed` rejects on abort / error without waiting for in-flight file operations | seedCopy: in-flight test |
| `remove` ignores a request's claim on its `previous` (window between seed choice and copy) | compiles: claimed-seed test |
| `prepare` copies after `close()` | compiles: request-reaches-copy-after-close test |
| `start` / `progress` / `done` allowed while a delete runs | compiles: interrupted-compile delete test |
| `previousFor` picks a compile that is being deleted | compiles: being-deleted test |
| top-level `dist` symlink copied | seedCopy: dist-symlink test |
| leftover cleanup (trash, partial app) rethrows | compiles: 2 tests (load() and remove() with an unremovable folder) |
| huge folder listed in one batch with an unbounded queue (the original per-entry design) | seedCopy: 20k-entry folder test (103 ms CPU in one turn vs. < 60; ~4 ms fixed) |

| *(M3)* upload content type: safelisted types accepted | security: 2 tests; assetRoutes: 4 tests |
| *(M3)* JSON parser not skipped for the upload | security: raw-bytes test; assetRoutes: JSON-typed uploads |
| *(M3)* `leaveUntracked` ignored / applied to tracked files too | git: 5 tests + store: 3 / git: 1 + store: 2 |
| *(M3)* snapshot copies no assets / follows symlinks | compiles: 3 tests / symlink test |
| *(M3)* watcher `onAssets` or the listing's `'change'` not wired | server: dropped-file test / upload + dropped-file tests |
| *(M3)* `open()` without the content-address check / facts of symlinks | assets + assetRoutes: README / symlink tests |
| *(M3)* dedup trusts any existing file (no sha compare) / no place lock | assets: tampered-file test / concurrency tests |
| *(M3)* cleanup ignores references | store + assetRoutes: 409 tests |
| *(M3)* no `Content-Length` precheck / no drain / `for await` destroying the request | assetRoutes: limit test / large-streamed-413 test (both) |
| *(M3)* mtime not floored in the facts cache key | compiles: snapshot cache-hit test |
| *(M3)* SVG / HTML served without the CSP sandbox (header assertion removed) | e2e/server-assets.spec.ts: the script ran in the opened SVG |
| *(M3)* JPEG EXIF swap / WebM audio-only detection disabled | assetSniff: orientation test / 2 WebM tests |
| *(M3 review)* graph files with YAML errors / ignored names not scanned for mentions (cleanup + save) | store: "cannot be read … never deleted" / "YAML errors is committed" |
| *(M3 review)* `ProjectInfo.maxAttachmentBytes` not filled | server: maxAttachmentBytes test |
| *(M3 review)* the asset's success headers kept on a 416 / 404 | assetRoutes: "error answers … plain JSON" |
| *(M3 review)* one `handle.write` per chunk (short writes) / ENOSPC not mapped to 507 | assets: short-writes / full-disk tests (via a patched `fsp.open`) |
| *(M3 review)* 413 says "1.0 MB is larger than 1 MB" / overlong name reported as missing | assetRoutes: one-byte-over test / assets: names test |
| *(M3 review)* no stale-upload sweep / sweep ignores live pids | assets: sweepStaleUploads / server: crashed-upload test |
| *(M4)* rename not retried (policy forced to POSIX) / retried onto a folder or read-only file | fsutil: 3 tests / 1 test |
| *(M4)* git without `-c core.safecrlf=false` | git: autocrlf + safecrlf test |
| *(M4)* `executable` ignored in commitAll / commitPaths via `--only` | git: 1 test each (init: existing-repo test) |
| *(M4)* Windows-reserved names accepted at create time | store: 8 tests |
| *(M4)* `safeJoin` accepting `:` / `\\` | paths: 10 tests |
| *(M4)* seed copy symlink EPERM not caught | seedCopy: no-privilege test |
| *(M4)* the stop handler without the stdout / stderr error guard (SIGHUP, terminal gone) | cli: SIGHUP test (exit ≠ 0, cleanup skipped) |
| *(M4)* parent-watch stopping through `process.kill(self, …)` instead of the in-process handler | testSpawn / cli / e2e-project on Windows: exit 1, instance.json left (the M4 baseline) |
| *(M4)* Vite inheriting dev.mjs's piped stdin | scripts: dev.mjs test on Windows (Vite hangs at startup) |
| *(M4)* start lock keyed by the root as typed (not `rootKey`) | server (Windows): two concurrent starts spelled in another case → two servers |
| *(M4)* `sameRoot` case-sensitive / JS realpath | instance: `sameRoot` win32 test + Windows isAlive letter-case test (the server-level test survives it: both roots in that comparison come from the same server) |
| *(M4)* `spawnNodeWatched` not detached on Windows | testSpawn: runner-killed tests on Windows (the job object kills the server ungracefully) |
| *(M4)* the 413 sent before the body was drained | assetRoutes: "answered only once its body was read" (raw socket) |
| *(M4)* an own delete's event during the re-creation's write (no `isWriting` in `isOwnDelete`) | watcher: "arriving while the server re-creates the file" (a held rename; deterministic only with a sibling file keeping the folder) |
| *(M4)* identity read with one `config --get-regexp` mis-parsed | git: 3 identity tests |
| *(M4 review)* `canonicalRoot` always taking the native realpath (subst / mapped drive → target / UNC) / never (JS realpath: typed case, `\\?\` → EISDIR) | paths: 3 / 7 win32 (pure) tests |
| *(M4 review)* atomicWrite not clearing / not restoring the read-only attribute | fsutil: injected-rename read-only test (Linux); the real read-only test on Windows |
| *(M4 review)* git without `-c core.safecrlf=false` (end to end) | store: 4 of the 6 "global git line-ending settings" tests (init + save, seeded and pre-M4 projects) |
| *(M4 review)* an `fs.cpSync` call in a server module | fsutil: the source-scan test |
| *(M4 review)* ownWrite without the `fileAccessProblem` mapping (EBUSY / EACCES → "internal error") | store: 3 tests (write, delete, POSIX read-only folder) |
| *(M4 review)* the harness's raw `fs.watch` diagnostics (none: a flake would not say whether the OS delivered the event) | — (diagnostics only; checked by reading a forced timeout message) |
| *(M4 transport review)* static files served under any name (no `isCanonicalRequest` in front of the UI statics / the preview) | http: UI alias test on Windows (`/ENV~1` served `.env`); preview: alias test on Windows (`ENV~1` → 200) |
| *(M4 transport review)* staticGuard without segment rules / without the traversal rule | staticGuard: 2 / 1 tests (pure, every OS) |
| *(M4 transport review)* the pre-review server.ts (no loopback probe, EACCES never skipped) | server on Windows: both wildcard tests, the preview wildcard test, the excluded-range test |
| *(M4 transport review)* `reservedPort` always false / `MSYSTEM` ignored by `userShell` | platform: 1 / 2 tests |
| *(M4 transport review)* removeTree without its total budget | testSpawn: "TOTAL retry time is bounded" (498 775 ms of fake sleeps) |
| *(M4 e2e)* `BROWSER_ARGS` without `--disable-audio-output` | e2e-project: the config test; e2e/harness.spec.ts: `playing` after 5027 ms with a sound server that never answers (budget 2000) |
| *(M4 e2e)* `uiLoadProblem` counts loads a navigation aborted | e2e-project: "ignores what tests do on purpose" |
| *(M4 e2e)* the sketch pad's overlay repaints all strokes every frame (SketchStage.tsx) | e2e/sketch-tools.spec.ts "2000 strokes": 68 ms main-thread CPU per pointer event (budget 16) |
| *(M3 review)* save does not pause placements (an upload lands between listing and `git add -A`) | store: "an upload that lands while a save is committing" |
| *(M3 review)* the CSP sandbox limited to html / xml types | e2e/server-assets.spec.ts: XHTML / XML / polyglot test (header check) |
| *(M3 finish)* `maxAttachmentBytes` dropped from `info()` | server: "every ProjectInfo carries maxAttachmentBytes" (project, state, WebSocket, hello) |
| *(M3 finish)* cleanup / save compare references exactly (not `unusedAssets` / `looseAssetKey`) | store: "another Unicode form (NFD) or case" (cleanup 409 / `{}` / referencedBy; save commits it) |
| *(M3 finish)* ENOSPC while creating the upload temp file not mapped to 507 | assets: "creating the upload temp file (open / mkdir)" |
| *(M3 finish)* save without `pausePlacements` | store: "an upload that lands while a save is committing" — now a barrier (`waitingPlacements`), red on every run |
| *(M6 MCP review)* the last presence hold released without marking the MCP agent gone | bridge: 2 tests; mcp/session: "closing the last greeted pipe drops the agent at once"; mcp/integration: the health-check / hello presence test |
| *(M6 MCP review)* `wait_for_event` without `name` / the bridge ignoring `WaitOptions.name` | mcp/session: "greets with wait_for_event and no hello"; bridge: "wait({ name }) names an unnamed agent" |
| *(M6 MCP review)* `answerUndelivered` without the per-dialog delivery count | bridge: 2 tests; mcp/session: "a dialog_wait read is cancelled: no second answer event" (a real duplicate before the fix) |
| *(M6 MCP review)* `mcpHint` without the `run … wait` rule | mcp/tools: the source guard over compiles / bridge / store / paths hints |
| *(M6 MCP review)* the MCP requeue of an undelivered event dropped | mcp/session: the seeded HTTP long-poll + MCP wait test (the event lost when the MCP call was cancelled) |
| *(M6 MCP review)* no browser-header refusal / no session limit / no `initialize` deadline | mcp/integration: the browser-shaped upgrade test / the maxSessions test; mcp/session: the `initTimeoutMs` test |
| *(M6 MCP review)* no batch limit / no subscription limit | mcp/protocol: the `MAX_BATCH` / `MAX_SUBSCRIPTIONS` tests |
| *(M6 MCP review)* LineDecoder concatenating per chunk (quadratic) | mcp/framing: 164 ms CPU against the 30 ms budget (2 MB in 2 KB chunks) |
| *(M6 MCP review)* the relay test helper not ending stdin (relays force-killed) | mcp/relay: "every relay … exited by itself … gone from the OS process table" |
| *(M6 supersede)* a new waiting call not superseding the session's blocked call (`claimBlocking` without the abort) | mcp/session: 10 tests (the Codex scenario, the dialog variants, the seeded race); mcp/relay: the Codex test through the seeded relay (red before the fix: "the reply to 3" never came) |
| *(M6 supersede)* `awaitWaiter` handing a value that resolved into a superseded call to nobody (no `done` check) | mcp/tools: "a value resolved into a superseded call goes to `undelivered`"; mcp/session: "an event that resolved into the old call at that very moment", the seeded race |
| *(M6 supersede)* a superseded `wait_for_event` / dialog call answering nothing (`{cancelled:true}`) instead of its time-is-up result | mcp/session: 5 tests (wait) / 4 tests (dialog) |
| *(M6 supersede)* dialog calls that return at once (closed dialog, `timeout_s` 0) superseding too | mcp/session: "calls that do not wait supersede nothing" |
| *(M6 supersede)* the held event / answer of a superseded call not requeued / not turned into an answer event | mcp/session: the "at that very moment" tests (event, answer) and the seeded race |
| *(M6 supersede)* one supersede slot for all connections (module-level) | mcp/session: "other sessions (another agent) and HTTP long-polls are unaffected" |
| *(M6 supersede)* `bridge.noEvent()` ignoring shutdown | bridge: "noEvent(): what a wait that ends without an event returns" |

A mutation that **survived** and was acted on: removing the explicit `/preview/<id>` → `/preview/<id>/`
redirect changed nothing — serve-static already redirects at the mount point — so the redundant code
was deleted. *(M3)* Removing the drain of a refused upload survived at first (Node dumps an unread body
by itself once the response finished); a test with a 25 MB streamed body then showed the 413 was never
answered at all — `for await` over the request destroyed it on the early exit. Fixed (iterate without
destroy-on-return); the test now catches both mutations.

Not covered by an automated test: the *default* `usePolling` wiring in `watchProject` (it needs a real
9p / NFS mount); `pollingFilesystem` itself is unit-tested with a synthetic `/proc/mounts`, and the forced
mode (`--poll`, `startServer({ poll: true })`) is tested end to end. The concurrent "never 404 during the
swap" preview test is probabilistic (the swap window is a few ms); the deterministic stand-in removes
`build/latest` and still expects 200.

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
  Windows has no SIGTERM and cannot signal another process gracefully (`kill` = TerminateProcess):
  anything that stops a server there uses Ctrl+C / Ctrl+Break in its console or `POST /api/shutdown`.
- **Windows.** Pipes, not socket files; no chmod; case-insensitive roots (`rootKey`); `taskkill /T /F` as
  the last resort; temp folders removed with retries; no shared stdin pipes; every Windows-only skip names
  its reason and has a counterpart.
- **Fail closed.** Trust decisions (transport, origin, host) need positive evidence.
- **Terminals (M5).** Token + TCP-only + Host / Origin on every terminal / launcher route and the
  WebSocket; the token only in the UI page; the whole tree killed within the budget; nothing a test
  spawned outlives it; Linux and real Windows (ConPTY: cmd, PowerShell, Git Bash) runs.
- **Background work.** Anything started by a request and finished later (seed copies) is abortable, is
  stopped by `close()` within the 3 s budget, leaves a state `load()` recovers, and never queues an agent
  event for a compile that was cancelled meanwhile.
- **Agent texts vs. the templates.** Event instructions must not contradict `process/compile.md` (file
  layout, language, commands) — name the procedure, not details that the template owns.

## Review log

- **2026-10-01, M6 verification (key `verify`) — diagnostics for an intermittent Windows watcher failure.**
  The first full Windows vitest run failed `watcher.test.ts` › "suppresses the echoes of quick successive
  own writes, delete + re-create included": a round's barrier (`zz-sentinel-4`) saw no `add` within 25 s
  although the raw `fs.watch` saw the file within milliseconds (a 25 s timeout in this file also hit the M6
  steward's first run, under load). Green alone and in the clean re-run; `watcher.ts` and the test are unchanged
  since M4. Not reproduced, so not fixed: a barrier's timeout now also names what the watcher did report for
  its sentinel (nothing, or another event — e.g. a transient read error turns an `add` into a `change`) and
  the watcher's errors (the harness passes `onError` now), so the next occurrence says which. Test-only.

- **2026-10-01, M6 final-review fix (key `supersede`) — Codex's abandoned calls took events.** Reproduced
  by the docs check (`scratchpad/m6/docs-check/orphan.mjs`) and now in `relay.test.ts` through the seeded
  relay (red before the fix): Codex gives up on a tool call at its `tool_timeout_sec` without
  `notifications/cancelled`; the abandoned `wait_for_event` stayed the oldest live waiter on the still-open
  pipe, so the next event went into a response Codex no longer read — lost, even after it called
  `wait_for_event` again. Same for an abandoned `ask_user` / `show_dialog` / `dialog_wait` (the answer
  lost). Fixed in `tools.ts`: **a connection blocks in one call at a time** — every `wait_for_event` and
  every dialog call that waits supersedes the call still blocked on its connection (whatever its tool: an
  abandoned `ask_user` followed by `wait_for_event` lost the answer just the same). The old call is
  withdrawn like a cancel (an event / answer that resolved into it at that moment goes back to the front of
  the queue / becomes an answer event) and answers its time-is-up result (`timeout` event, `pending`, the
  dialog still `open`) — a client still listening reads a clean result, never an error. Other connections
  and HTTP long-polls are untouched. Tests first (14 red, the relay test included), then the fix; 8
  mutations (rows above) each turned a test red; the seeded race also ran 7500 extra rounds on 3 more
  seeds in a scratch copy. Not fixable on the server (documented): an event that arrives after Codex gave
  up but before its next call still goes into the abandoned call — only matching limits prevent that.

- **2026-10-01, M6 whole-suite verification (key `win-e2e`) — a test that started the REAL Claude Code.**
  The full Linux `npm test` failed in `terminal/agents.test.ts` › agentLauncher() in a real server: the
  launched tab showed Claude Code's own trust prompt, not the fake. The block's server ran in-process with
  the user's HOME, so the session's login shell read `~/.bash_profile` → `~/.bashrc`, which (since that
  morning) prepends `~/.local/bin` — where the real `claude` lives — before the fakes. It stopped at the
  trust question (nothing recorded in `~/.claude.json`), but a trusted folder would have started a real
  agent. Fixed in the test (red before, every run on this machine): HOME is the test's own empty world (as
  the e2e harness does), and the launch test first asks the session's shell, started the way a session
  starts it (login, interactive, a session's environment: `resolveShell` + `terminalEnv`), where it finds
  the program the launch line names (`claude`; Windows `claude.cmd`) — anything outside the fakes'
  folder refuses the launch. Mutation-checked: without the HOME isolation the guard refuses in 0.3 s and
  nothing starts. The e2e servers and `client/tests/fake-agents.test.ts` already run with HOME = the world.

- **2026-10-01, M6 MCP transport adversarial review (key `review-server-mcp`) — security, event safety,
  the e2e engineer's follow-ups.** Verified on Linux and real Windows (named pipe; `relay.test.ts` ran there
  for the first time: 8/8), every fix test-first and mutation-checked (rows above). Found and fixed:
  (1) **a duplicate answer event**: `ask_user` → pending → the answer event taken → a `dialog_wait` read of
  the closed dialog cancelled by the user (Esc) queued the answer a second time (`answerUndelivered` treated
  any read as the delivery); the bridge now counts the live waiters an answer was handed to
  (`DialogRecord.deliveries`) and queues only when all of them failed. (2) **CLI hints in MCP results**:
  StoreErrors of compiles.ts told an MCP agent to "run tools/cmd/halugraph-client wait" (seen in real Claude
  Code) — a second wait loop over HTTP; `mcpHint` rewrites them, a source guard keeps it complete.
  (3) **presence lingered 90 s** after an MCP agent quit (e2e measured 97–99 s): the last greeted pipe
  closing while the transport is `mcp` now disconnects at once. (4) An agent resuming with
  `wait_for_event` and no `hello` (the relay after a crash) stayed unnamed: named from `clientInfo`
  (title, else name; the known CLIs by name). (5) Hardening: a browser-shaped `/mcp` upgrade (any Origin or
  Sec-Fetch-*) → 403 on both listeners; at most 64 sessions (503, the relay retries); no `initialize`
  within 60 s → dropped; batches > 256 and subscriptions > 1024 refused; resource blobs read through the
  open-handle check (a folder swapped in was a -32603). (6) The framing performance test (timed out under
  a full parallel run): 2 MB inputs built outside the measured function, a CPU budget only, a generous
  wall limit. Checked without change: JSON bombs (V8 parses 5 M nested brackets in ~1.8 s — the same as
  the HTTP API's JSON body parser — and nothing echoes request structure, so no `JSON.stringify` throws),
  id collisions and the in-flight limit, a reader that never reads (64 MB), slowloris on the upgrade
  (Node's `headersTimeout`, measured), HTTP + MCP waits at once (a seeded test: each event exactly once),
  shutdown within budget. Real Claude Code 2.1.286 against a mock model (scratch HOME, never the user's)
  accepted every tool's result, `isError` + `structuredContent` (the model reads `{error, hint, status}`),
  and the image of `get_attachment`. Not fixed (inherent, documented): a result the server already wrote
  when the client cancels is dropped by the client (the HTTP long-poll has the same window); two waiters
  failing in reverse order requeue their events in reverse order.

- **2026-09-30, M5 Windows e2e pass (key `win-e2e`).** The full Playwright suite on real Windows (Git Bash
  under ConPTY) was green, but the Win32_Process check afterwards found leftovers: a headless `conhost.exe`
  and a `git.exe` (`config --bool core.sparseCheckout`, `rev-parse … --short HEAD`) whose parent was dead,
  about one per run, and ~12 more from earlier runs that day. Diagnosis: the git.exe's only thread was
  *Suspended* with 0 CPU. MSYS starts a program with CREATE_SUSPENDED and resumes it after its setup; Git
  Bash's prompt (`__git_ps1`) starts git on every prompt, so closing a tab while a prompt was drawn could end
  the shell in that gap (pseudo-console close event, node-pty's TerminateProcess or taskkill alike). The
  child then never runs, is in no console process list and holds its pseudo console open forever (killing
  the conhost does not end it; ending the git.exe lets the conhost exit). Measured: ~1 in 12–30 closes.
  Fix: `killTree.ts` `sweepSuspendedOrphans` — after a Windows kill, a PowerShell pass that ends only
  processes started in the kill window (from 3 s before), whose parent is gone (or is a younger process
  on a reused pid), and whose every thread waits as Suspended, and only while more of this server's
  pseudo consoles (conhost / OpenConsole children) exist than sessions run. `TerminalManager` runs it in
  the background after `delete` (the tab still closes at once; sweeps are coalesced) and `close()` waits
  for it until 2.8 s after it began (§5.2). Tests: a deterministic real-Windows reproduction (a PTY session
  whose helper creates a SUSPENDED process and exits), a real-Windows safety test for every filter, the
  realistic Git Bash prompt race (bash on POSIX too), fake-backend wiring tests — all mutation-checked
  (rows above). Run 2 (green again) then showed a second kind: a RUNNING `usr\bin\bash.exe --login -i`
  whose parent — Git's launcher `bin\bash.exe`, the PTY's own process — was gone, blocked on the closed
  console: a tab closed while the launcher was starting the real bash. The sweep's first pass now ends
  the killed shells' children exactly, by parent pid (`roots`: each shell's pid and start time; a child
  must be younger than the shell and its parent pid gone or younger — no reused pids) with `taskkill /T`,
  like POSIX ends a tree's descendants. The deterministic test: a PowerShell session starts a hidden
  `ping` with its own console (`Start-Process -WindowStyle Hidden`), which the console close never ended.
  Third kind (found with temporary logging of every exit and sweep): a `bash.exe --login -i` whose parent
  was neither the shell nor any process we knew — an MSYS fork child (same command line as its parent)
  waiting forever for its parent, which was killed mid-fork by the console's close event. node-pty's
  kill() lists the console's processes and closes the console at the same time, so the list often came
  back empty and nothing was ended directly. The Windows kill now takes that list FIRST (backend.ts
  `windowsConsoleProcesses`, node-pty's own helper, ≤ 1 s), ends every listed process at once
  (TerminateProcess), then closes the console; the listed pids are sweep roots too. Measured: leftovers in
  3 of 5 runs of sessions.test.ts before, 0 of 4 after. The attached-but-cannot-close test (a ping
  suspended after it attached) passes before and after — node-pty's own list caught it that time; the
  order is pinned by a fake-backend test.
  Shutdown cost, measured on Windows (cli.test.ts 'a stop signal with a running terminal', which failed
  at 6.5 s in the full parallel suite): 2.7 s before this work, 4.6 s with the list + sweep, 1.6 s after.
  The extra time was not the list (131 ms) but node-pty's own console-list helper, forked by its kill()
  with the server's execArgv (`--import tsx`, the parent-watch preload): still running after the
  teardown, it held the CLI's exit for its 2 s limit (seen with `process._getActiveHandles()`). Both
  forks now get an empty execArgv (backend.ts `withoutExecArgv`). The hard-kill test got an explicit
  Windows limit (three shells + PowerShell probes: 13 s alone, over 30 s in the full suite).
  Under the full parallel suite a server shutdown while a fresh Git Bash was still forking through its
  profile still leaked one (the guard's own real-server test caught it): the list helper can time out
  under load. The shell's tree is now also ended with `taskkill /T` before the close — after the list,
  because the helper attaches through the shell's pid (tree-first made the list come back empty, and a
  background job escaped: red on real Windows). And the sweep's suspended pass, unscoped, ended ANOTHER
  program's suspended orphan (seen between two test files: one's deliberate orphan opened its gate, the
  other's orphan was in the window): it now looks only at programs of the killed Git Bash's installation
  (`images`; a never-started process's image is its command line's first word — WMI has no
  ExecutablePath for it, measured).
  The list and the tree kill made a Windows delete slower (routes 'a delete while blocked is prompt': 3.1 s
  in the full suite, bound 3 s). The kill now ends as soon as the shell's process is gone instead of
  waiting for node-pty's exit event (~1 s later); that exposed a hang — a flooding client's socket,
  resumed to close, got paused again by input the dying session still took (31.7 s): a session being
  killed now takes no input and reports none pending.
  Two e2e flakes on the way, each with its timing cause: terminal-real-use › Ctrl+C/D/Z lost its Ctrl+C in
  about 1 of 5 Windows runs (5 of 8 with two copies at once). Measured with node-pty: Git Bash (MSYS) loses a
  Ctrl+C now and then while an MSYS program waits on console input (`read`: 2 of 8, even 1 s later; bundled
  conpty.dll 1 of 8, so not the inbox ConPTY), never while one runs (0 of 8) or for a native program (ping,
  0 of 8). The test's program now prints its own marker and runs without reading the terminal (8 of 8).
  graph-rewire › Esc during a right-drag: a real Windows UI bug, fixed in src/ui (graph README review log).
  To catch the next one automatically, the e2e harness gained a leftover guard (e2e/project.ts
  `assertNoLeftovers`, run by global-setup.ts's teardown; tested in e2e-project.test.ts). Not covered: a
  server killed hard (its pseudo consoles close with it and the same races can leave a program; no sweep
  runs then).

- **2026-09-30, M5 pty-core adversarial review (key `review-pty-core`) — security, process hygiene, flow
  control.** Verified on Linux and real Windows (cmd, PowerShell, Git Bash under ConPTY), each fix
  test-first and mutation-checked (rows above). Findings:
  (1) *A hard-killed server left terminal children alive on POSIX*: the kernel only hangs the PTY up, so
  `nohup` jobs and jobs ignoring SIGHUP survived a SIGKILLed server (measured; a graceful stop killed
  them). New `terminal/reaper.ts`: one detached `node -e` helper per server that holds the shells' pids and
  ends their trees when its stdin pipe closes (the OS closes it however the server dies). Windows measured
  clean without it: the pseudo consoles close with the process (`taskkill /F` of the server alone, also
  `/T`), so it is not started there. The engineer's one-off Windows orphan (a `start /b ping` after the
  runner was hard-killed from WSL) did not reproduce in 3 hard-kill runs; the likely cause is that killing
  win-test's WSL side does not end the Windows processes at all (the vitest worker kept its sessions).
  (2) *Input flood*: a client sending 1 MiB frames in a loop grew the server by +240 MB per 200 MiB (node-pty
  queues without bound) and burned a core. Now: WebSocket back-pressure on `pendingInput` (≤ ~2 MiB
  measured, nothing dropped — 8 MiB counted byte-exact on the other side) and node-pty's POSIX EAGAIN
  busy-retry (`setImmediate`, 100 % CPU while a raw-mode program does not read — even a 100 KB paste)
  replaced by a 1 → 64 ms backoff. Two follow-ups found on Windows: a paused socket could not complete its
  close handshake (a DELETE took 31 s to close the tab's socket) and **node-pty's Windows input pipe has
  no 'error' listener — deleting a session with a paste still queued killed the server (`write EOF`)**.
  Both fixed.
  (3) The token was also in the UI page served over the agent socket / pipe (now TCP only), and a
  `*.localhost` `--host` counted as loopback without looking at what it resolves to (now every resolved
  address must be loopback; a failed lookup → off).
  (4) Checked and sound: 256-bit token, SHA-256 + `timingSafeEqual`, never in stdout / stderr / API /
  state / instance.json / the preview origin / the SPA fallback for `/preview` (302 to the preview origin);
  `no-cache, no-store` on every tokenized page incl. HEAD and conditional requests (aliases such as
  `//index.html` serve the page without the token); WebSocket refusals for no / doubled / wrong token,
  foreign / preview / `null` Origin, a rebinding Host, encoded or empty ids; REST 403 for foreign Origin,
  no-cors same-site, preview origin; 415 for text/plain; the agent socket 404 for every terminal route;
  a shell printing forever with no client stays at the 1 MiB replay (RSS flat); a stuck client pauses
  the PTY; 20 000 resizes in a burst (0.4 s CPU, 8 coalesced state broadcasts); 20 000 OSC titles;
  junk control frames incl. 1 MiB of garbage; invalid UTF-8 both ways (U+FFFD, the shell stays usable);
  a shell that ignores SIGHUP and TERM itself (delete 0.9 s; hard kill clean). The python helper fallback
  end to end from a bundle outside the repo with no node-pty anywhere: echo, env, cwd, unicode both
  ways, resize, title, 200 KB, the 8 MiB flood, exit code, hard kill.
  **Not fixed (design limit, reported)**: the token does not protect against *other local users* — any
  process that can reach the TCP port can `GET /` and read it (a shared machine is exposed to the whole
  API anyway; the terminal makes it a direct shell). A real fix needs a secret delivered out of band (a
  URL fragment the CLI opens, or peer-uid checks — which would break the Windows-browser-to-WSL setup).

- **2026-09-30, M5 agents-pack adversarial review (key `review-agents-pack`) — detection, packaging,
  agent-aware instructions.** Verified on Linux and real Windows. Findings, each fixed test-first and
  mutation-checked:
  (1) `terminal/agents.ts`: after a `--version` probe exited, the POSIX kill fell back to
  `kill(pid)` when the group was already empty — a reaped pid that may belong to another process
  (a `process.kill` spy caught it); now only the group is signalled after an exit.
  (2) Claude's version parser took any semver from any line (`Node.js v16.20.2 …` became "Claude Code
  16.20.2"); now only `X.Y.Z (Claude Code)`, `Claude Code X.Y.Z` or a version-only line.
  (3) Windows PATH: a quoted entry containing `;` (cmd.exe / `where` accept it) was split apart.
  (4) `scripts/build.mjs` offline with an empty cache waited for npm's 120 s timeout once PER package
  (10+ min); now the first failed download ends downloading (cached tarballs still used), `npm pack`
  runs with `--prefer-offline` (npm's own cache, safe: exact version + sha512 check — an offline build
  with the npm cache warm takes ~7 s), and failures read "npm pack failed: request to … failed, reason:
  getaddrinfo EAI_AGAIN …" instead of the whole command line.
  (5) `ptyShipProblems` (make-wip's gate) now also refuses `*.pdb` and, on POSIX, a macOS
  `spawn-helper` without its executable bit.
  (6) `instructions.ts`: hello / timeout texts are agent-aware by hello name (Codex: `wait --timeout
  280` + keep polling the session; see templates/PROCESS.md).
  New real-shell checks: the typed launch line through real sh / bash / zsh (POSIX) and real cmd,
  PowerShell (a `codex.ps1` beside the `.cmd` is never run) and Git Bash with and without npm's sh
  shim (Windows), the CLI in `npm global ✨ 100% & (x86) $HOME` and the session in another folder.
  Manually: build twice → byte- and mode-identical tree; a Linux-made build's PTY packages open a
  ConPTY on real Windows from a folder with no other node_modules; real detection here finds
  Claude Code 2.1.285 and flags `/usr/bin/codex` 0.1.2504251709 as outdated, and a current
  codex-cli 0.159.2 as current.

- **2026-09-30, M4 docs check (key `docs-check`) — one server fix.** The “Compile … is waiting for an
  agent” warning (`http.ts`) still printed the POSIX `cd '<root>' && claude` on Windows. It now uses
  `startAgentCommand(userShell(), root)` like the fourth startup line (spec §5.6 step 6). Test first: the
  compile-pipeline test in `http.test.ts` asserts the per-shell command. It was red on real Windows
  (`cd '…'` instead of `cd /d "…"`) and is green on both platforms; mutation-checked on Windows (restoring
  the old line turns it red). Comment fixes: `instance.ts` `sameRoot` (canonicalRoot gives the on-disk
  case), and the Git Bash example in the `scripts/win-test.mjs` header (the path only exists under
  `templates/project/`).

- **2026-09-30, M4 — the whole Playwright suite on real Windows (key `win-e2e`; harness in e2e/,
  tested here by `e2e-project.test.ts`).** First full Windows run: 195 passed / 1 failed; the
  rest of the work turned each failure or reported flake into a named cause:
  1. **`graph-ports.spec.ts` port editor (Windows, once):** the trace shows the UI stylesheet failed with
     `net::ERR_NO_BUFFER_SPACE` (WSAENOBUFS). The page had no layout, and the menu click timed out 60 s
     later. It is not the suite's port use: sampling `Get-NetTCPConnection` every 3 s through a whole run
     peaked at 509 TIME_WAIT (of 16 384 ephemeral ports), with no other win-test run on the machine.
     So it is an environment event and cannot be fixed in code. It is now *named*: the fixture records
     failed requests, and a failed test whose page lost the app's own files gets a second error that lists
     them (`uiLoadProblem`). Passing tests are never failed by it; checked with an aborted stylesheet.
  2. **`attachments-journey.spec.ts:359` `played: false` (Linux, under load; the fs review):** the trace
     shows the WAV arrived in 7 ms, the element was playing (not paused) and `playing` never fired in
     10 s. Chromium played through the machine's sound output: WSLg's PulseAudio (`PULSE_SERVER`). With
     a sound server that accepts and never answers, `playing` comes after 5027 ms (the connect timeout, per
     stream); with `--disable-audio-output` it comes after 28 ms, with no connection. Every e2e browser now
     gets `BROWSER_ARGS` (config + the capture spec's own launch options; a test checks every spec), and
     `harness.spec.ts` proves it against a stalled sound server (Linux only, with a named skip elsewhere;
     red without the flag). The test beeps also stay off the speakers.
  3. **`sketch-tools.spec.ts` "2000 strokes" (83 ms p90 > 70 ms, under load; the client review):** frame
     intervals are quantized vsyncs set by the compositor and the CDP round trip. They measured 50 ms
     with the machine idle and 117–133 ms with every core busy (4 of 4 red), while the pad itself uses
     ~5 ms of CPU per event. The test now asserts the page's main-thread CPU (`ThreadTime` over CDP):
     < 16 ms per pointer event for drawing and erasing, < 250 ms for one undo. Measured values:
     idle 5 / 8 / 65, every core busy 7–8 / 9 / 74–103 (4 of 4 green), Windows 5 / 8 / 65–77. A mutation
     that repaints all strokes in every overlay frame measures 68 ms per event and fails. The long-task
     duration is wall time, so it is logged and no longer asserted.
  Final: Windows 196 passed / 1 skipped in two runs in a row on the final code (runs 2 and 3 were also
  green, on the code before these changes). Linux: 197 passed. No leftover processes and no
  `hlg-e2e-*` folders on Windows after the runs.

- **2026-09-30, M4 adversarial review — transport (key `review-transport`).** Brief re-checked item by item
  on Linux and on real Windows; found and fixed (failing test first, each mutation-checked):
  1. **The two `server.test.ts` failures on Windows were the tests, and a real product gap behind them.**
     Windows hands out ephemeral ports *sequentially* (measured: `listen(0)` → 59774, 59775, …), so "the
     port after an ephemeral one" is exactly what the next process on the machine gets — under a parallel
     run the blocker could never hold it. Test ports now come from 20000–31999 (below every ephemeral
     range, seeded by the pid, named on failure) and are probed before use. Probing the product showed:
     **Windows lets 127.0.0.1:P be bound while another program listens on 0.0.0.0:P or [::]:P** (Linux:
     EADDRINUSE) — halugraph silently took that program's loopback traffic, for the main and the preview
     port. `claimTcp` now treats a port on which something answers as busy. And **Windows' excluded port
     ranges** (Hyper-V / WSL / Docker, `netsh int ipv4 show excludedportrange`; this machine has 25) answer
     EACCES: the search skips them instead of failing with "Use a port above 1024", an explicit one names
     the netsh command. (Port 5357 is excluded *and* served by http.sys: busy wins.)
  2. **Security: hidden files had second names on Windows.** 8.3 short names are enabled on C: (`dir /x`:
     `.gitignore` → `GITIGN~1`, `.git` → `GIT~1`, `.env` → `ENV~1`); `express.static` judged "dot file" by
     the URL, so `/preview/<id>/ENV~1` and the UI's `/ENV~1` served `.env` (red on real Windows), and a
     named stream (`index.html:hidden`) was readable. `staticGuard.ts` now serves a file only under its
     real on-disk name (`realpath.native`), refuses `:` / trailing dots and spaces / device names, and a
     junction inside a build. `/api/assets/<file>` was already safe (content-address names from its own
     listing; 8.3 / stream / trailing-dot / case variants → 404, now tested on Windows). Node itself
     already treats `index.html.` as missing (no Win32 name trimming).
  3. **The "Start your agent" line** now comes from `shared/shellCommands.ts` (one source of truth with
     the connect card) for the shell the user started halugraph from (`userShell`: `MSYSTEM` → Git Bash;
     a per-user folder in `PSModulePath` → PowerShell, also through `halugraph.cmd`'s cmd.exe hop; else
     cmd) — verified in real cmd.exe, Windows PowerShell 5.1 and Git Bash. The previous universal
     `pushd "<root>"` expanded `$x` in PowerShell and `%x%` in cmd. `init`'s "Start it with" line likewise.
  4. **`removeTree` could stall a hook for minutes**: `fs.rm({ maxRetries: 20, retryDelay: 100 })` retries
     per entry with a linear backoff (~21 s per held file). Now retried as a whole, 25 ms doubling to
     500 ms, at most 10 s; `removeTreeSync` for the e2e harness / global teardown, and parent-watch's
     orphan removal follows the same rule.
  5. **Named-pipe access** read from a live pipe on Windows (a client handle with ReadPermissions):
     `D:(A;;FR;;;WD)(A;;FR;;;AN)(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;<user>)` — everyone and anonymous may
     only read (no FILE_WRITE_DATA: cannot send a request; no FILE_CREATE_PIPE_INSTANCE: cannot add an
     instance), full access for the user, SYSTEM, Administrators; now a Windows test. Not verifiable here:
     a second local account (none exists; creating one needs elevation) — so "another user cannot connect
     for writing" rests on the DACL, not on a live attempt. Remote (SMB) clients are not rejected (verified: a
     client through `\\localhost\pipe\…` is served) and face the same DACL, i.e. need the user's or an
     administrator's credentials to write. A squatter that creates the pipe name first only forces
     TCP (`socket: null`); no consumer derives the pipe name itself (it is read from instance.json).
  6. make-wip: `fs.promises.cp` instead of `cpSync` (reported by the fs review; `cpSync` did copy into a
     unicode path in this pattern on real Windows, the change is defensive), PowerShell gets its own
     `$env:USERPROFILE` line (`%USERPROFILE%` means nothing there), git's stderr no longer leaks —
     verified end to end in a unicode temp repo on Linux and Windows.

- **2026-09-30, M4 adversarial review — filesystem (key `review-fs`).** Re-ran the area on real Windows
  (829 passed / 4 skipped in the fs files; the full node project 3566 passed / 10 skipped / 0 failed) and
  checked the brief item by item, then probed what the build had not: (1) **`canonicalRoot` on Windows**
  kept the case the user typed (`c:\users\…` stayed lower-case in ProjectInfo.root and printed lines) and
  failed on `\\?\` roots (the JS realpath throws EISDIR there). Measured `realpathSync` vs `.native` on
  real Windows for lower-case / forward-slash / `\\?\` / UNC / junction / **subst** / **mapped drive**
  spellings: native gives the on-disk case but resolves a subst drive to its folder and a mapped drive to
  `\\server\share` (cmd.exe cannot `cd` there). Now: on-disk case + upper-case drive letter, the user's
  subst / mapped drive letter kept, JS fallback where a file system has no native realpath — pure tests
  with a fake disk, plus a real-disk and a **real `subst`** test on Windows (a free letter claimed by
  `subst` itself, released in `finally`). (2) **`fs.cpSync`**: on Windows Node 22.20 it copies nothing into
  a non-ASCII destination (silently) and **ends the process with exit 9** for a non-ASCII source; `fs.cp`
  (async) works. The server has no such call (a source-scan test keeps it that way; copyDir gets unicode
  destination tests); `scripts/make-wip.mjs` still uses `cpSync` (reported to the transport reviewer).
  (3) **Read-only files**: decided to replace them like POSIX does (and like `fs.rm` deletes them on
  Windows) — the attribute is cleared for the rename and set again; before, a save of such a file was a
  500 "internal error … halugraph bug". (4) **git line endings end to end**: init + save under a global
  `autocrlf=true|input` + `safecrlf=true|warn`, in a seeded project and in a pre-M4 one without
  `.gitattributes`, including a CRLF file from a Windows editor: LF in HEAD, clean status (mutation:
  without `-c core.safecrlf=false` 4 of the 6 fail). (5) **Long paths**: a graph path over 260 characters
  through write / list / read / save / delete (this machine has `LongPathsEnabled=1`; Node's own `\\?\`
  handling covers machines without it). (6) **Case-only folder rename on real NTFS** (`synth/voice` →
  `Synth/Voice`): folder renamed on disk and in git. (7) **Watcher delivery**: instrumented `waitFor`
  (slow waits logged with the raw `fs.watch` events) over the full node project and 4 loops of the heavy
  fs files on Windows, and measured write → event latency under synthetic CPU / fs / process-spawn load
  (p90 ≤ 3 ms, max ≤ 9 ms; readFile after the event ≤ 22 ms): see the numbers below — no delivery delay
  was reproduced; the 25 s bound only bounds a failure. `waitFor` now logs waits over 2 s and names the
  raw `fs.watch` events in a timeout, so the next flake says whether the OS delivered the event. (8) A
  write / delete the environment refuses (a file held open by another program past the retries; POSIX:
  no permission) was a 500 "internal error … halugraph bug": now a StoreError naming the file
  (`fileAccessProblem`: 409 held / 500 permission / 500 read-only file system). Verified on real Windows
  by hand too: a project on a **mapped drive** (`net use T: \\localhost\C$`) keeps `T:`, polls, and
  initializes + saves; on a UNC path the same; a subst drive keeps its letter and does not poll.

- **2026-09-30, M4 Windows — filesystem, git, watching (key `fs`).** Baseline on real Windows (WSL
  interop, `scripts/win-test.mjs`): 18 failures in these modules (EPERM on the atomic rename, EPERM on
  mkdir of a folder being deleted, ENOTEMPTY / EBUSY cleanups, 438 vs 493 modes, `[x]*.yml` names, the
  exec bit lost by `core.fileMode=false`, a shebang fake git, `/mnt/c` resolved as `C:\mnt\c`, a 413
  answered with a reset) and 10 tests skipped there without a counterpart. Built test-first, every fix
  mutation-checked on Linux (table above): the retry policy (`transientRetryDelay`, `renameRetrying`,
  `retryTransient`), `rmrf` without Node's `maxRetries` (**found on the way: the async `fs.rm` retries
  per entry — (maxRetries + 1)^depth attempts on a locked folder; measured 6 ms / 0.4 s / 2.2 s / 6.9 s
  for 0–3 retries at depth 3, minutes for 10: `load()` would hang on a locked `.deleted-*` in
  `node_modules`**), `isInside` / `safeJoin` with a platform argument, exact-case entity lookup
  (`Main` found `main.yml` on NTFS: a DELETE of `Main` deleted `main`), Windows-reserved names refused at
  create time, git `PORTABLE_CONFIG` + `executable` (temp index for `commitPaths`), watcher polling for
  UNC / WSL paths (a UNC `realpath` on an unreachable host blocked 40 s: only drive paths are resolved),
  the seed-copy symlink fallback, the 413 after draining, and a watcher race seen on Windows (an own
  delete's event arriving while the re-creation is being written was reported as `unlink`). Every
  Windows-only skip now has a named reason and a counterpart (chmod → the no-op asserted; symlinks →
  junctions / the EPERM fallback; chmod-locked folders → a process whose current folder it is; FIFOs →
  POSIX only, named). Result: Linux and Windows green for these files; two load-sensitive tests got
  Windows allowances (git process start, fs.watch delivery under the full parallel suite).

- **2026-09-30, M3 finish (fix-platform).** `ProjectInfo.maxAttachmentBytes` is pinned in every place a
  ProjectInfo leaves the server (GET /api/project, GET /api/state, the WebSocket state, the agent hello).
  Cleanup, its 409 and a save's "leave untracked" now decide "used" with the shared `unusedAssets` /
  `looseAssetKey` (NFC + case), so a file referenced as `…-cafe\u0301.png` or `…-photo.png` is never
  deleted or held back on macOS / Windows (it was: an explicit cleanup removed it). ENOSPC / EDQUOT while
  creating the upload temp file (mkdir / open) → 507 like the other full-disk paths. Timing audit of the
  M3 tests: the save-vs-upload race test waited a 1 s wall-clock window (flaky under load, and vacuous
  when the upload was slower than that) → a barrier: the test commits only once the upload is queued for
  placement (`AssetIndex.waitingPlacements`, `Mutex.waiting`) or has landed, so it is red on every run
  without the pause; the disconnect test waits for the upload's temp file instead of sleeping 100 ms; the
  `assets/` watcher burst test uses the 150 ms debounce of the M2 burst test. Each fix test-first and
  mutation-checked.

- **2026-09-30, adversarial review of M3 attachments (server).** Found and fixed (failing test first,
  each mutation-checked):
  1. **Data loss: "Clean up unused attachments" deleted files a graph file with YAML errors attaches**
     (its attachments are invisible to the parser; untracked uploads were gone for good once the YAML was
     fixed). Graph files with error diagnostics and ignored graph files (invalid name, duplicate `.yaml`)
     are now scanned for the `<hash16>-` prefix of each asset: such files are never cleaned up (409 naming
     the graph file) and never held back as untracked on save.
  2. **`ProjectInfo.maxAttachmentBytes` was never sent** → filled from `--max-attachment-mb` (default
     50 MB, at least 1 byte); the same number drives the route. Verified in the real UI: a 3 MB file
     with a 2 MB limit is refused with the limit in the message.
  3. **Error answers of `GET /api/assets/<file>` carried the asset's headers** (a 416 went out as
     `audio/wav; charset=utf-8` with `ETag` and `Cache-Control: immutable, max-age=1 year` — a cacheable
     error) → type, validators and disposition are dropped, `Cache-Control: no-store`, JSON body.
  4. **Short writes silently truncated uploads** (one `handle.write` per chunk; the stored file could be
     shorter than the bytes hashed into its name) → write until the chunk is done. **A full disk** gave
     "internal error … halugraph bug" → 507 with a hint (ENOSPC / EDQUOT / EFBIG).
  5. **A save could commit an upload no graph references** when the upload was renamed into `assets/`
     between listing the unreferenced files and `git add -A` → the save pauses placements
     (`AssetIndex.pausePlacements`) for that window; uploads keep streaming and land afterwards.
  6. **Upload temp files of a crashed server stayed in `agents/tmp/` forever** → swept at start
     (`sweepStaleUploads`: only `.hlg-upload-<pid>-…` of dead pids).
  7. Messages: a 413 one byte over said "the file (1.0 MB) is larger than … 1 MB" (now exact bytes when
     the MB figures match); a 10 KB name was reported as "needs the original file name" (now "too long").
  Checked and found sound (curl against a real server, Playwright in Chromium): the content-type rule
  (charset parameters, upper case, comma lists, duplicated headers — Node keeps the first, and the guard
  and the route read the same one —, empty), every PUT path spelling (`//`, `;x`, `%2f`, `/.`, trailing
  slash, upper case: either the upload route with its rule or a 404/415 JSON route — never a bypass),
  Origin / Fetch Metadata / preview origin, `name` injection (NUL, `../`, `..\\`, CR/LF, RTL override,
  `CON`, lone surrogates, 10 KB, 1000 × `é`, emoji), limits exactly at / one over by Content-Length and
  chunked, `Content-Encoding: gzip` stored as sent, GET traversal (`%2e%2e%2f`, double encoding,
  backslashes, overlong UTF-8, `%00`, `;x`, case variants, README.md → 404; malformed escapes → 400),
  Range (`0-0`, `-1`, suffix past the end, reversed, multi-range → 200, 20 overlapping ranges, `If-Range`,
  `If-None-Match`, HEAD), a heavier seeded sniff fuzz (24 000 inputs with 26 magic prefixes, lengths up
  to 200 KB and sizes up to 2^40: no throw, finite facts, < 2 ms each), XHTML / XML / declared text/html /
  PNG-headed HTML polyglot framed and opened directly (new e2e test), the preview origin serving builds
  only, the UI's cleanup dialog against a broken graph (the 409 hint is shown) in dark and light.

- **2026-09-29, adversarial review of seeded compile folders + Delete compile.** Found and fixed (failing
  test first, each mutation-checked):
  1. **Delete could pull a seed away between the seed choice and the copy** (`request()` awaits the id,
     the snapshot and `git head` before the copy is registered) → the chosen `previous` is *claimed*
     until the record and copy exist; a compile being deleted is never chosen as `previous`.
  2. **A request in flight during `close()` started its copy after the server stopped** → `prepare`
     aborts at once when closed (`withdrawn` / `shutdown`; the next start recovers the record).
  3. **An interrupted compile could be resumed by the agent while it was being deleted** (the state was
     checked before the renames) → `start` / `progress` / `done` → 409 “being deleted”.
  4. **The `previous` of an active compile could be deleted** — "Delete old compiles…" does so when
     other graphs built more recently — while its agent still diffs against its input and app → 409
     (the UI shows the reason for a seeded one).
  5. **A top-level `dist` symlink was copied** — a relative link would point the new compile's `dist`
     at the old compile's build → excluded like the folder.
  6. **Huge folders**: one task + closure per entry, all queued synchronously: 100k files in one folder
     stalled the event loop 0.7 s and took +340 MB RSS (+270 MB for a normal 100k-file tree) → worker
     pool + depth-first queue + `opendir` batches + reader back-pressure: < 2 ms lag, +5 MB. Dropping
     the per-file `stat` (only fed an unused byte count) halved the copy time.
  7. **A leftover that could not be removed stopped the server from starting** (`load()` rethrew the
     EACCES / EBUSY of a `.deleted-*` folder or a partial seed copy), and `remove()` answered 500 for a
     compile it had already deleted when part of its folder could not be removed → cleanup of leftovers
     never throws; what is left goes at the next start.
  8. UI: the "Delete old compiles…" toolbar label rendered as "Delete oldcompiles…" (flex items swallow
     a leading space) → one span; e2e checks the rendered text.
  Checked and found sound: path traversal in `DELETE /api/compiles/<id>` in every encoding (isCompileId
  gate), deleting never follows symlinks (also to `/` or the project), ENOSPC mid-copy (seedError, partial
  app removed, seed untouched), the documented stale-module command against a **real** server and client
  (seeded from another graph: every foreign module deleted; same graph with a removed node: exactly that
  module deleted, subgraph modules kept), the delete / bulk-delete dialogs in dark and light.

- **2026-09-29, M2 integration and flake hunt.** Found and fixed (failing test first, mutation-checked):
  **presence** counted any request with the agent header, so a user's own `ping` / `graphs` / `log` in a
  terminal showed the agent as working — `AgentBridge` now counts agent requests only after the first
  `hello` or `wait` of the run (`greeted`; a `wait` stands in for hello after a restart). The watcher's
  echo re-check waits for an in-flight own write and re-reads when one landed during its read (a
  phantom change after the server's own write). Signal handlers are installed before the first startup
  line, so a signal sent right after `listening on` stops gracefully. `init` in an existing repository
  commits only the files it created (`Git.commitPaths`). Save deletes before it writes and drops files
  deleted since the last commit from the index (case-only renames under `core.ignorecase`). Every test
  that starts a real server spawns it through `testSpawn.ts` (`spawnNodeWatched`: the
  `e2e/parent-watch.mjs` preload + a stdin pipe), so it stops even when the runner is SIGKILLed.

- **2026-09-28, adversarial review of the M2 server follow-ups.** Found and fixed (failing test first;
  the watcher fixes also mutation-checked one by one):
  1. **A generated app could still fire requests at the API**: `fetch(api, {mode: 'no-cors'})` and `<img>`
     GETs carry no `Origin`, so `GET /api/state` from the preview page ran (200, opaque) — proven in
     Chromium. Now a Fetch Metadata check refuses cross-origin subresource requests (403) and every
     response says `Cross-Origin-Resource-Policy: same-origin`. The e2e spec reads the real status lines
     over CDP (Chromium hides blocked responses from Playwright).
  2. **The UI could be framed by the preview (or any page)** — clickjacking. UI responses now carry
     `frame-ancestors 'self'` + `X-Frame-Options: SAMEORIGIN`; proven in Chromium both ways.
  3. **"Every own write is an echo" made the UI go stale**: an external revert to content the server had
     written earlier within 2 s (two UI saves, then `git checkout` / an editor's undo), and an external
     delete right after the server deleted and re-created a file, were both swallowed. The re-check and
     the delete check now compare with the server's *last* write (`isLatestOwnWrite`).
  4. The `/preview/*` compat redirect always went to `127.0.0.1` — broken for a UI opened via a LAN
     address (`--host 0.0.0.0`); it now keeps the host name the request used (it passed the Host check).
  5. A busy default port could retry onto an explicit `--preview-port` and then fail to start.
  6. Preview 404 pages were dead ends; they now link to the build / all builds / halugraph. The
     cancelled-compile hint names the exact client command.

- **2026-09-28, M2 server follow-ups.** Test-first: previews moved to **their own origin** (a second
  listener, `preview.ts`; `ProjectInfo.previewBaseUrl`; the API origin 302s `/preview/*` there and
  answers the preview Origin with 403 — proven in Chromium by `e2e/server-preview.spec.ts`);
  `/preview/latest/` reads `build/<latestBuild().id>/` directly (no 404 during the swap); `POST
  /api/compile` with `""` → main; a partial `.hlg` in a save is merged; case-insensitive name collisions →
  409 (atomic under the save lock); liveness probes only contact this machine (`isLocalUrl`); SPA deep
  paths → 302 `/`; `--poll` / `HALUGRAPH_POLL`; `--preview-port` / `HALUGRAPH_PREVIEW_PORT`; typed
  additive responses in `api.ts` (checked with `satisfies`). Found and fixed on the way (failing test
  first): **a quick PUT → PUT → DELETE by the agent produced a phantom external `add`** — the watcher read
  the file between two own writes, but the echo bookkeeping only remembered the latest hash; it now keeps
  every own write within the window (a late `unlink` after delete + re-create was the same bug).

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
  7. `halugraph help` created and started a project folder named `help` → bare `help` / `version` are
     commands (`./help` still starts such a folder).
  Added: the spec §9 flow in the browser (`e2e/compile-loop.spec.ts`: Compile button → scripted agent →
  status bar / toast → preview; cancel reaches the agent). Checked and found sound: FIFO waiters and
  requeue on dead connections, Node's `requestTimeout` does not cut long polls (verified with a 1 s
  `requestTimeout` and a 3 s poll), the bundled build from a folder without `node_modules`
  (`node scripts/build.mjs --outdir <app>/dist` + `node <app>/bin/halugraph.js <tmp> --port 0 --no-open`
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
  temp-dir start lock, socket `chmod 0600`, `HALUGRAPH_PORT` counting as explicit, `list --json`,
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
