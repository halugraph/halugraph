# src/server — the halugraph server

One Node process per project (`halugraph <project>`). It owns the project's files, commits every save
with git, snapshots graphs for the AI compiler, tracks compiles, talks to the AI agent (event queue,
dialogs, statuses), serves the web UI and — on a **second port, i.e. their own origin** — the previews,
and knows which servers are running on this machine. Two layers:

* the **core** (`paths`, `fsutil`, `templates`, `init`, `git`, `store`, `assets`, `assetSniff`, `watcher`,
  `instance`, `timestamp`, `compiles`) — files, attachments, git, compiles; no HTTP;
* the **server layer** (`bridge`, `instructions`, `security`, `state`, `http`, `assetRoutes`, `preview`,
  `html`, `ws`, `server`, `cli`, `open`) — the agent protocol, the HTTP / WebSocket API, the preview
  origin, composition and the command line;
* *(M5)* **terminals** (`terminal/`) — PTY sessions in the project root for the web UI's terminal panel and
  the agent launcher, behind a per-launch token (see [`terminal/README.md`](terminal/README.md));
* *(M6)* **MCP** (`mcp/`) — the agent protocol over the Model Context Protocol: `GET /mcp` upgrades from the
  project's relay, a hand-rolled MCP core, the tools / resources / prompts over the same bridge, store and
  compile manager (see [`mcp/README.md`](mcp/README.md));
* *(M7)* **push / pull and the cloud's needs** (`gitRemote`, `gitRoutes`, `activity`) — `/api/git/*` with the
  user's own credentials, `GET /api/activity` for the idle rule, and **hosted mode** (`StartOptions.hosted`):
  the same server as a project server inside a cloud workspace (spec §13.1).

The shipping pieces around it live outside this folder: `bin/halugraph.js`, `scripts/build.mjs`,
`scripts/dev.mjs` (tested here in `scripts.test.ts`) and the Playwright fixtures in `e2e/`.

Working on this folder? Read [`AGENTS.md`](AGENTS.md) (rules) and [`PROCESS.md`](PROCESS.md) (loop,
testing techniques, review checklist) next. The binding contract is [`docs/spec.md`](../../docs/spec.md)
§2 (layout), §5 (server) and §8 (compile folders).

## Module map

