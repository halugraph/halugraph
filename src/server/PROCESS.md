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
| *(M3 review)* save does not pause placements (an upload lands between listing and `git add -A`) | store: "an upload that lands while a save is committing" |
| *(M3 review)* the CSP sandbox limited to html / xml types | e2e/server-assets.spec.ts: XHTML / XML / polyglot test (header check) |
| *(M3 finish)* `maxAttachmentBytes` dropped from `info()` | server: "every ProjectInfo carries maxAttachmentBytes" (project, state, WebSocket, hello) |
| *(M3 finish)* cleanup / save compare references exactly (not `unusedAssets` / `looseAssetKey`) | store: "another Unicode form (NFD) or case" (cleanup 409 / `{}` / referencedBy; save commits it) |
| *(M3 finish)* ENOSPC while creating the upload temp file not mapped to 507 | assets: "creating the upload temp file (open / mkdir)" |
| *(M3 finish)* save without `pausePlacements` | store: "an upload that lands while a save is committing" — now a barrier (`waitingPlacements`), red on every run |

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
- **Fail closed.** Trust decisions (transport, origin, host) need positive evidence.
- **Background work.** Anything started by a request and finished later (seed copies) is abortable, is
  stopped by `close()` within the 3 s budget, leaves a state `load()` recovers, and never queues an agent
  event for a compile that was cancelled meanwhile.
- **Agent texts vs. the templates.** Event instructions must not contradict `process/compile.md` (file
  layout, language, commands) — name the procedure, not details that the template owns.

## Review log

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
     "internal error … vibegraph bug" → 507 with a hint (ENOSPC / EDQUOT / EFBIG).
  5. **A save could commit an upload no graph references** when the upload was renamed into `assets/`
     between listing the unreferenced files and `git add -A` → the save pauses placements
     (`AssetIndex.pausePlacements`) for that window; uploads keep streaming and land afterwards.
  6. **Upload temp files of a crashed server stayed in `agents/tmp/` forever** → swept at start
     (`sweepStaleUploads`: only `.vg-upload-<pid>-…` of dead pids).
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
  6. Preview 404 pages were dead ends; they now link to the build / all builds / vibegraph. The
     cancelled-compile hint names the exact client command.

- **2026-09-28, M2 server follow-ups.** Test-first: previews moved to **their own origin** (a second
  listener, `preview.ts`; `ProjectInfo.previewBaseUrl`; the API origin 302s `/preview/*` there and
  answers the preview Origin with 403 — proven in Chromium by `e2e/server-preview.spec.ts`);
  `/preview/latest/` reads `build/<latestBuild().id>/` directly (no 404 during the swap); `POST
  /api/compile` with `""` → main; a partial `.vg` in a save is merged; case-insensitive name collisions →
  409 (atomic under the save lock); liveness probes only contact this machine (`isLocalUrl`); SPA deep
  paths → 302 `/`; `--poll` / `VIBEGRAPH_POLL`; `--preview-port` / `VIBEGRAPH_PREVIEW_PORT`; typed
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
