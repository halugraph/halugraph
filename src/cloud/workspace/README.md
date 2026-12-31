# src/cloud/workspace — what runs inside a workspace (M7, spec §13.1, §13.4, §13.5, §13.8)

One workspace per user (a Docker container in production, a child process of the gateway with the `process`
backend). Inside it runs the **supervisor** (`halugraph-cloud workspace`), the gateway's only way in, and up to
`max_running_projects` **project servers** (`halugraph-cloud project-server <spec.json>`, the §5 server in hosted
mode). The process backend's stand-in for `wsd` is `../wsd/local.ts` (same owner, described at the end).

```
gateway ── HTTP / WebSocket + x-halugraph-workspace-key ──▶ supervisor (0.0.0.0:7070 docker · 127.0.0.1:0 process)
                                                              ├ /control/*      projects, lifecycle, activity, usage, disk state, git, bundles
                                                              ├ /p/<slug>/…  ──▶ 127.0.0.1:<port>   project server (HTTP + WebSocket)
                                                              └ /pv/<slug>/… ──▶ 127.0.0.1:<pport>  its preview listener
```

Everything here runs **as the user**: nothing in this folder holds a GitHub token, a session or a secret, and
the gateway treats every answer as attacker-controlled (`client.ts`).

## Modules

| file | what |
|---|---|
| `protocol.ts` | wire rules shared by supervisor, client and `local.ts`: `keyMatches` (constant-time, SHA-256 of both), `isValidWorkspaceKey`, `parseListen`, trash names (`trashEntryName` / `parseTrashEntryName`), limits (`MAX_BUNDLE_BYTES` 2 GiB, `USAGE_MAX_AGE_MS` 10 min, `TRASH_KEEP_MS` 7 days), and the shape checks of every untrusted answer (`asSupervisorProject`, `asActivityResponse`, `asSupervisorActivity`, `asSupervisorUsage`, `asGitRemoteInfo`, `asGitPullResult`, `asGitOperation`) and of the start options (`asStartOptions`: every field; *(auth: password)* the push mode — top-level `push` and `hosted.push`, each exactly `gateway` or `workspace`, either alone enough, both must agree — is kept in both places for the project server; absent stays absent; *(publishing, spec §13.13)* `hosted.publishUrl` is kept when it is an `http(s)` URL of at most 2048 characters, else the options are refused) — they never throw. *(spec §13.13)* The site archive's constants: `SITE_ARCHIVE_CONTENT_TYPE` (`application/x-halugraph-site`), `SITE_ARCHIVE_VERSION` 1, `MAX_SITE_HEADER_BYTES` 4096, `MAX_SITE_REFUSAL_BYTES` 64 KiB. *(M7, zip)* `MAX_ZIP_UPLOAD_BYTES` (95 MiB), `UPLOAD_ID_RE`, `MAX_ZIP_REFUSAL_BYTES` (1 MiB), `asZipCheck` (the download check: known fields of the right types only, ≤ 20 skipped / agent paths of ≤ 1024 characters, `agentFiles` without `source`). *(agent compiles, spec §13.5)* `asDiskState` (the gateway's disk state — `PUT /control/disk`'s body and the `disk.json` the project servers read: `hostLow` a boolean; `level` / `usedBytes` / `quotaBytes` / `measuredAt` all null, or a level, two byte counts 0…2^53 and an ISO time → a fresh object of exactly these five fields), `MAX_DISK_STATE_BYTES` (4 KiB) |
| `supervisor.ts` | `startSupervisor(o)` → `{port, close(), closed}` and `runSupervisor(argv)` (the CLI: flags below; prints `{"ready":{"port":N}}` first; SIGTERM / SIGINT / `POST /control/shutdown` / the end of stdin with `--exit-with-stdin` → every running template clone stopped (git killed, its staging folder removed; waits ≤ 10 s) and every project server stopped in parallel, then exit). Start-up never blocks on the home's leftovers: the expired trash, staging folders of a crashed import / create / template and old bundles in `~/.halugraph-tmp` are listed before it listens and removed in the background afterwards. `templateLimits` (tests) lowers the bounds of a template clone. `controlTarget` / `proxyTarget` (raw request targets, below), `saveBody` (a request body to a 0600 file; every destination failure rejects, ENOSPC / EDQUOT → 507 `full`), `BUNDLE_TMP_DIR`. *(agent compiles)* The disk state's private folder (`hlg-disk-XXXXXX`, `mkdtemp` on /tmp right before it listens — `diskStateRoot` in tests —, 0700, removed at close or when it cannot listen), `DISK_STATE_FILE` (`disk.json`, below), `diskFolderName` (the name each write goes through: `/proc/self/fd/<fd>` on Linux) and the test hooks `diskWriteHooks` (a link swapped in for the folder, a full /tmp) |
| `runner.ts` | `ProjectRunner`: project servers as children (`cloudCommand(['project-server', spec, '--exit-with-stdin'])`, own process group, cwd = the project; *(agent compiles)* the spec carries `diskStateFile`, the supervisor's `disk.json`), the ready line, the limit (409 `too-many-projects` with `running`), the terminal check (409 `running-elsewhere` with `pid`), stop = `POST /api/shutdown` ≤ 3 s, then the whole tree (collected before the shutdown) |
| `projectServer.ts` | `runProjectServer(argv)`: reads the spec (`ProjectServerSpec`, checked), `startServer({root, host:'127.0.0.1', port:0, previewPort:0, open:false, uiDir:null, allowOrigins:[publicOrigin], maxAttachmentMb, hosted})` (`hosted.push` = the spec's `push` when given: `workspace` → the server serves remote / push / pull itself and publishes `ProjectInfo.hosted.push`, spec §13.8), prints `{"ready":{"port","previewPort","terminalToken"}}`; `{"alreadyRunning":{"pid","url"}}` + exit 3 when a server runs for the project; `{"error":{…}}` + exit 1 otherwise; *(M7, zip)* `hosted.agentFiles` / `dismissAgentFiles` = `readAgentFilesRecord` / `removeAgentFilesRecord` (the launcher's note of an imported project, Hide this note); *(agent compiles, spec §13.5)* `hosted.agentCompileGate` = `createAgentCompileGate({stateFile: spec.diskStateFile, root})` — the disk rules of the agent's compile requests, which never pass the gateway (below); *(brands, spec §13.18)* `agents`, the AIs the site offers, goes the same way: `asStartOptions` → the spec → `hosted.agents` |
| `projects.ts` | `ProjectDirs`: discovery (`~/projects/*/` with a `.hlg`; a symlinked folder only when its real path is inside the real home), create (`initProject` into a staging folder, renamed into place), `createFromTemplate` (spec §13.8: `cloneTemplate` into `.template-<slug>-<12 hex>`, `applyTemplateHlg`, renamed into place; a taken name before or after the download → 409 `exists`, ENOSPC / EDQUOT → 507 `full`, the staging folder removed on any failure), rename, trash (`-2`, `-3` … for two trashes in one second), purge (> 7 days, by the time in the trash name only — other names stay), empty; a `~/.halugraph-trash` that is no real folder (a link, a file) is never followed: purge and empty do nothing, trash answers 409; `stagingPath` / `stagingLeftovers` / `STAGING_RE` (`.import-<slug>-<12 hex>`, `.creating-<slug>-<12 hex>`, `.template-<slug>-<12 hex>`, *(M7, zip)* `.upload-<slug>-<12 hex>`; real folders only); *(M7, zip)* `createFromZip` (`importZip` into `.upload-<slug>-<12 hex>`, renamed into place; 409 `exists`, 507 `full`, the staging folder removed on any failure); `ProjectError(status, message, code, hint)` (defined in the leaf `projectError.ts`, re-exported) |
| `gitOps.ts` | `branchCommit`, `openBundle` (`git bundle create --quiet - refs/heads/<b>`), `cloneBundle` (import: `git clone --no-checkout --single-branch --branch <b>` with `transfer.fsckObjects`, then `git fsck --no-dangling --strict` of the fresh clone — git ≤ 2.47 ignores `transfer.fsckObjects` for a bundle (measured on 2.43); a git that applies it (2.53) refuses the clone itself, ending with `remote transport reported error`, and `gitObjectProblem` gives that refusal the fsck's words (`the bundle is not valid: <the check>`) —, then the symbolic links of the fetched commit (`treeLinks`: `git ls-tree -r -z` + `git cat-file --batch` through the linear readers of `src/shared/treeLinks.ts` — paths and targets as bytes, ≤ 4096 bytes kept per target, the listing stops after 20 001 links; `checkTreeLinks`, the ONE rule shared with the project server's pull: absolute, empty, too long, *(round 5)* a part of its name or of its target over 255 bytes (NAME_MAX of Linux / macOS, refused before any Unicode normalization), leaving the project once resolved through the tree's own links in every way a platform may — e.g. `d -> .` + `y -> d/d/d/../../..` —, or named like another link apart from letter case / Unicode form (*round 4*: `X -> .` + `x -> sub` no longer hides `X/X/../..`) → 400 naming the link, D7; a tree with more than 20 000 links or more than 1 000 000 resolution steps → 400 as a whole — the check of the verifier's 633-byte bundle with 101 links that stalled the event loop for 14 s takes ~5 ms; *(round 5)* folding a name part costs of that budget, its length in bytes when it needs Unicode normalization, *(round 6)* one step per 8 bytes when ASCII, so 20 000 links with long ASCII names still import), and only then `git reset --hard <sha>` checks it out; `.hlg` must be a regular file at the root, `origin` removed, `refs/remotes/github/<b>` set; nothing left behind on failure). The checks after the clone are `verifyAndCheckout`, shared with a template (fsck, the commit, a `beforeCheckout` hook, the links, the checkout — through a `watchCheckout` hook that gives `git reset --hard` the signal to stop it with —, `.hlg`; the caller words the refusals: import 400 `bad-request`, template 422 `template-invalid`). `setTracking`; `streamGit` (a git's stdout to a reader, bounded, stoppable by a signal); *(M7, zip; D31)* `recordImportedAgentFiles` (a GitHub import whose commit's agent files differ leaves the agent-files record in the clone, before it is renamed into place; never refuses) |
| `templates.ts` | *(spec §13.8 New project from a template)* `cloneTemplate` (the URL again by `templateRepoProblem`, the branch by `isValidBranchName`; every git with `gitBaseEnv` — PATH only, no global / system configuration, `HOME=/nonexistent` — and `templateGitConfig`: the job's safety configuration plus `core.askPass=`, `fetch.fsckObjects`, `transfer.bundleURI=false`, `submodule.recurse=false`, `core.protectNTFS` / `protectHFS`, no auto gc / maintenance, `http.lowSpeedLimit=1024` / `lowSpeedTime=60`; `git clone --quiet --no-checkout --single-branch --no-tags [--branch <b>]` watched every `watchIntervalMs` — past `maxRepoBytes` git is killed —, HEAD a usable branch, `count-objects` ≤ 200 000 objects / 512 MiB, `verifyAndCheckout` with the tree limits (`ls-tree -r -t -l -z`: ≤ 50 000 files and folders — every path a folder is checked out at —, ≤ 1 GiB of blobs) and the checkout watched like the download (`watchedCheckout`: `watchFolder` over `checkoutCaps` — ≤ 1.5 GiB and ≤ 50 000 + `CHECKOUT_EXTRA_INODES` inodes added, the template's own `.gitattributes` can write a file far larger than its blob — and measured once more after git ends), `.hlg` a regular file ≤ 1 MiB that parses without an error, `git remote remove origin`; all within 5 minutes; refusals 400 / 409 `not-a-project` / 413 `template-too-large` / 422 `template-invalid` / 502 `template-unavailable` / 503 (stopped) / 504 `timeout` / 507 `full`, the folder removed), `applyTemplateHlg` (`name` ← the title or the slug, `description` ← the dialog's when not blank; rewritten and committed alone — "halugraph: new project <slug> from the template <id>" — as the workspace user, hooks off, only when that changed something), `TEMPLATE_LIMITS`, `classifyCloneFailure`, `watchFolder` (the watchdog: `walkUsage` every `intervalMs`, one walk at a time, aborts its signal past `maxBytes` / `maxInodes` or with the outer signal); *(M7, zip)* `checkTreeSize` (plain limits `{maxEntries, maxBlobBytes}`) and `countObjects` exported for the `.zip` import |
| `gitExec.ts` | `runGit` / `spawnGit` (stdin a pipe with `stdin: true`): fixed argv, no shell, no prompt, `GIT_DIR` & co. removed, its own process group; `killGit` (a timeout, an aborted bundle or an aborted `signal` — `GitRunResult.aborted` — ends git and everything it started); *(M7, zip)* `cappedGit` (every git of a `.zip`'s import: `sh -c 'ulimit -v …; echo 1000 > /proc/self/oom_score_adj; exec git "$@"'`, `gitBaseEnv`, `templateGitConfig(false)`, no fsmonitor, no hooks, small pack windows, one thread; stdin from a string or a stream, stdout streamed; `outOfMemory` when git died by a signal or said so); `gitErrorLine` (the last line of git's stderr); `gitObjectProblem` (the first line naming a failed object check — `error: object <sha>: <id>: …` / `error in <type> <sha>: <id>: …` —, whatever line git ends with) |
| `home.ts` | `seedHome` (first start: the skeleton into an empty home, `~/.gitconfig` with the name or login and `user.email` (`workspaceEmail`: `<id>+<login>@users.noreply.github.com` for a GitHub user; `<login>@<public host>`, e.g. `alice@halugraph.com`, for a password user — an id above 2^50, `isPasswordUserId` — whose host is the supervisor's `--public-host`, else (`emailHostOf(publicOrigin)`) learnt at the first project start: `seedHome` then reports `needsEmailHost` and the supervisor calls `seedGitConfig` before that project server starts, one at a time, a failure logged and tried again at the next start) — written with `git config --file` into a temporary file, then hard-linked into place so an existing `.gitconfig` is never replaced —, `~/projects/`: a folder or a link to one inside the home; anything else there — a file, a dangling link, a link out of the home or to the home — is moved aside to `~/projects.broken-<yyyymmddThhmmssZ>[-n]` and a new folder made, so the supervisor always starts and the user keeps a terminal), `parseIdentity`, `identityFromEnv`, `parseHostName`, `supervisorPublicHost` (wsd's `--public-host` with `auth: password`: the host of `public_url`) |
| `usage.ts` | `walkUsage(root, seen)` (st_blocks × 512, each inode once, symlinks not followed, iterative) and `CachedMeasure` (at most every 10 min, one run shared) — also the plain-dir usage of `local.ts` |
| `children.ts` | `readJsonLine` (the first JSON-object line of a child's stdout; non-JSON lines skipped; timeout / abort / byte limit), `waitForExit`, `treeOf`, `killTree` (session, group and descendants; `taskkill /T /F` on Windows) |
| `proxy.ts` | `proxyHttp` (streaming both ways, abort propagation, 502 JSON when unreachable) and `proxyUpgrade` (the upstream's 101 passed on verbatim, then the two sockets piped; a refusal passed on and closed); hop-by-hop headers and the key are never forwarded; `Host: 127.0.0.1:<port>` |
| `siteArchive.ts` | *(spec §13.13 Publish)* the supervisor's side of a site archive, below: `resolveSiteBuild` (the build from the compile records on disk: an id whose `compile.json` says `succeeded`, or `latest` = `newestSucceeded` over ≤ 10 000 records of ≤ 1 MiB each, opened without following a link; the build folder link-free with a regular `index.html`), `walkSiteBuild` (pass 1), `planSiteArchive` (both), `writeSiteArchive` (pass 2 into the response; `end` / `changed` / `truncated` / `gone`), `siteArchiveHeader`, `SiteArchiveRefused(status, body)` — structured refusals only, paths escaped (`escapeSitePath`), `error` a sentence for the gateway's journal |
| `client.ts` | `createSupervisorClient({host, port, key})` → `SupervisorClient`; `SupervisorError(status, message, code?, hint?, running?, pid?)`; *(spec §13.13)* `siteArchive` (below), `SiteArchiveFailure` (a `SiteArchiveError` with the supervisor's free text as `journal`, for the gateway's journal only), `siteArchiveRefusal`, `siteArchiveByteLimit`, `SITE_ARCHIVE_HEADERS_MS` (60 s; option `siteArchiveHeadersMs`); *(M7, zip)* `zipProbe` / `zipCheck` / `zip` / `saveUpload` / `createFromZip` (every request checked before it is sent; refusals are `ZipWorkspaceFailure`s — a `ZipWorkspaceError` with `journal` —, structured ones only through `asZipRefusal`, a 404 / 405 without a code `outdated`), `zipRefusal`, `isUploadFileName`, `ZIP_STREAM_BYTE_LIMIT` (2 GB + 512 MiB), `ZIP_CHECK_TIMEOUT_MS` (95 s) *(brands, spec §13.18)* `names`: sent with every request as `x-halugraph-site-names`; the supervisor puts them into the spec of a project server, `opencode.json` and the forwarder's own refusal |
| `testFakes.ts` | test-only: `writeFakeProjectServer(dir)` (a plain-Node stand-in for `project-server`, markers in the project root change its behaviour; see its header) |
| `projectZip.ts` | *(M7, zip; spec §13.15 Download .zip)* a project as a `.zip`: `listTree` (`git ls-files -s` + `--others --exclude-standard`, or an empty temporary repository without one; each path checked from the root down with `lstat`; links stay links; `nested-repository` / `special-file` / `unsafe-name` skipped and listed — 20 in path order, the count —; a path with a `.git` segment (a crafted index) is `unsafe-name`; Windows-only names written and counted), `NAME_CHECK_STEM` (every listed path is checked as `<the longest stem>/<path>`, as the writer checks `<stem>/<path>`: a top-level `a:b` is written, 64 segments or more than 1024 bytes with the folder are `unsafe-name`), `historyProblemOf` (`no-git`, `nested`, `gitfile`, `alternates`, `outside`, `reftable`), the `.git` **allowlist** (`isTakenObjectPath`, the snapshot files) and the **config rewrite** (`downloadGitConfig`: the format keys, `extensions.*`, remote `url` / `pushurl` / `fetch` / `promisor` / `partialclonefilter`, branch `remote` / `merge`, always quoted; `downloadRemoteUrl`: network transports only, credentials removed; `rewrittenConfig`: `git config --file … --null --list`, never `include.path`; over 1 MiB the format keys only), `checkProject` (the dialog's check, `lstat` only, the agent files of the files it will hold) and `streamProject` (the top folder at once; the snapshot ≤ 64 MiB — reflogs left out first; read by path, `O_NOFOLLOW`, where asked for (`/proc/self/fd`), the loose refs before `packed-refs`, `HEAD` required; an index that names a path inside `.git` or outside the project, or a path below a link (one the index tracks, mode `120000`, or one of the working tree the `.zip` holds; `linkKey`: case, Unicode form, HFS+ ignorables and Windows trailing dots / spaces folded), or that git cannot read, left out (`gitMustNotWrite`, `indexIsSafe`: the snapshot's copy, read as the index of a scratch repository — `gitEnv` drops `GIT_INDEX_FILE` —, checked after the working tree's listing) —, the objects listing with ≤ 256 packs / indexes held open, a vanished loose object regenerated from `git cat-file --batch`; the working tree in byte order, the `.git` folders, `objects/`, the snapshot; working tree and `objects/`: `O_NOFOLLOW` + `fstat` = `lstat`; limits counted while reading; an abort or a cut destroys the stream, no end record). Every git with `-c core.fsmonitor=false -c core.hooksPath=/dev/null`. The writer and the name rules come in through `ZipCodec` (default `src/cloud/zip/`) |
| `zipImport.ts` | *(M7, zip; spec §13.15 New project from a .zip)* `importZip` into a staging folder: `zipLayout` (pure: the root where `.hlg` is, `__MACOSX` skipped, `.git` partitioned, `nested-git`, runtime files), `readZipHlg` (≤ 1 MiB, read before anything is written), `planHistory` / `resolveRefs` (the history's allowlist: HEAD, refs, packed-refs, loose objects, packs; refused: shallow, alternates, worktree files, reftable, promisor packs, SHA-256; other refs dropped), `importHistory` (steps 1–8 through `cappedGit`: `init --template=`, loose objects with their header checked in-process, `index-pack --stdin --fsck-objects` per pack in any order, the object counts, `update-ref --stdin`, `count-objects`, `fsck --strict`, HEAD's tree only — size and links; too many links or a link check past its steps is `history-link` —, `read-tree`; a `history-size` refusal's `reason` is a key of `ZIP_HISTORY_SIZE_REASONS` or none, its free text in the message only, for the journal), `ignoredPaths` (D30: `node_modules` and the `.zip`'s own `.gitignore` files through `git check-ignore --no-index` in a scratch folder; at most `gitignoreFiles` 10 000 / `gitignoreBytes` 16 MiB of them read, in entry order, none below `node_modules`; the rest unused, logged; git's output decoded as one stream), the working tree (`writtenEntries`: no folder that holds only ignored files, near-linear; `extractEntries`; mode-less files 0755 from HEAD's tree or `tools/cmd/`; `.hlg` always written), the no-history commit (the user's identity and default branch, global filters never run), `.hlg` (`hlgWithDialog`), the agent files (the warning first and the record), `mergeWarnings` (≤ 20 in `ZIP_WARNING_RULES` order; the cap drops per-path warnings, never a count; `warningsTotal`: how many there were, when more). The whole import within `importMs` (504 `timeout`); a shutdown → 503 `cancelled`; a full disk — the file system, the extractor's `ExtractFullError`, git's "No space left on device" — → 507 `full`; a pack entry the reader refuses while it streams into `index-pack` is that refusal (`crc` …), never git's failure. The reader and the extractor come in through `ZipImportCodec` (default `src/cloud/zip/`) |
| `agentFiles.ts` | *(M7, zip; spec §13.15 Agent files)* `isAgentFilePath` (the list), `agentFilesCheck(root, {paths})` (no walk: the caller's listing; links, unreadable files and unknown ids are changed; `AGENTS.md`'s placeholder line folded; ≤ 2 000 files / 16 MiB read, the rest counted; a missing `opencode.json` listed), `gitBlobId`, the known ids (`agentFilesKnown.json`, made by `scripts/agent-files-known.mjs` — run it after a template change: a test pins it), the record `.git/halugraph-agent-files.json` (`writeAgentFilesRecord`, `readAgentFilesRecord` — missing → null, broken → `unknown` —, `removeAgentFilesRecord`; *(auto start)* `recordPulledAgentFiles` after a pull). The CLI versions the list was checked against are in its header |
| `aiForward.ts` | *(halugraph AI, spec §13.17 The forwarder)* `startAiForwarder({host, port, socketPath, maxConnections?, log?, timeoutMs?})` → `{host, port, close()}`: the supervisor's forwarder `127.0.0.1:7078` (process backend `127.0.0.1:0`) → the workspace's broker socket. A byte pipe: it never reads, changes or adds a byte (no key injected), passes a half-close on, destroys both sides on an error of either, and cuts an idle pipe after 20 min. A socket that cannot be reached (ENOENT, ECONNREFUSED, EACCES, not a socket) → a complete `HTTP/1.1 503` with `aiErrorBody('unreachable')`, `content-type: application/json`, `content-length`, `connection: close` (the client's bytes are read and dropped; it may finish sending for 10 s). Past `maxConnections` (64 clients, not sockets): the same with `busy`. Each kind of failure is logged once until a connection gets through. `isLoopbackHost`: 127.0.0.0/8 dotted quads and `::1` only, never a name; anything else throws before it listens. Not activity. `close()` ends every pipe |
| `aiOpencode.ts` | *(halugraph AI, spec §13.17 The files; pure, every OS)* `aiOpencodeConfig({model, models?, baseUrl, keyFile, thinking, contextTokens, maxOutputTokens, price?})` → the workspace's `opencode.json`. Provider `halugraph` on OpenCode's bundled `@ai-sdk/google`; `baseURL` = the forwarder; `apiKey` = `{file:<absolute ai.key>}`; `enabled_providers: ["halugraph"]`, `disabled_providers: ["opencode"]`; `model` the default, `small_model` the cheapest (`aiSmallModel`), every entry of `models` in the file; a model's name is `geminiDisplayName` + " (halugraph AI)" and its family `gemini-<first word>`; `limit` {context, output}; `cost` only with a price; the thinking level set (`xhigh` as `high`: OpenCode's Google package refuses it) and the other variants disabled. `aiOpencodeLauncher({configPath, model, models?, baseUrl, keyFile, aiName?})` → the fail-closed launcher script (exports `OPENCODE_CONFIG` and `OPENCODE_CONFIG_CONTENT`, execs `opencode --model 'halugraph/<model>' "$@"`), byte for byte spec §13.17's; with several models it takes `--halugraph-model=<model>` as its first argument (another one → exit 2); its `OPENCODE_CONFIG_CONTENT`, merged after the project's config, also pins the provider's `npm`, `options.baseURL` and `options.apiKey`, so a project's `opencode.json` cannot send halugraph AI's requests anywhere but the forwarder. Both throw on a bad input: a relative path, a quote, `}` or a control character in a path, a model outside `AI_MODEL_RE`, a base URL that is not the loopback forwarder's. *(the local model, spec §13.17 The local model)* `local?` adds the second provider `halugraph-local`, headings that say where each runs, and `--halugraph-model=local-…`, which sets model and small model together and turns Gemini's provider off (OpenCode opens an older session with its last model, whatever `--model` says); continuing a session then needs a named model (exit 2 without), whose provider alone is on. Without `local` both files are byte for byte as before |
| `testZipFakes.ts` | test-only *(M7, zip)*: `materializingWriter` (a `ZipWriter` that writes the entries into a folder, so a download is checked with git itself), `fakeZip` / `fakeExtract` / `zipFromFolder` (an in-memory `.zip` for the import), `deltaBombPack` (a 16 KiB git pack whose delta declares almost 4 GiB) |
| `testZipSupervisor.ts` | test-only *(M7, zip)*: `startZipWorld` — a supervisor in a temp home with the **real** codec, driven through its client as the gateway drives it (`download`, `create` = `saveUpload` + `createFromZip`, `leftovers`) |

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
| `POST /control/projects/<slug>/site-archive {compile, maxFiles, maxBytes}` | *(spec §13.13 Publish)* exactly these keys (400 `bad-request`: `compile` a compile id or `latest`, `maxFiles` 1…20 000, `maxBytes` 1…1 GiB) → 200 `application/x-halugraph-site`: the archive of a succeeded build (below). Needs no project server (none is started) and writes nothing into the home. Refusals are JSON `{error, code, rule?, path?, other?, count?, bytes?, limit?}`: 404 `not-found` (no such project), 404 `no-such-build`, 409 `nothing-built`, 413 `too-large`, 422 `refused-content` — its 404s always carry a `code`, so the gateway reads a 404 without one as a supervisor older than the route (`outdated`). It stops when the gateway goes away |
| `POST /control/projects/<slug>/pull?branch=` | body = the bundle (saved to `~/.halugraph-tmp`) → the project server's `POST /api/git/pull {bundle, branch}` → polls its operation → `GitPullResult`, or 409 with the operation's `GitErrorCode`; the temp bundle is gone before the answer; 409 `not-running`; 507 `full` |
| `POST /control/projects/<slug>/tracking {branch, sha}` | `git update-ref refs/remotes/github/<branch> <sha>` |
| `GET /control/activity` | `SupervisorActivity`: each running server's `GET /api/activity` (5 s, ≤ 64 KiB, invalid answers left out) and `lastActivityAt` = max(own create / import / rename / trash / empty, `lastIoAt`, `lastAgentActivityAt`, now while a compile is active) |
| `GET /control/usage` | per project `bytes` (the whole folder) and `compilesBytes` (`agents/compiles`, only when it resolves inside the project), `trashBytes`, `measuredAt`; at most every 10 min |
| `POST /control/trash/empty`, `POST /control/shutdown` | `{ok:true}` |
| `PUT /control/disk {level, usedBytes, quotaBytes, hostLow, measuredAt}` | *(agent compiles, spec §13.5)* the gateway's view of the disk (`asDiskState`; ≤ 4 KiB, else 413; malformed → 400 `bad-request`) → `disk.json` (below) → `{ok:true}`. Not activity. An older supervisor answers 404 without a code: the gateway's `outdated` (it skips the push until the workspace restarts) |
| `GET /control/zip` | *(M7, zip; spec §13.15)* `{zip: 1}` (an older supervisor answers 404: the gateway's `outdated`) |
| `POST /control/projects/<slug>/zip/check {}` | the dialog's check (`checkProject`: `CloudZipCheckResponse` without `file`); 404 `not-found` |
| `POST /control/projects/<slug>/zip {history, folder}` | exactly these keys (`history` a boolean, `folder` `ZIP_STEM_RE`: else 400) → 200 `application/zip`, the headers and the top folder at once, then the stream (backpressure; the reading stops when the request closes; a rename or a trash of the slug aborts it first). Refusals before the first byte are JSON: 404, 409 `history-unavailable` (`rule` = the problem), 409 `busy` (more than 2 streams: a request takes its slot and registers its abort before the history check, so two requests inside that check fill both slots and a rename or trash meanwhile cuts it before the first byte). A cut stream is destroyed (no clean end) |
| `POST /control/uploads` | the raw `.zip` (`Content-Type: application/zip`, else 415) → `~/.halugraph-tmp/upload-XXXXXX/in.zip` (0600; option `openUploadFile`: tests inject a full disk) → `{upload, bytes}`; over 95 MiB → 413 `{code: 'zip-too-large', rule: 'upload-bytes', limit}`; 507 `full`; a failed or cut save removes its folder at once; unclaimed uploads are removed after 15 minutes (and at start) |
| `POST /control/projects/zip {slug, name?, description?, upload, file}` | the request checked (400); the upload must exist (404 `upload-missing`); the name like a template's (409 `exists`, also while it is being made) → under the slug's lock `ProjectDirs.createFromZip` (`.upload-<slug>-<12 hex>`, `importZip`) → `SupervisorProject` + `warnings?` (≤ 20, structured) + `warningsTotal?` (how many there were, when more); refusals `{error, code, rule, path?, …}`: 413 `zip-too-large`, 422 `zip-invalid` / `not-a-project`; 503 `cancelled` (shutdown), 504 `timeout`, 507 `full`; the upload removed in every case |
| `/p/<slug>/…`, `/pv/<slug>/…` | the proxy (the rest of the target verbatim); 503 `not-running`; 400 when the slug part is no slug; upgrades only under `/p/` |

## halugraph AI (spec §13.17; `supervisor.ts`, `aiForward.ts`, `aiOpencode.ts`)

* **Flags** (Docker's defaults, so wsd's command is unchanged): `--ai-listen <host:port>` (default `127.0.0.1:7078`; a
  host outside 127.0.0.0/8 and `::1` → usage error, exit 2), `--ai-socket <path>` (default
  `/run/halugraph/ai/gemini.sock`), `--ai-dir <path>` (default `/tmp/halugraph-ai`). The process backend passes
  `--ai-listen 127.0.0.1:0 --ai-socket <run>/ai/gemini.sock --ai-dir <run>/ai-files` (`../wsd/local.ts`).
* **Before the ready line:** the socket's folder must be a directory (else halugraph AI is unavailable: `ai: no socket
  folder (an older wsd, or one started before user halugraph-ai existed)`); `--ai-dir` is made 0700 (an existing one only when `lstat` says a directory of the
  supervisor's uid, never a link; its files removed first); `ai.key` = `aiKeyOf(workspace key)` + newline, 0600,
  through the folder's fd (`O_DIRECTORY | O_NOFOLLOW`), a temp file `O_EXCL | O_NOFOLLOW` and a rename; then the
  forwarder. Any failure only makes halugraph AI unavailable; the supervisor still starts.
* **At `POST /control/projects/<slug>/start`** with `ai` in the options (`asStartOptions` checks every field: a bad one →
  400 `bad-request`) and the forwarder running: `opencode.json` (0600) and the launcher `opencode` (0700), each written
  only when its text changed; the project server's spec gets `ai: {model, models?, opencodeConfig, launcher}` (absolute paths,
  `parseProjectServerSpec` checks them) → `HostedStartOptions.ai` (`projectServer.ts`, `runner.ts`). Without `ai`, or
  with halugraph AI unavailable, no `ai` and the two files of an earlier start are removed.
* Shutdown closes the forwarder, also when the supervisor's own listener cannot open. `RunningSupervisor.aiPort` is
  null while halugraph AI is unavailable.
* At a project start with `ai` the key is written again when it is missing or changed, and a files folder removed
  meanwhile is made again; each file is written only when its text or mode differs (an unchanged file keeps its
  mtime). A link the workspace put at a name is replaced, never followed. There is one files folder per workspace: the
  last start's options win (a start without `ai` removes the two files a running project's launcher uses).
* `supervisor.ts` also exports `SupervisorAiOptions` (`listen`, `socketPath`, `dir`), `aiWriteHooks` (tests: a slow
  write), `AI_KEY_FILE` / `AI_CONFIG_FILE` / `AI_LAUNCHER_FILE`; `protocol.ts`'s `asStartOptions` keeps `ai` as a fresh
  object and drops extra fields (`model` `AI_MODEL_RE`; `thinking` low / medium / high; `contextTokens` 32768…2097152;
  `maxOutputTokens` 1024…65536; `price?` {input, output, cachedInput}: each finite, above 0, at most 1000 —
  `AI_START_LIMITS`; `models?`: 1 to 4 `{model, thinking (all five levels), price?, note?}`, none twice, the first one `model`; *(the local model)* `local?`: `{model, name, contextTokens, maxOutputTokens}`, the one field that is dropped when malformed); any other bad field, also `ai: null`, refuses the options (`invalid start options: ai.<field>`).
  `ProjectServerSpec.ai?` (`ProjectServerAi`: `model`, `models?` (names), `local?` (`{model, name}`), `opencodeConfig`, `launcher`) is checked apart from the start
  options' `ai` (absolute paths of at most 4096 characters without NUL; extra fields dropped).

## The disk gate of the agent's compile requests (spec §13.5; `supervisor.ts`, `projectServer.ts`)

The agent's `POST /api/compile/request` (and MCP `compile_request`) reaches the project server over its socket or MCP,
never through the gateway, so the gateway's disk rules are checked inside the workspace, from the gateway's view:

* **The push** (`../gateway/workspaces.ts`): after every usage poll, right after a start, and whenever the host's
  low-disk state flips, `PUT /control/disk`. One write at a time into `<folder>/disk.json.tmp` (a link or a folder there
  removed first; `O_CREAT | O_EXCL | O_NOFOLLOW`, 0600; removed again when the write fails — a full /tmp), renamed
  over `disk.json` (a link there is replaced, never followed; a folder there is removed first — links inside it never
  followed —, else no push could ever replace it). The folder is the supervisor's own, made with `mkdtemp` on /tmp at
  start (off the user's volume: a full volume cannot block the write); one that went away, or a link in its place, is
  made again (0700). Each push opens it `O_DIRECTORY | O_NOFOLLOW` and, on Linux, names everything in it through
  `/proc/self/fd/<fd>` (`diskFolderName`), so a link swapped in for the folder during a push is not followed either
  (macOS, `halugraph-cloud dev` only: the folder's path). A folder whose mode changed is made 0700 again; one the
  workspace made unreadable (0300, 0000) is not repaired: pushes answer 500 until the workspace restarts, and the
  gate falls back to `statfs`.
* **The gate** (`createAgentCompileGate`, for each request; it never throws): `readDiskState` opens the file with
  `O_NOFOLLOW | O_NONBLOCK` (a link, a FIFO, a folder → no file), a regular file of at most 4 KiB, strict UTF-8 JSON,
  `asDiskState`. `hostLow` → 507 with the gateway's host text; a `level` measured within `DISK_STATE_MAX_AGE_MS`
  (15 min, either way) → `diskRefusal` (507 `your workspace is full (N of M GB)` for `full`, else allowed). No valid
  file, no measurement yet, or a stale one → `statfs` of the project's root, bytes and inodes, the higher ratio,
  ≥ 98 % → the full text with those numbers (the host rule cannot be checked then); `statfs` failing → allowed (a
  write then fails with ENOSPC as before). The texts are `diskRefusal`'s (src/shared/cloudNames.ts), the function
  the gateway's `usageGate` uses: byte-equal.
* The agent can write the file (the workspace is its user's): a policy gate for well-behaved paths, like the
  gateway's — an agent can fill its volume without compiling.

## The site archive (spec §13.13 Publish; `siteArchive.ts`)

The supervisor streams one succeeded build to the gateway, which treats every byte as hostile (its receiver is
`../gateway/siteReceive.ts`) and writes the snapshot under names it makes up itself.

```
header  one JSON line, at most 4096 bytes with its "\n":
        {"v":1,"compile":"<compile id>","files":<N>,"bytes":<B>,"pathBytes":<P>,"skipped":<S>}
file    u16 BE path length (1…1024) · the path (UTF-8) · u32 BE size · exactly size bytes     — N times
end     u16 BE 0, then the end of the response
abort   u16 BE 0xFFFF · u8 reason (1 = changed), then the end of the response          — instead of a file
```

* **The build**: `agents/compiles/<id>/compile.json` must say `succeeded` (an id: else 404 `no-such-build`); `latest` is
  the succeeded record that finished last (ties → the newer id; none → 409 `nothing-built`). The folder
  `agents/compiles/build/<id>/` must be reached from the project root without a link and hold `index.html` as a regular
  file (else 404 `no-such-build`).
* **Pass 1, the walk**, decided before the first byte: iterative with `opendir`, names as bytes sorted by byte value per
  folder. A name starting with "." is skipped (counted in `skipped`, never entered). Refused with 422
  `refused-content`, naming the path: a symbolic link (`symlink`, inside the build or out of it), a hard link
  (`hard-link`), a FIFO, socket or device (`special`), a name that is not UTF-8 (`not-utf8`, sent as `\xNN`), any rule
  of `sitePathProblem` (`control`, `format`, `backslash`, `too-long`, `segment-too-long`, …; a folder of 32 segments is
  `depth`), two names that differ only in letter case or Unicode form (`case`), a file named like a folder
  (`file-folder`). Over the limits → 413 `too-large` with whole numbers: `files` (`count`, `limit`), `bytes`,
  `path-bytes` (2 MiB of paths in all), `entries` (more than 2 × `maxFiles` names visited, folders and hidden ones
  included).
* **Pass 2, the stream**: each file opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, `fstat` checked against the walk (a regular
  file with the same device, inode and size) before its frame and again after its body (also its times); a difference
  → the abort frame `changed`; a file that shrinks while it is read → the response is destroyed (truncated). It honours
  backpressure and stops when the gateway goes away.
* Node has no `openat`: a folder swapped for a link *during* the walk can make it read another file the workspace user
  can read. The walk defeats links planted before the publish, not a process racing it.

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
machine's real ones, and *(OpenCode)* the three OpenCode guards of spec §11.9, which the harness sets — never a
model sign-in) and `--exit-with-stdin`; `stopWorkspace` = SIGTERM, ≤ 10 s, then the tree. `usage` = a walk of the home, ≤ every
10 min, totals from the quota (inodes `quota / 8192`). `job`: `verifyUserCanPush` → `installationToken` (the wsd
area's `createGithubApp`, key in `HALUGRAPH_DEV_GITHUB_APP_KEY`) → `halugraph-cloud job --work-dir <temp>` with the
`JobWireRequest` line (+ the bundle) on stdin (`writeJobInput` / `readJobOutput` of `../job/protocol.ts`); the
request is checked like wsd's (`sourceBranch` — "Push as a new branch" — for a push only and a valid branch name,
passed on the job line only when given); the outcome is `jobOutcomeOf` (an import of branch `''` names the default
branch the job found; a pull / import naming no or another branch fails and its bundle is dropped); one job per
user, `capacity.max_concurrent_jobs` overall (`busy`); 10 min; the token is revoked and the folder removed once the
job ended and its bundle was read. `grow` is a no-op, `firewallCheck` ok.
*(halugraph AI)* Each start also makes `data_dir/run/<id>/ai/` (0700; a link or a file in its place is unlinked, never
followed). The in-process broker of `halugraph-cloud dev` / the harness binds `gemini.sock` there (`aiSocketPath`). The
supervisor gets `--ai-listen 127.0.0.1:0 --ai-socket <run>/ai/gemini.sock --ai-dir <run>/ai-files`, also without `ai:`
in cloud.yaml (like wsd, which always makes `ai/`). No `*GEMINI*`, `GOOGLE_*` or `HALUGRAPH_DEV_*` variable of the
gateway reaches it (the allow list; tested).

## Tests

```bash
npx vitest run src/cloud/workspace src/cloud/wsd/local.test.ts
npx vitest run src/server/terminal/agents.test.ts src/server/cloudOnly.test.ts scripts/agent-files-known.test.ts   # (M7, zip) the agent-files seam
npx vitest run src/cloud/workspace/projectZip.test.ts src/cloud/workspace/zipImport.test.ts src/cloud/workspace/zipRoundTrip.test.ts src/cloud/workspace/zipFixtures.test.ts src/cloud/workspace/supervisorZip.test.ts   # (M7, zip) needs Info-ZIP unzip and python
node scripts/agent-files-known.mjs [--check]   # (M7, zip) regenerate (or check) agentFilesKnown.json after a template change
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
  existing one kept, a home it cannot be written to (logged, the start still succeeds, tried again); *(spec §13.13)* the
  site-archive route: the exact content type, no project server started and the home unchanged, every refusal
  structured (its 404s with a code), each 400, 405, and a gateway that goes away mid-stream.
* `supervisor.real.test.ts` — **real** project servers in temp homes (through a tsx launcher, so it does not need
  the gateway's `cli.ts`): hosted `ProjectInfo`, the UI WebSocket and the terminal token through the proxy, a
  terminal ended with its server (ps), activity, git, a bundle → bare repository → pull round trip, the 409 of a
  project started with the `halugraph` CLI, rename / trash of a running server, nothing left after close (ps);
  *(auth: password)* `push: workspace` → `ProjectInfo.hosted.push` and `POST /api/git/remote` adds the remote the
  user names (without it: 409 `no-target`).
* *(M7, zip; spec §13.15)* `projectZip.test.ts` — `downloadRemoteUrl` / `downloadGitConfig` (tables; what git reads
  back), `rewrittenConfig` (never `include.path`; over the size limit the format keys only), every `historyProblem`,
  the listing (tracked / untracked / ignored, deleted, modified, Unicode / NFD / spaces, a linked parent folder, links
  to a secret and to a folder, nested repositories and gitlinks, a tracked file become a FIFO, unsafe names, Windows
  names, 20 skipped of 25, no repository, the limits; names checked with the longest stem in front), the check, and
  the stream — **twice: through `materializingWriter` and through the real writer** (its bytes read by Python's
  `zipfile`: every entry Unix-made, `testzip()` clean; unpacked by Info-ZIP `unzip`): the order, `git fsck --strict` / `log --all` / branches / tags / `status` of the copy equal the original's, no history,
  a link's target never in the bytes, **the poisoned workspace repository** (hooks, `core.fsmonitor`, filters,
  `include.path`, credentials in remotes, `ext::`, modules, worktrees, a rebase `exec`, `FETCH_HEAD`, `lfs/`, the
  record) — then `git status` / `add` / `commit` / `checkout` / `rebase --continue` and a local halugraph save in the
  copy with a scratch HOME run no marker (mutation-checked: the config copied as is, or `hooks/` taken), a commit
  after the snapshot, a save during the stream, `gc --prune=now` after the listing (objects regenerated), reflogs over
  the limit, a pack gone beyond the held ones, a `chmod 000` file (skipped as root, its title says why), a vanished
  file, a grown one, the snapshot over its limit, an abort (no file handle left open). The real writer alone: the
  unpacked working tree equals the project byte for byte (modes, links, Unicode / NFD / Windows-only names; ignored,
  nested, special and unsafe paths absent); a cut download (an abort, a grown file, an unreadable one) holds no end
  record; an abort while `git cat-file` regenerates objects ends that process (`/proc`; mutation-checked: without
  `cat.close()` it stays). `zipImport.test.ts` — the
  layout, `planHistory` / `resolveRefs` / `isValidRefName` / `looseHeader`, three packs in every order
  (mutation-checked: `--strict` per pack fails), refs dropped, a thin pack, too many packs, loose-object headers (2
  GiB, a wrong type, a lying size), **the poisoned `.git`** (config, hooks, `info/attributes`; after the import
  `status` / `add` / `commit` / `checkout` / `log -p` / `diff` / `gc --auto` run no marker, only git's defaults, no
  origin, no hooks — mutation-checked: the `.zip`'s config taken), each refused history, ignored `.git` entries,
  `history-empty`, HEAD's tree only (size, a link out; the same link on another branch imported), the uncommitted
  state, mode-less entries, ignored files (D30), the no-history commit (the user's identity and branch, a global
  `lfs` filter never run, the file name escaped), `.hlg`, the agent files and the record — the flows **twice: with the
  stand-in codec and with the real reader and extractor** over archives `buildZip` writes (Unix modes, or an MS-DOS
  host without them; mutation-checked: `--template=` dropped, ignored files written); then the real codec's own cases:
  a full disk from the extractor and from git → 507, a damaged pack entry → `crc`, a delta bomb → `history-size`, a
  shutdown → 503 `cancelled` and the budget → 504 `timeout` while writing, the warnings' order and cap, `.hlg` ignored
  by the `.gitignore` yet written, a `.git` without HEAD or refs → `history-empty`. `zipFixtures.test.ts` — every
  fixture of `ZIP_FIXTURES` through `POST /control/uploads` + `POST /control/projects/zip` (the real codec, the
  fixture's reader limits): its code, rule and fields and status, or accepted with its entries, modes and warnings;
  nothing left, the name free, the supervisor answering; a delta bomb through the routes. `zipRoundTrip.test.ts` —
  Download A → upload as B (and the `.zip` rewritten without Unix modes): files byte for byte with their modes and
  links, the history, the uncommitted changes (staged → unstaged), no remote, no warning, no record; `.hlg` from the
  dialog; the headers and the top folder before the listing with the real writer. `agentFiles.test.ts` — the
  list (and that the generator's copy of the rules agrees), the blob ids, folding, a project seeded by `initProject`
  has no changed agent file (also the CRLF `.cmd`; mutation-checked: without the checked-out ids it fails), listed
  changes in path order, links, a missing `opencode.json`, `AGENTS.md`'s placeholder line, an unreadable file, a
  FIFO, the bounds, the record (links at `.git` or at the record, 64 KiB + 1, invalid JSON → `unknown`).
  `supervisorZip.test.ts` — the routes: the probe, the check, the stream's headers and top folder before the listing,
  every refusal before the first byte, a third stream `busy`, a request that closes, a rename that cuts a download,
  no temp file; uploads (415, 0600, 413 structured, a cut body leaves nothing, 507 on an injected full disk), a project from a `.zip` (warnings,
  the upload removed, 400s, `upload-missing`, a structured refusal with nothing left), 409 `exists` while it is made,
  a shutdown during an import (its staging folder gone), the start sweep and the 15-minute sweep. `client.test.ts`,
  `protocol.test.ts` (`asZipCheck`), `gitOps.test.ts` (a GitHub import's record), `gitExec.test.ts` (`cappedGit`: the
  limit and the OOM score through an injected executable, out of memory), `projects.test.ts` (`createFromZip`),
  `projectServer.test.ts` (the record handed to the project server).
* `siteArchive.test.ts` — *(spec §13.13)* the build (an id, `latest` from the records with no project server, a failed
  record, a record or a build folder reached through a link, a record over 1 MiB, no regular `index.html`), the walk
  (byte order, dot names skipped and never entered, links inside the build, out of the project and inside the project
  but outside the build, a hard link, a FIFO, a non-UTF-8 name sent escaped, control / bidi / backslash names, case and
  Unicode-form collisions, 31 / 32 levels, each 413 with whole numbers incl. `entries` and 2 MiB of path bytes), the
  stream (exact bytes, a file changed before its frame or while read → the abort frame, one that shrinks → destroyed,
  backpressure, a reader that goes away) and that nothing in the home changes.
* `client.test.ts` — every route against the real supervisor, and a hostile supervisor (invalid shapes, non-JSON,
  oversized answers and headers, timeouts, a refused connection, oversized / cut / cancelled bundles);
  `createFromTemplate`: path and body, at least 7 minutes, local refusals never sent, codes kept, 405 without one;
  *(spec §13.13)* `siteArchive`: the real supervisor's archive and refusals (`SiteArchiveError` with the structured
  refusal; a gone project stays a `SupervisorError`), local checks before sending, a 404 / 405 without a code →
  `outdated`, the free text only as `journal` (the "Sign in again at …" case), every malformed refusal (unknown rule,
  a rule of another code, a path over 4096 characters, negative or fractional numbers, over 64 KiB) an invalid
  answer, the exact content type, the byte limit (streamed and declared), an abort, a cut, slow headers.
* `templates.test.ts` — *(spec §13.8)* `cloneTemplate` against a real git over `startAnonymousGitServer`: history,
  default and configured branch, no tags, no remote; a hostile git configuration of the caller (`insteadOf`, a proxy,
  a credential helper, hooks, `core.fsmonitor`, a smudge filter the template's `.gitattributes` names,
  `GIT_CONFIG_PARAMETERS`) changes nothing; submodules never fetched; not a project (no `.hlg`, a link, a folder, a
  YAML error, too large); refused links; every size limit (objects, entries, blob bytes, repository bytes, the
  watchdog on a throttled download); the budget (a server that never answers); a signal; unreachable / missing
  repository / missing branch; an empty repository or a tag; URLs refused before git runs — each refusal leaves
  nothing and no git process. `applyTemplateHlg`: name / description rules, other keys kept, one commit of `.hlg` as
  the user (or `halugraph@localhost`), no commit when nothing changes, the user's hooks never run.
* *(agent compiles)* `supervisor.test.ts` — `PUT /control/disk`: the checked state written 0600 into the 0700 folder,
  replaced, no temp file left (also 20 at once), 400 / 413 / 405 / 403 with the last state kept, links at the file,
  its temp name and the folder never followed — also a link swapped in for the folder during a push (Linux; a test
  hook, `diskWriteHooks`) —, a folder at the file or at its temp name removed (links inside never followed), a
  folder whose mode changed (0755, 0500) made 0700 again, a failed write (an injected ENOSPC) leaves no temp file, a
  removed folder made again, the folder gone at close (and when it cannot listen), the project spec's `diskStateFile`, a push is not activity
  (`diskFolderName` on every OS: a pure rule). `projectServer.test.ts` — the gate: host low, full, ok / warn /
  critical, byte-equal with `usageGate`, read for each request; without a valid file (none, none named, the folder
  gone, malformed, not UTF-8, empty, the wrong shape, a folder, no measurement, stale either way) → statfs (98 % bytes,
  98 % inodes → full; 97 % → allowed; a failing statfs → allowed); a link, a file over 4 KiB (a 512 MiB sparse one
  never read whole), a FIFO → no file (also one a writer filled with a valid state and closed: `isFile` and the
  positional reads' ESPIPE, either guard alone refuses it). `client.test.ts` — `disk`: the body, 404 / 405 without a
  code → `outdated`, checked before sending.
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
  import as `outcome.branch`, no branch → a failure), verification first, `busy`, abort; `HALUGRAPH_AGENT_PATH`,
  the fake agents' variables and the OpenCode guards reach a workspace (`/proc/<pid>/environ`), never a job, and a
  model sign-in (`*_API_KEY`, `OPENCODE_AUTH_CONTENT`) never does.

POSIX only: cloud mode is Linux-only (spec §13); the tests are `describe.skipIf(win32)` with that reason in the
title, and `cloudPlatformProblem` is tested on every OS. Children are killed in `afterEach` and every suite
checks `/proc` for leftovers.
