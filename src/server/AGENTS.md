# AGENTS.md — working on src/server

Read [`README.md`](README.md) in this folder first (what each module does), then the repo-level
[`AGENTS.md`](../../AGENTS.md), [`docs/spec.md`](../../docs/spec.md) (§2, §5, §6, §8) and
[`PROCESS.md`](PROCESS.md) here (working loop, test techniques, review checklist).

## Hard rules

1. **User input never becomes a path directly.** Graph / node type names go through
   `assertEntityName` / `entityFile`; any other relative path through `safeJoin`; compile ids through
   `isCompileId`. Never `path.join(root, req.query.name)`.
2. **The store owns `graphs/`, `nodes/`, `.hlg`.** Other modules read and write them through
   `ProjectStore` (snapshots copy them read-only). Writes use `atomicWrite` and call
   `recordOwnWrite(abs, content)` **before** writing (or `null` before deleting) so the watcher can
   suppress the echo.
3. **Git only through `Git`.** `execFile`, never a shell; commits only through `commitAll` (saves) or
   `commitPaths` (init in the user's own repository: exactly the created files); `commitAll` uses pathspec `.`
   for `add`, and for `commit` / `log` only when the project is nested in a larger repository — a
   pathspec commit fails during a merge; identity fallback; lock retry; per-root mutex). Don't add
   `--no-verify` or signing overrides — the user's repository configuration wins. Test repository
   *states* too (merge in progress, folder ignored by a parent repository, hooks), not just contents.
4. **Errors that reach users are `StoreError(status, message, hint)`.** 400 bad input, 404 missing,
   409 wrong state, 500 environment. The hint is an instruction a human or the agent can act on (name
   the file, command or next step). Unexpected bugs may throw plain errors (→ 500).
5. **Paths in API data are project-relative posix** (`graphs/synth/voice.yml`,
   `agents/compiles/<id>/input`). Absolute paths only in `ProjectInfo.root`, `InstanceInfo`.
