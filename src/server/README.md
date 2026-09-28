# src/server — the vibegraph server

One Node process per project (`vibegraph <project>`). It owns the project's files, commits every save
with git, snapshots graphs for the AI compiler, tracks compiles, talks to the AI agent (event queue,
dialogs, statuses), serves the web UI and the previews, and knows which servers are running on this
machine. Two layers:

* the **core** (`paths`, `fsutil`, `templates`, `init`, `git`, `store`, `watcher`, `instance`,
  `timestamp`, `compiles`) — files, git, compiles; no HTTP;
* the **server layer** (`bridge`, `instructions`, `security`, `state`, `http`, `ws`, `server`, `cli`,
  `open`) — the agent protocol, the HTTP / WebSocket API, composition and the command line.

The shipping pieces around it live outside this folder: `bin/vibegraph.js`, `scripts/build.mjs`,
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
| `store.ts` | `ProjectStore` — reads / writes / lists graphs, node types, `.vg`; save; echo bookkeeping | §5.4, §5.5 |
| `watcher.ts` | `watchProject` — chokidar → coalesced `FileChange[]`, own writes suppressed | §5.5 |
| `instance.ts` | `util/instance.json`, socket path rule, liveness probe, `$VIBEGRAPH_HOME` registry | §5.2 |
| `timestamp.ts` | compile ids `YYYYMMDD-HHMMSS[-n]` | §5.6 |
| `compiles.ts` | `CompileManager` — snapshot, records, lifecycle, `build/latest` | §5.6, §8 |
| `bridge.ts` | `AgentBridge` — event queue + long-poll waiters, presence, statuses, notifications, log, agent diagnostics, dialogs | §6 |
| `instructions.ts` | the imperative `instructions` text of every agent event (+ the hello text) | §6.2 |
| `security.ts` | Host / Origin / JSON-content-type guard, 10 MB JSON parser, WebSocket upgrade check | §5.3 |
| `state.ts` | `HeadTracker` (cached short HEAD sha), `buildServerState` | §5.4 |
| `http.ts` | `createApp(ctx)` — every `/api/*` route, `/preview/<id>/`, the UI (SPA fallback / "UI not built") | §5.4, §5.6 |
| `ws.ts` | `attachWebSocket` — `/ws`: state on connect, coalesced state broadcasts, relays, heartbeat | §5.4 |
| `server.ts` | `startServer(opts)` — init, instance lock, TCP + unix socket, wiring, watcher, graceful `close()` | §5.2–§5.5 |
| `cli.ts` | `vibegraph` commands, output lines, exit codes, signal policy (`main`, `run`, `parseCli`, `createSignalHandler`) | §5.1 |
| `open.ts` | open the browser (`$BROWSER`, macOS, Windows, WSL, xdg-open) | §5.1 |

Every module has a sibling `*.test.ts`; `scripts.test.ts` covers `scripts/build.mjs`, `bin/vibegraph.js`
and `scripts/dev.mjs`; `e2e-project.test.ts` covers the Playwright harness helpers in `e2e/project.ts`.

## How the pieces fit

`startServer({ root, port, host, explicitPort, uiDir, open, name, description, allowOrigins, socket, git, log })`
(`server.ts`) is the composition root; `cli.ts` only parses arguments, prints and handles signals.

```ts
const root = canonicalRoot(opts.root);                  // same folder → same string (hashes, instance.json)
if (!(await new Git(root).isAvailable())) throw new StartupError('git is not installed', hint);
await withStartLock(root, async () => {                 // <tmp>/vibegraph-<sha1(root)>.starting.lock
  if (!(await isProject(root))) await initProject(root, { name, description });
  const { running } = await detectRunningInstance(root); // stale instance.json + socket are removed
  if (running) throw new AlreadyRunningError(root, running.url, running.pid);   // CLI exit 3
  // store, compiles.load() (interrupted → failed), bridge, head
  // createApp(ctx) → the same Express app on TCP (port … +20) and on the unix socket (or none)
  // attachWebSocket(tcp) and the wiring below, watchProject(), then writeInstance() + register()
});
```

| source | event | goes out as |
|---|---|---|
| `AgentBridge` | `'change'` | coalesced `{type:'state'}` (≤ 1 per 50 ms) |
| `AgentBridge` | `'notification'` | `{type:'notification'}` (+ state) |
| `CompileManager` | `'change'` | `{type:'compile'}` + state |
| `ProjectStore` | `'files'` (API writes) | `{type:'files'}` (`.vg` changes refresh `ProjectInfo.vg`) |
| `ProjectStore` | `'saved'` | `{type:'saved'}`, HEAD refresh, `.vg` refresh |
| watcher | external changes | `{type:'files'}`, HEAD refresh |
| `HeadTracker` | `'change'` | state |

HTTP handlers map `StoreError` to `{ error: err.message, hint: err.hint }` with `err.status`
(`isStoreError(e)` also recognises errors from a duplicated module instance in a bundle).