| file | what | spec |
|---|---|---|
| `paths.ts` | layout constants, `findTemplatesDir` / `findUiDir`, safe path resolution, entity files, **`StoreError`** | §2 |
| `fsutil.ts` | `atomicWrite`, `copyDir`, `walkFiles`, `rmrf`, `exists`, `sha1`, `isTempFile`, `Mutex` | §5.5 |
| `templates.ts` | `materializeTemplate` — seed `templates/project` into a folder | §2 |
| `init.ts` | `isProject`, `initProject` — seed + git policy + initial commit | §2 |
| `git.ts` | `Git` — init / commitAll / head / log / toplevel via `execFile` (never a shell) | §5.5 |
| `store.ts` | `ProjectStore` — reads / writes / lists graphs, node types, `.hlg`; save (partial `.hlg` merged; referenced attachments committed, unreferenced uploads left untracked); case-collision 409s, Windows-reserved names 400; echo bookkeeping; `assets` (the AssetIndex), `assetList()`, `cleanupAssets()`; *(agent compiles)* `holdAssets(files, compileId)` — files a compile snapshot is copying count as used | §5.4, §5.5, §12 |
| `assets.ts` | `AssetIndex` — the project's `assets/`: streamed, content-addressed uploads (sha256, size limit → 413, dedup, case-only name clashes), the listing with cached facts, `open` (for serving), `remove`; `'change'` | §12 |
| `assetSniff.ts` | `sniffAsset` — MIME type by magic bytes + image size / media duration (pure, never throws); `isPassiveType` (what is served without a CSP sandbox); *(M7)* `isScriptingType` — every WHATWG JavaScript MIME type (`text/javascript1.0`–`1.5`, `text/livescript`, `x-` forms, a `+javascript` suffix …) and `application/(x-)wasm`: the same rule as the gateway's (a test compares them) | §12 |
| `atto.ts` | `AttoIndex` / `attoRouter` — *(atto view)* the listing of `atto/**/*.atto` and the text of one: read-only, opened without waiting, at most 256 KB, no way out of the project; `'change'` | §15.1 |
| `watcher.ts` | `watchProject` — chokidar → coalesced `FileChange[]`, own writes suppressed (only those the server made after the watcher's last report of an outside change of the path) | §5.5 |
| `instance.ts` | `util/instance.json`, socket path rule (Windows: named pipe), liveness probe, `$HALUGRAPH_HOME` registry; *(installers)* `app` read and written, `liveInstancesUnder(dir)` | §5.2, §10 |
| `platform.ts` | *(M4)* transport / process differences as pure helpers taking the platform: `pipePath`, `isPipePath`, `rootKey`, `stopSignals`, `userShell` (the user's terminal: POSIX; Windows Git Bash / PowerShell / cmd), `agentStartLine` + `userShellQuote` (built on `shared/shellCommands.ts`, like the UI's connect card), `reservedPort` / `deniedPortProblem` (Windows excluded port ranges) | §10 |
| `staticGuard.ts` | *(M4)* `isCanonicalRequest(root, urlPath)` — one name per served file: on Windows a file is served only under its real on-disk name (no 8.3 short name such as `GITIGN~1`, no `:stream`, trailing dot / space, device name, junction); *(M7)* on every platform only when its real path (and a folder's `index.html`) is inside the served folder's real path; *(round 4)* bounded work per request: `requestSegments` refuses a path over 4096 characters or 64 segments before any file system call, and the existing part of a missing path is found by `lstat` from the served folder down (stops at the first missing component), then one `realpath`; *(round 5)* a backslash separates folders on Windows only: on Linux / macOS a request path holding one (a segment `a\b`, `%5C` decoded) → 404 before any file system call (it would be checked as two names and served as one); `isLinkFreeFolder(root, dir)` — no link on the way from the project root to a served folder; used by the preview listener and the UI static files | §10, §13.7 |
| `timestamp.ts` | compile ids `YYYYMMDD-HHMMSS[-n]` | §5.6 |
| `compiles.ts` | `CompileManager` — snapshot, records, lifecycle, `build/latest`, `latestBuild()`, seeded app folders (`previousFor`, preparing, `close()`), `remove()`; *(agent compiles)* steps 1–3 under the save lock with the attachment names held, `request(…, {by, reason, message, requireApp})`, `cancel(id, {summary, onCancelled})` | §5.6, §8 |
| `seedCopy.ts` | `copySeed(src, dst, opts)` — the previous compile's `app/` → the new one (copy-on-write clone, symlinks as symlinks, exclusions, bounded concurrency, abortable) | §5.6 |
| `bridge.ts` | `AgentBridge` — event queue + long-poll waiters, presence, statuses, notifications, log, agent diagnostics, dialogs; *(M6)* `AgentPresence.transport`, presence holds (`holdPresence`), `cancel({ activity: false })`, per-dialect event texts (`enqueue(e, { mcpInstructions })`, `inDialect`), `answerUndelivered`, the `'log'` event; *(compile updates)* the agent's compile (`setAgentCompile`, set on delivery of a `compile` event; `compileEnded` on `compile done` / a cancel) → `LogEntry.compileId`; *(agent compiles)* turns per consumer (`turn`, `workingOn`, `reserveTurnRequest`, `noteUserCompile`, `compileDelivered`, dialogs of a turn reopened by their `answer` event); *(background tasks)* owns the `TaskBoard`: the `task` events, the hold of `compile` events (`takeNext`), the workers' log lines; *(tracked prompts)* the entries of the stored conversation (`BridgeOptions.record` → `stored`), what a left-out one takes with it, `unquote`, `forget` | §5.6, §6, §6.4–§6.7 |
| `conversation.ts` | *(tracked prompts)* `ConversationStore` — the one writer of `agents/conversation/*.md`: the choice (git config), the queue, a new file once git tracks the current one, the hold during halugraph's own commit (`duringCommit`), what git knows of the folder (`committed`, `ignored`; in the background), reading (`fresh`: hello's look at the files, 0.5 s at most), deleting | §6.7 |
| `brief.ts` | *(assistants, spec §13.19)* `createBrief`: `GET /api/brief` and `/api/brief/item` — news and its cursor, waiting, the limits (`BRIEF_LIMITS` in `src/shared/api.ts`); reads `AgentBridge.briefSource`, changes nothing |
| `tasks.ts` | *(background tasks)* `TaskBoard` — the background tasks of this server run, pure: validation, the state table, the limits (8 open, 20 ended kept, texts of 2000 characters), the refusals | §6.6 |
| `instructions.ts` | the imperative `instructions` text of every agent event (+ the hello text); *(M6)* two dialects: `cli` (the client's commands, unchanged) and `mcp` (the MCP tools with JSON arguments, `mcpCall`), `mcpServerInstructions`, `MCP_PROCESS_NOTE`; *(M7)* hosted: compile step 9 and a hello line name `hosted.localPreviewBaseUrl`, and — when the image sets `HALUGRAPH_PLAYWRIGHT_VERSION` (`hosted.playwrightVersion`) — that Playwright and its browsers are installed (never install others); *(agent compiles)* the `message` text's step 4 (per origin and project), `compileRequestedInstructions`; *(chat first)* its form for `view: 'chat'`; *(background tasks)* the hand-over lines (`tasks: true`); *(graphs by default)* message step 2 in three forms (`drawStep`); `taskStartedInstructions`, `taskShowInstructions` (a compile: `compileInstructions` with `worker`), `taskInstructions` | §6.2, §6.5, §13.7 |
| `siteWords.ts` | *(brands, spec §13.18)* `say`: a sentence of ours in the words of the site this process serves (`setSiteNames`, once, from the project server's spec; never on one's own computer); `agentNames()` for the agent. `siteWords.test.ts` fails for a new string with halugraph's name that does not go through it |
| `projectManual.ts` | *(agent compiles)* `projectAgentFacts(root)` — the project's own client has `compile request` (`CLIENT_VERSION` ≥ 0.2.0, first 16 KiB), *(background tasks)* has `task` (`clientHasTasks`, ≥ 0.3.0), *(graphs by default)* has `edit` (`clientCanEdit`, ≥ 0.4.0), and its AGENTS.md names `compile request` and `process/graphs.md` (absent: no AGENTS.md it can read; `hasGraphGuide`: it does and the file is there); regular files inside the project only (opened non-blocking where the OS can, `fstat` on the handle), cached by real path, size and mtime | §6.2 |
| `security.ts` | Host / Origin / Fetch Metadata / JSON-content-type guard (+ CORP header), 10 MB JSON parser, WebSocket upgrade check, `checkRequest`; *(M5)* `isTcpRequest` (fails closed), `isLoopbackHost`; `isUserRequest` (TCP and without the agent client's header) | §5.3, §11 |
| `state.ts` | `HeadTracker` (cached short HEAD sha), *(graphs by default)* `UncommittedTracker` (do graphs, node types or `.hlg` differ from HEAD), `buildServerState` | §5.4 |
| `http.ts` | `createApp(ctx)` — every `/api/*` route, `/preview/*` → 302 to the preview origin (*(M7)* hosted: the local listener `hosted.localPreviewBaseUrl`), the UI (SPA fallback, deep paths → `/`, "UI not built"); *(M5)* `ctx.terminals`: the terminal routes (terminal/routes.ts), the terminal token as a meta tag in the served page, `ServerState.terminals`; *(M6)* `createAgentOps(ctx)` — hello, the compile lifecycle (+ `compile` status, done notifications), resolved graphs, agent diagnostics: one implementation for the routes and the MCP tools; events queued with their MCP text; a plain `GET /mcp` → 426; *(installers)* `GET /api/dependencies` (`ctx.dependencies`) and `ProjectInfo.install` (`ctx.install`: `installInfoSource`); *(agent compiles)* `AgentOps.requestCompile` (`POST /api/compile`, `POST /api/compile/request`, MCP `compile_request`), `normalizeReason`, `ctx.agentCompileGate`, the 403 of `POST /api/agent/message` off TCP and its `origin`; *(background tasks)* `AgentOps.taskStart` / `taskUpdate` / `taskShow` / `taskCancel` | §5.4, §5.6, §6.5, §11, §14.2, §14.7 |
| `assetRoutes.ts` | `assetRouter(ctx)` — `PUT /api/assets` (raw upload), `GET /api/assets[/<file>]` (list; serve with nosniff / CSP sandbox / ETag / Range), `POST /api/assets/cleanup`; *(M7)* `servedType` never answers with a scripting type | §12 |
| `gitRemote.ts` | *(M7)* the pure rules of push / pull + the runner: `checkRemoteUrl` (accepted / refused remote URLs per platform), `stripCredentials` / `redactCredentials`, `chooseRemote`, `isValidRemoteName`, parsing (`parsePushPorcelain`, `parseAheadBehind`, `countStatusEntries`, `lastProgressLine`), `classifyGitFailure` (→ `auth-failed` / `full` / `failed` + hint), `remoteGitEnv` (no prompts, no askpass program, BatchMode ssh) + `NO_ASKPASS_CONFIG`, `runGit` (timeout / `kill()` end the whole process tree; *(round 5)* `stderrTruncated` when it kept only the last 256 KiB of stderr), *(round 5)* `mergeRefusal` (the paths git named when it refused a merge — its own first line at the start of a complete stderr only); *(D7)* `listTreeSymlinks` (a commit's symlinks and targets, as bytes) and `escapingLinks` (those leading out of the project folder: `checkTreeLinks` of `src/shared/treeLinks.ts`, the one rule shared with the cloud's import) | §13.8 |
| `gitRoutes.ts` | *(M7)* `GitRemoteService` (GitRemoteInfo, add a remote, push, pull — fetch outside the save lock, symlink check, merge under it with a clean tree, conflict → abort, a merge that does not succeed undone where it wrote (round 5: git's refusal too, the paths it names kept) —, hosted bundle pulls through an fsck quarantine, operations kept 1 h, one at a time, `close()`) and `gitRouter` (`/api/git/*`); `isLoopbackPeer`, `githubBranchUrl` | §5.4, §13.8 |
| `activity.ts` | *(M7)* `AgentActivity` (the last agent request that is not hello / ping / wait / list_events / wait_for_event), `isAgentActivityRequest`, `isAgentActivityTool` — for `GET /api/activity` | §5.4, §13.4 |
| `preview.ts` | `createPreviewApp(ctx)` — the preview listener: `/preview/<id>/` + `latest` (read from `build/<id>/` directly), an index of builds; no API / UI / WebSocket; *(M7)* hosted: also admits the public preview origin (`security.allowOrigins`) | §5.3, §5.4 |
| `html.ts` | `escapeHtml`, `htmlPage` — the small self-contained pages (UI not built, preview 404, build index), *(brands)* in the site's colours, `sayHtml`: `say` for a sentence that is HTML; *(M5)* `injectMeta` | — |
| `ws.ts` | `attachWebSocket` — `/ws`: state on connect, coalesced state broadcasts, relays, heartbeat; leaves `/ws/terminal/*` to terminal/routes.ts and *(M6)* `/mcp` to mcp/endpoint.ts | §5.4 |
| `graphEditLog.ts` | *(graphs by default)* `graphEditLogText(summary, changes)`: the user's log line about a batch of graph operations |
| `graphChanges.ts` | *(graphs by default, spec §5.5)* `GraphChanges`: the agent's graph changes in memory (the cards), the former files of the newest 50, which commit has them; `takeUndone('message' \| 'edit')`: what was undone, once for the next message delivered and once for the next edit; `undoFiles`: what an undo makes of one graph, never at the cost of later work |
| `server.ts` | `startServer(opts)` — init, instance lock, TCP + preview listener + agent socket (unix socket / Windows named pipe), wiring, watcher (polling), *(M5)* terminals (`terminal`, `terminalPlugins`, `maxTerminals`), *(M6)* the MCP endpoint on TCP + the agent socket (`mcp` tuning, `RunningServer.mcp`), graceful `close()`; *(agent compiles)* `HostedStartOptions.agentCompileGate` → `createAgentOps`; *(M7, zip)* `HostedStartOptions.agentFiles` / `dismissAgentFiles` (functions of the root, set only by the cloud's project-server entry) handed to the launcher bound to the root — local mode has neither (`cloudOnly.test.ts`); *(installers)* no new project inside an install folder or `$HALUGRAPH_HOME` (`halugraphHome`; `StartupError.code` `init-refused`, `git-missing`), instance.json `app` (default `appDir()`), the idle stop of `--desktop` servers (`idleStop`, `RunningServer.idleStop`; `serverDesktop.test.ts`) | §5.2–§5.5, §6.5, §10, §11, §13.15, §14.5 |
| `mcp/` | *(M6)* the MCP transport: framing, the hand-rolled protocol core, the tools / resources / prompts, wait caps, sessions, the `/mcp` endpoint — see [`mcp/README.md`](mcp/README.md) | §6.5 |
| `cli.ts` | `halugraph` commands, output lines, exit codes, signal policy (`main`, `run`, `parseCli`, `createSignalHandler`); *(M5)* `--no-terminal`, `--allow-remote-terminal`, `HALUGRAPH_NO_TERMINAL`, `terminalLines`; *(installers)* the no-path rules, `--desktop` / `--detach`, `check` / `update` / `uninstall`, `stop --all [--app-under]` (through `desktop/flow.ts`, `desktop/commands.ts`; `CliDeps` for the tests) | §5.1, §11, §14 |
| `terminal/` | *(M5)* PTY backend loader (`@lydell/node-pty` → `node-pty` → python helper), shells, sessions (replay, titles, flow control both ways, kill of the whole tree — also after a hard kill: `reaper.ts`), token, routes + WebSocket, the agent launcher — see [`terminal/README.md`](terminal/README.md) | §11 |
| `desktop/` | *(installers)* desktop starts and installed copies: install folders and the files in `<B>` (`install.ts`: `installedCopy`, `insideInstallFolder`, `initRefusal`, `installInfo` …), the folder rules (`classify.ts`: `classifyFolder`, `projectContaining`); the picker and dialogs (`picker.ts`, `dialogs.ts`), the login-shell PATH (`shellEnv.ts`), the flow (`flow.ts`), `--detach` (`detach.ts`), the idle stop (`idle.ts`), the CLI's desktop commands (`commands.ts`, `hooks.ts`), `recent.json` and the logs; updates, the dependency report, the start page — see [`desktop/README.md`](desktop/README.md) | §14 |
| `open.ts` | open the browser (`$BROWSER`, macOS, Windows, WSL, xdg-open) | §5.1 |
| `testSpawn.ts` | test-only (never bundled): `spawnNodeWatched(args, opts)` — every test that starts a real server spawns it through this (`e2e/parent-watch.mjs` preload + stdin pipe), so it stops even when the runner is SIGKILLed; *(M4)* `signalChild` (real Ctrl+C / Ctrl+Break on Windows), `gracefulStopSignal`, `forceKill` (`taskkill /T /F` on Windows), `removeTree` / `removeTreeSync` (retried as a whole for at most 10 s — not fs.rm's per-entry `maxRetries`), `pythonCommand` | — |
| `testWindows.ts` | test-only: `shortNameOf(file)` — the 8.3 short name of a file on Windows (null elsewhere / when the volume has none), for the alias tests of the static file servers | — |
| `testSocket.ts` | test-only: `testSocketPath(dir, name)` — a unix socket file, on Windows a unique named pipe | — |

Every module has a sibling `*.test.ts`; `scripts.test.ts` covers `scripts/build.mjs`, `bin/halugraph.js`
and `scripts/dev.mjs`; `e2e-project.test.ts` covers the Playwright harness helpers in `e2e/project.ts`.

## How the pieces fit

`startServer({ root, port, host, explicitPort, previewPort, poll, uiDir, open, name, description, allowOrigins, socket, git, seedCopy, maxAttachmentMb, log, terminal, terminalPlugins, maxTerminals, mcp, hosted })`
(`server.ts`) is the composition root; `cli.ts` only parses arguments, prints and handles signals.

```ts
const root = canonicalRoot(opts.root);                  // same folder → same string (hashes, instance.json)
if (!(await new Git(root).isAvailable())) throw new StartupError('git is not installed', hint);
await withStartLock(root, async () => {                 // <tmp>/halugraph-<sha1(root)>.starting.lock
  if (!(await isProject(root))) await initProject(root, { name, description });
  const { running } = await detectRunningInstance(root); // stale instance.json + socket are removed
  if (running) throw new AlreadyRunningError(root, running.url, running.pid);   // CLI exit 3
  // store, compiles.load() (interrupted → failed), bridge, head
  // createApp(ctx) → the same Express app on TCP (port … +20) and on the unix socket (or none)
  // createPreviewApp(…) → the preview listener on its own port (first free after the main one)
  // attachWebSocket(tcp) and the wiring below, watchProject(), then writeInstance() + register()
});
```

| source | event | goes out as |
|---|---|---|
| `AgentBridge` | `'change'` | coalesced `{type:'state'}` (≤ 1 per 50 ms) |
| `AgentBridge` | `'notification'` | `{type:'notification'}` (+ state) |
| `CompileManager` | `'change'` | `{type:'compile'}` + state |
| `CompileManager` | `'removed'` (a deleted compile) | state (the record is gone from `compiles`) |
| `ProjectStore` | `'files'` (API writes: `PUT` / `DELETE /api/graph\|node`, `POST /api/graphs/edit`, e.g. the agent) | `{type:'files'}` — exactly once per write (`.hlg` changes refresh `ProjectInfo.hlg`) |
| `ProjectStore` | `'saved'` | `{type:'saved'}`, HEAD refresh, `.hlg` refresh |
| watcher | external changes (echoes of the server's own writes suppressed) | `{type:'files'}`, HEAD refresh |
| `HeadTracker` | `'change'` | state |
| `AssetIndex` (`store.assets`) | `'change'` (upload, cleanup, the watcher's `assets/` events → `refresh()`) | state (`ServerState.assets`) |
| `TerminalManager` *(M5)* | `'change'` (session opened / exited / deleted, title, size) | state (`ServerState.terminals`) |
| store `'files'` + watcher, `.hlg` refresh, `CompileManager` `'change'` / `'removed'`, `AssetIndex` `'change'` *(M6)* | the same events | MCP `notifications/resources/updated` (subscribed resources) and `…/list_changed` (`mcp.filesChanged`, `projectChanged`, `compileChanged`, `compileRemoved`, `assetsChanged`) |
| `AgentBridge` `'log'` *(M6)* | a new log entry (source `server`) | MCP `notifications/message` (`mcp.log`) |

HTTP handlers map `StoreError` to `{ error: err.message, hint: err.hint }` with `err.status`
(`isStoreError(e)` also recognises errors from a duplicated module instance in a bundle).

## Paths (`paths.ts`)

* Constants: `HLG_FILE` `.hlg`, `GRAPHS_DIR` `graphs`, `NODES_DIR` `nodes`, `AGENTS_DIR` `agents`,
  `COMPILES_DIR` `agents/compiles`, `BUILDS_DIR` `agents/compiles/build`, `LATEST_BUILD` `latest`,
  `UTIL_DIR` `util`, `INSTANCE_FILE` `util/instance.json`, `SOCKET_FILE` `util/halugraph.sock`.
* `findTemplatesDir(from?)` searches upward from this module (`import.meta.url`) for `templates/project`;
  works from `src/server` (tsx) and from a bundled `<app>/dist/server/cli.mjs` (a test bundles it with
  esbuild). Throws when nothing is found.
* `findUiDir(override?, from?)`: `override` (`--ui-dir`), else `$HALUGRAPH_UI_DIR`, else the first
  `dist/ui/index.html` upward. An override without `index.html` → `null` (serve the "UI not built" page).
* `safeJoin(root, rel, platform?)` rejects `../x`, `a/../../b`, absolute paths, NUL bytes, `:` (a Windows
  drive or alternate data stream) and `\` (project paths are `/`-separated) with StoreError 400 — on every
  platform; on win32 also segments ending in `.` or a space (Windows drops those: `a.` is `a`).
* `isInside(child, parent, platform?)` — the one containment check (safeJoin, seed-copy symlink rebasing,
  store pruning, the watcher filter): on win32 case-insensitive, both separators, any drive-letter case,
  UNC paths, `\\?\` / `\\.\` prefixes seen through (`stripWin32Prefix`); a different drive is never inside.
  Pure: the `platform` argument lets both rule sets be tested on every OS.
* `entityFile(root, 'graph' | 'node', name)` → `{ abs, rel, exists }`; `graphFile` / `nodeFile` → abs.
  An existing file wins (`.yml` before `.yaml` for graphs, `.yaml` before `.yml` for node types); new
  files get `.yml` (graphs) / `.yaml` (node types). Invalid names (`isValidEntityName`) → StoreError 400.
  Existing files count only with their **exact spelling** (`existsWithExactCase`, by `readdir`): on a
  case-insensitive disk (Windows, macOS) `Main` does not find `main.yml`, so reads, writes and deletes
  behave as on Linux.
* `nonPortableNameProblem(name)` (defined in `src/shared/names.ts` — the UI applies the same rule —
  and re-exported here) → why Windows cannot store a (valid) graph / node type name, or null:
  a segment that is a reserved device name (`WINDOWS_RESERVED_NAMES`: `con prn aux nul com0–9 lpt0–9`,
  case-insensitive, also before an extension: `con.v2`) or ends with a dot. The store refuses such names
  when they are **created**, on every platform (see Store).
* `canonicalRoot(root, platform?, realpaths?)` resolves symlinks of the existing part of the path (a
  missing tail is appended as given). *(M4)* On Windows it gives the **on-disk case** and an upper-case
  drive letter (`c:\users\me\my synth` → `C:\Users\Me\My Synth`, via `realpathSync.native`) and drops
  `\\?\`; a **subst or mapped network drive keeps its letter** (native would give the target folder / the
  `\\server\share` path — cmd.exe cannot `cd` to a UNC path), with the on-disk case below it; a file system
  without a native realpath falls back to the JS one. POSIX (macOS too) is unchanged. Pure with an
  injected `Realpaths` (tests: a fake disk). `realpathOr(p)`
  (`realpathSync.native`: long names and on-disk case on Windows) and `sameFolder(a, b)` compare folders
  by the platform's rules (git prints `C:/Proj` for a top level on Windows).

## Files (`fsutil.ts`)

* `atomicWrite(file, content, opts?)`: temp file `.<name prefix>.<pid>.<rand>.tmp` in the same folder,
  then `renameRetrying`; parent folders created; the replaced file's mode is kept (POSIX); a folder pruned
  concurrently is re-created. Only the first 40 characters of the name go into the temp name, so files
  whose names are close to the 255-byte limit can still be written.
* `copyDir(src, dst, { overwrite = true, filter, linksInside })` → copied files (sorted posix paths). Keeps mode
  bits (POSIX), copies file symlinks as files, never follows directory symlinks, skips dangling links.
  *(M7)* `linksInside`: a file symlink is copied only when its real path is inside `src`'s (the copy of a build to
  `build/latest` — a link to `~/.claude/.credentials.json` never becomes a plain file there).
* `rmrf(p)`: `rm -rf`, retried **as a whole** on ENOTEMPTY / EBUSY (and on Windows EPERM / EACCES), ~2.8 s
  at most. Never Node's `maxRetries`: the async `fs.rm` retries every nested entry with its own budget, so a
  folder that stays locked costs (maxRetries + 1)^depth attempts — measured on Windows with a process
  whose current folder is 3 levels down: 0 → 6 ms, 1 → 0.4 s, 2 → 2.2 s, 3 → 6.9 s, 10 → minutes.
* `walkFiles(dir)` → sorted posix paths, skipping dotfiles and temp files (`isTempFile`: `*.tmp`, `*~`,
  vim swap, emacs `#x#` / `.#x`).
* `copySeed(src, dst, { signal?, concurrency? = 8, beforeEntry?, symlink? })` (`seedCopy.ts`, spec §5.6) →
  `{ files, links, dirs, skipped, unlinked }`. `dst` must not exist (`EEXIST`). Copies everything of an
  app folder except `dist` at its top (a folder, file or symlink — a relative `dist` link would point the
  new compile at the old one's build) and — outside `node_modules/` — `*.log` and temp files
  (`isSeedExcluded`); `node_modules/` (incl. `.vite`) is copied verbatim. Files:
  `copyFile(…, COPYFILE_EXCL | COPYFILE_FICLONE)` — a copy-on-write clone where the file system supports
  it, a normal copy otherwise, never a hard link; permission bits kept. Symlinks: recreated from
  `readlink` (never followed — a link to an outside folder or a cycle is copied as the link); an absolute
  target inside the seed is rebased into the copy (`isInside`: case-insensitive on Windows). Without the
  symlink privilege (Windows: EPERM) a file link is copied as its file, a folder link becomes a junction,
  a dangling link is skipped — listed in `unlinked`. FIFOs / sockets / devices are skipped and listed.
  A fixed pool of `concurrency` workers (one file operation each at a time) takes entries from one
  depth-first queue; folders are read in batches of 64 (`opendir`), and a folder reader copies entries
  itself once 1024 are queued — memory stays bounded and no event-loop turn does much work, also for
  100k files in one folder (measured on ext4/WSL: 100k files, 8k folders ≈ 7 s, +5 MB RSS, < 2 ms
  event-loop lag; the per-entry task design before used +270–340 MB and stalled 0.7 s on a flat folder).
  No `stat` per copied file (it doubled the time). `signal` is checked before every entry; on abort or
  error it rejects only once every in-flight operation settled (the caller then removes the partial
  copy without racing a late write). `beforeEntry` is a test hook (hold / slow / fail a copy).
* `Mutex.run(fn)` serializes async work (a failing task does not block the queue).

### Windows (spec §10 "Filesystem")

* **Transient locks.** Antivirus, the search indexer, an editor or the preview server reading a file make
  a rename / mkdir / unlink fail for a moment with EPERM / EBUSY / EACCES. `transientRetryDelay(code,
  attempt, platform)` is the pure policy (win32 only, those three codes, delays
  `TRANSIENT_RETRY_DELAYS_MS` = 10, 20, 40, 80, 160, then 250 ms × 10 ≈ 2.8 s); `retryTransient(op, opts,
  permanent?)` applies it; `renameRetrying(from, to)` never retries onto an existing folder or a read-only
  file (Windows reports those as EPERM too; they cannot succeed). Used by atomicWrite (rename + mkdir),
  the compile folder moves and `build/latest` swap, asset placement / removal and entity deletes. Tests
  inject failing fs calls and a recording `sleep` (`RetryOptions`), so the policy is tested on Linux too.
* **No permission bits.** `chmod` is skipped on win32 (atomicWrite, copyDir, materializeTemplate). A
  file with the **read-only attribute** (the only "mode" Windows has) is replaced by atomicWrite as POSIX
  replaces a 0444 file (and as `fs.rm` deletes one on Windows): the attribute is cleared for the rename
  and set again, so it stays read-only for other programs *(M4 review decision)*. The launchers are
  committed as 100755 anyway (Git `executable`, see Git).
* **A file another program holds** (an editor, OneDrive / Dropbox, a virus scan) past the retries, or —
  POSIX — no write permission: a store write / delete of a graph, node type or `.hlg` → StoreError
  (`fileAccessProblem`): EBUSY, and on Windows EPERM / EACCES → **409** "cannot write graphs/x.yml: another
  program is holding the file (EBUSY)" + a hint to close it; POSIX EACCES / EPERM → 500 "permission
  denied"; EROFS → 500. Never "internal error … halugraph bug" *(M4 review)*. *(M7)* ENOSPC / EDQUOT → **507**
  "cannot write graphs/x.yml: the disk is full (ENOSPC)" with `DISK_FULL_HINT` (paths.ts; also a save's commit,
  see Store, and anything else through http.ts's error handler).
* **Never `fs.cp` / `fs.cpSync` for trees.** Node 22.20 on Windows: `cpSync(…, { recursive: true })` copies
  *nothing* (no error) into a destination with non-ASCII characters, and a non-ASCII *source* ends the
  process (exit 9, no exception). `copyDir` (readdir + copyFile) is used instead; a test scans the server
  sources for `cp` / `cpSync`.
* **Symlinks** need Developer Mode or an elevated process: `copySeed` falls back on EPERM (file link →
  a copy of the file, folder link → a junction, dangling → skipped; each in `result.unlinked`).
* **A folder some process works in** (a terminal's current folder, a dev server) can be neither renamed
  nor removed: deleting such a compile → 409 "could not be deleted … close it and try again"; a leftover
  `.deleted-*` / partial app is removed at the next start (rmrf gives up in ~3 s, never blocks load()).
* **Names.** Windows-reserved names are refused at create time (nonPortableNameProblem); tests that need
  names Windows forbids (`*`, `?`, `"`, `:`, trailing dots / spaces, control characters) use legal
  look-alikes there (`GLOB_FILE` in git.test.ts, the name lists in seedCopy.test.ts).

## Templates and init (`templates.ts`, `init.ts`)

`materializeTemplate(templateDir, targetDir, vars)` → `{ created, skipped }` (target-relative, sorted):
`_x` path segments become `.x`; `.md .yml .yaml .json _hlg _gitignore` get `{{KEY}}` substitution (values
inserted literally, unknown placeholders left alone); `tools/cmd/*` verbatim + chmod 755; other files keep
their mode (POSIX; chmod is skipped on Windows); existing files are never overwritten (exclusive create, so concurrent runs are safe) — when a
file blocks a template folder (a file named `nodes`, say — Windows reports ENOENT there, POSIX ENOTDIR),
that folder's files are reported as skipped;
template noise (`.DS_Store`, `Thumbs.db`, `node_modules/`, `__pycache__/`, `.git/`) is ignored.

`initProject(root, { name?, description?, now?, templateDir?, git? })` →
`{ root, created, skipped, commit, gitInitialized }`:

1. `root` is a file → StoreError 400; git not installed → StoreError 500 **before anything is created**.
2. `mkdir -p`, materialize with `PROJECT_NAME` (default: folder name), `PROJECT_DESCRIPTION`,
   `HALUGRAPH_VERSION`, `CREATED` (ISO). Line breaks in name/description become spaces. If the seeded
   `.hlg` does not read back exactly (hostile characters), it is rewritten with `serializeHlgYaml`.
3. `.gitignore`: every rule spec §2 requires (`REQUIRED_GITIGNORE`: `node_modules/`, `util/*.sock`,
   `util/instance.json`, `agents/tmp/*`, `!agents/tmp/README.md`, `agents/compiles/build/`,
   `agents/compiles/node_modules/`) that the file lacks is appended under a `# halugraph: …` comment
   (`ensureGitignoreRules`). This matters when the folder already had its own `.gitignore` (the template's
   is then skipped): otherwise the first save would commit `node_modules/`, builds and `instance.json`.
   The user's lines are never changed; CRLF files stay CRLF.
4. Git policy:

   | where the folder is | what happens |
   |---|---|
   | not in any work tree | `git init` (branch `main` unless `init.defaultBranch` is configured) + commit `halugraph: initialize project` |
   | inside a work tree that **ignores** it (e.g. a `$HOME` dotfiles repo with `*` in `.gitignore`) | same as above — its own repository (`git add` refuses ignored paths, so saves could never be committed otherwise) |
   | the top level of an existing repository | commit there — only if this call created files or amended `.gitignore`, and **only those files** (`Git.commitPaths`): the user's unstaged edits, untracked files and staged changes stay as they were; created files the user's `.gitignore` excludes are skipped |
   | nested inside a larger repository | **no nested repo, no commit** (later saves commit only the project folder) |

Re-running is idempotent (nothing created, `commit: null` — the user's pending changes are never swept
into an init commit) and restores deleted template files (committing just those). The created
`tools/cmd/*` files are passed as `executable`, so the launchers are 100755 in the repository even when
created on Windows (git's `core.fileMode=false` there would record 100644 and break a clone on Linux).

## Git (`git.ts`)

`new Git(root, { binary?, env?, timeoutMs? })`. `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, … are
stripped from the environment (so running inside a git hook cannot redirect it), and *(plugins)* so are
`GIT_LITERAL_PATHSPECS` / `GIT_GLOB_PATHSPECS` / `GIT_NOGLOB_PATHSPECS` / `GIT_ICASE_PATHSPECS` (`PATHSPEC_ENV`:
halugraph's pathspecs say what they mean); `GIT_TERMINAL_PROMPT=0`;
read-only commands use `GIT_OPTIONAL_LOCKS=0`; every call has a timeout (60 s). Every call gets
`PORTABLE_CONFIG`: `-c core.safecrlf=false` (a user's `core.autocrlf=true` + `core.safecrlf=true` would make
`git add` of an LF file fatal: "LF would be replaced by CRLF"), `-c core.longpaths=true` (Git for Windows,
paths over 260 characters) and `-c core.quotepath=false`. The project's `.gitattributes`
(`* text=auto eol=lf`, from the template) keeps text LF in the repository whatever `core.autocrlf` says.

* `isAvailable()`, `isRepo()`, `toplevel()` (null outside a work tree), `isIgnored()` (the enclosing
  repository's ignore rules exclude root), `init()`, `head()` (full sha or null).
* `commitAll(message, { removed? })`: first `git rm --cached --ignore-unmatch` of the `removed` paths
  (literal pathspecs; the files the store deleted since its last commit), then `git add -A -- .`; commit only if `git diff --cached --quiet -- .` says something
  is staged. *(plugins, spec §2, §5 Git)* Claude Code's personal files (`PERSONAL_FILES`, project-relative:
  `.claude/settings.local.json`, `CLAUDE.local.md`): a save never commits their **content**, added or changed, but
  does commit their **removal from the index**; one rule for a root and a nested project. No pathspec names them
  (an excluded path that is ignored and untracked makes `git add` exit 1, one beyond a `.claude` link or in a
  `.claude` submodule is fatal; reading and writing index entries there is not — the template's `.gitignore` and `info/exclude` ignore both files, Claude Code writes
  `settings.local.json` on any "don't ask again"). Instead `keepPersonalOut` runs after `git add -A -- .`: each one's
  index entry becomes HEAD's when the index had one before the save (a change — staged by the add, by the user or by
  an agent — or a deletion from disk is neither committed nor left staged; the working tree keeps it), and none
  otherwise (a new file, also one staged with `git add -f`, stays untracked); a staged `git rm --cached <file>` stays
  and is committed — how a user stops tracking one (the user docs say so). Entries are read with `ls-files -s` /
  `ls-tree` and written with `update-index --force-remove` / `--index-info` (top-level paths), only where they differ. *(M3)* `leaveUntracked`: paths that stay out of the commit while git does not track them yet —
  staged by `add -A` like everything else, then dropped from the index again (`git rm --cached`); paths
  git already tracks (committed earlier or staged by the user) are left alone (uploads no saved graph
  references, spec §12); `-c user.name=halugraph` / `-c user.email=halugraph@localhost` only for the missing half of
  the identity (an `EMAIL` environment variable counts as a configured address, as for git itself);
  `git commit -m <message>` → sha, or `null` when nothing changed. Blank message → `halugraph: save`.
  Serialized per root across `Git` instances; retried while a foreign `.git/index.lock` exists (up to
  ~4 s). Hooks and signing settings of the user's repository are respected (a failing hook → GitError).
  Why `removed`: with `core.ignorecase` (set by git on macOS / Windows) a case-only rename — `Foo.yml`
  deleted, `foo.yml` written — is otherwise committed wrong: `git add -A` stages the deletion but skips
  `foo.yml` as "already tracked" (or keeps the old spelling), and the renamed file drops out of git.
* `executable` (commitAll / commitPaths): paths committed as 100755 whatever the file system says
  (`git update-index --chmod=+x`; with `core.fileMode=false` — the Windows default — git would record
  100644).
* `commitPaths(message, paths, { executable? })`: commit exactly `paths` (literal): `git add -A -- <paths>` (minus
  untracked paths the ignore rules exclude), then `git commit --only -- <paths>`; everything else the
  user has pending stays as it was (also on an unborn branch). `--only` re-reads modes from the file
  system, so with `executable` paths the commit is built in a temporary index instead (`GIT_INDEX_FILE` =
  `.git/halugraph-index-<pid>-<rand>`: `read-tree HEAD` + exactly these paths, removed afterwards). `null` when none of them changed, and
  during a merge / cherry-pick / revert (nothing is touched: git refuses partial commits there). Used by
  `initProject` in an existing repository.
* **Scope**: `add` always uses the pathspec `.`. When root is **nested** in a larger repository, `log` uses it
  too, and *(plugins)* the commit is made from a temporary index (`commitIndexUnderRoot`: `GIT_INDEX_FILE` =
  `.git/halugraph-index-<pid>-<rand>`, `read-tree HEAD`, root's entries replaced by the real index's — `ls-files -s
  --full-name` → `update-index --index-info` —, then `git commit`, hooks and signing as usual; removed afterwards) —
  saves commit only the project folder, never what the user staged elsewhere, a staged removal under it included
  (`commit -- .` would take the working tree's version and drop it); during a merge / cherry-pick / revert the
  save fails as before (`commit -- .`: git refuses partial commits there). `log` shows only commits touching it.
  From `read-tree` until the commit returns it holds the real index's lock (`withIndexLock`: `<git dir>/index.lock`,
  created exclusively like git does, retried like `withLockRetry`, released in a `finally` — errors and failing hooks
  included — only while it still holds its own token; `commitPaths`' temporary-index commit takes it too): a commit
  that would land in between (and be reverted) fails with git's "index.lock … File exists", a second nested project's
  save waits. No lock is ever removed automatically — ours neither, as git never removes a stale one (a lock read as
  stale can change hands before its removal: removing git's live one let git write our text as the index). The lock's
  text starts with `INDEX_LOCK_MARKER` (`halugraph commit lock pid=… host=… token=…`; git writes `DIRC…` there) only
  so that a save that waited in vain can say who holds it (`lockHolder`, also for a plain git command of
  `withLockRetry`): a halugraph that stopped (this computer, its pid gone — delete it when no git command and no
  halugraph runs in this repository), one that runs, one on another computer; any other lock: git's usual meaning. When root **is** the repository's top level they run without a
  pathspec: the same content, but a save also works while a merge is in progress (git refuses partial
  commits during a merge; the save then concludes the merge) and `log` shows the full history.
* *(plugins)* `ensurePersonalExcludes()` (server.ts calls it once at start; a failure is only logged): both
  personal files into the repository's `info/exclude` (`git rev-parse --git-path info/exclude` — a linked
  worktree shares its repository's; `gitPathFile` resolves git's relative or `C:/…` answer), anchored at the top
  level with the project's prefix (`git rev-parse --show-prefix`; `excludeLine`: a leading `/`, `\` `*` `?` `[`
  escaped; a prefix with a line break gets no line — `null`: gitignore cannot hold one), so an older project without the `.gitignore` lines shows no change for them. Appends only the
  missing lines (after a comment line), in the file's own line endings (CRLF stays CRLF; a missing final line
  break is added first); creates `info/` when needed; returns the lines added (`[]`: both there, no work tree, a
  missing folder — never `git init`).
* `tracked(paths)` → the subset git tracks (`ls-files --cached`, literal pathspecs); not a repository → empty.
* `log(limit = 50)` → `CommitInfo[]` newest first, parsed from `git log -z` with `\x1f`-separated fields
  (full multi-line messages, unicode, separator look-alikes). Not a repo / no commits → `[]`.
* Failures reject with `GitError { code, stderr, args }` (`code: 'ENOENT'` when git is missing).

## Store (`store.ts`)

`new ProjectStore(root, { clock?, echoWindowMs = 2000 })`.

| method | behaviour |
|---|---|
| `readHlg()` / `readHlgFile()` | parsed `.hlg` (+ text, yaml diagnostics); missing → 404 |
| `writeHlg(hlg)` | coerced + serialized; `{ file, text, changed }` |
| `listGraphs()` / `listNodes({ category? })` | sorted `EntryInfo[]` (recursive, both extensions, noise and invalid names skipped) |
| `readGraph(name)` / `readNode(name)` | `GraphResponse` / `NodeResponse` (yaml diagnostics only) or `null`; invalid name → 400 |
| `writeGraph(name, doc \| text)` / `writeNode(…)` | object → canonical YAML; text → verbatim after a parse check (any yaml **error** → 400 naming the code and line); keeps the existing extension; `{ name, file, text, created, changed }`; identical content is not rewritten; a **folder** occupying the file path → 409 with a hint; a name differing **only in case** from an existing one (or one of its folders) → 409 (see below); a **new** name Windows cannot store (a segment `con`, `aux`, `nul`, `com1`, `lpt1`, … — also `con.v2` — or a folder ending in `.`; `nonPortableNameProblem`) → 400 with a hint, on every platform (existing such files can still be read, written and deleted) |
| `deleteGraph(name)` / `deleteNode(name)` | removes both extensions, prunes empty folders below `graphs/` / `nodes/`; returns deleted files (`[]` → caller answers 404) |
| `loadContext()` | `{ ctx: ProjectContext, diagnostics }` — yaml diagnostics of every file + server diagnostics; `ctx.assets` = the asset listing (so the validator checks attachments: `missing-attachment`, `unused-asset`, …) |
| `loadAll()` | `AllResponse` (`.hlg` defaults when missing; `assets` = the listing) |
| `assets` | the `AssetIndex` of this root (see "Attachments") |
| `assetList()` | `AssetListResponse`: every asset with `referencedBy` (graph, node, attachment name) from the graphs **on disk** |
| `cleanupAssets(files?, git)` | see "Attachments" |
| `validate(graph?)` | yaml + server + `validateProject` diagnostics; with `graph`, narrowed by `diagnosticsForGraph`; invalid graph name → 400, unknown graph → 404 (hint lists the graphs) |
| `unknownGraph(name, 400 \| 404)` | the StoreError for a missing graph (hint lists existing graphs); also used by `CompileManager.request` |
| `save(req, git, { duringCommit? })` | see below; *(tracked prompts)* `duringCommit` runs around the `git add` and the commit; *(M7)* a commit that fails for a full disk (`isDiskFullError`) → 507 "files were saved, but the git commit failed: the disk is full" |
| `withSaveLock(fn)` | *(M7)* run `fn` under the save lock (gitRoutes.ts: a pull's merge — saves, PUT / DELETE and the asset cleanup wait) |
| `recordOwnWrite(abs, content \| null)` / `isOwnWrite(abs, content \| null)` | echo bookkeeping: the content (sha1; `null` = deleted) matches **any** own write of that path within the window (≤ 16 kept per path) |
| `isWriting(abs)` / `ownWriteVersion(abs)` | an own write / delete of that path is recorded but not done (the file still shows the previous state) / a counter that moves with every own write of the path; the watcher's re-check waits while one is in flight and reads again when one was recorded during its read |
| `isLatestOwnWrite(abs, content \| null)` | the content is the server's **last** write of that path (within twice the window): the state the server left there — the watcher's re-check uses it, so an external revert to an earlier version is still reported |

**Save** (`POST /api/save`): the whole request is validated first (names, shapes, no folder in the way
of a written file, no case collision) → StoreError 400 / 409 with nothing written; then deletes (a name
that is also written is not deleted, so it keeps its extension), writes of changed files, `.hlg`, and
`git.commitAll(message, { removed })`. **Deletes run before writes**: on a case-insensitive disk a
case-only rename (`deleted: ['Foo']` + write `foo`) names one file twice, and writing first would delete
what was just written. `removed` lists every file the store deleted since its last successful commit
(saves and direct DELETEs), so git records the new spelling even with `core.ignorecase`. A `hlg` in the request is **merged** into the existing `.hlg` (or its defaults
when missing): only the fields given change (`{ main: 'synth' }` keeps name, description, created and
unknown keys; `undefined` counts as not given).
*(Safe saves, spec §5.5)* With `base` (the file texts the sender last saw, null = no file; for `.hlg` the former values)
the files are compared under the save lock before the first write or delete. Changed since, and not already what this save
would leave → `StaleSaveError`: 409, `code: 'stale'`, `stale` = the names, nothing written. No `base`, no comparison.
Saves are serialized, so each commit holds exactly its own files. Default message (`saveMessage`):
`Save: graphs a, b; nodes c; deleted graphs d; deleted nodes e; project settings` (lists capped at 8
names, `(+N more)`; a name both written and deleted is listed as written only), or `Save` for an empty
request. *(M3)* The commit holds the attachment files the graphs on disk reference (they are new files
under `assets/`, so `git add -A` stages them); uploads **no** graph on disk references are handed to
`commitAll` as `leaveUntracked` and stay untracked. Already tracked assets stay tracked when a graph stops
referencing them (the cleanup removes them); a tracked asset deleted from disk is committed as deleted. A
graph that references a missing file is saved like any other (the validator's `missing-attachment` shows
it). A git failure → StoreError 500 (files stay written); when the enclosing repository ignores the
project folder the hint says so and suggests `git init` in the project. `written` / `deleted` list only
files that actually changed.

**Case collisions** (`caseCollision(name, existing)`): `Main` next to `main` are two files on Linux but
one on macOS / Windows (and `Synth/voice` would land in the existing `synth/` folder there). Creating a
graph / node type whose name — or one of its folders — differs only in case from an existing one of the
same kind, or from another new name in the same save, → **409** with a hint. Exact names are fine
(overwrite); names deleted in the same save do not count, so a rename by case (`deleted: ['main']` +
`graphs: { Main }`) works. Graphs and node types are separate namespaces. `writeGraph` / `writeNode` /
`deleteGraph` / `deleteNode` run under the save lock, so two concurrent creations of `dup` and `Dup`
cannot both pass the check.

**Events**: `'files'` (FileChange[]) after direct writes / deletes — broadcast them (they are how the UI
learns about an agent's `PUT /api/graph`, since the watcher suppresses the server's own writes);
`'saved'` (SaveResponse, FileChange[]) after a save, which emits no `'files'`. **Echo suppression** thus
only hides the watcher's copies: every API write reaches the UI exactly once (from the store), a save
reaches it as `saved`. The watcher may read a file some time after its event — after a second write or a
delete by the server — so the bookkeeping remembers every own write within the window, not only the
latest (otherwise that stale read was reported as an external change; `watcher.test.ts` /
`server.test.ts` reproduce it).

**Server diagnostics** (source `server`, id `server:<code>:<file>`):

| code | severity | meaning |
|---|---|---|
| `invalid-file-name` | warning | a `.yml`/`.yaml` file whose path is not a valid name (e.g. `My Synth.yml`) — ignored |
| `duplicate-file` | warning | `x.yml` and `x.yaml` both exist — the non-preferred one is ignored |
| `missing-hlg` | error | the project has no `.hlg` |
| `read-error` | error | a file could not be read |

The compile pipeline adds two more (created by `http.ts` through the bridge, id `server:<hex>`, with
`compileId`; `seed-copy-failed`: `file` = the compile's app path, also in the event's `diagnostics`;
*(plugins)* `external-load`: `file` = the build file and its `line`, from `createAgentOps.compileDone`, so over
HTTP and MCP alike):

| code | severity | meaning |
|---|---|---|
| `seed-copy-failed` | warning | the previous compile's `app/` could not be copied into the new compile's `app/` (the partial copy was removed; the agent builds from the template) |
| `external-load` | warning (a budget note: info) | *(plugins)* a succeeded build loads a script, module, stylesheet, font or file from another site (`<script src>` / SVG `href`, an import map, an inline script's `import`, a `<link href>` of a loading type, `<base href>`, CSS `@import` / `url()` / `image-set()` with an `http:`, `https:` or `//` address; spec §5 `compile/done`) — one per file and address, at most 20 plus one that counts the rest, and one `info` note when the scan stopped at its budget; the message cites `process/compile.md` §7 (*Self-contained*, in every project); never fails the compile; cleared with the compile's diagnostics and by its delete |

`duplicate-file` and `read-error` also carry `graph` / `nodeType` (the entity they belong to), so the UI
can navigate to them and `validate(graph)` / compile diagnostics drop those of unrelated entities.

`diagnosticsForGraph(diags, ctx, graph)` keeps diagnostics of `graph`, of the graphs it calls through
subgraph nodes (transitively, cycles cut), of the node types those use, and project-level ones.

## Attachments (`assets.ts`, `assetSniff.ts`, `assetRoutes.ts`; spec §12)

Attached files live in `assets/`, content-addressed as `assets/<sha256[0:16]>-<sanitizeAssetName(name)>`
(`assetFileName` / `isAssetPath` in `src/shared/attachments.ts`), immutable and deduplicated.

**`AssetIndex`** (`store.assets`, one per ProjectStore root; `'change'` with the listing whenever it changed):

| method | behaviour |
|---|---|
| `upload(name, bytes, { maxBytes, declared?, signal? })` | streams into `agents/tmp/.hlg-upload-<pid>-<hex>.tmp` (git-ignored by every project, so a save during an upload never commits a half-written file; same file system as `assets/`; short writes are completed; a full disk → 507 with a hint; a name over 1024 characters → 400 "too long") while hashing and keeping the head (256 KB) / tail (64 KB) for sniffing; more than `maxBytes` → 413; a failing / aborted source rejects; nothing is left behind on failure. Then, serialized per index: an existing file at the address with the same sha256 → `existed: true` (a tampered file is replaced); the same bytes under a name that differs **only in case** reuse the existing spelling (one file on macOS / Windows); else rename into place → `AssetUploadResponse` |
| `list()` / `record()` / `current()` / `refresh()` | the listing: regular files directly in `assets/` whose path is a content address — README.md, dot files, temp files, hand-named files, sub-folders and **symlinks** are ignored (never served, reported unused or cleaned up); sorted; facts cached by name + size + mtime (whole ms) in a module-wide LRU (5000), so a compile snapshot (mtime kept) hits the cache; `current()` is the last listing (ServerState), `refresh()` re-reads and says whether it changed |
| `open(fileName)` | a listed file by its bare name → `{ abs, info }`, else null (`/`, `\`, NUL, non-address names, temp files) |
| `remove(files)` | deletes asset paths (400 for anything that is not an asset path, before deleting anything); missing files skipped |
| `pausePlacements(fn)` | runs `fn` while no upload is renamed into `assets/` (uploads keep streaming and land afterwards) — the save lists the unreferenced files and commits inside it |
| `sweepStaleUploads()` | removes `agents/tmp/.hlg-upload-<pid>-….tmp` of processes that are gone (a crash mid-upload); called at server start |

**Sniffing** (`sniffAsset({ head, tail?, size, name?, declared? })`): magic bytes first (PNG, JPEG — EXIF
orientation 5–8 swaps the reported size —, GIF, WebP, BMP, TIFF, ICO, AVIF / HEIC, PDF, fonts, ZIP, GZIP,
MIDI, WAV / AIFF, FLAC, OGG Vorbis / Opus / Theora, WebM / Matroska — audio-only → `audio/webm`, the
UI's recordings —, MP4 / M4A / MOV / 3GP — `moov` also in the tail —, MP3 with a second-frame check,
ADTS AAC), then markup (HTML wins over any name or declared type; SVG with width / height in px or
physical units, else the viewBox; other XML), then text by extension when the bytes are UTF-8 without NUL
(CSV, TSV, JSON, txt, md, YAML, shaders), then the declared type (well-formed, not octet-stream), else
`application/octet-stream`. Facts: image `width` / `height`, `duration` for WAV, MP3, OGG, FLAC, WebM, MP4.
Bounds-checked everywhere; fuzzed with seeded random bytes and every truncation of every format.

**Routes** (`assetRouter`, mounted at `/api/assets`):

* `PUT /api/assets?name=<original>` — the raw bytes. The security guard lets this one mutating request
  through without JSON when its content type is a well-formed, **non-CORS-safelisted** type
  (`application/octet-stream` or the file's own, also `application/json` — the JSON parser skips this
  route); `text/plain`, `multipart/form-data`, `application/x-www-form-urlencoded`, missing / malformed →
  415 with a hint. Host / Origin / Fetch Metadata checks as everywhere (a cross-site page would need a
  preflight, which is never answered with CORS). `name` missing / repeated / blank → 400. `Content-Length`
  above the limit → 413 before reading; a streamed body crossing it → 413 at once. A refused body is read
  and discarded (at most 10 s, `Connection: close`) so the client gets its answer; the request is iterated
  **without destroy-on-return** (a plain `for await` destroyed it and the 413 was never sent). A client
  that disconnects aborts the upload (nothing stored, nothing logged). Limit: `maxAttachmentBytes`
  (`--max-attachment-mb`, `HALUGRAPH_MAX_ATTACHMENT_MB`; default 50 MB; the 10 MB JSON limit is unchanged),
  also sent as `ProjectInfo.maxAttachmentBytes` (in every ProjectInfo: `GET /api/project`, the state of
  `GET /api/state` and the WebSocket, the agent's hello) so the UI refuses bigger files before uploading.
  A full disk (ENOSPC / EDQUOT / EFBIG — also while creating the temp file) → 507 with a hint.
* `GET /api/assets` → `AssetListResponse` (`store.assetList()`).
* `GET|HEAD /api/assets/<file name>` — only what `open()` finds (the decoded name is checked, so `%2e%2e`,
  `%2f`, `%5c`, `%00`, double encoding… are 404; a malformed escape is 400). Headers: the sniffed type
  (text and JSON with `charset=utf-8`), `X-Content-Type-Options: nosniff`, `Content-Security-Policy:
  sandbox; frame-ancestors 'self'` for everything but raster images, audio, video and fonts (those get
  `frame-ancestors 'self'` only) — an SVG / HTML / XML / PDF / text attachment can never run script on the
  UI origin —, `ETag: "<sha256>"`, `Cache-Control: private, max-age=31536000, immutable`,
  `Content-Disposition: inline` with the original name (ASCII fallback + `filename*`). Range requests
  (206 / 416), HEAD and `If-None-Match` (304) through `res.sendFile`. An error answer (416, a file removed
  mid-request) drops the asset's type / ETag / disposition and says `Cache-Control: no-store` (JSON body). CORP same-origin and the Fetch
  Metadata check apply as for the whole API (a preview page's `<img>` gets 403). The agent may GET too.
* `POST /api/assets/cleanup {files?}` → `AssetCleanupResponse` (`store.cleanupAssets`), HEAD refreshed
  after a commit.

**Cleanup** (`store.cleanupAssets(files?, git)`, under the save lock — a concurrent save cannot gain a
reference to a file being deleted; *(M7)* a commit that fails because the disk is full → 507 with the disk-full
hint, review #44): `files` omitted → every file no graph **on disk** references; given →
exactly those (a non-list / non-string → 400, a non-asset path → 400, an unknown file → 404, a referenced
one → 409 with a hint naming graph / node / attachment; nothing is deleted then). "Referenced" is
decided like the shared `unusedAssets` — conservatively: a reference in another Unicode form (NFD) or
case (`looseAssetKey`) counts, since macOS / Windows open the file through it (`referencedBy` of
`GET /api/assets` lists such references too, and a save commits the file). A file whose `<hash16>-`
prefix appears in a graph file the parser cannot read reliably — YAML errors, or an ignored file (invalid
name, duplicate `.yaml`) — counts as used too (409 naming that file; never removed by `{}`, never left
untracked by a save): its attachments are invisible until the YAML is fixed. Files git tracks are
removed in one commit of exactly those paths (`Git.commitPaths`, message `Clean up unused attachments:
<names>`), which emits `'saved'` (→ `{type:'saved'}`, the History panel refreshes); untracked ones need no
commit (`commit: null`). The UI must save first (or pass `files`) — unsaved graphs do not count.

**Compile snapshot** (`CompileManager.request`, spec §5.6): after `.hlg`, `graphs/`, `nodes/`, the files
referenced by the compiled graph and the graphs it calls (read from the copied graphs; content-address
paths only; regular files only — a symlink or folder posing as an asset is never followed; each once) are
copied to `input/assets/` (`COPYFILE_FICLONE`, mtime kept) — `<paths.input>/<attachment file>` is the
file. A missing one is skipped; the snapshot's validation reports `missing-attachment` in the event's
diagnostics. `request()` returns `attachments: { reference, embed }` of the closure; the compile
instructions mention them only when there are any (where the files are, open every reference image /
sketch / PDF and never ship it, copy every embed to `<app>/public/assets/<nodeId>/<file name>` and read it
with `ctx.attachment('<name>')` — process/compile.md has the procedure). `GET /api/resolved?compile=` sees
the snapshot's assets, so resolved attachments carry `size`, `width` / `height`, `duration`.

## Watcher (`watcher.ts`)

`watchProject(root, store, onChanges, { debounceMs = 100, usePolling?, onError? })` →
`{ ready, close() }`. The server passes `usePolling` from `--poll` / `--no-poll` / `HALUGRAPH_POLL=1|0`
(`startServer({ poll })`; the CLI prints `halugraph: watching files by polling (<why>)` when it polls).
Without it `usePolling` defaults to `pollingFilesystem(root) !== null`: on Linux, a project on
a network / VM file system (`9p` — e.g. WSL2 `/mnt/c/…` —, `drvfs`, `nfs`, `nfs4`, `cifs`, `smb3`,
`smbfs`, `fuse.sshfs`, `vboxsf`, `prl_fs`; the longest `/proc/mounts` entry containing the root decides)
is polled, because native events never arrive for changes made on the other side (a Windows editor).
On Windows (`windowsPollingReason`, pure): UNC paths poll — `wsl` for `\\wsl$\…` / `\\wsl.localhost\…`
(a project inside WSL opened with Windows Node), `unc` for network shares (`\\server\share`; a mapped
drive letter is resolved to its UNC path with `realpathSync.native` first). Native events there are
chokidar's `fs.watch` (ReadDirectoryChangesW); paths arrive with `\` and go through `relPath` / `isInside`. The project root is watched with a filter (only `.hlg`, `graphs/**`, `nodes/**`;
dotfiles, temp files, other extensions and invalid names ignored), so `graphs/` may be deleted,
re-created or not exist yet. For `add`/`change` the file is read and dropped when
`store.isOwnWrite(path, content)`; `unlink` likewise with `null`. Deleting one of two duplicate files
(`x.yml` + `x.yaml`) is reported as a `change`. Changes are coalesced per entity within a window that
starts at the first change (`mergeChange`: add+change → add, add+unlink → dropped, unlink+add → change).
Pass the store and the watcher the **same root string**.

*(M3)* Files directly in `assets/` (no dot / temp files, no sub-folders; `isAssetsPath`) are watched too.
They are no FileChange: any add / change / unlink calls `onAssets` once per debounce window, and the
server re-reads the listing (`store.assets.refresh()` → a state broadcast when it changed; the server's own
uploads and cleanups are already in the listing, so their echoes broadcast nothing).

**Echo re-check.** chokidar drops every further `change` of a path for 50 ms after it emitted one (no
trailing event). When that one event was the server's own write (suppressed), an external edit landing
inside the window would be lost; so a suppressed echo is re-read once after `ECHO_RECHECK_MS` (80 ms) and
reported as a `change` when the file no longer holds the server's **last** write (`isLatestOwnWrite`).
Any own write in the window counts as an echo at first (the watcher reads files late — between two quick
server writes it sees the earlier one), but only the last one is what the server left: an external revert
to an earlier version (`git checkout`, an editor's undo) within 2 s is reported. The store records a
write before the file changes, so a re-check that fires while one is in flight (`isWriting`) waits for it:
and a re-check whose read overlapped an own write reads again (`ownWriteVersion` moved): otherwise it
would read the previous own write, find it is not the last one and report a phantom `change`
(seen under load as add, change, unlink, **change** for a graph the agent edited and deleted). Likewise an `unlink`
matching an own delete is an echo only while that delete is the server's last word or the file exists
again (a delete + re-create) — or its re-creation is still being written (`isWriting`: the event can
arrive in that gap, seen on Windows); an external delete after the re-creation is reported.

## Instances (`instance.ts`)

* `chooseSocketPath(root, platform?)`: POSIX → `unixSocketPath(root)` = `<root>/util/halugraph.sock` if that
  path is ≤ 100 **bytes**, else `<tmpdir>/halugraph-<sha1(root)[0:12]>.sock`. *(M4)* Windows → the named
  pipe `\\.\pipe\halugraph-<sha1(rootKey)[0:12]>` (`platform.ts` `pipePath`; `rootKey` = the resolved root,
  lower-cased on Windows, so every spelling of one folder maps to one pipe; no length rule).
* `instanceFile` / `readInstance` (null when missing or malformed) / `writeInstance` (atomic) /
  `removeInstance` (instance.json + only the two unix socket paths halugraph uses for this root — never an
  arbitrary path read from the JSON, never a pipe: a pipe vanishes with its process; a socket file a WSL
  run of the same folder left is removed on Windows too).
* `sameRoot(a, b, platform?)` — the liveness probe's "same project" test: equal `rootKey`s (Windows:
  case-insensitive — `canonicalRoot` keeps the letter case the user typed, e.g. `c:\art` vs `C:\Art`), else
  equal `realpathSync.native` paths.
* instance.json / registry entries also record `previewPort` (`null` when read from an older server).
* `isAlive(info, { timeoutMs = 1000, fetch? })`: `process.kill(pid, 0)` (EPERM counts as alive) **and**
  the url is on this machine (`isLocalUrl`) **and** `GET <url>api/project` answering with the same root
  (symlink-tolerant). **Probes never leave this machine**: instance.json may come from a cloned repository,
  so a url naming another host counts as not running (stale → removed) without any request.
  `isLocalUrl`: `localhost`, loopback / unspecified IPs (127.0.0.0/8, ::1, 0.0.0.0, ::, IPv4-mapped),
  addresses of local interfaces, or this machine's own host name (`os.hostname()`, also `.local`) when it
  resolves to local addresses only. Other names are never resolved (the DNS query itself would leak), so
  `--host my-alias` with a DNS alias counts as not running.
* `detectRunningInstance(root)` → `{ running, stale }`: running → untouched; otherwise leftovers removed.
  Per spec, a server whose pid lives but which does not answer within the timeout counts as stale — so
  the server must **listen first and write instance.json afterwards**, never the other way round.
* Registry: `registryDir()` = `$HALUGRAPH_HOME/instances` (default `~/.halugraph/instances`, env read on
  every call), `registryFile(root)`, `register(info)`, `unregister(root, pid?)` (only when the entry's pid
  matches), `listInstances()` (live ones sorted by root; dead / malformed entries deleted).

## Compiles (`compiles.ts`, `timestamp.ts`)

`new CompileManager(root, store, git, { clock?, seedCopy? })` (`seedCopy`: options passed to every seed
copy — tests hold or slow a copy with `beforeEntry`), events `'change'` (CompileRecord copy) and
`'removed'` (id, after `remove()`).

* `request(graph?, now?, opts?)`: graph defaults to `.hlg` main — also for `''` / blank; invalid / unknown → 400
  (the hint lists existing graphs). A map → 400 for every caller; the copied `graphs/` loses its maps (`dropMaps`, spec
  §3.2, §5.6). *(agent compiles, spec §5.6 step 3)* Resolution, the checks, the id and the text
  copy run under the store's save lock (`store.withSaveLock`), and the closure's attachment names — read from the copy
  — are **held** there (`store.holdAssets`); the attachments are copied after the lock, the hold released when that
  copy ends (also when it fails). `opts`: `by: 'agent'` records `requestedBy: 'agent'`, `reason` → `requestReason`,
  `message` → `requestMessage`; `requireApp` (the agent's requests) → 400 `graph "<g>" has no App node, so it cannot be
  compiled` for a graph that parses without an `output` node (hint: the graphs that have one, or "No graph has an App
  node — tell the artist."); a graph that does not parse is not refused. The id (`compileId`: local `YYYYMMDD-HHMMSS`, `-2`, `-3`… — also unique under concurrent
  requests via an exclusive `mkdir`) names `agents/compiles/<id>/`; `.hlg`, `graphs/`, `nodes/` are copied
  to `input/` (without dotfiles / temp files); `compile.json` is written (`queued`, `commit` = HEAD or
  null); the seed copy starts (below); the snapshot is validated. Returns `{ record, paths, diagnostics,
  previous?, seed?, preparing, ready }` — `paths` = `compilePaths(id)` (project-relative), `previous` =
  `previousFor(graph)`, `seed` = the compile whose app is being copied, `ready` settles (never rejects)
  when the agent's event may be queued: `{ outcome: 'ready', record, seededFrom?, seedError? }` or
  `{ outcome: 'withdrawn', reason: 'cancelled' | 'shutdown', record }`. `preparing: false` → `ready`
  settles at once (no copy for it or an earlier compile).
* **Seeded app folders** (spec §5.6 "Seeded compile folders"). `previousFor(graph)`: the succeeded
  compile of the same graph that finished last (`finishedAt`, ties → the newer id; when `latestBuild()`
  is of that graph it is the one), else `latestBuild()` — "latest" means *finished last* everywhere,
  like `/preview/latest/` (M1's `previous` was the newest *request*; an older request that finished
  later — or a resumed interrupted compile — now wins, which is the app the user last saw).
  `latestSucceeded()` is kept as an alias of `latestBuild()`. When `agents/compiles/<previous>/app/` is
  a real folder (not a symlink) the compile is **preparing**: the record carries `preparingFrom`, and
  `copySeed` copies that app into `app/` in the background. Then `preparingFrom` is removed and
  `seededFrom` set (or, on a copy error, the partial `app/` is removed and `ready` carries `seedError`).
  `ready` settles in request order (a compile behind a preparing one waits for it), so events keep the
  request order. While preparing: `start` / `progress` / `done` → 409 “still being prepared” (hint:
  wait for the event), `remove` → 409; `cancel` aborts the copy, removes the partial `app/` before it
  returns and `ready` settles `withdrawn`. `close()` (server shutdown) aborts running copies and waits
  only for in-flight file operations; records stay `queued` + `preparingFrom` and new requests are not
  seeded — also a request that chose its seed before `close()` and reaches the copy after it (it copies
  nothing and settles `withdrawn`/`shutdown`). `isPreparing(id)`.
  From the moment `request()` chooses `previous` until its record and copy exist, that compile is
  **claimed** (`remove` → 409), so a delete can never pull a seed away between the choice and the copy;
  a compile being deleted is never chosen as `previous`.
* `remove(id)` → `{ removed }` (project-relative folders that existed): deletes a finished compile —
  `build/<id>/` and `<id>/` are renamed to `.deleted-<id>-<pid>-<hex>` (the record vanishes at once;
  a failed rename → 409 with a hint, the build is moved back), the record is dropped, `'removed'` (id)
  is emitted, then the folders are removed. 404 unknown; 409 for queued / preparing / running /
  finishing compiles (hint: cancel first), the build `latestBuild()` names (hint: compile again), a
  compile whose app is being copied into another one or that a request in flight has chosen as
  `previous`, the `previous` of a queued / running compile (its agent diffs against its input and app;
  known for compiles requested by this process, else from `seededFrom`), or one already being deleted.
  While a delete runs, `start` / `progress` / `done` of that compile → 409 “being deleted” (an
  interrupted compile an agent resumes) and `cancel` → false. A pending compile.json write is awaited
  first (it would re-create the folder). Symlinks inside the deleted folders are removed, never followed.
  Removing the renamed folders never fails the delete (nor `load()`'s cleanup of `.deleted-*` folders and
  partial seed copies): what cannot be removed now (EACCES, EBUSY) is retried at the next start.
* Lifecycle (unknown / malformed id → 404, wrong state → 409 with a hint):

  | call | from | to |
  |---|---|---|
  | `start(id)` | queued (running: no-op) | running + `startedAt` |
  | `progress(id, text, value?)` | queued / running | running; `progress = { text, value∈[0,1] }` (non-finite → 400) |
  | `done(id, 'succeeded', summary?)` | queued / running | succeeded + `previewUrl /preview/<id>/`; needs `build/<id>/index.html` (else 400 + hint); `build/latest` replaced by a copy (temp copy + rename swap, serialized); *(plugins)* the build scanned for loads from another site (below) |
  | `done(id, 'failed', summary?)` | queued / running | failed |
  | `done(…)` | cancelled | no-op (returns the record) |
  | `done(…)` with the same status | succeeded / failed | no-op (idempotent retry) |
  | `cancel(id, {summary?, onCancelled?})` → boolean | queued / running | cancelled (`false` otherwise); *(agent compiles)* `summary` stored (`replaced by compile <id>`), `onCancelled` called synchronously with the state change, before the first await (the caller withdraws the queued event there) |

  While `done(succeeded)` copies the build into `build/latest` the compile is *finishing*: `cancel`
  returns `false` (too late — the agent already delivered; a cancelled compile never ends up in
  `latest`), and another `done` waits for the copy and is then judged against the final state (same
  status → no-op, other status → 409). A failed copy leaves the compile running (and cancellable).

* *(plugins)* **The build scan** (spec §5 `compile/done`, Appendix A.3 `external-load`). On the transition to
  succeeded (never on an idempotent retry), `done` runs `scanBuildForExternalLoads(build/<id>)`: the top-level
  `index.html` (`externalLoadsInHtml`: `<script src>` — SVG: `href`, `xlink:href`; an import map's addresses
  (`imports`, the maps of `scopes`, never a scope's key; not JSON → its quoted values); an inline JavaScript
  script's `import "…"`, `import … from "…"`, `export … from "…"`, `import("…")` — read from its tokens (`jsTokens`:
  one pass over comments, strings, template literals with their substitutions and regular expressions; a small state
  machine, so linear: never inside a string, a template text, a regular expression or a comment; `obj.import(…)` and
  `import.meta` are no imports; an import map's strings go through the same tokenizer, a key never counts); a
  `<link href>` whose `rel` names a loading type anywhere in its list (`LOADING_RELS`: `stylesheet`, `icon`,
  `manifest`, `preload`, `modulepreload`, `prefetch` …; `canonical`, `alternate`, `preconnect`, `dns-prefetch` load
  nothing) — kind `stylesheet` / `font` (`as="font"`) / `script` / `link`; `<base href>` (kind `base`: every
  relative address then loads from there); the CSS of `<style>` elements and `style` attributes; comments and the
  text of `<textarea>` / `<title>` skipped; entities decoded; images, media, `<a>` and meta tags are no loads; tags
  other than `script` / `style` / `link` / `base` / `textarea` / `title` are skipped without reading their attributes
  unless they have a `style`) and every `.css` file at any depth (`externalLoadsInCss`: `@import` with a string or
  `url()`, every other `url()`, the strings of `image-set()` / `-webkit-image-set()`; `@namespace` loads nothing;
  other strings and comments skipped, so a `data:` URL's SVG namespace is no load) — never JavaScript files
  (bundles carry addresses in strings) or other files. An address is external when it starts with `http:`,
  `https:` or two slashes (`\` counts as `/`, as in a browser). Synchronous, on the event loop, so bounded by
  `SCAN_LIMITS` (`limits` in tests): a file over 256 KiB is not read, reading stops for good once the next file
  would pass 512 KiB in all or 100 files (index.html first, then the CSS by path), the walk looks at 10,000 entries;
  links are not followed; any read error skips the file. Every path is linear and copies only what may be an
  address (`addAddress` looks at its first character; a `style` attribute is scanned only when it holds `url(` or
  `image-set`). It returns `{ loads, unread, walkStopped }` (`BuildScan`). Measured (Linux, `cpuMs`): ≈ 6 ms for a
  build of 2,000 files, ≈ 13 ms for an 8 MiB index.html with 20,000 CSS files, ≤ ≈ 15 ms for the worst file of each
  kind at the limits (inline modules, import maps, style attributes, tags, entities; CSS parentheses, `url()`,
  `@import`, `image-set()`, thousands of tiny scripts), ≈ 17 ms for an inline module plus CSS up to the total (≈ 25 /
  22 ms under a CPU burner); the tests allow 2× the loaded figures. The tokenizer (`jsTokens` with a sink —
  `InlineImports`, `ImportMapAddresses` —, no closure or copy per token or per script) tells a regular expression from
  a division by the token before the `/` (a value — a name other than a keyword like `return`, a number, a string,
  `)`, `]`, `}`, `++`, `--` — divides; the `)` of an `if` / `while` / `for` / `with` head starts one); its known limits
  (a regular expression right after a block's `}`; `++` / `--` always postfix; `</script` in a string ends the
  script, as in a browser) cost at most one extra or one missed warning. `externalLoadWarnings` turns it into
  `DiagnosticInput`s (one per file and address, sorted by file and line, ≤ 20 + one "N more", and one `info` note
  naming what was not read);
  `takeBuildWarnings(id)` hands them over once (http.ts adds them to the bridge and logs one warning line,
  `externalLoadLogText`); `remove(id)` forgets them.
* `load()`: reads `agents/compiles/<id>/compile.json` (malformed / mismatched ones skipped; *(agent compiles)* a
  `requestedBy` other than `agent`, or a `requestReason` / `requestMessage` that is not a one-line string of 1–200 /
  1–120 characters is dropped, the record kept; without `requestedBy` the reason and the message go too); `queued` /
  `running` ones become `failed` “interrupted (server restarted)” (persisted, emitted). An agent that
  keeps working after the restart may still `progress` / `done` such a compile. A record that still has
  `preparingFrom` (the server stopped during its seed copy) loses it and its partial `app/` is removed
  (awaited). `.deleted-*` folders of an interrupted `remove` are removed.
* `list()` newest first (`compareCompileIds`: `-10` after `-2`), `get(id)`, `previousFor(graph)` (the
  event's `previous`, above), `latestSucceeded()` (= `latestBuild()`), `latestBuild()` (the compile whose build is in `build/latest`: the
  one that succeeded last in this process, else by `finishedAt`, ties → newer id — what
  `/preview/latest/` serves), `paths(id)`, `snapshotContext(id)` (ProjectContext read from `input/` for
  `/api/resolved?compile=`).
* Every mutation persists `compile.json` (writes chained per id; the file always ends with the latest
  state) and emits `'change'`. Returned records are copies.

## Agent bridge (`bridge.ts`)

`new AgentBridge({ root?, presenceWindowMs = 90 000, presenceIntervalMs = 10 000, undone? })` — in-memory, nothing
persists across restarts. Events: `'change'` (no payload, every state change) and `'notification'`
(NotificationEntry). Invalid input → StoreError 400, unknown ids → 404, wrong state → 409, all with hints.

| area | API | behaviour |
|---|---|---|
| queue | `enqueue(e)` / `peek()` / `removeEvents(pred)` / `requeue(e, {drop?})` / `pendingEvents` | FIFO; `enqueue` assigns `id` + `createdAt` and hands the event to the oldest **live** waiter; `requeue` puts an undelivered event back at the front (*(agent compiles)* `drop`: only undoes what its delivery set — `AgentOps.requeueUndelivered` for a compile event of a compile no longer queued) |
| waits | `wait(ms, { alive?, transport?, name?, consumer? })` → `{ promise, cancel }` | oldest queued event at once; else blocks → event or `timeout` event; `ms <= 0` → immediate timeout; waiters served FIFO (an HTTP and an MCP wait at once: each event reaches exactly one); `cancel()` (connection closed) drops the waiter — the event stays queued; `alive()` is consulted at delivery time (dead waiters are skipped); after `shutdown()` → a `shutdown` event at once; *(M6)* `transport` sets the presence transport, `name` names a still unnamed agent (an MCP client waiting without hello) |
| no event | *(M6)* `noEvent()` → a fresh `timeout` event (`shutdown` after `shutdown()`) | takes nothing from the queue and changes no presence; the answer of an MCP call superseded by a newer waiting call on its connection |
| presence | `hello(name?, transport?)`, `touch()`, `presence()`, *(M6)* `holdPresence()` | connected = request within 90 s **or** a wait in progress **or** *(M6)* an open MCP pipe that greeted (a hold), where `touch()` counts only after the first `hello()` / `wait()` of the run (a stray `ping` is not an agent); waiting = a wait in progress; the end of a wait counts as activity (no flicker between two waits); *(M6)* releasing the last hold while the transport is `mcp` disconnects at once (the agent quit) until its next request; re-evaluated by an unref'd 10 s timer (cleared by `dispose()`); a `touch()` that changes nothing but `lastSeen` emits `'change'` at most every 10 s |
| statuses | `setStatus(req)` / `removeStatus(key)` / `status(key)` | upsert by key (keeps its position), state default `busy`, progress clamped to 0..1 |
| notifications | `notify({ message, level?, title?, source? })` | newest 50 kept (newest last); emits `'notification'` |
| log | `log({ text, level?, source?, compileId?, changeId? })` | newest 500 kept (oldest first); sources `agent` / `server` / `user`; text stored unchanged, nothing merged |
| compile updates | *(spec §6.4)* `setAgentCompile(id)`, `compileEnded(id)`; private `agentCompile: { id, fromEvent? }` | an `agent` line carries the compile the agent works on (`compileId`; an id in the input is ignored), a `server` line the `compileId` its caller passes, a `user` line none. Set to X when a wait hands over a `compile` event of X (queued path and dispatch; the event id is remembered; a `cancel` event sets nothing) and by `setAgentCompile(X)` (`createAgentOps`: a successful start / progress); cleared by `compileEnded(X)` (`compile done`, the cancel route: later lines are ordinary lines, not hidden in the ended card), when a `wait()` begins (a poll too, either transport), by `hello()`, and by `requeue(e)` of the event that set it (the agent never got it) |
| tasks | *(background tasks, spec §6.6)* `startTask(input, { consumer })` / `dropTask(id)` / `checkTaskUpdate(id, input)` / `updateTask(id, input)` / `endTask(id, state, text, { event })` / `cancelTask(id)` / `task(id)` / `tasks()` / `openTaskOf(compileId)` / `releaseCompile(compileId)` / `isCurrentTaskEvent(e)`; `enqueue(e, { beforeCompiles })` | each transition is one synchronous step: the state, the task's queued event withdrawn, the new event before the first queued `compile` event, waits served. While a task with a compile is open, `wait` skips `compile` events (they stay queued and counted). A task without a compile started in a turn reopens it with its `task` event. A running / blocked update logs a line with `taskId` and `compileId` from the task |
| turns | *(agent compiles, spec §5.6)* `turn(consumer = 'cli')`, `turnById(messageId)`, `workingOn(consumer)`, `reserveTurnRequest(messageId)` → finisher \| null, `noteUserCompile(id)`, `compileDelivered(id)`, `forgetConsumer(consumer)`; `wait` / `hello` / `createDialog(req, source, { consumer })` / `setAgentCompile(id, consumer)` take the consumer (`cli`: every command-line agent; `mcp:<n>`: one MCP session) | a consumer's **turn** = the `message` event a wait last handed to it (`origin` recorded: a generated message; the first line, ≤ 120 characters). Every delivery to that consumer replaces it (a message opens one, an `answer` to a dialog opened during a turn reopens that turn — for whichever consumer receives it, with the same record and count —, anything else none); it ends when the consumer begins a wait (a poll too), says hello, or the event that opened it is requeued. **Working on a compile**: the compile of its last delivered `compile` event or of its compile start / progress since; cleared like the turn, not by `compileEnded`. At most `MAX_TURN_REQUESTS` = 4 requested or in flight per turn (a refused request gives its slot back). The artist's compiles are recorded in every open turn. Turn records: the newest 200 by message id; delivered compile ids: the newest 1000 |
| stored conversation | *(tracked prompts, spec §6.7)* `new AgentBridge({ record })`; `log({ source: 'user', …, context, origin, keep, eventId })`, `answerDialog(id, action, text, { keep })`; `enqueue(e, { quote: false \| 'unless-stored' })`; `anyLeftOut()`, `touch({ consumer, terminal })`, `terminalEnded(id)`, `leaveOutCompile(id)`, `dialogLeftOut(id)`, `taskLeftOut(id)`; `peek({ consumer })` and `waitDialog(id, ms, { consumer })`: who reads; `storedIds()`, `unquote(id)` → the message's first line, `forget(id)` → `{ found, firstLine? }` | `record(entry)` is called for user lines, agent notifications (not `Agent ready`), agent dialogs when they open, answers (a `say` only with a text) and tasks without a compile that end `done` / `failed`; it returning true sets `stored: true` before anything is emitted, a left-out one has `stored: false`. A consumer is left out from the delivery of a left-out event (both its texts end with `LEFT_OUT_NOTE`), from an answer handed to its blocked call, or from reading one, until its next wait / hello or the requeue of that event; a session that closed meanwhile counts until anyone's next wait / hello. The `cli` consumer also stops counting when its agent is gone: its terminal ended, or another agent that said hello took a later message and `cli` was silent for the presence limit (no blocked call, open task or running compile of its own); its next request brings it back. One agent can use both transports, so any left-out consumer holds back new dialogs, new tasks, notifications and task ends of all; a dialog and a notification also while a left-out task is open. An answer to a question that is not stored is recorded without its title. A message sent with `quote: false` (storing was `off`) or after `unquote` gives compiles no first line, however long its turn lasts; `'unless-stored'` (`unset`) sets the turn's `unlessStored`, and the request decides |
| messages and their work | *(assistants, spec §13.19)* `messageId` on notifications, dialogs and tasks; `briefSource(isActive)` with the state of the newest `MAX_SENT` messages; `noteConsumer(consumer)`: an agent is there (an MCP session that opened), so that a closed session's message is finished only by one that came later; `answerDialog(…, { via, fromAgent })` refuses a `pageOnly` dialog; `answerHint(dialog)` is what a call that returns an answered dialog tells its agent |
| diagnostics | `addDiagnostics(inputs, source)` / `diagnostics()` / `clearDiagnostics(compileId?)` / `dismissDiagnostic(id)` | validated atomically (nothing added on a 400); ids `agent:<hex>`; default code `agent-report`, severity `error`; a port without index gets `index: -1` (the HTTP layer resolves names first); capped at 1000 |
| dialogs | `createDialog(req)` / `dialog(id)` / `openDialogs()` / `waitDialog(id, ms, { alive? })` / `answerDialog(id, action, text?)` / `cancelDialog(id)` | actions default `["OK"]` (deduplicated), `input` spec validated, `markdown` defaults to `""`; *(Agent says)* `kind` `ask` / `say` (else 400), absent → `say` for one action and no text field, else `ask`; the `answer` event carries it (a `say` answer: "the user read your message"); answer: 404 unknown, 409 not open, 400 action not offered; live dialog waiters receive the answered dialog, **without a live waiter an `answer` event is queued**; *(M6)* `answerUndelivered(id)`: when every live waiter the answer reached reports a failed delivery, the `answer` event is queued after all — exactly once (a read of a dialog answered earlier is no delivery); cancel releases waiters, queues nothing, is a no-op on closed dialogs; the last 200 closed dialogs stay readable |
| lifecycle | `getState()`, `shutdown()`, `dispose()` | `getState()` = the bridge part of ServerState (copies) |

## Event instructions (`instructions.ts`)

Pure string builders: `compileInstructions`, `messageInstructions`, `answerInstructions`,
`cancelInstructions`, `timeoutInstructions`, `shutdownInstructions`, `helloInstructions`, plus
`formatDiagnostic` / `formatDiagnosticList` (errors first, at most 30 lines, then `…and N more`) and
`shellQuote`. Every text names the exact client commands (`tools/cmd/halugraph-client …`) with the
concrete compile id / graph / paths and ends with what to do next (normally `wait`). *(M5)* How to wait
is agent-aware: `agentFamily(name)` reads the hello name (the bridge keeps it) — "Claude Code" → Bash
tool timeout 600000 ms, "Codex" → `wait --timeout 280` and keep polling a running session (AGENTS.md
§12), *(OpenCode)* "OpenCode" → bash tool timeout 600000 ms (its tool is called `bash`; `OPENCODE_WAIT`), a
name naming more than one family (whole words, any case) → unknown, anything else → the Claude Code and Codex
rules, each named for its agent, plus "Other tools" (hello) / "the same way as before" (timeout). The compile text
also lists the validator problems of the **snapshot** (the full list is the event's `diagnostics` field —
not `validate`, which checks the files on disk), the incremental-reuse hint (`previous` input + node
modules) and the absolute preview URL. It deliberately names no module file extension
(`src/nodes/<graph>/<nodeId>`): the app's language, layout and type-check step are defined by
`process/compile.md` alone (the spec moved generated apps from JavaScript to TypeScript). Change the
wording here and in `templates/project/AGENTS.md` / `process/compile.md` together.

*(agent compiles, spec §6.2 “The `message` text”)* The `message` text has a step 4 — the reply is step 5, Ready +
wait step 6 — in both dialects: a typed message with a client that can request (`clientCanRequest`, MCP always) gets
the capability (only when the message asks for a compile or a build of the app, not "build me a node"; `validate
--graph`, then `compile request` / `compile_request` with a reason; the main graph unless the user named another with
an App node; the failure rules — MCP after -32000: no second request, the new connection has no turn), plus one
factual sentence when the project has an AGENTS.md that predates compile requests (`manualKnowsRequests: false`; no
AGENTS.md halugraph can read: the fact is absent, no sentence); an older CLI client gets "tell the user to press
Compile (F5)"; a generated message (`origin`) says not to request. The route passes `projectAgentFacts(root)`
(projectManual.ts); both facts default to true. *(background tasks)* `clientHasTasks` (≥ 0.3.0; MCP: always) becomes
`tasks: true`: one hand-over line each in the `compile` and `message` texts, nothing without it. *(chat first)* A typed
message with `view: 'chat'` gets a paragraph before the steps, a sentence at the end of step 3, and another rule in
step 4 for when to request. *(graphs by default)* Step 2 of a typed message tells the agent to draw: short when the project has the
rules (`hasGraphGuide`), long when not, by hand for a client without `edit`; it names the map only with `maps`, which the route sets
while the conversation is stored. Generated and left-out messages keep their former text, pinned by digest. `compileRequestedInstructions`
is the answer to a request. The compile, cancel, timeout and shutdown texts and the MCP server
instructions are pinned by digest (`instructions.test.ts`).

*(M7, spec §13.7 Preview access)* **Hosted texts.** In a hosted workspace the public preview URL opens only in the
artist's signed-in browser, so the agent tests builds at the project server's own preview listener,
`ProjectInfo.hosted.localPreviewBaseUrl` (`http://127.0.0.1:<previewPort>/preview/`). With it —
`InstructionContext.localPreviewBaseUrl` (http.ts passes `info.hosted?.localPreviewBaseUrl`) for the compile text, the
project's `hosted` for hello — compile step 9 says "served inside this workspace at `<local><id>/` … test it there with
curl or Playwright, where your sandbox allows local connections … The artist sees it in the Preview panel at
`<public><id>/`; that address opens only in their signed-in browser", and hello gets one line after "Connected to …"
naming both `hosted.localPreviewBaseUrl` and `previewBaseUrl`. Both are the same sentence in the `cli` and `mcp`
dialects (they name neither the client nor a tool). Without the field (local mode, an older hosted server) every text
is byte for byte what it was: `instructions.test.ts` pins those texts by SHA-256 digest — a deliberate change to a
local text updates the digests in the same commit. The seeded templates do not change.

## Transport security (`security.ts`)

`securityGuard({ host, port: () => number | null, allowOrigins? })` runs before everything:

* POST / PUT / PATCH / DELETE without `Content-Type: application/json` (parameters ignored, also for an
  empty body) → **415**. *(M3)* The one exception: `PUT /api/assets` (`isAssetUpload`, matched like the
  router: any case, trailing slash) with a well-formed, non-CORS-safelisted type
  (`uploadContentTypeProblem`); `jsonBody()` skips that request (its body is the file).
* `Origin` present → must be `http://` + localhost / 127.0.0.1 / [::1] / the configured host on the server
  port, or equal the request's Host header (a same-origin page behind a proxy — the Vite dev server), or
  be listed in `allowOrigins` (`--allow-origin`) → else **403**. `null` / opaque origins are refused.
* TCP only: the `Host` hostname must be localhost / 127.0.0.1 / [::1] / the configured host — the port
  is not compared (DNS rebinding changes the name). Bound to 0.0.0.0 / :: → any IP literal is accepted,
  never a DNS name → else **403**. `isUnixSocketRequest(req)` is true only when the *listening server's*
  address is a path (unix socket or Windows named pipe — tested with real pipes on Windows) — it fails
  closed. (A missing
  `socket.localPort` is not proof: it is also undefined once a TCP connection has been destroyed.)
* **Fetch Metadata** (`checkFetchMetadata`): a browser request made by a page of another origin *without*
  CORS — `<img>`, `<script>`, `fetch(…, {mode: 'no-cors'})` — has no `Origin` header, so the Origin rule
  cannot see it. Browsers label it `Sec-Fetch-Site: same-site | cross-site` (the preview origin is
  same-site: same host, other port) with a mode other than `navigate` → **403**, before any route runs.
  Navigations (links, frames, the address bar) and clients without Fetch Metadata (curl, the python client,
  tests) pass; a CORS request (Origin present) is left to the Origin rule.
* Every response carries `Cross-Origin-Resource-Policy: same-origin`: browsers drop no-cors responses of
  this origin in other origins' pages (also where Fetch Metadata is missing).
* `jsonBody()` = `express.json({ limit: 10 MB })` → 413 / 400 via the error handler. No CORS headers.
* `checkUpgrade(req, opts)` applies the Host / Origin rules to WebSocket upgrades; `checkRequest(req,
  opts)` the same to any request (the preview listener).
* The **preview origin** (same host, the preview port) is just another port to these rules: the API and
  `/ws` answer it with 403 — a generated app cannot read, write, fire no-cors GETs or subscribe. Never add
  it to `allowOrigins`, never send CORS headers for it. (The preview listener itself only applies the
  Host / Origin rules: the UI may embed and link its builds.)

## HTTP API (`http.ts`)

`createApp({ root, store, git, compiles, bridge, info, uiDir, onShutdown, head?, security? })` → Express
app, used for both transports. Order: security guard → JSON parser → agent presence
(`x-halugraph-client: agent` → `bridge.touch()`) → `/api` → `/preview` (302 to the preview origin) →
no framing (`Content-Security-Policy: frame-ancestors 'self'` + `X-Frame-Options: SAMEORIGIN`: a
generated app or any page cannot put the UI in a transparent frame — clickjacking) → UI → JSON 404 →
error handler. Request validation: names via the store (`assertEntityName`), query parameters must appear once,
bodies must be JSON objects, long-poll seconds are numbers clamped to [0, 3600] (else 400 with a hint).

Responses the spec leaves open (all additive; typed in `src/shared/api.ts` and checked with `satisfies`
in the routes):

| route | response |
|---|---|
| route | type | response |
|---|---|---|
| `PUT /api/graph`, `PUT /api/node` | `PutGraphResponse` / `PutNodeResponse` | the fresh `GraphResponse` / `NodeResponse` + `created`, `changed`; body `{graph}` / `{nodeType}` or `{text}` (text wins) |
| `POST /api/graphs/edit` | `GraphEditResponse` | *(graphs by default)* `AgentOps.editGraphs`: `ProjectStore.editGraphs` (graph operations of `src/shared/graphEdit.ts` under the save lock; all files or none, former bytes put back on a failure), then one log line (`graphEditLog.ts`); `note` = what the user undid (`undoneNote`), in a refusal it stands before the `hint` |
| `POST /api/graph-changes/undo` | `GraphChangeUndoResponse` | *(graphs by default)* `ProjectStore.undoGraphChanges(ids)` under the save lock (it also gives the graphs that use a restored graph their wires back), then one log line with `changeId`; 403 unless `isUserRequest`, 409 `undo-conflict` / `undo-nothing` with nothing written |
| `DELETE /api/graph`, `DELETE /api/node` | `DeleteEntityResponse` | `{ deleted: [files] }`; nothing deleted → 404 |
| `POST /api/compile/cancel` | `CompileCancelResponse` | `{ compile, cancelled }` — `cancelled: false` when it was not queued / running (then nothing is queued) |
| `DELETE /api/compiles/:id` | `CompileDeleteResponse` | `{ deleted: id, removed: [project-relative folders] }`; 404 unknown, 409 active / latest build / seed in use / previous of an active compile |
| `POST /api/compile` | `{ compile }` | *(agent compiles)* `AgentOps.requestCompile(graph, {by: 'user'})`: unchanged for the artist (log line, the "No agent connected" warning); the compile is recorded in the open turns (`noteUserCompile`) |
| `POST /api/compile/request` | `CompileRequestResponse` | *(agent compiles, spec §5.6)* `{ compile, instructions, replaced? }` — `requestCompile(body.graph, {by: 'agent', reason: body.reason, consumer: 'cli', dialect: 'cli'})`; refusals 409 (working on a compile / no turn — the hint names the newest queued or running agent compile, "the agent requested … is on its way" / a generated message), 400 (graph, App node, reason), 429 (4 per turn; the hint names the newest recorded one, none while all 4 are in flight), *(hosted)* the gate's 507 |
| `POST /api/agent/message` | `AgentMessageResponse` | `{ event }`; *(agent compiles)* 403 unless the request came over TCP (`isTcpRequest`, fails closed: the agent socket / pipe never writes the artist's messages); `origin` `problems` / `review` (else 400) carried into the event; the text built with `projectAgentFacts(root)` |
| `GET /api/conversation`, `POST /api/conversation`, `POST /api/conversation/delete` | `ConversationResponse` / `ConversationChoiceResponse` / `ConversationDeleteResponse` | *(tracked prompts, spec §6.7)* `ctx.conversation` (absent: 404); 403 off TCP; `{store}` a boolean; exactly one of `{id}` / `{all: true}`. A delete takes the entry's first line out of the compile records (`forgetRequestMessage`), then the entry out of the files, then out of the live state: a step that fails leaves the later ones undone, and the next try finishes (it remembers the records the failed one changed). An id no file holds → 404 with `inHistory` for the folder (`ConversationDeleteNotFound`), the live entry goes; a linked folder, or a file too large to read that may hold it → 409. `all` asks about the whole folder, also when no file was here; reflogs count; `inHistory` is true when git cannot say |
| `GET /api/brief`, `GET /api/brief/item` | `BriefResponse` / `BriefItemResponse` | *(assistants, spec §13.19)* only for the user's side. The header `x-halugraph-via` of `POST /api/agent/message` and `POST /api/dialogs/:id/answer` is read by `viaOf`; a `via` in the body is a 400 |
| `POST /api/dialogs`, `GET /api/dialogs/:id` | `DialogResponse` | *(tracked prompts)* an agent that reads an answer the user left out gets `hint` beside `dialog` |
| `POST /api/agent/tasks` | `TaskResponse` | *(background tasks, spec §6.6)* `{title, kind?, compileId?}` → `{ task, instructions }`; with a compile it starts that compile |
| `GET /api/agent/tasks`, `GET /api/agent/tasks/:id` | `TaskListResponse` / `TaskResponse` | *(background tasks)* the open tasks and the 20 that ended last; one with its worker's brief |
| `POST /api/agent/tasks/:id` | `TaskResponse` | *(background tasks)* `{text, state?, progress?}` → `{ task }` |
| `POST /api/agent/tasks/:id/cancel` | `TaskCancelResponse` | *(background tasks)* the UI: `{ task, cancelled }`; 409 for an open task with a compile (cancel the compile) |
| `POST /api/agent/log` | `LogResponse` | `{ entry }` — only `text` and `level` are read; *(compile updates)* `entry.compileId` during a compile (spec §6.4) |
| `DELETE /api/agent/status/:key` | `StatusDeleteResponse` | `{ removed }` — 200 also for an unknown key |
| `DELETE /api/diagnostics[?compileId=]` | `DiagnosticsClearResponse` | `{ removed: n, diagnostics: remaining }` |
| `DELETE /api/diagnostics/:id` | `DiagnosticDismissResponse` | `{ removed }` — 200 also for an unknown id (idempotent dismiss) |
| `GET /api/dialogs` | `DialogListResponse` | `{ dialogs: open dialogs }` (extra route) |
| `POST /api/shutdown` | `ShutdownResponse` | `{ ok: true }`, then `onShutdown()` once the response is out |
| `PUT /api/assets?name=` | `AssetUploadResponse` | *(M3)* raw bytes → `{ file, sha256, size, mime, width?, height?, duration?, existed }` (see "Attachments") |
| `GET /api/assets` | `AssetListResponse` | *(M3)* `{ assets: [...AssetInfo, referencedBy] }` |
| `GET /api/assets/<file>` | bytes | *(M3)* nosniff, CSP sandbox (non-media), ETag, Range, HEAD |
| `POST /api/assets/cleanup` | `AssetCleanupResponse` | *(M3)* `{ removed, commit }`; 400 / 404 / 409 |
| `GET /api/state` | `ServerState` | *(M3)* also `assets` (the listing, re-read per request) |
| `GET /api/activity` | `ActivityResponse` | *(M7)* `{ lastIoAt, lastAgentActivityAt, compileActive, uiClients }`, `no-store` (see "Activity") |
| `GET /api/dependencies[?refresh=1]` | `DependencyReport` | *(installers, spec §14.2)* computed at the first request (`ctx.dependencies`, default `desktop/deps.ts` `dependencyReport()`), kept, again with `refresh=1`; a failure (500) is not kept; concurrent requests share one computation; `no-store`; hosted (`ProjectInfo.hosted`): the unknown-route 404 |
| `GET /api/project`, `GET /api/state` | `ProjectInfo` / `ServerState` | *(installers, spec §14.7)* `install` (`InstallInfo`) for an installed copy: `ctx.install` (`installInfoSource(appDir())`, `createInstallInfoSource(read)`) is read again per request, its last answer kept for `info()`; a failing read keeps the last answer |
| `GET /api/git/remote` | `GitRemoteInfo` | *(M7)* see "Push and pull" |
| `POST /api/git/remote` | `GitRemoteInfo` | *(M7)* `{url, name?}`; 400 refused URL / name, 409 exists / `no-git` / hosted `no-target` |
| `POST /api/git/push`, `POST /api/git/pull` | `GitOperation` (202) | *(M7)* refusals 409 with `code` (`GitErrorCode`) |
| `GET /api/git/operations/<id>` | `GitOperation` | *(M7)* kept 1 h after the end; 404 unknown |

Cross-module behaviour:

* **Compile** (`POST /api/compile`): `compiles.request(graph)` (missing / `null` / `""` → main) → log
  line → the response (`{compile}`, at once — with `preparingFrom` while the app is being seeded). The
  `compile` event (paths, diagnostics, `previous`, `seededFrom`, `previewUrl` `/preview/<id>/`,
  instructions with the absolute URL **on the preview origin** — *(M7)* hosted: on `hosted.localPreviewBaseUrl`, with
  the public one named as the artist's — and — seeded — the "pre-seeded, update in
  place" step) is queued when `ready` settles `ready` (at once when nothing is copied); `withdrawn` →
  nothing. A `seedError` adds a **`seed-copy-failed`** warning (source `server`, `compileId`, `file` =
  the app path) to the Problems list *and* to the event's diagnostics, and a log line; the event is then
  unseeded (the agent copies the template).
  Without a connected agent a warning notification tells the user to start one (`cd <root> && claude`).
* **Delete** (`DELETE /api/compiles/:id`): `compiles.remove(id)` → `{ deleted, removed }`
  (`CompileDeleteResponse`); the agent diagnostics of that compile are cleared (they pointed into its
  snapshot), a log line; server.ts turns `'removed'` into a state broadcast.
* The **`compile` status** mirrors the oldest active compile after every compile route (and when a
  preparation ends): running → its progress text (or `Compiling <graph>…`) + progress value; else a
  preparing one → `Preparing <id> from <previous>…`; only queued → `Waiting for agent…`; none → removed
  (also after `failed`).
* `compile/done` that changed the record → success notification `Build <id> ready[ — summary]` or error
  notification `Build <id> failed[: summary]` (+ log); idempotent retries notify nothing.
* *(compile updates, spec §5.6, §6.4)* The server's lines about a compile — requested, prepared, the seed-copy
  warning, cancelled, `Build … ready` / `failed` — are logged with `compileId` (the Agent panel shows them in the
  compile's card); `Compile <id> deleted` is not. `createAgentOps.compileStart` / `compileProgress`
  call `bridge.setAgentCompile(id)` **after** the call succeeded (a refused one ties nothing), so the agent's
  `log` lines — over HTTP or MCP — are its compile updates until the compile ends (`compileDone` and the cancel
  route call `bridge.compileEnded(id)`: the lines after it are ordinary lines, not hidden in the ended card) or
  its next `wait` / `hello`.
* **Cancel**: `compiles.cancel(id)`; when it changed, the still-undelivered `compile` event of that id is
  withdrawn from the queue, the agent's lines are no longer tied to it, and a `cancel` event is queued — an
  agent that had not seen the compile gets only the `cancel`. `compile/start` / `progress` on a cancelled compile → 409 `compile <id> was
  cancelled` (hint: stop and run `tools/cmd/halugraph-client wait`).
* **Background tasks** *(spec §6.6)*: `taskStart` with a compile adds the task, then calls `compiles.start` (a failure
  drops the task without an event) and `bridge.releaseCompile`; while the task is open `compileStart` / `compileProgress`
  tie nobody to the compile. `taskUpdate` (running) sets the compile's progress and never shows a worker the compile's own
  refusal. `compileDone` ends the task as its last step; the cancel route queues the `cancel` event (it names the task)
  and ends the task in one step — both also when only the write of `compile.json` failed, or the later compile events
  would be held for good. What each compile event was written from is kept while its compile is queued or running, for
  the worker's brief (`taskShow`).
* **Diagnostics**: a `port` given by name (`--port content`) gets its index from the graph on disk
  (`-1` when the graph / node / port is unknown).
* **Long polls** (`agent/wait`, `POST /api/dialogs` with `wait`, `GET /api/dialogs/:id?wait=`): the
  waiter is withdrawn when the response closes before it was written (`res` `'close'` without
  `writableFinished`), `alive()` checks the socket at delivery time, and an event resolved into an
  already-dead connection goes back through `AgentOps.requeueUndelivered` (the MCP tools use it too): `requeue`d —
  *(agent compiles)* a `compile` event only while its compile is still `queued`, else dropped (`requeue(e, {drop})`:
  what its delivery set is undone, no stale compile event ahead of its cancel), *(background tasks)* a `task` event only
  while it is still the newest of its task.
* **Previews**: GET / HEAD `/preview…` → **302** to the same path + query on the preview origin,
  `Cache-Control: no-cache`; other methods → JSON 404. The target is the preview port of
  `ProjectInfo.previewBaseUrl` on the **host name the request used** (it passed the Host check): a UI
  opened as `http://localhost:4747/`, through the Vite proxy or via a LAN address (`--host 0.0.0.0`) is not
  sent to 127.0.0.1 (unix-socket requests use previewBaseUrl's host). A target equal to the request's own
  origin (misconfiguration) → 404 page instead of a redirect loop.
* **UI**: `uiDir` null → the "UI not built — run npm run build" page (200) for every UI path; otherwise
  static files (`index.html` no-cache) and an SPA fallback to `index.html` for one-segment paths
  **without** a file extension (a missing `/assets/x.js` stays 404). **Deep paths** (`/a/b`, `/a/`) →
  302 to `/` (query kept): the UI has no routes and loads `./assets/…` relative to the page, so a deep
  path would show a blank page. `/api`, `/preview`, `/ws` never fall back.
* **Errors**: StoreError → status + `{error, hint, code?}` (*(M7)* `code`: a `GitErrorCode`); parser errors →
  400 / 413 / 415; other 4xx http-errors keep their status; *(M7)* ENOSPC / EDQUOT (`isDiskFullError`, also in a
  git message) that no module mapped → 507 `the disk is full: …` with `DISK_FULL_HINT`; anything else → 500
  (logged).
* *(M7)* **Hosted previews** (spec §13.7 Preview access): with `ProjectInfo.hosted`, GET / HEAD `/preview…` → 302 to
  the fixed origin of `hosted.localPreviewBaseUrl` (`http://127.0.0.1:<previewPort>`), same path and query, **whatever
  the Host** and over the agent socket alike — never the public preview origin, which opens only in the artist's
  signed-in browser. Only clients inside the workspace reach this listener (the gateway answers a browser's
  `/<login>/<slug>/preview…` itself). Without the field (no preview listener known) → the 404 page.

### Activity (`activity.ts`, `GET /api/activity`; spec §13.4)

The cloud supervisor reads it every 60 s for the idle rule. `lastIoAt` = `TerminalManager.lastIoAt()` (≤ 10 s
stale, see terminal/README.md); `lastAgentActivityAt` = `AgentActivity` — noted by the agent middleware for a
request with `x-halugraph-client: agent` unless it is `POST /api/agent/hello`, `POST /api/agent/wait`,
`GET /api/agent/events` or `GET` / `HEAD /api/project` (ping, info), and by `mcp/session.ts` for a
`tools/call` unless the tool is `hello`, `wait_for_event` or `list_events` (protocol requests never count);
`compileActive` = a queued or running compile; `uiClients` = `WsHub.clientCount`. Cheap, `no-store`, never a
broadcast. `createApp` without `ctx.activity` keeps a tracker of its own (0 UI clients).

### Push and pull (`gitRemote.ts`, `gitRoutes.ts`; spec §5.4, §13.8)

`GitRemoteService({ root, store, git?, hosted?, now?, timeoutMs?, onChange?, log? })` — server.ts creates one
(`RunningServer.gitRemote`, closed by `close()`), `createApp` makes its own when `ctx.gitRemote` is omitted.

* **Info**: `rev-parse --show-toplevel` (→ `repoRoot`, `nested` when it is not the project root),
  `symbolic-ref HEAD` (→ branch; detached → null), `remote`, `for-each-ref %(upstream:remotename)
  %(upstream)` → the remote (`chooseRemote`) and the tracking ref (the configured upstream, else
  `refs/remotes/<remote>/<branch>`), `rev-list --left-right --count HEAD...<ref>`, `status --porcelain=v1 -z
  --untracked-files=all` (whole repository), `remote get-url` → `stripCredentials`. Read-only calls run with
  `GIT_OPTIONAL_LOCKS=0`. *(tracked prompts)* `conversation`: `Git.committedIn([agents/conversation], head)`, once per
  head, absent when git cannot say. Hosted: no remote + `refs/remotes/github/<branch>` → the pseudo remote `github`.
* *(auth: password)* **Hosted with `HostedInfo.push = 'workspace'`** (no GitHub App; the gateway passes `/api/git/*`
  through): everything is local mode's — `POST /api/git/remote` adds remotes, push / pull use them with the user's
  own credentials in the workspace, no pseudo remote, no `no-target`. Only the sign-in hints differ:
  `classifyGitFailure(stderr, remote, 'workspace')` says how to set one up in a terminal tab (a token with
  `git config --global credential.helper store`, or an SSH key and `ssh -T git@github.com` once); the local hints
  are unchanged. The supervisor's bundle pull stays.
* **Refusals before the 202** (StoreError 409 with `code`): `no-git`, `detached-head`, `nothing-to-push`, `no-remote`,
  `no-target` (hosted with the gateway pushing, without a git remote of its own), `busy` (the slot is taken synchronously before the first
  await, so two requests can never both start), `dirty` (pull: `--untracked-files=no` — unreferenced uploads stay
  untracked by design and must not block a pull).
* **Push**: `git push --porcelain --progress [-u] <remote> HEAD:refs/heads/<branch>` (`-u` only without an
  upstream and never for `asNewBranch` → `newBranchName(clock)`); never `+` / `--force`. Porcelain `!` →
  `rejected` (remote side: "refused the push"), `=` → `pushed: false`, `*` → `from: null`; abbreviated shas
  resolved with `rev-parse`. GitHub remotes get `result.url` (`githubBranchUrl`). `lastPush` is kept in memory.
* **Pull** *(M7: three steps)*:
  1. `git fetch --progress <remote> refs/heads/<branch>` — **outside** the save lock (a save never waits for the
     network; review #37); the commit = `FETCH_HEAD`, resolved at once;
  2. *(D7)* its symlinks (`listTreeSymlinks`: `git ls-tree -r -z --full-tree` streamed, targets in one `git cat-file
     --batch`, both through the linear readers of `src/shared/treeLinks.ts` — paths and targets as BYTES (latin1
     strings), ≤ 4096 bytes kept per target, the listing stops after 20 001 links): `escapingLinks` = the shared
     `checkTreeLinks`, the ONE rule the cloud's import uses too. Refused: a target that is empty, absolute (`/`, `\`,
     `C:`), longer than 4095 bytes, names a stream (`:`) or an 8.3 short name (`GIT~1`), *(round 5)* has a name or
     target part over 255 bytes (NAME_MAX of Linux / macOS; refused before any Unicode normalization, which is
     quadratic on a run of combining marks — a nested project's own long folder name is compared exactly and may be
     longer), or leaves the project folder when resolved the way any platform may — every alternative followed: a
     name that is a link is followed AND taken as a plain folder (Windows resolves `..` lexically; a case-insensitive
     disk may hold a folder there), `...` as `.` / `..` / a name; *(round 4)* two links whose names differ only in
     letter case, Unicode form or trailing dots / spaces (a case-insensitive file system keeps one of them — which
     one depends on the checkout order; refused on every platform); a loop, a chain of more than 40 links. Bounded:
     each link resolved once (positions = trie node + depth, no string per step), ≤ 20 000 links and ≤ 1 000 000
     steps per tree, else the whole tree is refused → `failed` naming the links (≤ 5, as text, with the reason),
     nothing checked out. *(Round 5)* Folding a name part not folded yet costs of the same budget: its length in
     bytes when it needs Unicode normalization (a byte over 0x7f); *(round 6)* an ASCII part (only `toUpperCase`,
     linear) one step per 8 bytes — so 20 000 links with long ASCII names still pass (~240 000 steps for 50-character
     names), while a tree of distinct 250-byte parts, ASCII or combining marks, runs out of the budget in ~120 ms. A
     nested project: only links inside its folder (or the folder / a folder above it being a link) count;
  3. under `store.withSaveLock` (saves, PUT / DELETE wait), the clean-tree check again, then `git [-c user.*] -c
     core.askPass= merge --no-edit -m "Merge branch '<b>' of <url without credentials>" <commit>` (identity
     fallback from `Git.identityArgs`). Afterwards: `MERGE_HEAD` → `merge --abort` → `merge-conflict` (a conflict is
     recognised by `MERGE_HEAD` alone — git's words never make one). `fastForward` = the new HEAD is the fetched
     commit. **A merge that does not succeed** (non-zero / timeout / shutdown / spawn error) with HEAD unchanged and
     no `MERGE_HEAD` — a full disk or a kill mid-checkout leaves some files new, some old (review #17); *(round 5)*
     git's refusal included: no message decides whether the restore runs — is undone (`restorePlan` before: `git
     diff --raw --no-renames` of HEAD and the commit, each path's blob on both sides, which added paths existed;
     `restore` after). *(Round 4)* Only what the merge WROTE is undone — files may change after the clean check (an
     agent, a terminal): a path only when its content is the commit's blob (`git hash-object`, the path's filters
     applied; a symlink's target hashed in Node) or a beginning of it (a write cut short, an empty file: compared
     byte by byte as `git cat-file --batch` streams, never held), or when it was tracked and is now missing;
     *(round 5)* never a path git named in a refusal (`mergeRefusal`, gitRemote.ts: git's own first line — "error:
     Your local changes to the following files would be overwritten by merge:" or "error: The following untracked
     working tree files would be overwritten / removed by merge:" — at the very start of a complete stderr; git
     prints a file's name only after words of its own, so a fetched file named "z would be overwritten by
     merge.bin", even one holding a newline and a whole fake refusal, cannot start it; a killed, timed-out or
     errored run, or one whose stderr was cut (`stderrTruncated`: `runGit` keeps the last 256 KiB), is never a
     refusal). Order — room first on a full disk: the `index.lock` it left (only when there was none before), the
     merge's new files (not those that existed before) and the empty folders it made removed, then `git reset
     <HEAD> -- <paths>` (index only) and `git checkout <HEAD> --` the tracked paths it wrote or removed (literal
     pathspecs, chunked for the Windows command line). The outcome: a refusal with nothing undone → `dirty`
     ("nothing was merged"); otherwise `classifyGitFailure` plus the restore hint — whether the tracked tree is
     clean again (if not: someone's edits, or what could not be put back — "check it with git status") — left out
     when nothing was undone and the tree is clean (unrelated histories). *(Round 6)* The log follows the same
     rule: "A pull that did not finish was undone" (warning) only when something was, an error line whenever the
     tree is not clean afterwards ("undone where it could be", or "left nothing to undo" when nothing was),
     nothing otherwise. Tested with a runner seam (`runGit` option; every OS: a full disk, the timeout, shutdown,
     an agent editing meanwhile, git refusing after a late edit; *(round 5)* refusal-like file names, a
     newline-forged refusal, a CONFLICT-named file, a real refusal's text on a killed / timed-out / errored /
     truncated run, unrelated histories; *(round 6)* the log lines), real git killed by SIGXFSZ (`ulimit -f`,
     POSIX), real git failing with EFBIG on a file named "z would be overwritten by merge.bin" (POSIX) and the
     order logged by a git wrapper (POSIX). Not covered: a Save after a restore that is not clean commits what is
     left (the hint names `git status`, the log has an error line); git in another language (its refusal is
     translated) is never read as one — the content restore decides alone.
* **Hosted bundle pull** (`{bundle, branch}`; hosted + `isLoopbackPeer` — TCP and a loopback IP, failing closed):
  git ≤ 2.47 does **not** fsck a fetch from a bundle file (measured: git 2.43 fetched a commit with a bad date),
  so `fetchBundle` unbundles into a quarantine repository (`<git dir>/halugraph-bundle-<hex>.git`, removed
  afterwards) and the project fetches from there with `fetch.fsckObjects` / `transfer.fsckObjects` (a real
  pack transfer, index-pack `--strict`) into `refs/remotes/github/<b>` (step 1, outside the lock); then steps 2
  and 3 above (message "Merge remote-tracking branch 'github/<b>'"). A bundle with prerequisites (a thin bundle)
  fails in the quarantine — the cloud's jobs make full ones.
* **Processes**: `runGit` — `remoteGitEnv` (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, *(M7, review #38)*
  `GIT_ASKPASS=` and `SSH_ASKPASS=` empty — git then skips askpass entirely, also `core.askPass` and `SSH_ASKPASS`
  — `SSH_ASKPASS_REQUIRE=never`, and `NO_ASKPASS_CONFIG` = `-c core.askPass=` in front of every push / fetch /
  merge; `GIT_SSH_COMMAND="ssh -o BatchMode=yes"` unless `core.sshCommand` / `GIT_SSH_COMMAND` / `GIT_SSH`), POSIX in
  its own process group, 10 min timeout → `timeout`; the tree (members collected first) gets SIGTERM — git
  removes its `index.lock` — then SIGKILL after 1 s; Windows `taskkill /T /F`. Messages and progress lines go
  through `redactCredentials`, which *(M7, review #43)* also drops the query and fragment of http(s) URLs (a
  token may sit there; `stripCredentials` too). `checkRemoteUrl` percent-decodes the user / host before the
  leading-`-` check (git decodes a URL before it connects: `ssh://%2DoProxyCommand=…`).
* **Operations**: ids are 16 random base64url characters; a finished one is readable for `OPERATION_KEEP_MS`
  (1 h, injected clock); `close()` kills the running git and waits for the background work.

## Previews — their own origin (`preview.ts`)

A generated app is untrusted code (plus whatever npm packages the agent bundled). Served from the API's
origin it could call the whole API (save, shutdown, answer dialogs…); a CSP sandbox would break mic,
camera and storage. So `startServer` runs a **second TCP listener** for previews on the same host:

* **Port**: `--preview-port <n>` / `HALUGRAPH_PREVIEW_PORT` (exactly that, 0 = ephemeral; busy →
  StartupError with a `--preview-port` hint; the main port's +1 … +20 retry skips it), else the first free
  port after the main port (up to +21, then ephemeral); with `--port 0` an ephemeral one. `ProjectInfo.previewBaseUrl` =
  `http://<host>:<previewPort>/preview/`; instance.json / registry record `previewPort`.
* **Serves only** `/preview/<id>/…` (compile ids + `latest`) and an HTML index of the builds at `/` and
  `/preview/` (links, graph, finish time, summary — escaped; a link back to the UI). Everything else →
  404 page; methods other than GET / HEAD → 405 (`Allow: GET, HEAD`); no WebSocket. Same Host / Origin
  checks as the API (`checkRequest`); `X-Content-Type-Options: nosniff`, `Cache-Control: no-cache`.
  404 pages are never dead ends: "Nothing built yet" (with a link to the UI), an unknown build, or a file
  that is not part of the build — each links to the build's start page / the latest build, all builds and
  halugraph.
* **`/preview/latest/` never 404s during the `build/latest` swap**: it serves `build/<id>/` of
  `compiles.latestBuild()` directly; the `build/latest` folder (still maintained for agents / users) is
  only the fallback when there is no succeeded record or its folder is gone. The header
  `X-Halugraph-Build` names what was served (`<id>` or `latest`).
* Static serving: `express.static` — directories → `index.html`, `/preview/<id>` → `/preview/<id>/`,
  dotfiles hidden, traversal refused by `send` (→ our 404 page). *(M4)* `send` decides "hidden" from the
  requested name, and on Windows one file has several: `staticGuard.ts` serves a file only under its real
  on-disk name (`realpath.native` relative to the build folder, case aside), so `GITIGN~1` (8.3 name of
  `.gitignore`), `GIT~1/config`, `index.html:hidden` / `::$DATA`, `index.html.`, `NUL` or a junction → 404.
  The UI static files use the same guard; `/api/assets/<file>` needs none (content-address names only).
* *(M7, D7, review #3)* **Symlinks, every platform** — a repository can commit them and git checks them out
  anywhere (a planted `build/latest/k → ../../../../../../.claude/.credentials.json` was served on POSIX): the
  build folder must be reached from the project root without a link (`isLinkFreeFolder`: `build/latest`,
  `build/<id>` or `agents/compiles/build` being a link → 404), and a file (or a folder's `index.html`) is served
  only when its real path is inside the build folder's real path (`isCanonicalRequest`; a missing file under a
  link that leads out → 404 too). *(Round 4)* Previews are anonymous, so one request's work is bounded by the real
  tree: a path over 4096 characters or 64 segments → 404 before any file system call, and a missing path costs
  `lstat`s down to its first missing component plus one `realpath` (before: one `realpath` per segment — 2 s for a
  7900-segment URL). A link that stays inside the build is served (POSIX). Imports and pulls refuse
  such links before checkout (gitRoutes step 2; the supervisor for imports — one rule, `checkTreeLinks`), and the copy to `build/latest`
  never copies what a link leads to outside (`copyDir` `linksInside`). `/api/assets/<file>` serves regular files
  only (lstat), so a link in `assets/` is never followed.
* Records keep `previewUrl: "/preview/<id>/"` (a path): clients resolve it against `previewBaseUrl`
  (`new URL(record.previewUrl, project.previewBaseUrl)`). Old links on the API origin get a 302.
* Hosting builds on one shared preview origin means builds can read each other's storage — fine, they
  are all the user's apps; what matters is that none of them can reach the API.

## WebSocket (`ws.ts`)

`attachWebSocket(tcpServer, { getState, security?, coalesceMs = 50, heartbeatMs = 30 000 })` →
`{ broadcast, scheduleState, clientCount, close }`. Upgrades only on `/ws` (else 404) and only when
`checkUpgrade` passes (else 403). A new client gets `{type:'state'}` at once. `scheduleState()` is a
trailing throttle: the first call after a quiet period is sent on the next macrotask (same-tick changes
merge), later ones at most once per 50 ms, and the state is built at send time (the last broadcast always
carries the latest state; nothing is built when nobody listens). `broadcast()` sends immediately.
Clients that do not answer a ping before the next heartbeat are terminated. Client messages are ignored.

## Composition and shutdown (`server.ts`)

`startServer(opts)` → `RunningServer { root, url, previewBaseUrl, socket, polling, info(), initialized,
uiDir, terminals, remoteTerminals, bridge, store, compiles, mcp, port, previewPort, terminalToken, gitRemote,
closed, close() }` (`polling`: why the watcher polls, or null; *(M7)* `port` / `previewPort` / `terminalToken`
for the cloud's project-server runner, which hands them to the supervisor — the token is never logged or put
in an API answer). Errors:
`AlreadyRunningError { root, url, pid }` (CLI exit 3), `StartupError { message, hint }` (git missing,
root is a file, port / preview port busy / not allowed / bad host; CLI exit 1).

* *(plugins)* **Claude Code's personal files**: right after the start lock, before anything else of the
  project is read, `git.ensurePersonalExcludes()` (see "Git") — once per start, idempotent; a failure is a log
  line, never a failed start.
* **Start lock**: `<tmpdir>/halugraph-<sha1(rootKey(root))[0:12]>.starting.lock` (Windows: case-folded root;
  exclusive create, holds the pid;
  a dead holder's lock or one older than 20 s is broken) serializes init + detection + listen, so two
  simultaneous starts of one project yield exactly one server and one `AlreadyRunningError`. It lives in
  the temp dir so an initial commit can never pick it up.
* **Ports**: `port` (default 4747), then +1 … +20 on `EADDRINUSE` unless `explicitPort` (CLI `--port` /
  `HALUGRAPH_PORT`) or port 0. *(M4)* Windows: (1) binding 127.0.0.1:P succeeds there while another
  program holds 0.0.0.0:P or [::]:P (no exclusive binds), and would silently take its loopback traffic —
  so `claimTcp` first checks whether anything answers on that port (the host, or the loopback of a
  wildcard host) and treats it as busy, like POSIX's EADDRINUSE; (2) ports inside an excluded range
  (`netsh interface ipv4 show excludedportrange protocol=tcp`: Hyper-V / WSL / Docker reserve blocks of
  ~100) fail with EACCES — the search skips them without counting (at most 1000), an explicit one is a
  StartupError naming the range command (`deniedPortProblem`; POSIX: the privileged-port hint). The same
  rules hold for the preview port. URL host: 0.0.0.0 → 127.0.0.1, :: → [::1], IPv6 literals bracketed. Then
  the preview listener (see "Previews").
* **Agent socket**: `chooseSocketPath(root)`. POSIX: a socket file that answers belongs to someone else →
  TCP only; a stale one is removed; any listen failure (e.g. a folder in the way) → TCP only
  (`socket: null`); the socket is `chmod 0600`. *(M4)* Windows: the named pipe — no file, no stale pipe
  (it vanishes with its process), no chmod (the default pipe security gives the user, SYSTEM and
  administrators write access; everyone else can at most open it for reading, which cannot send a
  request). A name that is taken (`EADDRINUSE`: another server for this folder, or a squatter — pipe
  names are machine-global) → a log line and TCP only. The python client uses TCP on Windows (spec §10);
  the pipe serves Node-based consumers (M6 MCP). `security.ts` treats pipe requests like unix-socket ones
  (the listening address is a string on both). `socket: false` disables it.
* **`ProjectInfo.platform`** *(M4)* = `process.platform`, in every ProjectInfo (GET /api/project, the state,
  the WebSocket state, the hello answer).
* **Hosted mode** *(M7, spec §13.1)*: `hosted: { info: HostedInfo, previewBaseUrl, codexSandbox }` (checked at
  start: an http(s) preview URL, `none` / `native` — else StartupError). `ProjectInfo.hosted` = `info` plus
  *(Preview access, §13.7)* `localPreviewBaseUrl` = this server's preview listener, `http://127.0.0.1:<previewPort>/preview/`
  — set by this server only, once listening (a value in the supervisor's `info` is dropped), so its port follows a
  restart; it reaches the agent through `GET /api/project`, the state, the hello answer, MCP `project_info` and
  `halugraph://project`, names the address in the agent texts and is the target of the API origin's `/preview` redirect.
  `ProjectInfo.previewBaseUrl` = the public preview URL (the UI resolves compile events against it;
  `RunningServer.previewBaseUrl` stays the local listener the supervisor proxies to); the preview listener's
  404 / index pages link to `info.publicUrl`; the launcher gets `codexArgs` = `CODEX_HOSTED_SANDBOX_ARGS` for
  `none` and `loginHints: true` (Codex's device-auth hint, *(OpenCode)* OpenCode's sign-in hint; both modes pass
  `projectRoot: root` — the no-`opencode.json` hint and the project's config in the model check); the git
  service gets `hosted` (bundle pulls, the `github` pseudo remote, no
  `POST /api/git/remote`). `url`, instance.json, the agent socket, terminals and MCP are unchanged.
  *(auth: password)* `hosted.push: 'gateway' | 'workspace'` (or `info.push`; both given must agree, an unknown value
  is a StartupError; `hostedPushMode`): `workspace` publishes `ProjectInfo.hosted.push = 'workspace'` and gives the git
  service local mode's routes (above); `gateway` (the default) publishes `info` without `push`.
* **Activity and push / pull** *(M7)*: one `AgentActivity` (HTTP middleware + MCP sessions), `uiClients` from
  the WebSocket hub, one `GitRemoteService` (`onChange` → HEAD refresh, `log` → the bridge's log); `close()`
  also runs `gitRemote.close()` (a running git's tree ends within the budget).
* **instance.json + registry** are written after listening and after the watcher is ready (bounded
  10 s). A failure after listening tears everything down again.
* **close()** (idempotent; `POST /api/shutdown` calls it too; `closed` resolves afterwards):
  `bridge.shutdown()` (blocked waits answer `shutdown`) → watcher + WebSocket hub closed and running seed
  copies stopped (`compiles.close()`: only in-flight file operations are awaited) → all three HTTP
  servers (TCP, preview, unix socket) closed (idle connections at once, busy ones forced after 1.5 s) →
  instance.json + socket removed (only when instance.json is still ours: same pid **and** url) → registry
  entry removed. Well under the 3 s budget. Nothing is left that keeps the process alive: every timer is cleared or unref'd
  (the bounded wait for the watcher uses `withTimeout`, not a `Promise.race` with a sleep — that one kept
  a closed server's process alive for 10 s; `server.test.ts` checks a child process exits on its own
  right after `close()`).
* Note: closing a unix-socket server makes libuv unlink the socket *path*, whoever's file it is by then.
  Only a false "stale" verdict by a second start (the liveness probe timed out while we were alive) could
  make that another server's socket; that situation is broken anyway (two servers for one project).

## Command line (`cli.ts`, `open.ts`)

`parseCli(argv, env, isTTY)` (node:util `parseArgs`, strict) → `CliOptions`; `main(argv, io)` → exit
code; `run()` = process entry (sets `process.exitCode`, forces `exit` after 2 s if a handle lingers). The
file runs itself when it is the entry point (tsx or the bundled `dist/server/cli.mjs`); `bin/halugraph.js`
imports it and calls `run()`.

| command | output | exit |
|---|---|---|
| `halugraph [path]` | the four spec lines (`halugraph 0.1.0 — project "<name>" at <root>` / `halugraph: listening on <url>` / `halugraph: agent socket <path>` (Windows: `\\.\pipe\halugraph-<hash>`; or "unavailable") / `agentStartLine`: `Start your agent:  cd <root> && claude …` — root shell-quoted; Windows: `startAgentCommand` of shared/shellCommands.ts for the shell halugraph was started from, named — `Start your agent (Command Prompt):  cd /d "<root>" && claude …`, `(PowerShell):  Set-Location -LiteralPath '<root>'; claude …`, `(Git Bash):  cd '/c/…' && claude …`), then `halugraph: previews on <previewBaseUrl>`, then optional lines (`watching files by polling (<why>)`, initialized, UI not built); runs until a stop signal (`stopSignals`: SIGINT / SIGTERM / SIGHUP; Windows: SIGINT = Ctrl+C, SIGBREAK = Ctrl+Break, SIGHUP = console window closed) or `POST /api/shutdown` (signal policy below) | 0 / 1 / 3 |
| `halugraph init [path] [--name] [--description]` | what was created, the commit, `Start it with:  halugraph <root>` (`userShellQuote`: quoted for the user's shell — POSIX / Git Bash `'…'`, cmd `"…"`, PowerShell `'…'` — when needed) | 0 / 1 |
| `halugraph list [--json]` | `<url>  pid <pid>  <root>` per live instance (dead entries pruned) | 0 |
| `halugraph stop [path]` | `POST /api/shutdown`, waits ≤ 5 s for the process / instance.json to go; *(installers)* without a path: the project the current folder is in (home and roots looked at too; none → `stopNoProject`) | 0 / 1 (not running) |
| *(installers)* `halugraph` without a path | the project the current folder is in (`projectContaining`, never home or a root); none → the folder picker of `desktop/flow.ts` (without one: `noProjectHere`); `.` initializes as before | 0 / 1 / 3 |
| *(installers)* `halugraph --desktop [path] [--detach]` | the launchers' start (`runDesktop`): picker, login-shell PATH, dialogs, the start page when there is no picker, the background update, the idle stop; `--detach` (POSIX): re-spawn detached with stdio on the day's log, exit 0 | 0 / 1 / 3 |
| *(installers)* `halugraph stop --all [--app-under <dir>]` | every live instance in parallel, one line each; `--app-under`: only those whose `app` is inside `<dir>`, `stopAllLeft` for the others | 0 / 1 |
| *(installers)* `halugraph check [--json]` / `update [--on \| --off]` / `uninstall [--yes]` | `desktop/commands.ts`; `update` / `uninstall` only in an installed copy (else the `notInstalled…` text) | 0 / 1 |

Options: `--port`, `--preview-port`, `--host`, `--open` / `--no-open` (default: stdout is a TTY),
`--poll` / `--no-poll`, `--name`, `--description`, `--ui-dir`, `--allow-origin` (repeatable),
`--max-attachment-mb <n>` *(M3; > 0, ≤ 100000, fractions allowed; default 50)*, `--json`,
`-v/--version`, `-h/--help`. Environment: `HALUGRAPH_HOME`, `HALUGRAPH_PORT` (counts as an explicit
port), `HALUGRAPH_PREVIEW_PORT`, `HALUGRAPH_POLL` (`1/true/yes/on` or `0/false/no/off`; the flags win),
`HALUGRAPH_UI_DIR`, `HALUGRAPH_MAX_ATTACHMENT_MB` (like the flag; the flag wins). A preview port equal to the main port is a usage error. `halugraph init` / `list` /
`stop` are subcommands only as the first word — a folder with such a name is `./init`. A bare `halugraph help` / `halugraph version`
prints the help / version (instead of creating and starting a project folder called `help`; use
`./help` for that). Already running → the spec message on stderr (and the browser opens the running
instance when `--open` applies).

**Signals** (`createSignalHandler`): the handlers are installed **before** the first line is printed, so a
signal sent in reply to `listening on` always stops gracefully (before, a signal landing in that gap under
load hit the default action and killed the server without cleanup). The first SIGINT / SIGTERM / SIGHUP stops gracefully; further
signals within `DUPLICATE_SIGNAL_MS` (1 s) are ignored; a later one forces exit 1. One Ctrl+C often
arrives twice: the terminal signals the whole process group **and** a parent such as npm or
`scripts/dev.mjs` forwards it. Without the window, `npm run dev` + Ctrl+C force-exited the server and left
instance.json, the socket and the registry entry behind (`scripts.test.ts` signals the dev script's
whole process group to cover it). The stop handler also swallows stdout / stderr write errors (SIGHUP:
the terminal is gone; a write would otherwise crash the cleanup with EPIPE).

*(M4)* **Windows**: there is no SIGTERM, and no process can signal another one gracefully —
`process.kill` / `child.kill` are TerminateProcess (no handler, exit 1). Ctrl+C / Ctrl+Break in the
console arrive as SIGINT / SIGBREAK, closing the console window as SIGHUP (Windows ends the process
~10 s later; the stop takes < 3 s). Everything else stops the server with `POST /api/shutdown`
(`halugraph stop`, the e2e harness, `scripts/dev.mjs`). Tests deliver real console events
(`testSpawn.ts` `signalChild`).

`openBrowser(url, deps?)` (`open.ts`): `$BROWSER` (command + args, `%s`, first of a `:` list — Windows `;`,
whose paths contain `:`; a double-quoted command path may contain spaces, `splitCommandLine`) → macOS
`open` → Windows `cmd /c start "" <url>` with `windowsVerbatimArguments` → WSL (`/proc/version` mentions
Microsoft) `wslview` when on PATH, else `cmd.exe /c start <url>` with cmd.exe from PATH or
`/mnt/c/Windows/System32/cmd.exe` (many WSL setups do not append the Windows PATH) → `xdg-open`.
Detached, unref'd, every failure silent. Quoting matters here: Node on Windows and WSL interop both turn
an argument `""` into `"\"\""`, which cmd.exe's `start` misreads — hence verbatim arguments on Windows
and no empty title from WSL (an unquoted URL is what `start` opens). `& | < > ^` in the URL are escaped
with `^`, and `%` becomes `%^` so `%NAME%` never expands (`cmdEscape`; open.test.ts runs the real cmd.exe
on Windows).

## Build, launcher, dev mode (`scripts/build.mjs`, `bin/halugraph.js`, `scripts/dev.mjs`)

* `node scripts/build.mjs [--server-only | --ui-only] [--outdir <dist>]`: `vite build` → `dist/ui`;
  esbuild `src/server/cli.ts` → `dist/server/cli.mjs` (platform node, format esm, target node22, every
  dependency bundled, externals `bufferutil` / `utf-8-validate` (optional in `ws`), banner defining
  `require` via `createRequire`). The bundle finds `templates/project` and `dist/ui` upward from itself,
  so `<app>/{bin,dist,templates}` is a complete installation without `node_modules` (what `npm run wip`
  ships). *(M5)* The PTY backend is native and stays external: `shipPty` copies `@lydell/node-pty` and all
  six `@lydell/node-pty-<os>-<cpu>` packages (lockfile versions; others fetched with `npm pack
  --prefer-offline` into a cache and checked against the lockfile's sha512; no `*.pdb`; modes kept) into
  `dist/server/node_modules/`, so one build has terminals on every OS. A package it cannot get is reported
  and left out (that OS falls back, spec §11); `make-wip.mjs` refuses such a build (`ptyShipProblems`).
  `--no-pty` skips it.
* `bin/halugraph.js`: runs `dist/server/cli.mjs` when it exists, else `src/server/cli.ts` through
  `tsx/esm/api` (a dev checkout); `HALUGRAPH_FROM_SOURCE=1` forces the sources; neither → exit 1 with a
  hint. *(installers)* First it checks `process.versions.node` (below 22: `nodeTooOldCli`, exit 1); so that
  this runs on old Node the file has no top-level `await`, no `?.` / `??` / class fields, no `node:`
  specifiers and no import of its own (`scripts/bin-entry.test.ts`, with esbuild's syntax lowering).
* *(M4)* `bin/halugraph.cmd` (CRLF): `node "%~dp0halugraph.js" %*` for cmd.exe / PowerShell, exit code
  passed through, a hint when `node` is not on PATH (Git Bash runs `bin/halugraph.js`). `npm run wip`
  ships it with `bin/`. A bundle built on Linux runs unchanged on Windows Node.
* `node scripts/dev.mjs [project] [--port N] [--ui-port 5173]`: server from source on `project`
  (default `./.dev-project`) with `--no-open --allow-origin http://localhost:<ui-port>`, then the Vite dev
  server with `HALUGRAPH_BACKEND` = the printed URL (vite.config.ts proxies `/api`, `/preview`, `/ws`;
  `/preview` answers with the 302 to the preview origin, and the UI loads previews from
  `previewBaseUrl` directly anyway). *(M5)* Terminals work in dev mode: the serve-only Vite plugin
  `scripts/viteTerminalToken.mjs` (wired in `vite.config.ts`) copies the backend's terminal token tag into
  Vite's index.html (fetched again when the backend's pid changes; only a well-formed token; one warning
  per failure streak while the backend is down). The `scripts.test.ts` dev test opens a terminal through
  Vite's proxy (REST and WebSocket).
  Ctrl+C stops both (the server ignores the duplicate signal it gets from the process group plus the
  forwarded SIGTERM — see "Signals"); either one exiting stops the other. *(M4)* Windows: the server is
  stopped with `POST /api/shutdown` (never TerminateProcess), Vite is terminated, leftovers after 4 s get
  `taskkill /T /F`. Vite inherits stdin only from a terminal: a second process opening a pipe another
  one reads hangs at startup on Windows.

## Tests

```bash
npx vitest run src/server        # ≈ 2200 tests, ≈ 45 s (real temp dirs, git, chokidar, servers, processes)
npx vitest run src/server/agentCompile.test.ts src/server/bridge.test.ts src/server/projectManual.test.ts   # (agent compiles) the request, turns, the project's facts
npx vitest run src/server/tasks.test.ts src/server/agentTasks.test.ts src/server/bridge.test.ts src/server/instructions.test.ts   # (background tasks) the state table, HTTP and races, the hold, the texts
npx vitest run src/server/conversation.test.ts src/server/bridgeConversation.test.ts src/server/conversationRoutes.test.ts src/server/conversationServer.test.ts   # (tracked prompts) the files, what follows from a left-out message, the routes over HTTP and MCP, a restart
npx vitest run src/server/brief.test.ts src/server/assistants.test.ts   # (assistants) message states, news, limits; a whole server with the client, an older client and MCP
npx vitest run src/server/gitRemote.test.ts src/server/gitRoutes.test.ts   # (M7) push / pull against bare repos
node scripts/win-test.mjs --key <k> -- npx vitest run --project node src/server/gitRemote.test.ts src/server/gitRoutes.test.ts   # (M7) the same on real Windows
node scripts/win-test.mjs --key <k> -- npx vitest run --project node src/server/staticGuard.test.ts src/server/preview.test.ts   # (M7) symlinks / junctions out of a build on real Windows
npx vitest run client            # python client ↔ real server (client.integration.test.ts + client/tests)
node scripts/win-test.mjs --key <k> -- npx vitest run --project node src/server client   # the same on real Windows (M4)
npx tsc --noEmit -p tsconfig.json --noUnusedLocals --noUnusedParameters 2>&1 | grep src/server   # empty
```

End-to-end: `e2e/README.md` (`e2e/server-preview.spec.ts` proves the preview origin in a real browser;
`e2e/server-assets.spec.ts` the attachment upload / serving rules: UI-origin upload + `<img>` / `<audio>`
seeking, refusals from the preview origin, a foreign site and safelisted types, sandboxed SVG / HTML).
The Playwright harness helpers (`e2e/project.ts`) are unit-tested here in `e2e-project.test.ts` — vitest
does not collect from `e2e/` (Playwright would pick up a `*.test.ts` there).