6. **Contracts are shared.** Response shapes come from `src/shared/api.ts` / `types.ts`. Additive changes
   only, and update `docs/spec.md` in the same change (ask the spec owner if you don't own it).
7. **Returned state is a copy.** `CompileManager` never hands out its internal records; keep it that way
   for anything that holds state.
8. **Everything is parallel-safe.** No fixed global paths: temp dirs under `os.tmpdir()`,
   `HALUGRAPH_HOME` pointed at a temp dir, ports `0`, `GIT_CONFIG_GLOBAL` at a temp file. Library code
   reads `process.env` at call time (never at import time).
9. **No new dependencies** without a reason in the commit message. Available: express, ws, chokidar,
   yaml (via src/shared), node built-ins.
10. **Imports** are relative without extensions (`import { Git } from './git'`); src/shared stays pure —
    never import server code from it.
11. **Security is global.** Every request passes `securityGuard` (Host / Origin / JSON content type) and
    the 10 MB JSON parser before any route. Never add CORS headers, never exempt a route, never accept
    form posts. WebSocket upgrades go through `checkUpgrade`.
12. **Validation lives in the core.** Routes in `http.ts` stay thin: parse the request with the helpers
    (`bodyOf`, `queryParam`, `requiredQuery`, `requiredString`, `waitMs`) and let the store /
    CompileManager / AgentBridge validate and throw StoreErrors with hints.
13. **Long polls are cancellable.** Every blocking handler registers its waiter with `{ alive }`,
    withdraws it on `res` `'close'` (`cancelOnClose`) and never writes to a dead response; an agent event
    resolved into a dead connection is `requeue`d. An event must never be lost because a client died.
14. **Agent-facing prose lives in `instructions.ts`.** Every event's `instructions` names the exact
    `tools/cmd/halugraph-client …` commands with concrete ids / paths and ends with the next step. Keep it
    consistent with `templates/project/AGENTS.md` and `process/compile.md` (ask their owner).
15. **Broadcasts are wired in one place.** Modules emit events (`'change'`, `'notification'`, `'files'`,
    `'saved'`); only `server.ts` turns them into WebSocket messages. New ServerState fields go into
    `bridge.getState()` / `buildServerState()` and must emit `'change'` when they change.
16. **Listen first, then advertise.** instance.json and the registry are written only after both
    listeners and the watcher are up (a second start probes the URL); `close()` removes them only when
    they are still ours (pid **and** url).
17. **A closed server leaves nothing running.** Every timer is cleared on close or `unref()`'d. Never
    bound a wait with `Promise.race([p, sleep(ms)])` — the losing sleep keeps the process alive for `ms`
    (it did: 10 s after every Ctrl+C, hidden by the CLI's 2 s force-exit); use `withTimeout` in
    server.ts. `server.test.ts` checks that a child process exits on its own right after `close()`.
18. **Security checks fail closed.** Decide "trusted" by positive evidence, never by something being
    absent: `isUnixSocketRequest` looks at the listening server's address (a path), because a destroyed
    TCP socket also has no `localPort`.
19. **Signals come in bursts.** One Ctrl+C reaches the process group *and* is forwarded by parents (npm,
    tsx, `scripts/dev.mjs`); only a signal more than `DUPLICATE_SIGNAL_MS` after the first may force an
    exit (`createSignalHandler`). Test signal handling by signalling a whole process group.
20. **Command lines for Windows are quoted by hand.** cmd.exe does not understand the `\"` escaping that
    Node (win32) and WSL interop produce: spawn `cmd` with `windowsVerbatimArguments`, never pass `""`
    through WSL interop, escape `& | < > ^` with `^` and `%` as `%^` (`open.ts` `cmdEscape`). Commands the
    **user** types come from `shared/shellCommands.ts` for the shell they started halugraph from
    (`platform.ts` `userShell` → `agentStartLine`, `userShellQuote`; the UI's connect card uses the same
    module) — never a hand-made `"…"` (PowerShell expands `$x` in it, cmd `%x%`); commands for the
    **agent** keep POSIX quoting (Claude Code runs Git Bash on Windows).
21. **Generated apps never share the API's origin.** Builds are served only by the preview listener
    (`preview.ts`, its own port); the API origin only redirects `/preview/*` there. Never serve build
    files from `createApp`, never add the preview origin to `allowOrigins`, never answer it with CORS
    headers, never give the preview app a JSON body parser, API route or WebSocket. Anything new a build
    needs from halugraph must be designed so an untrusted page cannot abuse it. The Origin check alone
    is not enough: no-cors GETs (`<img>`, `fetch(…, {mode:'no-cors'})`) carry no Origin — keep the Fetch
    Metadata check, `Cross-Origin-Resource-Policy: same-origin` and the UI's `frame-ancestors 'self'`,
    and keep every GET route free of side effects.
22. **Probes stay on this machine.** Anything read from `util/instance.json` (or the registry) is
    untrusted — a cloned repository can carry one. Only contact its url after `isLocalUrl` said yes
    (never resolve a foreign DNS name), and only delete the socket paths halugraph itself derives.
23. **New names are portable.** Creating a graph / node type goes through the store's case-collision
    check (409 for `Main` next to `main`); keep create paths under the save lock so the check and the
    write are atomic.
24. **Echo bookkeeping remembers every own write in the window**, not only the latest: the watcher reads
    files late. But only the **last** own write is the file's state (`isLatestOwnWrite`): the re-check of
    an echo and the delete check use it, so an external revert / delete right after quick server writes
    still reaches the UI. Record before writing, through `ownWrite` (it also marks the path in flight for
    `isWriting` until the write settled, so a re-check never compares the previous own write with the new
    one), and let API writes announce themselves via the store's `'files'` event — the watcher's copy of
    the same write is suppressed.
25. **Compile folders are independent.** A new compile's `app/` is a *copy* of the previous one
    (`seedCopy.ts`: copy-on-write clone or plain copy, never a hard link; symlinks recreated, never
    followed), so nothing done in one compile can change another. The agent's `compile` event is queued
    only after the copy ended; a cancel during the copy withdraws it and removes the partial `app/`.
    Background work (seed copies) is abortable and stopped by `close()` within the 3 s budget — also
    work a request in flight would start after `close()`. A compile a request has chosen as `previous`,
    or that an active compile builds on, cannot be deleted; background copies keep memory and event-loop
    turns bounded for any tree size (no task per entry).

26. **Attachment paths are addresses, never trusted paths.** A file of an attachment (from a request or a
    graph) must pass `isAssetPath` (src/shared/attachments.ts) and is opened only as
    `assets/<basename>` through `AssetIndex` (`open`, `list`, `remove`) — only **regular files**
    (`lstat`: a symlink or folder posing as an asset is never followed, also not into a compile snapshot).
    The listing ignores everything that is not a content address (README.md, dot / temp files, hand-named
    files), so such files are never served, reported unused or cleaned up.
27. **The upload is the one non-JSON mutation.** Only `PUT /api/assets` (`isAssetUpload`) may carry raw
    bytes, and only with a well-formed, non-CORS-safelisted content type (`uploadContentTypeProblem`).
    Never widen the exception (form posts, `text/plain`), never skip the Host / Origin / Fetch Metadata
    checks for it, never answer its preflight with CORS. Stream the body (never buffer a whole upload),
    enforce the size limit while streaming, write to `agents/tmp/` (git-ignored) and rename into place.
    Iterate the request **without destroy-on-return** (`req.iterator({ destroyOnReturn: false })`) — a
    plain `for await` destroys it on an early exit and the 413 is never answered.
28. **Attachments are served inert.** `X-Content-Type-Options: nosniff` always; everything but raster
    images, audio, video and fonts (`isPassiveType`) gets `Content-Security-Policy: sandbox` — an SVG / HTML
    / PDF must never run script on the UI origin. The preview listener never serves `assets/`: embedded
    files reach a preview only through the compiled build.
29. **A save never commits an unreferenced upload** (`commitAll({ leaveUntracked })`, computed from the
    graphs on disk after the writes, inside `AssetIndex.pausePlacements` so no upload lands in between);
    what git already tracks stays tracked until the cleanup. The cleanup runs under the save lock and
    commits exactly the tracked removals (`commitPaths`).
30. **When in doubt, a file is used.** "Unreferenced" must never include a file that a graph file the
    parser cannot fully read (YAML errors, ignored names) mentions (`assetReferences().mentioned`) —
    deleting an untracked upload is irreversible, keeping one costs a few bytes. A reference in another
    Unicode form or case counts as well (`unusedAssets` / `looseAssetKey` from src/shared/attachments —
    never a plain `Set.has` of the exact path).

31. **Windows filesystem rules (M4, spec §10).** Every containment check goes through `isInside` /
    `safeJoin` (paths.ts: case-insensitive, both separators, drive letters, UNC, `\\?\`) — never
    `path.relative(…).startsWith('..')` or a string prefix. A rename / mkdir / unlink the server makes
    in the project goes through `renameRetrying` / `retryTransient` / `atomicWrite` / `ensureDir` (Windows
    retries EPERM / EBUSY / EACCES: scanners and readers hold files for a moment). Remove trees with
    `rmrf` — **never** `fs.rm({ maxRetries })` (async, it retries per entry: exponential in the depth of a
    locked folder, minutes inside `node_modules`). `chmod` does nothing on Windows: never rely on it for
    correctness (skip it on win32; the launchers get their executable bit in git via `executable`).
    Entity files are found by their exact spelling (`existingEntityFiles`); a new name Windows cannot
    store is refused on every platform (`nonPortableNameProblem`, like the case-collision 409).
32. **Platform-specific behaviour is tested on every platform.** Pure helpers take a `platform` argument
    (`isInside`, `safeJoin`, `transientRetryDelay`, `rmrfRetryDelay`, `pollingFilesystem`,
    `windowsPollingReason`) and fs helpers accept injected calls (`RetryOptions.fs` / `sleep`,
    `copySeed({ symlink })`), so the Windows rules run on Linux; real-Windows behaviour is additionally
    verified with `node scripts/win-test.mjs`. A test that cannot run on one OS names the reason in its
    title (`POSIX: …` / `Windows: …`) and has a counterpart asserting what happens on the other.
33. **A served file has one name (M4).** A static file server that hides files by name (`dotfiles`, a
    folder allow-list …) puts `staticGuard.ts` `isCanonicalRequest` in front of `express.static` /
    `send`: on Windows `GITIGN~1` is `.gitignore`, `x.html:secret` a hidden stream, `x.html.` is
    `x.html`. Serve only files whose real on-disk path is the requested one; `/api/assets` stays safe by
    serving only content-address names from its own listing (regular files — lstat — never a link).
    *(M7, spec §13.7)* **On every platform**, a served file's real path (a folder's `index.html` too) stays inside
    the served folder's real path, and the preview's build folder is reached from the project root without a link
    (`isLinkFreeFolder`) — git checks out committed symlinks anywhere, and a planted
    `build/latest/k → ~/.claude/.credentials.json` must serve nothing. A copy that may be served (`build/latest`)
    never copies what a link leads to outside (`copyDir` `linksInside`).
34. **A port is busy when something answers on it (M4).** Windows lets a specific address be bound
    over another program's wildcard listener — every listen of the server goes through `claimTcp`
    (server.ts), and a new listener must too. Windows' excluded port ranges answer EACCES: a port search
    skips them (`reservedPort`), an explicit port explains them (`deniedPortProblem`).

35. **Terminals are code execution (M5, spec §11).** Every terminal / launcher route goes through
    `terminalGuard` (TCP only via `isTcpRequest` — never the agent socket / pipe; the per-launch token in
    constant time; 503 when unavailable) and the WebSocket through `attachTerminalWebSocket` (Host / Origin
    via `checkUpgrade`, exactly one `?token=`). Attach terminal upgrades to the main TCP server only — never
    the unix socket, never the preview listener. The token reaches the browser only inside the UI page
    (`/`, `/index.html`, app routes, the "UI not built" page, over TCP only) — never in an API response, a
    log line, the preview origin, the page served on the agent socket / pipe or instance.json. New launcher routes plug in as a `TerminalRoutePlugin`, never next to
    the guard. Never widen the defaults: terminals stay off for a non-loopback `--host` unless
    `--allow-remote-terminal`.
36. **A terminal never outlives its session (M5).** Ending one ends the whole tree (`TerminalSession.kill`:
    session + process group + descendants collected BEFORE the hangup, SIGKILL for what ignores it; Windows:
    before the console closes: the attached processes listed (`windowsConsoleProcesses` — the shell must
    still live), `taskkill /T /F` of the tree, the rest of the list ended; then node-pty's kill, then
    `taskkill /T /F`, then the orphan sweep for the killed shells' surviving children
    and programs Git Bash left SUSPENDED mid-spawn — `killTree.ts` `sweepSuspendedOrphans`; fake backends
    pass `sweepOrphans: null`) within the
    §5.2 budget; `close()` does it for all — and a
    hard-killed server too (POSIX: `reaper.ts`, handed every shell pid by `TerminalManager` with
    `reaper: true`, which only server.ts sets — tests with fake pids must never register them; Windows: the
    pseudo consoles close with the process). Never let input or output grow the server's memory without a
    bound: output has the replay ring + flow control, input the WebSocket back-pressure (`pendingInput`). Tests that
    start shells prove it with `pidAlive` / `pidsWithCommandLine` (ps / Win32_Process) and clean up in
    `afterEach` (a failed assertion must not leave a shell or a python helper behind). Real-PTY tests run
    for every backend and every shell of the platform (`testTerminal.ts` dialects) — on real Windows too.
    *(M6)* A test that launches an agent through a real shell runs its server with HOME = an empty temp
    world (the shell's login / profile files are the user's otherwise: `~/.bashrc` putting `~/.local/bin`
    first started the REAL Claude Code) and asks the session's shell where it finds the CLI before the
    launch (`agents.test.ts` `shellFinds`) — a test never starts a real agent.

37. **MCP is a second adapter, never a second implementation (M6, spec §6.5).** Every MCP tool calls the
    function the HTTP route of its command calls; behaviour that spans modules lives in `AgentOps`
    (http.ts `createAgentOps`), used by both. Agent-facing prose stays in instructions.ts, in both dialects
    (`cli` texts never change for MCP; `mcp` texts never name the client — the note mapping process/*.md is
    the one exception). Every result carries `structuredContent` (an object) + its JSON text; errors the
    agent should read are `isError` results with a hint, bad arguments -32602. A blocking tool is capped
    below the client's own limit (waitCaps.ts), sends progress only with a token, ends at once on a cancel
    or a closed pipe, and puts back what it consumed when its result cannot be delivered (`awaitWaiter`'s
    `undelivered`, `ctx.onDropped`) — an event or a dialog answer is never lost and never duplicated (an
    answer is put back only when every waiter it reached failed: `bridge.answerUndelivered`). Error hints
    reach an MCP agent in MCP terms (`mcpHint`; never send it to the client — that starts a second loop).
    `/mcp` upgrades go through `checkUpgrade` plus the browser refusal (any Origin / Sec-Fetch-* → 403),
    attach to the main TCP server and the agent socket only (never the preview listener), stay bounded
    (sessions, the `initialize` deadline, batch / subscription / in-flight / pending-output limits) and end
    within the §5.2 budget (`mcp.close()` after `bridge.shutdown()`). No MCP SDK at runtime
    (`@modelcontextprotocol/client` is a test driver).

38. **Push and pull never prompt, never force, never leak (M7, spec §13.8).** git for a remote runs only through
    `runGit` with `remoteGitEnv` (no terminal or credential-manager prompts, no askpass program — `GIT_ASKPASS=`,
    `SSH_ASKPASS=`, `NO_ASKPASS_CONFIG`; BatchMode ssh unless the user chose an ssh command) and a timeout that
    ends the whole tree (SIGTERM first, so git removes its lock files). A remote URL passes `checkRemoteUrl` (no
    `ext::` / `fd::` / `<transport>::`, no leading `-`, no `-` host or user — also percent-encoded —, no control
    characters) before git sees it; a refspec is built only from a branch git itself reported or one passing
    `isValidBranchName` — never `+`, never `--force`. URLs leave the server only through `stripCredentials`,
    messages and progress only through `redactCredentials` (user info, and the query / fragment of http(s)). A
    pull **fetches outside** the store's save lock (a save never waits for the network), refuses a fetched commit
    with a symlink leading out of the project (`listTreeSymlinks` + `escapingLinks`, before anything is checked
    out), then merges under the save lock with a clean tree (tracked changes only) and leaves the tree as it was
    on a conflict (`merge --abort`) **and when the merge dies** mid-checkout (`restore`: only what the merge
    could touch; the user's untracked files are kept). Objects from a bundle are checked by fsck **through a quarantine repository** — git ≤ 2.47
    ignores `fetch.fsckObjects` for a bundle file (measured on 2.43). Bundle pulls exist only in hosted mode,
    from a loopback TCP peer (`isLoopbackPeer`, failing closed). One git operation per project at a time:
    take the slot before the first await.
39. **Hosted mode changes only what spec §13.1 lists (M7).** `StartOptions.hosted` publishes
    `ProjectInfo.hosted` and the public `previewBaseUrl`, links the preview pages to `publicUrl`, enables
    bundle pulls and the Codex sandbox flag / login hint — `url`, instance.json, the agent socket, the terminal
    token rules and MCP stay exactly as locally. `RunningServer.terminalToken` is for the in-process caller only:
    never log it, never put it in an API answer. A disk that is full answers 507 with "the disk is full …"
    (`isDiskFullError`, `DISK_FULL_HINT`), never a 500 "internal error"; activity (`GET /api/activity`) is
    cheap and never schedules a broadcast — and neither does a terminal's `lastIoAt` stamp.

## How to…

**…touch attachments.** Sniffing (`assetSniff.ts`): build the format byte by byte in
`assetSniff.test.ts`, add it to the truncation + seeded-mutation robustness tables, keep every read
bounds-checked (`u32be` & co. return NaN out of range) and every loop guarded. Storage (`assets.ts`):
real temp folders, concurrency by `Promise.all` of the same upload, failure paths (a throwing / aborted
source, the limit) must leave `agents/tmp/` and `assets/` clean. Routes (`assetRoutes.test.ts`): raw
`http.request` for traversal (un-normalized paths) and streamed bodies, supertest for the rest; security
properties also in a real browser (`e2e/server-assets.spec.ts`). Git behaviour (`leaveUntracked`,
cleanup commits) with real repositories, incl. the nested-project case.

**…add a store operation.** Test first in `store.test.ts` (happy path, invalid names incl. traversal,
missing entity, both extensions, events, echo bookkeeping). Validate everything before touching the
disk; use `entityFile` / `existingEntityFiles`; emit `'files'` for direct operations (not inside
`save`). Document it in the README table.

**…add a compile state transition.** Extend the state table in the header of `compiles.ts` and the
README, test every source state (including cancelled, finished, interrupted and *finishing* — a
`done(succeeded)` still copying the build), persist via `commitChange` (never write `compile.json`
yourself). Anything that awaits between checking and changing a record must be guarded against
concurrent `cancel` / `done` calls (see `finishing`).

**…add a server diagnostic.** Use `serverDiagnostic(code, severity, file, message)` in `store.ts`
(id `server:<code>:<file>`), document it in the store header + README table, and ask for a spec line.

**…touch git behaviour.** Add a test with a real repository in `git.test.ts` using the deterministic
`gitEnv()` helper — both with an identity in the temp global config and without one — and include the
nested-repository case when pathspecs are involved. Windows: file names with `*` / `?` / `"` / `:` cannot
exist there (use `GLOB_FILE`-style look-alikes); a fake `git` is `process.execPath` plus a module loaded
through `NODE_OPTIONS=--require` (shebang scripts cannot be `execFile`d on Windows); settings that differ on
Windows (`core.fileMode=false`, `core.autocrlf=true`, `core.ignorecase=true`) can be set in the test repo
on Linux too.

**…add an HTTP route.** Add the row to the spec §5.4 table (ask the spec owner) and the type to
`src/shared/api.ts` when the UI or client uses it. Test first in `http.test.ts` against the real temp
project: happy path, every 400 (missing / repeated / invalid parameters, non-object body), 404 / 409, the
side effects (files, git, bridge state) — then implement in `apiRouter`. Document additive response
shapes in the README table.

**…add an agent event type.** Extend `AgentEventType` in `src/shared/types.ts` (spec owner), write its
instruction builder + tests in `instructions.ts`, queue it with `bridge.enqueue(...)` from the route that
produces it, add a row to spec §6.2 and the `templates/project/AGENTS.md` event table (their owners), and
cover it in `client/client.integration.test.ts` (the agent receives it through `wait`).

**…change the compile pipeline.** State transitions belong in `compiles.ts` (see above); what the user
sees (`compile` status, notifications, events) belongs in the compile routes of `http.ts` — keep
`syncCompileStatus()` the single place that decides the `compile` status.

**…add a CLI option or command.** `parseCli` (tests in `cli.test.ts` › parseCli), the `HELP` text, the
README table and spec §5.1. Anything that starts a server needs a spawned-process test, spawned through
`spawnNodeWatched` from `testSpawn.ts` so it never outlives a killed test runner (exit codes and
printed lines are part of the contract — the e2e fixture parses `listening on <url>`; new informational
lines go **after** the four documented ones and `previews on <url>`). Environment switches read by
`parseCli` get a matching entry in the env scrub lists of `cli.test.ts` and `e2e/project.ts`.

**…touch previews.** Serving logic lives in `preview.ts` (tests: `preview.test.ts` — traversal, the
`latest` resolution, "only previews" checks), the redirect in `http.ts`, the listener in `server.ts`.
Prove security properties in a real browser too (`e2e/server-preview.spec.ts`: a page on the preview
origin must not be able to read or write the API or open `/ws`).

**…touch push / pull (M7).** Pure rules first in `gitRemote.test.ts` (URL tables per platform, seeded fuzz,
parsing, env with Windows variable names); behaviour against real bare repositories in temp folders with a
space and Unicode in every path in `gitRoutes.test.ts` (a second clone moves the remote; a hanging
`GIT_SSH_COMMAND` node script with a child proves the tree kill — assert the pids are gone). A real 401
server proves "never prompts". Mutation-check every refusal. Then real Windows:
`node scripts/win-test.mjs --key <k> -- npx vitest run --project node src/server/gitRemote.test.ts src/server/gitRoutes.test.ts`.

**…touch the MCP transport (M6).** Read [`mcp/README.md`](mcp/README.md). Protocol rules in
`protocol.test.ts` (in memory, every error code), session behaviour in `session.test.ts` (an in-memory
duplex with the real bridge: races on seeded schedules — assert "answered or queued, exactly once"), then the
real server with the official client in `integration.test.ts` (results are validated against each tool's
`outputSchema` once `listTools()` ran) and behind the seeded relay in `relay.test.ts`. Observe a wait cap
through the progress `total` (start the server with `mcp: { progressIntervalMs }`) and cancel the call —
never wait 540 s. Then real Windows (named pipe):
`node scripts/win-test.mjs --key <k> -- npx vitest run --project node src/server/mcp`.

**…touch terminals (M5).** Pure parts first (stream.ts, shells.ts with an injected system, killTree.ts
parsers, token.ts) — exhaustive and seeded. Sessions with the fake backend for timing rules (fake timers:
prompt detection, flow control) and with REAL PTYs for behaviour (`sessions.test.ts`: every backend ×
every shell dialect). Routes and security through a real `startServer` (`routes.test.ts`: token, origin,
socket, preview, flags, protocol). Commands typed in tests must print something the typed text does not
contain (`hi_$((6*7))` → `hi_42`, `cwd=[…]`) — the shell echoes the input. Then real Windows:
`node scripts/win-test.mjs --key <k> -- npx vitest run --project node src/server/terminal`.

**…touch startup or shutdown.** Test with real processes / servers in `server.test.ts` or `cli.test.ts`:
instance files created and removed, the socket reachable via `http.request({ socketPath })`, a second
start → AlreadyRunningError / exit 3, stale takeover, shutdown under 3 s with a blocked wait, the
process exiting on its own after `close()` (no leaked handle), and a doubled signal (SIGINT + SIGTERM at
once; Windows: Ctrl+C + Ctrl+Break) still cleaning up. Run the same files on real Windows
(`node scripts/win-test.mjs --key <k> -- npx vitest run --project node src/server/<files>`).

**…touch the transport or the process model on Windows (spec §10).** Platform differences go into a
pure helper that takes the platform (`platform.ts`, `chooseSocketPath(root, platform)`,
`browserCommand(url, { platform })`) and is tested for every platform on every OS; then a real-Windows
run. The agent socket there is a named pipe (`\\.\pipe\halugraph-<hash>`: no file, nothing to chmod or
delete; the python client uses TCP); a test that listens on "a socket" itself uses
`testSocketPath(dir, name)`. Windows has no SIGTERM and no way to signal another process gracefully
(`child.kill()` = TerminateProcess): a test stops a server with `signalChild(child, gracefulStopSignal())`
(a real Ctrl+Break; spawn with `signals: true`) or `POST /api/shutdown`, and forces with `forceKill`
(`taskkill /T /F`). Node kills the non-detached children of a dying process on Windows (kill-on-close job
object) — `spawnNodeWatched` therefore spawns detached there unless `signals: true`. Never let two processes
share a stdin pipe on Windows (the second one hangs at startup). Remove temp folders with `removeTree` / `removeTreeSync`
(retried as a whole, at most 10 s: EBUSY / EPERM while handles close — never fs.rm's own `maxRetries`,
which retry per entry and can stall a hook for minutes). Test ports never come from the ephemeral range
(Windows hands those out sequentially, so "the port after an ephemeral one" is the next process's):
see `server.test.ts` `busyPortWithFreeNext`. Never skip a test on Windows silently: name the reason in
the title or a comment and add the Windows counterpart.

## Process (TDD)

See [`PROCESS.md`](PROCESS.md). In short: red → green → mutation check → refactor; run only this area
(`npx vitest run src/server client`, ≈ 30 s) and the typecheck grep; done means tests green, typecheck clean,
README / AGENTS updated, spec / CHANGELOG lines handed to the coordinator.