## Paths (`paths.ts`)

* Constants: `VG_FILE` `.vg`, `GRAPHS_DIR` `graphs`, `NODES_DIR` `nodes`, `AGENTS_DIR` `agents`,
  `COMPILES_DIR` `agents/compiles`, `BUILDS_DIR` `agents/compiles/build`, `LATEST_BUILD` `latest`,
  `UTIL_DIR` `util`, `INSTANCE_FILE` `util/instance.json`, `SOCKET_FILE` `util/vibegraph.sock`.
* `findTemplatesDir(from?)` searches upward from this module (`import.meta.url`) for `templates/project`;
  works from `src/server` (tsx) and from a bundled `<app>/dist/server/cli.mjs` (a test bundles it with
  esbuild). Throws when nothing is found.
* `findUiDir(override?, from?)`: `override` (`--ui-dir`), else `$VIBEGRAPH_UI_DIR`, else the first
  `dist/ui/index.html` upward. An override without `index.html` → `null` (serve the "UI not built" page).
* `safeJoin(root, rel)` rejects `../x`, `a/../../b`, absolute paths and NUL bytes with StoreError 400.
* `entityFile(root, 'graph' | 'node', name)` → `{ abs, rel, exists }`; `graphFile` / `nodeFile` → abs.
  An existing file wins (`.yml` before `.yaml` for graphs, `.yaml` before `.yml` for node types); new
  files get `.yml` (graphs) / `.yaml` (node types). Invalid names (`isValidEntityName`) → StoreError 400.
* `canonicalRoot(root)` resolves symlinks of the existing part of the path.

## Files (`fsutil.ts`)

* `atomicWrite(file, content)`: temp file `.<name prefix>.<pid>.<rand>.tmp` in the same folder, then
  `rename`; parent folders created; the replaced file's mode is kept; a folder pruned concurrently is
  re-created. Only the first 40 characters of the name go into the temp name, so files whose names are
  close to the 255-byte limit can still be written.
* `copyDir(src, dst, { overwrite = true, filter })` → copied files (sorted posix paths). Keeps mode bits,
  copies file symlinks as files, never follows directory symlinks, skips dangling links.
* `walkFiles(dir)` → sorted posix paths, skipping dotfiles and temp files (`isTempFile`: `*.tmp`, `*~`,
  vim swap, emacs `#x#` / `.#x`).
* `Mutex.run(fn)` serializes async work (a failing task does not block the queue).

## Templates and init (`templates.ts`, `init.ts`)

`materializeTemplate(templateDir, targetDir, vars)` → `{ created, skipped }` (target-relative, sorted):
`_x` path segments become `.x`; `.md .yml .yaml .json _vg _gitignore` get `{{KEY}}` substitution (values
inserted literally, unknown placeholders left alone); `tools/cmd/*` verbatim + chmod 755; other files keep
their mode; existing files are never overwritten (exclusive create, so concurrent runs are safe) — when a
file blocks a template folder (a file named `nodes`, say), that folder's files are reported as skipped;
template noise (`.DS_Store`, `Thumbs.db`, `node_modules/`, `__pycache__/`, `.git/`) is ignored.

`initProject(root, { name?, description?, now?, templateDir?, git? })` →
`{ root, created, skipped, commit, gitInitialized }`:

1. `root` is a file → StoreError 400; git not installed → StoreError 500 **before anything is created**.
2. `mkdir -p`, materialize with `PROJECT_NAME` (default: folder name), `PROJECT_DESCRIPTION`,
   `VIBEGRAPH_VERSION`, `CREATED` (ISO). Line breaks in name/description become spaces. If the seeded
   `.vg` does not read back exactly (hostile characters), it is rewritten with `serializeVgYaml`.
3. `.gitignore`: every rule spec §2 requires (`REQUIRED_GITIGNORE`: `node_modules/`, `util/*.sock`,
   `util/instance.json`, `agents/tmp/*`, `!agents/tmp/README.md`, `agents/compiles/build/`,
   `agents/compiles/node_modules/`) that the file lacks is appended under a `# vibegraph: …` comment
   (`ensureGitignoreRules`). This matters when the folder already had its own `.gitignore` (the template's
   is then skipped): otherwise the first save would commit `node_modules/`, builds and `instance.json`.
   The user's lines are never changed; CRLF files stay CRLF.
4. Git policy:

   | where the folder is | what happens |
   |---|---|
   | not in any work tree | `git init` (branch `main` unless `init.defaultBranch` is configured) + commit `vibegraph: initialize project` |
   | inside a work tree that **ignores** it (e.g. a `$HOME` dotfiles repo with `*` in `.gitignore`) | same as above — its own repository (`git add` refuses ignored paths, so saves could never be committed otherwise) |
   | the top level of an existing repository | commit there — only if this call created files or amended `.gitignore` |
   | nested inside a larger repository | **no nested repo, no commit** (later saves commit only the project folder) |

Re-running is idempotent (nothing created, `commit: null` — the user's pending changes are never swept
into an init commit) and restores deleted template files.

## Git (`git.ts`)

`new Git(root, { binary?, env?, timeoutMs? })`. `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, … are
stripped from the environment (so running inside a git hook cannot redirect it); `GIT_TERMINAL_PROMPT=0`;
read-only commands use `GIT_OPTIONAL_LOCKS=0`; every call has a timeout (60 s).

* `isAvailable()`, `isRepo()`, `toplevel()` (null outside a work tree), `isIgnored()` (the enclosing
  repository's ignore rules exclude root), `init()`, `head()` (full sha or null).
* `commitAll(message)`: `git add -A -- .`; commit only if `git diff --cached --quiet -- .` says something
  is staged; `-c user.name=vibegraph` / `-c user.email=vibegraph@localhost` only for the missing half of
  the identity (an `EMAIL` environment variable counts as a configured address, as for git itself);
  `git commit -m <message>` → sha, or `null` when nothing changed. Blank message → `vibegraph: save`.
  Serialized per root across `Git` instances; retried while a foreign `.git/index.lock` exists (up to
  ~4 s). Hooks and signing settings of the user's repository are respected (a failing hook → GitError).
* **Scope**: `add` always uses the pathspec `.`. When root is **nested** in a larger repository, `commit`
  and `log` use it too — saves commit only the project folder, never what the user staged elsewhere, and
  `log` shows only commits touching it. When root **is** the repository's top level they run without a
  pathspec: the same content, but a save also works while a merge is in progress (git refuses partial
  commits during a merge; the save then concludes the merge) and `log` shows the full history.
* `log(limit = 50)` → `CommitInfo[]` newest first, parsed from `git log -z` with `\x1f`-separated fields
  (full multi-line messages, unicode, separator look-alikes). Not a repo / no commits → `[]`.
* Failures reject with `GitError { code, stderr, args }` (`code: 'ENOENT'` when git is missing).

## Store (`store.ts`)

`new ProjectStore(root, { clock?, echoWindowMs = 2000 })`.

| method | behaviour |
|---|---|
| `readVg()` / `readVgFile()` | parsed `.vg` (+ text, yaml diagnostics); missing → 404 |
| `writeVg(vg)` | coerced + serialized; `{ file, text, changed }` |
| `listGraphs()` / `listNodes({ category? })` | sorted `EntryInfo[]` (recursive, both extensions, noise and invalid names skipped) |
| `readGraph(name)` / `readNode(name)` | `GraphResponse` / `NodeResponse` (yaml diagnostics only) or `null`; invalid name → 400 |
| `writeGraph(name, doc \| text)` / `writeNode(…)` | object → canonical YAML; text → verbatim after a parse check (any yaml **error** → 400 naming the code and line); keeps the existing extension; `{ name, file, text, created, changed }`; identical content is not rewritten; a **folder** occupying the file path → 409 with a hint |
| `deleteGraph(name)` / `deleteNode(name)` | removes both extensions, prunes empty folders below `graphs/` / `nodes/`; returns deleted files (`[]` → caller answers 404) |
| `loadContext()` | `{ ctx: ProjectContext, diagnostics }` — yaml diagnostics of every file + server diagnostics |
| `loadAll()` | `AllResponse` (`.vg` defaults when missing) |
| `validate(graph?)` | yaml + server + `validateProject` diagnostics; with `graph`, narrowed by `diagnosticsForGraph`; invalid graph name → 400, unknown graph → 404 (hint lists the graphs) |
| `unknownGraph(name, 400 \| 404)` | the StoreError for a missing graph (hint lists existing graphs); also used by `CompileManager.request` |
| `save(req, git)` | see below |
| `recordOwnWrite(abs, content \| null)` / `isOwnWrite(abs, content \| null)` | echo bookkeeping: same sha1 within the window (`null` = deleted) |

**Save** (`POST /api/save`): the whole request is validated first (names, shapes, no folder in the way
of a written file) → StoreError 400 / 409 with nothing written; then deletes (a name that is also written
is not deleted, so it keeps its extension), writes of changed files, `.vg`, and `git.commitAll(message)`.
Saves are serialized, so each commit holds exactly its own files. Default message (`saveMessage`):
`Save: graphs a, b; nodes c; deleted graphs d; deleted nodes e; project settings` (lists capped at 8
names, `(+N more)`; a name both written and deleted is listed as written only), or `Save` for an empty
request. A git failure → StoreError 500 (files stay written); when the enclosing repository ignores the
project folder the hint says so and suggests `git init` in the project. `written` / `deleted` list only
files that actually changed.

**Events**: `'files'` (FileChange[]) after direct writes / deletes — broadcast them (they are how the UI
learns about an agent's `PUT /api/graph`, since the watcher suppresses the server's own writes);
`'saved'` (SaveResponse, FileChange[]) after a save, which emits no `'files'`.

**Server diagnostics** (source `server`, id `server:<code>:<file>`):

| code | severity | meaning |
|---|---|---|
| `invalid-file-name` | warning | a `.yml`/`.yaml` file whose path is not a valid name (e.g. `My Synth.yml`) — ignored |
| `duplicate-file` | warning | `x.yml` and `x.yaml` both exist — the non-preferred one is ignored |
| `missing-vg` | error | the project has no `.vg` |
| `read-error` | error | a file could not be read |

`duplicate-file` and `read-error` also carry `graph` / `nodeType` (the entity they belong to), so the UI
can navigate to them and `validate(graph)` / compile diagnostics drop those of unrelated entities.

`diagnosticsForGraph(diags, ctx, graph)` keeps diagnostics of `graph`, of the graphs it calls through
subgraph nodes (transitively, cycles cut), of the node types those use, and project-level ones.

## Watcher (`watcher.ts`)

`watchProject(root, store, onChanges, { debounceMs = 100, usePolling?, onError? })` →
`{ ready, close() }`. `usePolling` defaults to `pollingFilesystem(root) !== null`: on Linux, a project on
a network / VM file system (`9p` — e.g. WSL2 `/mnt/c/…` —, `drvfs`, `nfs`, `nfs4`, `cifs`, `smb3`,
`smbfs`, `fuse.sshfs`, `vboxsf`, `prl_fs`; the longest `/proc/mounts` entry containing the root decides)
is polled, because native events never arrive for changes made on the other side (a Windows editor). The project root is watched with a filter (only `.vg`, `graphs/**`, `nodes/**`;
dotfiles, temp files, other extensions and invalid names ignored), so `graphs/` may be deleted,
re-created or not exist yet. For `add`/`change` the file is read and dropped when
`store.isOwnWrite(path, content)`; `unlink` likewise with `null`. Deleting one of two duplicate files
(`x.yml` + `x.yaml`) is reported as a `change`. Changes are coalesced per entity within a window that
starts at the first change (`mergeChange`: add+change → add, add+unlink → dropped, unlink+add → change).
Pass the store and the watcher the **same root string**.

**Echo re-check.** chokidar drops every further `change` of a path for 50 ms after it emitted one (no
trailing event). When that one event was the server's own write (suppressed), an external edit landing
inside the window would be lost; so a suppressed echo is re-read once after `ECHO_RECHECK_MS` (80 ms) and
reported as a `change` when the content is no longer the server's.

## Instances (`instance.ts`)

* `chooseSocketPath(root)`: `<root>/util/vibegraph.sock` if that path is ≤ 100 **bytes**, else
  `<tmpdir>/vibegraph-<sha1(root)[0:12]>.sock`.
* `instanceFile` / `readInstance` (null when missing or malformed) / `writeInstance` (atomic) /
  `removeInstance` (instance.json + only the two socket paths vibegraph uses for this root — never an
  arbitrary path read from the JSON).
* `isAlive(info, { timeoutMs = 1000 })`: `process.kill(pid, 0)` (EPERM counts as alive) **and**
  `GET <url>api/project` answering with the same root (symlink-tolerant).
* `detectRunningInstance(root)` → `{ running, stale }`: running → untouched; otherwise leftovers removed.
  Per spec, a server whose pid lives but which does not answer within the timeout counts as stale — so
  the server must **listen first and write instance.json afterwards**, never the other way round.
* Registry: `registryDir()` = `$VIBEGRAPH_HOME/instances` (default `~/.vibegraph/instances`, env read on
  every call), `registryFile(root)`, `register(info)`, `unregister(root, pid?)` (only when the entry's pid
  matches), `listInstances()` (live ones sorted by root; dead / malformed entries deleted).

## Compiles (`compiles.ts`, `timestamp.ts`)

`new CompileManager(root, store, git, { clock? })`, events `'change'` (CompileRecord copy).

* `request(graph?, now?)`: graph defaults to `.vg` main; invalid / unknown → 400 (the hint lists existing
  graphs). The id (`compileId`: local `YYYYMMDD-HHMMSS`, `-2`, `-3`… — also unique under concurrent
  requests via an exclusive `mkdir`) names `agents/compiles/<id>/`; `.vg`, `graphs/`, `nodes/` are copied
  to `input/` (without dotfiles / temp files); `compile.json` is written (`queued`, `commit` = HEAD or
  null); the snapshot is validated. Returns `{ record, paths, diagnostics, previous? }` —
  `paths` = `compilePaths(id)` (project-relative), `previous` = latest succeeded id.
* Lifecycle (unknown / malformed id → 404, wrong state → 409 with a hint):

  | call | from | to |
  |---|---|---|
  | `start(id)` | queued (running: no-op) | running + `startedAt` |
  | `progress(id, text, value?)` | queued / running | running; `progress = { text, value∈[0,1] }` (non-finite → 400) |
  | `done(id, 'succeeded', summary?)` | queued / running | succeeded + `previewUrl /preview/<id>/`; needs `build/<id>/index.html` (else 400 + hint); `build/latest` replaced by a copy (temp copy + rename swap, serialized) |
  | `done(id, 'failed', summary?)` | queued / running | failed |
  | `done(…)` | cancelled | no-op (returns the record) |
  | `done(…)` with the same status | succeeded / failed | no-op (idempotent retry) |
  | `cancel(id)` → boolean | queued / running | cancelled (`false` otherwise) |

  While `done(succeeded)` copies the build into `build/latest` the compile is *finishing*: `cancel`
  returns `false` (too late — the agent already delivered; a cancelled compile never ends up in
  `latest`), and another `done` waits for the copy and is then judged against the final state (same
  status → no-op, other status → 409). A failed copy leaves the compile running (and cancellable).

* `load()`: reads `agents/compiles/<id>/compile.json` (malformed / mismatched ones skipped); `queued` /
  `running` ones become `failed` “interrupted (server restarted)” (persisted, emitted). An agent that
  keeps working after the restart may still `progress` / `done` such a compile.
* `list()` newest first (`compareCompileIds`: `-10` after `-2`), `get(id)`, `latestSucceeded()`,
  `paths(id)`, `snapshotContext(id)` (ProjectContext read from `input/` for `/api/resolved?compile=`).
* Every mutation persists `compile.json` (writes chained per id; the file always ends with the latest
  state) and emits `'change'`. Returned records are copies.

## Agent bridge (`bridge.ts`)

`new AgentBridge({ root?, presenceWindowMs = 90 000, presenceIntervalMs = 10 000 })` — in-memory, nothing
persists across restarts. Events: `'change'` (no payload, every state change) and `'notification'`
(NotificationEntry). Invalid input → StoreError 400, unknown ids → 404, wrong state → 409, all with hints.

| area | API | behaviour |
|---|---|---|
| queue | `enqueue(e)` / `peek()` / `removeEvents(pred)` / `requeue(e)` / `pendingEvents` | FIFO; `enqueue` assigns `id` + `createdAt` and hands the event to the oldest **live** waiter; `requeue` puts an undelivered event back at the front |
| waits | `wait(ms, { alive? })` → `{ promise, cancel }` | oldest queued event at once; else blocks → event or `timeout` event; `ms <= 0` → immediate timeout; waiters served FIFO; `cancel()` (connection closed) drops the waiter — the event stays queued; `alive()` is consulted at delivery time (dead waiters are skipped); after `shutdown()` → a `shutdown` event at once |
| presence | `hello(name?)`, `touch()`, `presence()` | connected = request within 90 s **or** a wait in progress; waiting = a wait in progress; the end of a wait counts as activity (no flicker between two waits); re-evaluated by an unref'd 10 s timer (cleared by `dispose()`); a `touch()` that changes nothing but `lastSeen` emits `'change'` at most every 10 s |
| statuses | `setStatus(req)` / `removeStatus(key)` / `status(key)` | upsert by key (keeps its position), state default `busy`, progress clamped to 0..1 |
| notifications | `notify({ message, level?, title?, source? })` | newest 50 kept (newest last); emits `'notification'` |
| log | `log({ text, level?, source? })` | newest 500 kept (oldest first); sources `agent` / `server` / `user` |
| diagnostics | `addDiagnostics(inputs, source)` / `diagnostics()` / `clearDiagnostics(compileId?)` / `dismissDiagnostic(id)` | validated atomically (nothing added on a 400); ids `agent:<hex>`; default code `agent-report`, severity `error`; a port without index gets `index: -1` (the HTTP layer resolves names first); capped at 1000 |
| dialogs | `createDialog(req)` / `dialog(id)` / `openDialogs()` / `waitDialog(id, ms, { alive? })` / `answerDialog(id, action, text?)` / `cancelDialog(id)` | actions default `["OK"]` (deduplicated), `input` spec validated, `markdown` defaults to `""`; answer: 404 unknown, 409 not open, 400 action not offered; live dialog waiters receive the answered dialog, **without a live waiter an `answer` event is queued**; cancel releases waiters, queues nothing, is a no-op on closed dialogs; the last 200 closed dialogs stay readable |
| lifecycle | `getState()`, `shutdown()`, `dispose()` | `getState()` = the bridge part of ServerState (copies) |

## Event instructions (`instructions.ts`)

Pure string builders: `compileInstructions`, `messageInstructions`, `answerInstructions`,
`cancelInstructions`, `timeoutInstructions`, `shutdownInstructions`, `helloInstructions`, plus
`formatDiagnostic` / `formatDiagnosticList` (errors first, at most 30 lines, then `…and N more`) and
`shellQuote`. Every text names the exact client commands (`tools/cmd/vibegraph-client …`) with the
concrete compile id / graph / paths and ends with what to do next (normally `wait`). The compile text
also lists the validator problems of the **snapshot** (the full list is the event's `diagnostics` field —
not `validate`, which checks the files on disk), the incremental-reuse hint (`previous` input + node
modules) and the absolute preview URL. It deliberately names no module file extension
(`src/nodes/<graph>/<nodeId>`): the app's language, layout and type-check step are defined by
`process/compile.md` alone (the spec moved generated apps from JavaScript to TypeScript). Change the
wording here and in `templates/project/AGENTS.md` / `process/compile.md` together.

## Transport security (`security.ts`)

`securityGuard({ host, port: () => number | null, allowOrigins? })` runs before everything:

* POST / PUT / PATCH / DELETE without `Content-Type: application/json` (parameters ignored, also for an
  empty body) → **415**.
* `Origin` present → must be `http://` + localhost / 127.0.0.1 / [::1] / the configured host on the server
  port, or equal the request's Host header (a same-origin page behind a proxy — the Vite dev server), or
  be listed in `allowOrigins` (`--allow-origin`) → else **403**. `null` / opaque origins are refused.
* TCP only: the `Host` hostname must be localhost / 127.0.0.1 / [::1] / the configured host — the port
  is not compared (DNS rebinding changes the name). Bound to 0.0.0.0 / :: → any IP literal is accepted,
  never a DNS name → else **403**. `isUnixSocketRequest(req)` is true only when the *listening server's*
  address is a path (unix socket; later a Windows named pipe) — it fails closed. (A missing
  `socket.localPort` is not proof: it is also undefined once a TCP connection has been destroyed.)
* `jsonBody()` = `express.json({ limit: 10 MB })` → 413 / 400 via the error handler. No CORS headers.
* `checkUpgrade(req, opts)` applies the Host / Origin rules to WebSocket upgrades.

## HTTP API (`http.ts`)

`createApp({ root, store, git, compiles, bridge, info, uiDir, onShutdown, head?, security? })` → Express
app, used for both transports. Order: security guard → JSON parser → agent presence
(`x-vibegraph-client: agent` → `bridge.touch()`) → `/api` → `/preview/:id` → UI → JSON 404 → error
handler. Request validation: names via the store (`assertEntityName`), query parameters must appear once,
bodies must be JSON objects, long-poll seconds are numbers clamped to [0, 3600] (else 400 with a hint).

Responses the spec leaves open (all additive):

| route | response |
|---|---|
| `PUT /api/graph`, `PUT /api/node` | the fresh `GraphResponse` / `NodeResponse` + `created`, `changed`; body `{graph}` / `{nodeType}` or `{text}` (text wins) |
| `DELETE /api/graph`, `DELETE /api/node` | `{ deleted: [files] }`; nothing deleted → 404 |
| `POST /api/compile/cancel` | `{ compile, cancelled }` — `cancelled: false` when it was not queued / running (then nothing is queued) |
| `POST /api/agent/message` | `{ event }` |
| `POST /api/agent/log` | `{ entry }` |
| `DELETE /api/agent/status/:key` | `{ removed }` — 200 also for an unknown key |
| `DELETE /api/diagnostics[?compileId=]` | `{ removed: n, diagnostics: remaining }` |
| `DELETE /api/diagnostics/:id` | `{ removed }` — 200 also for an unknown id (idempotent dismiss) |
| `GET /api/dialogs` | `{ dialogs: open dialogs }` (extra route) |
| `POST /api/shutdown` | `{ ok: true }`, then `onShutdown()` once the response is out |

Cross-module behaviour:

* **Compile** (`POST /api/compile`): `compiles.request(graph)` → a `compile` event (paths,
  diagnostics, `previous`, `previewUrl` `/preview/<id>/`, instructions with the absolute URL) → log line.
  Without a connected agent a warning notification tells the user to start one (`cd <root> && claude`).
* The **`compile` status** mirrors the oldest active compile after every compile route: running →
  its progress text (or `Compiling <graph>…`) + progress value; only queued → `Waiting for agent…`; none →
  removed (also after `failed`).
* `compile/done` that changed the record → success notification `Build <id> ready[ — summary]` or error
  notification `Build <id> failed[: summary]` (+ log); idempotent retries notify nothing.
* **Cancel**: `compiles.cancel(id)`; when it changed, the still-undelivered `compile` event of that id is
  withdrawn from the queue and a `cancel` event is queued.
* **Diagnostics**: a `port` given by name (`--port content`) gets its index from the graph on disk
  (`-1` when the graph / node / port is unknown).
* **Long polls** (`agent/wait`, `POST /api/dialogs` with `wait`, `GET /api/dialogs/:id?wait=`): the
  waiter is withdrawn when the response closes before it was written (`res` `'close'` without
  `writableFinished`), `alive()` checks the socket at delivery time, and an event resolved into an
  already-dead connection is `requeue`d.
* **Previews** `/preview/<id>/…` (`id` = compile id or `latest`): `express.static` on
  `agents/compiles/build/<id>/` — directories → `index.html`, `/preview/<id>` → redirect to the slash
  form, dotfiles hidden, `Cache-Control: no-cache`, traversal refused by `send` (→ our 404 page). Invalid
  id / missing build / missing file → a small HTML 404 page (for `latest`: "press Compile").
* **UI**: `uiDir` null → the "UI not built — run npm run build" page (200) for every UI path; otherwise
  static files (`index.html` no-cache) and an SPA fallback to `index.html` for paths **without** a file
  extension (a missing `/assets/x.js` stays 404). `/api`, `/preview`, `/ws` never fall back.
* **Errors**: StoreError → status + `{error, hint}`; parser errors → 400 / 413 / 415; other 4xx
  http-errors keep their status; anything else → 500 (logged).

## WebSocket (`ws.ts`)

`attachWebSocket(tcpServer, { getState, security?, coalesceMs = 50, heartbeatMs = 30 000 })` →
`{ broadcast, scheduleState, clientCount, close }`. Upgrades only on `/ws` (else 404) and only when
`checkUpgrade` passes (else 403). A new client gets `{type:'state'}` at once. `scheduleState()` is a
trailing throttle: the first call after a quiet period is sent on the next macrotask (same-tick changes
merge), later ones at most once per 50 ms, and the state is built at send time (the last broadcast always
carries the latest state; nothing is built when nobody listens). `broadcast()` sends immediately.
Clients that do not answer a ping before the next heartbeat are terminated. Client messages are ignored.

## Composition and shutdown (`server.ts`)

`startServer(opts)` → `RunningServer { root, url, socket, info(), initialized, uiDir, bridge, store,
compiles, closed, close() }`. Errors: `AlreadyRunningError { root, url, pid }` (CLI exit 3),
`StartupError { message, hint }` (git missing, root is a file, port busy / not allowed / bad host; CLI exit 1).

* **Start lock**: `<tmpdir>/vibegraph-<sha1(root)[0:12]>.starting.lock` (exclusive create, holds the pid;
  a dead holder's lock or one older than 20 s is broken) serializes init + detection + listen, so two
  simultaneous starts of one project yield exactly one server and one `AlreadyRunningError`. It lives in
  the temp dir so an initial commit can never pick it up.
* **Ports**: `port` (default 4747), then +1 … +20 on `EADDRINUSE` unless `explicitPort` (CLI `--port` /
  `VIBEGRAPH_PORT`) or port 0. URL host: 0.0.0.0 → 127.0.0.1, :: → [::1], IPv6 literals bracketed.
* **Unix socket**: `chooseSocketPath(root)`; a socket file that answers belongs to someone else → TCP only;
  a stale one is removed; any listen failure (e.g. a folder in the way) → TCP only (`socket: null`); the
  socket is `chmod 0600`. Not on Windows. `socket: false` disables it.
* **instance.json + registry** are written after listening and after the watcher is ready (bounded
  10 s). A failure after listening tears everything down again.
* **close()** (idempotent; `POST /api/shutdown` calls it too; `closed` resolves afterwards):
  `bridge.shutdown()` (blocked waits answer `shutdown`) → watcher + WebSocket hub closed → both HTTP
  servers closed (idle connections at once, busy ones forced after 1.5 s) → instance.json + socket
  removed (only when instance.json is still ours: same pid **and** url) → registry entry removed. Well
  under the 3 s budget. Nothing is left that keeps the process alive: every timer is cleared or unref'd
  (the bounded wait for the watcher uses `withTimeout`, not a `Promise.race` with a sleep — that one kept
  a closed server's process alive for 10 s; `server.test.ts` checks a child process exits on its own
  right after `close()`).
* Note: closing a unix-socket server makes libuv unlink the socket *path*, whoever's file it is by then.
  Only a false "stale" verdict by a second start (the liveness probe timed out while we were alive) could
  make that another server's socket; that situation is broken anyway (two servers for one project).

## Command line (`cli.ts`, `open.ts`)

`parseCli(argv, env, isTTY)` (node:util `parseArgs`, strict) → `CliOptions`; `main(argv, io)` → exit
code; `run()` = process entry (sets `process.exitCode`, forces `exit` after 2 s if a handle lingers). The
file runs itself when it is the entry point (tsx or the bundled `dist/server/cli.mjs`); `bin/vibegraph.js`
imports it and calls `run()`.

| command | output | exit |
|---|---|---|
| `vibegraph [path]` | the four spec lines (`vibegraph 0.1.0 — project "<name>" at <root>` / `vibegraph: listening on <url>` / `vibegraph: agent socket <path>` (or "unavailable") / `Start your agent:  cd <root> && claude …` — root shell-quoted), then optional lines (initialized, UI not built); runs until SIGINT / SIGTERM / SIGHUP (Windows: SIGBREAK) or `POST /api/shutdown` (signal policy below) | 0 / 1 / 3 |
| `vibegraph init [path] [--name] [--description]` | what was created, the commit, `Start it with:  vibegraph <root>` | 0 / 1 |
| `vibegraph list [--json]` | `<url>  pid <pid>  <root>` per live instance (dead entries pruned) | 0 |
| `vibegraph stop [path]` | `POST /api/shutdown`, waits ≤ 5 s for the process / instance.json to go | 0 / 1 (not running) |

Options: `--port`, `--host`, `--open` / `--no-open` (default: stdout is a TTY), `--name`,
`--description`, `--ui-dir`, `--allow-origin` (repeatable), `--json`, `-v/--version`, `-h/--help`.
`VIBEGRAPH_PORT` counts as an explicit port. `vibegraph init` / `list` / `stop` are subcommands only as
the first word — a folder with such a name is `./init`. A bare `vibegraph help` / `vibegraph version`
prints the help / version (instead of creating and starting a project folder called `help`; use
`./help` for that). Already running → the spec message on stderr (and the browser opens the running
instance when `--open` applies).

**Signals** (`createSignalHandler`): the first SIGINT / SIGTERM / SIGHUP stops gracefully; further
signals within `DUPLICATE_SIGNAL_MS` (1 s) are ignored; a later one forces exit 1. One Ctrl+C often
arrives twice: the terminal signals the whole process group **and** a parent such as npm or
`scripts/dev.mjs` forwards it. Without the window, `npm run dev` + Ctrl+C force-exited the server and left
instance.json, the socket and the registry entry behind (`scripts.test.ts` signals the dev script's
whole process group to cover it).

`openBrowser(url, deps?)` (`open.ts`): `$BROWSER` (command + args, `%s`, first of a `:` list) → macOS
`open` → Windows `cmd /c start "" <url>` with `windowsVerbatimArguments` → WSL (`/proc/version` mentions
Microsoft) `wslview` when on PATH, else `cmd.exe /c start <url>` with cmd.exe from PATH or
`/mnt/c/Windows/System32/cmd.exe` (many WSL setups do not append the Windows PATH) → `xdg-open`.
Detached, unref'd, every failure silent. Quoting matters here: Node on Windows and WSL interop both turn
an argument `""` into `"\"\""`, which cmd.exe's `start` misreads — hence verbatim arguments on Windows
and no empty title from WSL (an unquoted URL is what `start` opens). `& | < > ^` in the URL are escaped
with `^`.

## Build, launcher, dev mode (`scripts/build.mjs`, `bin/vibegraph.js`, `scripts/dev.mjs`)

* `node scripts/build.mjs [--server-only | --ui-only] [--outdir <dist>]`: `vite build` → `dist/ui`;
  esbuild `src/server/cli.ts` → `dist/server/cli.mjs` (platform node, format esm, target node22, every
  dependency bundled, externals `bufferutil` / `utf-8-validate` (optional in `ws`), banner defining
  `require` via `createRequire`). The bundle finds `templates/project` and `dist/ui` upward from itself,
  so `<app>/{bin,dist,templates}` is a complete installation without `node_modules` (what `npm run wip`
  ships).
* `bin/vibegraph.js`: runs `dist/server/cli.mjs` when it exists, else `src/server/cli.ts` through
  `tsx/esm/api` (a dev checkout); `VIBEGRAPH_FROM_SOURCE=1` forces the sources; neither → exit 1 with a
  hint.
* `node scripts/dev.mjs [project] [--port N] [--ui-port 5173]`: server from source on `project`
  (default `./.dev-project`) with `--no-open --allow-origin http://localhost:<ui-port>`, then the Vite dev
  server with `VIBEGRAPH_BACKEND` = the printed URL (vite.config.ts proxies `/api`, `/preview`, `/ws`).
  Ctrl+C stops both (the server ignores the duplicate signal it gets from the process group plus the
  forwarded SIGTERM — see "Signals"); either one exiting stops the other.

## Tests

```bash
npx vitest run src/server        # ≈ 690 tests, ≈ 25 s (real temp dirs, git, chokidar, servers, processes)
npx vitest run client            # python client ↔ real server (client.integration.test.ts + client/tests)
npx tsc --noEmit -p tsconfig.json --noUnusedLocals --noUnusedParameters 2>&1 | grep src/server   # empty
```

End-to-end: `e2e/README.md`. The Playwright harness helpers (`e2e/project.ts`) are unit-tested here in
`e2e-project.test.ts` — vitest does not collect from `e2e/` (Playwright would pick up a `*.test.ts` there).
